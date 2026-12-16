// 真实临时 Git + 持久 loadState 的生产工具门面回归；本文件不依赖手工 state.sid。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const tmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'carlos-insights-runtime-'))
process.env.CARLOS_FLOW_HOME = path.join(tmp, 'home')
const { loadState, saveState, calculateTaskReceipt, resolveSessionDir } = await import('../src/state.js')
const { TOOLS: infra } = await import('../src/handlers/infra-status.js')
const { TOOLS: gate } = await import('../src/handlers/gate-verdict.js')
const { collectRuntimeInsightOptions, getRuntimeInsights, captureInsightFileList, hostForInsights, issueRuntimeInsights } = await import('../src/insights-runtime.js')
const { registerPendingInsightPrompts, recordUserMessageClickReceipt, recordHostCardActionReceipt, verifyClickReceipt, promptSha256 } = await import('../src/insights-host-receipt.js')
const { recordVerifiedTurn } = await import('../src/user-grants.js')
const { createQuickFillController, canApplySuggestion } = await import('../ui/quick-fill-core.js')
const { formatInsightsText, renderInsightsCardUi } = await import('../ui/insights-renderer.js')
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
const status = infra.find((t) => t.name === 'flow_status')
const verdict = gate.find((t) => t.name === 'flow_verdict')
const decode = (r) => JSON.parse(r.content[0].text)

function git(root, ...args) {
  const p = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true })
  assert.equal(p.status, 0, p.stderr)
  return p.stdout
}
function repo(name) {
  const root = path.join(tmp, name)
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}')
  fs.writeFileSync(path.join(root, 'src/a.js'), 'export function api(a) { return a }\n')
  fs.writeFileSync(path.join(root, 'src/b.js'), 'export const b = 1\n')
  git(root, 'init'); git(root, 'add', '.')
  git(root, '-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', 'commit', '-m', '基线')
  const sid = 'runtime-' + name
  const state = loadState(sid)
  state.card_ts = Date.now()
  state.card = { goal: '洞察运行时', scope: ['src/a.js', 'src/b.js'], new_files: [], acceptance: ['通过'], verify: { cmd: 'node --test' }, env: { project: root } }
  state.dispatch_count = 1
  state.dispatch_baseline = []
  saveState(sid, state)
  return { root, sid, cardTs: state.card_ts }
}
function change(root) {
  fs.writeFileSync(path.join(root, 'src/a.js'), "import value from 'missing-package'\nexport function api(a, b) { return a + b }\ntry { run() } catch {}\n")
  fs.writeFileSync(path.join(root, 'outside.js'), 'export const outside = 1\n')
}

function assertChangeEvidence(evidence) {
  // 精确验证四个事实，不能用增加计数掩盖同路径的斜杠别名重复。
  assert.deepEqual(evidence.map((e) => [e.key, e.file, e.line, e.symbol, e.dep]), [
    ['scope_violation', 'outside.js', null, '', ''],
    ['undeclared_dependency', 'src/a.js', 1, '', 'missing-package'],
    ['silent_catch', 'src/a.js', 3, '', ''],
    ['breaking_api_change', 'src/a.js', 2, 'api', ''],
  ])
  assert.equal(evidence[3].reason, '公开导出 api 必填参数从 1 增至 2')
  assert.ok(!evidence.some((e) => e.key === 'format_pollution'), '两行小文件不应触发 R13')
}

test('生产 flow_status 从真实 loadState 采集多个增量命中；只读不消费且不改变 Merkle', async () => {
  const { root, sid } = repo('status')
  change(root)
  const stateBefore = loadState(sid)
  assert.ok(!Object.hasOwn(stateBefore, 'sid'))
  assert.ok(!Object.hasOwn(stateBefore, 'sessionId'))
  const receiptBefore = calculateTaskReceipt(stateBefore)
  const response = await status.handler({ sessionId: sid, detail: 'full' })
  const body = decode(response)
  const projection = getRuntimeInsights(loadState(sid), { sessionId: sid })
  if (!projection.evidence.length) console.error('洞察采证诊断：' + JSON.stringify(projection.diagnostics))
  assertChangeEvidence(projection.evidence)
  assert.equal(body.insights_count, 4)
  assert.deepEqual(body.insights.map((i) => i.key), ['breaking_api_change', 'scope_violation'])
  assert.ok(!body.insights_text.includes('cindy-ui'))
  assert.deepEqual(loadState(sid), stateBefore)
  assert.deepEqual(calculateTaskReceipt(loadState(sid)), receiptBefore)
  assert.equal(fs.existsSync(path.join(process.env.CARLOS_FLOW_HOME, 'insights', 'shown.json')), false)
  const again = decode(await status.handler({ sessionId: sid, detail: 'full' }))
  assert.deepEqual(again.insights, body.insights)
})

test('生产 flow_verdict 真实拒 PASS 出口带洞察；先过滤 issued 再 Top2，status 不消费', async () => {
  const { root, sid } = repo('denied')
  change(root)
  const before = loadState(sid)
  const response = await verdict.handler({ sessionId: sid, verdict: 'PASS', cwd: root })
  assert.equal(response.isError, true)
  assert.equal(response.structuredContent.insights.length, 2)
  assert.equal(response.structuredContent.insights_delivery, 'issued')
  assert.equal(response.structuredContent.insights_display_verified, false)
  assert.equal(response.structuredContent.insights_click_verified, false)
  assert.deepEqual(loadState(sid), before)
  const body = decode(await status.handler({ sessionId: sid, detail: 'full' }))
  assertChangeEvidence(getRuntimeInsights(loadState(sid), { sessionId: sid }).evidence)
  assert.equal(body.insights_count, 4)
  assert.deepEqual(body.insights.map((i) => i.key), ['undeclared_dependency', 'silent_catch'])
  const next = decode(await status.handler({ sessionId: sid, detail: 'full' }))
  assert.deepEqual(next.insights, body.insights)
  const evidenceDir = path.join(process.env.CARLOS_FLOW_HOME, 'insights', 'evidence')
  const packets = fs.readdirSync(evidenceDir).map((f) => JSON.parse(fs.readFileSync(path.join(evidenceDir, f), 'utf8')))
  assertChangeEvidence(packets.find((p) => p.sessionId === sid).evidence)
})

test('超限与符号链接留诊断，不把跳过当成干净；真实当前卡隔离旧状态证据', async () => {
  const { root, sid, cardTs } = repo('limits')
  fs.writeFileSync(path.join(root, 'src/a.js'), 'x'.repeat(256 * 1024 + 1))
  const state = loadState(sid)
  state.last_falsify = { verdict: 'vacuous', card_ts: cardTs - 1 }
  state.verify_loop_tracker = { fail_count: 4, card_ts: cardTs - 1, cmd: 'node --test' }
  saveState(sid, state)
  const body = decode(await status.handler({ sessionId: sid, detail: 'full' }))
  assert.equal(body.insights_evidence_state, 'partial')
  assert.ok(body.insights_diagnostics.some((d) => d.code === 'source_read_limit'))
  assert.ok(!body.insights.some((i) => ['vacuous_test', 'repeated_failure'].includes(i.key)))
  const bounded = collectRuntimeInsightOptions(loadState(sid), { sessionId: sid, limits: { totalBytes: 64 } })
  assert.ok(bounded.diagnostics.length > 0)
  fs.unlinkSync(path.join(root, 'src/a.js'))
  try { fs.symlinkSync(path.join(tmp, 'outside-secret.js'), path.join(root, 'src/a.js')) } catch { return }
  assert.ok(collectRuntimeInsightOptions(loadState(sid), { sessionId: sid }).diagnostics.some((d) => d.code === 'symlink_skipped'))
})

test('派发前脏文件没有本卡内容基线时不冒称本次 API 变更', () => {
  const { root, sid } = repo('baseline')
  change(root)
  const state = loadState(sid)
  state.dispatch_baseline = ['src/a.js', 'outside.js']
  saveState(sid, state)
  const projection = getRuntimeInsights(loadState(sid), { sessionId: sid })
  assert.ok(!projection.all.some((i) => i.key === 'breaking_api_change' || i.key === 'scope_violation'))
  assert.equal(projection.evidenceState, 'partial')
  assert.ok(projection.diagnostics.some((d) => d.code === 'dispatch_content_baseline_missing'))
})

test('物理项目别名仍采集完整事实，请求异仓与项目内外逃链接仍拒绝', () => {
  const { root, sid } = repo('physical-alias')
  change(root)
  const alias = path.join(tmp, '项目别名')
  fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const state = loadState(sid)
  state.card.env.project = alias
  saveState(sid, state)
  const projection = getRuntimeInsights(loadState(sid), { sessionId: sid, cwd: root })
  assertChangeEvidence(projection.evidence, projection.diagnostics)
  assert.deepEqual(captureInsightFileList(state).diagnostics, [])
  const wrong = repo('wrong-project')
  const denied = collectRuntimeInsightOptions(state, { sessionId: sid, cwd: wrong.root })
  assert.deepEqual(denied.diagnostics.map((d) => d.code), ['requested_project_mismatch'])
  assert.deepEqual(denied.evidence, [])
  const child = path.join(root, 'escape')
  fs.symlinkSync(wrong.root, child, process.platform === 'win32' ? 'junction' : 'dir')
  assert.ok(collectRuntimeInsightOptions(state, { sessionId: sid }).diagnostics.some((d) => d.code === 'symlink_skipped'))
})

// Windows 专用事实用例仅在该系统注册，不跳过任何已有用例。
if (process.platform === 'win32') test('Windows 路径身份：真实8.3别名存在时与Git长名一致', () => {
  const { root, sid } = repo('短名回归-physical-project')
  change(root)
  const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `for %I in ("${root}") do @echo %~sI`], {
    encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 10000,
  })
  assert.equal(result.status, 0, result.error?.message || result.stderr)
  const short = result.stdout.replace(/\r?\n$/, '')
  assert.equal(fs.realpathSync.native(short), fs.realpathSync.native(root))
  if (short !== root) assert.notEqual(fs.realpathSync(short), fs.realpathSync.native(root), '必须实际复现非native路径差异')
  else console.log('本卷未启用8.3别名；普通身份已验证，真实短名分支未验证')
  const state = loadState(sid)
  state.card.env.project = short
  saveState(sid, state)
  const projection = getRuntimeInsights(loadState(sid), { sessionId: sid, cwd: root })
  assertChangeEvidence(projection.evidence, projection.diagnostics)
  assert.equal(projection.all.length, 4)
  assert.deepEqual(captureInsightFileList(state).diagnostics, [])
})

test('真实派发快照的原路径别名仍匹配当前物理文件，不回退到 HEAD', () => {
  const { root, sid } = repo('snapshot-alias')
  const alias = path.join(tmp, '快照项目别名')
  fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const state = loadState(sid)
  state.card.env.project = alias
  state.dispatch_baseline = ['src/a.js']
  const before = 'export function api(a, b) { return a + b }\n'
  fs.writeFileSync(path.join(root, 'src/a.js'), before)
  const backup = path.join(resolveSessionDir(sid), 'backup')
  fs.mkdirSync(backup, { recursive: true })
  const saved = path.join(backup, 'frozen.js')
  fs.writeFileSync(saved, before)
  fs.writeFileSync(path.join(backup, 'manifest.jsonl'), JSON.stringify({ card_ts: state.card_ts, orig: path.join(alias, 'src/a.js'), backup: saved, sha: createHash('sha256').update(before).digest('hex'), created: false }) + '\n')
  saveState(sid, state)
  fs.writeFileSync(path.join(root, 'src/a.js'), 'export function api(a, b, c) { return a + b + c }\n')
  const projection = getRuntimeInsights(loadState(sid), { sessionId: sid })
  assert.ok(!projection.diagnostics.some((d) => d.code === 'dispatch_content_baseline_missing'), JSON.stringify(projection.diagnostics))
  assert.equal(projection.evidence.find((e) => e.key === 'breaking_api_change').reason, '公开导出 api 必填参数从 2 增至 3')
})

test('状态目录别名不能跳过换卡复核，不签发旧卡提示', () => {
  const { root, sid } = repo('home-alias-cas')
  change(root)
  const original = loadState(sid)
  const latest = loadState(sid)
  latest.card_ts++
  saveState(sid, latest)
  const alias = path.join(tmp, '状态目录别名')
  fs.symlinkSync(process.env.CARLOS_FLOW_HOME, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const projection = issueRuntimeInsights(original, { sessionId: sid, flowHome: alias, cwd: root })
  assert.equal(projection.delivery, 'not-issued')
  assert.equal(projection.text, '')
  assert.deepEqual(projection.visible, [])
  assert.ok(projection.diagnostics.some((d) => d.code === 'card_changed'))
})

test('仓内链接指向状态目录也留越界与拒读诊断，超量路径和快照有界降级', () => {
  const { root, sid } = repo('home-link-budget')
  const link = path.join(root, 'state-link')
  fs.symlinkSync(process.env.CARLOS_FLOW_HOME, link, process.platform === 'win32' ? 'junction' : 'dir')
  const state = loadState(sid)
  let facts = collectRuntimeInsightOptions(state, { sessionId: sid })
  assert.ok(facts.scope_violations.some((file) => file.startsWith('state-link')))
  assert.ok(facts.diagnostics.some((d) => d.code === 'symlink_skipped'))
  fs.rmSync(link, { recursive: true, force: true })
  for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(root, `extra-${i}.js`), 'export const value = 1\n')
  facts = collectRuntimeInsightOptions(state, { sessionId: sid, limits: { files: 2 } })
  assert.ok(facts.diagnostics.some((d) => d.code === 'current_file_count_limit'))
  assert.ok(facts.scope_violations.length <= 2)
  const backup = path.join(resolveSessionDir(sid), 'backup')
  fs.mkdirSync(backup, { recursive: true })
  fs.writeFileSync(path.join(backup, 'manifest.jsonl'), Array.from({ length: 8 }, () => JSON.stringify({ card_ts: state.card_ts, orig: path.join(root, 'src/a.js'), created: true })).join('\n'))
  facts = collectRuntimeInsightOptions(state, { sessionId: sid, limits: { files: 2 } })
  assert.ok(facts.diagnostics.some((d) => d.code === 'snapshot_entry_limit'))
})

test('同摘要跨卡、过期和重放均拒；真实用户消息匹配不冒充按钮点击', () => {
  const { sid, cardTs } = repo('receipt')
  const home = process.env.CARLOS_FLOW_HOME
  const prompt = '请修复 src/a.js 的真实问题。'
  registerPendingInsightPrompts([{ id: 'i', prompt }], { sessionId: sid, cardTs, flowHome: home, now: 1000 })
  const receipt = recordUserMessageClickReceipt(sid, prompt, { now: 1100 })
  assert.equal(receipt.source, 'host-user-message')
  assert.equal(receipt.clickVerified, false)
  assert.equal(verifyClickReceipt(receipt).ok, false)
  assert.equal(verifyClickReceipt(receipt).integrityOk, true)
  assert.equal(recordUserMessageClickReceipt(sid, prompt, { now: 1200 }), null)
  registerPendingInsightPrompts([{ id: 'i', prompt }], { sessionId: sid, cardTs, now: 1300 })
  assert.equal(recordUserMessageClickReceipt(sid, prompt, { now: 1400 }), null)
  const state = loadState(sid); state.card_ts++
  saveState(sid, state)
  assert.equal(recordUserMessageClickReceipt(sid, prompt, { now: 1500 }), null)
  registerPendingInsightPrompts([{ id: 'i2', prompt }], { sessionId: sid, cardTs: state.card_ts, now: 1600, ttlMs: 10 })
  assert.equal(recordUserMessageClickReceipt(sid, prompt, { now: 1700 }), null)
  assert.equal(recordHostCardActionReceipt({ actionId: 'insight-send', sessionId: sid, cardTs, insightId: 'i', promptSha256: promptSha256(prompt) }), null)
  registerPendingInsightPrompts([{ id: 'i3', prompt }], { sessionId: sid, cardTs: state.card_ts, now: 1800 })
  recordVerifiedTurn(sid, prompt, process.env, 1900, { host: 'opencode' })
  const raw = fs.readFileSync(path.join(home, 'user-grants', sid + '.json'), 'utf8')
  assert.ok(!raw.includes(prompt))
})

test('草稿异步 await 后换会话、版本、输入、失焦、释放与未知结果均不得成功', async () => {
  for (const race of ['session', 'revision', 'text', 'blur', 'dispose', 'result']) {
    let draft = { sessionId: 's', focused: true, draftText: '', draftRevision: 1 }
    let release
    let writes = 0
    const waiting = new Promise((resolve) => { release = resolve })
    const controller = createQuickFillController({ host: {
      supportsNativeKeys: true, supportsAtomicDraftCas: true,
      async getCurrentDraft() { return { ...draft } },
      async getInsights() { await waiting; return [{ id: 'i', prompt: '修复指令' }] },
      async writeDraft(payload) {
        writes++
        assert.deepEqual(payload.expected, { sessionId: 's', focused: true, draftText: '', draftRevision: 1 })
        assert.equal(payload.signal.aborted, false)
        return undefined
      },
    } })
    const result = controller.requestFill()
    await Promise.resolve()
    if (race === 'session') draft.sessionId = 'other'
    if (race === 'revision') draft.draftRevision++
    if (race === 'text') draft.draftText = ' '
    if (race === 'blur') controller.handleBlur()
    if (race === 'dispose') controller.dispose()
    release()
    assert.equal((await result).ok, false)
    assert.equal(writes, race === 'result' ? 1 : 0)
  }
  assert.equal(canApplySuggestion({ sessionId: 's', draftRevision: 1, draftText: '' }).ok, false)
  assert.equal(canApplySuggestion({ sessionId: 's', draftRevision: 1, focused: true }).ok, false)
  assert.equal(createQuickFillController({ host: { supportsNativeKeys: true, getCurrentDraft() {}, getInsights() {}, writeDraft() {} } }).supported, false)
})

test('可信同会话 Cindy 平台来源启用卡片，Agent 参数与其它会话不能启用', () => {
  const old = globalThis.__CINDY_NODE__
  try {
    delete globalThis.__CINDY_NODE__
    assert.equal(hostForInsights(undefined, 's'), 'unknown')
    assert.equal(hostForInsights({ session_id: 'other' }, 's'), 'unknown')
    globalThis.__CINDY_NODE__ = {}
    assert.equal(hostForInsights({ session_id: 's' }, 's'), 'cindy')
    assert.equal(hostForInsights({ session_id: 'other' }, 's'), 'unknown')
    assert.equal(hostForInsights(undefined, 's'), 'unknown')
  } finally { if (old === undefined) delete globalThis.__CINDY_NODE__; else globalThis.__CINDY_NODE__ = old }
})

test('符号 scope 与目录授权不误报；产物 verify 前后列表只识别新增输出', () => {
  const { root, sid } = repo('scope-artifacts')
  const state = loadState(sid)
  state.card.scope = ['src/a.js#api', 'src/']
  saveState(sid, state)
  const before = captureInsightFileList(state)
  fs.writeFileSync(path.join(root, 'src/a.js'), 'export function api(a) { return a + 1 }\n')
  fs.writeFileSync(path.join(root, 'src/new.js'), 'export const fresh = 1\n')
  fs.mkdirSync(path.join(root, 'dist'))
  fs.writeFileSync(path.join(root, 'dist/new.js'), '构建产物')
  const after = captureInsightFileList(state)
  const facts = collectRuntimeInsightOptions(loadState(sid), { sessionId: sid, beforeFiles: before.files, afterFiles: after.files })
  assert.deepEqual(facts.scope_violations, ['dist/new.js'])
  assert.equal(facts.build_artifact_residue.length, 1)
  assert.equal(facts.build_artifact_residue[0].file, 'dist/new.js')
})

test('字段秘密与路径只在展示脱敏；动态栅栏安全且卡片 JSON 保持合法', () => {
  const token = 'ghp_' + 'A'.repeat(24)
  const insight = { tag: '标签\u0000', fact: `password="${token}" C:\\Users\\隐私\\src\\a.js`, advice: '**不要注入**', prompt: '修复\n```\n````\n结束' }
  const plain = formatInsightsText([insight])
  assert.ok(!plain.includes(token))
  assert.ok(!plain.includes('隐私'))
  assert.match(plain, /`````text/)
  const card = renderInsightsCardUi([insight])
  const lines = card.split('\n')
  assert.match(lines[0], /^`{5}cindy-ui$/)
  lines.slice(1, -1).forEach((line) => assert.doesNotThrow(() => JSON.parse(line)))
})
