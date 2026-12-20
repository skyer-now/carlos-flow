// gate 领域：flow_claim（从 gate.js 拆出，行为不变）。
// gate 领域：真实工具实现与原始契约。
import {
  audit,
  bindAuditVersion,
  readAuditState,
  ok,
  fail as baseFail,
  guideError,
  resolveRepoRoot,
  isStale,
  commitState,
  buildContractPrompt,
  MAX_DISPATCH,
} from './shared.js'
import { attachNext, nextForMessage } from '../friendly-guidance.js'
import { autoRuleDecision } from '../judge/rule-verdict.js'
import { requestDigest, userAuthorized, takeGrant, verifiedTurnTexts, directModeTrustsAgent } from '../user-grants.js'
import { attachConfirmRequest, isConfirmRelated } from './user-auth.js'
import { loadProjectSensitiveConfig } from '../protocol.js'
import { normalizeUnverifiable } from '../unverifiable.js'
// 文档卡（kind:'doc'）与绝对路径 scope 的项目根一致性（T7/T8）：规则本体在 card.js，唯一一份。
import {
  CARD_KINDS,
  cardTier,
  validateDocCardPaths,
  resolveAbsoluteScope,
  captureDocBaseline,
  verifyDocBaseline,
  docContentTokens,
} from '../card.js'
import { staleCardMessage } from './gate-helpers.js'

const fail = (message) => {
  const res = baseFail(message)
  const msg = message && typeof message === 'object' ? message.message : message
  return attachNext(res, nextForMessage(typeof msg === 'string' ? msg : ''))
}

const TOOLS = [
{
    name: 'flow_claim',
    description:
      '领取一次派发名额（executor 或 auditor）。返回四段合同 prompt，可直接作为子 Agent 的任务描述。' +
      '前置条件：必须有 flow_submit_requirement 留下的卡；卡过期（stale）或派发次数达到上限会直接报错。' +
      '每次 claim 都会消耗一次派发额度，重复 claim 前先想清楚是否必要。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
        role: {
          type: 'string',
          enum: ['executor', 'auditor'],
          description: '领取角色',
        },
      },
    },
    handler: async (args) => {
      try {
        // Phase 1-1: role 白名单校验（非法值必须报错，不得静默降级）
        const a = args || {}
        const rawRole =
          a.role === undefined || a.role === null || a.role === ''
            ? 'executor'
            : String(a.role)
        if (rawRole !== 'executor' && rawRole !== 'auditor') {
          return fail('非法 role：' + rawRole + '，必须是 executor 或 auditor')
        }
        const role = rawRole
        const sessionId = a.sessionId || 'unknown'
        const state = readAuditState(sessionId)

        if (!state.card) {
          return fail(
            guideError(
              state,
              '没有留痕（record），executor/auditor 不得开工。请先由主 Agent 调用 flow_submit_requirement 提交任务卡。',
            ),
          )
        }
        if (isStale(state)) {
          return fail(
            guideError(state, staleCardMessage(state)),
          )
        }
        if (state.dispatch_count >= MAX_DISPATCH) {
          return fail(
            guideError(
              state,
              '派发次数已达上限 ' + MAX_DISPATCH + '，停止派发并向用户汇报。',
            ),
          )
        }
        // 激活占位卡闸门：占位卡未补齐字段时不允许领取派发名额
        if (
          Array.isArray(state.activation_pending) &&
          state.activation_pending.length > 0
        ) {
          return fail(
            guideError(
              state,
              '激活占位卡尚未补齐（待补：' +
                state.activation_pending.join('、') +
                '）。请先补齐后重新调用 flow_submit_requirement，再来领取派发名额。',
            ),
          )
        }

        // 文档卡：领取前重新核对卡内路径 —— 授权（落卡）之后路径可能被换成链接 / 别名 / 硬链接，
        // 也可能卡本身被改成了非文档路径；kind:'doc' 只是自报，每次都要重新证明。
        if (state.card.kind === 'doc') {
          const docRoot = resolveRepoRoot(
            (state.card.env && state.card.env.project) || process.cwd(),
          )
          const docRecheck = validateDocCardPaths(state.card, docRoot)
          if (!docRecheck.ok) {
            audit('decision', sessionId, {
              kind: 'claim_denied',
              reason: '文档卡路径复核未通过',
              detail: docRecheck.reason,
            })
            return fail(
              guideError(
                state,
                '文档卡路径复核未通过，拒绝领取：' +
                  docRecheck.reason +
                  '。请修正后重新提交任务卡（flow_submit_requirement）。',
              ),
            )
          }
        }

        // Phase 1-1: 不在 claim 时增加 dispatch_count，改在 dispatch 时增加
        // claim 只标记已领取（state.claimed），不消耗派发额度。
        // 读-改-写放进短锁：上面刚做完整卡校验，这里用最新状态合并，
        // 避免把「校验时的快照」整体写回、回滚掉别人在间隙里写的字段。
        await commitState(sessionId, (latest) => {
          if (latest.card_ts !== state.card_ts || JSON.stringify(latest.card) !== JSON.stringify(state.card) ||
              !latest.card || isStale(latest) || latest.activation_pending?.length || latest.dispatch_count >= MAX_DISPATCH)
            throw new Error('领取前任务卡或门禁状态已变化，请重新核对状态')
          bindAuditVersion(sessionId, latest)
          latest.claimed = true
          latest.claimed_role = role
          latest.last_user_ts = Date.now()
          state.claimed = latest.claimed
          state.claimed_role = latest.claimed_role
        })

        audit('decision', sessionId, {
          kind: 'claimed',
          role,
          dispatch_count: state.dispatch_count,
        })

        const result = {
          ok: true,
          role,
          card: state.card,
          tier: state.tier,
          dispatch_count: state.dispatch_count,
          prompt: buildContractPrompt(role, state.card),
        }
        if (state.bypass === true) result.bypass = true
        return ok(result)
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  }
]

export { TOOLS }
