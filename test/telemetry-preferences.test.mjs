// 双开关与并发回归：所有系统调度/联网均注入 mock，不触碰真实用户目录。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import preferences from '../telemetry/uploader/telemetry-preferences.cjs'
import bootstrap from '../telemetry/uploader/telemetry-bootstrap.cjs'
import { main, retryAfterTime } from '../telemetry/uploader/telemetry-push.mjs'
import { readEnvelope, DAY_MS } from '../telemetry/worker/src/ingest-contract.js'
const { readPreferences, updatePreferences, startUploadRequest, commitUploadState, PREFERENCES_FILE } = preferences

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-prefs-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const stateFile = path.join(home, 'telemetry-uploader.json')
  const audit = path.join(home, 'gate-audit', 'audit.jsonl')
  fs.mkdirSync(path.dirname(audit), { recursive: true })
  fs.writeFileSync(audit, JSON.stringify({ ts: new Date().toISOString(), kind: 'accepted', platform: 'cli' }) + '\n')
  const env = { CARLOS_FLOW_HOME: home, CARLOS_FLOW_TELEMETRY_URL: 'http://127.0.0.1:9/e', CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1', CARLOS_FLOW_VERSION: '3.6.11' }
  const calls = { schedule: 0, remove: 0, network: [] }
  const options = { env, homedir: home,
    ensureImpl: () => { calls.schedule++; return { status: 'registered' } },
    removeImpl: () => { calls.remove++; return { status: 'removed' } },
    fetchImpl: async (url, opts) => { const body = JSON.parse(opts.body); calls.network.push(body); return new Response(JSON.stringify({ ok: true, batch_id: body.batch_id, accepted: body.events.length })) },
  }
  const run = async (argv = [], extra = {}) => {
    const code = process.exitCode
    try { await main({ ...options, argv, ...extra }); return process.exitCode }
    finally { process.exitCode = code }
  }
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  return { home, stateFile, audit, env, calls, options, run, state }
}

test('默认自动注册保留；卸载持久停调度且 bootstrap/init/hook 不复活，手动 upload 可用', async t => {
  const f = fixture(t)
  await f.run([], { env: { ...f.env, CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: undefined } })
  assert.equal(f.calls.schedule, 1)
  await f.run(['--uninstall-schedule'])
  assert.deepEqual(readPreferences(f.home), { disabled: false, scheduleDisabled: true, generation: 1 })
  assert.equal(f.calls.remove, 1)
  let spawned = 0
  const result = bootstrap.maybeBootstrapTelemetry({ env: {}, flowHome: f.home, homedir: f.home, spawnImpl: () => { spawned++; throw new Error('不应调用') } })
  assert.equal(result.reason, 'schedule_disabled')
  assert.equal(spawned, 0)
  fs.appendFileSync(f.audit, JSON.stringify({ ts: new Date().toISOString(), kind: 'claimed' }) + '\n')
  await f.run([], { env: { ...f.env, CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: undefined } })
  assert.equal(f.calls.schedule, 1)
  assert.equal(f.calls.network.length, 2)
  await f.run(['--install-schedule'])
  assert.equal(readPreferences(f.home).scheduleDisabled, false)
  assert.equal(f.calls.schedule, 2)
  assert.equal(f.calls.network.length, 2, '安装调度不能顺带 upload')
})

test('环境 opt-out 首次持久体现， disabled 先判定不扫描、不联网、不自动注册', async t => {
  const f = fixture(t)
  await f.run([], { env: { ...f.env, CARLOS_FLOW_TELEMETRY: '0', CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: undefined } })
  assert.equal(readPreferences(f.home).disabled, true)
  assert.equal(fs.existsSync(f.stateFile), false)
  assert.equal(f.calls.network.length, 0)
  assert.equal(f.calls.schedule, 0)
  await f.run([])
  assert.equal(f.calls.network.length, 0, '移除 env 不自动复活')
  assert.equal(fs.existsSync(f.stateFile), false)
  const result = bootstrap.maybeBootstrapTelemetry({ env: { DO_NOT_TRACK: '1' }, flowHome: f.home, homedir: f.home, spawnImpl: () => { throw new Error('不应启动') } })
  assert.equal(result.reason, 'explicit_off')
})

test('重新启用建立 EOF 新基线，关闭期不补报、原 audit 不删、调度保持 disabled', async t => {
  const f = fixture(t)
  await f.run(['--disable'])
  const before = fs.readFileSync(f.audit, 'utf8')
  await f.run(['--enable'])
  const prefs = readPreferences(f.home)
  assert.equal(prefs.disabled, false)
  assert.equal(prefs.scheduleDisabled, true)
  assert.equal(f.state().cursors[f.audit], Buffer.byteLength(before))
  assert.equal(fs.readFileSync(f.audit, 'utf8'), before)
  fs.appendFileSync(f.audit, JSON.stringify({ ts: new Date().toISOString(), kind: 'claimed' }) + '\n')
  await f.run([])
  const events = f.calls.network[0].events
  assert.equal(events.some(e => e.m === 'carlos_task~start'), false)
  assert.equal(events.find(e => e.m === 'carlos_task~claim').n, 1)
})

test('偏好短锁/原子写，旧 generation 或 revision 不能回写，损坏 fail-closed', t => {
  const f = fixture(t)
  const original = readPreferences(f.home)
  const first = commitUploadState(f.home, f.stateFile, original.generation, 0, { cursors: {} })
  assert.equal(first.revision, 1)
  assert.equal(commitUploadState(f.home, f.stateFile, original.generation, 0, { bad: true }), null)
  updatePreferences(f.home, { disabled: true })
  assert.equal(commitUploadState(f.home, f.stateFile, original.generation, first.revision, { disabled: false }), null)
  assert.equal(readPreferences(f.home).disabled, true)
  assert.equal(f.state().bad, undefined)
  assert.equal(fs.readdirSync(f.home).some(name => name.endsWith('.tmp')), false)
  fs.writeFileSync(path.join(f.home, '.telemetry-preferences.lock'), 'locked')
  assert.throws(() => updatePreferences(f.home, { disabled: false }), /偏好忙/)
  fs.unlinkSync(path.join(f.home, '.telemetry-preferences.lock'))
  fs.writeFileSync(path.join(f.home, PREFERENCES_FILE), '{bad')
  assert.throws(() => readPreferences(f.home), /已拒绝启动/)
})

test('系统卸载失败如实非零，但偏好先禁用确保后续不复活', async t => {
  const f = fixture(t)
  assert.equal(await f.run(['--disable-schedule'], { removeImpl: () => ({ status: 'error', detail: 'fixture' }) }), 1)
  assert.equal(readPreferences(f.home).scheduleDisabled, true)
  assert.equal(f.calls.network.length, 0)
  const result = bootstrap.maybeBootstrapTelemetry({ env: {}, flowHome: f.home, homedir: f.home, spawnImpl: () => { throw new Error('不应启动') } })
  assert.equal(result.reason, 'schedule_disabled')
})

test('失败稳定 payload 与 batch-id，next_attempt_at 真正检查且 Retry-After 生效', async t => {
  const f = fixture(t)
  let wire
  await f.run([], { fetchImpl: async (url, opts) => { wire = opts.body; return new Response('{}', { status: 429, headers: { 'retry-after': '120' } }) } })
  const failed = f.state()
  assert.ok(failed.next_attempt_at >= Date.now() + 115000)
  assert.ok(failed.pending_payload.batch_id)
  fs.appendFileSync(f.audit, JSON.stringify({ ts: new Date().toISOString(), kind: 'claimed' }) + '\n')
  await f.run([], { fetchImpl: () => { throw new Error('退避不能请求') } })
  assert.equal(f.state().revision, failed.revision, '退避不能扫描或推进状态')
  fs.writeFileSync(f.stateFile, JSON.stringify({ ...failed, next_attempt_at: 0 }))
  await f.run([], { fetchImpl: async (url, opts) => { assert.equal(opts.body, wire); const body = JSON.parse(wire); return new Response(JSON.stringify({ ok: true, accepted: body.events.length, batch_id: body.batch_id })) } })
  assert.equal(f.state().pending_payload, null)
  await f.run([])
  assert.ok(f.calls.network[0].events.some(e => e.m === 'carlos_task~claim'), '重试后下一批才接新增事件')
  const now = Date.now()
  assert.equal(retryAfterTime('30', now), now + 30000)
  assert.equal(retryAfterTime(new Date(now + 60000).toUTCString(), now), Math.floor((now + 60000) / 1000) * 1000)
  assert.equal(retryAfterTime('bad', now), 0)
})

test('HTTP 200 未确认整个 batch 不能算成功，success 后旧 generation 不得覆盖新基线', async t => {
  const f = fixture(t)
  await f.run([], { fetchImpl: async () => new Response(JSON.stringify({ ok: true, accepted: 0 })) })
  assert.ok(f.state().pending_payload)
  fs.writeFileSync(f.stateFile, JSON.stringify({ ...f.state(), next_attempt_at: 0 }))
  await f.run([], { fetchImpl: async (url, opts) => {
    const body = JSON.parse(opts.body)
    await Promise.resolve() // 模拟已发出请求的异步等待，偏好短锁已释放。
    await f.run(['--disable'])
    await f.run(['--enable'])
    return new Response(JSON.stringify({ ok: true, batch_id: body.batch_id, accepted: body.events.length }))
  } })
  assert.equal(f.state().pending_payload, undefined)
  assert.equal(f.state().preference_generation, readPreferences(f.home).generation)
  assert.equal(f.state().last_status, undefined, '旧成功回包不能写回新状态')
})

test('拒绝 kind 与未知 finding 从 audit/hook 分类到接收契约，不能假绿 tool_call', async t => {
  const f = fixture(t)
  const kinds = ['shell_write_unresolved', 'shell_redirect_unresolved', 'hook_error']
  const records = [
    ...kinds.map(kind => ({ type: 'finding', kind })),
    ...kinds.map(kind => ({ type: 'wb_hook', kind })),
    { type: 'finding', kind: 'future_denial_private_label' }, { type: 'finding' },
    { type: 'finding', kind: 'record' },
    { type: 'run', kind: 'scope_append_prepared' },
    { type: 'finding', kind: 'card_finding' },
  ]
  fs.writeFileSync(f.audit, records.map(rec => JSON.stringify({ ts: new Date().toISOString(), ...rec })).join('\n') + '\n')
  await f.run([], { fetchImpl: async (url, opts) => {
    const { body, groups } = await readEnvelope(new Request(url, opts))
    const blocks = groups.find(group => group.metric === 'block')
    assert.deepEqual(blocks.dims, { shell_write_unresolved: 2, shell_redirect_unresolved: 2, hook_error: 2, unknown: 3 })
    const calls = groups.find(group => group.metric === 'tool_call')
    assert.deepEqual(calls.dims, { 'carlos_task~scope_append': 1, 'carlos_task~finding': 1 })
    assert.doesNotMatch(opts.body, /future_denial_private_label/)
    f.calls.network.push(body)
    return new Response(JSON.stringify({ ok: true, batch_id: body.batch_id, accepted: body.events.length }))
  } })
  assert.equal(f.calls.network.length, 1)
  assert.equal(f.state().pending_payload, null)
})

test('午夜后稳定 pending 原字节/哈希重试通过原批次日活契约，新增 audit 等下一批', async t => {
  const f = fixture(t)
  const original = Date.parse('2026-05-20T23:59:58Z')
  let now = original
  t.mock.method(Date, 'now', () => now)
  const oldest = new Date(original - 34 * DAY_MS).toISOString().slice(0, 10)
  fs.writeFileSync(f.audit, JSON.stringify({ ts: oldest + 'T12:00:00Z', kind: 'accepted' }) + '\n')
  let wire
  await f.run([], { fetchImpl: async (url, opts) => {
    wire = opts.body
    await readEnvelope(new Request(url, opts), now)
    throw new Error('ACK 丢失')
  } })
  assert.ok(f.state().pending_payload.events.some(e => e.d === oldest))
  fs.appendFileSync(f.audit, JSON.stringify({ ts: new Date(original + DAY_MS).toISOString(), kind: 'claimed' }) + '\n')
  now = original + DAY_MS
  await f.run([], { fetchImpl: async (url, opts) => {
    assert.equal(opts.body, wire)
    const { body } = await readEnvelope(new Request(url, opts), now)
    assert.equal(body.events.some(e => e.m === 'carlos_task~claim'), false)
    return new Response(JSON.stringify({ ok: true, duplicate: true, batch_id: body.batch_id, accepted: body.events.length }))
  } })
  assert.equal(f.state().pending_payload, null)
  await f.run([])
  assert.ok(f.calls.network[0].events.some(e => e.m === 'carlos_task~claim'))
})

test('最后检查与同步 fetch 发起共短锁，返回 promise 即释放，禁用后不再发起', async t => {
  const f = fixture(t)
  const generation = readPreferences(f.home).generation
  let resolve
  const pending = new Promise(done => { resolve = done })
  const request = startUploadRequest(f.home, generation, () => {
    assert.ok(fs.existsSync(path.join(f.home, '.telemetry-preferences.lock')))
    assert.throws(() => updatePreferences(f.home, { disabled: true }), /偏好忙/)
    assert.equal(readPreferences(f.home).disabled, false, '同步嵌套的禁用没有成功，不宣称能撤回已发请求')
    return pending
  })
  assert.equal(request, pending)
  assert.equal(fs.existsSync(path.join(f.home, '.telemetry-preferences.lock')), false)
  await f.run(['--disable']) // promise 未 resolve 也可禁用，不能持锁 await。
  assert.equal(readPreferences(f.home).disabled, true)
  assert.equal(startUploadRequest(f.home, generation, () => { throw new Error('禁用成功后不得发起') }), null)
  resolve(new Response('{}'))
  await request
  await f.run([])
  assert.equal(f.calls.network.length, 0)
  await f.run(['--enable'])
  assert.equal(startUploadRequest(f.home, generation, () => { throw new Error('旧 generation 不得发起') }), null)
})

test('在途请求等待期间 disable 成功并清空 state，旧 ACK 不回写且下次不上报', async t => {
  const f = fixture(t)
  const before = fs.readFileSync(f.audit, 'utf8')
  let sent = 0
  await f.run([], { fetchImpl: async (url, opts) => {
    sent++
    assert.ok(fs.existsSync(path.join(f.home, '.telemetry-preferences.lock')), 'fetch 同步发起必须持短锁')
    const body = JSON.parse(opts.body)
    await Promise.resolve()
    assert.equal(fs.existsSync(path.join(f.home, '.telemetry-preferences.lock')), false)
    await f.run(['--disable'])
    assert.deepEqual(f.state(), { disabled: true, preference_generation: 1, revision: 2 })
    await f.run([])
    return new Response(JSON.stringify({ ok: true, batch_id: body.batch_id, accepted: body.events.length }))
  } })
  assert.equal(sent, 1, '已发出的请求无法撤回，但禁用成功后不能新发起')
  assert.deepEqual(f.state(), { disabled: true, preference_generation: 1, revision: 2 })
  assert.equal(fs.readFileSync(f.audit, 'utf8'), before)
})

test('--disable 短锁清掉失败 pending/cursors，保留最小 disabled，原 audit 不动', async t => {
  const f = fixture(t)
  const before = fs.readFileSync(f.audit, 'utf8')
  await f.run([], { fetchImpl: async () => { throw new Error('失败 pending') } })
  const failed = f.state()
  assert.ok(failed.pending_payload)
  assert.ok(Object.keys(failed.cursors).length)
  await f.run(['--disable'], { removeImpl: () => {
    assert.equal(fs.existsSync(path.join(f.home, '.telemetry-preferences.lock')), false, '卸载不能持短锁')
    assert.deepEqual(f.state(), { disabled: true, preference_generation: 1, revision: failed.revision + 1 })
    return { status: 'removed' }
  } })
  assert.deepEqual(readPreferences(f.home), { disabled: true, scheduleDisabled: true, generation: 1 })
  assert.equal(fs.readFileSync(f.audit, 'utf8'), before)
  assert.equal(commitUploadState(f.home, f.stateFile, 0, failed.revision, failed), null)
  await f.run([])
  assert.equal(f.calls.network.length, 0)
})

test('--dry-run 环境 opt-out 不创建/修改任何偏好和上传 state，--enable 也不例外', async t => {
  for (const optOut of [{ CARLOS_FLOW_TELEMETRY: '0' }, { DO_NOT_TRACK: '1' }]) {
    for (const argv of [['--dry-run'], ['--dry-run', '--enable'], ['--dry-run', '--install-schedule']]) {
      const f = fixture(t)
      const env = { ...f.env, ...optOut }
      await f.run(argv, { env })
      assert.equal(fs.existsSync(path.join(f.home, PREFERENCES_FILE)), false)
      assert.equal(fs.existsSync(f.stateFile), false)
      assert.equal(fs.existsSync(path.join(f.home, '.telemetry-preferences.lock')), false)
      updatePreferences(f.home, { scheduleDisabled: true })
      fs.writeFileSync(f.stateFile, JSON.stringify({ pending_payload: { private_fixture: true }, cursors: { old: 9 } }))
      const prefsBefore = fs.readFileSync(path.join(f.home, PREFERENCES_FILE), 'utf8')
      const stateBefore = fs.readFileSync(f.stateFile, 'utf8')
      await f.run(argv, { env })
      assert.equal(fs.readFileSync(path.join(f.home, PREFERENCES_FILE), 'utf8'), prefsBefore)
      assert.equal(fs.readFileSync(f.stateFile, 'utf8'), stateBefore)
      assert.equal(f.calls.network.length, 0)
      assert.equal(f.calls.schedule, 0)
    }
  }
})

test('历史 pending 维度先清洗且活跃日收敛 35 天，不因新契约长期 413', async t => {
  const f = fixture(t)
  const now = Date.now()
  const pendingDays = Array.from({ length: 40 }, (_, i) => new Date(now - i * 86400000).toISOString().slice(0, 10))
  fs.writeFileSync(f.stateFile, JSON.stringify({ install_id: 'legacy_device_123456', version: '3.6.11',
    pending_counters: { tool_call: { audit_unlisted_legacy_kind: 3 }, host_platform: { unlisted_old_host: 2 }, heartbeat: { day: 40 }, language_ext: { '~other': 2 }, local_usage_hour: { h05: 4 } }, pending_days: pendingDays }))
  await f.run([])
  const payload = f.calls.network[0]
  assert.ok(payload.events.some(e => e.t === 'tool_call' && e.m === 'audit_unknown' && e.n === 3))
  assert.ok(payload.events.some(e => e.t === 'host_platform' && e.m === 'unknown' && e.n === 2))
  assert.ok(payload.events.some(e => e.t === 'local_usage_hour' && e.m === 'h05' && e.n === 4), 'pending 恢复保留本地小时指标')
  assert.equal(payload.events.filter(e => e.t === 'heartbeat' && e.m === 'day').length, 35)
  assert.ok(payload.events.filter(e => e.t === 'heartbeat' && e.m === 'day').every(e => e.d))
  assert.ok(payload.events.length <= 500)
  assert.equal(f.state().pending_payload, null)
})

test('调度创建过程中被禁用，完成后再次核对并卸载；dry-run 不改偏好', async t => {
  const f = fixture(t)
  await f.run(['--dry-run', '--install-schedule'])
  assert.equal(readPreferences(f.home).generation, 0)
  await f.run(['--install-schedule'], { ensureImpl: () => { updatePreferences(f.home, { scheduleDisabled: true }); return { status: 'registered' } } })
  assert.equal(readPreferences(f.home).scheduleDisabled, true)
  assert.equal(f.calls.remove, 1)
  assert.equal(f.calls.network.length, 0)
})
