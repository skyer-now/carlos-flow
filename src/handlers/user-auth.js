// 放宽类操作的「需要用户确认」响应（门禁层共用）。
//
// 宿主托管时：登记一条待授权请求，返回 structuredContent.code = 'USER_CONFIRM_REQUIRED'，
// main.js 据此在原工具结果下展示「允许本次 / 不允许」卡片；用户真实点击后，宿主下发 userActionToken，
// main.js 经私有方法 carlos/user-grant 记录授权，Agent 原样重试即可通过（单次有效）。
// 直连 stdio 时没有可验证入口：说明需要用户在启动时显式设置 CARLOS_FLOW_TRUST_AGENT_CONFIRM=1。
import { isHostManagedWorker } from '../host-context.js'
import { requestGrant } from '../user-grants.js'

const KIND_LABEL = {
  bypass: '开启免检（跳过门禁）',
  card: '提交含敏感路径或新文件授权的任务卡',
  append_scope: '追加任务卡范围',
}

/** 给一个拒绝结果附上确认请求（只在宿主托管时登记可点击的请求）。 */
export function attachConfirmRequest(result, sessionId, kind, digest, summary) {
  const label = KIND_LABEL[kind] || kind
  if (!isHostManagedWorker()) {
    const note = `「${label}」需要用户本人确认。当前为直连模式，没有宿主可验证的确认入口；` +
      '如确需沿用 Agent 自述的 confirmed=true，请由用户在启动 MCP 服务时设置环境变量 CARLOS_FLOW_TRUST_AGENT_CONFIRM=1。'
    return appendText(result, note, { code: 'USER_CONFIRM_REQUIRED', mode: 'direct', kind })
  }
  const req = requestGrant(sessionId, kind, digest, summary || label)
  const note = `「${label}」需要用户本人确认：已在本次工具结果下方显示确认卡片，请用户点击「允许本次」后，` +
    '再原样重试同一请求（仅放行这一次）。Agent 传入的 confirmed=true、userMessages 或绕过词不能代替用户确认。'
  return appendText(result, note, {
    code: 'USER_CONFIRM_REQUIRED', mode: 'card', kind,
    request: { requestId: req.requestId, kind, summary: req.summary, expires_at: req.expires_at, renewable: req.renewable, renew_hint: req.renew_hint },
  })
}

function appendText(result, note, structured) {
  const out = { ...result }
  const c = Array.isArray(out.content) ? out.content.slice() : []
  if (c[0] && typeof c[0].text === 'string') {
    let replaced = false
    try {
      const body = JSON.parse(c[0].text)
      if (body && typeof body === 'object') {
        body.confirm_required = { kind: structured.kind, mode: structured.mode, note }
        c[0] = { ...c[0], text: JSON.stringify(body) }
        replaced = true
      }
    } catch { /* 纯文本错误 */ }
    if (!replaced) c[0] = { ...c[0], text: c[0].text + '\n' + note }
  } else {
    c.push({ type: 'text', text: note })
  }
  out.content = c
  out.structuredContent = { ...(out.structuredContent || {}), ...structured }
  return out
}

/** 拒绝原因是否与「缺少确认」相关（用于决定是否附确认卡片）。 */
export function isConfirmRelated(reason) {
  return /确认|confirmed/i.test(String(reason || ''))
}
