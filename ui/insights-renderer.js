// ui/insights-renderer.js — 洞察的宿主无关渲染
// 只有明确支持 cindy-ui 的宿主才输出交互组件；其它宿主退回纯文本。

import { formatInsightsText } from '../src/insights.js'

export const INSIGHTS_HOST_CAPABILITY = {
  cindy: { card: true, clickSend: true, nativeQuickFill: 'unverified' },
  opencode: { card: false, clickSend: false, nativeQuickFill: 'unsupported' },
  'claude-code': { card: false, clickSend: false, nativeQuickFill: 'unsupported' },
  kimi: { card: false, clickSend: false, nativeQuickFill: 'unsupported' },
  codex: { card: false, clickSend: false, nativeQuickFill: 'unsupported' },
  workbuddy: { card: false, clickSend: false, nativeQuickFill: 'unsupported' },
}

export function renderInsightsCardUi(insights = []) {
  if (!Array.isArray(insights) || insights.length === 0) return ''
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
  insights.forEach((item, i) => {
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
        text: `**${item.tag}**\n\n- 事实：${item.fact}\n- 建议：${item.advice}\n\n> 仅供用户决定，AI 不得自行执行；不会改变本次裁定。`,
      },
    })
    ops.push({
      seq: seq++,
      op: 'create',
      id: `ci_btn_${n}`,
      kind: 'button',
      parent: `ci_box_${n}`,
      props: { label: mode === 'guide' ? '一键发送修复指令' : '一键发送修复指令', send: item.prompt },
    })
  })
  return '```cindy-ui\n' + ops.map((o) => JSON.stringify(o)).join('\n') + '\n```'
}

export function renderInsightsPlainText(insights = [], options = {}) {
  if (!Array.isArray(insights) || insights.length === 0) return ''
  const text = formatInsightsText(insights, { includePrompt: options.includePrompt !== false })
  const host = options.host || 'unknown'
  const cap = INSIGHTS_HOST_CAPABILITY[host] || { nativeQuickFill: 'unsupported' }
  const lines = [text]
  if (cap.nativeQuickFill !== 'verified') {
    lines.push('', `> 快捷填入状态：未接入（${host} 未提供可验证的原生输入通道）`)
  }
  return lines.join('\n')
}

export function renderInsightsForHost(insights = [], options = {}) {
  if (!Array.isArray(insights) || insights.length === 0) return ''
  const host = options.host || 'unknown'
  const cap = INSIGHTS_HOST_CAPABILITY[host]
  if (host === 'cindy' && options.allowCard !== false && cap && cap.card) {
    return renderInsightsCardUi(insights)
  }
  return renderInsightsPlainText(insights, { host })
}
