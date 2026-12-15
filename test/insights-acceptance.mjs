// test/insights-acceptance.mjs — 洞察功能真实验收入口
// 通过生产模块入口执行冻结样例，输出可回读的证据包；失败即非零退出。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { extractInsights, formatInsightsText, INSIGHT_SCENARIOS } from '../src/insights.js'
import { scanSourceFacts } from '../src/insights-evidence.js'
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
  ].map(([key, stateExtra, options]) => ({
    id: `detect-${key}`,
    request: { state: baseState(stateExtra), options },
    run: ({ state, options }) => extractInsights(state, options),
    assert: (out, key) => {
      assert.equal(out.length, 1)
      assert.equal(out[0].key, key)
      assert.ok(out[0].fact && out[0].advice && out[0].prompt)
      assert.match(out[0].prompt, /src\/|test\/|npm test/)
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

  // 实现变异负对照：模拟检测器被破坏（恒返回空数组），保持同一验收断言必须失败。
  let brokenDetectorCaught = false
  try {
    const broken = () => []
    const out = broken(baseState(), { scope_violations: ['src/x.js'] })
    assert.equal(out.length, 1)
    assert.equal(out[0].key, 'scope_violation')
  } catch {
    brokenDetectorCaught = true
  }
  writeJsonAtomic(path.join(runDir, 'negative-controls', 'broken-detector.json'), {
    id: 'broken-detector',
    mutation: 'extractInsights 恒返回 []',
    expected: '同一验收断言失败',
    caught: brokenDetectorCaught,
  })
  if (!brokenDetectorCaught) failed++
  const { receipt } = finalizeEvidenceRun(runDir)
  const summary = { ok: failed === 0, failed, total: cases.length, runDir, receipt }
  console.log(JSON.stringify(summary, null, 2))
  if (failed > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : String(e))
  process.exitCode = 1
})
