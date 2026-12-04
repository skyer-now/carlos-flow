import { narrate, deriveWizardStatus } from "../ui/narrator.js";
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const mock = { kind: "blocked", reason: "操作范围越界" };
const res = narrate(mock);

if (res.text.includes("抱歉") && res.text.includes("越界")) {
  console.log("✅ 语义翻译风格校验通过");
  // 原语义断言通过后继续验证只读向导投影。
} else {
  console.error("❌ 风格不符，实际输出: " + res.text);
  process.exit(1);
}

const proof = { verify_state: 'pass', verify_passed: true, fingerprint_available: true, sampled_at: 5000 }
const good = () => ({
  card: { goal: '修复问题', scope: ['private/file.js'], acceptance: ['行为通过'], verify: { cmd: 'secret-command' } },
  card_ts: 1000, activation_pending: [], dispatch_count: 1,
  last_verify: { card_ts: 1000, ts: 2001, cmd: 'secret-command', ok: true, exitCode: 0, output_hash: 'a'.repeat(64) },
  last_falsify: { ts: 2000, cmd: 'secret-command', verdict: 'meaningful', before: { ok: false, exitCode: 1, hash: 'b'.repeat(64) }, after: { ok: true, exitCode: 0, hash: 'a'.repeat(64) }, restore: { ok: true, checked: 1, mismatched: [] } },
  audit_axes: { standards: { card_ts: 1000, ts: 3000, verdict: 'PASS', evidence: 'private-output' }, spec: { card_ts: 1000, ts: 3000, verdict: 'PASS', evidence: 'private-output' } },
  verdict: 'PASS', verdict_role: 'auditor', completed_ok: true, verdict_ts: 4000,
})
let cases = 0
function check(name, modify, expected, observation = proof) {
  const s = good(); modify(s)
  const before = JSON.stringify(s)
  const out = deriveWizardStatus(s, observation)
  assert.equal(out.stage, expected, name)
  assert.equal(out.completed_ok, expected === 'complete', name)
  assert.equal(JSON.stringify(s), before, '投影不得修改状态：' + name)
  const encoded = JSON.stringify(out)
  for (const secret of ['secret-command', 'private/file.js', 'private-output', 'RAW_SECRET']) assert.ok(!encoded.includes(secret), '摘要不得暴露原始信息')
  cases++
}
check('合法当前证据', () => {}, 'complete')
check('无卡自报完成', s => { s.card = null }, 'start')
check('目标缺失', s => { s.card.goal = '' }, 'goal')
check('空范围', s => { s.card.scope = [] }, 'scope')
check('占位卡', s => { s.activation_pending = ['scope'] }, 'scope')
check('验收缺失', s => { s.card.acceptance = [] }, 'scope')
check('未知卡代', s => { s.card_ts = 0 }, 'scope')
check('只派发不完成', s => { s.last_verify = null; s.dispatch_count = 99 }, 'execution')
check('旧卡验证', s => { s.last_verify.card_ts = 999 }, 'checks')
check('缺少验证卡代', s => { delete s.last_verify.card_ts }, 'checks')
check('旧验证时间', s => { s.last_verify.ts = 999 }, 'checks')
check('命令不匹配', s => { s.last_verify.cmd = 'other' }, 'checks')
check('验证失败', s => { s.last_verify.ok = false }, 'checks')
check('权威失败', () => {}, 'checks', { ...proof, verify_state: 'fail' })
check('权威陈旧', () => {}, 'checks', { ...proof, verify_state: 'stale' })
check('权威未知', () => {}, 'checks', {})
check('指纹未知', () => {}, 'checks', { ...proof, fingerprint_available: false })
check('权威通过缺失', () => {}, 'checks', { ...proof, verify_passed: false })
check('还原失败', s => { s.last_falsify.restore.ok = false; s.last_falsify.restore.mismatched = ['RAW_SECRET'] }, 'problem')
check('还原未知', s => { s.last_falsify.restore = null }, 'checks')
check('空还原证据', s => { s.last_falsify.restore.checked = 0 }, 'checks')
check('负对照缺失', s => { s.last_falsify = null }, 'checks')
check('旧负对照', s => { s.last_falsify.ts = 999 }, 'checks')
check('显式旧负对照卡代', s => { s.last_falsify.card_ts = 999 }, 'checks')
check('空测试', s => { s.last_falsify.verdict = 'vacuous' }, 'checks')
check('负对照超时不算失败', s => { s.last_falsify.before.exitCode = null }, 'checks')
check('负对照哈希不匹配', s => { s.last_falsify.after.hash = 'c'.repeat(64) }, 'checks')
check('验证哈希未知', s => { s.last_verify.output_hash = '' }, 'checks')
check('双轴失败', s => { s.audit_axes.spec.verdict = 'FAIL' }, 'review')
check('双轴缺失', s => { s.audit_axes.spec = null }, 'review')
check('双轴未知', s => { s.audit_axes.spec.verdict = 'UNKNOWN' }, 'review')
check('双轴旧卡', s => { s.audit_axes.standards.card_ts = 999 }, 'review')
check('审查早于验证', s => { s.audit_axes.spec.ts = 1500 }, 'review')
check('审查证据未知', s => { s.audit_axes.spec.evidence = '' }, 'review')
check('双轴提醒不硬拦', s => { s.audit_axes.spec.verdict = 'WARN' }, 'complete')
assert.equal(deriveWizardStatus({ ...good(), audit_axes: { ...good().audit_axes, spec: { ...good().audit_axes.spec, verdict: 'WARN' } } }, proof).warning_count, 1)
check('执行者自批', s => { s.verdict_role = 'executor' }, 'review')
check('裁定角色未知', s => { s.verdict_role = null }, 'review')
check('旧最终裁定', s => { s.verdict_ts = 999 }, 'review')
check('裁定早于审查', s => { s.verdict_ts = 2500 }, 'review')
check('自报完成不是裁定', s => { s.verdict = null; s.verified = true; s.step = 7 }, 'review')
check('未派发', s => { s.dispatch_count = 0 }, 'review')
check('审计待确认', s => { s.audit_pending = { error: 'RAW_SECRET' } }, 'problem')
check('权威时间过期', () => {}, 'problem', { ...proof, task_stale: true })
check('任务陈旧', s => { s.stale = true }, 'problem')
check('免检不能假绿', s => { s.bypass = true }, 'problem')

// ---------- 文档卡向导：只消费本次可信观察 observation.doc ----------
const docObs = () => ({
  v: 1, kind: 'doc', card_ts: 1000, code_checks: 'not_applicable', sampled_at: 5000, status: 'accepted', reason: 'ok',
  paths_safe: true, artifact_count: 1, content: 'current', baseline: { state: 'ok', outside_files: 1 }, scope_clean: true,
  axes: { standards: 'bound', spec: 'bound', warn_count: 0 }, final_verdict: true, acceptance_record: 'matches', content_digests: [{ sha12: 'a'.repeat(12) }],
})
const goodDoc = () => ({
  card: { kind: 'doc', goal: '补充文档', scope: ['private/guide.md'], acceptance: ['内容完整'] },
  card_ts: 1000, activation_pending: [], dispatch_count: 1,
  audit_axes: { standards: { card_ts: 1000, ts: 3000, verdict: 'PASS', evidence: 'private-output' }, spec: { card_ts: 1000, ts: 3000, verdict: 'PASS', evidence: 'private-output' } },
  verdict: 'PASS', verdict_role: 'auditor', completed_ok: true, verdict_ts: 4000,
  // PASS 时刻的自报快照：单独存在绝不能变绿
  doc_acceptance: { kind: 'doc', code_checks: 'not_applicable', card_ts: 1000, content_digests: [{ path: 'private/guide.md', sha256: 'a'.repeat(64) }] },
})
let docCases = 0
function checkDoc(name, modify, expected, mutateObs = () => {}, extra = {}) {
  const st = goodDoc(); modify(st)
  const doc = docObs(); mutateObs(doc)
  const observation = { ...proof, ...extra, ...(doc === null ? {} : { doc }) }
  const before = JSON.stringify(st)
  const out = deriveWizardStatus(st, observation)
  assert.equal(out.stage, expected, '文档卡：' + name)
  assert.equal(out.completed_ok, expected === 'complete', '文档卡：' + name)
  assert.equal(out.kind, 'doc', '文档卡摘要保留 kind：' + name)
  assert.equal(out.code_checks, 'not_applicable', '文档卡：代码检查不适用：' + name)
  assert.equal(JSON.stringify(st), before, '投影不得修改状态：' + name)
  const encoded = JSON.stringify(out)
  for (const secret of ['private/guide.md', 'private-output', 'RAW_SECRET']) assert.ok(!encoded.includes(secret), '文档摘要不得暴露原始路径/证据')
  docCases++
}
checkDoc('合法当前观察', () => {}, 'complete')
checkDoc('文档卡不要求也不看 verify/负对照（无 last_verify 仍可完成）', (st) => { st.last_verify = null; st.last_falsify = null }, 'complete')
checkDoc('verify_state/verify_passed 与文档完成无关', () => {}, 'complete', () => {}, { verify_state: 'not_run', verify_passed: false })
checkDoc('只有旧 doc_acceptance 自报、没有本次观察', () => {}, 'execution', (d) => { Object.keys(d).forEach((k) => delete d[k]) })
checkDoc('观察缺失（只信 kind 不行）', (st) => { st.doc_acceptance = undefined }, 'execution', (d) => { Object.keys(d).forEach((k) => delete d[k]) })
checkDoc('观察属于别的卡', () => {}, 'execution', (d) => { d.card_ts = 999 })
checkDoc('观察版本不识别', () => {}, 'execution', (d) => { d.v = 2 })
checkDoc('观察 kind 不是 doc', () => {}, 'execution', (d) => { d.kind = 'code' })
checkDoc('未派发', (st) => { st.dispatch_count = 0 }, 'execution')
checkDoc('路径未通过安全复核', () => {}, 'problem', (d) => { d.paths_safe = false })
checkDoc('路径安全未知', () => {}, 'checks', (d) => { d.paths_safe = null })
checkDoc('观察状态未知', () => {}, 'checks', (d) => { d.status = 'unknown' })
checkDoc('采样期间状态变化', () => {}, 'checks', (d) => { d.state_changed = true; d.status = 'unknown' })
checkDoc('授权产物未创建/被删除', () => {}, 'checks', (d) => { d.content = 'missing'; d.status = 'blocked' })
checkDoc('当前内容未知', () => {}, 'checks', (d) => { d.content = 'unknown' })
checkDoc('外部脏文件在基线之后变化', () => {}, 'problem', (d) => { d.baseline.state = 'changed' })
checkDoc('派发后出现新的范围外改动', () => {}, 'problem', (d) => { d.scope_clean = false })
checkDoc('基线缺失/不可用', () => {}, 'checks', (d) => { d.baseline.state = 'unknown' })
checkDoc('范围检查不可用（Git 失败）', () => {}, 'checks', (d) => { d.scope_clean = null })
checkDoc('一轴失败', () => {}, 'review', (d) => { d.axes.spec = 'fail' })
checkDoc('一轴证据未绑定当前内容（文档在审查后变化）', () => {}, 'review', (d) => { d.axes.standards = 'unbound' })
checkDoc('一轴缺失', () => {}, 'review', (d) => { d.axes.spec = 'missing' })
checkDoc('一轴属于旧卡', () => {}, 'review', (d) => { d.axes.spec = 'stale_card' })
checkDoc('没有 auditor 最终裁定（观察）', () => {}, 'review', (d) => { d.final_verdict = false })
checkDoc('执行者自批', (st) => { st.verdict_role = 'executor' }, 'review')
checkDoc('裁定角色未知', (st) => { st.verdict_role = null }, 'review')
checkDoc('裁定早于审查', (st) => { st.verdict_ts = 2500 }, 'review')
checkDoc('自报完成不是裁定', (st) => { st.verdict = null; st.verified = true }, 'review')
checkDoc('PASS 之后文档又变（记录不一致）', () => {}, 'review', (d) => { d.acceptance_record = 'mismatch' })
checkDoc('裁定时刻记录缺失', () => {}, 'review', (d) => { d.acceptance_record = 'missing' })
checkDoc('观察总状态未通过', () => {}, 'checks', (d) => { d.status = 'pending' })
checkDoc('文档卡带验证命令（不是合法文档卡）', (st) => { st.card.verify = { cmd: 'secret-command' } }, 'scope')
checkDoc('文档卡无授权路径', (st) => { st.card.scope = [] }, 'scope')
checkDoc('文档卡无验收依据', (st) => { st.card.acceptance = [] }, 'scope')
checkDoc('占位卡', (st) => { st.activation_pending = ['scope'] }, 'scope')
checkDoc('审计待确认', (st) => { st.audit_pending = { error: 'RAW_SECRET' } }, 'problem')
checkDoc('任务陈旧', (st) => { st.stale = true }, 'problem')
checkDoc('免检不能假绿', (st) => { st.bypass = true }, 'problem')
checkDoc('授权新建文档也算授权路径', (st) => { st.card.scope = []; st.card.new_files = ['private/new.md'] }, 'complete')
checkDoc('双轴提醒不硬拦', (st) => { st.audit_axes.spec.verdict = 'WARN' }, 'complete', (d) => { d.axes.warn_count = 1 })
assert.equal(deriveWizardStatus(goodDoc(), { ...proof, doc: { ...docObs(), axes: { standards: 'bound', spec: 'bound', warn_count: 1 } } }).warning_count, 1)
// 非文档卡不受影响：同样的观察不会让代码卡变绿
{
  const codeCard = good(); codeCard.last_verify = null
  assert.equal(deriveWizardStatus(codeCard, { ...proof, doc: docObs() }).stage, 'execution')
  assert.ok(!('kind' in deriveWizardStatus(good(), proof)), '代码卡摘要不带 kind')
}

// 独立目录中的正常 fixture 写入；真实 stdio 工具调用验证投影接线与只读。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-phase1-'))
process.env.CARLOS_FLOW_HOME = home
const { saveState, defaultState, RUNS_DIR } = await import('../src/state.js')
const entry = fileURLToPath(new URL('../src/index.js', import.meta.url))
async function statusFixture(sid, state) {
  saveState(sid, state)
  return statusCall(sid)
}
async function statusCall(sid) {
  const stateFile = path.join(RUNS_DIR, sid, 'state.json')
  const before = fs.readFileSync(stateFile)
  const child = spawn(process.execPath, [entry], { env: { ...process.env, CARLOS_FLOW_HOME: home }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''; let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'flow_status', arguments: { sessionId: sid } } }) + '\n')
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve) })
  assert.equal(code, 0, stderr)
  const reply = stdout.split('\n').filter(Boolean).map(line => JSON.parse(line)).find(row => row.id === 1)
  assert.ok(reply?.result && !reply.result.isError, stdout)
  const result = JSON.parse(reply.result.content[0].text)
  assert.deepEqual(fs.readFileSync(stateFile), before, '真实 flow_status 不得写 fixture 状态')
  assert.ok(Number.isFinite(result.wizard.sampled_at), '采样时间来自真实 handler')
  return result
}
const empty = await statusFixture('wizard-empty', defaultState())
assert.equal(empty.wizard.stage, 'start')
assert.equal(empty.wizard.completed_ok, false)
const half = await statusFixture('wizard-half', { ...defaultState(), card: good().card, card_ts: 1000, activation_pending: ['verify.cmd'] })
assert.equal(half.wizard.stage, 'scope')
const nonGit = good(); nonGit.last_verify.cwd = home
const now = Date.now()
nonGit.card_ts = now - 4000
nonGit.last_verify.card_ts = nonGit.card_ts
nonGit.last_verify.ts = now - 2000
nonGit.last_falsify.ts = now - 2001
for (const axis of Object.values(nonGit.audit_axes)) { axis.card_ts = nonGit.card_ts; axis.ts = now - 1000 }
nonGit.verdict_ts = now
nonGit.last_verify.fingerprint = { ok: false, reason: 'not_a_git_repo' }
const unknown = await statusFixture('wizard-nongit', { ...defaultState(), ...nonGit })
assert.equal(unknown.verify_state, 'pass', '保留原非 Git 兼容字段')
assert.equal(unknown.wizard.stage, 'checks', '没有可用指纹不冒充完整向导完成')
assert.equal(unknown.wizard.completed_ok, false)
console.log(`✅ 只读向导 ${cases} 条矩阵及 3 条真实 Node 工具响应通过；fixture 保留于 ${home}`)
// ---------- 真实 stdio flow_status：文档卡（真实 Git 仓库 + 真实文件，现场采样；状态字节不变）----------
const { spawnSync } = await import('node:child_process')
const { captureDocBaseline, docContentTokens } = await import('../src/card.js')
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.t', ...args], { cwd, encoding: 'utf8', windowsHide: true })
  assert.equal(r.status, 0, 'git ' + args.join(' ') + '：' + r.stderr)
  return r.stdout
}
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-doc-repo-'))
git(repo, 'init', '-q')
fs.mkdirSync(path.join(repo, 'docs')); fs.mkdirSync(path.join(repo, 'src'))
fs.writeFileSync(path.join(repo, 'docs', 'guide.md'), '# 指南\n初版内容\n')
fs.writeFileSync(path.join(repo, 'src', 'dirty.js'), 'export const a = 1\n')
git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'init')
// 派发前：授权文档已有改动；scope 外一个用户自己的脏代码文件（基线里）。
fs.writeFileSync(path.join(repo, 'docs', 'guide.md'), '# 指南\n完整内容：已补充安装与回滚说明\n')
fs.writeFileSync(path.join(repo, 'src', 'dirty.js'), 'export const a = 2 // 用户并行改动\n')
const DOC_SID = 'wizard-doc'
const docFiles = ['docs/guide.md']
const captured = await captureDocBaseline(repo, ['docs/guide.md', 'src/dirty.js'], docFiles)
assert.equal(captured.ok, true, '基线应可建立')
const nowTs = Date.now()
const toks = await docContentTokens(repo, docFiles)
assert.equal(toks.ok, true)
const evidence = toks.tokens.map((t) => t.token).join(' ') + ' 已逐条对照验收标准检查当前内容，安装与回滚说明齐全'
const docState = () => ({
  ...defaultState(),
  card: { kind: 'doc', goal: '补充指南', quote: '补充指南文档', scope: docFiles, acceptance: ['含安装与回滚说明'], confirmed: true, env: { project: repo } },
  card_ts: nowTs - 5000, tier: 'single_file', dispatch_count: 1, claimed: true, claimed_role: 'auditor', activation_pending: [],
  dispatch_baseline: ['docs/guide.md', 'src/dirty.js'], doc_baseline: captured.baseline,
  audit_axes: { standards: { card_ts: nowTs - 5000, ts: nowTs - 3000, verdict: 'PASS', evidence }, spec: { card_ts: nowTs - 5000, ts: nowTs - 3000, verdict: 'PASS', evidence } },
  verdict: 'PASS', verdict_role: 'auditor', completed_ok: true, verdict_ts: nowTs - 2000,
  doc_acceptance: { kind: 'doc', code_checks: 'not_applicable', content_acceptance: 'axes_evidence_bound_to_content_digest',
    content_digests: toks.tokens.map((t) => ({ path: t.path, sha256: t.sha })), outside_baseline_files: 1,
    axes: { standards: { ts: nowTs - 3000, bound_to_content_digest: true }, spec: { ts: nowTs - 3000, bound_to_content_digest: true } }, card_ts: nowTs - 5000, sampled_at: nowTs - 2000 },
})
const docGreen = await statusFixture(DOC_SID, docState())
assert.equal(docGreen.document_acceptance, 'accepted', JSON.stringify(docGreen.doc_observation))
assert.equal(docGreen.code_checks, 'not_applicable')
assert.equal(docGreen.verify_state, 'not_run', '文档卡 verify_state 仍是原四态之一（未跑验证）')
assert.equal(docGreen.verify_passed, false, '文档卡 verify_passed 保持 false（verify/falsify 没跑）')
assert.equal(docGreen.card.kind, 'doc', 'summary 保留 kind')
assert.equal(docGreen.wizard.stage, 'complete')
assert.equal(docGreen.wizard.completed_ok, true)
assert.equal(docGreen.wizard.kind, 'doc')
assert.equal(docGreen.wizard.code_checks, 'not_applicable')
assert.equal(docGreen.doc_observation.baseline.state, 'ok')
assert.equal(docGreen.doc_observation.scope_clean, true)
assert.equal(docGreen.doc_observation.content, 'current')
const notGreen = (r, why) => {
  assert.notEqual(r.wizard.stage, 'complete', why)
  assert.equal(r.wizard.completed_ok, false, why)
  assert.notEqual(r.document_acceptance, 'accepted', why)
  assert.equal(r.verify_passed, false, why)
  assert.equal(r.code_checks, 'not_applicable', why)
}
// ① 文档内容在 PASS 之后变化：当前内容与记录/证据令牌都对不上
const guide = path.join(repo, 'docs', 'guide.md')
const guideOriginal = fs.readFileSync(guide)
fs.writeFileSync(guide, '# 指南\n被悄悄改过\n')
const changed = await statusCall(DOC_SID)
notGreen(changed, '文档变化')
assert.equal(changed.doc_observation.status, 'blocked')
fs.writeFileSync(guide, guideOriginal)
assert.equal((await statusCall(DOC_SID)).document_acceptance, 'accepted', '还原后现场采样恢复一致（证明结论来自现场采样而非缓存）')
// ② 授权产物被删除
fs.rmSync(guide)
const gone = await statusCall(DOC_SID)
notGreen(gone, '产物缺失')
assert.equal(gone.doc_observation.content, 'missing')
fs.writeFileSync(guide, guideOriginal)
// ③ 派发前就脏的 scope 外代码文件在派发后又被改
const dirty = path.join(repo, 'src', 'dirty.js')
const dirtyOriginal = fs.readFileSync(dirty)
fs.writeFileSync(dirty, 'export const a = 3 // 又被改\n')
const outsideChanged = await statusCall(DOC_SID)
notGreen(outsideChanged, '基线内的外部脏代码被改')
assert.equal(outsideChanged.doc_observation.baseline.state, 'changed')
fs.writeFileSync(dirty, dirtyOriginal)
// ④ 派发后新出现的范围外文件
const stray = path.join(repo, 'src', 'stray.js')
fs.writeFileSync(stray, 'export const stray = true\n')
const outsideNew = await statusCall(DOC_SID)
notGreen(outsideNew, '派发后出现范围外新文件')
assert.equal(outsideNew.doc_observation.scope_clean, false)
fs.rmSync(stray)
assert.equal((await statusCall(DOC_SID)).document_acceptance, 'accepted')
// ⑤ 旧 doc_acceptance 自报 + 其余证据缺失：不能变绿
const noAxes = docState(); noAxes.audit_axes = { standards: null, spec: null }
notGreen(await statusFixture('wizard-doc-noaxes', noAxes), '两轴缺失')
const noFinal = docState(); noFinal.verdict = null; noFinal.completed_ok = false; noFinal.verdict_role = null
notGreen(await statusFixture('wizard-doc-nofinal', noFinal), '无最终裁定')
const executorPass = docState(); executorPass.verdict_role = 'executor'
notGreen(await statusFixture('wizard-doc-executor', executorPass), '执行者自批')
const noRecord = docState(); delete noRecord.doc_acceptance
notGreen(await statusFixture('wizard-doc-norecord', noRecord), '无裁定时刻记录')
const tampered = docState(); tampered.doc_acceptance.content_digests[0].sha256 = 'f'.repeat(64)
notGreen(await statusFixture('wizard-doc-tampered', tampered), '自报摘要与当前内容不符')
const unbound = docState()
for (const axis of Object.values(unbound.audit_axes)) axis.evidence = '审查已完成，没有引用任何内容摘要令牌，所以不绑定当前内容'
notGreen(await statusFixture('wizard-doc-unbound', unbound), '证据未绑定当前内容令牌')
const baselineGone = docState(); delete baselineGone.doc_baseline
notGreen(await statusFixture('wizard-doc-nobaseline', baselineGone), '基线缺失')
const withVerifyCmd = docState(); withVerifyCmd.card.verify = { cmd: 'node -v' }
notGreen(await statusFixture('wizard-doc-verifycmd', withVerifyCmd), '文档卡带验证命令')
// ⑥ 采样期间状态被换成别的卡（真实中途写入）：观察整体降为 unknown，不把旧卡的采样贴到新卡上
{
  const { observeDocAcceptance } = await import('../src/handlers/shared.js')
  const sid = 'wizard-doc-cas'
  saveState(sid, docState())
  const sampled = (await import('../src/state.js')).loadState(sid)
  assert.equal((await observeDocAcceptance(sid, sampled)).status, 'accepted', '前提：无竞争时现场采样为 accepted')
  const realLstat = fs.promises.lstat
  let swapped = false
  fs.promises.lstat = async (...args) => {
    if (!swapped) {
      swapped = true // 采样内容的第一次 IO 之前，另一调用者换了卡
      saveState(sid, { ...docState(), card: { ...docState().card, goal: '另一张文档卡' }, card_ts: nowTs - 1000 })
    }
    return realLstat.apply(fs.promises, args)
  }
  let raced
  try { raced = await observeDocAcceptance(sid, sampled) } finally { fs.promises.lstat = realLstat }
  assert.equal(swapped, true, '确实在采样中途换了卡')
  assert.equal(raced.status, 'unknown')
  assert.equal(raced.reason, 'state_changed_during_sampling')
  assert.equal(raced.state_changed, true)
  assert.equal(raced.content, 'unknown')
  const wiz = deriveWizardStatus(sampled, { ...proof, doc: raced })
  assert.notEqual(wiz.stage, 'complete', '竞争中的观察不得让向导变绿')
  assert.ok(!(await observeDocAcceptance(sid, { ...sampled, card: { ...sampled.card, kind: 'code' } })), '非文档卡返回 null')
}
// 非文档卡的 flow_status 不出现文档字段（行为不变）
const plain = await statusFixture('wizard-plain', { ...defaultState(), card: good().card, card_ts: 1000, activation_pending: ['verify.cmd'] })
assert.ok(!('document_acceptance' in plain) && !('code_checks' in plain) && !('doc_observation' in plain), '非文档卡不输出文档字段')
try { fs.rmSync(repo, { recursive: true, force: true }) } catch { /* 临时 Git 仓库清理失败不影响结论 */ }
console.log(`✅ 文档卡向导 ${docCases} 条矩阵及 真实 stdio 文档卡 flow_status 正反/只读、采样中途换卡 CAS 通过`)

