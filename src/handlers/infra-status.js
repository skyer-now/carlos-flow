// infra 领域：真实工具实现与原始契约。
import { requestDigest, userAuthorized } from '../user-grants.js'
import { getRuntimeInsights, hostForInsights } from '../insights-runtime.js'
import { renderInsightsForHost, renderInsightsCardOps } from '../../ui/insights-renderer.js'
import { FLOW_CARD_HINT, MODE_LABELS, attachFlowCard, buildModeCard, modeLabel, normalizeMode } from '../flow-cards.js'
import { resolveLocale, tr } from '../i18n.js'
import { realTargetPath, pathKey } from '../card.js'
import {
  audit,
  bindAuditVersion,
  readAuditState,
  archiveCardAudit,
  ok,
  fail,
  asStringArray,
  resolveRepoRoot,
  dispatchDirInsideProject,
  verifyPassed,
  verifyState,
  collectAxisWarnings,
  evidenceIdentity,
  introducedChanges,
  spawnSync,
  readFileSync,
  PROTOCOL,
  validateCard,
  validateNewFiles,
  riskTier,
  deriveWizardStatus,
  storageOverview,
  loadState,
  saveState,
  defaultState,
  writeUserMessage,
  gitHead,
  isStale,
  detectProjectTestCommand,
  calculateTaskReceipt,
  withStateLock,
  commitState,
  completedCardEligibility,
  observeDocAcceptance,
  switchCardCas,
  freshCardState,
  nextCardTs,
  FLOW_HOME,
  readManifest,
  saveAgentResult,
  snapshotIdentity,
  enforceScope,
  MAX_DISPATCH,
  path,
} from './shared.js'

// CF-06：只读环境信息（不写入状态、不联网）：供 flow_status 暴露插件版本与 Git 可用性。
function readPluginVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || null
  } catch {
    return null
  }
}
let gitEnvCache = { key: null, at: 0, value: null }
function readReadOnlyEnvironment() {
  const pathKey = String(process.env.PATH || process.env.Path || '')
  const cacheKey = `${process.platform}|${process.arch}|${pathKey}`
  const now = Date.now()
  if (gitEnvCache.key !== cacheKey || now - gitEnvCache.at > 30000) {
    let git
    try {
      const r = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 3000 })
      if (!r.error && r.status === 0) {
        git = { available: true, version: String(r.stdout || '').trim() || null, reason: null, errorCode: null }
      } else {
        const errorCode = r.error?.code || null
        const gitMissing = errorCode === 'ENOENT'
        git = { available: false, version: null, reason: gitMissing ? 'git_not_found' : 'git_unavailable', errorCode }
      }
    } catch (e) {
      git = { available: false, version: null, reason: 'git_unavailable', errorCode: e?.code || null }
    }
    gitEnvCache = { key: cacheKey, at: now, value: { node: process.version, platform: process.platform, arch: process.arch, git } }
  }
  return { ...gitEnvCache.value, git: { ...gitEnvCache.value.git } }
}

const TOOLS = [
{
    name: 'flow_protocol',
    description:
      '读取 Carlos 工作流协议全文（路由档位 T0/T1/T2、四段合同、报告规格、错误分层、状态字段、审计事件类型、免检触发词、任务卡模板）。' +
      '当你不确定该走哪一档、任务卡该怎么写、executor/auditor 报告格式或门禁规则时，先调用本工具拿到权威定义，不要凭记忆猜。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    handler: async () => ok({ protocol: PROTOCOL }),
  },
{
    name: 'flow_mode',
    description: '切换工作流模式：pro（专业）/ guide（向导）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        mode: { type: 'string', enum: ['pro', 'guide'] },
        reason: { type: 'string' },
      },
      required: ['mode'],
    },
    handler: async (args, context) => {
      const { sessionId, mode, reason } = args
      const locale = resolveLocale(args)
      const sid = sessionId || 'unknown'
      let nextMode = mode
      let previousMode = null
      await commitState(sid, (latest) => {
        bindAuditVersion(sid, latest)
        previousMode = normalizeMode(latest.mode)
        latest.mode = mode
        latest.mode_ts = Date.now()
        nextMode = latest.mode
      })
      audit('decision', sid, {
        kind: 'mode_on',
        mode: mode,
        from_mode: previousMode,
        reason: reason,
        source: 'flow_mode_tool',
      })
      return ok(attachFlowCard({
        mode: nextMode,
        mode_label: modeLabel(nextMode, { locale }),
        mode_switched: previousMode !== normalizeMode(nextMode),
      }, hostForInsights(context, sid) === 'cindy' ? buildModeCard(nextMode, { from: previousMode, locale }) : null))
    },
  },
{
    name: 'flow_stats',
    description:
      '存储与运行态统计（**只读**）：各会话占用 Top N、备份去重率、审计日志按日增长、' +
      '陈旧会话清单（含最近活跃时间与是否终态）。清理/归档前先用它看清楚「现在占了多少、谁占的、删了会不会影响回溯」，' +
      '不要凭感觉删目录。不会修改任何文件。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: '返回多少个会话/多少天（默认 10，最大 50）',
        },
        inactiveDays: {
          type: 'integer',
          description: '判定「陈旧会话」的天数阈值（默认 7）',
        },
      },
    },
    handler: async (args) => {
      try {
        const a = args || {}
        const limit = Math.min(50, Math.max(1, Number(a.limit) || 10))
        const inactiveDays = Math.max(1, Number(a.inactiveDays) || 7)

        // 口径统一在 src/storage.js（度量和清理必须用同一份，否则「统计说 4MB、
        // 清理删了 6MB」这类对不上账的情况迟早发生）。
        const o = storageOverview({ limit, inactiveDays })

        return ok({
          ok: true,
          home: FLOW_HOME,
          generated_at: new Date().toISOString(),
          total: {
            bytes: o.totalBytes,
            sessions: o.summaries.length,
            backup_bytes: o.backupBytes,
            backup_share:
              o.totalBytes > 0
                ? Number((o.backupBytes / o.totalBytes).toFixed(3))
                : 0,
          },
          sessions_top: o.top,
          backup_top: o.backupTop,
          backup: o.dedup,
          audit: {
            total_bytes: o.auditBytes,
            days: o.auditDays.length,
            recent_days: o.auditDays.slice(0, limit),
            note: '单文件上限由 CARLOS_FLOW_AUDIT_MAX_BYTES 控制（默认 8MB），超出后滚动为 <date>.N.jsonl。',
          },
          trigger_state: o.triggerUsage,
          reports: o.reportUsage,
          stale: {
            threshold_days: inactiveDays,
            count: o.staleCandidates.length,
            terminal_count: o.terminal.length,
            samples: o.staleCandidates.slice(0, limit),
            note: 'verdict 非 null 的会话属终态，可安全归档；没有结论的会话请先确认没有在跑的派发。',
          },
          advice:
            o.staleCandidates.length > 0
              ? '存在陈旧会话：' +
                o.terminal.length +
                ' 个已是终态（可归档），其余 ' +
                (o.staleCandidates.length - o.terminal.length) +
                ' 个仍有未完成状态，建议先看 flow_status 再决定。' +
                '归档用 `carlos-flow prune --apply`（移动，不删除；审计目录永不参与）；单会话占用看 backup_top。'
              : '没有超过阈值的陈旧会话。',
        })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
{
    name: 'flow_status',
    description:
      '查询当前会话的门禁状态：是否有任务卡、风险档、已派发次数/上限、裁定结果、是否过期、是否处于免检模式、卡片内容与时间戳。' +
      '在汇报进度、判断能否继续派发、或确认任务是否真的收尾时调用。',
    inputSchema: {
      type: 'object',
      properties: {
        includeSnapshots: { type: 'boolean', default: false },
        sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
        detail: {
          type: 'string',
          enum: ['summary', 'full'],
          description: '状态详细程度：summary（默认，紧凑摘要，保留全部判据），full（完整任务卡/审查证据/流水）',
        },
        fields: {
          type: 'array',
          items: { type: 'string' },
          description: '可选字段投影列表（如 ["ok", "sessionId", "verdict", "verify_passed"]），只返回必要属性',
        },
      },
    },
    handler: async (args, context, runtime) => {
      try {
        const a = args || {}
        const locale = resolveLocale(a)
        const explicitSid = typeof a.sessionId === 'string' ? a.sessionId.trim() : ''
        const hostSid = context && typeof context.session_id === 'string' ? context.session_id.trim() : ''
        const sessionId = explicitSid || hostSid || 'unknown'
        const sessionBound = sessionId !== 'unknown'
        const sessionSource = !sessionBound ? 'none' : (hostSid && sessionId === hostSid ? 'host' : 'argument')
        // 读操作允许不带 sessionId，但必须说清楚「你看到的是共享的 unknown 会话」，
        // 否则用户会以为那张卡是自己的（2026-12 实测：看到别的项目的 v2.html 卡片）。
        const sessionWarning = sessionBound
          ? null
          : '未提供会话 ID 且宿主未注入可信会话，本次查询落到共享的 unknown 会话；请传入当前会话的 sessionId（宿主托管时由宿主自动绑定）。'
        let state = loadState(sessionId)
        const sampledIdentity = evidenceIdentity(state)
        let verification = await verifyState(state, runtime)
        const latest = loadState(sessionId)
        if (evidenceIdentity(latest) !== sampledIdentity) {
          verification = { state: 'fail', fingerprint: 'unavailable' }
        }
        state = latest
        // 文档卡：锁外只读采样「当前」文档内容/基线/越界，并在内部用完整 doc 证据身份 CAS 重读；
        // 非文档卡为 null，行为不变。旧 doc_acceptance 只是 PASS 时刻的自报快照，不参与「已验收」判定。
        const docObservation = await observeDocAcceptance(sessionId, state)
        const warns = collectAxisWarnings(state)
        const verificationPassed = verification.fingerprint === 'unavailable' && verification.state === 'fail' ? false : verifyPassed(state)
        const taskStale = isStale(state)

        const result = {
          sessionId,
          session_bound: sessionBound,
          session_source: sessionSource,
          warning_code: sessionBound ? null : 'SESSION_ID_MISSING',
          session_warning: sessionWarning,
          plugin_version: readPluginVersion(),
          environment: readReadOnlyEnvironment(),
          has_card: !!state.card,
          tier: state.tier,
          mode: normalizeMode(state.mode),
          mode_label: modeLabel(state.mode, { locale }),
          mode_ts: state.mode_ts || 0,
          dispatch_count: state.dispatch_count,
          max_dispatch: MAX_DISPATCH,
          verdict: state.verdict,
          // 本条裁定是谁落的（"auditor" | "executor" | null）。
          // 与 claimed_role 不同：后者是「会话最近 claim 的角色」，可能已过期；
          // 这个字段直接回答「这条 PASS 是谁落的」。
          verdict_role:
            state.verdict_role === undefined ? null : state.verdict_role,
          verified: !!state.verdict,
          // verify_passed：真实验证是否通过（last_verify.ok===true 且命令与当前卡片一致）。
          // 注意 verified 只表示「是否已有裁定」，不代表验证通过——两者语义不同，不可混用。
          verify_passed: verificationPassed,
          // 四态验证状态：not_run / fail / stale / pass。
          // stale = 验证通过后代码被改过 —— 不阻断（fail-open），但必须如实告知。
          verify_state: verification.state,
          wizard: deriveWizardStatus(state, {
            verify_state: verification.state,
            verify_passed: verificationPassed,
            fingerprint_available: typeof verification.fingerprint === 'string' && /^[a-f0-9]{64}$/i.test(verification.fingerprint),
            task_stale: taskStale,
            sampled_at: Date.now(),
            ...(docObservation ? { doc: docObservation } : {}),
          }),
          completed_ok: state.completed_ok === true,
          audit_pending: state.audit_pending || null,
          audit_history_pending: state.audit_history_pending || [],
          stale: taskStale,
          bypass: !!state.bypass,
          card: state.card,
          card_ts: state.card_ts,
          activation_pending: Array.isArray(state.activation_pending)
            ? state.activation_pending
            : [],
          // 调研/方案互审（v3.1）：与 T2 交叉复核无关，只用于“回答前是否已复核”。
          advisory: (await import('../advisory.js')).summarizeAdvisory(state.advisory),
          // 交叉复核审查证据：主 Agent 落 PASS 前可读它确认两轴状态与 card_ts 绑定。
          // axes_ready = 两轴都有结论且 card_ts 与当前卡一致且无轴 FAIL。
          audit_axes: state.audit_axes,
          audit_axes_ts: state.audit_axes_ts,
          audit_batch: state.audit_batch || null,
          axes_ready: (() => {
            const ax = state.audit_axes
            const axisOk = (x) =>
              ax && ax[x] && ax[x].verdict && ax[x].card_ts === state.card_ts
            return (
              axisOk('standards') &&
              axisOk('spec') &&
              ax.standards.verdict !== 'FAIL' &&
              ax.spec.verdict !== 'FAIL'
            )
          })(),
          // WARN 汇总（与 flow_verdict 同一份派生口径）：只读镜像，供事后复查。
          warn_count: warns.length,
        }
        if (docObservation) {
          // 文档卡：verify_state 仍是原四态、verify_passed 仍只表示真实验证（文档卡没跑 verify / falsify，恒为 false/not_run）；
          // 「代码检查不适用」与「文档内容验收的当前状态」单独表达，二者不混用。
          result.code_checks = 'not_applicable'
          result.document_acceptance = docObservation.status
          result.doc_observation = docObservation
        }
        if (a.includeSnapshots === true) {
          result.snapshot_identity = snapshotIdentity(
            sessionId,
            state.dispatch_baseline,
          )
        }
        if (warns.length) result.warn_findings = warns
        // status 只读：完整证据计数与过滤后的 Top2 分开；绝不签发、消费或 markShown。
        const projection = getRuntimeInsights(state, { sessionId })
        result.insights_count = projection.all.length
        if (a.detail === 'full') {
          result.insights = projection.visible
          result.insights_text = renderInsightsForHost(projection.visible, { host: hostForInsights(context, sessionId) })
          if (result.insights_text && result.insights_text.includes('```cindy-ui')) {
            result.cindy_ui_card = result.insights_text
            result.cindy_ui_structured = renderInsightsCardOps(projection.visible)
            result.card_hint = FLOW_CARD_HINT
          }
        }
        if (projection.diagnostics.length) {
          result.insights_evidence_state = projection.evidenceState
          result.insights_diagnostics = projection.diagnostics
        }
        if (state.card && !state.verdict) result.unreviewed = true
        if (state.verdict) {
          result.receipt = calculateTaskReceipt(state)
        }

        const wantFull = a.detail === 'full'
        if (!wantFull) {
          if (result.card) {
            result.card = {
              goal: result.card.goal,
              scope_count: Array.isArray(result.card.scope) ? result.card.scope.length : 0,
              acceptance_count: Array.isArray(result.card.acceptance) ? result.card.acceptance.length : 0,
              ...(result.card.kind ? { kind: result.card.kind } : {}),
              has_verify: Boolean(result.card.verify && result.card.verify.cmd),
              confirmed: Boolean(result.card.confirmed),
              ...(result.card.new_files ? { new_files: result.card.new_files } : {}),
              ...(result.card.new_files_reasons ? { new_files_reasons: result.card.new_files_reasons } : {}),
            }
            result.card_is_summary = true
          }
          result.audit_history_pending_count = Array.isArray(state.audit_history_pending)
            ? state.audit_history_pending.length
            : 0
          delete result.audit_history_pending
          const ax = state.audit_axes
          const axisBrief = (x) =>
            x && typeof x === 'object'
              ? {
                  verdict: x.verdict,
                  card_ts: x.card_ts,
                  findings_count: Array.isArray(x.findings) ? x.findings.length : 0,
                  has_evidence: typeof x.evidence === 'string' && x.evidence.trim() !== '',
                }
              : null
          result.audit_axes = ax
            ? { standards: axisBrief(ax.standards), spec: axisBrief(ax.spec) }
            : null
          result.audit_axes_is_summary = true
          if (Array.isArray(result.warn_findings)) {
            result.warn_findings = result.warn_findings.map((f) =>
              typeof f === 'string' && f.length > 100 ? f.slice(0, 97) + '...' : f,
            )
          }
        }

        const projectFields = Array.isArray(a.fields) && a.fields.length > 0 ? a.fields : null
        return ok(result, { fields: projectFields })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  }
]

export { TOOLS }
