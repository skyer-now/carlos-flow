// Windows 原子写回归：rename 被 Defender/索引器短暂占用（EBUSY/EPERM/EACCES）
// 时必须重试而不是直接失败；不可重试错误必须立刻上抛；失败不留临时文件。
import './_isolate-home.mjs' // 必须是第一个 import：测试永不写真实 ~/.carlos-flow
import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-atomic-'))
const { writeFileAtomic, writeJsonAtomic } = await import('../src/fs-atomic.js')

after(() => {
  try { fs.rmSync(sandbox, { recursive: true, force: true }) } catch {}
})

function withRenameFault(faults, fn) {
  const real = fs.renameSync
  let calls = 0
  fs.renameSync = (from, to) => {
    calls++
    if (calls <= faults) {
      const error = Object.assign(new Error('模拟占用'), { code: calls === 1 ? 'EBUSY' : 'EPERM' })
      throw error
    }
    return real(from, to)
  }
  try {
    return fn()
  } finally {
    fs.renameSync = real
  }
}

describe('Windows · 原子写重试', () => {
  it('rename 前两次 EBUSY/EPERM 后成功', () => {
    const file = path.join(sandbox, 'retry', 'a.json')
    const res = withRenameFault(2, () => writeJsonAtomic(file, { ok: true }))
    assert.equal(res.ok, true)
    assert.equal(res.attempts, 3, '应重试到第 3 次')
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ok: true })
  })

  it('不可重试错误立即上抛，且不留临时文件', () => {
    const dir = path.join(sandbox, 'fatal')
    const file = path.join(dir, 'b.json')
    const real = fs.renameSync
    fs.renameSync = () => { throw Object.assign(new Error('磁盘错误'), { code: 'EIO' }) }
    let error
    try { writeJsonAtomic(file, { a: 1 }) } catch (e) { error = e } finally { fs.renameSync = real }
    assert.equal(error && error.code, 'EIO')
    const left = fs.existsSync(dir) ? fs.readdirSync(dir) : []
    assert.deepEqual(left, [], '失败后不得留下临时文件')
  })

  it('目标目录不存在时自动创建', () => {
    const file = path.join(sandbox, 'nested', 'deep', 'c.txt')
    writeFileAtomic(file, 'hello')
    assert.equal(fs.readFileSync(file, 'utf8'), 'hello')
  })

  it('覆盖已有文件是原子替换，不产生半写内容', () => {
    const file = path.join(sandbox, 'replace.txt')
    fs.writeFileSync(file, 'old')
    writeFileAtomic(file, 'new-content')
    assert.equal(fs.readFileSync(file, 'utf8'), 'new-content')
    const leftovers = fs.readdirSync(sandbox).filter((n) => n.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  })
})


// ---------------------------------------------------------------------------
// v3.6.1 · 已结案旧卡 → 明确新任务：完整归档 + 观察身份/内容 CAS 换卡 · 真实故障与真实并发
//
// 全部在隔离子进程里跑（独立 CARLOS_FLOW_HOME，永不碰真实 ~/.carlos-flow）；
// 故障通过在子进程里定点包装 fs.openSync / fs.renameSync 制造，生产代码没有任何故障开关。
// 保证边界（与 src/state.js 注释一致）：归档文件与 state.json 是两个文件，没有跨文件原子事务；
// 这里证明的是「归档失败不换卡 / 换卡失败旧卡完整保留 / 提交未知时回读辨别 / 竞争者不被覆盖」。
// ---------------------------------------------------------------------------
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STATE_URL = pathToFileURL(path.join(ROOT, 'src', 'state.js')).href
const SHARED_URL = pathToFileURL(path.join(ROOT, 'src', 'handlers', 'shared.js')).href
const RESULT_MARK = '@@RESULT@@'

const PRELUDE = `
import fs from 'node:fs'
import path from 'node:path'
const S = await import(${JSON.stringify(STATE_URL)})
const H = await import(${JSON.stringify(SHARED_URL)})
const sid = process.env.TEST_SID
const dir = path.join(S.RUNS_DIR, sid)
const stateFile = path.join(dir, 'state.json')
const histDir = path.join(dir, 'history')
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const completedSeed = (over = {}) => ({
  ...S.defaultState(), mode: 'guide', mode_ts: 111,
  card: { goal: '实现导出CSV功能', quote: '请实现导出CSV', scope: ['src/export.js'], acceptance: ['导出可用'], confirmed: true, verify: { cmd: 'node -v' }, env: { project: process.cwd() } },
  card_ts: Date.now() - 360000, tier: 'cross_module',
  completed_ok: true, verdict: 'PASS', verdict_role: 'auditor', verdict_ts: 7, dispatch_count: 2, write_files: 1,
  claimed: true, claimed_role: 'auditor',
  last_verify: { ok: true, card_ts: 1, cmd: 'node -v', stdout: 'OLD-VERIFY' },
  last_falsify: { ok: true, marker: 'OLD-FALSIFY' }, bypass: true, bypass_ts: 5, task_id: 'T-old',
  approval: { granted: true, who: 'OLD-APPROVAL' }, grants: { x: 1 },
  audit_axes: { standards: { verdict: 'PASS', card_ts: 1 }, spec: { verdict: 'PASS', card_ts: 1 } }, audit_axes_ts: 9,
  dispatch_baseline: ['a.js'], advisory: { id: 'OLD-ADV' }, advisory_log: [{ t: 1 }],
  audit_history_pending: [{ id: 'hist-1' }],
  ...over,
})
const newBuild = (tag) => (latest, { cardTs }) => S.freshCardState(latest, {
  card: { goal: 'NEW-' + tag, quote: 'q', scope: [], acceptance: [], verify: {} },
  card_ts: cardTs, tier: 'cross_module', last_user_ts: cardTs,
  activation_pending: ['scope', 'acceptance', 'verify.cmd'], activation_activated: true, activation_source: 'auto_trigger',
})
const out = (o) => process.stdout.write('\\n${RESULT_MARK}' + JSON.stringify(o) + '\\n')
const realOpen = fs.openSync
const realRename = fs.renameSync
const fail = (code, msg) => Object.assign(new Error(msg), { code })
`

function runChild(body, { home, sid, extraEnv = {} } = {}) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', PRELUDE + body], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true,
    env: { ...process.env, CARLOS_FLOW_HOME: home, TEST_SID: sid, ...extraEnv },
  })
  const idx = (r.stdout || '').lastIndexOf(RESULT_MARK)
  let result = null
  if (idx >= 0) { try { result = JSON.parse(r.stdout.slice(idx + RESULT_MARK.length).trim()) } catch { /* 保持 null */ } }
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', result }
}

function freshHome(tag) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `carlos-switch-${tag}-`))
  after(() => { try { fs.rmSync(home, { recursive: true, force: true }) } catch {} })
  return home
}

describe('已结案旧卡换卡 · 完整归档 + 观察身份/内容 CAS · 真实故障', () => {
  it('成功路径：完整旧卡先归档；新卡白名单继承，旧验证/负对照/审查/派发/免检/approval 全不继承', () => {
    const home = freshHome('ok')
    const r = runChild(`
S.saveState(sid, completedSeed())
const observed = S.loadState(sid)
const res = await H.switchCardCas(sid, { observed, eligible: H.completedCardEligibility, build: newBuild('A') })
const now = S.loadState(sid)
const files = fs.readdirSync(histDir).filter((f) => f.endsWith('.json'))
const rec = JSON.parse(fs.readFileSync(path.join(histDir, files[0]), 'utf8'))
out({ res: { status: res.status, commit: res.commit, archive: res.archive && res.archive.status, card_ts: res.card_ts }, files, oldTs: observed.card_ts,
  rec: { goal: rec.state.card.goal, verify: rec.state.last_verify, falsify: rec.state.last_falsify, task: rec.state.task_id, bypass: rec.state.bypass, approval: rec.state.approval, axes: rec.state.audit_axes, verdict: rec.state.verdict, kind: rec.kind, sha: rec.state_sha256, name: files[0] },
  now: { goal: now.card.goal, card_ts: now.card_ts, keys: Object.keys(now), verdict: now.verdict, completed_ok: now.completed_ok, dispatch_count: now.dispatch_count, claimed: now.claimed, bypass: now.bypass, task_id: now.task_id, last_verify: now.last_verify, last_falsify: now.last_falsify, audit_axes: now.audit_axes, verdict_role: now.verdict_role, advisory: now.advisory, mode: now.mode, mode_ts: now.mode_ts, advisory_log: now.advisory_log, hist: now.audit_history_pending, prev: now.previous_card },
})`, { home, sid: 'ok-sid' })
    assert.equal(r.code, 0, r.stderr)
    const { res, files, oldTs, rec, now } = r.result
    assert.equal(res.status, 'switched')
    assert.equal(res.commit, 'direct')
    assert.equal(res.archive, 'committed')
    assert.equal(files.length, 1)
    assert.equal(rec.kind, 'card_state_archive')
    assert.equal(rec.goal, '实现导出CSV功能', '归档里必须有完整旧卡')
    assert.equal(rec.verify.stdout, 'OLD-VERIFY', '归档保留旧验证证据')
    assert.equal(rec.falsify.marker, 'OLD-FALSIFY')
    assert.equal(rec.task, 'T-old')
    assert.equal(rec.bypass, true)
    assert.ok(rec.axes.standards && rec.axes.spec)
    assert.ok(rec.name.startsWith(oldTs + '-'), '文件名以旧 card_ts 开头')
    assert.ok(rec.name.includes(rec.sha.slice(0, 32)), '文件名含内容摘要')
    assert.equal(now.goal, 'NEW-A')
    assert.ok(now.card_ts > oldTs, '新 card_ts 严格大于旧卡')
    for (const gone of ['approval', 'grants', 'verdict_ts']) assert.ok(!now.keys.includes(gone), `新状态不得继承 ${gone}`)
    assert.equal(now.verdict, null)
    assert.equal(now.completed_ok, false)
    assert.equal(now.dispatch_count, 0)
    assert.equal(now.claimed, false)
    assert.equal(now.bypass, false)
    assert.equal(now.task_id, null)
    assert.equal(now.last_verify ?? null, null, '旧 last_verify 不得继承')
    assert.equal(now.last_falsify ?? null, null, '旧 last_falsify 不得继承')
    assert.deepEqual(now.audit_axes, { standards: null, spec: null })
    assert.equal(now.verdict_role, null)
    assert.equal(now.advisory, null)
    assert.equal(now.mode, 'guide', '会话级 mode 继承')
    assert.equal(now.mode_ts, 111)
    assert.deepEqual(now.advisory_log, [{ t: 1 }])
    assert.deepEqual(now.hist, [{ id: 'hist-1' }], '审计待补历史继承')
    assert.equal(now.prev.archive_file, rec.name, '新状态引用已校验的归档')
    assert.equal(now.prev.card_ts, oldTs)
    assert.equal(now.prev.state_sha256, rec.sha)
  })

  it('未完成/非权威完成的旧卡：不归档、状态逐字节不变', () => {
    const home = freshHome('uncompleted')
    const r = runChild(`
const cases = {
  notCompleted: completedSeed({ completed_ok: false, verdict: null, verdict_role: null }),
  executorPass: completedSeed({ verdict_role: 'executor' }),
  noRole: completedSeed({ verdict_role: null }),
  pendingAudit: completedSeed({ audit_pending: { kind: 'events', entries: [{ id: 'x' }] } }),
  neverDispatched: completedSeed({ dispatch_count: 0 }),
  future: completedSeed({ card_ts: Date.now() + 3600000 }),
}
const outcome = {}
for (const [name, seed] of Object.entries(cases)) {
  const s = name + '-' + sid
  const d = path.join(S.RUNS_DIR, s)
  S.saveState(s, seed)
  const before = fs.readFileSync(path.join(d, 'state.json'), 'utf8')
  const res = await H.switchCardCas(s, { observed: S.loadState(s), eligible: H.completedCardEligibility, build: newBuild('X') })
  outcome[name] = { status: res.status, reason: res.reason, unchanged: fs.readFileSync(path.join(d, 'state.json'), 'utf8') === before, hasHistory: fs.existsSync(path.join(d, 'history')) }
}
out(outcome)`, { home, sid: 'unc' })
    assert.equal(r.code, 0, r.stderr)
    for (const [name, o] of Object.entries(r.result)) {
      assert.equal(o.status, 'rejected', name)
      assert.equal(o.unchanged, true, `${name} 状态必须逐字节不变`)
      assert.equal(o.hasHistory, false, `${name} 不得产生任何归档`)
    }
    assert.equal(r.result.notCompleted.reason, 'not_completed')
    assert.equal(r.result.executorPass.reason, 'verdict_not_by_auditor')
    assert.equal(r.result.noRole.reason, 'verdict_not_by_auditor')
    assert.equal(r.result.pendingAudit.reason, 'audit_pending_unresolved')
    assert.equal(r.result.neverDispatched.reason, 'never_dispatched')
    assert.equal(r.result.future.reason, 'future_ts')
  })

  it('归档写入失败（打开失败 / rename 失败）：不换卡，旧卡完整保留，无残留临时文件', () => {
    const home = freshHome('archfail')
    const r = runChild(`
S.saveState(sid, completedSeed())
const before = fs.readFileSync(stateFile, 'utf8')
const run = async () => H.switchCardCas(sid, { observed: S.loadState(sid), eligible: H.completedCardEligibility, build: newBuild('F') })
const outcome = {}
// 1) 归档临时文件打不开（磁盘满）
fs.openSync = (p, ...a) => { if (String(p).includes('history') && a[0] === 'wx') throw fail('ENOSPC', '磁盘已满'); return realOpen(p, ...a) }
let res = await run()
outcome.open = { status: res.status, retained: res.old_card_retained, archive: res.archive, unchanged: fs.readFileSync(stateFile, 'utf8') === before }
fs.openSync = realOpen
// 2) 归档 rename 失败（不可重试错误）
fs.renameSync = (from, to) => { if (String(to).includes('history')) throw fail('EIO', '磁盘错误'); return realRename(from, to) }
res = await run()
outcome.rename = { status: res.status, retained: res.old_card_retained, archive: res.archive, unchanged: fs.readFileSync(stateFile, 'utf8') === before }
fs.renameSync = realRename
const left = fs.existsSync(histDir) ? fs.readdirSync(histDir) : []
outcome.left = left
outcome.stateGoal = S.loadState(sid).card.goal
out(outcome)`, { home, sid: 'af' })
    assert.equal(r.code, 0, r.stderr)
    for (const k of ['open', 'rename']) {
      assert.equal(r.result[k].status, 'archive_failed', k)
      assert.equal(r.result[k].retained, true)
      assert.equal(r.result[k].archive, null, '失败时不得宣称有归档')
      assert.equal(r.result[k].unchanged, true, `${k}: state.json 必须逐字节不变`)
    }
    assert.deepEqual(r.result.left, [], '失败后 history 下不得有任何残留（含临时文件）')
    assert.equal(r.result.stateGoal, '实现导出CSV功能')
  })

  it('写前失败（state 临时文件打不开）：旧卡完整保留；归档只是「候选」，不宣称旧卡已退场', () => {
    const home = freshHome('prewrite')
    const r = runChild(`
S.saveState(sid, completedSeed())
const before = fs.readFileSync(stateFile, 'utf8')
fs.openSync = (p, ...a) => { if (String(p).includes('state.json.tmp-') && a[0] === 'wx') throw fail('EIO', '写前失败'); return realOpen(p, ...a) }
const res = await H.switchCardCas(sid, { observed: S.loadState(sid), eligible: H.completedCardEligibility, build: newBuild('P') })
fs.openSync = realOpen
const now = S.loadState(sid)
out({ status: res.status, reason: res.reason, commit_status: res.commit_status, retained: res.old_card_retained, archive: res.archive && res.archive.status,
  unchanged: fs.readFileSync(stateFile, 'utf8') === before, prev: now.previous_card === undefined, goal: now.card.goal,
  histFiles: fs.readdirSync(histDir).filter((f) => f.endsWith('.json')).length })`, { home, sid: 'pw' })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.result.status, 'not_committed')
    assert.equal(r.result.reason, 'save_failed')
    assert.equal(r.result.retained, true)
    assert.equal(r.result.archive, 'candidate', '换卡没成功 → 归档只能是候选')
    assert.equal(r.result.unchanged, true)
    assert.equal(r.result.prev, true, '状态里不得出现 previous_card')
    assert.equal(r.result.goal, '实现导出CSV功能')
    assert.equal(r.result.histFiles, 1)
  })

  it('rename 已发生但随后抛错（提交未知）：回读辨别为已提交，不盲称旧卡没动，重复调用不会再换一张新卡', () => {
    const home = freshHome('renamed')
    const r = runChild(`
S.saveState(sid, completedSeed())
const observed = S.loadState(sid)
fs.renameSync = (from, to) => { const x = realRename(from, to); if (String(to).endsWith('state.json')) throw fail('EIO', 'rename 之后才失败'); return x }
const first = await H.switchCardCas(sid, { observed, eligible: H.completedCardEligibility, build: newBuild('R1') })
fs.renameSync = realRename
const afterFirst = S.loadState(sid)
// 调用方不知道结果、拿同一个旧观察再来一次：必须识别为冲突，而不是再换一张。
const second = await H.switchCardCas(sid, { observed, eligible: H.completedCardEligibility, build: newBuild('R2') })
const afterSecond = S.loadState(sid)
out({ first: { status: first.status, commit: first.commit, archive: first.archive && first.archive.status, saveError: !!first.save_error },
  goal1: afterFirst.card.goal, ts1: afterFirst.card_ts, tid1: afterFirst.previous_card && afterFirst.previous_card.transition_id,
  second: { status: second.status, reason: second.reason }, goal2: afterSecond.card.goal, ts2: afterSecond.card_ts, tid2: afterSecond.previous_card && afterSecond.previous_card.transition_id,
  histFiles: fs.readdirSync(histDir).filter((f) => f.endsWith('.json')).length })`, { home, sid: 'rn' })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.result.first.status, 'switched')
    assert.equal(r.result.first.commit, 'readback', '必须是回读辨别出来的，不是自称成功')
    assert.equal(r.result.first.saveError, true, '要保留原始保存错误')
    assert.equal(r.result.first.archive, 'committed')
    assert.equal(r.result.goal1, 'NEW-R1')
    assert.equal(r.result.second.status, 'cas_conflict')
    assert.equal(r.result.goal2, 'NEW-R1', '第二次不得覆盖/重复换卡')
    assert.equal(r.result.ts2, r.result.ts1)
    assert.equal(r.result.tid2, r.result.tid1)
    assert.equal(r.result.histFiles, 1)
  })

  it('rename 抛错且并未发生（saveState 报「提交未知」）：回读确认仍是旧卡 → not_committed，不盲称已换', () => {
    const home = freshHome('renamefail')
    const r = runChild(`
S.saveState(sid, completedSeed())
const before = fs.readFileSync(stateFile, 'utf8')
fs.renameSync = (from, to) => { if (String(to).endsWith('state.json')) throw fail('EIO', 'rename 前就失败'); return realRename(from, to) }
const res = await H.switchCardCas(sid, { observed: S.loadState(sid), eligible: H.completedCardEligibility, build: newBuild('N') })
fs.renameSync = realRename
out({ status: res.status, reason: res.reason, commit_status: res.commit_status, retained: res.old_card_retained, archive: res.archive && res.archive.status, unchanged: fs.readFileSync(stateFile, 'utf8') === before })`, { home, sid: 'rf' })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.result.status, 'not_committed')
    assert.equal(r.result.commit_status, 'unknown', 'saveState 自己确实只能报 unknown，是回读才辨别出的 old')
    assert.equal(r.result.retained, true)
    assert.equal(r.result.archive, 'candidate')
    assert.equal(r.result.unchanged, true)
  })

  it('提交未知且回读既不是旧卡也不是新卡（竞争者写入）：如实 unknown，不覆盖对方', () => {
    const home = freshHome('unknown')
    const r = runChild(`
S.saveState(sid, completedSeed())
const observed = S.loadState(sid)
const competitor = JSON.stringify({ ...S.defaultState(), card: { goal: 'COMPETITOR', quote: 'c', scope: ['z.js'], acceptance: ['z'], confirmed: true }, card_ts: observed.card_ts + 50, tier: 'cross_module' })
fs.renameSync = (from, to) => {
  if (String(to).endsWith('state.json')) {
    const tmp = to + '.competitor.tmp'
    fs.writeFileSync(tmp, competitor)
    realRename(tmp, to)
    throw fail('EIO', '竞争者先写、随后报错')
  }
  return realRename(from, to)
}
const res = await H.switchCardCas(sid, { observed, eligible: H.completedCardEligibility, build: newBuild('U') })
fs.renameSync = realRename
const now = S.loadState(sid)
out({ status: res.status, retained: res.old_card_retained, archive: res.archive && res.archive.status, goal: now.card.goal, prev: now.previous_card === undefined })`, { home, sid: 'uk' })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.result.status, 'unknown')
    assert.equal(r.result.retained, null, '不得盲称旧卡没动')
    assert.equal(r.result.archive, 'candidate')
    assert.equal(r.result.goal, 'COMPETITOR', '败者不得覆盖竞争者')
    assert.equal(r.result.prev, true)
  })

  it('同 card_ts 不同内容：CAS 拒绝，竞争者内容原样保留', () => {
    const home = freshHome('samets')
    const r = runChild(`
S.saveState(sid, completedSeed())
const observed = S.loadState(sid)
// 竞争者在我们观察之后、拿锁之前，用「同一个 card_ts、不同卡内容」改写了状态。
S.saveState(sid, { ...observed, card: { ...observed.card, goal: 'COMPETITOR-SAME-TS' } })
const competitorBytes = fs.readFileSync(stateFile, 'utf8')
const res = await H.switchCardCas(sid, { observed, eligible: H.completedCardEligibility, build: newBuild('S') })
out({ status: res.status, reason: res.reason, archive: res.archive && res.archive.status, untouched: fs.readFileSync(stateFile, 'utf8') === competitorBytes, sameTs: S.loadState(sid).card_ts === observed.card_ts })`, { home, sid: 'st' })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.result.status, 'cas_conflict')
    assert.equal(r.result.reason, 'content_changed')
    assert.equal(r.result.archive, 'candidate')
    assert.equal(r.result.untouched, true, '竞争者写入逐字节保留')
    assert.equal(r.result.sameTs, true)
  })

  it('历史幂等：同内容复写返回同一文件；同毫秒不同内容互不覆盖；已有文件被损坏时拒绝覆盖；归档已脱敏', () => {
    const home = freshHome('idem')
    const r = runChild(`
const base = { ...completedSeed(), card_ts: 1700000000000 }
const a1 = S.archiveCardState(sid, base)
const a2 = S.archiveCardState(sid, base)
const withSecret = { ...base, card: { ...base.card, goal: '同毫秒但内容不同' }, last_verify: { ok: true, api_token: 'sk_live_FAKEFAKE12345678', note: 'password=hunter2hunter2' } }
const b1 = S.archiveCardState(sid, withSecret)
const aBytes = fs.readFileSync(a1.file, 'utf8')
const files = fs.readdirSync(histDir).sort()
const rawB = fs.readFileSync(b1.file, 'utf8')
// 篡改 A 的内容后再归档同内容：必须拒绝，且不改动被篡改文件。
fs.writeFileSync(a1.file, 'CORRUPTED')
let refused = null
try { S.archiveCardState(sid, base) } catch (e) { refused = String(e.message) }
out({ same: a1.name === a2.name, created: [a1.created, a2.created, b1.created], differ: a1.name !== b1.name, sameTs: a1.name.split('-')[0] === b1.name.split('-')[0],
  files, aStillOk: aBytes.includes('state_sha256'), leakedSecret: /FAKEFAKE12345678|hunter2hunter2/.test(rawB), refused, corruptedKept: fs.readFileSync(a1.file, 'utf8') === 'CORRUPTED',
  tmpLeft: files.filter((f) => f.endsWith('.tmp')).length })`, { home, sid: 'id' })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.result.same, true)
    assert.deepEqual(r.result.created, [true, false, true])
    assert.equal(r.result.differ, true)
    assert.equal(r.result.sameTs, true, '构造的就是同一毫秒 card_ts')
    assert.equal(r.result.files.length, 2, '两份历史互不覆盖')
    assert.equal(r.result.tmpLeft, 0)
    assert.equal(r.result.leakedSecret, false, '归档不得含明文密钥')
    assert.ok(/拒绝覆盖/.test(r.result.refused || ''), '内容不符的既有历史文件必须拒绝覆盖')
    assert.equal(r.result.corruptedKept, true)
  })

  it('新 card_ts 单调：时钟停在旧卡同一毫秒时，新卡仍严格大于旧卡', () => {
    const home = freshHome('mono')
    const r = runChild(`
S.saveState(sid, completedSeed())
const observed = S.loadState(sid)
const realNow = Date.now
Date.now = () => observed.card_ts // 时钟停在旧卡的毫秒
const res = await H.switchCardCas(sid, { observed, eligible: H.completedCardEligibility, build: newBuild('M') })
Date.now = realNow
out({ status: res.status, oldTs: observed.card_ts, newTs: S.loadState(sid).card_ts, pure: S.nextCardTs(observed.card_ts + 10000) })`, { home, sid: 'mo' })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.result.status, 'switched')
    assert.equal(r.result.newTs, r.result.oldTs + 1)
    assert.ok(r.result.pure > r.result.oldTs + 10000, 'nextCardTs 总是严格大于所有下限')
  })

  it('真实并发：两个进程都观察到旧卡后同时去拿锁，仅一个成功，败者不覆盖胜者', async () => {
    const home = freshHome('race')
    const barrier = path.join(home, 'barrier')
    fs.mkdirSync(barrier, { recursive: true })
    const seed = runChild(`S.saveState(sid, completedSeed()); out({ ts: S.loadState(sid).card_ts })`, { home, sid: 'race' })
    assert.equal(seed.code, 0, seed.stderr)
    const racer = (tag) => `
const observed = S.loadState(sid)
// 屏障：两个进程都完成「观察旧卡 + 归档」后，才一起去调用 withStateLock。
// 屏障必须放在 withStateLock 入口（首次 mkdirSync(RUNS_DIR)）而不是持有 gate 的 openSync 里：
// 后者会在持有 transition gate 时睡眠，把对方挡在 gate 外，变成假的串行。
let gated = false
const realMkdir = fs.mkdirSync
fs.mkdirSync = (p, ...a) => {
  if (!gated && String(p) === S.RUNS_DIR && fs.existsSync(histDir)) {
    gated = true
    fs.writeFileSync(path.join(${JSON.stringify(barrier)}, 'at-lock-${tag}'), '1')
    const until = Date.now() + 20000
    while (fs.readdirSync(${JSON.stringify(barrier)}).filter((f) => f.startsWith('at-lock-')).length < 2 && Date.now() < until) sleepSync(5)
  }
  return realMkdir(p, ...a)
}
const res = await H.switchCardCas(sid, { observed, eligible: H.completedCardEligibility, build: newBuild(${JSON.stringify(tag)}) })
out({ tag: ${JSON.stringify(tag)}, status: res.status, reason: res.reason, card_ts: res.card_ts })`
    const start = (tag) => new Promise((resolve) => {
      const cp = spawn(process.execPath, ['--input-type=module', '-e', PRELUDE + racer(tag)], {
        cwd: ROOT, windowsHide: true, env: { ...process.env, CARLOS_FLOW_HOME: home, TEST_SID: 'race' },
      })
      let stdout = ''; let stderr = ''
      cp.stdout.on('data', (d) => { stdout += d }); cp.stderr.on('data', (d) => { stderr += d })
      cp.on('close', (code) => {
        const i = stdout.lastIndexOf(RESULT_MARK)
        resolve({ code, stderr, result: i >= 0 ? JSON.parse(stdout.slice(i + RESULT_MARK.length).trim()) : null })
      })
    })
    const [a, b] = await Promise.all([start('A'), start('B')])
    assert.equal(a.code, 0, a.stderr); assert.equal(b.code, 0, b.stderr)
    assert.ok(fs.existsSync(path.join(barrier, 'at-lock-A')) && fs.existsSync(path.join(barrier, 'at-lock-B')), '两个进程确实都走到了抢锁点')
    const all = [a.result, b.result]
    const winners = all.filter((x) => x.status === 'switched')
    const losers = all.filter((x) => x.status !== 'switched')
    assert.equal(winners.length, 1, `仅一个成功：${JSON.stringify(all)}`)
    assert.equal(losers.length, 1)
    assert.equal(losers[0].status, 'cas_conflict')
    assert.equal(losers[0].reason, 'card_ts_changed')
    const check = runChild(`
const now = S.loadState(sid)
const files = fs.readdirSync(histDir)
out({ goal: now.card.goal, ts: now.card_ts, prev: now.previous_card, files })`, { home, sid: 'race' })
    assert.equal(check.result.goal, 'NEW-' + winners[0].tag, '最终状态是胜者的卡，败者没有覆盖')
    assert.equal(check.result.ts, winners[0].card_ts)
    assert.ok(check.result.ts > seed.result.ts)
    assert.equal(check.result.files.filter((f) => f.endsWith('.json')).length, 1, '两个进程归档同一旧卡 → 同一个幂等文件')
    assert.equal(check.result.files.filter((f) => f.endsWith('.tmp')).length, 0)
    assert.equal(check.result.prev.archive_file, check.result.files.find((f) => f.endsWith('.json')))
  })
})


// ---- 经真实 flow_trigger_check 处理器的换卡路径（隔离子进程，execute=true，非只评分）----
const INFRA_URL = pathToFileURL(path.join(ROOT, 'src', 'handlers', 'infra.js')).href
const HANDLER_PRELUDE = `
const { TOOLS } = await import(${JSON.stringify(INFRA_URL)})
const tool = TOOLS.find((t) => t.name === 'flow_trigger_check')
const trigger = async (s, message) => {
  const response = await tool.handler({ sessionId: s, message, execute: true, cwd: process.cwd() })
  return JSON.parse(response.content.find((p) => p.type === 'text').text)
}
const seedAt = (s, over) => {
  S.saveState(s, completedSeed(over))
  const d = path.join(S.RUNS_DIR, s)
  return { d, file: path.join(d, 'state.json'), hist: path.join(d, 'history') }
}
`
const NEW_TASK_MSG = '新任务：重构 src/auth/login.js 的会话刷新逻辑并发布'

describe('已结案旧卡换卡 · 经真实 flow_trigger_check 处理器', () => {
  it('明确新任务 + 权威完成旧卡 → 先归档再换卡；续接/进度/报错/重试/引用/重复旧目标一律不换', () => {
    const home = freshHome('handler')
    const r = runChild(`${HANDLER_PRELUDE}
const NOT_NEW = ['还是报错，帮我修复一下刚才提交的代码并重新发布', '继续，按你说的改完提交并发布', '重试一下刚才的发布和推送', '新增导出CSV功能并提交发布']
const neg = {}
for (const [i, msg] of NOT_NEW.entries()) {
  const s = 'neg' + i
  const { file, hist } = seedAt(s)
  const before = fs.readFileSync(file, 'utf8')
  const out2 = await trigger(s, msg)
  neg[msg] = { activated: out2.activated, resume: out2.resume_required === true, sw: out2.card_switch && out2.card_switch.reason, unchanged: fs.readFileSync(file, 'utf8') === before, hasHistory: fs.existsSync(hist), decision: out2.decision }
}
// 未完成卡 / executor 自批卡：即使措辞是明确新任务，也不归档、不换
const guarded = {}
for (const [name, over] of Object.entries({ unfinished: { completed_ok: false, verdict: null, verdict_role: null }, executorPass: { verdict_role: 'executor' } })) {
  const s = 'g-' + name
  const { file, hist } = seedAt(s, over)
  const before = fs.readFileSync(file, 'utf8')
  const out2 = await trigger(s, ${JSON.stringify(NEW_TASK_MSG)})
  guarded[name] = { activated: out2.activated, resume: out2.resume_required === true, unchanged: fs.readFileSync(file, 'utf8') === before, hasHistory: fs.existsSync(hist) }
}
// 正向
const { file, hist } = seedAt('pos')
const oldTs = S.loadState('pos').card_ts
const res = await trigger('pos', ${JSON.stringify(NEW_TASK_MSG)})
const now = S.loadState('pos')
out({ neg, guarded, pos: { activated: res.activated, executed: res.executed, hasCard: res.has_card, goalIsNew: /重构|login/.test(now.card.goal), ts: now.card_ts > oldTs, src: now.activation_source, pending: now.activation_pending, verdict: now.verdict, completed_ok: now.completed_ok, lv: now.last_verify ?? null, bypass: now.bypass, hist: fs.readdirSync(hist).filter((f) => f.endsWith('.json')).length, prev: !!now.previous_card, mode: now.mode } })`, { home, sid: 'h' })
    assert.equal(r.code, 0, r.stderr + r.stdout.slice(-400))
    for (const [msg, o] of Object.entries(r.result.neg)) {
      assert.equal(o.decision === 'trigger' || o.decision === 'auto', true, `前提：「${msg}」应当被评分为触发，否则本断言无判别力（decision=${o.decision}）`)
      assert.equal(o.activated, false, msg)
      assert.equal(o.resume, true, msg)
      assert.equal(o.unchanged, true, `「${msg}」不得改动旧卡`)
      assert.equal(o.hasHistory, false, `「${msg}」不得产生归档`)
    }
    for (const [name, o] of Object.entries(r.result.guarded)) {
      assert.equal(o.activated, false, name)
      assert.equal(o.unchanged, true, `${name} 状态逐字节不变`)
      assert.equal(o.hasHistory, false, `${name} 不得归档`)
    }
    const p = r.result.pos
    assert.equal(p.activated, true)
    assert.equal(p.goalIsNew, true)
    assert.equal(p.ts, true)
    assert.equal(p.src, 'auto_trigger')
    assert.deepEqual(p.pending, ['scope', 'acceptance', 'verify.cmd'])
    assert.equal(p.verdict, null)
    assert.equal(p.completed_ok, false)
    assert.equal(p.lv, null, '新卡不继承旧验证')
    assert.equal(p.bypass, false)
    assert.equal(p.hist, 1)
    assert.equal(p.prev, true)
    assert.equal(p.mode, 'guide')
  })

  it('处理器 + 归档失败：旧卡逐字节不变，响应如实说「未换卡」', () => {
    const home = freshHome('handler-archfail')
    const r = runChild(`${HANDLER_PRELUDE}
const { file, hist } = seedAt('af')
const before = fs.readFileSync(file, 'utf8')
fs.openSync = (p, ...a) => { if (String(p).includes('history') && a[0] === 'wx') throw fail('ENOSPC', '磁盘已满'); return realOpen(p, ...a) }
const res = await trigger('af', ${JSON.stringify(NEW_TASK_MSG)})
fs.openSync = realOpen
out({ activated: res.activated, resume: res.resume_required === true, sw: res.card_switch, unchanged: fs.readFileSync(file, 'utf8') === before, hasHistory: fs.existsSync(hist) && fs.readdirSync(hist).length > 0, note: res.note })`, { home, sid: 'haf' })
    assert.equal(r.code, 0, r.stderr + r.stdout.slice(-400))
    assert.equal(r.result.activated, false)
    assert.equal(r.result.resume, true)
    assert.equal(r.result.sw.status, 'archive_failed')
    assert.equal(r.result.sw.old_card_retained, true)
    assert.equal(r.result.sw.archive, null)
    assert.equal(r.result.unchanged, true)
    assert.equal(r.result.hasHistory, false)
  })

  it('处理器 + 写前失败 / rename 已发生再抛错：前者如实「未换、候选归档」，后者回读辨别后才宣称已换', () => {
    const home = freshHome('handler-save')
    const r = runChild(`${HANDLER_PRELUDE}
// 1) 写前失败
let t = seedAt('wf')
let before = fs.readFileSync(t.file, 'utf8')
fs.openSync = (p, ...a) => { if (String(p).includes('state.json.tmp-') && a[0] === 'wx') throw fail('EIO', '写前失败'); return realOpen(p, ...a) }
const wf = await trigger('wf', ${JSON.stringify(NEW_TASK_MSG)})
fs.openSync = realOpen
const wfOut = { activated: wf.activated, sw: wf.card_switch, unchanged: fs.readFileSync(t.file, 'utf8') === before, cand: fs.readdirSync(t.hist).filter((f) => f.endsWith('.json')).length }
// 2) rename 已发生才抛错
t = seedAt('rn')
const oldTs = S.loadState('rn').card_ts
fs.renameSync = (from, to) => { const x = realRename(from, to); if (String(to).endsWith('state.json') && String(to).includes('rn')) throw fail('EIO', 'rename 之后才失败'); return x }
const rn = await trigger('rn', ${JSON.stringify(NEW_TASK_MSG)})
fs.renameSync = realRename
const now = S.loadState('rn')
out({ wfOut, rn: { activated: rn.activated, executed: rn.executed, goalIsNew: /重构|login/.test(now.card.goal), ts: now.card_ts > oldTs, tid: !!(now.previous_card && now.previous_card.transition_id), hist: fs.readdirSync(t.hist).filter((f) => f.endsWith('.json')).length } })`, { home, sid: 'hs' })
    assert.equal(r.code, 0, r.stderr + r.stdout.slice(-400))
    const w = r.result.wfOut
    assert.equal(w.activated, false)
    assert.equal(w.sw.status, 'not_committed')
    assert.equal(w.sw.old_card_retained, true)
    assert.equal(w.sw.archive.status, 'candidate', '换卡没成功时归档只是候选')
    assert.equal(w.unchanged, true)
    assert.equal(w.cand, 1)
    const n = r.result.rn
    assert.equal(n.activated, true)
    assert.equal(n.goalIsNew, true)
    assert.equal(n.ts, true)
    assert.equal(n.tid, true)
    assert.equal(n.hist, 1)
  })

  it('真实正例（任务对象含「失败/错误/重试」字样）经真实处理器确实换卡，不被泛词误拒', () => {
    const home = freshHome('handler-real-pos')
    const r = runChild(`${HANDLER_PRELUDE}
const POS = ['实现已完成任务遇到明确新需求安全换卡，未完成任务不自动归档，补齐并发与保存失败测试', '新增错误重试中间件并补测试后提交', '补齐保存失败测试，新增异常重试策略模块']
const outcome = {}
for (const [i, msg] of POS.entries()) {
  const s = 'rp' + i
  const { hist } = seedAt(s)
  const res = await trigger(s, msg)
  const now = S.loadState(s)
  outcome[msg] = { decision: res.decision, intent: res.intent && res.intent.kind, activated: res.activated, sw: res.card_switch, hist: fs.existsSync(hist) ? fs.readdirSync(hist).filter((f) => f.endsWith('.json')).length : 0, src: now.activation_source }
}
out(outcome)`, { home, sid: 'rp' })
    assert.equal(r.code, 0, r.stderr + r.stdout.slice(-400))
    for (const [msg, o] of Object.entries(r.result)) {
      assert.equal(o.decision === 'trigger' || o.decision === 'auto', true, `前提：「${msg}」应评分为触发（${JSON.stringify(o)}）`)
      assert.equal(o.activated, true, `「${msg}」应换卡（${JSON.stringify(o)}）`)
      assert.equal(o.hist, 1)
      assert.equal(o.src, 'auto_trigger')
    }
  })

  it('classifyExplicitNewTask：正向证据 + 排除项（低分、泛词、续接、进度、报错、重试、引用、咨询、否定）', async () => {
    const { classifyExplicitNewTask: c } = await import('../src/handlers/infra.js')
    const old = { goal: '实现导出CSV功能', quote: '请实现导出CSV', scope: ['src/export.js'] }
    const hit = { decision: 'trigger', score: 20 }
    const yes = ['新增用户头像上传功能', '新任务：重构 src/auth/login.js 的会话刷新逻辑', '帮我实现订单批量导入接口', '修复登录失败问题', 'add rate limiting to apiGateway.ts',
      // 任务对象里的「失败/错误/异常/重试」是功能命名，不是错误状态陈述，不得误拒：
      '实现已完成任务遇到明确新需求安全换卡，未完成任务不自动归档，补齐并发与保存失败测试', '新增错误重试中间件', '补齐保存失败测试，新增异常重试策略模块', '新增并发处理功能并补充失败回滚测试']
    for (const m of yes) assert.equal(c(m, old, hit).ok, true, `应识别为明确新任务：${m}（${JSON.stringify(c(m, old, hit))}）`)
    const no = ['继续', '按你说的做', '选A', '现在做到哪一步了，进度怎么样', '还是报错，帮我修复一下', '重试一下刚才的实现', '为什么要新增导出功能', '不要新增导出功能',
      '提交并发布，走门禁流程，审计复核任务卡派发', '新增导出CSV功能', '实现导出CSV', '优化一下', '新增功能', '这是一个新任务', '把刚才你写的实现重构一下',
      // 错误状态陈述 / 重试指令 / 续接：仍不得换卡
      '你改的仍失败，重做', '报错重试，修复一下刚才的实现', '修复一下，还是失败了', '重试一下刚才的发布和推送', '继续，补齐保存失败测试', '还是报错，帮我修复一下刚才提交的代码并重新发布']
    for (const m of no) assert.equal(c(m, old, hit).ok, false, `不得识别为新任务：${m}`)
    // 实体区间必须按原文精确切分：实体前后的框架文字里的错误状态陈述不能因偏移错位而漏拦。
    assert.equal(c('还是失败，新增用户头像上传功能', old, hit).reason, 'error_or_retry')
    assert.equal(c('新增一个用户头像上传功能，但还是报错了', old, hit).reason, 'error_or_retry')
    // 触发引擎的意图类别只能否决，绝不能授权：
    for (const kind of ['confirm_continue', 'progress_query', 'non_code', 'negated', 'question']) {
      assert.equal(c('新增用户头像上传功能', old, { ...hit, intent: { kind } }).reason, 'trigger_intent_veto', kind)
    }
    assert.equal(c('优化一下', old, { ...hit, intent: { kind: 'work', isExplicitNewTask: true } }).ok, false, '引擎说是新任务也不能替代正向实体证据')
    assert.equal(c('新增用户头像上传功能', old, { ...hit, intent: { kind: 'work', isExplicitNewTask: true } }).ok, true)
    assert.equal(c('新增用户头像上传功能', old, { decision: 'trigger', score: 5 }).reason, 'trigger_not_decided', '低分不是授权')
    assert.equal(c('新增用户头像上传功能', old, { decision: 'review', score: 20 }).ok, false)
    assert.equal(c('新增用户头像上传功能', old, undefined).ok, false)
  })
})
