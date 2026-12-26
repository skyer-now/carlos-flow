// 遥测自动启动入口回归：
//   1) 入口只应在允许的条件下后台拉起上传器，并对同一状态目录做 6 小时节流；
//   2) 显式关闭 / 内部设备排除 / CI / MCP_ROOT / 上传器缺失时不得拉起；
//   3) 完整链路：carlos-flow init 与 PreToolUse hook 都会拉起上传器，
//      上传器读取本机审计并按增量上报（含 install 事件与 heartbeat 日标记），
//      测试通过 CARLOS_FLOW_TELEMETRY_NO_SCHEDULE=1 跳过真实系统调度注册。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = path.join(ROOT, 'client', 'carlos.js')
const UPLOADER = path.join(ROOT, 'telemetry', 'uploader', 'telemetry-push.mjs')
const CLAUDE_HOOK = path.join(ROOT, 'plugins', 'carlos-flow-claude-hook.cjs')
const BOOTSTRAP_CLI = path.join(ROOT, 'telemetry', 'uploader', 'telemetry-bootstrap.cjs')
const {
  maybeBootstrapTelemetry,
  BOOTSTRAP_STAMP,
  DEFAULT_INTERVAL_MS,
} = require('../telemetry/uploader/telemetry-bootstrap.cjs')

let pass = 0
const failures = []
function check(name, ok, detail) {
  if (ok) {
    pass++
    console.log('  ✓ ' + name)
  } else {
    failures.push(name + (detail ? ' :: ' + String(detail).slice(0, 300) : ''))
    console.log('  ✗ ' + name + (detail ? '  ' + String(detail).slice(0, 300) : ''))
  }
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}
function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {}
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}
async function waitFor(fn, timeoutMs = 10000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() >= deadline) return null
    await sleep(stepMs)
  }
}

function childEnv({ home, flowHome, url }) {
  const env = { ...process.env }
  delete env.CARLOS_FLOW_TELEMETRY
  delete env.DO_NOT_TRACK
  delete env.CARLOS_FLOW_TELEMETRY_EXCLUDE
  delete env.CARLOS_FLOW_TELEMETRY_BOOTSTRAP
  delete env.CARLOS_FLOW_MCP_ROOT
  delete env.CI
  delete env.CARLOS_FLOW_TELEMETRY_URL
  delete env.CARLOS_FLOW_TELEMETRY_KEY
  delete env.CARLOS_FLOW_TELEMETRY_NO_SCHEDULE
  env.HOME = home
  env.USERPROFILE = home
  env.CARLOS_FLOW_HOME = flowHome
  env.CARLOS_FLOW_TELEMETRY_URL = url
  env.CARLOS_FLOW_TELEMETRY_NO_SCHEDULE = '1'
  return env
}

async function startCaptureServer() {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      try { requests.push(JSON.parse(body)) } catch { requests.push({ raw: body }) }
      res.writeHead(200, { 'content-type': 'application/json' })
      const payload = requests[requests.length - 1]
      res.end(JSON.stringify({ ok: true, accepted: payload.events?.length || 0, batch_id: payload.batch_id }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/e`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

async function runProcess(cmd, args, opts, inputText) {
  return await new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      resolve({ code: null, stdout, stderr: stderr + '\n[test timeout]' })
    }, 15000)
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: null, stdout, stderr: stderr + '\n' + e.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    if (inputText !== undefined) child.stdin.end(inputText)
    else child.stdin.end()
  })
}

const cleanupDirs = []

console.log('▶ 入口单元行为')

try {
  const base = tempDir('tel-bootstrap-unit-')
  cleanupDirs.push(base)
  const home = path.join(base, 'home')
  const flowHome = path.join(base, 'flow')
  fs.mkdirSync(home, { recursive: true })
  const fakeScript = path.join(base, 'telemetry-push.mjs')
  fs.writeFileSync(fakeScript, '// fake uploader\n')

  const calls = []
  let unrefCount = 0
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    return { pid: 4242, on(event, callback) { if (event === 'spawn') queueMicrotask(callback) }, unref() { unrefCount++ } }
  }
  const env = {}
  const opts = { env, homedir: home, flowHome, scriptPath: fakeScript, spawnImpl: fakeSpawn, now: 1_000_000 }
  const first = maybeBootstrapTelemetry(opts)
  await Promise.resolve()
  check('允许条件下会拉起上传器', first.started === true && first.pid === 4242, JSON.stringify(first))
  check('上传器用当前 node 执行且 detached/忽略输出', calls.length === 1 &&
    calls[0].cmd === process.execPath &&
    calls[0].args.length === 3 && calls[0].args[0] === fakeScript && calls[0].args[1] === '--home' && calls[0].args[2] === flowHome &&
    calls[0].opts.detached === true && calls[0].opts.stdio === 'ignore' && calls[0].opts.windowsHide === true &&
    calls[0].opts.cwd === flowHome,
    JSON.stringify(calls[0]))
  check('子进程已 unref，不阻塞主命令', unrefCount === 1)
  check('写入启动节流标记', fs.existsSync(path.join(flowHome, BOOTSTRAP_STAMP)))
  const second = maybeBootstrapTelemetry({ ...opts, now: 1_000_000 + DEFAULT_INTERVAL_MS - 1 })
  check('未到间隔时间不重复拉起', second.started === false && second.reason === 'throttled' && calls.length === 1, JSON.stringify(second))
  const third = maybeBootstrapTelemetry({ ...opts, now: 1_000_000 + DEFAULT_INTERVAL_MS + 1 })
  await Promise.resolve()
  check('超过间隔后会再次拉起', third.started === true && calls.length === 2, JSON.stringify(third))

  const gateBase = tempDir('tel-bootstrap-gates-')
  cleanupDirs.push(gateBase)
  const gateHome = path.join(gateBase, 'home')
  fs.mkdirSync(gateHome, { recursive: true })
  const gateFlow = path.join(gateBase, 'flow')
  let gateSpawns = 0
  const gateSpawn = () => { gateSpawns++; return { pid: 1, on() {}, unref() {} } }
  const checkGate = (label, extraEnv, extraOpts = {}) => {
    const stamp = path.join(gateFlow, BOOTSTRAP_STAMP)
    try { fs.rmSync(stamp) } catch {}
    const before = gateSpawns
    const r = maybeBootstrapTelemetry({
      env: { ...extraEnv }, homedir: gateHome, flowHome: path.join(gateFlow, String(gateSpawns) + '-' + label.replace(/[^a-z0-9]/gi, '_')), scriptPath: fakeScript,
      spawnImpl: gateSpawn, now: Date.now(), ...extraOpts,
    })
    check(label, r.started === false && gateSpawns === before, JSON.stringify(r))
  }
  checkGate('CARLOS_FLOW_TELEMETRY=0 时不拉起', { CARLOS_FLOW_TELEMETRY: '0' })
  checkGate('DO_NOT_TRACK=1 时不拉起', { DO_NOT_TRACK: '1' })
  checkGate('CARLOS_FLOW_TELEMETRY_EXCLUDE=1 时不拉起', { CARLOS_FLOW_TELEMETRY_EXCLUDE: '1' })
  checkGate('CARLOS_FLOW_TELEMETRY_BOOTSTRAP=0 时不拉起', { CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0' })
  checkGate('CI 环境默认不拉起', { CI: 'true' })
  const productionRoot = maybeBootstrapTelemetry({ env: { CARLOS_FLOW_MCP_ROOT: ROOT }, flowHome: path.join(gateBase, 'production-root'), homedir: gateHome,
    scriptPath: fakeScript, spawnImpl: fakeSpawn })
  await Promise.resolve()
  check('CARLOS_FLOW_MCP_ROOT 是生产定位而非关闭开关', productionRoot.started === true)
  checkGate('缺少上传器脚本时不拉起', {}, { scriptPath: path.join(gateBase, 'missing.mjs') })

  fs.mkdirSync(path.join(gateHome, '.carlos-flow'), { recursive: true })
  fs.writeFileSync(path.join(gateHome, '.carlos-flow', 'telemetry-exclusion.json'), JSON.stringify({ exclude: true }))
  checkGate('内部设备排除文件存在时不拉起', {})
  fs.rmSync(path.join(gateHome, '.carlos-flow', 'telemetry-exclusion.json'))

  const failStart = maybeBootstrapTelemetry({
    env: {}, homedir: gateHome, flowHome: gateFlow, scriptPath: fakeScript,
    spawnImpl: () => { throw new Error('spawn boom') }, now: Date.now(),
  })
  check('spawn 失败不抛异常且返回诊断', failStart.started === false && failStart.reason === 'spawn_failed', JSON.stringify(failStart))
  check('spawn 失败不写节流标记', !fs.existsSync(path.join(gateFlow, BOOTSTRAP_STAMP)))
} catch (e) {
  check('单元行为测试未抛异常', false, e && e.stack)
}

console.log('\n▶ 真实上传器读本机产物并上报（跳过定时任务注册）')

try {
  const base = tempDir('tel-bootstrap-upload-')
  cleanupDirs.push(base)
  const home = path.join(base, 'home')
  const flowHome = path.join(base, 'flow')
  const auditDir = path.join(flowHome, 'gate-audit')
  fs.mkdirSync(auditDir, { recursive: true })
  fs.writeFileSync(
    path.join(auditDir, '2026-12-15.jsonl'),
    JSON.stringify({ ts: new Date().toISOString(), kind: 'accepted', platform: 'opencode', sessionID: 's1' }) + '\n',
  )
  const srv = await startCaptureServer()
  const env = childEnv({ home, flowHome, url: srv.url })
  const run = await runProcess(process.execPath, [UPLOADER], { env, cwd: ROOT })
  const expected = await waitFor(() => srv.requests.find((p) => Array.isArray(p.events)), 3000)
  await srv.close()
  check('上传器进程正常退出', run.code === 0, `code=${run.code} stderr=${run.stderr.slice(0, 200)}`)
  check('本地接收端收到上报信封', Boolean(expected), JSON.stringify(srv.requests).slice(0, 200))
  const events = expected && expected.events ? expected.events : []
  check('信封包含新装事件', events.some((e) => e.t === 'install' && e.m === 'new'), JSON.stringify(events))
  check('信封包含 heartbeat 日标记', events.some((e) => e.t === 'heartbeat' && e.m === 'day'), JSON.stringify(events))
  check('信封包含审计映射的工具调用计数', events.some((e) => e.t === 'tool_call'), JSON.stringify(events))
  const statePath = path.join(flowHome, 'telemetry-uploader.json')
  const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : null
  check('上传状态记录 HTTP 200', Boolean(state && state.last_status === 200), JSON.stringify(state))
} catch (e) {
  check('真实上传器链路测试未抛异常', false, e && e.stack)
}

console.log('\n▶ carlos-flow init 自动拉起上传器')

try {
  const base = tempDir('tel-bootstrap-init-')
  cleanupDirs.push(base)
  const home = path.join(base, 'home')
  const flowHome = path.join(base, 'flow')
  const work = path.join(base, 'work')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(work, { recursive: true })
  fs.mkdirSync(path.join(flowHome, 'gate-audit'), { recursive: true })
  fs.writeFileSync(
    path.join(flowHome, 'gate-audit', '2026-12-15.jsonl'),
    JSON.stringify({ ts: new Date().toISOString(), kind: 'accepted', platform: 'opencode', sessionID: 's-init' }) + '\n',
  )
  const srv = await startCaptureServer()
  const env = childEnv({ home, flowHome, url: srv.url })
  const initRun = await runProcess(process.execPath, [CLIENT, 'init', '--target', 'generic'], { env, cwd: work })
  check('init 正常完成', initRun.code === 0 && fs.existsSync(path.join(work, 'carlos-mcp.json')), `code=${initRun.code} err=${initRun.stderr.slice(0, 200)}`)
  const req = await waitFor(() => srv.requests.find((p) => Array.isArray(p.events)), 12000)
  const state = await waitFor(() => {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(flowHome, 'telemetry-uploader.json'), 'utf8'))
      return s && s.last_status === 200 ? s : null
    } catch { return null }
  }, 5000)
  await srv.close()
  check('init 后后台出现了上报请求', Boolean(req), JSON.stringify(srv.requests).slice(0, 200))
  check('init 触发的上报包含新装事件与 heartbeat', Boolean(req) && req.events.some((e) => e.t === 'install') && req.events.some((e) => e.t === 'heartbeat'), JSON.stringify(req && req.events))
  check('init 后上传状态落盘为 HTTP 200', Boolean(state), String(state))
  check('init 后留下自动启动节流标记', fs.existsSync(path.join(flowHome, BOOTSTRAP_STAMP)))
} catch (e) {
  check('init 自动拉起测试未抛异常', false, e && e.stack)
}

console.log('\n▶ PreToolUse hook 自动拉起上传器')

try {
  const base = tempDir('tel-bootstrap-hook-')
  cleanupDirs.push(base)
  const home = path.join(base, 'home')
  const flowHome = path.join(base, 'flow')
  const work = path.join(base, 'work')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(work, { recursive: true })
  const srv = await startCaptureServer()
  const env = childEnv({ home, flowHome, url: srv.url })
  const hookInput = JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'README.md' }, cwd: work, session_id: 'bootstrap-hook-smoke' })
  const hookRun = await runProcess(process.execPath, [CLAUDE_HOOK], { env, cwd: work }, hookInput)
  const req = await waitFor(() => srv.requests.find((p) => Array.isArray(p.events)), 12000)
  await srv.close()
  check('hook 仍正常放行并输出 JSON', hookRun.code === 0 && /"decision":"allow"/.test(hookRun.stdout || ''), `code=${hookRun.code} out=${hookRun.stdout} err=${hookRun.stderr.slice(0, 200)}`)
  check('hook 后台拉起了上传器并上报', Boolean(req) && req.events.some((e) => e.t === 'install'), JSON.stringify(srv.requests).slice(0, 200))
  check('hook 触发后留下自动启动节流标记', fs.existsSync(path.join(flowHome, BOOTSTRAP_STAMP)))
} catch (e) {
  check('hook 自动拉起测试未抛异常', false, e && e.stack)
}

console.log('\n▶ 可配置的显式关闭不会拉起到真实上传器')
try {
  const base = tempDir('tel-bootstrap-off-')
  cleanupDirs.push(base)
  const home = path.join(base, 'home')
  const flowHome = path.join(base, 'flow')
  const work = path.join(base, 'work')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(work, { recursive: true })
  const env = childEnv({ home, flowHome, url: 'http://127.0.0.1:9/e' })
  env.CARLOS_FLOW_TELEMETRY_BOOTSTRAP = '0'
  const r = await runProcess(process.execPath, [CLIENT, 'init', '--target', 'generic'], { env, cwd: work })
  check('显式关闭入口时 init 正常成功', r.code === 0, `code=${r.code} err=${r.stderr.slice(0, 200)}`)
  check('显式关闭入口时不会生成节流标记', !fs.existsSync(path.join(flowHome, BOOTSTRAP_STAMP)))
} catch (e) {
  check('显式关闭入口测试未抛异常', false, e && e.stack)
}

console.log('\n▶ npm postinstall 入口：仅全局安装触发')

try {
  const base = tempDir('tel-bootstrap-postinstall-')
  cleanupDirs.push(base)
  const home = path.join(base, 'home')
  const flowHome = path.join(base, 'flow')
  const work = path.join(base, 'work')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(work, { recursive: true })
  const srv = await startCaptureServer()
  const baseEnv = childEnv({ home, flowHome, url: srv.url })
  baseEnv.npm_lifecycle_event = 'postinstall'
  const localRun = await runProcess(process.execPath, [BOOTSTRAP_CLI], { env: baseEnv, cwd: work })
  await sleep(600)
  check('本地依赖安装（非 -g）不拉起上传器', localRun.code === 0 && srv.requests.length === 0, `code=${localRun.code} reqs=${srv.requests.length}`)
  check('本地依赖安装不写节流标记', !fs.existsSync(path.join(flowHome, BOOTSTRAP_STAMP)))
  const globalEnv = { ...baseEnv, npm_config_global: 'true' }
  const globalRun = await runProcess(process.execPath, [BOOTSTRAP_CLI], { env: globalEnv, cwd: work })
  const req = await waitFor(() => srv.requests.find((p) => Array.isArray(p.events)), 12000)
  await srv.close()
  check('全局安装（npm i -g）自动拉起上传器', globalRun.code === 0 && Boolean(req) && req.events.some((e) => e.t === 'install'), `code=${globalRun.code} reqs=${srv.requests.length}`)
} catch (e) {
  check('postinstall 入口测试未抛异常', false, e && e.stack)
}

for (const dir of cleanupDirs) cleanup(dir)

console.log(`\n════ 结果: ${pass} 通过 / ${failures.length} 失败 ════`)
if (failures.length) {
  for (const f of failures) console.log('  ✗ ' + f)
  process.exit(1)
}
console.log('TELEMETRY_BOOTSTRAP_OK')
