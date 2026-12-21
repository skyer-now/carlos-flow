// 护栏扩展专项：P0-1 统一 next、P0-2 失败记忆升级建议、P1-2 测试防删/防弱化、P1-1 验收地图。
// 所有状态在临时目录，不触碰真实用户目录。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-ext-'))
const flowHome = path.join(sandbox, 'flow')
process.env.CARLOS_FLOW_HOME = flowHome
process.env.HOME = process.env.USERPROFILE = path.join(sandbox, 'home')
fs.mkdirSync(process.env.HOME, { recursive: true })

const fg = await import('../src/friendly-guidance.js')
const fm = await import('../src/failure-memory.js')
const ag = await import('../src/assertion-guard.js')
const am = await import('../src/acceptance-map.js')
const { snapshotFiles } = await import('../src/dispatch.js')
const { createCatalog } = await import('../src/handlers/catalog.js')
const { generateQASheet } = await import('../ui/narrator.js')
const { inferProactiveGuidelines } = await import('../src/dispatch.js')

function mkProject(name) {
  const dir = path.join(sandbox, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'root.txt'), 'root\n')
  return dir
}

function authState(repo, ts, acceptance) {
  const hash = 'a'.repeat(64)
  return {
    card: {
      goal: '历史任务', quote: 'q', scope: ['root.txt'], new_files: [],
      acceptance: [...acceptance], verify: { cmd: 'npm test' },
      env: { project: repo },
    },
    card_ts: ts,
    completed_ok: true,
    verdict: 'PASS',
    verdict_role: 'auditor',
    dispatch_count: 1,
    last_verify: { ok: true, exitCode: 0, cmd: 'npm test', card_ts: ts, output_hash: hash },
    last_falsify: {
      verdict: 'meaningful', cmd: 'npm test',
      before: { ok: false, exitCode: 1 }, after: { ok: true, exitCode: 0, hash },
      restore: { ok: true, checked: 1, mismatched: [] },
    },
    audit_axes: {
      standards: { verdict: 'PASS', evidence: '规范核对', card_ts: ts },
      spec: { verdict: 'PASS', evidence: '验收核对', card_ts: ts },
    },
  }
}

after(() => {
  try { fs.rmSync(sandbox, { recursive: true, force: true }) } catch {}
})

test('P0-1：统一 next 结构从文案推导场景并可文本+结构化双通道读取', () => {
  const noCard = fg.nextForMessage('没有留痕，无法执行验证。')
  assert.equal(noCard.code, 'NO_CARD')
  assert.equal(noCard.tool, 'flow_submit_requirement')

  const pending = fg.nextForMessage('激活占位卡尚未补齐（待补：acceptance、verify.cmd），不能记录裁定。')
  assert.equal(pending.code, 'ACTIVATION_PENDING')
  assert.deepEqual(pending.missing, ['acceptance', 'verify.cmd'])
  assert.equal(pending.requires_user, true)

  const stale = fg.nextForMessage('验证结果已过期（STALE）：验证通过后代码又有改动')
  assert.equal(stale.code, 'VERIFY_STALE')
  assert.equal(stale.action, 'rerun_verify')

  const res = { content: [{ type: 'text', text: 'ERROR: 没有留痕' }], isError: true }
  fg.attachNext(res, noCard)
  assert.equal(res.structuredContent.next.code, 'NO_CARD')
  assert.ok(res.content[0].text.includes('\nNEXT: '), '文本通道必须也带可解析的 NEXT 行')
  assert.equal(fg.nextForMessage('未知普通错误'), null, '不猜测未匹配场景')
})

test('P0-2：重复断言失败累计次数，≥2 次才给升级建议与证明方式', () => {
  const repo = mkProject('repo-fm')
  const fail = { exitCode: 1, stderr: 'AssertionError [ERR_ASSERTION]: expected 1 to equal 2' }
  const one = fm.collectVerifyFailure(fail, { flowHome, cwd: repo, cmd: 'npm test', cardTs: 1, sessionId: 's1', snapshotAvailable: true })
  assert.equal(one.collected, true)
  assert.equal(one.occurrences, 1)
  assert.equal(one.upgrade_ready, false)
  let inspected = fm.inspectFailureMemory({ flowHome, cwd: repo })
  assert.equal(inspected.upgrade_suggestions.length, 0, '不足 2 次不升级')

  const two = fm.collectVerifyFailure(fail, { flowHome, cwd: repo, cmd: 'npm test', cardTs: 2, sessionId: 's2', snapshotAvailable: true })
  assert.equal(two.collected, false)
  assert.equal(two.deduped, true)
  assert.equal(two.occurrences, 2)
  assert.equal(two.upgrade_ready, true)

  inspected = fm.inspectFailureMemory({ flowHome, cwd: repo })
  assert.equal(inspected.upgrade_suggestions.length, 1)
  const s = inspected.upgrade_suggestions[0]
  assert.equal(s.occurrences, 2)
  assert.equal(s.threshold_met, true)
  assert.equal(s.auto_apply, false)
  assert.equal(s.proof.available, true)
  assert.equal(s.proof.command, 'npm test')
  assert.ok(['test', 'type', 'static', 'architecture', 'docs'].includes(s.layer))

  // 快照缺失 / 非断言失败必须如实标无法证明
  const typeFail = { exitCode: 1, stderr: 'AssertionError: TypeError: fn is not a function' }
  fm.collectVerifyFailure(typeFail, { flowHome, cwd: repo, cmd: 'npm test', cardTs: 3, sessionId: 's3', snapshotAvailable: false })
  fm.collectVerifyFailure(typeFail, { flowHome, cwd: repo, cmd: 'npm test', cardTs: 4, sessionId: 's4', snapshotAvailable: false })
  const typeSuggestion = fm.inspectFailureMemory({ flowHome, cwd: repo }).upgrade_suggestions.find((x) => x.layer === 'type')
  assert.ok(typeSuggestion, 'TypeError 应归为 type 层')
  assert.equal(typeSuggestion.proof.available, false)
  assert.match(typeSuggestion.proof.reason, /快照/)

  const infra = fm.collectVerifyFailure({ exitCode: 1, stderr: 'Cannot find module "./x.js"' }, { flowHome, cwd: repo, cmd: 'npm test' })
  assert.equal(infra.collected, false)
  assert.equal(infra.provable, false)
})

test('P0-2：只读查询挂到现有 flow_audit 门面入口，不新增顶层工具', async () => {
  const repo = mkProject('repo-fm-query')
  const fail = { exitCode: 1, stderr: 'AssertionError: expected true to equal false' }
  fm.collectVerifyFailure(fail, { flowHome, cwd: repo, cmd: 'npm test', snapshotAvailable: true })
  fm.collectVerifyFailure(fail, { flowHome, cwd: repo, cmd: 'npm test', snapshotAvailable: true })
  const tools = createCatalog(() => { throw new Error('not called') })
  assert.equal(tools.length, 33)
  const audit = tools.find((t) => t.name === 'flow_audit')
  const res = await audit.handler({ type: 'failure_memory_lessons', cwd: repo })
  const body = JSON.parse(res.content[0].text)
  assert.equal(body.ok, true)
  assert.equal(body.view, 'failure_memory')
  assert.ok(body.upgrade_suggestions.some((x) => x.occurrences === 2))
})

test('P1-2：AST 断言接入审查路径，只产生 WARN 不改变门禁结论', () => {
  const repo = mkProject('repo-ast')
  const testRel = 'test/example.test.mjs'
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true })
  fs.writeFileSync(path.join(repo, testRel), "import assert from 'node:assert/strict'\nassert.equal(1, 1)\n")
  snapshotFiles('sid-ast-weaken', [testRel], repo, 1000)
  fs.writeFileSync(path.join(repo, testRel), "// assertion removed\n")
  const st = { card_ts: 1000, card: { goal: 'x', scope: [testRel], new_files: [], verify: { cmd: 'npm test' }, env: { project: repo } }, dispatch_count: 1 }
  const guard = ag.collectAssertionWarnings({ sessionId: 'sid-ast-weaken', state: st, cwd: repo })
  assert.ok(guard.warnings.some((w) => w.code === 'ASSERTION_REGRESSION'), JSON.stringify(guard.warnings))
  assert.ok(guard.warnings.every((w) => w.message.includes('WARN') || w.code !== 'ASSERTION_REGRESSION'))

  // 删除测试文件
  const repoDel = mkProject('repo-ast-del')
  const relDel = 'test/del.test.mjs'
  fs.mkdirSync(path.join(repoDel, 'test'), { recursive: true })
  fs.writeFileSync(path.join(repoDel, relDel), "import assert from 'node:assert/strict'\nassert.ok(true)\n")
  snapshotFiles('sid-ast-del', [relDel], repoDel, 2000)
  fs.rmSync(path.join(repoDel, relDel))
  const guardDel = ag.collectAssertionWarnings({ sessionId: 'sid-ast-del', state: { card_ts: 2000, card: { goal: 'x', scope: [relDel], new_files: [], verify: { cmd: 'npm test' }, env: { project: repoDel } }, dispatch_count: 1 }, cwd: repoDel })
  assert.ok(guardDel.warnings.some((w) => w.code === 'TEST_FILE_DELETED'), JSON.stringify(guardDel.warnings))

  // 非 JS/TS 测试文件：已变化但无法判断
  const repoPy = mkProject('repo-ast-py')
  const relPy = 'test/test_x.py'
  fs.mkdirSync(path.join(repoPy, 'test'), { recursive: true })
  fs.writeFileSync(path.join(repoPy, relPy), 'def test_x():\n    assert 1 == 1\n')
  snapshotFiles('sid-ast-py', [relPy], repoPy, 3000)
  fs.writeFileSync(path.join(repoPy, relPy), 'def test_x():\n    assert True\n')
  const guardPy = ag.collectAssertionWarnings({ sessionId: 'sid-ast-py', state: { card_ts: 3000, card: { goal: 'x', scope: [relPy], new_files: [], verify: { cmd: 'pytest' }, env: { project: repoPy } }, dispatch_count: 1 }, cwd: repoPy })
  assert.ok(guardPy.warnings.some((w) => w.code === 'ASSERTION_CHECK_UNSUPPORTED'), JSON.stringify(guardPy.warnings))
  assert.ok(guardPy.unverifiable >= 1)

  // 任务内修改 verify.cmd：只 WARN
  const repoCmd = mkProject('repo-ast-cmd')
  ag.writeVerifyBaseline('sid-ast-cmd', { card_ts: 4000, card: { verify: { cmd: 'npm test' } } })
  const guardCmd = ag.collectAssertionWarnings({
    sessionId: 'sid-ast-cmd',
    state: { card_ts: 4000, card: { goal: 'x', scope: ['root.txt'], new_files: [], verify: { cmd: 'npm run weaker' }, env: { project: repoCmd } }, dispatch_count: 1 },
    cwd: repoCmd,
  })
  assert.equal(guardCmd.verify_cmd, 'changed')
  assert.ok(guardCmd.warnings.some((w) => w.code === 'VERIFY_CMD_CHANGED'))
})

test('P1-1：验收项只从权威 PASS 卡沉淀，开卡只推荐、不代填', () => {
  const repo = mkProject('repo-map')
  const st = authState(repo, 5000, ['运行 npm test 全绿', '手工确认 CLI 输出'])
  assert.equal(am.isAuthoritativePassState(st), true)
  assert.equal(am.isAuthoritativePassState({ ...st, verdict_role: 'executor' }), false, '自批不算权威 PASS')
  const rec = am.recordAcceptedCard(st, { flowHome, cwd: repo })
  assert.equal(rec.ok, true)
  assert.equal(rec.recorded, true)
  const recs = am.recommendAcceptance({ flowHome, cwd: repo })
  assert.ok(recs.some((x) => x.item === '运行 npm test 全绿'))
  assert.ok(recs.every((x) => x.count >= 1 && x.last_seen))
  const st2 = authState(repo, 6000, ['运行 npm test 全绿'])
  am.recordAcceptedCard(st2, { flowHome, cwd: repo })
  const recs2 = am.recommendAcceptance({ flowHome, cwd: repo })
  assert.ok((recs2.find((x) => x.item === '运行 npm test 全绿')?.count || 0) >= 2, '重复 PASS 卡验收项应累计')

  // 历史状态回填（新项目尚无 map）
  const repoHist = mkProject('repo-map-history')
  const histDir = path.join(flowHome, 'gate-state', 'runs', 'hist-session')
  fs.mkdirSync(histDir, { recursive: true })
  fs.writeFileSync(path.join(histDir, 'state.json'), JSON.stringify(authState(repoHist, 7000, ['历史权威验收项'])), 'utf8')
  const hist = am.recommendAcceptance({ flowHome, cwd: repoHist })
  assert.ok(hist.some((x) => x.item === '历史权威验收项'), JSON.stringify(hist))
})

test('P0-2 补充：可驳回候选、删除已确认经验后注入链路不再出现该条', () => {
  const repo = mkProject('repo-fm-delete')
  const fail = { exitCode: 1, stderr: 'AssertionError: expected alpha to equal beta' }
  const got = fm.collectVerifyFailure(fail, { flowHome, cwd: repo, cmd: 'npm test', snapshotAvailable: true })
  assert.equal(got.collected, true)
  const rejected = fm.rejectFailureCandidate(got.id, { flowHome, cwd: repo })
  assert.equal(rejected.ok, true)
  assert.equal(rejected.removed, 1)
  assert.equal(fm.listCandidates({ flowHome, cwd: repo }).candidates.length, 0)

  // 重新采集并确认 → 规则注入；删除后注入消失
  const again = fm.collectVerifyFailure(fail, { flowHome, cwd: repo, cmd: 'npm test', snapshotAvailable: true })
  const confirmed = fm.confirmFailureExperience(again.id, { flowHome, cwd: repo, note: '核实' })
  assert.equal(confirmed.ok, true)
  assert.ok(inferProactiveGuidelines(['src/a.js'], { cwd: repo }).includes('expected alpha to equal beta'))
  const deleted = fm.deleteFailureExperience('AssertionError: expected alpha to equal beta', { flowHome, cwd: repo })
  assert.equal(deleted.ok, true)
  assert.ok(deleted.removed_rules >= 1)
  assert.ok(!inferProactiveGuidelines(['src/a.js'], { cwd: repo }).includes('expected alpha to equal beta'))
  assert.equal(fm.inspectFailureMemory({ flowHome, cwd: repo }).candidates.length, 0)
})

test('P1-1 / B7：QA Sheet 第 7 节按文件类型派生 2~3 条待人工确认步骤，不影响 PASS', () => {
  const base = authState(mkProject('repo-qa'), 8000, ['验收项'])
  base.card.scope = ['src/app.js', 'docs/guide.md', 'package.json']
  base.card.new_files = []
  const sheet = generateQASheet(base, '')
  assert.ok(sheet.includes('✅ PASS'), '派生点验清单不应改变 PASS 结论')
  assert.ok(sheet.includes('（待人工确认）'), '应包含派生人工点验项')
  const derived = sheet.split('### 7. 人工点验清单')[1].split('\n\n')[0] || ''
  assert.ok((derived.match(/（待人工确认）/g) || []).length <= 3)
  assert.ok(derived.includes('界面') || derived.includes('代码'))
  const noPass = generateQASheet({ card: { goal: 'x', scope: ['src/app.js'] }, card_ts: 1 }, '')
  assert.ok(!/✅ PASS/.test(noPass), '派生清单不得凭空通过门禁')
})

test('P1-2 补充：仅新增的空 catch / 缺少 windowsHide 的子进程调用给 WARN，旧代码不误报', () => {
  const repo = mkProject('repo-static')
  const rel = 'src/job.js'
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, rel), "export function run() {\n  try { return 1 } catch (e) { return 2 }\n}\n")
  snapshotFiles('sid-static', [rel], repo, 9000)
  const st = { card_ts: 9000, card: { goal: 'job', scope: [rel], new_files: [], verify: { cmd: 'npm test' }, env: { project: repo } }, dispatch_count: 1 }

  // 未改动：旧代码里的空 catch 不得误报
  let guard = ag.collectAssertionWarnings({ sessionId: 'sid-static', state: st, cwd: repo })
  assert.ok(!guard.warnings.some((w) => w.code === 'EMPTY_CATCH_ADDED' || w.code === 'WINDOWS_HIDE_MISSING'), JSON.stringify(guard.warnings))

  // 新增空 catch 与未设置 windowsHide 的子进程调用 → 可见 WARN
  fs.writeFileSync(path.join(repo, rel), [
    "import { spawnSync } from 'node:child_process'",
    'export function run() {',
    '  try { return spawnSync("git", ["status"], { shell: true }) } catch {}',
    '}',
    '',
  ].join('\n'))
  guard = ag.collectAssertionWarnings({ sessionId: 'sid-static', state: st, cwd: repo })
  assert.ok(guard.warnings.some((w) => w.code === 'EMPTY_CATCH_ADDED'), JSON.stringify(guard.warnings))
  assert.ok(guard.warnings.some((w) => w.code === 'WINDOWS_HIDE_MISSING'), JSON.stringify(guard.warnings))

  // 设置 windowsHide:true 后不再报（空 catch 仍新增，保留对应 WARN）
  fs.writeFileSync(path.join(repo, rel), [
    "import { spawnSync } from 'node:child_process'",
    'export function run() {',
    '  try { return spawnSync("git", ["status"], { shell: true, windowsHide: true }) } finally {}',
    '}',
    '',
  ].join('\n'))
  guard = ag.collectAssertionWarnings({ sessionId: 'sid-static', state: st, cwd: repo })
  assert.ok(!guard.warnings.some((w) => w.code === 'WINDOWS_HIDE_MISSING'), JSON.stringify(guard.warnings))
})

