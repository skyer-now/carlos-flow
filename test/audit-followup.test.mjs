// 审核复核后续：quote/path 结构化 next 区分，OpenCode JSONC 配置检测（init / doctor）。
import './_isolate-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startMcpClient } from './_mcp-client.mjs'
import { nextForMessage } from '../src/friendly-guidance.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = path.join(ROOT, 'client', 'carlos.js')
// macOS 的 /var 是 /private/var 符号链接：CLI 安装会拒绝符号链接父路径，测试基目录必须先真实解析。
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-audit-followup-')))
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} })

function makeHome(name) {
  const root = fs.mkdtempSync(path.join(tmp, name + '-'))
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const env = {
    ...process.env,
    CARLOS_FLOW_MCP_ROOT: ROOT,
    CARLOS_INIT_TARGET: '',
    CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0',
    CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1',
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData'),
    CARLOS_FLOW_HOME: path.join(home, '.carlos-flow'),
  }
  const run = (command, ...args) => spawnSync(process.execPath, [CLI, command, ...args], {
    cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 15000,
  })
  return { root, home, env, run }
}

test('quote / path / 新文件锚定失败映射到明确 next（区分空原话与引用不匹配）', () => {
  const cases = [
    ['quote 锚点校验失败：用户原话数据源为空（未登记用户消息或读取失败），无法定位 quote', 'QUOTE_MISSING'],
    ['quote 锚点校验失败：quote 未出现在已登记的 1 条用户原话中；请逐字摘录用户原话片段后重新提交', 'QUOTE_NOT_FOUND'],
    ['新文件授权说明无法在用户原话中定位（与 quote 同级锚定），拒绝派发', 'NEW_FILE_AUTH_UNANCHORED'],
    ['scope 中有路径在磁盘上不存在，拒绝派发（锚点 veto）', 'PATH_MISSING'],
  ]
  for (const [message, code] of cases) {
    const next = nextForMessage(message)
    assert.ok(next, message)
    assert.equal(next.code, code, message)
    assert.ok(typeof next.hint === 'string' && next.hint.trim(), message)
  }
  assert.match(nextForMessage(cases[0][0]).hint, /flow_add_user_msg/)
  assert.match(nextForMessage(cases[1][0]).hint, /逐字/)
  assert.notEqual(nextForMessage(cases[0][0]).code, nextForMessage(cases[1][0]).code)
})

test('真实 MCP：quote 空数据源与引用不匹配返回不同 next', async () => {
  const home = fs.mkdtempSync(path.join(tmp, 'mcp-quote-'))
  const client = startMcpClient({
    entry: path.join(ROOT, 'src', 'index.js'),
    cwd: ROOT,
    surface: 'legacy',
    env: {
      CARLOS_FLOW_HOME: home,
      CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0',
      CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1',
    },
  })
  try {
    await client.initialize()
    const submit = (sessionId, quote) => client.request('tools/call', {
      name: 'flow_submit_requirement',
      arguments: {
        sessionId, goal: '修复登录逻辑', quote, scope: ['README.md'],
        acceptance: ['README.md 可读'], verify: { cmd: 'node -e "process.exit(0)"' }, cwd: ROOT,
      },
    })
    const empty = await submit('quote-audit-empty', '不存在的原话')
    assert.equal(empty.result?.isError, true)
    const emptyBody = empty.result.structuredContent
    const emptyNext = emptyBody?.next || JSON.parse(empty.result.content[0].text).next
    assert.equal(emptyNext?.code, 'QUOTE_MISSING', JSON.stringify(empty.result).slice(0, 400))

    await client.request('tools/call', {
      name: 'flow_add_user_msg',
      arguments: { sessionId: 'quote-audit-mismatch', text: '请帮我修复登录接口' },
    })
    const mismatch = await submit('quote-audit-mismatch', '没有出现过的引用')
    assert.equal(mismatch.result?.isError, true)
    const mismatchBody = mismatch.result.structuredContent
    const mismatchNext = mismatchBody?.next || JSON.parse(mismatch.result.content[0].text).next
    assert.equal(mismatchNext?.code, 'QUOTE_NOT_FOUND', JSON.stringify(mismatch.result).slice(0, 400))
  } finally {
    await client.close()
  }
})

test('OpenCode JSONC：init 拒绝改写/另建配置，doctor 只读识别且不 JSON.parse', () => {
  const f = makeHome('jsonc-doctor')
  const ocDir = path.join(f.home, '.config', 'opencode')
  fs.mkdirSync(ocDir, { recursive: true })
  const jsonc = path.join(ocDir, 'opencode.jsonc')
  const content = '{\n  // 用户自己的 JSONC 配置\n  "mcp": { "carlos-flow": { "type": "local", "command": ["node", "x"] } }\n}\n'
  fs.writeFileSync(jsonc, content)

  const init = f.run('init', '--target', 'opencode')
  assert.notEqual(init.status, 0, 'JSONC 配置未合并时必须报告未完成')
  assert.match(init.stderr, /opencode\.jsonc/)
  const initOut = JSON.parse(init.stdout)
  assert.equal(initOut.ok, false)
  assert.equal(initOut.config_skipped, 'jsonc')
  assert.equal(initOut.manual_merge_required, true)
  assert.deepEqual(initOut.plugins_updated.sort(), ['carlos-flow-judge.js', 'carlos-flow-trigger.js'])
  assert.equal(initOut.config_changed, false)
  assert.equal(fs.existsSync(path.join(ocDir, 'opencode.json')), false, '检测到 jsonc 时不得另建 opencode.json')
  assert.equal(fs.readFileSync(jsonc, 'utf8'), content, 'jsonc 原字节不得被改写')
  const repoRoot = ROOT
  for (const name of ['carlos-flow-judge.js', 'carlos-flow-trigger.js']) {
    assert.equal(fs.readFileSync(path.join(ocDir, 'plugins', name), 'utf8'), fs.readFileSync(path.join(repoRoot, 'plugins', name), 'utf8'), 'JSONC 下仍必须刷新插件：' + name)
  }
  const marker = JSON.parse(fs.readFileSync(path.join(ocDir, 'carlos-flow.installed.json'), 'utf8'))
  assert.equal(marker.config, jsonc)
  const again = f.run('init', '--target', 'opencode')
  assert.notEqual(again.status, 0)
  const againOut = JSON.parse(again.stdout)
  assert.deepEqual(againOut.plugins_updated, [], '插件已最新时重跑应幂等')
  assert.equal(fs.readFileSync(jsonc, 'utf8'), content)

  const doctor = f.run('doctor', '--json')
  assert.equal(doctor.status, 0, doctor.stderr)
  const report = JSON.parse(doctor.stdout)
  assert.equal(report.hosts.opencode.config_format, 'jsonc')
  assert.equal(report.hosts.opencode.jsonc_config_present, true)
  assert.equal(report.hosts.opencode.json_config_present, false)
  assert.equal(report.hosts.opencode.configured, true)
  assert.match(report.hosts.opencode.jsonc_note, /JSONC|jsonc/)
})

test('OpenCode JSONC：--all 仅警告不生成 json；双配置时 init 拒绝并保持原文件', () => {
  const g = makeHome('jsonc-all')
  const dirAll = path.join(g.home, '.config', 'opencode')
  fs.mkdirSync(dirAll, { recursive: true })
  const jsoncAll = path.join(dirAll, 'opencode.jsonc')
  fs.writeFileSync(jsoncAll, '{ // jsonc\n "mcp": {}\n}\n')
  const all = g.run('init', '--all')
  assert.equal(all.status, 0, all.stderr)
  assert.match(all.stderr, /opencode\.jsonc/)
  assert.equal(fs.existsSync(path.join(dirAll, 'opencode.json')), false)

  const h = makeHome('jsonc-both')
  const dirBoth = path.join(h.home, '.config', 'opencode')
  fs.mkdirSync(dirBoth, { recursive: true })
  const json = path.join(dirBoth, 'opencode.json')
  const jsonc = path.join(dirBoth, 'opencode.jsonc')
  fs.writeFileSync(json, '{"mcp":{}}\n')
  fs.writeFileSync(jsonc, '{ // jsonc\n "mcp": { "carlos-flow": {} }\n}\n')
  const beforeJson = fs.readFileSync(json)
  const beforeJsonc = fs.readFileSync(jsonc)
  const init = h.run('init', '--target', 'opencode')
  assert.notEqual(init.status, 0)
  assert.match(init.stderr, /opencode\.jsonc/)
  const dualOut = JSON.parse(init.stdout)
  assert.equal(dualOut.ok, false)
  assert.equal(dualOut.config_skipped, 'dual_config')
  assert.equal(dualOut.dual_config, true)
  assert.deepEqual(dualOut.plugins_updated.sort(), ['carlos-flow-judge.js', 'carlos-flow-trigger.js'])
  assert.deepEqual(fs.readFileSync(json), beforeJson)
  assert.deepEqual(fs.readFileSync(jsonc), beforeJsonc)
  const doctor = h.run('doctor', '--json')
  const report = JSON.parse(doctor.stdout)
  assert.equal(report.hosts.opencode.jsonc_config_present, true)
  assert.equal(report.hosts.opencode.json_config_present, true)
  assert.equal(report.hosts.opencode.dual_config, true)
})
