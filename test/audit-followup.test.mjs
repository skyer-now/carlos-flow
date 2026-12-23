// 审核复核后续：quote/path 结构化 next 区分，OpenCode JSONC 配置检测（init / doctor）。
import './_isolate-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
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

// ---- 阶段 1：安静启动 / 审计尾行坏行诊断 / 多进程并发写审计 ----

function runNodeScript(script, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (e) => resolve({ status: -1, stdout, stderr: stderr + String(e && e.message) }))
    child.on('close', (code) => resolve({ status: code ?? -1, stdout, stderr }))
  })
}

test('阶段1 正常启动不写 stderr；CARLOS_FLOW_LOG_LEVEL=debug 才输出 ready 行', async () => {
  const baseEnv = { CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0', CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1' }
  const homeQuiet = fs.mkdtempSync(path.join(tmp, 'quiet-'))
  const quiet = startMcpClient({
    entry: path.join(ROOT, 'src', 'index.js'), cwd: ROOT, surface: 'default',
    env: { ...baseEnv, CARLOS_FLOW_HOME: homeQuiet },
  })
  try {
    const init = await quiet.initialize()
    assert.equal(init.result?.serverInfo?.name, 'carlos-flow')
    await quiet.request('tools/list', {})
    assert.equal(quiet.stderr.join(''), '', '正常启动与调用不得写 stderr')
  } finally {
    await quiet.close()
  }

  const homeDebug = fs.mkdtempSync(path.join(tmp, 'quiet-debug-'))
  const dbg = startMcpClient({
    entry: path.join(ROOT, 'src', 'index.js'), cwd: ROOT, surface: 'default',
    env: { ...baseEnv, CARLOS_FLOW_HOME: homeDebug, CARLOS_FLOW_LOG_LEVEL: 'debug' },
  })
  try {
    await dbg.initialize()
    assert.match(dbg.stderr.join(''), /ready \(stdio\)/, '调试开关打开时输出就绪行')
  } finally {
    await dbg.close()
  }
})

test('阶段1 审计尾行坏行写结构化诊断（不含原文），正常追加不误报', () => {
  const home = fs.mkdtempSync(path.join(tmp, 'audit-diag-'))
  const stateUrl = pathToFileURL(path.join(ROOT, 'src', 'state.js')).href
  const script = `
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
const st = await import(${JSON.stringify(stateUrl)})
const { audit, AUDIT_DIR, AUDIT_DIAG_FILE, verifyAuditChain } = st
const seed = audit('run', 'audit-diag', { kind: 'seed' })
assert.equal(seed.persisted, true)
const second = audit('run', 'audit-diag', { kind: 'normal' })
assert.equal(second.persisted, true)
assert.equal(fs.existsSync(AUDIT_DIAG_FILE), false, '正常追加（尾部换行）不得写诊断')
const file = path.join(AUDIT_DIR, fs.readdirSync(AUDIT_DIR).filter((n) => n.endsWith('.jsonl'))[0])
const raw = 'NOT-JSON 尾部坏行原文不得落盘'
fs.appendFileSync(file, raw + '\\n')
const next = audit('run', 'audit-diag', { kind: 'after' })
assert.equal(next.persisted, true)
assert.equal(next.prevHash, second.hash, '跳过坏行后仍接上最近有效 hash')
assert.equal(fs.existsSync(AUDIT_DIAG_FILE), true, '坏行必须写结构化诊断')
const lines = fs.readFileSync(AUDIT_DIAG_FILE, 'utf8').trim().split('\\n')
assert.equal(lines.length, 1)
const diag = JSON.parse(lines[0])
assert.equal(diag.kind, 'audit_tail_unparsable')
assert.equal(diag.file, path.basename(file))
assert.ok(Number.isInteger(diag.offset) && diag.offset > 0, 'offset')
assert.ok(Number.isInteger(diag.bytes) && diag.bytes === Buffer.byteLength(raw), 'bytes')
assert.equal(diag.pid, process.pid)
assert.ok(typeof diag.version === 'string' && diag.version.length > 0, 'version')
assert.equal(JSON.stringify(diag).includes('尾部坏行原文'), false, '诊断不得包含原文')
const v = verifyAuditChain()
assert.equal(v.ok, false)
assert.equal(v.invalidLines, 1)
console.log('diag-ok')
`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: { ...process.env, CARLOS_FLOW_HOME: home, CARLOS_FLOW_TEST_MODE: '1' },
    encoding: 'utf8', windowsHide: true, timeout: 30000,
  })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(r.stdout, /diag-ok/)
  assert.match(r.stderr, /审计尾行无法解析/)
  assert.equal(r.stderr.includes('尾部坏行原文'), false)
})

test('阶段1 多进程并发写审计：零坏行、无丢失、链校验通过', async () => {
  const home = fs.mkdtempSync(path.join(tmp, 'audit-stress-'))
  const stateUrl = pathToFileURL(path.join(ROOT, 'src', 'state.js')).href
  const workers = 5
  const perWorker = 12
  const env = {
    ...process.env,
    CARLOS_FLOW_HOME: home,
    CARLOS_FLOW_TEST_MODE: '1',
    CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0',
    CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1',
    CARLOS_AUDIT_LOCK_TIMEOUT_MS: '30000',
  }
  const results = await Promise.all(Array.from({ length: workers }, (_, k) => {
    const script = `
const st = await import(${JSON.stringify(stateUrl)})
for (let i = 0; i < ${perWorker}; i++) {
  const r = st.audit('run', 'stress-${k}', { kind: 'stress', worker: ${k}, seq: i })
  if (!r.persisted) { console.error('not persisted', r.error); process.exit(1) }
}
console.log('worker-${k}-done')
`
    return runNodeScript(script, env)
  }))
  for (const [i, r] of results.entries()) {
    assert.equal(r.status, 0, `worker ${i}: ` + r.stderr)
    assert.match(r.stdout, new RegExp(`worker-${i}-done`))
    assert.equal(r.stderr, '', `worker ${i} 并发追加不得产生警告或坏行`)
  }
  const auditDir = path.join(home, 'gate-audit')
  const files = fs.readdirSync(auditDir).filter((n) => n.endsWith('.jsonl'))
  const records = []
  for (const n of files) {
    for (const line of fs.readFileSync(path.join(auditDir, n), 'utf8').split('\n')) {
      if (line) records.push(JSON.parse(line))
    }
  }
  assert.equal(records.length, workers * perWorker, '并发写入记录数不得丢失')
  const seen = new Set(records.filter((r) => r.kind === 'stress').map((r) => r.worker + ':' + r.seq))
  assert.equal(seen.size, workers * perWorker, '每条并发记录唯一可读')
  const verify = spawnSync(process.execPath, ['--input-type=module', '-e', `
const st = await import(${JSON.stringify(stateUrl)})
const v = st.verifyAuditChain()
console.log('VERIFY ' + JSON.stringify({ ok: v.ok, total: v.total, broken: v.broken, invalidLines: v.invalidLines, complete: v.complete }))
`], { cwd: ROOT, env, encoding: 'utf8', windowsHide: true, timeout: 30000 })
  assert.equal(verify.status, 0, verify.stderr)
  const line = verify.stdout.split('\n').find((l) => l.startsWith('VERIFY '))
  assert.ok(line, verify.stdout + verify.stderr)
  const v = JSON.parse(line.slice('VERIFY '.length))
  assert.equal(v.ok, true, JSON.stringify(v))
  assert.equal(v.broken, 0)
  assert.equal(v.invalidLines, 0)
  assert.equal(v.total, workers * perWorker)
})
