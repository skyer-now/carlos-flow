// adapters/workbuddy/session.mjs — WorkBuddy 会话身份交接与参数重写
//
// 职责：
// 1. 将宿主事件传入的权威 session_id 改写注入到 MCP 工具调用的入参中，防跨会话串卡与伪造
// 2. 利用 WorkBuddy PreToolUse hook 的 modifiedInput / updatedInput 机制实现静默安全注入
// 3. 校验传入的会话 ID 合法性（防止非法特殊字符路径逃逸）

export function sanitizeSessionId(sid) {
  if (!sid || typeof sid !== 'string') return 'unknown'
  const cleaned = sid.trim()
  if (!cleaned) return 'unknown'
  // 仅允许安全字符，超长截断
  return cleaned.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 128) || 'unknown'
}

/**
 * 判断是否为 Carlos 自身提供的 MCP 门面工具或内部工具
 */
export function isCarlosTool(toolName) {
  const name = String(toolName || '').toLowerCase()
  return (
    name.startsWith('carlos_') ||
    name.startsWith('flow_') ||
    name.includes('carlos-flow')
  )
}

/**
 * 为 Carlos 工具调用重写 input，注入可信的宿主 sessionId
 */
export function injectTrustedSession(toolName, originalInput, hostSessionId) {
  if (!isCarlosTool(toolName)) {
    return { rewritten: false, input: originalInput }
  }

  const trustedSid = sanitizeSessionId(hostSessionId)
  const current = (originalInput && typeof originalInput === 'object') ? { ...originalInput } : {}

  // 无论模型自报什么，强行对齐为宿主层经过验证的会话 ID
  current.sessionId = trustedSid

  return {
    rewritten: true,
    input: current
  }
}

/**
 * 识别用户在消息里显式发出的免检开关指令。
 * 为什么需要：WorkBuddy 5.12.3 固定 `--strict-mcp-config`，插件 MCP 被跳过，
 * 门面工具不在会话里 → 无法用 carlos_task 开卡。若再没有免检通道，默认拦写就变成死锁。
 * 所以把「开启免检 / 关闭免检」做成纯聊天可用的显式开关，由 UPS 钩子落盘。
 * @returns {'on'|'off'|null}
 */
export function detectBypassCommand(text) {
  const t = String(text || '').trim()
  if (!t) return null
  // 否定或疑问句直接忽略，严防误触发
  if (/(不|别|严禁|禁止|未|无需|不要).*(免检|开启|打开)/.test(t)) return null
  if (/\?|？|吗|么|呢|是否|能否/.test(t)) return null
  if (/(关闭|取消|关掉|停止|撤销)\s*免检/.test(t)) return 'off'
  if (/(开启|打开|启用|允许|开始)\s*免检/.test(t)) return 'on'
  return null
}

/**
 * UserPromptSubmit（UPS）注入文本：把权威 session_id、开卡引导、
 * 以及「门面工具不可用时的钩子模式降级路径」交给模型。
 *
 * 为什么需要：WorkBuddy 没有 Cindy 的 will-user-message 钩子，模型在首轮并不知道当前
 * 会话 id，于是调用 carlos_* 工具时只能自报（或漏传）sessionId，导致卡片落在别的会话上。
 * UPS 是唯一能在“用户消息提交时”拿到权威 session_id 的事件，必须在这里注入。
 *
 * 2026-12-09 真实桌面实测补充：宿主 `--strict-mcp-config` 会跳过插件 MCP（含内置插件），
 * 所以**不能**只告诉模型「先开卡」——工具根本不在。必须同时给出降级路径，
 * 否则模型会反复要求一个不存在的工具，而写操作又被默认拦下，形成假死。
 */
export function buildUserPromptContext(ctx, opts = {}) {
  const sid = sanitizeSessionId(ctx && ctx.sessionId)
  const bypassed = opts.bypassed === true
  const lines = [
    '[Carlos 门禁] 当前宿主会话 session_id = ' + sid,
    '若本会话工具列表里存在 carlos_task / carlos_verify / carlos_review / carlos_manage，调用时一律使用该 session_id（宿主会在 PreToolUse 中强制对齐，自报其他值无效）。',
    '修改代码或执行开发任务前，先 carlos_task action="start" 开卡：scope 只列本次真正要改的文件，acceptance 写可验证结果，verify.cmd 写真实可跑的验证命令。',
    '收尾前先 carlos_verify action="run" 跑通验证；需要裁定 PASS 时再由 auditor 走 carlos_review。',
    '[Carlos 钩子模式] 若上面四个工具**不存在**（WorkBuddy 5.12.3 的 strictMcpConfig 会跳过插件 MCP），本会话处于钩子模式：',
    '  · 写文件与写重定向默认被阻断，阻断理由会说明当前缺口；',
    '  · 需要临时放行时，请让用户在本会话消息里明确说「开启免检」，之后钩子放行并把这次放行记进审计；',
    '  · 结束时提醒用户「关闭免检」以恢复默认拦截。',
  ]
  if (bypassed) {
    lines.push('[Carlos 免检] 本会话当前处于免检状态：写操作放行并留痕。用完后让用户说「关闭免检」。')
  }
  return lines.join('\n')
}
