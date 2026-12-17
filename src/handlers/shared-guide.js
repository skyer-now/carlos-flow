// 引导模式（mode==='guide'）的人话报错翻译与占位卡补齐指引（从 shared.js 拆出，行为不变）。
import { auditRequests } from './shared-context.js'
import { asStringArray, fail } from './shared-projection.js'
import { friendlyGuidance } from '../friendly-guidance.js'

function guidanceSceneFor(msg) {
  const s = String(msg || '')
  if (/验证结果已过期|验证.*?(?:过期|STALE)|STALE.*验证|验证通过后代码又有改动/i.test(s)) return 'verify_stale'
  if (/占位卡尚未补齐|激活占位卡/.test(s)) return 'activation_pending'
  if (/审查者（auditor）处于只读审查模式|auditor.*只读/i.test(s)) return 'auditor_readonly'
  if (/两轴审查未齐|双轴|交叉复核未齐|审查轴未齐|两轴审计未齐|两轴.*未齐/.test(s)) return 'cross_review_pending'
  if (/没有留痕|record/i.test(s)) return 'no_card'
  if (/越界改动|超出.*scope|scope 授权范围|越界写入/.test(s)) return 'scope_violation'
  if (/敏感密钥凭据|受保护的宿主配置|项目自声明敏感名单|凭据类文件|敏感文件|密钥文件/.test(s)) return 'sensitive_file'
  if (/验证未通过|验证.*失败|验证.*不能记录\s*PASS/.test(s)) return 'verify_failed'
  return null
}

// ---- 向导模式（mode==='guide'）报错人话翻译 --------------------------------
//
// 目的：普通用户看不懂技术性门禁报错（STALE / 未 claim / 占位卡未补齐…），
// 在 guide 模式下把技术码翻译成「发生了什么 + 下一步该怎么做」的中文人话。
// pro 模式或未知 mode → 原样返回 technicalMsg，行为绝对不变（向后兼容守护）。
//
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

// 接入原则：最小侵入——只在**典型门禁拦截点**调用，不做大规模重构。
function guideError(state, technicalMsg) {
  const msg = String(technicalMsg)
  const scene = guidanceSceneFor(msg)
  if (!state || state.mode !== 'guide') {
    // 专业模式也给出统一三段提示，同时保留原始技术信息。
    if (scene) {
      // no_card 仍保留 fail() 的机制说明（已有回归依赖），其余场景由这里统一完成提示。
      if (scene !== 'no_card' && auditRequests.getStore()) auditRequests.getStore().guideTranslated = true
      return friendlyGuidance(scene, {
        mode: 'pro',
        technicalMessage: msg,
        missing: asStringArray(state && state.activation_pending),
      })
    }
    return technicalMsg
  }
  // 打了这个标记，fail() 就知道「已经是人话」，不再叠机制说明。
  if (auditRequests.getStore()) auditRequests.getStore().guideTranslated = true
  if (scene === 'activation_pending' && Array.isArray(state.activation_pending) && state.activation_pending.length > 0) {
    return {
      message:
        friendlyGuidance(scene, { mode: 'guide', missing: state.activation_pending }) +
        '\n\n' +
        activationCardGuide(state) +
        '\n（原始提示：' + msg + '）',
      recovery: {
        tool: 'flow_submit_requirement',
        missing: [...state.activation_pending],
        preservedCard: structuredClone(state.card || {}),
        requiresUserFacts: true,
        instructions: '保留已填字段；向用户澄清缺项，不生成授权、范围或验收事实；不得自动确认。',
      },
    }
  }
  if (scene) {
    return friendlyGuidance(scene, {
      mode: 'guide',
      missing: asStringArray(state.activation_pending),
    }) + '\n（原始提示：' + msg + '）'
  }
  // 按关键词映射到通俗解释 + 操作指引
  const translations = [
    {
      match: /没有留痕|record/,
      human:
        '还没有提交任务卡哦。请先让主 Agent 调用 flow_submit_requirement 提交一张任务卡，把要做的事写清楚，然后才能继续。',
    },
    {
      match: /stale|过期/i,
      human:
        '这张任务卡已经过期了（可能太久没动或者被新的卡替换了）。请重新提交一张新的任务卡（flow_submit_requirement），然后再继续操作。',
    },
    {
      match: /未\s*claim|领取派发名额/,
      human:
        '你还没有领取这次工作的「入场券」。请先调用 flow_claim 领取 executor 或 auditor 角色，领取成功后再派发。',
    },
    {
      match: /占位卡尚未补齐|激活占位卡/,
      human:
        '系统自动创建了一张待填写的任务卡，但还缺少一些必要信息（比如要改哪些文件、怎么算做完了、用什么命令验证）。请先补齐这些信息后重新提交（flow_submit_requirement），补齐后才能开始干活。',
    },
    {
      match: /派发次数已达上限/,
      human:
        '这个任务的派发次数已经用完了，不能再继续派发了。请向用户汇报当前进度，让用户决定是否需要重新开始。',
    },
    {
      match: /非法\s*role/,
      human:
        '角色名称不对哦，只能是 executor（执行者）或 auditor（审计员）这两种。请检查后重试。',
    },
    {
      match: /两轴审查未齐|双轴|交叉复核未齐/,
      human:
        '在宣布任务完成之前，需要先做两项独立审查（规范审查 + 验收审查）。请先调用 flow_audit_axes 派发审查，再由审查员分别提交结论（flow_audit_submit），交叉复核都通过后才能记 PASS。',
    },
    {
      match: /至少一轴\s*FAIL/,
      human:
        '审查发现了问题，有一项审查没通过。请先修复这些问题，重新跑验证和审查后再试。',
    },
    {
      match: /尚未执行验证|验证.*不能记录\s*PASS/,
      human:
        '还没有运行验证命令来确认改动是否正确。请先调用 flow_run_verify 跑通卡片里指定的验证命令，通过后再记录裁定。',
    },
    {
      match: /验证未通过/,
      human:
        '验证命令跑失败了，说明还有问题没解决。请先修复代码，让验证命令能通过（flow_run_verify），然后再记录裁定。',
    },
    {
      match: /越界改动/,
      human:
        '发现有些改动超出了任务卡允许的范围（改了不该改的文件）。请把多改的文件撤销掉，或者把它们加进任务卡的 scope 列表里重新提交。',
    },
    {
      match: /负对照|falsify/,
      human:
        '需要做一次「反向验证」来证明测试确实在起作用。请先调用 flow_falsify 做负对照，通过后再记录裁定。',
    },
    {
      match: /卡片未指定\s*verify/,
      human:
        '任务卡里没有写验证命令，没法确认改动对不对。请重新提交一张带 verify.cmd 的任务卡（flow_submit_requirement），这样才有办法验证。',
    },
  ]
  // 占位卡未补齐：优先给「可复制的补齐骨架」，而不是只说「还差三项」。
  if (
    Array.isArray(state.activation_pending) &&
    state.activation_pending.length > 0 &&
    /占位卡/.test(msg)
  ) {
    return {
      message: activationCardGuide(state) + '\n（原始提示：' + msg + '）',
      recovery: {
        tool: 'flow_submit_requirement',
        missing: [...state.activation_pending],
        preservedCard: structuredClone(state.card || {}),
        requiresUserFacts: true,
        instructions: '保留已填字段；向用户澄清缺项，不生成授权、范围或验收事实；不得自动确认。',
      },
    }
  }
  for (const t of translations) {
    if (t.match.test(msg)) {
      return t.human + '\n（原始提示：' + msg + '）'
    }
  }
  // 无匹配时仍给人话兜底
  return (
    '遇到一个问题：' +
    msg +
    '\n如果你不确定怎么处理，可以让主 Agent 帮你看看具体原因。'
  )
}




export { activationCardGuide, guideError }
