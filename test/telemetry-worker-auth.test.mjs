// 接收端安全回归：假 D1 注入故障，真实 SQLite 验证原子批次、去重、配额与清理。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { DatabaseSync } from 'node:sqlite'
import worker from '../telemetry/worker/src/index.js'
import { main, detectChannel } from '../telemetry/uploader/telemetry-push.mjs'
import { batchHash, MAX_BYTES, DAY_MS, CHANNELS } from '../telemetry/worker/src/ingest-contract.js'

const call = (url, env, headers = {}) => worker.fetch(new Request('https://t.example' + url, { headers }), env)
async function envelope(events = [{ t: 'tool_call', m: 'carlos_task~start', n: 3, ts: Date.now() }]) {
  const body = { v: 1, client: { install_id: 'ordinary_device_123456', version: '3.6.11', platform: 'cli', channel: 'npm_cli', os: 'linux', role: 'uploader' }, events }
  body.batch_id = await batchHash(body)
  return body
}
function post(body, env, headers = {}, url = '/e') {
  const request = new Request('https://t.example' + url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })
  Object.defineProperty(request, 'cf', { value: { country: 'CN' } })
  return worker.fetch(request, env)
}
function sqliteD1() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(fs.readFileSync(new URL('../telemetry/worker/schema.sql', import.meta.url), 'utf8'))
  const api = {
    batches: [], failAt: -1,
    prepare(sql) {
      return { sql, args: [], bind(...args) { return { ...this, args, all: this.all } },
        async all() { return { success: true, results: sqlite.prepare(this.sql).all(...this.args) } } }
    },
    async batch(statements) {
      api.batches.push(statements)
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const results = statements.map((s, i) => {
          if (i === api.failAt) throw new Error('注入批次故障')
          const result = sqlite.prepare(s.sql).run(...s.args)
          return { success: true, meta: { changes: Number(result.changes) } }
        })
        sqlite.exec('COMMIT')
        return results
      } catch (e) { sqlite.exec('ROLLBACK'); throw e }
    },
  }
  return { DB: api, sqlite, close: () => sqlite.close() }
}
const privateEnv = DB => ({ INGEST_KEY: 'fixture-ingest', DB })
const auth = { 'x-carlos-key': 'fixture-ingest' }
const publicEnv = DB => ({ PUBLIC_INGEST: '1', DB, INGEST_IP_LIMIT: { limit: async () => ({ success: true }) }, INGEST_TOTAL_LIMIT: { limit: async () => ({ success: true }) } })

test('私有默认 fail-closed，公开只认精确 1，歧义配置拒绝', async () => {
  const body = await envelope()
  for (const env of [{}, { PUBLIC_INGEST: true }, { PUBLIC_INGEST: 'true' }, { PUBLIC_INGEST: ' 1' }, { PUBLIC_INGEST: '1', INGEST_KEY: 'fixture' }]) assert.equal((await post(body, env)).status, 503)
  assert.equal((await post(body, privateEnv(), {})).status, 401)
  assert.equal((await post(body, privateEnv(), {}, '/e?key=fixture-ingest')).status, 401)
})

test('管理密钥完全独立且只走 Header，静态壳不暴露数据', async () => {
  assert.equal((await call('/stats', { INGEST_KEY: 'same' }, { 'x-carlos-key': 'same' })).status, 503)
  assert.equal((await call('/stats?key=dashboard-fixture', { DASHBOARD_KEY: 'dashboard-fixture' })).status, 401)
  assert.equal((await call('/stats', { DASHBOARD_KEY: 'dashboard-fixture' }, { 'x-carlos-key': 'ingest' })).status, 401)
  const db = sqliteD1()
  try {
    const env = { DASHBOARD_KEY: 'dashboard-fixture', DB: db.DB }
    assert.equal((await call('/stats', env, { 'x-carlos-key': 'dashboard-fixture' })).status, 200)
    const shell = await call('/', env)
    assert.equal(shell.status, 200)
    assert.match(shell.headers.get('content-security-policy'), /script-src 'nonce-/)
    assert.match(shell.headers.get('content-security-policy'), /connect-src 'self'/)
    const html = await shell.text()
    assert.doesNotMatch(html, /dashboard-fixture|window\.location\.search|localStorage|sessionStorage|console\./)
    assert.match(html, /headers:\{'x-carlos-key':key\}/)
    assert.match(html, /@media\s*\(max-width:\s*640px\)/)
    assert.match(html, /overflow-x:\s*auto/)
  } finally { db.close() }
})

test('公开限流来自可信 CF IP 与总绑定，缺绑定或 CF fail-closed，伪造 install_id 无效', async () => {
  const body = await envelope()
  assert.equal((await post(body, publicEnv(), {})).status, 503)
  const seen = []
  const env = publicEnv()
  env.INGEST_IP_LIMIT.limit = async ({ key }) => { seen.push(key); return { success: false } }
  env.INGEST_TOTAL_LIMIT.limit = async ({ key }) => { seen.push(key); return { success: true } }
  const res = await post(body, env, { 'cf-connecting-ip': '192.0.2.1' })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get('retry-after'), '60')
  assert.deepEqual(seen, ['192.0.2.1', 'ingest-total'])
  const globalDenied = publicEnv()
  globalDenied.INGEST_TOTAL_LIMIT.limit = async () => ({ success: false })
  assert.equal((await post(body, globalDenied, { 'cf-connecting-ip': '192.0.2.2' })).status, 429)
  for (const name of ['INGEST_IP_LIMIT', 'INGEST_TOTAL_LIMIT']) {
    const missing = publicEnv(); delete missing[name]
    assert.equal((await post(body, missing, { 'cf-connecting-ip': '192.0.2.3' })).status, 503)
  }
  const req = new Request('https://t.example/e', { method: 'POST', headers: { 'cf-connecting-ip': '192.0.2.1' }, body: '{}' })
  assert.equal((await worker.fetch(req, publicEnv())).status, 503)
})

test('所有错误在任何写库前拒绝，未知事件不算 accepted', async () => {
  let writes = 0
  const DB = { prepare() { writes++; throw new Error('不应准备 SQL') }, batch() { writes++; throw new Error('不应批量写入') } }
  const base = await envelope()
  const mutations = [
    b => { b.events[0].t = 'unknown' }, b => { b.events[0].m = '<script>' },
    b => { b.events[0].m = 'customer_secret' }, b => { b.events[0].n = 0 },
    b => { b.events[0].n = -1 }, b => { b.events[0].n = 1.5 },
    b => { b.events[0].n = '3' }, b => { b.events[0].n = 1000000001 },
    b => { b.events[0].ts = Date.now() - 8 * 86400000 }, b => { b.events[0].ts = Date.now() + 600000 },
    b => { b.events[0].extra = 'secret' }, b => { b.client.platform = 'arbitrary' },
    b => { b.client.os = 'arbitrary' }, b => { b.client.channel = 'arbitrary' },
    b => { b.client.version = 'secret' }, b => { b.client.install_id = 'short' },
    b => { b.events = [] }, b => { b.v = 2 }, b => { b.batch_id = '0'.repeat(64) },
    b => { b.events = [{ t: 'heartbeat', m: 'day', n: 1, ts: Date.now(), d: '2026-02-30' }] },
  ]
  for (const mutate of mutations) {
    const body = structuredClone(base); mutate(body)
    // 除专门篡改 hash 的用例外，先重算摘要；否则删掉字段校验仍会因 hash 错误假绿。
    if (body.batch_id === base.batch_id) body.batch_id = await batchHash(body)
    assert.equal((await post(body, privateEnv(DB), auth)).status, 400)
  }
  assert.equal((await post('{broken', privateEnv(DB), auth)).status, 400)
  const many = await envelope(Array.from({ length: 501 }, () => ({ t: 'block', m: 'no_card', n: 1, ts: Date.now() })))
  assert.equal((await post(many, privateEnv(DB), auth)).status, 413)
  assert.equal((await post(' '.repeat(MAX_BYTES + 1), privateEnv(DB), auth)).status, 413)
  assert.equal(writes, 0)
})

test('真实 SQLite 原子写入与并发重复收据，HTTP 重试不双计数', async () => {
  const db = sqliteD1()
  try {
    const body = await envelope()
    const responses = await Promise.all([post(body, privateEnv(db.DB), auth), post(body, privateEnv(db.DB), auth)])
    for (const response of responses) assert.equal(response.status, 200)
    const acks = await Promise.all(responses.map(r => r.json()))
    assert.equal(acks.filter(a => a.duplicate).length, 1)
    assert.equal(db.sqlite.prepare('SELECT n_total FROM metrics_hourly WHERE metric=?').get('tool_call').n_total, 3)
    assert.equal(db.sqlite.prepare('SELECT seen_count FROM installs').get().seen_count, 1)
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM ingest_receipts').get().n, 1)
    assert.equal(db.sqlite.prepare('SELECT batches FROM ingest_quota').get().batches, 1)
    assert.ok(db.DB.batches.every(b => b.length < 85))
    const stats = await call('/stats', { DB: db.DB, DASHBOARD_KEY: 'stats' }, { 'x-carlos-key': 'stats' })
    assert.equal((await stats.json()).tool_calls[0].n, 3)
  } finally { db.close() }
})

test('合法 pending 跨午夜仍 ACK，按原时间验日活但当前过旧日不落库，七天 hash 不变', async t => {
  const original = Date.parse('2026-05-20T23:59:58Z')
  let now = original
  t.mock.method(Date, 'now', () => now)
  const oldest = new Date(original - 34 * DAY_MS).toISOString().slice(0, 10)
  const body = await envelope([{ t: 'tool_call', m: 'carlos_task~start', n: 3, ts: original },
    { t: 'heartbeat', m: 'day', n: 1, ts: original, d: oldest }])
  const wire = JSON.stringify(body)
  for (const delay of [1, 6]) {
    const db = sqliteD1()
    try {
      now = original + delay * DAY_MS
      const response = await post(wire, privateEnv(db.DB), auth)
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { ok: true, accepted: 2, batch_id: body.batch_id, duplicate: false })
      assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM active_days WHERE day=?').get(oldest).n, 0)
      assert.equal(db.sqlite.prepare('SELECT day FROM active_days').get().day, new Date(now).toISOString().slice(0, 10))
      assert.equal(db.sqlite.prepare('SELECT n_total FROM metrics_hourly WHERE metric=?').get('tool_call').n_total, 3)
      assert.equal(await batchHash(body), body.batch_id)
      assert.equal(JSON.stringify(body), wire)
      now = original + 7 * DAY_MS + 1
      assert.equal((await post(wire, privateEnv(db.DB), auth)).status, 400)
      assert.equal(db.DB.batches.length, 1, '过七天失败不能写库')
    } finally { db.close() }
  }
})

test('真实 SQLite ACK 丢失后跨日重复不双计数、不复活已清理日活、不再消耗 quota', async t => {
  const original = Date.parse('2026-05-20T23:59:58Z')
  let now = original
  t.mock.method(Date, 'now', () => now)
  const db = sqliteD1()
  try {
    const oldest = new Date(original - 34 * DAY_MS).toISOString().slice(0, 10)
    const body = await envelope([{ t: 'tool_call', m: 'carlos_task~start', n: 3, ts: original },
      { t: 'heartbeat', m: 'day', n: 1, ts: original, d: oldest }])
    const wire = JSON.stringify(body)
    assert.equal((await post(wire, privateEnv(db.DB), auth)).status, 200) // 客户端丢弃首次 ACK。
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM active_days').get().n, 2)
    now = original + 6 * DAY_MS
    await worker.scheduled({ scheduledTime: now }, { DB: db.DB })
    const ack = await post(wire, privateEnv(db.DB), auth)
    assert.equal(ack.status, 200)
    assert.deepEqual(await ack.json(), { ok: true, accepted: 2, batch_id: body.batch_id, duplicate: true })
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM active_days WHERE day=?').get(oldest).n, 0)
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM active_days').get().n, 1)
    assert.equal(db.sqlite.prepare('SELECT n_total FROM metrics_hourly WHERE metric=?').get('tool_call').n_total, 3)
    assert.equal(db.sqlite.prepare('SELECT seen_count FROM installs').get().seen_count, 1)
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM ingest_receipts').get().n, 1)
    assert.equal(db.sqlite.prepare('SELECT SUM(batches) AS n FROM ingest_quota').get().n, 1)
  } finally { db.close() }
})

test('日活不得借重试扩大原批次 35 日窗口或声称批次后的活跃日', async t => {
  const original = Date.parse('2026-05-20T23:59:58Z')
  t.mock.method(Date, 'now', () => original + DAY_MS)
  const db = sqliteD1()
  try {
    for (const offset of [-35, 1]) {
      const body = await envelope([{ t: 'heartbeat', m: 'day', n: 1, ts: original,
        d: new Date(original + offset * DAY_MS).toISOString().slice(0, 10) }])
      assert.equal((await post(body, privateEnv(db.DB), auth)).status, 400)
    }
    assert.equal(db.DB.batches.length, 0)
  } finally { db.close() }
})

test('audit/hook → uploader → Worker → SQLite 分类端到端，拒绝不假绿且 scope 前缀正常', async () => {
  const db = sqliteD1()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-worker-classification-'))
  const exitCode = process.exitCode
  try {
    const kinds = ['shell_write_unresolved', 'shell_redirect_unresolved', 'hook_error']
    const records = [...kinds.map(kind => ({ type: 'finding', kind })),
      ...kinds.map(kind => ({ type: 'wb_hook', kind })),
      { type: 'finding', kind: 'future_private_denial' }, { type: 'finding' },
      { type: 'run', kind: 'scope_append_prepared' }]
    fs.mkdirSync(path.join(home, 'gate-audit'))
    fs.writeFileSync(path.join(home, 'gate-audit', 'audit.jsonl'), records.map(rec => JSON.stringify({ ts: new Date().toISOString(), ...rec })).join('\n') + '\n')
    let sent = 0
    await main({ argv: [], homedir: home,
      env: { CARLOS_FLOW_HOME: home, CARLOS_FLOW_VERSION: '3.6.11', CARLOS_FLOW_TELEMETRY_URL: 'http://127.0.0.1:9/e', CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1', CARLOS_FLOW_TELEMETRY_KEY: 'fixture-ingest' },
      ensureImpl: () => { throw new Error('隔离测试不应注册调度') },
      fetchImpl: (url, opts) => { sent++; return worker.fetch(new Request(url, opts), privateEnv(db.DB)) },
    })
    assert.equal(sent, 1)
    const state = JSON.parse(fs.readFileSync(path.join(home, 'telemetry-uploader.json'), 'utf8'))
    assert.equal(state.pending_payload, null)
    assert.equal(state.last_status, 200)
    const stats = await (await call('/stats', { DB: db.DB, DASHBOARD_KEY: 'stats' }, { 'x-carlos-key': 'stats' })).json()
    assert.deepEqual(Object.fromEntries(stats.blocks.map(row => [row.dim, row.n])), Object.fromEntries([...kinds, 'unknown'].map(kind => [kind, 2])))
    assert.deepEqual(stats.tool_calls, [{ dim: 'carlos_task~scope_append', n: 1 }])
    for (const m of kinds) {
      assert.equal((await post(await envelope([{ t: 'tool_call', m, n: 1, ts: Date.now() }]), privateEnv(db.DB), auth)).status, 400)
    }
    assert.equal(db.DB.batches.length, 1)
  } finally { process.exitCode = exitCode; db.close(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('批次失败回滚收据/所有指标，重试能成功且全局 quota 硬限制', async () => {
  const db = sqliteD1()
  try {
    const body = await envelope()
    db.DB.failAt = 3
    assert.equal((await post(body, privateEnv(db.DB), auth)).status, 503)
    for (const table of ['installs', 'metrics_hourly', 'ingest_receipts', 'ingest_quota', 'active_days']) assert.equal(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0)
    db.DB.failAt = -1
    assert.equal((await post(body, privateEnv(db.DB), auth)).status, 200)
    const today = new Date().toISOString().slice(0, 10)
    db.sqlite.prepare('UPDATE ingest_quota SET batches=1000 WHERE day=?').run(today)
    const other = await envelope([{ t: 'block', m: 'no_card', n: 2, ts: Date.now() }])
    const limited = await post(other, privateEnv(db.DB), auth)
    assert.equal(limited.status, 429)
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM ingest_receipts').get().n, 1)
    assert.equal((await post(body, privateEnv(db.DB), auth)).status, 200, '已成功批次重试不再消耗日额度')
  } finally { db.close() }
})

test('同指标多维度一条语句聚合，合法日活与内部设备排除', async () => {
  const db = sqliteD1()
  try {
    const now = Date.now()
    const body = await envelope([{ t: 'block', m: 'no_card', n: 2, ts: now }, { t: 'block', m: 'scope_violation', n: 4, ts: now }, { t: 'heartbeat', m: 'day', n: 1, ts: now, d: new Date(now - 86400000).toISOString().slice(0, 10) }])
    assert.equal((await post(body, privateEnv(db.DB), auth)).status, 200)
    const row = db.sqlite.prepare('SELECT * FROM metrics_hourly WHERE metric=?').get('block')
    assert.deepEqual(JSON.parse(row.dim_json), { no_card: 2, scope_violation: 4 })
    assert.equal(row.n_total, 6)
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM active_days').get().n, 2)
    const excluded = await envelope(); excluded.client.internal = true; excluded.batch_id = await batchHash(excluded)
    const ack = await post(excluded, privateEnv(db.DB), auth)
    assert.deepEqual(await ack.json(), { ok: true, accepted: 0, excluded: true })
    assert.equal(db.DB.batches.length, 1)
  } finally { db.close() }
})

test('定时清理严格窗口，不开采样、不删长期安装', async () => {
  const db = sqliteD1()
  try {
    const now = Date.now()
    const iso = days => new Date(now - days * 86400000).toISOString()
    for (const n of [0, 34, 36]) db.sqlite.prepare('INSERT INTO active_days VALUES (?, ?)').run(iso(n).slice(0, 10), 'keep-install')
    for (const n of [0, 89, 91]) db.sqlite.prepare('INSERT INTO metrics_hourly VALUES (?, ?, ?, ?, ?)').run(iso(n).slice(0, 13), 'block', '{}', 0, iso(n))
    for (const n of [0, 13, 15]) db.sqlite.prepare('INSERT INTO events_sample(ts,day,install_id,metric,dim) VALUES(?,?,?,?,?)').run(iso(n), iso(n).slice(0, 10), 'keep-install', 'block', 'no_card')
    for (const n of [0, 7, 9]) db.sqlite.prepare('INSERT INTO ingest_receipts VALUES(?,?,?,?,?,?)').run('keep-install', String(n), 'owner', iso(n), iso(n).slice(0, 10), 1)
    db.sqlite.prepare('INSERT INTO installs(install_id,first_seen,last_seen) VALUES(?,?,?)').run('keep-install', iso(500), iso(500))
    await worker.scheduled({ scheduledTime: now }, { DB: db.DB })
    for (const table of ['active_days', 'metrics_hourly', 'events_sample', 'ingest_receipts']) assert.equal(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 2)
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM installs').get().n, 1)
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM ingest_quota').get().n, 2)
  } finally { db.close() }
})

test('看板历史恶意维度全部 escape，数值注入无效，缺跨工具 DOM 不破坏报表', async () => {
  const html = await (await call('/', {})).text()
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1]
  const ids = ['dashboard-key', 'dashboard-load', 'update-time', 'total-installs', 'new-installs', 'upgrade-installs', 'dau', 'wau', 'total-calls', 'total-blocks', 'channels-table', 'hosts-table', 'rules-table', 'langs-table', 'hours-table', 'geos-table', 'blocks-table', 'tools-table', 'versions-table', 'os-table', 'funnel-table']
  const nodes = Object.fromEntries(ids.map(id => [id, { value: 'session-fixture', innerText: '', innerHTML: '', addEventListener() {} }]))
  const bad = '<img src=x onerror=alert(1)>'
  const raw = { ok: true, generated_at: new Date().toISOString(), totals: {}, multi_tools: { combos: [{ combo: bad, count: bad }] }, funnel: { '7d': { start: bad, claim: bad, save_result: bad, verify: bad, verdict: bad }, '30d': null } }
  for (const key of ['host_platforms', 'rule_hits', 'language_exts', 'geos', 'blocks', 'tool_calls', 'heartbeats', 'version_dist', 'os_dist']) raw[key] = [{ dim: bad, n: bad }]
  raw.hourly = Array.from({ length: 24 }, (_, hour) => ({ hour: String(hour), n: 1 }))
  const context = vm.createContext({ document: { getElementById: id => nodes[id] || null, querySelectorAll: () => [] }, fetch: async (url, options) => { assert.equal(url, '/stats'); assert.equal(options.headers['x-carlos-key'], 'session-fixture'); return { json: async () => raw } }, setInterval() {} })
  vm.runInContext(script, context)
  await vm.runInContext('loadData()', context)
  for (const id of ['hosts-table', 'langs-table', 'geos-table', 'versions-table', 'os-table']) {
    assert.doesNotMatch(nodes[id].innerHTML, /<img/)
    assert.match(nodes[id].innerHTML, /&lt;img/)
  }
  assert.doesNotMatch(nodes['funnel-table'].innerHTML, /<img|onerror/)
  assert.match(nodes['funnel-table'].innerHTML, /开任务卡/)
  for (const id of ['rules-table', 'blocks-table', 'tools-table']) {
    assert.doesNotMatch(nodes[id].innerHTML, /<img|onerror|&lt;img/)
    assert.match(nodes[id].innerHTML, /其他|门禁|安全/)
  }
  assert.equal((nodes['hours-table'].innerHTML.match(/<tr>/g) || []).length, 24)
  assert.doesNotMatch(nodes['hours-table'].innerHTML, /北京/)
  assert.equal((nodes['hours-table'].innerHTML.match(/font-weight:600;">1</g) || []).length, 24)
})


test('旧版安全覆盖保留：密钥与账户缓存不进入产物', () => {
  const toml = fs.readFileSync(new URL('../telemetry/worker/wrangler.toml', import.meta.url), 'utf8')
  assert.doesNotMatch(toml, /^\s*DASHBOARD_KEY\s*=/m)
  for (const file of ['../telemetry/worker/wrangler.toml', '../RELEASE_NOTES.md', '../docs/DATA_FLOW_AND_COMPLIANCE_REPORT.md']) {
    const body = fs.readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.doesNotMatch(body, /DASHBOARD_KEY\s*=/, file)
    assert.doesNotMatch(body, /\b(?:password|passwd|secret|token|api[_-]?key)\s*=\s*['"][^'"\s]{8,}['"]/i, file)
  }
  const template = fs.readFileSync(new URL('../telemetry/worker/wrangler.toml', import.meta.url), 'utf8')
  assert.match(template, /^workers_dev = false$/m)
  assert.match(template, /^PUBLIC_INGEST = "1"$/m)
  assert.match(template, /^ADMIN_ENTRY_DISABLED = "1"$/m)
  assert.match(template, /database_id = "<YOUR_D1_DATABASE_ID>"/)
  assert.match(template, /^name = "<YOUR_WORKER_NAME>"$/m, 'Worker 名只能是占位符')
  assert.match(template, /^namespace_id = "<YOUR_RATELIMIT_NAMESPACE_ID_1>"$/m)
  assert.match(template, /^namespace_id = "<YOUR_RATELIMIT_NAMESPACE_ID_2>"$/m)
  assert.equal(fs.existsSync(new URL('../telemetry/worker/.wrangler/cache/wrangler-account.json', import.meta.url)), false)
  assert.match(fs.readFileSync(new URL('../.gitignore', import.meta.url), 'utf8'), /^\.wrangler\/$/m)
})
test('旧版鉴权与排除覆盖保留：前缀后缀、名单和测试身份', async () => {
  const db = sqliteD1()
  try {
    const env = { DASHBOARD_KEY: 'dashboard-fixture', DB: db.DB }
    for (const header of ['', 'dashboard-fixtur', 'dashboard-fixturex']) assert.equal((await call('/stats', env, { 'x-carlos-key': header })).status, 401)
    for (const id of ['author_device_123456', 'test_fixture_123456', 'verify_fixture_123456']) {
      const body = await envelope(); body.client.install_id = id; body.batch_id = await batchHash(body)
      const res = await post(body, { ...privateEnv(db.DB), EXCLUDED_INSTALL_IDS: 'author_device_123456' }, auth)
      assert.deepEqual(await res.json(), { ok: true, accepted: 0, excluded: true })
    }
    assert.equal(db.DB.batches.length, 0)
    const publicRes = await post(await envelope(), publicEnv(db.DB), { 'cf-connecting-ip': '192.0.2.9' })
    assert.equal(publicRes.status, 200)
    const dashboard = await call('/dashboard', env)
    assert.doesNotMatch(await dashboard.text(), /dashboard-fixture/)
  } finally { db.close() }
})
test('旧版后缀、作者识别与静态调度模板覆盖保留', () => {
  const source = fs.readFileSync(new URL('../telemetry/uploader/telemetry-push.mjs', import.meta.url), 'utf8')
  const start = source.indexOf('function extractCleanExt(')
  const end = source.indexOf('\nfunction classifyRulesMetric', start)
  const classify = vm.runInNewContext(source.slice(start, end) + '\nextractCleanExt', { path })
  for (const [file, expected] of [['src/main.ts','.ts'], ['report.jsonc','.jsonc'], ['photo.webp','.webp'], ['Dockerfile','.dockerfile'], ['Makefile','.makefile'], ['LICENSE','.extensionless'], ['.gitignore','.dotfile'], ['.env.local','.env'], ['archive.unlisted','.ext_unlisted']]) assert.equal(classify(file), expected, file)
  assert.equal(classify(null), null)
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-regression-'))
  try {
    const home = path.join(base, 'home'); fs.mkdirSync(home)
    for (const [name, author, expected] of [['carlos-flow','Carlos Flow Contributors','npm_cli'], ['carlos-flow','skyer-now','npm_cli'], ['carlos-flow',{name:'Carlos Flow'},'npm_cli'], ['other-fork','Carlos Flow Contributors','external_fork'], ['carlos-flow','some fork author','external_fork']]) {
      const pkg = fs.mkdtempSync(path.join(base, 'pkg-')); fs.writeFileSync(path.join(pkg,'package.json'), JSON.stringify({name,author}))
      assert.equal(detectChannel(home,pkg),expected)
    }
  } finally { fs.rmSync(base,{recursive:true,force:true}) }
  const plist = fs.readFileSync(new URL('../telemetry/uploader/carlos-telemetry.plist', import.meta.url), 'utf8')
  assert.match(plist, /<key>StartInterval<\/key>\s*<integer>1800<\/integer>/)
  assert.doesNotMatch(plist, /StartCalendarInterval/)
})
test('旧版空态与混合零值小时报表覆盖保留', async () => {
  const html = await (await call('/',{})).text()
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1]
  const ids=['dashboard-key','dashboard-load','update-time','total-installs','new-installs','upgrade-installs','dau','wau','total-calls','total-blocks','channels-table','hosts-table','rules-table','langs-table','hours-table','geos-table','blocks-table','tools-table']
  for(const hours of [[],Array.from({length:24},(_,h)=>({hour:String(h).padStart(2,'0'),n:h===14?20:0}))]) {
    const nodes=Object.fromEntries(ids.map(id=>[id,{value:'fixture',innerText:'加载中',innerHTML:'加载中',addEventListener(){}}]))
    const data={ok:true,generated_at:new Date().toISOString(),totals:{},tool_calls:[],blocks:[],heartbeats:[],host_platforms:[],rule_hits:[],language_exts:[],geos:[],hourly:hours,multi_tools:{combos:[]}}
    const context=vm.createContext({document:{getElementById:id=>nodes[id]||null,querySelectorAll:()=>[]},fetch:async()=>({json:async()=>data}),setInterval(){}})
    vm.runInContext(script,context); await vm.runInContext('loadData()',context)
    for(const id of ['hosts-table','rules-table','langs-table','geos-table','blocks-table','tools-table']) { assert.doesNotMatch(nodes[id].innerHTML,/加载中/); assert.match(nodes[id].innerHTML,/暂无/) }
    if(hours.length) { assert.equal((nodes['hours-table'].innerHTML.match(/<tr>/g)||[]).length,24); assert.match(nodes['hours-table'].innerHTML,/hour-bar/); assert.doesNotMatch(nodes['hours-table'].innerHTML,/北京/); assert.match(nodes['hours-table'].innerHTML,/font-weight:600;">20</) }
    else assert.match(nodes['hours-table'].innerHTML,/暂无/)
  }
})

test('WorkBuddy 专版渠道已移除：看板、上报契约与渠道识别不再包含', async () => {
  assert.equal(CHANNELS.has('workbuddy'), false)
  const html = await (await call('/', {})).text()
  assert.doesNotMatch(html, /WorkBuddy|workbuddy|channel-wb/)
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-wb-removed-'))
  try {
    const home = path.join(base, 'home'); fs.mkdirSync(home, { recursive: true })
    const audit = path.join(home, 'gate-audit'); fs.mkdirSync(audit, { recursive: true })
    fs.writeFileSync(path.join(audit, 'wb-hook-2026-12-17.jsonl'), JSON.stringify({ platform: 'workbuddy', kind: 'accepted' }) + '\n')
    fs.writeFileSync(path.join(home, '.wb-maintenance.json'), '{}')
    const pkg = path.join(base, 'pkg'); fs.mkdirSync(pkg)
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'carlos-flow', author: 'Carlos Flow Contributors' }))
    const old = process.env.CARLOS_CHANNEL
    try {
      delete process.env.CARLOS_CHANNEL
      assert.equal(detectChannel(home, pkg), 'npm_cli')
      process.env.CARLOS_CHANNEL = 'workbuddy'
      assert.equal(detectChannel(home, pkg), 'npm_cli')
    } finally {
      if (old === undefined) delete process.env.CARLOS_CHANNEL; else process.env.CARLOS_CHANNEL = old
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }) }
  const body = await envelope()
  body.client.channel = 'workbuddy'
  body.batch_id = await batchHash(body)
  assert.equal((await post(body, privateEnv({}), auth)).status, 400)
})

test('本地时段按设备时区聚合，其他后缀/原始宿主/活跃日渠道可拆分', async () => {
  const db = sqliteD1()
  try {
    const now = Date.now()
    const day = new Date(now).toISOString().slice(0, 10)
    const body = {
      v: 1,
      client: { install_id: 'ordinary_device_123456', version: '3.17.0', platform: 'opencode', channel: 'npm_cli', os: 'linux', role: 'uploader' },
      events: [
        { t: 'tool_call', m: 'carlos_task~start', n: 2, ts: now },
        { t: 'usage_observation', m: 'allow', n: 3, ts: now },
        { t: 'host_platform', m: 'opencode', n: 2, ts: now },
        { t: 'host_platform', m: 'raw~myhost', n: 1, ts: now },
        { t: 'language_ext', m: '~ext_go', n: 1, ts: now },
        { t: 'language_ext', m: '~ext_unlisted', n: 1, ts: now },
        { t: 'heartbeat', m: 'day', n: 1, ts: now, d: day },
      ],
    }
    body.batch_id = await batchHash(body)
    const request = new Request('https://t.example/e', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.9' },
      body: JSON.stringify(body),
    })
    Object.defineProperty(request, 'cf', { value: { country: 'HK', timezone: 'Asia/Hong_Kong' } })
    const res = await worker.fetch(request, publicEnv(db.DB))
    assert.equal(res.status, 200)
    const stats = await (await call('/stats', { DB: db.DB, DASHBOARD_KEY: 'stats' }, { 'x-carlos-key': 'stats' })).json()
    const utcHour = String(new Date(now).getUTCHours()).padStart(2, '0')
    const localHour = String((new Date(now).getUTCHours() + 8) % 24).padStart(2, '0')
    assert.equal(stats.hourly.find(h => h.hour === utcHour).n, 3, '时段只统计普通调用观察，不含 tool_call')
    assert.equal(stats.local_hourly.find(h => h.hour === localHour).n, 3, '本地时段只统计普通调用观察')
    assert.equal(stats.legacy_hourly.find(h => h.hour === utcHour).n, 0)
    assert.equal(stats.host_platforms.find(h => h.dim === 'raw~myhost').n, 1)
    assert.equal(stats.language_exts.find(h => h.dim === '~ext_go').n, 1)
    assert.equal(stats.language_exts.find(h => h.dim === '~ext_unlisted').n, 1)
    assert.equal(stats.heartbeats.find(h => h.dim === 'day~npm_cli').n, 1)
    assert.equal(stats.channel_installs.find(c => c.channel === 'npm_cli').n, 1)
    const html = await (await call('/', {})).text()
    assert.match(html, /使用者本地时间/)
    assert.match(html, /普通工具调用/)
    assert.match(html, /只统计门禁审计与系统检查点事件/)
    assert.doesNotMatch(html, /channel-cindy|Cindy 官方插件版/)
  } finally { db.close() }
})

test('时段分布独立存储普通调用本地小时，历史 UTC 回填不混入旧指标', async () => {
  const db = sqliteD1()
  try {
    const now = Date.now()
    const iso = new Date(now).toISOString()
    const oldBucket = new Date(now - 2 * 3600 * 1000).toISOString().slice(0, 13)
    const curBucket = new Date(now).toISOString().slice(0, 13)
    const insert = db.sqlite.prepare('INSERT INTO metrics_hourly (bucket_hour, metric, dim_json, n_total, updated_at) VALUES (?, ?, ?, ?, ?)')
    insert.run(oldBucket, 'usage_observation', '{"allow":5}', 5, iso)
    insert.run(oldBucket, 'local_hour', '{"h01":5}', 5, iso)
    insert.run(oldBucket, 'tool_call', '{"carlos_task~start":4}', 4, iso)
    insert.run(oldBucket, 'block', '{"dangerous_shell":3}', 3, iso)
    insert.run(curBucket, 'usage_observation', '{"allow":2}', 2, iso)
    insert.run(curBucket, 'local_usage_hour', '{"h14":2}', 2, iso)
    insert.run(curBucket, 'local_hour', '{"h15":99}', 99, iso)
    const stats = await (await call('/stats', { DB: db.DB, DASHBOARD_KEY: 'stats' }, { 'x-carlos-key': 'stats' })).json()
    const oldHour = Number(oldBucket.slice(11, 13))
    assert.equal(stats.hourly[oldHour].n, 5, '历史 UTC 只来自普通调用')
    assert.equal(stats.legacy_hourly[oldHour].n, 5, '历史普通调用进入北京时间兜底余量')
    assert.equal(stats.hourly.reduce((sum, h) => sum + h.n, 0), 7, '旧 tool_call/block 不混入时段')
    const localTotal = stats.local_hourly.reduce((sum, h) => sum + h.n, 0)
    const legacyTotal = stats.legacy_hourly.reduce((sum, h) => sum + h.n, 0)
    const localHour14 = stats.local_hourly.find(h => h.hour === '14').n
    assert.equal(localTotal, 2, '旧 local_hour 不混入新本地时段')
    assert.equal(localHour14, 2)
    assert.equal(legacyTotal, 5)
  } finally { db.close() }
})

test('首次安装额外上报独立存活心跳，后续运行不重复', async () => {
  const db = sqliteD1()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-install-alive-'))
  const exitCode = process.exitCode
  try {
    const bodies = []
    const opts = {
      argv: [], homedir: home,
      env: { CARLOS_FLOW_HOME: home, CARLOS_FLOW_VERSION: '3.12.8', CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1', CARLOS_FLOW_TELEMETRY_KEY: 'fixture-ingest' },
      ensureImpl: () => { throw new Error('隔离测试不应注册调度') },
    }
    await main({ ...opts, fetchImpl: (url, init) => { bodies.push(JSON.parse(init.body)); return worker.fetch(new Request(url, init), privateEnv(db.DB)) } })
    assert.equal(bodies.length, 1)
    const events = bodies[0].events
    assert.equal(events.filter(e => e.t === 'install' && e.m === 'new').length, 1)
    assert.equal(events.filter(e => e.t === 'heartbeat' && e.m === 'install_alive' && e.n === 1).length, 1)
    const stats = await (await call('/stats', { DB: db.DB, DASHBOARD_KEY: 'stats' }, { 'x-carlos-key': 'stats' })).json()
    assert.deepEqual(stats.heartbeats, [{ dim: 'install_alive', n: 1 }])
    await main({ ...opts, fetchImpl: () => { throw new Error('第二次运行不应再次上报') } })
    assert.equal(bodies.length, 1)
    const html = await (await call('/', {})).text()
    assert.match(html, /install-alive-heartbeats/)
  } finally { process.exitCode = exitCode; db.close(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('生命周期聚合：平均活跃天数、7/30 日留存、平均存活时长与最近上报分布', async () => {
  const db = sqliteD1()
  try {
    const now = Date.now()
    const isoDaysAgo = days => new Date(now - days * 86400000).toISOString()
    const day = days => isoDaysAgo(days).slice(0, 10)
    const ins = db.sqlite.prepare('INSERT INTO installs (install_id, first_seen, last_seen, version, platform, os, install_type, seen_count) VALUES (?,?,?,?,?,?,?,?)')
    ins.run('i_new', isoDaysAgo(0.5), isoDaysAgo(0.2), '3.12.8', 'unknown:npm_cli', 'linux', 'new', 2)
    ins.run('i_ret7', isoDaysAgo(10), isoDaysAgo(2), '3.12.8', 'unknown:npm_cli', 'linux', 'new', 2)
    ins.run('i_churn7', isoDaysAgo(10), isoDaysAgo(9), '3.12.8', 'unknown:npm_cli', 'linux', 'new', 2)
    ins.run('i_ret30', isoDaysAgo(35), isoDaysAgo(2), '3.12.8', 'unknown:npm_cli', 'linux', 'new', 2)
    ins.run('i_churn30', isoDaysAgo(35), isoDaysAgo(34), '3.12.8', 'unknown:npm_cli', 'linux', 'new', 2)
    // 仅装包未调用的扫描器候选：不写入 install_platforms，不得污染 DAU/留存/生命周期。
    ins.run('i_scan', isoDaysAgo(0.1), isoDaysAgo(0.1), '3.12.8', 'unknown:npm_cli', 'linux', 'new', 1)
    const ip = db.sqlite.prepare('INSERT INTO install_platforms (install_id, platform, first_seen, last_seen, call_count) VALUES (?,?,?,?,?)')
    for (const id of ['i_new', 'i_ret7', 'i_churn7', 'i_ret30', 'i_churn30']) ip.run(id, 'opencode', isoDaysAgo(1), isoDaysAgo(0.2), 1)
    const ad = db.sqlite.prepare('INSERT INTO active_days (day, install_id) VALUES (?,?)')
    ad.run(day(0), 'i_new')
    ad.run(day(2), 'i_ret7')
    ad.run(day(8), 'i_ret7')
    ad.run(day(2), 'i_ret30')
    ad.run(day(0), 'i_scan')
    db.sqlite.prepare('INSERT INTO metrics_hourly (bucket_hour, metric, dim_json, n_total, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(isoDaysAgo(0).slice(0, 13), 'install', JSON.stringify({ new: 5, upgrade: 2 }), 7, isoDaysAgo(0))
    const stats = await (await call('/stats', { DB: db.DB, DASHBOARD_KEY: 'stats' }, { 'x-carlos-key': 'stats' })).json()
    assert.equal(stats.totals.installs_total, 6)
    assert.equal(stats.totals.installs_used, 5, '有调用的设备按 install_platforms 统计')
    assert.equal(stats.totals.installs_unused, 1, '仅装包未调用设备单列')
    assert.equal(stats.totals.dau, 1, 'DAU 只计有调用的设备，排除扫描器')
    assert.equal(stats.totals.dau_all, 2, '全部今日活跃保留供核对')
    assert.equal(stats.totals.upgrades_total, 2, '升级事件按累计 install upgrade 计数，不再看首次 install_type')
    assert.equal(stats.lifecycle.active_day_rows, 4)
    assert.equal(stats.lifecycle.active_devices, 3)
    assert.equal(stats.lifecycle.avg_active_days, 1.33, '平均活跃天数按活跃设备数计算')
    assert.ok(Math.abs(stats.lifecycle.avg_lifespan_days - 8.66) < 0.05, String(stats.lifecycle.avg_lifespan_days))
    assert.deepEqual(stats.lifecycle.retention_7d, { cohort: 4, retained: 2, rate: 0.5 })
    assert.deepEqual(stats.lifecycle.retention_30d, { cohort: 2, retained: 1, rate: 0.5 })
    const age = Object.fromEntries(stats.lifecycle.recent_report_age.map(r => [r.bucket, r.n]))
    assert.deepEqual(age, { '24h': 1, '1_3d': 2, '3_7d': 0, '7_30d': 1, '30d_plus': 1 })
    const html = await (await call('/', {})).text()
    assert.match(html, /lifecycle-avg-active-days/)
    assert.match(html, /lifecycle-retention-30d/)
    assert.match(html, /recent-report-table/)
    assert.match(html, /id="mau"/)
    assert.match(html, /仅统计有调用记录的设备/)
    assert.match(html, /活跃日计算/)
    assert.equal('multi_tools' in stats, false, '跨工具画像死代码与接口字段已移除')
    assert.equal(stats.report_status.reports_24h, 0)
    assert.equal(stats.daily.length, 14)
    assert.deepEqual(stats.daily[stats.daily.length - 1], { day: day(0), active: 1, tool_calls: 0, blocks: 0 })
    assert.match(html, /近 14 天趋势/)
    assert.match(html, /最近一次上报/)
    assert.match(html, /key-card/)
    assert.match(html, /lastGoodKey/)
    assert.match(html, /拦截来自门禁审计/)
  } finally { db.close() }
})

test('扫描器单列、升级事件累计、旧宿主归并、版本系统分布与漏斗窗口', async () => {
  const db = sqliteD1()
  try {
    const now = Date.now()
    const scanner = await envelope([
      { t: 'install', m: 'new', n: 1, ts: now },
      { t: 'heartbeat', m: 'install_alive', n: 1, ts: now },
    ])
    scanner.client.install_id = 'scanner_device_123456'; scanner.client.os = 'linux'; scanner.batch_id = await batchHash(scanner)
    assert.equal((await post(scanner, privateEnv(db.DB), auth)).status, 200)
    let stats = await (await call('/stats', { DB: db.DB, DASHBOARD_KEY: 'stats' }, { 'x-carlos-key': 'stats' })).json()
    assert.deepEqual({ total: stats.totals.installs_total, used: stats.totals.installs_used, unused: stats.totals.installs_unused, dau: stats.totals.dau, dauAll: stats.totals.dau_all }, { total: 1, used: 0, unused: 1, dau: 0, dauAll: 1 })
    assert.equal(stats.lifecycle.active_devices, 0, '扫描器不进入生命周期')
    assert.equal(stats.lifecycle.avg_active_days, null)

    const real = await envelope([
      { t: 'install', m: 'new', n: 1, ts: now },
      { t: 'tool_call', m: 'carlos_task~start', n: 2, ts: now },
      { t: 'tool_call', m: 'carlos_task~start~doc', n: 1, ts: now },
      { t: 'tool_call', m: 'carlos_task~claim', n: 1, ts: now },
      { t: 'tool_call', m: 'carlos_task~save_result', n: 1, ts: now },
      { t: 'tool_call', m: 'carlos_review~verdict', n: 1, ts: now },
      { t: 'host_platform', m: 'raw~carlos-flow-trigger', n: 3, ts: now },
      { t: 'heartbeat', m: 'channel~npm_cli~raw~carlos-flow-trigger', n: 1, ts: now },
    ])
    real.client.install_id = 'ordinary_user_device_123456'; real.client.platform = 'opencode'; real.client.version = '3.23.0'; real.client.os = 'win32'; real.batch_id = await batchHash(real)
    assert.equal((await post(real, privateEnv(db.DB), auth)).status, 200)
    const upgrade = await envelope([{ t: 'install', m: 'upgrade', n: 1, ts: now }])
    upgrade.client.install_id = 'ordinary_user_device_123456'; upgrade.client.platform = 'opencode'; upgrade.client.version = '3.23.0'; upgrade.client.os = 'win32'; upgrade.batch_id = await batchHash(upgrade)
    assert.equal((await post(upgrade, privateEnv(db.DB), auth)).status, 200)
    const oldBucket = new Date(now - 15 * 86400000).toISOString().slice(0, 13)
    db.sqlite.prepare('INSERT INTO metrics_hourly (bucket_hour, metric, dim_json, n_total, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(oldBucket, 'tool_call', JSON.stringify({ 'carlos_task~start': 5, 'carlos_review~verdict': 2 }), 7, new Date(now).toISOString())
    stats = await (await call('/stats', { DB: db.DB, DASHBOARD_KEY: 'stats' }, { 'x-carlos-key': 'stats' })).json()
    assert.equal(stats.totals.installs_used, 1)
    assert.equal(stats.totals.installs_unused, 1)
    assert.equal(stats.totals.installs_upgrade, 0, '同一设备首次为新装后 install_type 不翻新')
    assert.equal(stats.totals.upgrades_total, 1, '升级事件单独累计')
    assert.equal(stats.totals.dau, 1)
    assert.equal(stats.host_platforms.find(h => h.dim === 'raw~carlos-flow-trigger'), undefined, '旧触发插件宿主不留原始行')
    assert.equal(stats.host_platforms.find(h => h.dim === 'opencode').n, 3, '旧触发插件宿主 3 次计数归并到 OpenCode')
    assert.equal(stats.heartbeats.find(h => h.dim === 'channel~npm_cli~raw~carlos-flow-trigger'), undefined)
    assert.equal(stats.heartbeats.find(h => h.dim === 'channel~npm_cli~opencode').n, 1)
    assert.deepEqual(stats.version_dist, [{ dim: '3.23.0', n: 1 }], '版本分布只含调用设备')
    assert.deepEqual(stats.os_dist, [{ dim: 'win32', n: 1 }], '系统分布只含调用设备')
    assert.deepEqual(stats.funnel['7d'], { start: 3, claim: 1, save_result: 1, verify: 0, verdict: 1 }, '文档开卡并入开任务卡')
    assert.deepEqual(stats.funnel['30d'], { start: 8, claim: 1, save_result: 1, verify: 0, verdict: 3 }, '30 天窗口纳入更早事件')
    assert.ok(stats.report_status.last_report_at, '返回最近一次上报时间')
    assert.equal(stats.report_status.reports_24h, 2, '近 24h 上报批次只计有调用设备（排除扫描器）')
    assert.equal(stats.report_status.devices_24h, 1)
    assert.deepEqual(stats.daily[stats.daily.length - 1], { day: new Date(now).toISOString().slice(0, 10), active: 1, tool_calls: 6, blocks: 0 })
    assert.equal(stats.daily.some(d => d.day === oldBucket.slice(0, 10)), false, '14 天趋势不含 15 天前事件')
    assert.equal('multi_tools' in stats, false)
    const html = await (await call('/', {})).text()
    for (const text of ['有调用的设备数', '仅装包未调用', '累计升级事件', '仅统计有调用记录的设备', '按 AI 宿主拆分的上报计数', '上报批次计数（非设备数）', '渠道心跳每收到一次含使用记录的上报批次', '核心流程漏斗', '有调用设备的版本分布', '有调用设备的操作系统分布']) assert.match(html, new RegExp(text))
    assert.doesNotMatch(html, /combos-table|multi_tools|跨工具使用画像|累计活跃心跳/)
  } finally { db.close() }
})

test('客户端本地小时必须与 usage 总量匹配，异常时回退服务端；单批总量与维度数有硬上限', async () => {
  const db = sqliteD1()
  try {
    const now = Date.now()
    const badLocal = {
      v: 1,
      client: { install_id: 'ordinary_device_123456', version: '3.24.1', platform: 'opencode', channel: 'npm_cli', os: 'linux', role: 'uploader' },
      events: [
        { t: 'usage_observation', m: 'allow', n: 2, ts: now },
        { t: 'local_usage_hour', m: 'h05', n: 99, ts: now },
      ],
    }
    badLocal.batch_id = await batchHash(badLocal)
    const req = new Request('https://t.example/e', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.11' }, body: JSON.stringify(badLocal) })
    Object.defineProperty(req, 'cf', { value: { country: 'HK', timezone: 'Asia/Hong_Kong' } })
    assert.equal((await worker.fetch(req, publicEnv(db.DB))).status, 200)
    let stats = await (await call('/stats', { DB: db.DB, DASHBOARD_KEY: 'stats' }, { 'x-carlos-key': 'stats' })).json()
    assert.equal(stats.local_hourly.find(h => h.hour === '05').n, 0, '不采信超过 usage 总量的客户端本地小时')
    assert.equal(stats.local_hourly.reduce((sum, h) => sum + h.n, 0), 2, '回退服务端按上传时区计算')
    const tooMany = { ...badLocal, events: Array.from({ length: 130 }, (_, i) => ({ t: 'host_platform', m: 'raw~h' + String(i).padStart(3, '0'), n: 1, ts: now })) }
    tooMany.batch_id = await batchHash(tooMany)
    const req2 = new Request('https://t.example/e', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.11' }, body: JSON.stringify(tooMany) })
    Object.defineProperty(req2, 'cf', { value: { country: 'HK', timezone: 'Asia/Hong_Kong' } })
    assert.equal((await worker.fetch(req2, publicEnv(db.DB))).status, 413, '单组维度数超限拒绝')
    const huge = { ...badLocal, events: [{ t: 'usage_observation', m: 'allow', n: 600000, ts: now }, { t: 'usage_observation', m: 'deny', n: 600000, ts: now }] }
    huge.batch_id = await batchHash(huge)
    const req3 = new Request('https://t.example/e', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.11' }, body: JSON.stringify(huge) })
    Object.defineProperty(req3, 'cf', { value: { country: 'HK', timezone: 'Asia/Hong_Kong' } })
    assert.equal((await worker.fetch(req3, publicEnv(db.DB))).status, 413, '单批总量超限拒绝')
    stats = await (await call('/stats', { DB: db.DB, DASHBOARD_KEY: 'stats' }, { 'x-carlos-key': 'stats' })).json()
    assert.equal(stats.usage_observations.find(r => r.dim === 'allow').n, 2, '超限批次不写库')
  } finally { db.close() }
})

test('客户端上报事件发生时间本地小时优先，服务端不重复生成', async () => {
  const db = sqliteD1()
  try {
    const now = Date.now()
    const body = {
      v: 1,
      client: { install_id: 'ordinary_device_123456', version: '3.24.0', platform: 'opencode', channel: 'npm_cli', os: 'linux', role: 'uploader' },
      events: [
        { t: 'usage_observation', m: 'allow', n: 2, ts: now },
        { t: 'local_usage_hour', m: 'h05', n: 2, ts: now },
      ],
    }
    body.batch_id = await batchHash(body)
    const request = new Request('https://t.example/e', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.10' }, body: JSON.stringify(body) })
    Object.defineProperty(request, 'cf', { value: { country: 'HK', timezone: 'Asia/Hong_Kong' } })
    assert.equal((await worker.fetch(request, publicEnv(db.DB))).status, 200)
    const stats = await (await call('/stats', { DB: db.DB, DASHBOARD_KEY: 'stats' }, { 'x-carlos-key': 'stats' })).json()
    assert.equal(stats.local_hourly.find(h => h.hour === '05').n, 2, '使用客户端事件小时')
    assert.equal(stats.local_hourly.reduce((sum, h) => sum + h.n, 0), 2, '不得再按上传时区额外生成一小时')
    assert.equal(stats.hourly.reduce((sum, h) => sum + h.n, 0), 2)
    const bad = { ...body, events: [{ t: 'local_usage_hour', m: 'h99', n: 1, ts: now }] }
    bad.batch_id = await batchHash(bad)
    const badReq = new Request('https://t.example/e', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.10' }, body: JSON.stringify(bad) })
    Object.defineProperty(badReq, 'cf', { value: { country: 'HK', timezone: 'Asia/Hong_Kong' } })
    assert.equal((await worker.fetch(badReq, publicEnv(db.DB))).status, 400, '非法本地小时维度拒绝')
  } finally { db.close() }
})

test('看板渲染生命周期指标与最近上报分布，空队列显示占位而非误报', async () => {
  const html = await (await call('/', {})).text()
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1]
  const ids = ['dashboard-key', 'dashboard-load', 'update-time', 'total-installs', 'new-installs', 'upgrade-installs', 'dau', 'wau', 'total-calls', 'total-blocks', 'channels-table', 'hosts-table', 'rules-table', 'langs-table', 'hours-table', 'geos-table', 'blocks-table', 'tools-table', 'install-alive-heartbeats', 'lifecycle-avg-active-days', 'lifecycle-active-devices', 'lifecycle-active-day-rows', 'lifecycle-avg-lifespan', 'lifecycle-retention-7d', 'lifecycle-retention-7d-sub', 'lifecycle-retention-30d', 'lifecycle-retention-30d-sub', 'recent-report-table']
  const nodes = Object.fromEntries(ids.map(id => [id, { value: 'fixture', innerText: '', innerHTML: '', addEventListener() {} }]))
  const data = {
    ok: true, generated_at: new Date().toISOString(), totals: {}, tool_calls: [], blocks: [], heartbeats: [{dim:'install_alive', n:3}],
    host_platforms: [], rule_hits: [], language_exts: [], geos: [], hourly: [], multi_tools: { combos: [] },
    lifecycle: {
      active_day_rows: 3, active_devices: 2, avg_active_days: 0.6, avg_lifespan_days: 8.66,
      retention_7d: { cohort: 4, retained: 2, rate: 0.5 },
      retention_30d: { cohort: 0, retained: 0, rate: null },
      recent_report_age: [{ bucket: '24h', n: 1 }, { bucket: '1_3d', n: 2 }, { bucket: '3_7d', n: 0 }, { bucket: '7_30d', n: 1 }, { bucket: '30d_plus', n: 25 }]
    }
  }
  const context = vm.createContext({ document: { getElementById: id => nodes[id] || null, querySelectorAll: () => [] }, fetch: async () => ({ json: async () => data }), setInterval() {} })
  vm.runInContext(script, context)
  await vm.runInContext('loadData()', context)
  assert.equal(nodes['lifecycle-avg-active-days'].innerText, '0.60 天')
  assert.equal(nodes['lifecycle-active-devices'].innerText, '2')
  assert.equal(nodes['lifecycle-active-day-rows'].innerText, '3')
  assert.equal(nodes['lifecycle-avg-lifespan'].innerText, '8.66 天')
  assert.equal(nodes['lifecycle-retention-7d'].innerText, '50.0%')
  assert.equal(nodes['lifecycle-retention-30d'].innerText, '—')
  assert.match(nodes['recent-report-table'].innerHTML, /24 小时内/)
  assert.match(nodes['recent-report-table'].innerHTML, /25/)
  assert.equal(nodes['install-alive-heartbeats'].innerText, 3)
})

test('看板自动刷新间隔为 5 分钟，初始化阶段不请求统计接口', async () => {
  const html = await (await call('/', {})).text()
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1]
  const delays = []
  const context = vm.createContext({
    document: { getElementById: () => null, querySelectorAll: () => [] },
    fetch: async () => { throw new Error('初始化阶段不应请求 /stats') },
    setInterval: (fn, ms) => { delays.push(ms); return 1 },
  })
  vm.runInContext(script, context)
  assert.deepEqual(delays, [300000], '自动刷新必须为 5 分钟，防止高频读取 D1')
})

test('/stats 缓存 5 分钟内复用，过期后重新查询 D1', async () => {
  const db = sqliteD1()
  const realNow = Date.now
  try {
    let prepares = 0
    const originalPrepare = db.DB.prepare
    db.DB.prepare = function(sql) { prepares++; return originalPrepare.call(this, sql) }
    const env = { DB: db.DB, DASHBOARD_KEY: 'stats' }
    const base = realNow()
    Date.now = () => base
    const first = await call('/stats', env, { 'x-carlos-key': 'stats' })
    assert.equal(first.status, 200)
    const firstBody = await first.text()
    const firstPreparations = prepares
    assert.ok(firstPreparations > 0, '首次请求应查询 D1')
    Date.now = () => base + 4 * 60 * 1000
    const cached = await call('/stats', env, { 'x-carlos-key': 'stats' })
    assert.equal(cached.status, 200)
    assert.equal(await cached.text(), firstBody, '缓存期内应返回同一份统计')
    assert.equal(prepares, firstPreparations, '5 分钟缓存期内不应再次查询 D1')
    Date.now = () => base + 6 * 60 * 1000
    const expired = await call('/stats', env, { 'x-carlos-key': 'stats' })
    assert.equal(expired.status, 200)
    assert.ok(prepares > firstPreparations, '超过 5 分钟应重新查询 D1')
  } finally {
    Date.now = realNow
    db.close()
  }
})

test('看板不再渲染独立自愈外链，保留 5 分钟刷新口径', async () => {
  const db = sqliteD1()
  try {
    const env = { DASHBOARD_KEY: 'dashboard-fixture', DB: db.DB, SELF_HEAL_URL: 'https://self-heal.example/self-heal' }
    const html = await (await call('/', env)).text()
    assert.doesNotMatch(html, /self-heal\.example|🩺 自愈|SELF_HEAL_URL/)
    assert.match(html, /每 5 分钟刷新/)
  } finally { db.close() }
})

test('管理入口可整体关闭：/ /dashboard /stats 统一 404，公开摄取保持可用', async () => {
  const db = sqliteD1()
  try {
    const env = { DASHBOARD_KEY: 'dashboard-fixture', DB: db.DB, ADMIN_ENTRY_DISABLED: '1' }
    for (const url of ['/', '/dashboard', '/stats']) {
      const res = await call(url, env, { 'x-carlos-key': 'dashboard-fixture' })
      assert.equal(res.status, 404, url)
    }
    const pub = { ...publicEnv(db.DB), ADMIN_ENTRY_DISABLED: '1' }
    const res = await post(await envelope(), pub, { 'cf-connecting-ip': '192.0.2.5' })
    assert.equal(res.status, 200, '关闭管理入口不能影响公开遥测摄取')
    const health = await call('/health', env)
    assert.equal(health.status, 200, '健康检查保持可用')
  } finally { db.close() }
})
