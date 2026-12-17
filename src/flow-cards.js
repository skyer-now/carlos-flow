// 主流程结构化卡片：任务卡、自动激活与模式切换的统一 cindy-ui 回执。
//
// 边界：
// 1. 只生成纯文本/JSON 卡片，不调用宿主、不注册监听、不发送消息；
// 2. 返回 cindy_ui_card（可原样放进回复的 cindy-ui 代码块）、cindy_ui_structured（结构化操作）
//    与 card_hint（展示要求），不新增插件权限；
// 3. 按钮只带宿主原生 send 指令，由用户点击后触发；不代点、不自动发送。

export const FLOW_CARD_HINT =
  '工具回执含 cindy_ui_card 时，必须在最终回复中原样展示该 cindy-ui 代码块（保留全部按钮与 send 指令），不得改写成纯文字、省略或改动按钮；按钮由宿主原生发送，不要代点。'

export const MODE_LABELS = Object.freeze({ pro: '专业模式', guide: '小白模式' })

export const QUICK_SEND = Object.freeze({
  fillTask: '请补齐当前 Carlos 任务卡：补全 scope、acceptance 与 verify.cmd，保持原目标与已填内容不变。',
  status: '请查看当前 Carlos 任务卡状态和证据，按当前状态继续。',
  switchGuide: '开启小白模式',
  switchPro: '切回专业模式',
})

export function normalizeMode(mode) {
  return mode === 'guide' ? 'guide' : 'pro'
}

export function modeLabel(mode) {
  return MODE_LABELS[normalizeMode(mode)]
}

function cleanText(value, max = 240) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

function canUseButton(action) {
  return action && typeof action.label === 'string' && action.label.trim() &&
    typeof action.send === 'string' && action.send.trim() &&
    action.label.length <= 80 && action.send.length <= 16000
}

/**
 * 把标题、正文与按钮组装成标准 cindy-ui 卡片回执字段。
 * 只使用 create 操作；根节点在前，子节点通过 parent 引用。
 */
export function buildFlowCard({ title, body, actions = [] } = {}) {
  const safeTitle = cleanText(title, 80)
  const safeBody = cleanText(body, 800)
  if (!safeTitle) return null
  const ops = [{ version: 1, seq: 1, op: 'create', id: 'carlos_card_root', kind: 'stack' }]
  let seq = 2
  ops.push({
    seq: seq++,
    op: 'create',
    id: 'carlos_card_title',
    kind: 'heading',
    parent: 'carlos_card_root',
    props: { text: safeTitle },
  })
  if (safeBody) {
    ops.push({
      seq: seq++,
      op: 'create',
      id: 'carlos_card_body',
      kind: 'markdown',
      parent: 'carlos_card_root',
      props: { text: safeBody },
    })
  }
  const buttons = (Array.isArray(actions) ? actions : []).filter(canUseButton).slice(0, 4)
  if (buttons.length) {
    ops.push({
      seq: seq++,
      op: 'create',
      id: 'carlos_card_actions',
      kind: 'row',
      parent: 'carlos_card_root',
    })
    buttons.forEach((action, index) => {
      ops.push({
        seq: seq++,
        op: 'create',
        id: 'carlos_card_btn_' + (index + 1),
        kind: 'button',
        parent: 'carlos_card_actions',
        props: { label: cleanText(action.label, 80), send: String(action.send) },
      })
    })
  }
  return {
    cindy_ui_card: '```cindy-ui\n' + ops.map((op) => JSON.stringify(op)).join('\n') + '\n```',
    cindy_ui_structured: ops,
    card_hint: FLOW_CARD_HINT,
  }
}

function modeSwitchAction(mode) {
  return normalizeMode(mode) === 'guide'
    ? { label: '🛠️ 切回专业模式', send: QUICK_SEND.switchPro }
    : { label: '🌱 开启小白模式', send: QUICK_SEND.switchGuide }
}

export function buildTaskCard(card, options = {}) {
  if (!card || typeof card !== 'object') return null
  const mode = normalizeMode(options.mode)
  const pending = Array.isArray(options.pendingFields) ? options.pendingFields.filter(Boolean) : []
  const scopeCount = Array.isArray(card.scope) ? card.scope.length : 0
  const newCount = Array.isArray(card.new_files) ? card.new_files.length : 0
  const acceptanceCount = Array.isArray(card.acceptance) ? card.acceptance.length : 0
  const lines = [
    `**目标**：${cleanText(card.goal, 160) || '（未填写）'}`,
    `**范围**：${scopeCount} 个文件${newCount ? `（另授权新建 ${newCount} 个）` : ''}`,
    `**验收**：${acceptanceCount} 项`,
    pending.length ? `**待补项**：${pending.join(' / ')}` : '**状态**：字段已齐全，可继续领取与派发',
  ]
  if (options.tier) lines.push(`**风险档位**：${cleanText(options.tier, 40)}`)
  if (options.nextStep) lines.push(`**提醒**：${cleanText(options.nextStep, 240)}`)
  lines.push(`**当前模式**：${modeLabel(mode)}`)
  const actions = [
    ...(pending.length ? [{ label: '🧩 补齐任务卡', send: QUICK_SEND.fillTask }] : []),
    { label: '📋 查看门禁状态', send: QUICK_SEND.status },
    modeSwitchAction(mode),
  ]
  return buildFlowCard({
    title: pending.length ? '任务卡待补齐' : '任务卡已登记',
    body: lines.join('\n'),
    actions,
  })
}

export function buildActivationCard(info = {}) {
  const mode = normalizeMode(info.mode)
  const pending = Array.isArray(info.pendingFields) ? info.pendingFields.filter(Boolean) : []
  const lines = [
    `已自动登记占位卡「${cleanText(info.goal, 160) || '工程开发任务'}」。`,
    `**待补项**：${pending.length ? pending.join(' / ') : '请查看当前状态'}`,
    `**当前模式**：${modeLabel(mode)}`,
    '补齐后按任务卡范围继续；不会覆盖已有证据或重复验证。',
  ]
  return buildFlowCard({
    title: 'Carlos 已自动激活',
    body: lines.join('\n'),
    actions: [
      { label: '🧩 补齐任务卡', send: QUICK_SEND.fillTask },
      { label: '📋 查看门禁状态', send: QUICK_SEND.status },
      modeSwitchAction(mode),
    ],
  })
}

export function buildModeCard(mode, options = {}) {
  const next = normalizeMode(mode)
  const from = options.from ? normalizeMode(options.from) : null
  const switched = from !== null && from !== next
  const body = next === 'guide'
    ? '小白模式会用通俗说明与修复指令；门禁、证据与真实验证要求不变。'
    : '专业模式会使用规范工程术语与治理建议；门禁、证据与真实验证要求不变。'
  return buildFlowCard({
    title: switched ? `已切换到${modeLabel(next)}` : `当前模式：${modeLabel(next)}`,
    body,
    actions: [
      next === 'guide'
        ? { label: '🛠️ 切回专业模式', send: QUICK_SEND.switchPro }
        : { label: '🌱 开启小白模式', send: QUICK_SEND.switchGuide },
      { label: '📋 查看门禁状态', send: QUICK_SEND.status },
    ],
  })
}

/** 把卡片字段合入现有回执对象；没有卡片时原样返回。 */
export function attachFlowCard(payload, fields) {
  if (!fields || typeof fields !== 'object') return payload
  return { ...payload, ...fields }
}
