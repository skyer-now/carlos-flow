// OpenCode 实机回归（可选）：找不到 OpenCode 命令行时整体跳过，不算失败。
//
// 全部在隔离环境里跑：独立的 HOME / XDG / 配置目录、假大模型、--standalone，
// 不碰用户真实的会话库与配置。验证三件事（对应判定核心的三个钩子）：
//   1. 写前减速带：`git push` 第一次被拦（文本回给模型），原样重试后放行；
//   2. 回合末检查：本轮新建文件有语法错误 → 作为系统消息注入 → 模型修复；
//   3. 修复后再次检查通过，静默（事件流里最后一次 checkpoint 为 ok）。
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

test('OpenCode 实机：减速带拦一次 → 回合末语法错误注入 → 修复后静默', { skip, timeout: 240000 }, async () => {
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
    const r = spawnSync(CLI, ['run', '--standalone', '--auto', '--model', 'mock/m1', '--print-logs', '--log-level', 'info', '改一下 app 并推送'], { cwd: ws, env, encoding: 'utf8', timeout: 200000, windowsHide: true })
    const mockLog = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const evDir = path.join(flow, 'judge', 'events')
    const events = fs.existsSync(evDir)
      ? fs.readdirSync(evDir).flatMap((f) => fs.readFileSync(path.join(evDir, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)))
      : []
    if (process.env.CARLOS_KEEP_LIVE) console.error(((r.stdout || '') + (r.stderr || '')).split(/\r?\n/).filter((l) => l.includes('carlos-flow-judge')).join('\n'))
    const ctx = `\n--- cli ---\n${((r.stdout || '') + (r.stderr || '')).slice(-4000)}\n--- mock ---\n${JSON.stringify(mockLog.map((x) => x.plan || x.ev))}\n--- events ---\n${JSON.stringify(events.map((e) => [e.type, e.code || e.ok]))}`

    assert.equal(events.some((e) => e.type === 'nag' && e.code === 'danger_shell' && e.mode === 'enforce'), true, '应记录 git push 被拦一次' + ctx)
    assert.equal(events.some((e) => e.type === 'nag_passed'), true, '原样重试应放行' + ctx)
    const cps = events.filter((e) => e.type === 'checkpoint')
    assert.equal(cps.length >= 2, true, '应至少有两次检查点（失败一次、通过一次）' + ctx)
    assert.equal(cps[0].ok, false, '第一次检查应发现语法错误' + ctx)
    assert.equal(cps[cps.length - 1].ok, true, '修复后最后一次检查应通过' + ctx)
    assert.equal(mockLog.some((x) => x.fb === true), true, '模型应收到检查点反馈' + ctx)
    assert.equal(fs.readFileSync(path.join(ws, 'app.js'), 'utf8').trim(), 'const ok = 1', '文件应已被修复' + ctx)
  } finally {
    try { mock.kill() } catch { /* 忽略 */ }
    if (process.env.CARLOS_KEEP_LIVE) console.error('KEEP ' + T)
    else { try { fs.rmSync(T, { recursive: true, force: true }) } catch { /* 忽略 */ }; try { fs.rmSync(path.dirname(ws), { recursive: true, force: true }) } catch { /* 忽略 */ } }
  }
})
