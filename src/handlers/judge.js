// 判定核心的 MCP 入口：flow_judge（经 carlos_verify 的 judge 动作到达）。
//
// 这是给"没有插件钩子的宿主"和 Cindy 插件主进程用的统一入口；OpenCode 插件直接引用 src/judge，
// 不经过 MCP。所有操作都不抛错：判定核心出问题只降级，不能阻塞用户。
import { onUserMessage, onToolBefore, onIdle, sessionSummary } from '../judge/core.js'
import { extractCindyToolUse } from '../judge/adapters.js'
import { loadConfig } from '../judge/config.js'
import { readEvents } from '../judge/ledger.js'

const ok = (obj) => ({ content: [{ type: 'text', text: JSON.stringify({ ok: true, ...obj }) }] })
const fail = (message) => ({ content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true })

const TOOLS = [
  {
    name: 'flow_judge',
    description:
      '智能判定核心：按用户交互意图决定该不该审核。op=user_message 登记用户消息（情绪与审核请求只会收紧姿态）；' +
      'op=tool_event 旁听一次工具调用（只记账）；op=checkpoint 回合末检查本轮改动（新引入的语法错误、验证命令），通过时静默；' +
      'op=status 查看会话判定状态与近期事件。通常由宿主插件自动调用。' +
      '写前减速带的确认只能由用户本人在对话里回复「确认 <确认码>」完成，本工具不提供 Agent 侧确认入口。',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['user_message', 'tool_event', 'checkpoint', 'status'], description: '操作类型' },
        sessionId: { type: 'string', description: '会话 ID' },
        platform: { type: 'string', description: '宿主平台标识（仅记录，不影响判定）' },
        agent: { type: 'string', description: '当前 agent 名称（仅记录，不影响判定）' },
        cwd: { type: 'string', description: '工作目录' },
        text: { type: 'string', description: '用户消息原文（user_message）' },
        event: { type: 'object', description: 'Cindy did-tool-execution 的 data（tool_event）' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '近期事件条数（status）' },
      },
      required: ['op', 'sessionId'],
    },
    handler: async (args, context) => {
      const a = args || {}
      // 会话身份：宿主可信上下文优先。经宿主调用时调用方自报的 sessionId 若与之不符直接拒绝，
      // 防止在 A 会话里改写 B 会话的判定状态。
      const hostSid = context && typeof context.session_id === 'string' && context.session_id ? context.session_id : ''
      if (hostSid && a.sessionId && String(a.sessionId) !== hostSid) return fail('sessionId 与宿主会话不一致，已拒绝')
      // v3.6.0 安全修复：本工具 Agent 可达，调用方自报的 platform / agent 只作记录（claimed），
      // 不参与任何判定分支；cwd 优先取宿主可信上下文的 workdir。放宽类分支（跳过、受管放行、
      // 降级为只记录、结束本轮）只由宿主私有通道（carlos/assistant-turn 等）或进程内插件触发。
      const claimed = { platform: typeof a.platform === 'string' ? a.platform.slice(0, 40) : null, agent: typeof a.agent === 'string' ? a.agent.slice(0, 40) : null }
      const hostCwd = context && typeof context.workdir === 'string' && context.workdir ? context.workdir : (typeof a.cwd === 'string' ? a.cwd : '')
      const base = { sid: hostSid || String(a.sessionId || ''), untrusted: true, hostCwd, cwd: hostCwd }
      if (!base.sid) return fail('缺少 sessionId')
      try {
        if (a.op === 'user_message') {
          const r = onUserMessage({ ...base, text: String(a.text || '') })
          return ok({ op: a.op, ...r, claimed })
        }
        if (a.op === 'tool_event') {
          const use = extractCindyToolUse(a.event)
          if (!use) return ok({ op: a.op, recorded: false, reason: 'not_tool_use_or_unparsed' })
          const r = onToolBefore({ ...base, tool: use.tool, input: use.input, observe: true })
          return ok({ op: a.op, recorded: r.targets.length > 0, tool: use.tool, files: r.targets.length, truncated: use.truncated })
        }
        if (a.op === 'checkpoint') {
          // 经 MCP 调用的检查点：模式恒取 checkpoint 开关本身（不因自报 platform 降级），且不结束本轮。
          // Cindy 出口钩子的“较弱者 + 当场收尾”语义只在宿主私有方法 carlos/assistant-turn 里生效。
          const r = await onIdle({ ...base })
          return ok({ op: a.op, ran: r.ran, passed: r.ok, text: r.text, capped: r.capped, reasons: r.reasons, findings: r.findings, claimed })
        }
        if (a.op === 'status') {
          const cfg = loadConfig({})
          const events = readEvents(process.env).slice(-(a.limit || 20))
          return ok({ op: a.op, session: sessionSummary(base.sid), features: cfg.features, degraded: cfg.degraded || null, events })
        }
        return fail('未知 op：' + a.op)
      } catch (e) {
        return fail('判定核心降级：' + String((e && e.message) || e).slice(0, 160))
      }
    },
  },
]
export { TOOLS }
