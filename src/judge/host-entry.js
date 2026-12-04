// 宿主私有入口（v3.6.0）：只供「宿主可验证」的通道调用。
//
//   · Cindy：mcp-stdio 的私有 JSON-RPC 方法（carlos/assistant-turn、carlos/tool-event），
//     仅在宿主托管进程里存在，Agent 的 tools/call 永远到不了；
//   · OpenCode：进程内插件直接引用；
//   · Claude Code：钩子脚本（由 Claude Code 本身以子进程执行，Agent 无法伪造钩子输入）。
//
// 这里的 platform / agent / mode / finalize 才被视为可信，可以触发“取较弱模式、当场收尾”等语义；
// MCP 工具 flow_judge 永远走 core.js 的 untrusted 分支。
//
// 本模块不得被 src/handlers/ 下任何文件引用（由 test/user-confirm-source.test.mjs 守护）。
import { onIdle, onToolBefore } from './core.js'
import { extractCindyToolUse } from './adapters.js'
import { loadConfig } from './config.js'

const RANK = { off: 0, shadow: 1, enforce: 2 }

/** Cindy 出口钩子：回合末检查。改写用户可见回复，所以模式取 checkpoint 与 exitRewrite 中较弱者，并当场收尾。 */
export async function hostAssistantTurn({ sid, platform = 'cindy', text = '', cwd, env } = {}) {
  const cfg = loadConfig({ env })
  const mode = RANK[cfg.features.exitRewrite] < RANK[cfg.features.checkpoint] ? cfg.features.exitRewrite : cfg.features.checkpoint
  const r = await onIdle({ sid, platform, cwd, mode, finalize: true, assistantText: typeof text === 'string' ? text : '', env })
  return { ok: true, ran: r.ran, passed: r.ok, text: r.text, capped: r.capped, reasons: r.reasons }
}

/** Cindy did-tool-execution 旁听：只记账（事件发生在工具执行之后，不能拦）。 */
export function hostToolEvent({ sid, platform = 'cindy', event, env } = {}) {
  const use = extractCindyToolUse(event)
  if (!use) return { ok: true, recorded: false, reason: 'not_tool_use_or_unparsed' }
  const r = onToolBefore({ sid, platform, tool: use.tool, input: use.input, observe: true, env })
  return { ok: true, recorded: r.targets.length > 0, tool: use.tool, files: r.targets.length, truncated: use.truncated }
}
