// test/insights-acceptance.mjs — 洞察功能真实验收入口
// 通过生产模块入口执行冻结样例，输出可回读的证据包；失败即非零退出。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { extractInsights, formatInsightsText, INSIGHT_SCENARIOS } from '../src/insights.js'
import { scanSourceFacts, findDuplicateBlocks, detectBreakingApiChanges, classifyBuildArtifactResidue } from '../src/insights-evidence.js'
import { renderInsightsForHost, renderInsightsCardUi } from '../ui/insights-renderer.js'
import { createQuickFillController } from '../ui/quick-fill-core.js'
import { calculateTaskReceipt } from '../src/state.js'
import {
  createEvidenceRun,
  appendEvent,
  writeJsonAtomic,
  writeTextAtomic,
  finalizeEvidenceRun,
  sanitizeText,
} from './_evidence-store.mjs'

const runDir = process.env.CARLOS_INSIGHTS_EVIDENCE_DIR ||
  path.join(os.tmpdir(), `carlos-flow-insights-acceptance-${Date.now()}`)

function baseState(extra = {}) {
  return {
    sessionId: 'sid-acceptance',
    card_ts: 20261215,
    mode: 'pro',
    card: { goal: '验收样例', scope: ['src/a.js', 'test/a.test.mjs'], acceptance: ['通过'], verify: { cmd: 'npm test' } },
    last_verify: { cmd: 'npm test', ok: true, exitCode: 0, output_hash: 'h', fingerprint: { diff_sha256: 'd' } },
    last_falsify: null,
    audit_axes: { standards: null, spec: null },
    verdict: 'PASS',
    verdict_role: 'auditor',
    ...extra,
  }
}

const cases = [
  {
    id: 'silent-zero',
    request: { state: baseState(), options: {} },
    run: ({ state, options }) => extractInsights(state, options),
    assert: (out) => {
      assert.deepEqual(out, [])
      assert.equal(formatInsightsText(out), '')
      assert.equal(renderInsightsCardUi(out), '')
    },
  },
  ...[
    ['hardcoded_secret', {}, { secret_hits: [{ file: 'src/a.js', line: 7 }] }],
    ['vacuous_test', { last_falsify: { verdict: 'vacuous', card_ts: 20261215, reason: '撤掉本次改动后测试仍然通过', before: { exitCode: 0 } } }, {}],
    ['scope_violation', {}, { scope_violations: ['src/common.js'] }],
    ['repeated_failure', { verify_loop_tracker: { cmd: 'npm test', card_ts: 20261215, fail_count: 3 } }, {}],
    ['undeclared_dependency', {}, { undeclared_dependencies: [{ file: 'src/a.js', line: 2, dep: 'left-pad' }] }],
    ['format_pollution', {}, { r13_violations: [{ file: 'src/a.js', lines: 420 }] }],
    ['silent_catch', {}, { silent_catches: [{ file: 'src/a.js', line: 12 }] }],
    ['duplicate_implementation', {}, {
      duplicate_blocks: [{ file: 'src/a.js', startLine: 2, endLine: 7, otherFile: 'src/b.js', otherStart: 2, otherEnd: 7, lines: 5 }],
    }],
    ['breaking_api_change', {}, {
      breaking_api_changes: [{ file: 'src/a.js', name: 'loadOrder', line: 1, message: '公开导出 loadOrder 必填参数从 1 增至 2', kind: 'added_required_param' }],
    }],
    ['build_artifact_residue', {}, {
      build_artifact_residue: [{ file: 'dist/bundle.js', dir: 'dist', reason: '执行后新出现在构建输出目录 dist/ 中' }],
    }],
  ].map(([key, stateExtra, options]) => ({
    id: `detect-${key}`,
    request: { state: baseState(stateExtra), options },
    run: ({ state, options }) => extractInsights(state, options),
    assert: (out, key) => {
      assert.equal(out.length, 1)
      assert.equal(out[0].key, key)
      assert.ok(out[0].fact && out[0].advice && out[0].prompt)
      assert.match(out[0].prompt, /src\/|test\/|npm test|dist\//)
    },
  })),
  {
    id: 'normal-builtin-and-declared-deps',
    request: {
      state: baseState(),
      options: {},
    },
    run: async () => {
      const facts = scanSourceFacts({
        fileContents: {
          'src/a.js': "import fs from 'node:fs'\nimport path from 'node:path'\nimport x from './local.js'",
        },
        packageJson: { dependencies: {} },
      })
      return extractInsights(baseState(), facts)
    },
    assert: (out) => assert.deepEqual(out, []),
  },
  {
    id: 'normal-non-empty-catch',
    request: {},
    run: () => extractInsights(baseState(), {
      silent_catches: [],
    }),
    assert: (out) => assert.deepEqual(out, []),
  },
  {
    id: 'normal-cross-card',
    request: {},
    run: () => extractInsights(baseState({
      last_falsify: { verdict: 'vacuous', card_ts: 1, before: { exitCode: 0 } },
      verify_loop_tracker: { cmd: 'npm test', card_ts: 1, fail_count: 5 },
    }), {}),
    assert: (out) => assert.deepEqual(out, []),
  },
  {
    id: 'top2-dedupe',
    request: {
      state: baseState(),
      options: {
        secret_hits: [{ file: 'src/a.js', line: 1 }, { file: 'src/a.js', line: 1 }],
        scope_violations: ['src/common.js'],
        silent_catches: [{ file: 'src/a.js', line: 3 }],
      },
    },
    run: ({ state, options }) => extractInsights(state, options),
    assert: (out) => {
      assert.equal(out.length, 2)
      assert.equal(out[0].key, 'hardcoded_secret')
      assert.equal(out[1].key, 'scope_violation')
    },
  },
  {
    id: 'guide-mode',
    request: { state: baseState(), options: { mode: 'guide', silent_catches: [{ file: 'src/a.js', line: 9 }] } },
    run: ({ state, options }) => extractInsights(state, options),
    assert: (out) => {
      assert.equal(out[0].mode, 'guide')
      assert.match(out[0].tag, /报错|测试|密码|改错|同一个|没用|登记|乱/)
    },
  },
  {
    id: 'host-render',
    request: { state: baseState(), options: { silent_catches: [{ file: 'src/a.js', line: 1 }] } },
    run: ({ state, options }) => {
      const list = extractInsights(state, options)
      return {
        cindy: renderInsightsForHost(list, { host: 'cindy' }),
        opencode: renderInsightsForHost(list, { host: 'opencode' }),
      }
    },
    assert: (out) => {
      assert.match(out.cindy, /```cindy-ui/)
      assert.ok(!out.opencode.includes('cindy-ui'))
      assert.match(out.opencode, /未接入/)
    },
  },
  {
    id: 'quick-fill-boundary',
    request: {},
    run: async () => {
      const writes = []
      let sent = 0
      const host = {
        supportsNativeKeys: true,
        supportsAtomicDraftCas: true,
        async getCurrentDraft() { return { sessionId: 's', draftText: '', draftRevision: 3, focused: true } },
        async getInsights() { return [{ id: 'x', prompt: '修复指令', tag: '标签', mode: 'pro' }] },
        async writeDraft(p) { writes.push(p); return { ok: true } },
        async sendMessage() { sent++ },
      }
      const c = createQuickFillController({ host, now: () => 1000 })
      c.handleKeyDown({ key: 'Control', code: 'ControlLeft' })
      c.handleKeyUp({ key: 'Control', code: 'ControlLeft' })
      c.handleKeyDown({ key: 'Control', code: 'ControlLeft' })
      await new Promise((r) => setTimeout(r, 0))
      return { supported: c.supported, writes, sent }
    },
    assert: (out) => {
      assert.equal(out.supported, true)
      assert.equal(out.writes.length, 1)
      assert.equal(out.writes[0].text, '修复指令')
      assert.equal(out.sent, 0)
    },
  },
  {
    id: 'receipt-unchanged',
    request: { state: baseState() },
    run: ({ state }) => {
      const before = calculateTaskReceipt(state)
      const insights = extractInsights(state, { scope_violations: ['src/x.js'] })
      const after = calculateTaskReceipt({ ...state, insights, insights_card: renderInsightsCardUi(insights) })
      return { before, after }
    },
    assert: (out) => assert.deepEqual(out.before, out.after),
  },
]

const normalSamples = [
  ['builtin-and-declared-deps', () => {
    const facts = scanSourceFacts({
      fileContents: { 'src/a.js': "import fs from 'node:fs'\nimport x from './local.js'\nimport y from 'left-pad'" },
      packageJson: { dependencies: { 'left-pad': '1.0.0' } },
    })
    return extractInsights(baseState(), facts)
  }],
  ['local-imports', () => {
    const facts = scanSourceFacts({
      fileContents: { 'src/a.js': "import x from './x.js'\nimport y from '../y.js'\nimport z from '/abs/path.js'" },
      packageJson: {},
    })
    return extractInsights(baseState(), facts)
  }],
  ['non-empty-catch', () => {
    const facts = scanSourceFacts({
      fileContents: { 'src/a.js': "try { run() } catch (e) { console.error(e) }" },
      packageJson: {},
    })
    return extractInsights(baseState(), facts)
  }],
  ['catch-text-in-string-and-comment', () => {
    const facts = scanSourceFacts({
      fileContents: { 'src/a.js': "const s = 'catch (e) {}'\n// catch (e) {}\nrun()" },
      packageJson: {},
    })
    return extractInsights(baseState(), facts)
  }],
  ['meaningful-falsify', () => extractInsights(baseState({
    last_falsify: { verdict: 'meaningful', card_ts: 20261215, before: { exitCode: 1 }, after: { exitCode: 0 } },
  }), {})],
  ['vacuous-other-card', () => extractInsights(baseState({
    last_falsify: { verdict: 'vacuous', card_ts: 1, before: { exitCode: 0 } },
  }), {})],
  ['two-failures', () => extractInsights(baseState({
    verify_loop_tracker: { cmd: 'npm test', card_ts: 20261215, fail_count: 2 },
  }), {})],
  ['failure-other-card', () => extractInsights(baseState({
    verify_loop_tracker: { cmd: 'npm test', card_ts: 1, fail_count: 5 },
  }), {})],
  ['no-secret-evidence', () => extractInsights(baseState(), { diffText: '+const x = 1' })],
  ['unknown-session', () => extractInsights(baseState({ sessionId: 'unknown' }), { scope_violations: ['src/x.js'] })],
  ['empty-options', () => extractInsights(baseState(), {})],
  ['silent-source-without-evidence', () => extractInsights(baseState(), { diff_lines: 5000 })],
  ['duplicate-same-file-only', () => {
    const blocks = findDuplicateBlocks({ 'src/a.js': 'const a=1\nconst b=2\nconst c=3\nconst d=4\nconst e=5\nconst f=6\n' + 'const a=1\nconst b=2\nconst c=3\nconst d=4\nconst e=5\nconst f=6\n' })
    return extractInsights(baseState(), { duplicate_blocks: blocks })
  }],
  ['compatible-api-expansion', () => {
    const changes = detectBreakingApiChanges(
      { 'src/a.js': 'export function f(a) { return a }' },
      { 'src/a.js': 'export function f(a, b = 1) { return a + b }' },
    )
    return extractInsights(baseState(), { breaking_api_changes: changes })
  }],
  ['authorized-artifact-and-source', () => {
    const hits = classifyBuildArtifactResidue({
      beforeFiles: ['src/a.js'],
      afterFiles: ['src/a.js', 'dist/authorized.js', 'src/new.js'],
      authorizedNewFiles: ['dist/authorized.js'],
    })
    return extractInsights(baseState(), { build_artifact_residue: hits })
  }],
].map(([id, run]) => ({ id: `normal-${id}`, run }))

async function main() {
  fs.mkdirSync(runDir, { recursive: true })
  createEvidenceRun(runDir, {
    batchId: path.basename(runDir),
    host: 'node-test',
    cwd: process.cwd(),
    cases: cases.map((c) => c.id),
  })
  writeJsonAtomic(path.join(runDir, 'frozen-plan.json'), {
    version: 1,
    scenarioCount: Object.keys(INSIGHT_SCENARIOS).length,
    scenarios: Object.keys(INSIGHT_SCENARIOS),
    cases: cases.map((c) => ({ id: c.id, expected: c.id.startsWith('detect-') ? c.id.slice(7) : c.id })),
    note: '预期在运行前冻结；断言文件独立保存。',
  })
  let failed = 0
  for (const c of cases) {
    const caseDir = path.join(runDir, 'cases', c.id, 'attempt-1')
    fs.mkdirSync(caseDir, { recursive: true })
    writeJsonAtomic(path.join(caseDir, 'request.json'), JSON.parse(sanitizeText(JSON.stringify(c.request))))
    appendEvent(runDir, { type: 'case_start', case: c.id })
    let actual, error = null
    try {
      actual = await c.run(c.request)
      if (c.id.startsWith('detect-')) c.assert(actual, c.id.slice(7))
      else c.assert(actual)
      writeJsonAtomic(path.join(caseDir, 'assertions.json'), {
        case: c.id,
        status: 'pass',
        expected: c.id,
        actual: actual,
      })
      appendEvent(runDir, { type: 'case_pass', case: c.id })
    } catch (e) {
      failed++
      error = e && e.message ? e.message : String(e)
      writeJsonAtomic(path.join(caseDir, 'assertions.json'), {
        case: c.id,
        status: 'fail',
        expected: c.id,
        actual: actual === undefined ? null : actual,
        error,
      })
      appendEvent(runDir, { type: 'case_fail', case: c.id, error })
    }
    writeJsonAtomic(path.join(caseDir, 'business-result.json'), { ok: !error, actual: actual === undefined ? null : actual, error })
    writeTextAtomic(path.join(caseDir, 'stdout.txt'), actual === undefined ? '' : JSON.stringify(actual, null, 2))
    writeTextAtomic(path.join(caseDir, 'stderr.txt'), error || '')
    if (c.id.startsWith('detect-')) {
      const state = c.request.state
      const facts = {
        scenario: c.id.slice(7),
        evidence: extractInsights(state, c.request.options).map((x) => ({
          id: x.id, key: x.key, source: x.source, file: x.file, line: x.line,
        })),
      }
      writeJsonAtomic(path.join(caseDir, 'facts.json'), facts)
    }
  }
  // 断言自检负对照：故意写错预期时断言必须失败，证明验收断言不是空转。
  let assertionNegativeControlCaught = false
  try {
    assert.equal(extractInsights(baseState(), { scope_violations: ['src/x.js'] })[0].key, 'definitely-wrong')
  } catch {
    assertionNegativeControlCaught = true
  }
  writeJsonAtomic(path.join(runDir, 'negative-controls', 'assertion-selftest.json'), {
    id: 'assertion-selftest',
    expected: '断言失败',
    caught: assertionNegativeControlCaught,
  })
  if (!assertionNegativeControlCaught) failed++

  // 实现变异负对照：真实复制源码并打补丁（检测器恒返回 []），保持同一验收断言必须失败。
  let brokenDetectorCaught = false
  let sourceMutationApplied = false
  const mutationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-insights-mutation-'))
  try {
    // 必须先验证完整模块闭包可加载；模块缺失不能冒称检出了实现变异。
    fs.cpSync(path.resolve('src'), path.join(mutationDir, 'src'), { recursive: true })
    fs.cpSync(path.resolve('ui'), path.join(mutationDir, 'ui'), { recursive: true })
    fs.cpSync(path.resolve('vendor'), path.join(mutationDir, 'vendor'), { recursive: true })
    fs.writeFileSync(path.join(mutationDir, 'package.json'), JSON.stringify({ type: 'module' }))
    const mutatedFile = path.join(mutationDir, 'src', 'insights.js')
    const original = fs.readFileSync(mutatedFile, 'utf8')
    const target = 'return sorted.slice(0, limit).map((e) => buildInsight(e, mode))'
    const replacement = 'return []'
    if (original.includes(target)) {
      const control = await import(pathToFileURL(mutatedFile).href + '?control=' + Date.now())
      assert.equal(control.extractInsights(baseState(), { scope_violations: ['src/x.js'] }).length, 1)
      fs.writeFileSync(mutatedFile, original.replace(target, replacement))
      sourceMutationApplied = true
      const mod = await import(pathToFileURL(mutatedFile).href + '?v=' + Date.now())
      try {
        const out = mod.extractInsights(baseState(), { scope_violations: ['src/x.js'] })
        assert.equal(out.length, 1)
        assert.equal(out[0].key, 'scope_violation')
      } catch {
        brokenDetectorCaught = true
      }
    }
  } finally {
    fs.rmSync(mutationDir, { recursive: true, force: true })
  }
  writeJsonAtomic(path.join(runDir, 'negative-controls', 'broken-detector.json'), {
    id: 'broken-detector',
    mutation: '将 src/insights.js 的 extractInsights 顶层返回改为 []',
    applied: sourceMutationApplied,
    expected: '同一验收断言失败',
    caught: brokenDetectorCaught,
  })
  if (!sourceMutationApplied || !brokenDetectorCaught) failed++

  // 独立正常样本集：记录误报与未知/未分析数量（非外部盲验，结果如实标注）。
  const normalResults = []
  for (const sample of normalSamples) {
    try {
      const out = await sample.run()
      const ok = Array.isArray(out) && out.length === 0
      normalResults.push({ id: sample.id, ok, outputCount: Array.isArray(out) ? out.length : null })
      if (!ok) failed++
    } catch (e) {
      normalResults.push({ id: sample.id, ok: false, error: e && e.message ? e.message : String(e) })
      failed++
    }
  }
  const normalStats = {
    kind: 'independent-normal-sample-set',
    externalBlind: false,
    total: normalResults.length,
    falsePositive: normalResults.filter((r) => !r.ok).length,
    notAnalyzed: 0,
    samples: normalResults,
  }
  writeJsonAtomic(path.join(runDir, 'normal-samples.json'), normalStats)
  const { receipt } = finalizeEvidenceRun(runDir)
  const summary = { ok: failed === 0, failed, total: cases.length, normalSamples: normalResults.length, runDir, receipt }
  console.log(JSON.stringify(summary, null, 2))
  if (failed > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : String(e))
  process.exitCode = 1
})
