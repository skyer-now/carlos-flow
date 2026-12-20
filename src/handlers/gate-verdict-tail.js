// gate-verdict 的两段收尾逻辑（从 gate-verdict.js 拆出，行为不变）。
import { collectAxisWarnings, isStale, loadState, observeDocAcceptance, generateQASheet, FLOW_HOME } from './shared.js'
import { issueRuntimeInsights } from '../insights-runtime.js'
import { FLOW_CARD_HINT } from '../flow-cards.js'
import { collectAssertionWarnings } from '../assertion-guard.js'

async function postVerdictSideEffects(state, verdict) {
  // 裁定落盘后任务结束：清掉工作区运行标记，允许后续受控清理。
  {
    const env = state.card && state.card.env ? state.card.env : null
    const taskId = env && (env.worktree_task_id || (env.worktree && env.worktree.task_id))
    if (taskId) {
      try {
        const { clearTaskRunning } = await import('../worktree.js')
        clearTaskRunning(taskId, { flowHome: FLOW_HOME })
      } catch {}
    }
  }
  if (verdict === 'PASS' && state.card && state.card.quote) {
    try {
      const { LearnedRulesManager } = await import('../trigger.js')
      LearnedRulesManager.recordPositiveFeedback(state.card.quote)
    } catch {}
  }
}

async function buildVerdictResponse({ state, verdict, notes, sessionId, findings, unverifiableList, docAcceptance, observesDoc, insightOptions = {}, flowHome = FLOW_HOME, host = 'unknown' }) {
  const warns = collectAxisWarnings(state)
  const result = {
    ok: true,
    verdict,
    completed_ok: state.completed_ok,
    notes,
    verdict_role: state.verdict_role,
    // WARN 汇总：两轴里判 WARN（坏味道等 judgement call）的结论。
    // 以前 WARN 只躺在 state.audit_axes 里，主 Agent 不主动读就看不到，
    // 「带坏味道通过」在汇报里等于被吞掉 —— 现在随裁定一起返回。
    warn_count: warns.length,
  }
  if (warns.length) result.warn_findings = warns
  if (verdict === 'PASS' && unverifiableList && unverifiableList.length) {
    result.unverifiable_count = unverifiableList.length
    result.unverifiable = unverifiableList
  }
  if (findings.length) result.findings = findings
  let assertionGuard = null
  try {
    assertionGuard = collectAssertionWarnings({
      sessionId,
      state,
      cwd: (state.card && state.card.env && state.card.env.project) || process.cwd(),
      flowHome,
    })
  } catch { assertionGuard = null }
  if (assertionGuard && assertionGuard.warnings.length) {
    result.assertion_warnings = assertionGuard.warnings
    if (assertionGuard.unverifiable) result.assertion_unverifiable = assertionGuard.unverifiable
  }
  if (docAcceptance && state.completed_ok) {
    result.code_checks = 'not_applicable'
    result.doc_acceptance = docAcceptance
  }
  const projection = issueRuntimeInsights(state, { sessionId, insightOptions, flowHome, host })
  const insightList = projection.visible
  if (projection.diagnostics.length) {
    result.insights_evidence_state = projection.evidenceState
    result.insights_diagnostics = projection.diagnostics
  }
  if (insightList.length) {
    result.insights = insightList
    result.insights_card = projection.text
    result.insights_delivery = 'issued'
    result.insights_display_verified = false
    result.insights_click_verified = false
    result.insights_boundary = projection.boundary
    if (projection.structured && projection.structured.length) {
      result.cindy_ui_card = projection.text
      result.cindy_ui_structured = projection.structured
      result.card_hint = FLOW_CARD_HINT
    }
  }
  if (verdict === 'PASS') {
    const qaOptions = { stale: isStale(state) }
    if (state.card && state.card.kind === 'doc') {
      // 文档卡：QA 不能把 PASS 时刻的 doc_acceptance 旧采样当作「当前」。
      // 这里在锁外对刚落盘的状态做一次只读的现场采样（observeDocAcceptance 内部再做证据身份 CAS，
      // 期间状态变了就整体降级为 unknown，不影响已记录的历史裁定）；没有本次观察则 QA 不得出当前 PASS。
      let docObservation = null
      try {
        docObservation = await observeDocAcceptance(sessionId, loadState(sessionId))
      } catch { docObservation = null }
      qaOptions.docAcceptance = state.doc_acceptance
      qaOptions.doc = docObservation
    }
    qaOptions.insights = insightList
    result.qa_sheet = generateQASheet(state, notes, qaOptions)
  }
  return result
}

export { postVerdictSideEffects, buildVerdictResponse }
