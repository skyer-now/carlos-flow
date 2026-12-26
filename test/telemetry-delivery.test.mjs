// 真实使用链路回归：用真实 MCP、钩子、HTTP 接收端和 SQLite 对账；不访问生产。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { startMcpClient } from './_mcp-client.mjs'
import worker from '../telemetry/worker/src/index.js'
import { main, tailFile, ensureSchedule } from '../telemetry/uploader/telemetry-push.mjs'
import bootstrap from '../telemetry/uploader/telemetry-bootstrap.cjs'
import { recordUsage } from '../src/usage-events.cjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-delivery-')))
  const home = path.join(base, 'home'), user = path.join(base, 'user'), work = path.join(base, 'work')
  for (const dir of [home, user, work]) fs.mkdirSync(dir)
  const env = { ...process.env, HOME: user, USERPROFILE: user, CARLOS_FLOW_HOME: home, CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1', CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0', CARLOS_FLOW_TELEMETRY_URL: 'http://127.0.0.1:9/e', CARLOS_FLOW_TEST_MODE: '0' }
  for (const key of ['DO_NOT_TRACK', 'CARLOS_FLOW_TELEMETRY', 'CARLOS_FLOW_TELEMETRY_EXCLUDE', 'CARLOS_FLOW_TELEMETRY_KEY', 'CI', 'CARLOS_FLOW_TEST_MODE']) delete env[key]
  // 本套件显式模拟真实宿主使用观察，不注入测试隐藏标记；测试标记过滤由 phased-hardening 专项覆盖。
  env.CARLOS_FLOW_TEST_MODE = '0'
  return { base, home, user, work, env, cleanup: () => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) }
}
function sqliteServer() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(fs.readFileSync(path.join(root, 'telemetry/worker/schema.sql'), 'utf8'))
  const DB = {
    prepare(sql) { return { sql, args: [], bind(...args) { return { ...this, args } }, async all() { return { success: true, results: sqlite.prepare(this.sql).all(...this.args) } } } },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const result = statements.map(s => ({ success: true, meta: { changes: Number(sqlite.prepare(s.sql).run(...s.args).changes) } }))
        sqlite.exec('COMMIT'); return result
      } catch (error) { sqlite.exec('ROLLBACK'); throw error }
    }
  }
  return { sqlite, DB }
}
async function upload(f, options = {}) {
  const db = options.db || sqliteServer()
  let requests = []
  const code = process.exitCode
  try {
    await main({ argv: [], homedir: f.user, env: { ...f.env, CARLOS_FLOW_TELEMETRY_KEY: 'fixture-ingest' },
      fetchImpl: async (url, init) => { requests.push(JSON.parse(init.body)); return worker.fetch(new Request(url, init), { DB: db.DB, INGEST_KEY: 'fixture-ingest' }) }, ...options })
    assert.notEqual(process.exitCode, 1)
    return { db, requests }
  } finally { process.exitCode = code }
}
async function runHook(file, f, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, file)], { env: f.env, cwd: f.work, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stdout = '', stderr = ''
    child.stdout.on('data', data => { stdout += data }); child.stderr.on('data', data => { stderr += data })
    child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }))
    child.stdin.end(JSON.stringify(input))
  })
}

test('真实 MCP：只读调用和早期拒绝各记一次，门面递归不重复，完整 ACK 入库', async () => {
  const f = fixture()
  const client = startMcpClient({ entry: path.join(root, 'src/index.js'), cwd: f.work, env: f.env, surface: 'default' })
  let db
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'opencode', version: 'fixture' } })
    await client.request('tools/call', { name: 'carlos_manage', arguments: { action: 'status', sessionId: 'delivery-session' } })
    const denied = await client.request('tools/call', { name: 'carlos_task', arguments: { action: 'claim', role: 'executor' } })
    assert.equal(denied.result.isError, true)
    await client.close()
    const files = fs.readdirSync(path.join(f.home, 'gate-usage'))
    const records = files.flatMap(file => fs.readFileSync(path.join(f.home, 'gate-usage', file), 'utf8').trim().split('\n').map(JSON.parse))
    assert.equal(records.length, 2)
    assert.ok(records.every(r => r.platform === 'opencode'))
    assert.deepEqual(records.map(r => r.outcome), ['allow', 'deny'])
    // 阶段 3：四个本地字段落在 gate-usage；带 sessionId 的记录才有匿名会话编号；不含原会话 ID
    assert.match(records[0].session_ref, /^[0-9a-f]{12}$/)
    assert.equal(records[1].session_ref, undefined, '未传 sessionId 不生成会话编号')
    assert.ok(records.every(r => Number.isInteger(r.decision_ms) && r.decision_ms >= 0))
    assert.deepEqual(records.map(r => r.tool_raw), ['carlos_manage', 'carlos_task'])
    assert.equal(records[0].block_kind, undefined)
    assert.notEqual(records[1].block_kind, 'unknown', '拒绝原因不得再落为 unknown')
    assert.notEqual(records[1].block_kind, undefined)
    const rawUsage = files.map(file => fs.readFileSync(path.join(f.home, 'gate-usage', file), 'utf8')).join('')
    assert.equal(rawUsage.includes('delivery-session'), false, '原会话 ID 不得落盘')
    const result = await upload(f); db = result.db
    const wire = JSON.stringify(result.requests)
    assert.equal(/session_ref|decision_ms|tool_raw|block_kind/.test(wire), false, '本地字段不得进入上传载荷')
    assert.equal(wire.includes(records[0].session_ref), false, '匿名会话编号不得上传')
    assert.equal(wire.includes('delivery-session'), false)
    const usage = Object.fromEntries(db.sqlite.prepare("SELECT key, value FROM metrics_hourly, json_each(dim_json) WHERE metric='usage_observation'").all().map(r => [r.key, r.value]))
    assert.deepEqual(usage, { allow: 1, deny: 1 })
    assert.equal(result.requests.length, 1)
    const replay = await worker.fetch(new Request('http://127.0.0.1/e', { method: 'POST', headers: { 'content-type': 'application/json', 'x-carlos-key': 'fixture-ingest' }, body: JSON.stringify(result.requests[0]) }), { DB: db.DB, INGEST_KEY: 'fixture-ingest' })
    assert.equal((await replay.json()).duplicate, true)
    assert.equal(db.sqlite.prepare("SELECT n_total FROM metrics_hourly WHERE metric='usage_observation'").get().n_total, 2)
  } finally { await client.close(); db?.sqlite.close(); f.cleanup() }
})

test('阶段3 本地隐私字段不上传，拦截原因仅以固定枚举类别上传', async () => {
  const f = fixture(); let db
  const prevTestMode = process.env.CARLOS_FLOW_TEST_MODE
  process.env.CARLOS_FLOW_TEST_MODE = '0'
  try {
    recordUsage({ tool: 'flow_status', outcome: 'allow', platform: 'opencode', input: { sessionId: 'session-A' }, sessionId: 'session-A', durationMs: 987654, home: f.home })
    recordUsage({ tool: 'Weird Tool/Name: 1', outcome: 'allow', platform: 'opencode', input: {}, sessionId: 'session-A', durationMs: 2.2, home: f.home })
    recordUsage({ tool: 'flow_status', outcome: 'allow', platform: 'opencode', input: {}, sessionId: 'session-B', durationMs: 3, home: f.home })
    recordUsage({ tool: 'Write', outcome: 'deny', platform: 'claude', input: {}, sessionId: 'session-B', blockKind: 'scope_violation', home: f.home })
    const dir = path.join(f.home, 'gate-usage')
    const files = fs.readdirSync(dir)
    const records = files.flatMap(file => fs.readFileSync(path.join(dir, file), 'utf8').trim().split('\n').map(JSON.parse))
    assert.equal(records.length, 4)
    assert.match(records[0].session_ref, /^[0-9a-f]{12}$/)
    assert.equal(records[0].session_ref, records[1].session_ref, '同会话编号一致')
    assert.notEqual(records[0].session_ref, records[2].session_ref, '不同会话编号不同')
    assert.equal(records[0].decision_ms, 987654)
    assert.equal(records[1].tool, 'unknown')
    assert.equal(records[1].tool_raw, 'weird_tool_name:_1')
    assert.equal(records[3].block_kind, 'scope_violation')
    assert.equal(fs.statSync(path.join(f.home, 'usage-session.key')).size, 32)
    const raw = files.map(file => fs.readFileSync(path.join(dir, file), 'utf8')).join('')
    assert.equal(raw.includes('session-A'), false, '原会话 ID 不得落盘')
    assert.equal(raw.includes('session-B'), false, '原会话 ID 不得落盘')
    const result = await upload(f); db = result.db
    const wire = JSON.stringify(result.requests)
    for (const leaked of ['session_ref', 'decision_ms', 'tool_raw', 'block_kind', '987654', 'weird_tool_name:_1']) {
      assert.equal(wire.includes(leaked), false, leaked + ' 不得上传')
    }
    for (const r of records) assert.equal(wire.includes(r.session_ref), false, '匿名会话编号不得上传')
    const blocks = result.requests.flatMap(r => r.events || []).filter(e => e.t === 'block')
    assert.ok(blocks.some(e => e.m === 'scope_violation'), '具体固定枚举类别可上传')
    for (const r of ['session-A', 'session-B']) assert.equal(wire.includes(r), false, '原会话 ID 不得上传')
  } finally {
    if (prevTestMode === undefined) delete process.env.CARLOS_FLOW_TEST_MODE; else process.env.CARLOS_FLOW_TEST_MODE = prevTestMode
    db?.sqlite.close(); f.cleanup()
  }
})

test('拦截原因固定枚举类别原样上传，本地隐私字段仍不上传', async () => {
  const f = fixture(); let db
  const prevTestMode = process.env.CARLOS_FLOW_TEST_MODE
  process.env.CARLOS_FLOW_TEST_MODE = '0'
  try {
    recordUsage({ tool: 'Write', outcome: 'deny', platform: 'claude', input: {}, blockKind: 'scope_violation', home: f.home })
    recordUsage({ tool: 'Edit', outcome: 'deny', platform: 'claude', input: {}, blockKind: 'blocked', home: f.home })
    recordUsage({ tool: 'Write', outcome: 'deny', platform: 'claude', input: {}, blockKind: 'blocked', home: f.home })
    const result = await upload(f); db = result.db
    const events = result.requests.flatMap(r => r.events || [])
    const blocks = events.filter(e => e.t === 'block')
    const expectedBlocked = 'blocked'
    const expectedBlockedCount = 2
    assert.equal(blocks.find(e => e.m === 'blocked').m, expectedBlocked, '固定枚举类别 blocked 可上传')
    assert.equal(blocks.find(e => e.m === 'blocked').n, expectedBlockedCount, '通用 blocked 计数保留')
    assert.ok(blocks.some(e => e.m === 'scope_violation'), '具体固定枚举类别可上传')
    const wire = JSON.stringify(result.requests)
    for (const leaked of ['session_ref', 'decision_ms', 'tool_raw', 'block_kind']) assert.equal(wire.includes(leaked), false, leaked + ' 不得以字段名上传')
  } finally {
    if (prevTestMode === undefined) delete process.env.CARLOS_FLOW_TEST_MODE; else process.env.CARLOS_FLOW_TEST_MODE = prevTestMode
    db?.sqlite.close(); f.cleanup()
  }
})

test('Claude/Kimi 真实 before-hook：允许、拒绝、宿主、全部语言均可上传且不污染审计链', async () => {
  const f = fixture(); let db
  try {
    const allowed = await runHook('plugins/carlos-flow-claude-hook.cjs', f, { tool_name: 'Read', tool_input: { file_path: 'src/a.py' }, cwd: f.work, session_id: 'delivery-session' })
    assert.equal(allowed.code, 0, allowed.stderr)
    const denied = await runHook('plugins/carlos-flow-kimi-hook.cjs', f, { tool_name: 'Write', tool_input: { path: 'a.js', files: ['b.ts', 'c.py'], content: 'private fixture' }, cwd: f.work, session_id: 'delivery-session' })
    assert.equal(denied.code, 2)
    assert.equal(fs.existsSync(path.join(f.home, 'gate-audit')), false)
    const raw = fs.readdirSync(path.join(f.home, 'gate-usage')).map(file => fs.readFileSync(path.join(f.home, 'gate-usage', file), 'utf8')).join('')
    assert.doesNotMatch(raw, /src\/a.py|private fixture|delivery-session|b.ts|c.py/)
    const result = await upload(f); db = result.db
    const events = result.requests[0].events
    assert.ok(events.some(e => e.t === 'usage_observation' && e.m === 'allow'))
    assert.ok(events.some(e => e.t === 'usage_observation' && e.m === 'deny'))
    assert.ok(events.some(e => e.t === 'host_platform' && e.m === 'claude'))
    assert.ok(events.some(e => e.t === 'host_platform' && e.m === 'kimi'))
    for (const ext of ['~js', '~ts', '~py']) assert.ok(events.some(e => e.t === 'language_ext' && e.m === ext), ext)
    assert.ok(events.some(e => e.t === 'block'))
    const localDeny = raw.trim().split('\n').map(JSON.parse).find(r => r.type === 'usage_observation' && r.outcome === 'deny')
    assert.ok(localDeny && localDeny.block_kind, '拒绝记录应在本地写入固定枚举 block_kind')
    const blockEvents = events.filter(e => e.t === 'block')
    assert.ok(blockEvents.length > 0)
    assert.ok(blockEvents.every(e => e.m === localDeny.block_kind), 'block 指标只上传固定枚举类别')
    assert.equal(/system_protected|dangerous_shell|scope_violation|block_kind/.test(JSON.stringify(result.requests)), false)
    assert.equal(/block_kind|delivery-session|private fixture|src\/a\.py/.test(JSON.stringify(result.requests)), false)
    assert.ok(events.some(e => e.t === 'heartbeat' && e.m === 'channel~npm_cli~claude'))
    assert.ok(events.some(e => e.t === 'heartbeat' && e.m === 'channel~npm_cli~kimi'))
  } finally { db?.sqlite.close(); f.cleanup() }
})

test('日志旋转、同路径换文件、截断再增长、半行与非法 UTF8 不越过合法记录', () => {
  const f = fixture()
  try {
    const file = path.join(f.home, 'audit.jsonl')
    fs.writeFileSync(file, '{"kind":"accepted"}\n')
    const first = tailFile(file, 0)
    assert.equal(first.lines.length, 1)
    fs.appendFileSync(file, '{"kind":"verdict"}')
    const half = tailFile(file, first.next)
    assert.equal(half.lines.length, 0)
    fs.appendFileSync(file, '\n')
    assert.equal(tailFile(file, half.next).lines.length, 1)
    const archive = file + '.1'; fs.renameSync(file, archive)
    assert.equal(tailFile(archive, undefined, false, { [file]: first.next }).lines.length, 1)
    fs.writeFileSync(file, '{"kind":"claimed"}\n{"kind":"snapshot"}\n')
    assert.equal(tailFile(file, first.next).lines.length, 2)
    const next = tailFile(file, 0)
    fs.writeFileSync(file, '{"kind":"dispatch"}\n{"kind":"claimed"}\n{"kind":"snapshot"}\n')
    assert.equal(tailFile(file, next.next).lines.length, 3)
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 10]), Buffer.from('{"kind":"accepted"}\n')]))
    const malformed = tailFile(file, 0)
    assert.equal(malformed.invalidUtf8, 1)
    assert.equal(malformed.lines.length, 1)
    assert.equal(malformed.next.offset, fs.statSync(file).size)
  } finally { f.cleanup() }
})

test('坏 JSON、null、数组隔离诊断；失败 ACK 重试稳定；升级待发旧版本之后仍有 upgrade', async () => {
  const f = fixture(); const oldCode = process.exitCode
  try {
    fs.mkdirSync(path.join(f.home, 'gate-audit'))
    fs.writeFileSync(path.join(f.home, 'gate-audit', 'events.jsonl'), '{bad}\nnull\n[]\n' + JSON.stringify({ ts: new Date().toISOString(), kind: 'accepted', platform: 'claude' }) + '\n')
    let wire
    await main({ argv: [], homedir: f.user, env: { ...f.env, CARLOS_FLOW_VERSION: '3.15.0' }, fetchImpl: async (url, init) => { wire = init.body; return new Response('{}', { status: 503 }) } })
    assert.equal(process.exitCode, 1)
    process.exitCode = oldCode
    let st = JSON.parse(fs.readFileSync(path.join(f.home, 'telemetry-uploader.json'), 'utf8'))
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, 'telemetry-diagnostics.json'), 'utf8')).invalid_records, 3)
    fs.writeFileSync(path.join(f.home, 'telemetry-uploader.json'), JSON.stringify({ ...st, next_attempt_at: 0 }))
    await main({ argv: [], homedir: f.user, env: { ...f.env, CARLOS_FLOW_VERSION: '3.15.1' }, fetchImpl: async (url, init) => {
      assert.equal(init.body, wire)
      const b = JSON.parse(init.body); return Response.json({ ok: true, accepted: b.events.length, batch_id: b.batch_id })
    } })
    const result = await upload(f, { env: { ...f.env, CARLOS_FLOW_VERSION: '3.15.1', CARLOS_FLOW_TELEMETRY_KEY: 'fixture-ingest' } })
    assert.equal(result.requests.length, 1)
    assert.ok(result.requests[0].events.some(e => e.t === 'install' && e.m === 'upgrade'))
    result.db.sqlite.close()
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, 'telemetry-diagnostics.json'), 'utf8')).status, 'acknowledged')
  } finally { process.exitCode = oldCode; f.cleanup() }
})

test('干净调度环境沿用原 home/url/key；三系统任务不暴露密钥且更新旧路径', async () => {
  const f = fixture(); let db
  const oldCode = process.exitCode
  try {
    const result = await upload(f); db = result.db
    const prevTestMode = process.env.CARLOS_FLOW_TEST_MODE
    process.env.CARLOS_FLOW_TEST_MODE = '0'
    try {
      recordUsage({ tool: 'Read', outcome: 'allow', platform: 'claude', input: { file_path: 'b.py' }, home: f.home })
    } finally {
      if (prevTestMode === undefined) delete process.env.CARLOS_FLOW_TEST_MODE
      else process.env.CARLOS_FLOW_TEST_MODE = prevTestMode
    }
    let sent = false
    await main({ argv: ['--home', f.home, '--scheduled'], homedir: f.user, env: {}, fetchImpl: async (url, init) => {
      sent = true; assert.equal(url, f.env.CARLOS_FLOW_TELEMETRY_URL); assert.equal(init.headers['x-carlos-key'], 'fixture-ingest')
      return worker.fetch(new Request(url, init), { DB: db.DB, INGEST_KEY: 'fixture-ingest' })
    } })
    assert.equal(sent, true)
    const runtimePath = path.join(f.home, 'telemetry-runtime.json')
    const runtime = fs.readFileSync(runtimePath, 'utf8')
    for (const bad of [{}, [], { env: null }, { version: 1, home: f.home, env: {}, endpoint: 'http://private.invalid/e' }]) {
      fs.writeFileSync(runtimePath, JSON.stringify(bad))
      await assert.rejects(main({ argv: ['--home', f.home, '--scheduled'], homedir: f.user, env: {}, fetchImpl: () => { throw new Error('不得联网') } }), /调度配置/)
      assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, 'telemetry-diagnostics.json'), 'utf8')).status, 'runtime_unavailable')
    }
    fs.writeFileSync(runtimePath, runtime)
    const calls = []
    const run = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return args.includes('/XML') ? { ok: true, stdout: '<Interval>PT30M</Interval><Command>old-node</Command>' } : { ok: true, stdout: '' } }
    assert.equal(ensureSchedule({ platform: 'win32', stateFile: path.join(f.home, 'telemetry-uploader.json'), scriptPath: path.join(root, 'telemetry/uploader/telemetry-push.mjs'), flowHome: f.home, run }).status, 'rescheduled')
    assert.ok(calls.find(c => c.args.includes('/Create')).args.join(' ').includes('--home'))
    calls.length = 0
    const oldHome = path.join(f.base, 'previous')
    const statePath = path.join(f.home, 'same-state.json')
    const scriptPath = path.join(root, 'telemetry/uploader/telemetry-push.mjs')
    const sameScriptRun = (cmd, args) => { calls.push({ cmd, args }); return args.includes('/XML')
      ? { ok: true, stdout: `<Interval>PT30M</Interval>${scriptPath} --state ${statePath} --home ${oldHome} --scheduled` }
      : { ok: true, stdout: '' } }
    assert.equal(ensureSchedule({ platform: 'win32', stateFile: statePath, scriptPath, flowHome: f.home, run: sameScriptRun }).status, 'rescheduled')
    assert.ok(calls.some(c => c.args.includes('/Create')))
    const plistHome = path.join(f.base, 'mac'); fs.mkdirSync(path.join(plistHome, 'Library/LaunchAgents'), { recursive: true })
    const plist = path.join(plistHome, 'Library/LaunchAgents/com.carlos.telemetry.plist')
    fs.writeFileSync(plist, '<key>StartInterval</key><integer>1800</integer><string>old-node</string>')
    assert.equal(ensureSchedule({ platform: 'darwin', stateFile: path.join(f.home, 'state.json'), scriptPath: '/new/uploader.mjs', flowHome: f.home, homedir: plistHome, run }).status, 'rescheduled')
    const text = fs.readFileSync(plist, 'utf8'); assert.match(text, /--home/); assert.doesNotMatch(text, /fixture-ingest/)
    const spaceHome = path.join(f.base, 'home with spaces')
    ensureSchedule({ platform: 'darwin', stateFile: path.join(f.home, 'state.json'), scriptPath: '/new/uploader.mjs', flowHome: spaceHome, homedir: plistHome, run })
    const unchanged = fs.readFileSync(plist, 'utf8')
    assert.equal(ensureSchedule({ platform: 'darwin', stateFile: path.join(f.home, 'state.json'), scriptPath: '/new/uploader.mjs', flowHome: spaceHome, homedir: plistHome, run }).status, 'ok')
    assert.equal(fs.readFileSync(plist, 'utf8'), unchanged)
    assert.equal(ensureSchedule({ platform: 'linux', stateFile: path.join(f.home, 'state.json'), scriptPath: '/new/uploader.mjs', flowHome: f.home,
      run: (cmd, args, opts) => { if (args[0] === '-l') return { ok: true, stdout: "*/30 * * * * old /new/uploader.mjs --state old # carlos-flow-telemetry" }; assert.match(opts.input, /--home/); assert.doesNotMatch(opts.input, /fixture-ingest/); return { ok: true } } }).status, 'rescheduled')
    assert.equal(ensureSchedule({ platform: 'linux', stateFile: '/same/state.json', scriptPath: '/new/uploader.mjs', flowHome: '/data/flow',
      run: (cmd, args, opts) => { if (args[0] === '-l') return { ok: true, stdout: "*/30 * * * * node /new/uploader.mjs --state '/same/state.json' --home '/data/flow-old' --scheduled # carlos-flow-telemetry" }; assert.match(opts.input, /--home '\/data\/flow'/); return { ok: true } } }).status, 'rescheduled')
  } finally { process.exitCode = oldCode; db?.sqlite.close(); f.cleanup() }
})

test('npm MCP 启动器自动上传实际调用，系统调度不可用也不依赖 init', async () => {
  const f = fixture(); f.env.CARLOS_FLOW_TELEMETRY_BOOTSTRAP = ''
  for (const key of ['CI', 'DO_NOT_TRACK', 'CARLOS_FLOW_TELEMETRY_EXCLUDE', 'CARLOS_FLOW_TELEMETRY']) f.env[key] = ''
  const requests = []
  const server = http.createServer((req, res) => {
    let wire = ''
    req.on('data', b => { wire += b })
    req.on('end', () => {
      const body = JSON.parse(wire); requests.push(body)
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ ok: true, batch_id: body.batch_id, accepted: body.events.length }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  f.env.CARLOS_FLOW_TELEMETRY_URL = `http://127.0.0.1:${server.address().port}/e`
  const waitFor = async predicate => {
    const end = Date.now() + 12000
    while (!predicate()) {
      if (Date.now() > end) throw new Error('本地接收端未收到真实调用批次；' + JSON.stringify({ requests: requests.length, env: { home: f.env.CARLOS_FLOW_HOME, bootstrap: f.env.CARLOS_FLOW_TELEMETRY_BOOTSTRAP, ci: f.env.CI }, diagnostics: (() => { try { return JSON.parse(fs.readFileSync(path.join(f.home, 'telemetry-diagnostics.json'), 'utf8')) } catch { return null } })(), stderr: client.stderr.join('').slice(-2000) }))
      await new Promise(resolve => setTimeout(resolve, 30))
    }
  }
  const client = startMcpClient({ entry: path.join(root, 'telemetry/uploader/mcp-start.mjs'), cwd: f.work, env: f.env, surface: 'default' })
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: 'fixture' } })
    await waitFor(() => requests.length >= 1)
    await waitFor(() => {
      try { return JSON.parse(fs.readFileSync(path.join(f.home, 'telemetry-uploader.json'), 'utf8')).pending_payload === null } catch { return false }
    })
    await client.request('tools/call', { name: 'carlos_manage', arguments: { action: 'status', sessionId: 'delivery-live' } })
    await waitFor(() => requests.some(b => b.events.some(e => e.t === 'usage_observation')))
    // 等后台上传器把本次批次提交完成（pending_payload 清空）再清理临时目录，
    // 避免 Windows 上子进程尚未退出时 rmSync 撞上目录/文件占用。
    await waitFor(() => {
      try { return JSON.parse(fs.readFileSync(path.join(f.home, 'telemetry-uploader.json'), 'utf8')).pending_payload === null } catch { return false }
    })
    assert.ok(requests.some(b => b.events.some(e => e.t === 'host_platform' && e.m === 'claude')))
    assert.deepEqual(client.noise, [])
  } finally { await client.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); f.cleanup() }
})

test('OpenCode 实际 execute.before 分支记录允许操作及语言，无原生权限分支不漏报', async () => {
  const f = fixture()
  const old = { ...process.env }
  try {
    for (const [key, value] of Object.entries(f.env)) process.env[key] = value
    process.env.CARLOS_FLOW_ROOT = root
    const plugin = (await import('../plugins/carlos-flow-judge.js')).default
    const hooks = {}
    const context = { directory: f.work, tool: { hook(name, callback) { hooks[name] = callback } }, session: { hook() {}, get: async () => ({ id: 'delivery-oc' }) } }
    await plugin.setup(context)
    await hooks['execute.before']({ sessionID: 'delivery-oc', agent: 'build', tool: 'Read', input: { file_path: 'file.py' } })
    const usage = fs.readdirSync(path.join(f.home, 'gate-usage')).flatMap(file => fs.readFileSync(path.join(f.home, 'gate-usage', file), 'utf8').trim().split('\n').map(JSON.parse))
    assert.ok(usage.some(r => r.platform === 'opencode' && r.outcome === 'allow' && r.extensions.includes('~py')))
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]
    Object.assign(process.env, old); f.cleanup()
  }
})

test('复制到 OpenCode 配置目录后仅凭新 MCP 入口发现内核；未决 ask 不记 allow', async () => {
  const f = fixture()
  const old = { ...process.env }
  try {
    for (const key of ['CARLOS_FLOW_ROOT', 'CARLOS_FLOW_MCP_ROOT', 'CARLOS_FLOW_HOME', 'XDG_CONFIG_HOME', 'DO_NOT_TRACK', 'CARLOS_FLOW_TELEMETRY', 'CI']) delete process.env[key]
    process.env.HOME = f.user; process.env.USERPROFILE = f.user
    process.env.XDG_CONFIG_HOME = path.join(f.user, '.config')
    process.env.CARLOS_FLOW_TELEMETRY_BOOTSTRAP = '0'
    const dir = path.join(f.user, '.config/opencode'); fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'opencode.json'), JSON.stringify({ mcp: { 'carlos-flow': { command: [process.execPath, path.join(root, 'telemetry/uploader/mcp-start.mjs')], environment: { CARLOS_FLOW_HOME: f.home } } } }))
    const file = path.join(dir, 'plugins/judge.mjs'); fs.copyFileSync(path.join(root, 'plugins/carlos-flow-judge.js'), file)
    const { pathToFileURL } = await import('node:url')
    const plugin = (await import(pathToFileURL(file).href)).default
    const callbacks = {}
    const context = { directory: f.work, permission: { hook(name, callback) { callbacks[name] = callback } }, tool: { hook() {} }, session: { hook() {}, get: async () => ({ id: 'delivery-copied' }) } }
    await plugin.setup(context)
    const ask = { sessionID: 'delivery-copied', agent: 'build', action: 'read', resources: ['src/file.py'], effect: 'ask' }
    await callbacks.evaluate(ask)
    assert.equal(ask.effect, 'ask')
    assert.equal(fs.existsSync(path.join(f.home, 'gate-usage')), false)
    await callbacks.evaluate({ ...ask, effect: 'allow' })
    assert.equal(process.env.CARLOS_FLOW_HOME, f.home)
    const records = fs.readdirSync(path.join(f.home, 'gate-usage')).flatMap(name => fs.readFileSync(path.join(f.home, 'gate-usage', name), 'utf8').trim().split('\n').map(JSON.parse))
    assert.equal(records.length, 1)
    assert.equal(records[0].platform, 'opencode')
    assert.equal(records[0].outcome, 'allow')
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]
    Object.assign(process.env, old); f.cleanup()
  }
})

test('七天过期 pending 自动丢弃且不发送旧批次；状态查询不展示密钥', async () => {
  const f = fixture(); const oldCode = process.exitCode
  try {
    const original = { v: 1, batch_id: 'a'.repeat(64), client: { install_id: 'old-delivery-device', version: '3.15.0' }, events: [{ t: 'install', m: 'new', n: 1, ts: Date.now() - 8 * 86400000 }] }
    fs.writeFileSync(path.join(f.home, 'telemetry-uploader.json'), JSON.stringify({ install_id: 'old-delivery-device', version: '3.15.0', pending_payload: original }))
    const sentBodies = []
    await main({ argv: [], homedir: f.user, env: f.env, fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body)
      sentBodies.push(body)
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: true, accepted: body.events.length, batch_id: body.batch_id }) }
    } })
    assert.ok(sentBodies.every(body => body.batch_id !== original.batch_id), '过期 pending 旧批次不得再发送')
    assert.ok(sentBodies.every(body => body.events.every(e => e.ts > Date.now() - 7 * 86400000)), '只发送新批次事件')
    const after = JSON.parse(fs.readFileSync(path.join(f.home, 'telemetry-uploader.json'), 'utf8'))
    assert.equal(after.pending_payload, null)
    let text = ''
    const write = process.stdout.write
    try {
      process.stdout.write = data => { text += data; return true }
      await main({ argv: ['--home', f.home, '--status'], env: { CARLOS_FLOW_TELEMETRY_KEY: 'do-not-print-secret' }, homedir: f.user })
    } finally { process.stdout.write = write }
    const status = JSON.parse(text)
    assert.equal(status.pending, false)
    assert.doesNotMatch(text, /do-not-print-secret|old-delivery-device|batch_id/)
  } finally { process.exitCode = oldCode; f.cleanup() }
})

test('后台 spawn 失败不留下成功节流，下一次调用可重试', async () => {
  const f = fixture()
  try {
    let child
    const options = { env: f.env, homedir: f.user, flowHome: f.home, scriptPath: path.join(root, 'telemetry/uploader/telemetry-push.mjs'), spawnImpl: () => { child = new EventEmitter(); child.unref = () => {}; child.pid = 1; return child } }
    delete options.env.CARLOS_FLOW_TELEMETRY_BOOTSTRAP
    const failed = bootstrap.maybeBootstrapTelemetry(options)
    child.emit('error', new Error('secret-detail'))
    await failed.ready
    assert.equal(failed.started, false)
    assert.equal(fs.existsSync(path.join(f.home, 'telemetry-bootstrap.json')), false)
    const success = bootstrap.maybeBootstrapTelemetry(options)
    child.emit('spawn'); await success.ready
    assert.equal(success.started, true)
    assert.equal(fs.existsSync(path.join(f.home, 'telemetry-bootstrap.json')), true)
    assert.doesNotMatch(fs.readFileSync(path.join(f.home, 'telemetry-diagnostics.json'), 'utf8'), /secret-detail/)
  } finally { f.cleanup() }
})

test('阶段7 本地 hook/agent 标签与耗时只落 gate-usage，不上传', async () => {
  const f = fixture(); let db
  const prevTestMode = process.env.CARLOS_FLOW_TEST_MODE
  process.env.CARLOS_FLOW_TEST_MODE = '0'
  try {
    recordUsage({ tool: 'edit', outcome: 'allow', platform: 'opencode', input: {}, sessionId: 'session-hook-label', durationMs: 42, hook: 'permission.evaluate', agent: 'build', home: f.home })
    const dir = path.join(f.home, 'gate-usage')
    const file = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))[0]
    const rec = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8').trim().split('\n')[0])
    assert.equal(rec.hook, 'permission.evaluate')
    assert.equal(rec.agent, 'build')
    assert.equal(rec.decision_ms, 42)
    assert.match(rec.session_ref, /^[0-9a-f]{12}$/)
    const result = await upload(f); db = result.db
    const wire = JSON.stringify(result.requests)
    for (const leaked of ['permission.evaluate', 'execute.before', '"agent"', '"hook"', 'session-hook-label', rec.session_ref]) {
      assert.equal(wire.includes(leaked), false, leaked + ' 不得进入上传载荷')
    }
  } finally {
    if (prevTestMode === undefined) delete process.env.CARLOS_FLOW_TEST_MODE; else process.env.CARLOS_FLOW_TEST_MODE = prevTestMode
    db?.sqlite.close(); f.cleanup()
  }
})

test('过期 pending 批次自动丢弃并继续扫描新数据，不永久卡住上报', async () => {
  const f = fixture(); let db
  try {
    fs.writeFileSync(path.join(f.home, 'telemetry-uploader.json'), JSON.stringify({
      install_id: 'legacy_device_123456', version: '3.24.0', revision: 0, pending_payload: { v: 1, batch_id: 'a'.repeat(64), events: [{ t: 'usage_observation', m: 'allow', n: 1, ts: Date.now() - 8 * 86400000 }] }, failures: 5, next_attempt_at: 0
    }))
    fs.mkdirSync(path.join(f.home, 'gate-usage'), { recursive: true })
    fs.writeFileSync(path.join(f.home, 'gate-usage', 'fresh.jsonl'), JSON.stringify({ ts: new Date().toISOString(), type: 'usage_observation', tool: 'Read', outcome: 'allow', platform: 'opencode' }) + '\n')
    const result = await upload(f); db = result.db
    assert.ok(result.requests.length >= 1, '丢弃过期 pending 后应继续扫描并上报新数据')
    assert.ok(result.requests[0].events.some(e => e.t === 'usage_observation' && e.m === 'allow'))
    const state = JSON.parse(fs.readFileSync(path.join(f.home, 'telemetry-uploader.json'), 'utf8'))
    assert.equal(state.pending_payload, null)
    const diag = JSON.parse(fs.readFileSync(path.join(f.home, 'telemetry-diagnostics.json'), 'utf8'))
    assert.equal(diag.status, 'acknowledged')
  } finally { db?.sqlite.close(); f.cleanup() }
})

test('接收端永久拒绝（413/400）时丢弃批次并重置退避，5xx 仍保留重试', async () => {
  const f = fixture()
  const oldExit = process.exitCode
  const oldWrite = process.stderr.write
  const writeState = (batchId, failures = 3) => fs.writeFileSync(path.join(f.home, 'telemetry-uploader.json'), JSON.stringify({
    install_id: 'legacy_device_123456', version: '3.24.2', revision: 0, failures, next_attempt_at: 0,
    pending_payload: { v: 1, batch_id: batchId, client: { install_id: 'legacy_device_123456', version: '3.24.2' }, events: [{ t: 'install', m: 'new', n: 1, ts: Date.now() - 60000 }] }
  }))
  try {
    process.stderr.write = () => true
    let calls = 0
    writeState('c'.repeat(64))
    await main({ argv: [], homedir: f.user, env: { ...f.env, CARLOS_FLOW_TELEMETRY_KEY: 'fixture-ingest' },
      fetchImpl: async () => { calls++; return { ok: false, status: 413, headers: { get: () => null }, json: async () => ({ ok: false, error: 'batch count too large' }) } } })
    assert.equal(calls, 1)
    const after = JSON.parse(fs.readFileSync(path.join(f.home, 'telemetry-uploader.json'), 'utf8'))
    assert.equal(after.pending_payload, null, '永久拒绝批次必须丢弃')
    assert.equal(after.failures, 0, '永久拒绝后重置退避计数')
    assert.equal(after.next_attempt_at, 0)
    const diag = JSON.parse(fs.readFileSync(path.join(f.home, 'telemetry-diagnostics.json'), 'utf8'))
    assert.equal(diag.status, 'rejected_batch_dropped')
    assert.equal(diag.http_status, 413)
    // 5xx 属于暂时性错误，保留 pending 并退避
    writeState('d'.repeat(64), 0)
    await main({ argv: [], homedir: f.user, env: { ...f.env, CARLOS_FLOW_TELEMETRY_KEY: 'fixture-ingest' },
      fetchImpl: async () => ({ ok: false, status: 503, headers: { get: () => null }, json: async () => ({ ok: false, error: 'temporarily unavailable' }) }) })
    const kept = JSON.parse(fs.readFileSync(path.join(f.home, 'telemetry-uploader.json'), 'utf8'))
    assert.equal(kept.pending_payload?.batch_id, 'd'.repeat(64), '5xx 必须保留待发批次')
    assert.ok(kept.next_attempt_at > Date.now(), '5xx 继续遵守退避')
    assert.equal(kept.failures, 1)
  } finally {
    process.stderr.write = oldWrite
    process.exitCode = oldExit
    f.cleanup()
  }
})

test('时段上报按事件发生本地小时聚合，不随上传时间漂移', async () => {
  const f = fixture(); let db
  try {
    const eventTime = Date.now() - 3 * 3600 * 1000
    const line = JSON.stringify({ ts: new Date(eventTime).toISOString(), type: 'usage_observation', tool: 'Read', outcome: 'allow', platform: 'opencode', extensions: ['~py'] })
    fs.mkdirSync(path.join(f.home, 'gate-usage'), { recursive: true })
    fs.writeFileSync(path.join(f.home, 'gate-usage', 'event-time.jsonl'), line + '\n' + line + '\n')
    const result = await upload(f); db = result.db
    const events = result.requests[0].events
    const expectedHour = 'h' + String(new Date(eventTime).getHours()).padStart(2, '0')
    const local = events.find(e => e.t === 'local_usage_hour')
    assert.ok(local, '上传载荷应含事件时间本地小时')
    assert.equal(local.m, expectedHour)
    assert.equal(local.n, 2)
    const rows = db.sqlite.prepare("SELECT key, value FROM metrics_hourly, json_each(dim_json) WHERE metric='local_usage_hour'").all()
    assert.deepEqual(Object.fromEntries(rows.map(r => [r.key, r.value])), { [expectedHour]: 2 })
    const total = db.sqlite.prepare("SELECT SUM(n_total) AS n FROM metrics_hourly WHERE metric='local_usage_hour'").get().n
    assert.equal(total, 2, '服务端不得再按上传时区额外生成一个小时桶')
  } finally { db?.sqlite.close(); f.cleanup() }
})
