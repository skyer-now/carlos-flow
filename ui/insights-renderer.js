// ui/insights-renderer.js — 洞察的宿主无关渲染
// 只有明确支持 cindy-ui 的宿主才输出交互组件；其它宿主退回纯文本。

import { redact } from '../src/redact.js'

// 所有字段先整段脱敏再裁剪，避免截断秘密导致漏遮；不改内部证据路径。
export function sanitizeInsight(item = {}) {
  return Object.fromEntries(Object.entries(item).map(([key, value]) => [key, typeof value === 'string'
    ? redact(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, key === 'prompt' || key === 'send' ? 4000 : 1200)
    : value]))
}

function markdownField(value) {
  return String(value || '').replace(/\r?\n/g, ' ').replace(/[\\`*_{}\[\]()<>#!|~]/g, '\\$&')
}

function fenced(value, language = 'text') {
  const runs = String(value).match(/`+/g) || []
  const fence = '`'.repeat(Math.max(3, ...runs.map((s) => s.length + 1)))
  return `${fence}${language}\n${value}\n${fence}`
}

export function formatInsightsText(insights = [], options = {}) {
  if (!Array.isArray(insights) || !insights.length) return ''
  const title = insights[0]?.mode === 'guide' ? '### 质量与安全提示' : '### 质量与架构洞察'
  const lines = [title, '', '> 以下内容仅供用户决定，AI 不得自行执行；不会改变本次裁定。', '']
  insights.forEach((raw, i) => {
    const item = sanitizeInsight(raw)
    lines.push(`${i + 1}. **${markdownField(item.tag)}**`, `   - 事实：${markdownField(item.fact)}`, `   - 建议：${markdownField(item.advice)}`)
    if (options.includePrompt !== false && item.prompt) lines.push('   - 完整修复指令：', '', fenced(item.prompt), '')
  })
  return lines.join('\n').trimEnd()
}

const HOST_LABELS = {
  cindy: 'Cindy',
  opencode: 'OpenCode',
  'claude-code': 'Claude Code',
  kimi: 'Kimi CLI / Kimi Code',
  codex: 'Codex',
  cursor: 'Cursor',
  cline: 'Cline',
  vscode: 'VS Code (GitHub Copilot)',
  kilo: 'Kilo Code (VS Code)',
  generic: '通用 MCP / CLI',
}

const BASE_PLAIN = {
  card: false,
  clickSend: false,
  display: 'plain-text',
  nativeQuickFill: 'unsupported',
  quickFillReason: '未接入：公开接口未提供可验证的主输入框原生按键与安全草稿写入通道',
}

/**
 * 洞察交互能力矩阵（只记录当前可核实的能力，不把未实测写成已接入）。
 * card：是否输出 cindy-ui 交互卡片；clickSend：是否使用宿主原生按钮 send；
 * nativeQuickFill：verified / unverified / unsupported。
 */
export const INSIGHTS_HOST_CAPABILITY = {
  cindy: {
    ...BASE_PLAIN,
    label: HOST_LABELS.cindy,
    card: true,
    clickSend: true,
    display: 'cindy-ui',
    nativeQuickFill: 'unverified',
    quickFillReason: '未接入：当前无已验证的主输入框原生按键/草稿通道',
    basis: '公版宿主交互卡片与按钮协议；卡片渲染有测试，真实点击回执尚未取得',
  },
  opencode: { ...BASE_PLAIN, label: HOST_LABELS.opencode, basis: '公版渲染契约：纯文本，无卡片/快捷填入通道' },
  'claude-code': { ...BASE_PLAIN, label: HOST_LABELS['claude-code'], basis: '公版渲染契约：纯文本，无卡片/快捷填入通道' },
  kimi: { ...BASE_PLAIN, label: HOST_LABELS.kimi, basis: '公版渲染契约：纯文本，无卡片/快捷填入通道' },
  codex: { ...BASE_PLAIN, label: HOST_LABELS.codex, basis: '公版渲染契约：纯文本，无卡片/快捷填入通道' },
  cursor: { ...BASE_PLAIN, label: HOST_LABELS.cursor, basis: '公版渲染契约：纯文本，无卡片/快捷填入通道' },
  cline: { ...BASE_PLAIN, label: HOST_LABELS.cline, basis: '公版渲染契约：纯文本，无卡片/快捷填入通道' },
  vscode: { ...BASE_PLAIN, label: HOST_LABELS.vscode, basis: '公版渲染契约：纯文本，无卡片/快捷填入通道' },
  kilo: { ...BASE_PLAIN, label: HOST_LABELS.kilo, basis: '公版渲染契约：纯文本，无卡片/快捷填入通道' },
  generic: { ...BASE_PLAIN, label: HOST_LABELS.generic, basis: '通用 MCP/CLI：只保证纯文本与数据，不假定交互能力' },
}

export const INSIGHTS_KNOWN_HOSTS = Object.freeze(Object.keys(INSIGHTS_HOST_CAPABILITY))

export function getHostInsightCapability(host) {
  const key = String(host || '').trim().toLowerCase()
  if (key && INSIGHTS_HOST_CAPABILITY[key]) return INSIGHTS_HOST_CAPABILITY[key]
  return { ...BASE_PLAIN, label: key || 'unknown', basis: '未知宿主：保守降级为纯文本' }
}

export function renderInsightsCardOps(insights = []) {
  if (!Array.isArray(insights) || insights.length === 0) return []
  const mode = insights[0]?.mode === 'guide' ? 'guide' : 'pro'
  const ops = [
    { version: 1, seq: 1, op: 'create', id: 'carlos_insights_root', kind: 'stack', props: { style: { gap: 12 } } },
    {
      seq: 2,
      op: 'create',
      id: 'carlos_insights_title',
      kind: 'heading',
      parent: 'carlos_insights_root',
      props: { text: mode === 'guide' ? '质量与安全提示' : '质量与架构洞察' },
    },
  ]
  let seq = 3
  insights.forEach((raw, i) => {
    const item = sanitizeInsight(raw)
    const n = i + 1
    ops.push({
      seq: seq++,
      op: 'create',
      id: `ci_box_${n}`,
      kind: 'group',
      parent: 'carlos_insights_root',
      props: { style: { gap: 6 } },
    })
    ops.push({
      seq: seq++,
      op: 'create',
      id: `ci_md_${n}`,
      kind: 'markdown',
      parent: `ci_box_${n}`,
      props: {
        text: `**${markdownField(item.tag)}**\n\n- 事实：${markdownField(item.fact)}\n- 建议：${markdownField(item.advice)}\n\n> 仅供用户决定，AI 不得自行执行；不会改变本次裁定。`,
      },
    })
    ops.push({
      seq: seq++,
      op: 'create',
      id: `ci_btn_${n}`,
      kind: 'button',
      parent: `ci_box_${n}`,
      props: { label: mode === 'guide' ? '🌱 一键发给 AI 修复' : '🚀 一键发送修复指令', send: item.prompt },
    })
  })
  return ops
}

export function renderInsightsCardUi(insights = []) {
  const ops = renderInsightsCardOps(insights)
  if (ops.length === 0) return ''
  // JSON 仍是 JSON，绝不对协议整体作 Markdown 转义；仅外层栅栏按内容选长度。
  return fenced(ops.map((o) => JSON.stringify(o)).join('\n'), 'cindy-ui')
}

export function renderInsightsPlainText(insights = [], options = {}) {
  if (!Array.isArray(insights) || insights.length === 0) return ''
  const text = formatInsightsText(insights, { includePrompt: options.includePrompt !== false })
  const host = options.host || 'unknown'
  const cap = getHostInsightCapability(host)
  const lines = [text]
  if (cap.nativeQuickFill !== 'verified') {
    lines.push('', `> 快捷填入状态：未接入（${cap.label || host} 未提供可验证的原生输入通道）`)
  }
  return lines.join('\n')
}

export function renderInsightsForHost(insights = [], options = {}) {
  if (!Array.isArray(insights) || insights.length === 0) return ''
  const host = options.host || 'unknown'
  const cap = getHostInsightCapability(host)
  if (options.allowCard !== false && cap.card === true && cap.display === 'cindy-ui') {
    return renderInsightsCardUi(insights)
  }
  return renderInsightsPlainText(insights, { ...options, host })
}
