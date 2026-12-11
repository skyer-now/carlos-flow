// adapters/workbuddy/host.mjs — WorkBuddy 宿主事件与工具入参结构化解析
//
// 职责：
// 1. 标准化 stdin 传入的 WorkBuddy 宿主 JSON payload (UserPromptSubmit, PreToolUse, Stop 等)
// 2. 识别并提取所有写文件类工具的目标文件路径 (Write, Edit, MultiEdit, NotebookEdit 等)
// 3. 识别 Shell 执行类工具 (Bash, PowerShell) 及其实际运行命令
// 4. fail-closed: 遇到不可识别的畸形输入或解析异常时明确标记，禁止静默放行

/**
 * 写入类工具白名单映射（支持各种可能的工具别名）
 */
const WRITE_TOOLS = new Set([
  'write', 'write_file', 'create_file',
  'edit', 'edit_file', 'str_replace',
  'multiedit', 'multi_edit',
  'notebookedit', 'notebook_edit',
  'applypatch', 'apply_patch',
  'writefile', 'createfile', 'editfile', 'strreplace',
  'notebook_path'
])

const SHELL_TOOLS = new Set([
  'bash', 'powershell', 'run_command', 'terminal', 'shell',
  'runcommand'
])

/**
 * 标准化工具名称（小写去下划线）
 */
export function normalizeToolName(toolName) {
  return String(toolName || '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

export function isWriteTool(toolName) {
  return WRITE_TOOLS.has(normalizeToolName(toolName))
}

export function isShellTool(toolName) {
  return SHELL_TOOLS.has(normalizeToolName(toolName))
}

/**
 * 从不同事件中提取规范化的上下文对象
 */
export function extractHostContext(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'invalid_raw_payload' }
  }

  const event = String(raw.hook_event_name || raw.event || '').trim()
  const sessionId = String(raw.session_id || raw.sessionId || '').trim()
  const cwd = String(raw.cwd || '').trim()
  const prompt = String(raw.prompt || raw.user_prompt || '').trim()
  const toolName = String(raw.tool_name || raw.tool || '').trim()
  const toolInput = (raw.tool_input && typeof raw.tool_input === 'object') ? raw.tool_input : (
    (raw.input && typeof raw.input === 'object') ? raw.input : {}
  )
  const lastAssistantMessage = String(raw.last_assistant_message || '').trim()
  const stopReason = String(raw.stop_reason || '').trim()
  // Stop 钩子防死循环：宿主在「因本钩子拦截而重新进入 Stop」时会带 stop_hook_active=true。
  // 任何真值形态（true / "true" / 1）都按已激活处理，宁可不拦也不能无限循环。
  const stopHookActiveRaw = raw.stop_hook_active
  const stopHookActive = stopHookActiveRaw === true || stopHookActiveRaw === 1 ||
    String(stopHookActiveRaw || '').trim().toLowerCase() === 'true'

  return {
    ok: true,
    event,
    sessionId: sessionId || 'unknown',
    cwd: cwd || process.cwd(),
    prompt,
    toolName,
    toolInput,
    callId: String(raw.call_id || raw.tool_use_id || '').trim(),
    lastAssistantMessage,
    stopReason,
    stopHookActive,
    raw
  }
}

/**
 * 从写工具的入参中提取所有涉及的文件路径（相对或绝对）
 */
export function extractWriteTargets(toolName, toolInput) {
  const norm = normalizeToolName(toolName)
  if (!WRITE_TOOLS.has(norm)) return []

  const targets = new Set()
  const input = toolInput || {}

  const add = (p) => {
    if (typeof p === 'string' && p.trim()) targets.add(p.trim())
  }

  // 常见单文件参数名
  add(input.file_path)
  add(input.filePath)
  add(input.path)
  add(input.target_file)
  add(input.targetFile)
  add(input.notebook_path)
  add(input.notebookPath)

  // MultiEdit edits 数组
  if (Array.isArray(input.edits)) {
    for (const item of input.edits) {
      if (item && typeof item === 'object') {
        add(item.file_path)
        add(item.filePath)
        add(item.path)
      }
    }
  }

  // files 列表
  if (Array.isArray(input.files)) {
    for (const f of input.files) {
      if (typeof f === 'string') add(f)
      else if (f && typeof f === 'object') {
        add(f.file_path)
        add(f.filePath)
        add(f.path)
      }
    }
  }

  return Array.from(targets)
}

/**
 * 从 Shell 工具的入参中提取待执行的命令字符串
 */
export function extractShellCommand(toolName, toolInput) {
  const norm = normalizeToolName(toolName)
  if (!SHELL_TOOLS.has(norm)) return null

  const input = toolInput || {}
  const cmd = input.command || input.cmd || input.script || ''
  return typeof cmd === 'string' ? cmd.trim() : ''
}

/**
 * 从 Shell 命令文本里解析「写文件」目标（重定向 / tee / PowerShell 写 cmdlet）。
 *
 * 为什么必须解析：`echo x > src/app.js` 不经过任何写工具，旧实现把它当「命令」只看危险评级，
 * 于是一条 shell 重定向就能绕过任务卡范围直接改任意文件。
 *
 * 保守口径：能解析出目标就一定要校验；解析不出的形态（管道里动态拼路径等）由调用方
 * 按 fail-closed 处理（本函数只负责“看得见的”目标）。
 */
export function extractShellWriteTargets(command) {
  const out = new Set()
  const cmd = String(command || '')
  if (!cmd) return []

  // 1) 重定向：> file / >> file / 1> file / 2> file / &> file
  //    紧跟 & 的目标是 fd 复制（2>&1、>&2），不是文件；由目标正则本身排除。
  for (const m of cmd.matchAll(/>>?\s*(?:"([^"]*)"|'([^']*)'|([^\s;|&<>()]+))/g)) {
    const target = m[1] || m[2] || m[3] || ''
    if (!target) continue
    if (target.startsWith('&')) continue // >&2 / >&1
    if (/^\d+$/.test(target)) continue   // 历史语法 > 1（复制 fd）
    out.add(target)
  }

  // 2) tee [-a] file ...
  for (const m of cmd.matchAll(/(?:^|[|;&]\s*)tee\b([^|;&]*)/g)) {
    for (const rawArg of String(m[1] || '').trim().split(/\s+/)) {
      if (!rawArg || rawArg.startsWith('-')) continue
      const target = rawArg.replace(/^["']|["']$/g, '')
      if (target) out.add(target)
    }
  }

  // 3) PowerShell 写 cmdlet：Out-File / Set-Content / Add-Content / New-Item
  const psRe = /\b(?:Out-File|Set-Content|Add-Content|New-Item)\b[^|;&]*?-(?:File)?Path\s+(?:"([^"]*)"|'([^']*)'|([^\s;|&<>()]+))/gi
  for (const m of cmd.matchAll(psRe)) {
    const target = m[1] || m[2] || m[3] || ''
    if (target) out.add(target)
  }

  return Array.from(out)
}
