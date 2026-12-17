import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildVerdictResponse } from '../src/handlers/gate-verdict-tail.js'

const receiptHome = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-insight-receipt-'))
after(() => { try { fs.rmSync(receiptHome, { recursive: true, force: true }) } catch { /* 可吞：测试临时目录清理失败不影响结果 */ } })

function liveState(extra = {}) {
  const now = Date.now()
  return {

    card_ts: now,
    mode: 'pro',
    card: {
      goal: '生产出口集成验证',
      scope: ['src/a.js', 'test/a.test.mjs'],
      acceptance: ['通过'],
      verify: { cmd: 'npm test' },
    },
    last_verify: {
      ts: new Date().toISOString(),
      cmd: 'npm test',
      ok: true,
      exitCode: 0,
      card_ts: now,
      output_hash: 'h',
      fingerprint: { diff_sha256: 'd' },
    },
    last_falsify: null,
    audit_axes: { standards: null, spec: null },
    verdict: 'PASS',
    verdict_role: 'auditor',
    completed_ok: true,
    ...extra,
  }
}

test('裁定出口在有真实证据时返回洞察与原生卡片，并写入交付单', async () => {
  const base = liveState()
  const state = {
    ...base,
    last_falsify: {
      verdict: 'vacuous',
      card_ts: base.card_ts,
      reason: '撤掉本次改动后测试仍然通过',
      before: { exitCode: 0 },
      restore: { ok: true },
    },
  }
  const result = await buildVerdictResponse({
    state,
    verdict: 'PASS',
    notes: '集成测试',
    sessionId: 'sid-integration',
    host: 'cindy',
    findings: [],
    unverifiableList: null,
    docAcceptance: null,
    observesDoc: false,
    insightOptions: {},
    flowHome: receiptHome,
  })
  assert.equal(result.ok, true)
  assert.equal(result.insights.length, 1)
  assert.equal(result.insights[0].key, 'vacuous_test')
  assert.match(result.insights_card, /```cindy-ui/)
  assert.equal(result.cindy_ui_card, result.insights_card)
  assert.ok(Array.isArray(result.cindy_ui_structured) && result.cindy_ui_structured.length > 3)
  assert.match(result.card_hint, /cindy_ui_card/)
  assert.match(result.qa_sheet, /质量与架构洞察/)
  assert.match(result.qa_sheet, /仅供用户决定，AI 不得自行执行/)
  assert.match(result.qa_sheet, /src\/a\.js|test\/a\.test\.mjs/)
  const pendingFile = path.join(receiptHome, 'insights', 'pending-prompts.json')
  assert.equal(fs.existsSync(pendingFile), true)
  const pendingText = fs.readFileSync(pendingFile, 'utf8')
  assert.ok(!pendingText.includes(result.insights[0].prompt))
})

test('裁定出口在 0 命中时完全静默，不返回洞察字段', async () => {
  const base = liveState()
  const state = {
    ...base,
    last_falsify: {
      verdict: 'meaningful',
      card_ts: base.card_ts,
      before: { exitCode: 1 },
      after: { exitCode: 0 },
      restore: { ok: true },
    },
  }
  const result = await buildVerdictResponse({
    state,
    verdict: 'PASS',
    notes: '',
    sessionId: 'sid-integration-zero',
    findings: [],
    unverifiableList: null,
    docAcceptance: null,
    observesDoc: false,
    insightOptions: {},
    flowHome: receiptHome,
  })
  assert.equal(result.ok, true)
  assert.ok(!('insights' in result))
  assert.ok(!('insights_card' in result))
  assert.ok(!('cindy_ui_card' in result))
  assert.ok(!result.qa_sheet.includes('质量与架构洞察'))
  assert.ok(!result.qa_sheet.includes('cindy-ui'))
})

test('裁定出口透传 R13 证据给洞察，但不改变原裁定返回', async () => {
  const state = liveState()
  const result = await buildVerdictResponse({
    state,
    verdict: 'PASS',
    notes: '',
    sessionId: 'sid-integration-r13',
    findings: [],
    unverifiableList: null,
    docAcceptance: null,
    observesDoc: false,
    insightOptions: { r13_violations: [{ lines: 480, message: 'R13 格式污染' }] },
    flowHome: receiptHome,
  })
  assert.equal(result.ok, true)
  assert.equal(result.verdict, 'PASS')
  assert.equal(result.insights.length, 1)
  assert.equal(result.insights[0].key, 'format_pollution')
  assert.match(result.qa_sheet, /R13/)
})

