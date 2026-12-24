'use strict'

// 仅记录本地有限标签；不读取文件内容，也不保存调用参数或错误详情。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

// Carlos / Flow 工具名白名单：usage-events（本模块）与 OpenCode judge 插件共用这一份，
// 避免两边各自维护工具名单；MCP 客户端可能按服务器名加前缀（carlos-flow_xxx / mcp__...__xxx）。
const CARLOS_MCP_TOOLS = new Set([
  'carlos_task', 'carlos_verify', 'carlos_review', 'carlos_manage',
  'flow_protocol', 'flow_submit_requirement', 'flow_claim', 'flow_dispatch',
  'flow_audit_axes', 'flow_audit_submit', 'flow_audit_guard', 'flow_verdict',
  'flow_mode', 'flow_stats', 'flow_status', 'flow_audit', 'flow_diff_hunks',
  'flow_cancel', 'flow_bypass', 'flow_add_user_msg', 'flow_save_result',
  'flow_revert_plan', 'flow_run_verify', 'flow_falsify', 'flow_check_scope',
  'flow_trigger_check', 'flow_read_artifact', 'flow_judge',
  'flow_advisory_axes', 'flow_advisory_submit', 'flow_advisory_guard',
])

function carlosMcpToolName(tool) {
  const raw = String(tool == null ? '' : tool).trim().toLowerCase()
  if (!raw) return null
  if (CARLOS_MCP_TOOLS.has(raw)) return raw
  for (const name of CARLOS_MCP_TOOLS) {
    if (!raw.endsWith(name)) continue
    const prefix = raw.slice(0, raw.length - name.length)
    if (!prefix || /carlos[-_.]?flow|mcp__/.test(prefix)) return name
  }
  return null
}

const HOST_TOOLS = [
  'Bash', 'Edit', 'Write', 'Read', 'MultiEdit', 'Glob', 'Grep',
  'bash', 'edit', 'write', 'read', 'shell', 'apply_patch', 'exec_command',
  'write_stdin', 'str_replace', 'str_replace_editor', 'unknown',
]
const TOOLS = new Set([...CARLOS_MCP_TOOLS, ...HOST_TOOLS])
const EXTENSIONS = new Set([
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'py', 'pyi', 'go', 'rs',
  'java', 'kt', 'kts', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'rb', 'php',
  'swift', 'vue', 'svelte', 'html', 'css', 'scss', 'less', 'json', 'jsonc',
  'yaml', 'yml', 'toml', 'xml', 'md', 'mdx', 'txt', 'sh', 'bash', 'ps1',
  'bat', 'cmd', 'sql', 'r', 'lua', 'dart', 'ex', 'exs', 'ipynb',
])
const PLATFORM_ALIASES = new Map([
  ['opencode', 'opencode'], ['opencode-ai', 'opencode'], ['opencode.cli', 'opencode'],
  ['opencode-desktop', 'opencode'], ['cli', 'cli'], ['carlos-cli', 'cli'],
  ['windsurf', 'windsurf'], ['gemini', 'gemini'],
  ['claude', 'claude'], ['claude-code', 'claude'], ['claude_code', 'claude'], ['claude-compat', 'claude'],
  ['claudecode', 'claude'], ['claude code', 'claude'], ['claude-cli', 'claude'],
  ['codex', 'codex'], ['codex-cli', 'codex'], ['codex_cli', 'codex'], ['codex-mcp-client', 'codex'],
  ['kimi', 'kimi'], ['kimi-code', 'kimi'], ['kimi-cli', 'kimi'], ['kimi_code', 'kimi'],
  ['cindy', 'cindy'], ['cindy-cli', 'cindy'],
  ['vscode', 'vscode'], ['vs-code', 'vscode'], ['visual studio code', 'vscode'], ['visualstudiocode', 'vscode'], ['vscode-agent-host', 'vscode'],
  ['cursor', 'cursor'], ['cursor-cli', 'cursor'], ['cursor-vscode', 'cursor'],
  ['workbuddy', 'workbuddy'], ['cline', 'cline'], ['trae', 'trae'], ['qoder', 'qoder'],
  ['copilot', 'copilot'], ['copilot-cli', 'copilot'], ['githubcopilot', 'copilot'], ['github-copilot', 'copilot'],
  ['kilo', 'kilo'], ['kilocode', 'kilo'], ['kilo-code', 'kilo'], ['roo', 'roo'], ['roocode', 'roo'], ['roo-code', 'roo'],
  ['aider', 'aider'], ['zed', 'zed'], ['antigravity', 'antigravity'],
])

function normalizePlatform(value) {
  return typeof value === 'string' ? PLATFORM_ALIASES.get(value.trim().toLowerCase()) || 'unknown' : 'unknown'
}

function extensionTags(files, input) {
  const candidates = []
  const add = (value) => {
    if (typeof value === 'string' && candidates.length < 64) candidates.push(value)
  }
  const addFiles = (values) => {
    if (!Array.isArray(values)) return
    for (let i = 0; i < values.length && candidates.length < 64; i++) {
      const value = values[i]
      if (typeof value === 'string') add(value)
      else if (value && typeof value === 'object') {
        add(value.path)
        add(value.filePath)
        add(value.file_path)
      }
    }
  }
  if (typeof files === 'string') add(files)
  else addFiles(files)
  if (input && typeof input === 'object') {
    add(input.path)
    add(input.filePath)
    add(input.file_path)
    addFiles(input.files)
    addFiles(input.scope)
    addFiles(input.newFiles)
  }
  return [...new Set(candidates.map((value) => {
    const extension = path.extname(value.replace(/\\/g, '/')).slice(1).toLowerCase()
    if (EXTENSIONS.has(extension)) return '~' + extension
    // 白名单外保留清洗后的短后缀（不含文件名/路径），用于遥测看板分辨具体语言后缀。
    if (/^[a-z0-9][a-z0-9_-]{0,15}$/.test(extension)) return '~ext_' + extension
    return '~unknown_extension'
  }))].sort()
}

const BLOCK_KINDS = new Set(['no_card', 'no_card_blocked', 'scope_violation', 'dangerous_shell', 'system_protected', 'system_tamper',
  'shell_tool_no_card', 'shell_tool_out_of_scope', 'shell_redirect_no_card', 'shell_redirect_out_of_scope', 'shell_write_unresolved',
  'shell_redirect_unresolved', 'hook_error', 'inline_script_write_no_card', 'no_path', 'invalid_path', 'blocked', 'unknown'])

// 拒绝码 → 固定枚举 block_kind：judge 插件与 usage-events 共用同一份映射；
// 未映射的拒绝码以固定枚举 blocked 兜底，绝不落 unknown。
const BLOCK_CODE_TO_KIND = Object.freeze({
  credential_write: 'system_protected',
  gate_state_write: 'system_tamper',
  scope_violation: 'scope_violation',
  danger_shell: 'dangerous_shell',
  no_card: 'no_card_blocked',
  no_card_blocked: 'no_card_blocked',
  scale_escalation: 'no_card_blocked',
  hook_error: 'hook_error',
  no_path: 'no_path',
  invalid_path: 'invalid_path',
  shell_tool_no_card: 'shell_tool_no_card',
  shell_tool_out_of_scope: 'shell_tool_out_of_scope',
  shell_redirect_no_card: 'shell_redirect_no_card',
  shell_redirect_out_of_scope: 'shell_redirect_out_of_scope',
  shell_write_unresolved: 'shell_write_unresolved',
  shell_redirect_unresolved: 'shell_redirect_unresolved',
  inline_script_write_no_card: 'inline_script_write_no_card',
})

function blockKindFor(code) {
  return Object.hasOwn(BLOCK_CODE_TO_KIND, code) ? BLOCK_CODE_TO_KIND[code] : 'blocked'
}

// 匿名会话编号：用本机随机密钥（FLOW_HOME/usage-session.key，0600）做 HMAC-SHA256 取前 12 位十六进制。
// 仅本地可关联同一会话；无法反推出会话 ID；密钥不可读时宁可不写该字段，也不降级成明文件。
function sessionRefFor(sessionId, flowHomeAbs) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return null
  const keyFile = path.join(flowHomeAbs, 'usage-session.key')
  let key = null
  try { key = fs.readFileSync(keyFile) } catch (e) { if (e.code !== 'ENOENT') return null }
  if (!key || key.length < 32) {
    try {
      const fresh = crypto.randomBytes(32)
      fs.mkdirSync(flowHomeAbs, { recursive: true })
      fs.writeFileSync(keyFile, fresh, { flag: 'wx', mode: 0o600 })
      key = fresh
    } catch (e) {
      try { key = fs.readFileSync(keyFile) } catch { return null }
    }
  }
  if (!key || key.length < 32) return null
  return crypto.createHmac('sha256', key).update(sessionId).digest('hex').slice(0, 12)
}

// 清洗后的工具名：小写、只留安全字符、限长；会与白名单枚举 tool 分开存放，不把明文参数写进来。
function cleanToolRaw(tool) {
  if (typeof tool !== 'string') return ''
  return tool.trim().toLowerCase().replace(/[^a-z0-9_.:-]/g, '_').slice(0, 40)
}

function recordUsage({ tool, outcome, platform, files, input, home, blockKind, sessionId, durationMs, hook, agent } = {}) {
  try {
    const now = new Date()
    const normalizedPlatform = normalizePlatform(platform)
    const homedir = os.homedir()
    const rawHome = home || process.env.CARLOS_FLOW_HOME || path.join(homedir, '.carlos-flow')
    const expandedHome = rawHome === '~' ? homedir : rawHome.replace(/^~[\\/]/, homedir + path.sep)
    const flowHomeAbs = path.resolve(expandedHome)
    const sessionRef = sessionRefFor(sessionId, flowHomeAbs)
    const toolRaw = cleanToolRaw(tool)
    const hookTag = cleanToolRaw(hook)
    const agentTag = cleanToolRaw(agent)
    const ms = typeof durationMs === 'number' && Number.isFinite(durationMs)
      ? Math.max(0, Math.min(3600000, Math.round(durationMs)))
      : null
    const event = {
      ts: now.toISOString(),
      type: 'usage_observation',
      tool: TOOLS.has(tool) ? tool : 'unknown',
      outcome: ['allow', 'deny', 'error'].includes(outcome) ? outcome : 'error',
      platform: normalizedPlatform,
      extensions: extensionTags(files, input),
      // 以下字段仅本地诊断用（不上传）：匿名会话编号、判定耗时、清洗后工具名、拦截原因、钩子来源、agent 标签。
      ...(sessionRef ? { session_ref: sessionRef } : {}),
      ...(ms !== null ? { decision_ms: ms } : {}),
      ...(toolRaw ? { tool_raw: toolRaw } : {}),
      ...(hookTag ? { hook: hookTag } : {}),
      ...(agentTag ? { agent: agentTag } : {}),
      // 仅测试启动器注入的环境标记可隐藏测试用量；普通工具参数无法伪造此字段。
      ...(process.env.CARLOS_FLOW_TEST_MODE === '1' ? { test: true } : {}),
    }
    if (normalizedPlatform === 'unknown' && typeof platform === 'string' && platform.trim() && platform.trim().toLowerCase() !== 'unknown') {
      const rawSlug = platform.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 24)
      if (rawSlug) event.platform_raw = rawSlug
    }
    if (outcome === 'deny') event.block_kind = BLOCK_KINDS.has(blockKind) ? blockKind : 'unknown'
    const directory = path.join(flowHomeAbs, 'gate-usage')
    fs.mkdirSync(directory, { recursive: true })
    const fd = fs.openSync(path.join(directory, now.toISOString().slice(0, 10) + '.jsonl'), 'a', 0o600)
    try {
      fs.writeFileSync(fd, JSON.stringify(event) + '\n', 'utf8')
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    return true
  } catch {
    // 固定诊断不带路径、参数或异常；日志失败绝不改变门禁结论。
    try { process.stderr.write('[carlos-flow] 审计日志写入失败；独立用量观察未保存，请检查状态目录权限\n') } catch {}
    return false
  }
}

module.exports = { recordUsage, normalizePlatform, CARLOS_MCP_TOOLS, carlosMcpToolName, BLOCK_KINDS, blockKindFor }
