// 主流程结构化卡片：任务卡、自动激活与模式切换的统一 cindy-ui 回执。
//
// 边界：
// 1. 只生成纯文本/JSON 卡片，不调用宿主、不注册监听、不发送消息；
// 2. 返回 cindy_ui_card（可原样放进回复的 cindy-ui 代码块）、cindy_ui_structured（结构化操作）
//    与 card_hint（展示要求），不新增插件权限；
// 3. 按钮只带宿主原生 send 指令，由用户点击后触发；不代点、不自动发送。
import { resolveLocale, tr } from './i18n.js'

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

/** 按语言取卡片展示要求；默认中文与 FLOW_CARD_HINT 完全一致。 */
export function cardDisplayHint(options = {}, state = {}) {
  return tr(resolveLocale(options, state), 'cards.display_hint', FLOW_CARD_HINT)
}

export function modeLabel(mode, options = {}) {
  const normalized = normalizeMode(mode)
  return tr(resolveLocale(options), normalized === 'guide' ? 'cards.mode_label.guide' : 'cards.mode_label.pro', MODE_LABELS[normalized])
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
export function buildFlowCard({ title, body, actions = [], cardHint = FLOW_CARD_HINT } = {}) {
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
    card_hint: cardHint,
  }
}

function quickActions(locale) {
  const T = (key, fallback) => tr(locale, key, fallback)
  return {
    fillTask: { label: T('cards.buttons.fill_task', '🧩 补齐任务卡'), send: T('cards.quick.fill_task', QUICK_SEND.fillTask) },
    status: { label: T('cards.buttons.status', '📋 查看门禁状态'), send: T('cards.quick.status', QUICK_SEND.status) },
    switchGuide: { label: T('cards.buttons.switch_guide', '🌱 开启小白模式'), send: T('cards.quick.switch_guide', QUICK_SEND.switchGuide) },
    switchPro: { label: T('cards.buttons.switch_pro', '🛠️ 切回专业模式'), send: T('cards.quick.switch_pro', QUICK_SEND.switchPro) },
  }
}

function modeSwitchAction(mode, locale) {
  const actions = quickActions(locale)
  return normalizeMode(mode) === 'guide' ? actions.switchPro : actions.switchGuide
}

export function buildTaskCard(card, options = {}) {
  if (!card || typeof card !== 'object') return null
  const locale = resolveLocale(options)
  const T = (key, fallback, vars) => tr(locale, key, fallback, vars)
  const mode = normalizeMode(options.mode)
  const pending = Array.isArray(options.pendingFields) ? options.pendingFields.filter(Boolean) : []
  const scopeCount = Array.isArray(card.scope) ? card.scope.length : 0
  const newCount = Array.isArray(card.new_files) ? card.new_files.length : 0
  const acceptanceCount = Array.isArray(card.acceptance) ? card.acceptance.length : 0
  const goal = cleanText(card.goal, 160) || T('cards.task.unknown_goal', '（未填写）')
  const newSuffix = newCount
    ? T('cards.task.new_files_suffix', `（另授权新建 ${newCount} 个）`, { count: newCount })
    : ''
  const lines = [
    T('cards.task.goal', `**目标**：${goal}`, { goal }),
    T('cards.task.scope', `**范围**：${scopeCount} 个文件${newSuffix}`, { count: scopeCount, new_files: newSuffix }),
    T('cards.task.acceptance', `**验收**：${acceptanceCount} 项`, { count: acceptanceCount }),
    pending.length
      ? T('cards.task.pending', `**待补项**：${pending.join(' / ')}`, { fields: pending.join(' / ') })
      : T('cards.task.ready', '**状态**：字段已齐全，可继续领取与派发'),
  ]
  if (options.tier) lines.push(T('cards.task.tier', `**风险档位**：${cleanText(options.tier, 40)}`, { tier: cleanText(options.tier, 40) }))
  if (options.nextStep) lines.push(T('cards.task.next_step', `**提醒**：${cleanText(options.nextStep, 240)}`, { step: cleanText(options.nextStep, 240) }))
  lines.push(T('cards.task.mode', `**当前模式**：${modeLabel(mode, { locale })}`, { mode: modeLabel(mode, { locale }) }))
  const actions = quickActions(locale)
  const buttons = [
    ...(pending.length ? [actions.fillTask] : []),
    actions.status,
    modeSwitchAction(mode, locale),
  ]
  return buildFlowCard({
    title: pending.length ? T('cards.task.title_pending', '任务卡待补齐') : T('cards.task.title_ready', '任务卡已登记'),
    body: lines.join('\n'),
    actions: buttons,
    cardHint: cardDisplayHint({ locale }),
  })
}

export function buildActivationCard(info = {}) {
  const locale = resolveLocale(info)
  const T = (key, fallback, vars) => tr(locale, key, fallback, vars)
  const mode = normalizeMode(info.mode)
  const pending = Array.isArray(info.pendingFields) ? info.pendingFields.filter(Boolean) : []
  const goal = cleanText(info.goal, 160) || T('cards.activation.default_goal', '工程开发任务')
  const pendingText = pending.length
    ? pending.join(' / ')
    : T('cards.activation.pending_fallback', '请查看当前状态')
  const lines = [
    T('cards.activation.registered', `已自动登记占位卡「${goal}」。`, { goal }),
    T('cards.activation.pending', `**待补项**：${pendingText}`, { fields: pendingText }),
    T('cards.activation.mode', `**当前模式**：${modeLabel(mode, { locale })}`, { mode: modeLabel(mode, { locale }) }),
    T('cards.activation.note', '补齐后按任务卡范围继续；不会覆盖已有证据或重复验证。'),
  ]
  const actions = quickActions(locale)
  return buildFlowCard({
    title: T('cards.activation.title', 'Carlos 已自动激活'),
    body: lines.join('\n'),
    actions: [actions.fillTask, actions.status, modeSwitchAction(mode, locale)],
    cardHint: cardDisplayHint({ locale }),
  })
}

export function buildModeCard(mode, options = {}) {
  const locale = resolveLocale(options)
  const T = (key, fallback, vars) => tr(locale, key, fallback, vars)
  const next = normalizeMode(mode)
  const from = options.from ? normalizeMode(options.from) : null
  const switched = from !== null && from !== next
  const label = modeLabel(next, { locale })
  const body = next === 'guide'
    ? T('cards.mode.guide_body', '小白模式会用通俗说明与修复指令；门禁、证据与真实验证要求不变。')
    : T('cards.mode.pro_body', '专业模式会使用规范工程术语与治理建议；门禁、证据与真实验证要求不变。')
  const title = switched
    ? T('cards.mode.switched', `已切换到${label}`, { mode: label })
    : T('cards.mode.current', `当前模式：${label}`, { mode: label })
  const actions = quickActions(locale)
  return buildFlowCard({
    title,
    body,
    actions: [
      next === 'guide' ? actions.switchPro : actions.switchGuide,
      actions.status,
    ],
    cardHint: cardDisplayHint({ locale }),
  })
}

/** 把卡片字段合入现有回执对象；没有卡片时原样返回。 */
export function attachFlowCard(payload, fields) {
  if (!fields || typeof fields !== 'object') return payload
  return { ...payload, ...fields }
}
