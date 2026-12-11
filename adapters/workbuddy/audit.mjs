// adapters/workbuddy/audit.mjs — WorkBuddy 钩子侧轻量审计
//
// 为什么单独一个文件（2026-12-09 实测暴露）：
//   真实桌面跑下来，UserPromptSubmit / PreToolUse / Stop 三个钩子都真的执行了，
//   但 gate-audit 里一条记录都没有 —— 因为 gate-audit 的写入点在 MCP handlers 侧，
//   而 WorkBuddy 宿主固定 `--strict-mcp-config` 会跳过插件 MCP，门面工具根本不在会话里。
//   结果：钩子提醒发了，链路完全不可观测。
//
// 设计边界（不破坏既有审计链）：
//   · 不写 gate-audit/YYYY-MM-DD.jsonl —— 那是带 prevHash/hash 的逐日哈希链，
//     混入无 hash 的行会让链校验失效；
//   · 单独写 gate-audit/wb-hook-YYYY-MM-DD.jsonl，只记钩子层事实（谁、哪个事件、放行还是拦截、是否免检）；
//   · 任何失败都静默吞掉：审计写不进去绝不能反过来阻断用户消息或工具调用。

import fs from 'node:fs'
import path from 'node:path'
import { AUDIT_DIR } from '../../src/state.js'

/** 只保留安全字符，防止伪造日志行。 */
export function sanitizeForLog(value, maxLen = 160) {
  return String(value == null ? '' : value)
    .replace(/[\r\n\u2028\u2029\t]/g, ' ')
    .slice(0, maxLen)
}

/** 当天审计文件路径（本地时间）。 */
export function auditFilePath(dir = AUDIT_DIR, now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return path.join(dir, `wb-hook-${y}-${m}-${d}.jsonl`)
}

/**
 * 追加一条钩子层审计记录。永不抛错。
 * @returns {{ok:boolean, file?:string, error?:string}}
 */
export function recordHookAudit(entry = {}, opts = {}) {
  const dir = opts.dir || AUDIT_DIR
  try {
    fs.mkdirSync(dir, { recursive: true })
    const file = auditFilePath(dir, opts.now ? new Date(opts.now) : new Date())
    const line = {
      ts: new Date(opts.now || Date.now()).toISOString(),
      type: 'wb_hook',
      platform: 'workbuddy',
      sessionID: sanitizeForLog(entry.sessionId || 'unknown', 128),
      kind: sanitizeForLog(entry.kind || 'unknown', 48),
      decision: sanitizeForLog(entry.decision || '', 16),
      bypass: entry.bypass === true,
      detail: sanitizeForLog(entry.detail || '', 300),
    }
    fs.appendFileSync(file, JSON.stringify(line) + '\n', 'utf8')
    return { ok: true, file }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}