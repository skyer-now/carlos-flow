'use strict'

// 仅记录本地有限标签；不读取文件内容，也不保存调用参数或错误详情。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const TOOLS = new Set([
  'carlos_task', 'carlos_verify', 'carlos_review', 'carlos_manage',
  'flow_protocol', 'flow_submit_requirement', 'flow_claim', 'flow_dispatch',
  'flow_audit_axes', 'flow_audit_submit', 'flow_audit_guard', 'flow_verdict',
  'flow_mode', 'flow_stats', 'flow_status', 'flow_audit', 'flow_diff_hunks',
  'flow_cancel', 'flow_bypass', 'flow_add_user_msg', 'flow_save_result',
  'flow_revert_plan', 'flow_run_verify', 'flow_falsify', 'flow_check_scope',
  'flow_trigger_check', 'flow_read_artifact', 'flow_judge',
  'flow_advisory_axes', 'flow_advisory_submit', 'flow_advisory_guard',
  'Bash', 'Edit', 'Write', 'Read', 'MultiEdit', 'Glob', 'Grep',
  'bash', 'edit', 'write', 'read', 'shell', 'apply_patch', 'exec_command',
  'write_stdin', 'str_replace', 'str_replace_editor', 'unknown',
])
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

function recordUsage({ tool, outcome, platform, files, input, home, blockKind } = {}) {
  try {
    const now = new Date()
    const normalizedPlatform = normalizePlatform(platform)
    const event = {
      ts: now.toISOString(),
      type: 'usage_observation',
      tool: TOOLS.has(tool) ? tool : 'unknown',
      outcome: ['allow', 'deny', 'error'].includes(outcome) ? outcome : 'error',
      platform: normalizedPlatform,
      extensions: extensionTags(files, input),
      // 仅测试启动器注入的环境标记可隐藏测试用量；普通工具参数无法伪造此字段。
      ...(process.env.CARLOS_FLOW_TEST_MODE === '1' ? { test: true } : {}),
    }
    if (normalizedPlatform === 'unknown' && typeof platform === 'string' && platform.trim() && platform.trim().toLowerCase() !== 'unknown') {
      const rawSlug = platform.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 24)
      if (rawSlug) event.platform_raw = rawSlug
    }
    if (outcome === 'deny') event.block_kind = BLOCK_KINDS.has(blockKind) ? blockKind : 'unknown'
    const homedir = os.homedir()
    const rawHome = home || process.env.CARLOS_FLOW_HOME || path.join(homedir, '.carlos-flow')
    const expandedHome = rawHome === '~' ? homedir : rawHome.replace(/^~[\\/]/, homedir + path.sep)
    const directory = path.join(path.resolve(expandedHome), 'gate-usage')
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

module.exports = { recordUsage, normalizePlatform }
