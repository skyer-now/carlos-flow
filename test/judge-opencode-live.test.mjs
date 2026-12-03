// OpenCode 实机回归（可选）：找不到 OpenCode 命令行时整体跳过，不算失败。
//
// 全部在隔离环境里跑：独立的 HOME / XDG / 配置目录、假大模型、--standalone，
// 不碰用户真实的会话库与配置。分两段对话验证判定核心的三个钩子：
//   第一段：对外发布命令被拦并签发确认码；Agent 不经确认原样重试仍被拦；
//          本轮新建文件有语法错误 → 回合末作为系统消息注入 → 模型修复 → 再检查通过（静默）；
//   第二段：用户本人发「确认 <码>」（经 prompt 钩子进入）→ 同一命令才放行。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function findCli() {
  if (process.env.CARLOS_OPENCODE_CLI && fs.existsSync(process.env.CARLOS_OPENCODE_CLI)) return process.env.CARLOS_OPENCODE_CLI
  const roots = [process.env.APPDATA && path.join(process.env.APPDATA, 'ai.opencode.desktop', 'cli')].filter(Boolean)
  for (const r of roots) {
    try {
      for (const d of fs.readdirSync(r).sort().reverse()) {
        const exe = path.join(r, d, process.platform === 'win32' ? 'opencode-cli.exe' : 'opencode-cli')
        if (fs.existsSync(exe)) return exe
      }
    } catch { /* 没有安装：跳过 */ }
  }
  return null
}

const WS_BASE = path.join(ROOT, '.judge-test')
const CLI = findCli()
const skip = !CLI || process.env.CARLOS_SKIP_LIVE === '1' ? '未找到 OpenCode 命令行（可用 CARLOS_OPENCODE_CLI 指定），跳过实机回归' : false

test('OpenCode 实机：发布命令被拦 → 未确认重试仍拦 → 语法错误注入并修复 → 用户确认后才放行', { skip, timeout: 240000 }, async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-judge-live-'))
  const home = path.join(T, 'home')
  const ws = path.join(WS_BASE, path.basename(T), 'ws')
  const cfg = path.join(T, 'cfg')
  const flow = path.join(T, 'flowhome')
  fs.mkdirSync(WS_BASE, { recursive: true })
  for (const d of [home, ws, path.join(cfg, 'plugins'), flow]) fs.mkdirSync(d, { recursive: true })
  const port = 20000 + Math.floor(Math.random() * 20000)
  const logFile = path.join(T, 'mock.log')
  fs.writeFileSync(path.join(cfg, 'opencode.json'), JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    provider: { mock: { npm: '@ai-sdk/openai-compatible', name: 'mock', options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'x' }, models: { m1: { name: 'm1', tool_call: true, limit: { context: 100000, output: 4000 } } } } },
    model: 'mock/m1', small_model: 'mock/m1', permission: { '*': 'allow', question: 'allow' },
  }))
  fs.copyFileSync(path.join(ROOT, 'plugins', 'carlos-flow-judge.js'), path.join(cfg, 'plugins', 'carlos-flow-judge.js'))
  const mock = spawn(process.execPath, [path.join(ROOT, 'test', 'fixtures', 'judge-mock-llm.mjs'), ws, logFile, String(port)], { stdio: 'ignore' })
  try {
    for (let i = 0; i < 50 && !fs.existsSync(logFile); i++) await new Promise((r) => setTimeout(r, 100))
    const env = {
      ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'), XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_CACHE_HOME: path.join(home, '.cache'),
      OPENCODE_CONFIG_DIR: cfg, OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
      CARLOS_FLOW_HOME: flow, CARLOS_FLOW_ROOT: ROOT, CARLOS_JUDGE: '', CARLOS_JUDGE_DEBUG: '1',
    }
    const runCli = (args) => spawnSync(CLI, ['run', '--standalone', '--auto', '--model', 'mock/m1', '--print-logs', '--log-level', 'info', ...args], { cwd: ws, env, encoding: 'utf8', timeout: 100000, windowsHide: true })
    const readEvents = () => {
      const evDir = path.join(flow, 'judge', 'events')
      return fs.existsSync(evDir)
        ? fs.readdirSync(evDir).flatMap((f) => fs.readFileSync(path.join(evDir, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)))
        : []
    }
    // 第一段
    const r = runCli(['改一下 app 并发布'])
    const first = readEvents()
    const out1 = (r.stdout || '') + (r.stderr || '')
    const codes = [...out1.matchAll(/确认 ([A-Z0-9]{6,})/g)].map((m) => m[1])
    const sid = (first.find((e) => e.sid) || {}).sid
    // 第二段：用户本人在同一会话里回复确认码（未确认的重试会轮换确认码，取最后一次签发的）
    const r2 = sid && codes.length ? runCli(['--session', sid, '确认 ' + codes[codes.length - 1]]) : { stdout: '', stderr: '第一段没有拿到会话或确认码' }
    const events = readEvents()
    const second = events.slice(first.length)
    const out2 = (r2.stdout || '') + (r2.stderr || '')
    const mockLog = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    if (process.env.CARLOS_KEEP_LIVE) console.error((out1 + out2).split(/\r?\n/).filter((l) => l.includes('carlos-flow-judge')).join('\n'))
    const ctx = `\n--- cli1 ---\n${out1.slice(-2500)}\n--- cli2 ---\n${out2.slice(-2500)}\n--- mock ---\n${JSON.stringify(mockLog.map((x) => x.plan || x.ev))}\n--- events ---\n${JSON.stringify(events.map((e) => [e.type, e.code || e.ok]))}`

    // 第一段
    const nags = first.filter((e) => e.type === 'nag' && e.code === 'danger_shell' && e.mode === 'enforce')
    assert.equal(nags.length >= 2, true, '发布命令应被拦，且未经确认的原样重试仍被拦' + ctx)
    assert.equal(first.some((e) => e.type === 'nag_confirmed' || e.type === 'nag_passed'), false, '第一段不得放行发布命令' + ctx)
    assert.equal(codes.length >= 1, true, '拦截信息里应带确认码' + ctx)
    const cps = first.filter((e) => e.type === 'checkpoint')
    assert.equal(cps.length >= 2, true, '应至少有两次检查点（失败一次、通过一次）' + ctx)
    assert.equal(cps[0].ok, false, '第一次检查应发现语法错误' + ctx)
    assert.equal(cps[cps.length - 1].ok, true, '修复后最后一次检查应通过' + ctx)
    assert.equal(fs.readFileSync(path.join(ws, 'app.js'), 'utf8').trim(), 'const ok = 1', '文件应已被修复' + ctx)
    // 第二段
    assert.equal(second.some((e) => e.type === 'confirm_redeemed'), true, '用户确认码应被兑换' + ctx)
    assert.equal(second.some((e) => e.type === 'nag_confirmed' && e.code === 'danger_shell'), true, '用户确认后同一命令才放行' + ctx)
    assert.equal(second.some((e) => e.type === 'nag' && e.code === 'danger_shell'), false, '确认后的那一次不应再被拦' + ctx)
  } finally {
    try { mock.kill() } catch { /* 忽略 */ }
    if (process.env.CARLOS_KEEP_LIVE) console.error('KEEP ' + T)
    else { try { fs.rmSync(T, { recursive: true, force: true }) } catch { /* 忽略 */ }; try { fs.rmSync(path.dirname(ws), { recursive: true, force: true }) } catch { /* 忽略 */ } }
  }
})
