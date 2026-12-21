// 引导模式（mode==='guide'）的人话报错翻译与占位卡补齐指引（从 shared.js 拆出）。
// B11：报错文案统一收敛到 friendlyGuidance；本模块只保留占位卡补齐骨架与 recovery 结构。
import { auditRequests } from './shared-context.js'
import { asStringArray } from './shared-projection.js'
import { friendlyGuidance, guidanceSceneFor } from '../friendly-guidance.js'

// 激活占位卡的「补齐骨架」。
//
// 背景：智能触发只开一张占位卡（scope / acceptance / verify 全空），必须补齐才能开工。
// 旧提示只说「还差三项」，新手 Agent 仍不知道每一项该怎么填，于是在同一个报错上来回空转。
// 现在直接给出一份可复制的调用骨架：已填好的字段原样保留，缺的项用尖括号占位。
// 只在 guide 模式 + 占位卡未补齐时输出，pro 模式零影响。
function activationCardGuide(state) {
  const pending = asStringArray(state && state.activation_pending)
  const card =
    state && state.card && typeof state.card === 'object' ? state.card : {}
  const kept = (v) =>
    Array.isArray(v) ? v.map((x) => String(x)).filter((s) => s.trim()) : []
  const goal =
    typeof card.goal === 'string' && card.goal.trim()
      ? card.goal.trim()
      : '<一句话目标>'
  const quote =
    typeof card.quote === 'string' && card.quote.trim()
      ? card.quote.trim()
      : '<用户原话摘录>'
  const scope = kept(card.scope)
  const acceptance = kept(card.acceptance)
  const verifyCmd =
    card.verify && typeof card.verify.cmd === 'string'
      ? card.verify.cmd.trim()
      : ''
  const skeleton = {
    goal,
    quote,
    scope: scope.length ? scope : ['<要改的文件，仓库根相对路径，可写多个>'],
    acceptance: acceptance.length
      ? acceptance
      : ['<怎么算做完：一条可判定的验收标准>'],
    verify: { cmd: verifyCmd || '<能真正跑起来的验证命令，例如 npm test>' },
    confirmed: false,
  }
  const missing = pending.length ? pending : ['scope', 'acceptance', 'verify']
  return [
    '这张卡还差 ' +
      missing.length +
      ' 项才能开工：' +
      missing.join(' / ') +
      '。',
    '把下面骨架里尖括号的内容换成真实的，再调用一次 flow_submit_requirement 就行（已经填好的字段原样保留）：',
    'flow_submit_requirement(' + JSON.stringify(skeleton, null, 2) + ')',
    '补齐之后才能 flow_claim / flow_dispatch；不需要重新开卡。',
  ].join('\n')
}

// 所有错误层（这里 / ui/narrator.translateGateError / dispatch.formatError）
// 统一转调 friendlyGuidance；本模块只处理占位卡 recovery 附加结构。
function guideError(state, technicalMsg) {
  const msg = String(technicalMsg)
  const mode = state && state.mode === 'guide' ? 'guide' : 'pro'
  const scene = guidanceSceneFor(msg)
  const pending = asStringArray(state && state.activation_pending)
  if (!scene) {
    if (mode !== 'guide') return technicalMsg
    if (auditRequests.getStore()) auditRequests.getStore().guideTranslated = true
    return friendlyGuidance('general_error', { mode: 'guide', technicalMessage: msg }) + '\n（原始提示：' + msg + '）'
  }
  if (auditRequests.getStore()) auditRequests.getStore().guideTranslated = true
  if (mode !== 'guide') {
    return friendlyGuidance(scene, {
      mode: 'pro',
      technicalMessage: msg,
      missing: pending,
    })
  }
  if (scene === 'activation_pending' && pending.length > 0) {
    return {
      message:
        friendlyGuidance(scene, { mode: 'guide', missing: pending }) +
        '\n\n' +
        activationCardGuide(state) +
        '\n（原始提示：' + msg + '）',
      recovery: {
        tool: 'flow_submit_requirement',
        missing: [...pending],
        preservedCard: structuredClone(state.card || {}),
        requiresUserFacts: true,
        instructions: '保留已填字段；向用户澄清缺项，不生成授权、范围或验收事实；不得自动确认。',
      },
    }
  }
  return friendlyGuidance(scene, { mode: 'guide', missing: pending }) + '\n（原始提示：' + msg + '）'
}

export { activationCardGuide, guideError }
