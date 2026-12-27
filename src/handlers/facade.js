// facade 领域：真实工具实现与原始契约。
import path from 'node:path'
import { fail, audit, FLOW_HOME } from './shared.js'
import { resolveLocale, tr } from '../i18n.js'
import { flowHome as resolveFlowHome } from '../judge/home.js'
export function createFacadeTools(callTool) {
const TOOLS = [
{
    name: 'carlos_task',
    description: '任务门面：开卡 submit/start、认领 claim、派发 dispatch；修改代码前先 action:"start" 登记目标、scope 与验收标准。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['submit', 'claim', 'dispatch', 'start', 'pipeline_start', 'pipeline_execute', 'schema_detail', 'protocol', 'add_user_msg', 'save_result'],
          description: '动作：submit/claim/dispatch/start/pipeline_start/pipeline_execute/schema_detail/protocol/add_user_msg/save_result',
        },
        target_action: { type: 'string', description: 'schema_detail 的目标动作' },
        steps: { type: 'array', items: { type: 'object' }, description: 'pipeline_execute 步骤' },
        stop_on_error: { type: 'boolean', description: 'pipeline_execute 出错即停（默认 true）' },
        sessionId: { type: 'string', description: '会话 ID（OpenCode 需显式传当前 sessionID）' },
        goal: { type: 'string', description: '任务目标' },
        quote: { type: 'string', description: '用户原话摘录' },
        kind: { type: 'string', enum: ['code', 'doc'], description: 'code（默认）或 doc（纯文档卡：仅文档路径、无 verify/falsify）' },
        scope: { type: 'array', items: { type: 'string' }, description: '允许修改的已存在文件；纯新项目可留空并用 newFiles' },
        newFiles: { type: 'array', items: { type: 'string' }, description: '允许新建的文件（相对仓库根）' },
        newFilesReason: { type: 'string', description: '新建文件授权说明' },
        acceptance: { type: 'array', items: { type: 'string' }, description: '验收标准' },
        unverifiableAcceptance: {
          type: 'array',
          items: { type: 'string' },
          description: '开卡时声明无法机器验证的验收项原文子集',
        },
        role: { type: 'string', enum: ['executor', 'auditor'], description: '角色' },
        verify: { type: 'object', description: '验证配置，如 { cmd: "npm test" }' },
        confirmed: { type: 'boolean', description: '敏感路径/新文件是否已获用户确认' },
        message: { type: 'string', description: '派发说明' },
        cwd: { type: 'string', description: '工作目录' },
        text: { type: 'string', description: '用户原话（add_user_msg）' },
        appendScope: { type: 'array', items: { type: 'string' }, description: '追加授权范围（submit）' },
        unknowns: { type: 'array', items: { type: 'string' }, description: '未知项' },
        assumptions: { type: 'array', items: { type: 'string' }, description: '假设' },
        files: { type: 'array', items: { type: 'object' }, description: '关注文件与行号' },
        userMessages: { type: 'array', items: { type: 'string' }, description: '用户原话列表' },
        cardText: { type: 'string', description: 'FLOW_CARD 原文' },
        activation: { type: 'boolean', description: '是否自动激活占位卡' },
        reason: { type: 'string', description: '理由（submit/cancel）' },
        run: { type: 'boolean', description: '派发后立即生成 prompt_file（dispatch）' },
        parallel_plan: { type: 'string', description: '并行计划说明' },
        stdout: { type: 'string', description: '子 Agent 输出（save_result）' },
        stderr: { type: 'string', description: '子 Agent 错误（save_result）' },
        code: { type: 'number', description: '退出码（save_result）' },
      },
      required: ['action'],
    },
    handler: async (args, context, runtime) => {
      const a = args || {}
      const action = a.action || 'submit'
      const {
        sessionId,
        goal,
        quote,
        scope,
        newFiles,
        newFilesReason,
        acceptance,
        role,
        verify,
        confirmed,
        message,
        cwd,
      } = a
      void sessionId
      void goal
      void quote
      void scope
      void newFiles
      void newFilesReason
      void acceptance
      void a.unverifiableAcceptance
      void role
      void verify
      void confirmed
      void message
      void cwd
      void a.text
      void a.kind
      void a.appendScope
      void a.unknowns
      void a.assumptions
      void a.files
      void a.userMessages
      void a.cardText
      void a.activation
      void a.reason
      void a.run
      void a.parallel_plan
      void a.stdout
      void a.stderr
      void a.code
      void a.target_action
      void a.steps
      void a.stop_on_error

      function parseToolResult(res) {
        if (!res) return { ok: false, message: '未收到工具响应' }
        if (res.isError === true) {
          const rawText = (res.content && res.content[0] && res.content[0].text) || '工具执行出错'
          return { ok: false, message: rawText, isError: true }
        }
        const rawText = (res.content && res.content[0] && res.content[0].text) || ''
        try {
          return JSON.parse(rawText)
        } catch {
          // 非 JSON 回执不能作为成功证据，必须失败关闭。
          return { ok: false, message: '工具响应不是有效 JSON', raw: rawText }
        }
      }

      if (action === 'schema_detail') {
        const target = a.target_action || 'start'
        return schemaDetailFor('carlos_task', target)
      }

      if (action === 'pipeline_execute') {
        const rawSteps = Array.isArray(a.steps) ? a.steps : []
        if (rawSteps.length === 0) {
          const mockCheck = await callTool('flow_submit_requirement', {}, context, runtime)
          if (mockCheck && mockCheck.routed) return mockCheck
          return fail('pipeline_execute 缺少有效的 steps 步骤数组')
        }
        const stopOnError = a.stop_on_error !== false
        const executionResults = []
        let hasFailure = false
        const sid = sessionId || (rawSteps[0] && rawSteps[0].sessionId) || 'unknown'

        for (let i = 0; i < rawSteps.length; i++) {
          const stepItem = rawSteps[i]
          if (!stepItem || typeof stepItem !== 'object') {
            const errRes = { ok: false, step_index: i, error: '步骤参数必须是非空对象' }
            executionResults.push(errRes)
            if (stopOnError) { hasFailure = true; break }
            continue
          }

          const stepTool = stepItem.tool || stepItem.name || 'carlos_task'
          const stepAction = stepItem.action || (stepItem.args && stepItem.args.action) || 'start'
          const stepArgs = { ...(stepItem.args || stepItem) }
          delete stepArgs.tool
          delete stepArgs.name
          if (!stepArgs.sessionId) stepArgs.sessionId = sid

          let stepRes
          if (stepTool.startsWith('carlos_')) {
            const facadeList = createFacadeTools(callTool)
            const targetFacade = facadeList.find(f => f.name === stepTool)
            if (targetFacade) {
              stepRes = await targetFacade.handler({ ...stepArgs, action: stepAction }, context, runtime)
            } else {
              stepRes = { isError: true, content: [{ type: 'text', text: `未知门面工具: ${stepTool}` }] }
            }
          } else {
            stepRes = await callTool(stepTool, stepArgs, context, runtime)
          }

          const parsed = parseToolResult(stepRes)
          executionResults.push({
            step_index: i,
            tool: stepTool,
            action: stepAction,
            result: parsed,
            ok: parsed.ok === true,
          })

          if (parsed.ok !== true) {
            hasFailure = true
            if (stopOnError) break
          }
        }

        const summarizedResults = executionResults.map(r => ({
          step_index: r.step_index,
          tool: r.tool,
          action: r.action,
          ok: r.ok,
          ...(r.ok ? (r.result?.prompt ? { prompt: r.result.prompt } : r.result?.verdict ? { verdict: r.result.verdict } : r.result?.tier ? { tier: r.result.tier } : {}) : { error: r.result?.reason || r.result?.message || r.result?.error || '执行失败' }),
        }))

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: !hasFailure,
              pipeline: 'pipeline_execute',
              total_steps: rawSteps.length,
              executed_steps: executionResults.length,
              completed_ok: !hasFailure,
              results: a.detail === 'full' ? executionResults : summarizedResults,
            }),
          }],
          isError: hasFailure,
        }
      }

      if (action === 'pipeline_start') {
        const sid = sessionId || 'unknown'
        const roleToClaim = role || 'executor'
        const steps = {}

        // Step 1: Submit (留痕)
        const submitArgs = { ...args }
        delete submitArgs.action
        delete submitArgs.role
        delete submitArgs.message
        delete submitArgs.run
        const submitRes = await callTool('flow_submit_requirement', submitArgs, context, runtime)
        if (submitRes && submitRes.routed) {
          // mock router in testing harness
          return submitRes
        }
        const submitJson = parseToolResult(submitRes)
        steps.submit = submitJson
        if (!submitJson || submitJson.ok !== true) {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: false,
                pipeline: 'pipeline_start',
                failed_step: 'submit',
                error: (submitJson && (submitJson.reason || submitJson.message)) || '留痕提交失败',
                steps,
              }, null, 2),
            }],
            isError: true,
          }
        }

        // Step 2: Claim (认领名额)
        const claimArgs = { sessionId: sid, role: roleToClaim }
        const claimRes = await callTool('flow_claim', claimArgs, context, runtime)
        const claimJson = parseToolResult(claimRes)
        steps.claim = claimJson
        if (!claimJson || claimJson.ok !== true) {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: false,
                pipeline: 'pipeline_start',
                failed_step: 'claim',
                error: (claimJson && (claimJson.reason || claimJson.message)) || '角色认领失败',
                steps,
              }, null, 2),
            }],
            isError: true,
          }
        }

        // Step 3: Dispatch (派发执行)
        const dispatchArgs = {
          sessionId: sid,
          role: roleToClaim,
          message: a.message,
          cwd: a.cwd,
          run: a.run,
        }
        const dispatchRes = await callTool('flow_dispatch', dispatchArgs, context, runtime)
        const dispatchJson = parseToolResult(dispatchRes)
        steps.dispatch = dispatchJson
        if (!dispatchJson || dispatchJson.ok !== true) {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: false,
                pipeline: 'pipeline_start',
                failed_step: 'dispatch',
                error: (dispatchJson && (dispatchJson.reason || dispatchJson.message)) || '任务派发失败',
                note: tr(resolveLocale(a), 'facade.dispatch_note', '任务卡与认领已生效，请修复派发条件后重试 dispatch，无需重新提交任务卡'),
                steps,
              }, null, 2),
            }],
            isError: true,
          }
        }

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              pipeline: 'pipeline_start',
              steps,
              prompt: dispatchJson.prompt,
              snapshot_count: Array.isArray(dispatchJson.snapshot) ? dispatchJson.snapshot.length : 0,
            }, null, 2),
          }],
        }
      }

      const targetTool = FACADE_ACTIONS.carlos_task[action]
      if (!targetTool) return fail('未知 action：' + action)
      const forwarded = { ...args }
      delete forwarded.action
      return callTool(targetTool, forwarded, context, runtime)
    },
  },
{
    name: 'carlos_verify',
    description: '验证门面：run 跑 verify.cmd、falsify 负对照、check_scope 越界自查、trigger_check 触发检查、judge 判定、read_artifact 读工件。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['run', 'falsify', 'check_scope', 'trigger_check', 'diff_hunks', 'read_artifact', 'judge', 'schema_detail', 'experience'],
          description: '动作：run/falsify/check_scope/trigger_check/diff_hunks/read_artifact/judge/schema_detail/experience',
        },
        target_action: { type: 'string', description: 'schema_detail 的目标动作' },
        sessionId: { type: 'string', description: '会话 ID（OpenCode 需显式传当前 sessionID）' },
        message: { type: 'string', description: '待检查消息（trigger_check）' },
        execute: { type: 'boolean', description: 'false 只评分不动作（trigger_check）' },
        opencodeHost: { type: 'boolean', description: 'OpenCode 触发避让标记（trigger_check）' },
        recentMessages: {
          type: 'array',
          maxItems: 5,
          items: { type: 'string', maxLength: 2000 },
          description: '最近五条真实消息，仅用于触发判断',
        },
        complexity: { type: 'number', description: '复杂度（trigger_check）' },
        paths: { type: 'array', items: { type: 'string' }, description: '待查路径' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: '超时毫秒' },
        force: { type: 'boolean', description: '强制重跑验证（run）' },
        isolateHome: { type: 'boolean', description: '隔离 HOME（run/falsify）' },
        expected: { type: 'object', description: '向导领取身份（run）' },
        cwd: { type: 'string', description: '工作目录' },
        artifact_uri: { type: 'string', description: '工件句柄或 URI（read_artifact）' },
        stream: { type: 'string', enum: ['stdout', 'stderr', 'both', 'raw'], description: '输出流（read_artifact）' },
        maxBytes: { type: 'integer', description: '单次读取字节上限（read_artifact）' },
        byteOffset: { type: 'integer', description: '超长行起始字节偏移（read_artifact）' },
        offset: { type: 'integer', description: '行偏移（read_artifact）' },
        limit: { type: 'integer', description: '读取行数上限（read_artifact）' },
        op: { type: 'string', enum: ['user_message', 'tool_event', 'checkpoint', 'status'], description: 'judge 操作' },
        platform: { type: 'string', description: '宿主平台（judge）' },
        agent: { type: 'string', description: '当前 agent（judge）' },
        text: { type: 'string', description: '用户消息原文（judge）' },
        event: { type: 'object', description: 'Cindy 工具事件（judge/tool_event）' },
        experience_op: { type: 'string', enum: ['list', 'confirm', 'reject', 'delete'], description: '经验候选操作（experience）' },
        candidate_id: { type: 'string', description: '候选 id（experience）' },
        note: { type: 'string', description: '依据/理由（experience）' },
      },
      required: ['action'],
    },
    handler: async (args, context, runtime) => {
      const a = args || {}
      const action = a.action || 'run'
      const { sessionId, paths, timeoutMs, cwd } = a
      void sessionId
      void paths
      void timeoutMs
      void cwd
      void a.message
      void a.force
      void a.isolateHome
      void a.expected
      void a.execute
      void a.opencodeHost
      void a.complexity
      void a.recentMessages
      void a.artifact_uri
      void a.stream
      void a.maxBytes
      void a.byteOffset
      void a.offset
      void a.limit
      void a.target_action
      void a.op
      void a.platform
      void a.agent
      void a.event
      void a.experience_op
      void a.candidate_id
      void a.note

      if (action === 'schema_detail') {
        const target = a.target_action || 'run'
        return schemaDetailFor('carlos_verify', target)
      }

      if (action === 'experience') {
        return experienceAction(a, context, sessionId, cwd)
      }

      const targetTool = FACADE_ACTIONS.carlos_verify[action]
      if (!targetTool) return fail('未知 action：' + action)
      // 注意：`text`（judge/user_message 的用户消息原文）与其它参数一样，随下面的 {...args}
      // 原样转发给底层工具，这里不单独读取；schema 声明与转发口径保持一致。
      const forwarded = { ...args }
      delete forwarded.action
      return callTool(targetTool, forwarded, context, runtime)
    },
  },
{
    name: 'carlos_review',
    description: '审查门面：axes 派发交叉复核、submit 提交轴结论、guard 自查、verdict 记录裁定、audit 查审计、lessons 查失败记忆、handbook 导出任务手册。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['axes', 'submit', 'guard', 'verdict', 'audit', 'lessons', 'handbook', 'advisory_axes', 'advisory_submit', 'advisory_guard', 'schema_detail'],
          description: '动作：axes/submit/guard/verdict/audit/lessons/handbook/advisory_axes/advisory_submit/advisory_guard/schema_detail',
        },
        target_action: { type: 'string', description: 'schema_detail 的目标动作' },
        sessionId: { type: 'string', description: '会话 ID（OpenCode 需显式传当前 sessionID）' },
        axis: { type: 'string', enum: ['standards', 'spec', 'evidence', 'feasibility'], description: '审查轴' },
        batch_id: { type: 'string', description: '审查批次 ID（submit）' },
        coverage_disposition: { type: 'object', description: '覆盖处置回执（submit）' },
        verdict: { type: 'string', enum: ['PASS', 'FAIL', 'WARN', 'DIRECTION', 'LOCAL'], description: '裁定/结论' },
        notes: { type: 'string', description: '说明' },
        findings: { type: 'array', items: { type: 'string' }, description: '问题清单（submit）' },
        evidence: { type: 'string', description: '实跑证据摘要（submit）' },
        role: { type: 'string', description: '裁定角色' },
        unverifiable: {
          type: 'array',
          description: '仅 verdict=PASS 可用：逐项声明无法机器验证的验收项（item 须为卡上原文且已标记，reason 必填，最多 20 项）',
          items: {
            type: 'object',
            properties: {
              item: { type: 'string', description: 'acceptance 原文' },
              reason: { type: 'string', description: '无法机器验证的原因' },
            },
            required: ['item', 'reason'],
          },
        },
        cwd: { type: 'string', description: '工作目录' },
        type: { type: 'string', description: '审计事件类型（audit）' },
        limit: { type: 'number', description: '返回条数（audit）' },
        offset: { type: 'number', description: '分页偏移（audit）' },
        all: { type: 'boolean', description: '全量审计（audit）' },
        date: { type: 'string', description: '日期 YYYY-MM-DD（audit）' },
        verifyChain: { type: 'boolean', description: '校验审计链（audit）' },
        fields: {
          type: 'array',
          items: { type: 'string' },
          description: '可选字段投影列表（如 ["ok", "total", "events"]），按需精简返回',
        },
        advisoryId: { type: 'string', description: '调研/方案互审 ID（advisory_submit/advisory_guard）' },
        question: { type: 'string', description: '本次调研/方案的问题（advisory_axes）' },
        level: { type: 'string', enum: ['none', 'single', 'dual'], description: '互审强度（advisory_axes，缺省按规则判定）' },
        claims: { type: 'array', items: { type: 'object' }, description: '声明清单（advisory_axes）' },
        report: { type: 'object', description: '结构化报告/方案（advisory_axes）' },
        artifact: { type: 'string', enum: ['research', 'plan'], description: '交付物类型（advisory_axes）' },
        canary: { type: 'boolean', description: '注入已知缺陷检验审核（advisory_axes，内部用）' },
      },
      required: ['action'],
    },
    handler: async (args, context, runtime) => {
      const a = args || {}
      const action = a.action || 'verdict'
      const { sessionId, axis, verdict, notes, role, cwd } = a
      void sessionId
      void axis
      void a.batch_id
      void a.coverage_disposition
      void verdict
      void notes
      void role
      void cwd
      void a.findings
      void a.evidence
      void a.type
      void a.limit
      void a.offset
      void a.all
      void a.date
      void a.verifyChain
      void a.limit
      void a.date
      void a.verifyChain
      void a.advisoryId
      void a.fields
      void a.question
      void a.level
      void a.claims
      void a.report
      void a.artifact
      void a.unverifiable
      void a.canary
      void a.target_action

      if (action === 'schema_detail') {
        const target = a.target_action || 'verdict'
        return schemaDetailFor('carlos_review', target)
      }

      const targetTool = FACADE_ACTIONS.carlos_review[action]
      if (!targetTool) return fail('未知 action：' + action)
      const forwarded = { ...args }
      delete forwarded.action
      if (action === 'lessons') forwarded.type = 'failure_memory_lessons'
      return callTool(targetTool, forwarded, context, runtime)
    },
  },
{
    name: 'carlos_manage',
    description: '管理门面：status 查状态、mode 切换小白/专业模式（mode:"guide"|"pro"）、cancel/revert/stats/report/bypass；请传 sessionId。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'cancel', 'revert', 'stats', 'report', 'bypass', 'mode', 'schema_detail'],
          description: '动作：status/cancel/revert/stats/report/bypass/mode/schema_detail',
        },
        target_action: { type: 'string', description: 'schema_detail 的目标动作' },
        sessionId: { type: 'string', description: '会话 ID（OpenCode 需显式传当前 sessionID）' },
        reason: { type: 'string', description: '理由' },
        on: { type: 'boolean', description: '免检开关' },
        confirmed: { type: 'boolean', description: '确认授权' },
        cwd: { type: 'string', description: '工作目录' },
        mode: { type: 'string', enum: ['pro', 'guide'], description: '模式' },
        includeSnapshots: { type: 'boolean', description: '包含快照（status）' },
        range: { type: 'string', description: '报告范围（report）：today/3d/week/month/all 或中文' },
        format: { type: 'string', description: '报告格式：html 或 md（report）' },
        limit: { type: 'integer', description: '条数/天数（stats）' },
        inactiveDays: { type: 'integer', description: '陈旧阈值天数（stats）' },
        detail: {
          type: 'string',
          enum: ['summary', 'full'],
          description: '状态详细度：summary 默认，full 完整',
        },
        fields: {
          type: 'array',
          items: { type: 'string' },
          description: '字段投影列表',
        },
      },
      required: ['action'],
    },
    handler: async (args, context, runtime) => {
      const a = args || {}
      const action = a.action || 'status'
      const { sessionId, reason, on, confirmed, cwd } = a
      void sessionId
      void reason
      void on
      void confirmed
      void cwd
      void a.mode
      void a.includeSnapshots
      void a.limit
      void a.inactiveDays
      void a.detail
      void a.fields
      void a.target_action
      void a.range
      void a.format

      if (action === 'schema_detail') {
        const target = a.target_action || 'status'
        return schemaDetailFor('carlos_manage', target)
      }

      const targetTool = FACADE_ACTIONS.carlos_manage[action]
      if (!targetTool) return fail('未知 action：' + action)
      const forwarded = { ...args }
      delete forwarded.action
      return callTool(targetTool, forwarded, context, runtime)
    },
  },
]
return TOOLS
}

/**
 * 门面动作路由表（阶段三）。
 *
 * 冻结口径：每个底层能力都必须能通过**恰好一个**门面动作到达，
 * 这样“外部只暴露四个门面”不等于“少了能力”。
 */
// schema_detail 必须给**真实** inputSchema：
// 旧实现直接返回 flow_protocol 的静态协议文本，却把描述写成「专用参数 Schema」——
// Agent 拿到后以为参数已给出，实际仍要猜（2026-12 实测被明确指为「假 Schema」）。
// 底层工具就在同一个包里，按名字查表即可。
const INNER_MODULES = ['./gate.js', './verify.js', './audit.js', './infra.js', './advisory.js', './task-handbook.js', './report.js', './judge.js']
async function findInnerTool(name) {
  for (const mod of INNER_MODULES) {
    try {
      const m = await import(mod)
      const hit = (m.TOOLS || []).find((t) => t && t.name === name)
      if (hit) return hit
    } catch {
      /* 可吞：模块缺失时继续找下一个，最终由调用方报「找不到」 */
    }
  }
  return null
}

async function schemaDetailResponse(facade, action, innerToolName, meta = {}) {
  const tool = await findInnerTool(innerToolName)
  if (!tool) return fail(`找不到底层工具 ${innerToolName} 的 Schema（门面路由表可能已过期）`)
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        ok: true,
        facade,
        action,
        target_tool: innerToolName,
        description: tool.description || '',
        inputSchema: tool.inputSchema || null,
        ...meta,
        note: meta.relocated
          ? `动作 ${action} 属于 ${facade}（不在请求的 ${meta.requested_facade}）；已按动作名定位并返回该门面的真实 inputSchema。门面调用时把同名参数放在 action 同级即可。`
          : '这是底层工具的真实 inputSchema；门面调用时把同名参数放在 action 同级即可（无需 action 字段）。',
      }),
    }],
  }
}

function resolveSchemaDetail(requestedFacade, target) {
  const own = FACADE_ACTIONS[requestedFacade] && FACADE_ACTIONS[requestedFacade][target]
  if (own) return { kind: 'own', facade: requestedFacade, action: target, target_tool: own }
  const localOwn = (FACADE_LOCAL_ACTIONS[requestedFacade] || []).includes(target)
  if (localOwn) return { kind: 'local', facade: requestedFacade, action: target }
  const matches = []
  for (const [facade, table] of Object.entries(FACADE_ACTIONS)) {
    if (facade === requestedFacade) continue
    const tool = table && table[target]
    if (tool) matches.push({ facade, action: target, target_tool: tool })
  }
  for (const [facade, local] of Object.entries(FACADE_LOCAL_ACTIONS)) {
    if (facade === requestedFacade || !local.includes(target)) continue
    matches.push({ facade, action: target, target_tool: null, local: true })
  }
  if (matches.length === 1) return { kind: 'relocated', facade: matches[0].facade, action: target, target_tool: matches[0].target_tool, local: matches[0].local === true, requested_facade: requestedFacade }
  if (matches.length > 1) return { kind: 'ambiguous', requested_facade: requestedFacade, action: target, matches }
  return { kind: 'unknown', requested_facade: requestedFacade, action: target }
}

export const FACADE_LOCAL_ACTIONS = Object.freeze({
  carlos_verify: Object.freeze(['experience']),
})

function schemaDetailAvailableActions() {
  const out = {}
  for (const [facade, table] of Object.entries(FACADE_ACTIONS)) {
    out[facade] = [...Object.keys(table), ...(FACADE_LOCAL_ACTIONS[facade] || [])]
  }
  return out
}

async function experienceAction(a, context, sessionId, cwd) {
  const locale = resolveLocale(a)
  const mod = await import('../failure-memory.js')
  const op = ['confirm', 'reject', 'delete'].includes(a.experience_op) ? a.experience_op : 'list'
  const hostCwd = context && typeof context.workdir === 'string' && context.workdir.trim() ? context.workdir.trim() : ''
  const reqCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : (typeof a.cwd === 'string' && a.cwd.trim() ? a.cwd.trim() : '')
  if (hostCwd && reqCwd && path.resolve(reqCwd) !== path.resolve(hostCwd)) {
    return fail(tr(locale, 'experience.cwd_mismatch', 'cwd 与宿主工作目录不一致，拒绝访问其他项目的经验候选'))
  }
  const expCwd = hostCwd || reqCwd || process.cwd()
  const flowHome = resolveFlowHome(process.env)
  if (op === 'list') {
    const r = mod.listCandidates({ cwd: expCwd, flowHome })
    const body = { ok: r.ok, action: 'experience', op, project: r.project || null, candidates: Array.isArray(r.candidates) ? r.candidates : [], ...(r.reason ? { reason: r.reason } : {}) }
    if (!r.ok) body.message = tr(locale, 'experience.list_failed', `读取项目经验候选失败：${r.reason || '未知原因'}`, { reason: r.reason || '未知原因' })
    return r.ok
      ? { content: [{ type: 'text', text: JSON.stringify(body) }] }
      : { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true, structuredContent: { ok: false, code: 'EXPERIENCE_LIST_FAILED', category: 'BUSINESS', message: body.message } }
  }
  const id = typeof a.candidate_id === 'string' ? a.candidate_id.trim() : ''
  const note = typeof a.note === 'string' ? a.note.trim() : ''
  if (!id) return fail(tr(locale, 'experience.candidate_id_required', `experience ${op} 需要提供 candidate_id`, { op }))
  if (!note) return fail(tr(locale, 'experience.note_required', `experience ${op} 需要提供 note（处理依据/理由）`, { op }))
  const r = op === 'confirm'
    ? mod.confirmFailureExperience(id, { cwd: expCwd, flowHome, note })
    : op === 'reject'
      ? mod.rejectFailureCandidate(id, { cwd: expCwd, flowHome, note })
      : mod.deleteFailureExperience(id, { cwd: expCwd, flowHome, note })
  const body = { ok: r.ok, action: 'experience', op, ...r }
  if (r.ok && path.resolve(FLOW_HOME) === path.resolve(flowHome)) {
    try {
      audit('run', String(sessionId || 'unknown'), {
        kind: `experience_${op}`,
        candidate_id: id,
        reason: mod.redact(note).slice(0, 200),
        project: r.project || null,
      })
    } catch (e) {
      body.gate_audit_warning = '门禁审计写入失败：' + (e && e.message ? e.message : String(e))
    }
  }
  if (!r.ok) {
    const key = op === 'confirm' ? 'experience.confirm_failed' : op === 'reject' ? 'experience.reject_failed' : 'experience.delete_failed'
    const fallback = op === 'confirm' ? `核实项目经验失败：${r.reason || '未知原因'}` : op === 'reject' ? `驳回项目经验候选失败：${r.reason || '未知原因'}` : `删除项目经验失败：${r.reason || '未知原因'}`
    body.message = tr(locale, key, fallback, { reason: r.reason || '未知原因' })
  }
  const code = `EXPERIENCE_${op.toUpperCase()}_FAILED`
  return r.ok
    ? { content: [{ type: 'text', text: JSON.stringify(body) }] }
    : { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true, structuredContent: { ok: false, code, category: 'BUSINESS', message: body.message } }
}

function schemaDetailLocal(facade, action, meta = {}) {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        ok: true,
        facade,
        action,
        target_tool: null,
        local: true,
        description: '本地门面动作：复用所属门面的参数 Schema（见该门面 inputSchema 中的经验参数）',
        inputSchema: null,
        ...meta,
        note: '这是门面本地动作，不路由到底层工具；参数名称见所属门面 inputSchema。',
      }),
    }],
  }
}

async function schemaDetailFor(requestedFacade, target) {
  const resolved = resolveSchemaDetail(requestedFacade, target)
  if (resolved.kind === 'own') return schemaDetailResponse(resolved.facade, resolved.action, resolved.target_tool)
  if (resolved.kind === 'local') return schemaDetailLocal(resolved.facade, resolved.action)
  if (resolved.kind === 'relocated') {
    if (resolved.local) return schemaDetailLocal(resolved.facade, resolved.action, { requested_facade: requestedFacade, relocated: true })
    return schemaDetailResponse(resolved.facade, resolved.action, resolved.target_tool, {
      requested_facade: requestedFacade,
      relocated: true,
    })
  }
  if (resolved.kind === 'ambiguous') {
    const matches = resolved.matches.map((m) => ({
      ...m,
      how_to_query: `${m.facade}(action:"schema_detail", target_action:"${target}")`,
    }))
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: true,
          ambiguous: true,
          requested_facade: requestedFacade,
          target_action: target,
          matches,
          note: `动作名 ${target} 在多个门面存在（不在 ${requestedFacade}）；请按 matches 中的门面重新调用 schema_detail 获取对应 Schema，不要猜测。`,
        }),
      }],
    }
  }
  const available = schemaDetailAvailableActions()
  const availableText = Object.entries(available).map(([f, list]) => `${f}: ${list.join('/')}`).join('；')
  const message = `未知动作 target_action: ${target}。它不属于 ${requestedFacade}；可用动作：${availableText}。请改传存在的动作名，或从对应门面执行 schema_detail。`
  const base = fail(message)
  return {
    ...base,
    structuredContent: {
      ok: false,
      code: 'UNKNOWN_ACTION',
      error: message,
      requested_facade: requestedFacade,
      target_action: target,
      available_actions: available,
      next: {
        code: 'UNKNOWN_ACTION',
        action: 'use_supported_schema_action',
        hint: `动作 ${target} 不存在；carlos_task/carlos_verify/carlos_review/carlos_manage 的可用动作见 available_actions。若动作属于其它门面，请从该门面调用 schema_detail；不要改为猜测参数。`,
      },
    },
  }
}

export const FACADE_ACTIONS = Object.freeze({
  carlos_task: Object.freeze({
    submit: 'flow_submit_requirement',
    start: 'flow_submit_requirement',
    pipeline_start: 'flow_submit_requirement',
    pipeline_execute: 'flow_submit_requirement',
    schema_detail: 'flow_protocol',
    claim: 'flow_claim',
    dispatch: 'flow_dispatch',
    protocol: 'flow_protocol',
    add_user_msg: 'flow_add_user_msg',
    save_result: 'flow_save_result',
  }),
  carlos_verify: Object.freeze({
    run: 'flow_run_verify',
    falsify: 'flow_falsify',
    check_scope: 'flow_check_scope',
    trigger_check: 'flow_trigger_check',
    diff_hunks: 'flow_diff_hunks',
    read_artifact: 'flow_read_artifact',
    judge: 'flow_judge',
    schema_detail: 'flow_protocol',
  }),
  carlos_review: Object.freeze({
    axes: 'flow_audit_axes',
    submit: 'flow_audit_submit',
    guard: 'flow_audit_guard',
    verdict: 'flow_verdict',
    audit: 'flow_audit',
    lessons: 'flow_audit',
    handbook: 'flow_task_handbook',
    advisory_axes: 'flow_advisory_axes',
    advisory_submit: 'flow_advisory_submit',
    advisory_guard: 'flow_advisory_guard',
    schema_detail: 'flow_protocol',
  }),
  carlos_manage: Object.freeze({
    status: 'flow_status',
    cancel: 'flow_cancel',
    revert: 'flow_revert_plan',
    stats: 'flow_stats',
    report: 'flow_report',
    bypass: 'flow_bypass',
    mode: 'flow_mode',
    schema_detail: 'flow_protocol',
  }),
})
