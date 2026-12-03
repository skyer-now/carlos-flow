// 宿主事件适配：把不同平台的工具事件载荷整理成 { tool, input, id }。
//
// Cindy 的 did-tool-execution 载荷结构因引擎而异（官方文档明确"不强行统一"），
// 所以这里按"存在即用、缺失不猜"的方式容错提取；提取不到就返回 null，
// 调用方据此记"账本缺口"，而不是编一个工具名。

const NAME_KEYS = ['toolName', 'tool_name', 'name', 'tool']
const INPUT_KEYS = ['input', 'arguments', 'args', 'params', 'parameters']
const ID_KEYS = ['toolUseId', 'tool_use_id', 'id', 'callId', 'call_id']

function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined
  for (const k of keys) if (obj[k] != null) return obj[k]
  return undefined
}

function asObject(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v
  if (typeof v === 'string') {
    try {
      const j = JSON.parse(v)
      if (j && typeof j === 'object' && !Array.isArray(j)) return j
    } catch { /* 不是 JSON：忽略 */ }
  }
  return undefined
}

/** 宿主工具名到判定核心使用的规范名（小写；去掉 MCP 前缀的不处理——MCP 工具本来就归 other）。 */
export function canonicalToolName(name) {
  const n = String(name || '').trim()
  const lower = n.toLowerCase()
  const map = {
    write: 'write', edit: 'edit', multiedit: 'edit', notebookedit: 'edit', apply_patch: 'apply_patch', applypatch: 'apply_patch',
    patch: 'patch', bash: 'shell', shell: 'shell', powershell: 'shell', run_shell_command: 'shell', exec_command: 'shell',
    read: 'read', glob: 'read', grep: 'read', ls: 'read',
  }
  return map[lower] || lower
}

/**
 * 从 Cindy 的 did-tool-execution 数据里取出一次工具调用。
 * 只处理 tool_use；其它事件类型（结果、错误、子任务进度）返回 null。
 */
export function extractCindyToolUse(data) {
  if (!data || data.eventType !== 'tool_use') return null
  const p = data.payload
  const layers = [p, p && p.message, p && p.toolUse, p && p.tool_use, p && p.item, p && p.call].filter((x) => x && typeof x === 'object')
  for (const layer of layers) {
    const name = pick(layer, NAME_KEYS)
    if (typeof name !== 'string' || !name) continue
    const input = asObject(pick(layer, INPUT_KEYS)) || {}
    const id = pick(layer, ID_KEYS)
    return { tool: canonicalToolName(name), rawTool: name, input, id: id == null ? undefined : String(id), truncated: data.truncated === true }
  }
  return null
}
