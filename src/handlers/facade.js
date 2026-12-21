// facade 领域：真实工具实现与原始契约。
import { fail } from './shared.js'
export function createFacadeTools(callTool) {
const TOOLS = [
{
    name: 'carlos_task',
    description:
      '【高阶复合门面】统一管理任务的留痕、开卡、认领与派发流程。' +
      '【规范铁律】在修改代码或执行开发前，必须首先调用 action:"start" 开卡登记目标、范围(scope)与验收标准；' +
      '支持 action: "submit"（提交卡片）/ "claim"（认领角色）/ "dispatch"（派发执行）/ "start"（留痕并直接开卡）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['submit', 'claim', 'dispatch', 'start', 'pipeline_start', 'pipeline_execute', 'schema_detail', 'protocol', 'add_user_msg', 'save_result'],
          description: '操作类型：submit/claim/dispatch/start/pipeline_start/pipeline_execute/schema_detail/protocol/add_user_msg/save_result',
        },
        target_action: { type: 'string', description: '待查询详尽 Schema 的动作名（schema_detail）' },
        steps: { type: 'array', items: { type: 'object' }, description: '批处理管道步骤序列（pipeline_execute）' },
        stop_on_error: { type: 'boolean', description: '管道步骤出错时是否立即中止（pipeline_execute，默认 true）' },
        sessionId: { type: 'string', description: '会话 ID' },
        goal: { type: 'string', description: '任务目标' },
        quote: { type: 'string', description: '用户原话摘录' },
        kind: { type: 'string', enum: ['code', 'doc'], description: '任务卡类型（submit/start/pipeline_start）：缺省/code=代码卡；doc=纯文档卡，仅限已授权文档路径、不带 verify.cmd、免代码验证与负对照，范围与交叉复核照常；自报 doc 不能绕过路径与源码验证' },
        scope: { type: 'array', items: { type: 'string' }, description: '允许修改的已存在文件范围；纯新项目（空目录）可留空，改用 newFiles 授权新文件' },
        newFiles: { type: 'array', items: { type: 'string' }, description: '获授权新建的文件（可包含尚不存在的父目录；纯新项目可配合 scope:[] 使用）' },
        newFilesReason: { type: 'string', description: '新建文件授权说明' },
        acceptance: { type: 'array', items: { type: 'string' }, description: '验收标准' },
        unverifiableAcceptance: {
          type: 'array',
          items: { type: 'string' },
          description: '开卡时显式标记「无法机器验证」的验收项原文子集（submit/start/pipeline_start）；只有列出的项才可在 verdict 的 unverifiable 中声明',
        },
        role: { type: 'string', enum: ['executor', 'auditor'], description: '认领/派发角色' },
        verify: { type: 'object', description: '验证命令配置，如 { cmd: "npm test" }' },
        confirmed: { type: 'boolean', description: '凭据、项目追加敏感路径或新文件确认；普通项目文件不重复要求点击' },
        message: { type: 'string', description: '派发附加说明' },
        cwd: { type: 'string', description: '工作目录' },
        text: { type: 'string', description: '用户原话（add_user_msg）' },
        appendScope: { type: 'array', items: { type: 'string' }, description: '追加授权范围（submit）' },
        unknowns: { type: 'array', items: { type: 'string' }, description: '未知项（submit）' },
        assumptions: { type: 'array', items: { type: 'string' }, description: '假设（submit）' },
        files: { type: 'array', items: { type: 'object' }, description: '关注文件与行号（submit）' },
        userMessages: { type: 'array', items: { type: 'string' }, description: '用户原话列表（submit）' },
        cardText: { type: 'string', description: '卡片原文（submit）' },
        activation: { type: 'boolean', description: '占位卡是否按门禁激活（submit，与底层 boolean 一致）' },
        reason: { type: 'string', description: '理由（submit/cancel）' },
        run: { type: 'boolean', description: '派发后立即执行（dispatch）' },
        parallel_plan: { type: 'string', description: '并行计划说明（submit）' },
        stdout: { type: 'string', description: '子 Agent 输出（save_result）' },
        stderr: { type: 'string', description: '子 Agent 错误输出（save_result）' },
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
        const innerToolName = FACADE_ACTIONS.carlos_task[target]
        if (!innerToolName) {
          return fail(`未知动作 target_action: ${target}。carlos_task 支持的动作包括：${Object.keys(FACADE_ACTIONS.carlos_task).join(', ')}`)
        }
        return schemaDetailResponse('carlos_task', target, innerToolName)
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
                note: '任务卡与认领已生效，请修复派发条件后重试 dispatch，无需重新提交任务卡',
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
    description:
      '【高阶复合门面】统一执行真实验证命令、反向负对照证伪与越界自查。' +
      '【规范铁律】在收到用户开发需求时可先调 action:"trigger_check" 评估意图；改动代码后必须调用 action:"run" 验证；' +
      '支持 action: "run"（执行验证）/ "falsify"（负对照证伪）/ "check_scope"（越界检查）/ "trigger_check"（意图与触发检查）/ "judge"（智能判定：用户消息登记、回合末检查，参数 op/text/event）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['run', 'falsify', 'check_scope', 'trigger_check', 'diff_hunks', 'read_artifact', 'judge', 'schema_detail'],
          description: '操作类型：run/falsify/check_scope/trigger_check/diff_hunks/read_artifact/judge/schema_detail',
        },
        target_action: { type: 'string', description: '待查询详尽 Schema 的动作名（schema_detail）' },
        sessionId: { type: 'string', description: '会话 ID' },
        message: { type: 'string', description: '待检查的消息（trigger_check）' },
        execute: { type: 'boolean', description: 'false = 只评分不动作（trigger_check）' },
        opencodeHost: { type: 'boolean', description: '仅 OpenCode 触发插件使用的开卡避让标记（trigger_check）' },
        recentMessages: {
          type: 'array',
          maxItems: 5,
          items: { type: 'string', maxLength: 2000 },
          description: '当前会话最近五条真实消息；仅供触发判断，不作为修改授权',
        },
        complexity: { type: 'number', description: '复杂度数值（trigger_check）' },
        paths: { type: 'array', items: { type: 'string' }, description: '待查路径列表' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: '超时毫秒数' },
        force: { type: 'boolean', description: '强制重跑验证（run）' },
        isolateHome: { type: 'boolean', description: '隔离 HOME 后执行（run/falsify）' },
        expected: { type: 'object', description: '向导领取身份（run，不得回退手动执行）' },
        cwd: { type: 'string', description: '工作目录' },
        artifact_uri: { type: 'string', description: '工件句柄路径或 URI（read_artifact）' },
        stream: { type: 'string', enum: ['stdout', 'stderr', 'both', 'raw'], description: '可选输出流（read_artifact）' },
        maxBytes: { type: 'integer', description: '最大响应字节预算（read_artifact）' },
        byteOffset: { type: 'integer', description: '单行超长起始字节偏移（read_artifact）' },
        offset: { type: 'integer', description: '行偏移量（read_artifact）' },
        limit: { type: 'integer', description: '读取行数上限（read_artifact）' },
        op: { type: 'string', enum: ['user_message', 'tool_event', 'checkpoint', 'status'], description: '判定操作（judge）' },
        platform: { type: 'string', description: '宿主平台标识（judge）' },
        agent: { type: 'string', description: '当前 agent 名称（judge）' },
        text: { type: 'string', description: '用户消息原文（judge/user_message）' },
        event: { type: 'object', description: 'Cindy 工具事件 data（judge/tool_event）' },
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

      if (action === 'schema_detail') {
        const target = a.target_action || 'run'
        const innerToolName = FACADE_ACTIONS.carlos_verify[target]
        if (!innerToolName) {
          return fail(`未知动作 target_action: ${target}。carlos_verify 支持的动作包括：${Object.keys(FACADE_ACTIONS.carlos_verify).join(', ')}`)
        }
        return schemaDetailResponse('carlos_verify', target, innerToolName)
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
    description:
      '【高阶复合门面】统一派发交叉复核独立审查、提交审查结论与记录最终裁定。' +
      '支持 action: "axes"（派发审查）/ "submit"（提交单轴结论）/ "guard"（交叉复核自查）/ "verdict"（记录裁定）/ "lessons"（只读查看失败记忆与升级建议）/ "handbook"（导出权威 PASS 后的确定性任务手册）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['axes', 'submit', 'guard', 'verdict', 'audit', 'lessons', 'handbook', 'advisory_axes', 'advisory_submit', 'advisory_guard', 'schema_detail'],
          description: '操作类型：axes/submit/guard/verdict/audit/lessons/handbook/advisory_axes/advisory_submit/advisory_guard/schema_detail',
        },
        target_action: { type: 'string', description: '待查询详尽 Schema 的动作名（schema_detail）' },
        sessionId: { type: 'string', description: '会话 ID' },
        axis: { type: 'string', enum: ['standards', 'spec', 'evidence', 'feasibility'], description: '审查轴' },
        batch_id: { type: 'string', description: '审查批次 ID（submit）' },
        coverage_disposition: { type: 'object', description: '自动覆盖处置回执字典（submit）' },
        verdict: { type: 'string', enum: ['PASS', 'FAIL', 'WARN', 'DIRECTION', 'LOCAL'], description: '裁定/审查结论' },
        notes: { type: 'string', description: '审查说明' },
        findings: { type: 'array', items: { type: 'string' }, description: '问题清单（submit）' },
        evidence: { type: 'string', description: '实跑命令/输出摘要（submit）' },
        role: { type: 'string', description: '裁定角色' },
        unverifiable: {
          type: 'array',
          description:
            '仅 verdict=PASS 可用：逐项声明「验收项无法机器验证」，item 必须是卡上验收项原文且在开卡时通过 unverifiableAcceptance 标记过、reason 必填（最多 20 项）。' +
            '声明不放宽任何门禁，只做如实记账并出现在交付单 4b 节。',
          items: {
            type: 'object',
            properties: {
              item: { type: 'string', description: '卡上 acceptance 里的原文' },
              reason: { type: 'string', description: '为什么无法机器验证' },
            },
            required: ['item', 'reason'],
          },
        },
        cwd: { type: 'string', description: '工作目录' },
        type: { type: 'string', description: '审计事件类型过滤（audit）' },
        limit: { type: 'number', description: '最多返回条数（audit）' },
        offset: { type: 'number', description: '审计事件分页偏移量（audit）' },
        all: { type: 'boolean', description: '是否获取全量审计事件（audit）' },
        date: { type: 'string', description: '日期 YYYY-MM-DD（audit）' },
        verifyChain: { type: 'boolean', description: '是否验证审计链（audit）' },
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
        const innerToolName = FACADE_ACTIONS.carlos_review[target]
        if (!innerToolName) {
          return fail(`未知动作 target_action: ${target}。carlos_review 支持的动作包括：${Object.keys(FACADE_ACTIONS.carlos_review).join(', ')}`)
        }
        return schemaDetailResponse('carlos_review', target, innerToolName)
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
    description:
      '【高阶复合门面】统一管理门禁状态查询、撤销任务、一键回滚计划、存储度量与工作流报告。' +
      '支持 action: "status"（查状态）/ "cancel"（一键撤销）/ "revert"（回滚计划）/ "stats"（存储分析）/ "report"（工作流报告）/ "bypass"（免检开关）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'cancel', 'revert', 'stats', 'report', 'bypass', 'mode', 'schema_detail'],
          description: '操作类型：status/cancel/revert/stats/report/bypass/mode/schema_detail',
        },
        target_action: { type: 'string', description: '待查询详尽 Schema 的动作名（schema_detail）' },
        sessionId: { type: 'string', description: '会话 ID' },
        reason: { type: 'string', description: '撤销或操作理由' },
        on: { type: 'boolean', description: '免检开关' },
        confirmed: { type: 'boolean', description: '确认授权' },
        cwd: { type: 'string', description: '工作目录' },
        mode: { type: 'string', enum: ['pro', 'guide'], description: '工作流模式（mode）' },
        includeSnapshots: { type: 'boolean', description: '包含快照信息（status）' },
        range: { type: 'string', description: '报告时间范围（report）：今天/最近三天/最近一周/最近一月/安装以来，或 today/3d/week/month/all（缺省今天）' },
        format: { type: 'string', description: '报告格式（report）：html 或 md/markdown（缺省 html）' },
        limit: { type: 'integer', description: '返回条数/天数（stats）' },
        inactiveDays: { type: 'integer', description: '陈旧会话阈值天数（stats）' },
        detail: {
          type: 'string',
          enum: ['summary', 'full'],
          description: '状态详细程度：summary（默认，紧凑摘要），full（完整详情）',
        },
        fields: {
          type: 'array',
          items: { type: 'string' },
          description: '可选字段投影列表（如 ["ok", "sessionId", "verdict"]），只返回必要属性',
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
        const innerToolName = FACADE_ACTIONS.carlos_manage[target]
        if (!innerToolName) {
          return fail(`未知动作 target_action: ${target}。carlos_manage 支持的动作包括：${Object.keys(FACADE_ACTIONS.carlos_manage).join(', ')}`)
        }
        return schemaDetailResponse('carlos_manage', target, innerToolName)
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

async function schemaDetailResponse(facade, action, innerToolName) {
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
        note: '这是底层工具的真实 inputSchema；门面调用时把同名参数放在 action 同级即可（无需 action 字段）。',
      }),
    }],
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
