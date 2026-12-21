#!/usr/bin/env node
// MCP 服务入口：目录装配、参数校验、请求补偿与传输。
import { createCatalog, createExternalCatalog } from './handlers/catalog.js'
import { cleanExpiredRuns } from './state.js'
import { listActiveCardsForCwd } from './judge/card-scope.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { recordUsage } from './usage-events.cjs'

// 门面递归分发共用观察上下文，每个外层调用只追加一次本地记录。
const usageCalls = new AsyncLocalStorage()
function usageOutcome(result) {
  const texts = Array.isArray(result?.content) ? result.content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text) : []
  const details = [result?.structuredContent]
  // 兼容核心以文本 JSON 返回的有限状态字段，不持久化响应正文。
  for (const text of texts) {
    if (text.length > 65536 || !text.trimStart().startsWith('{')) continue
    try { details.push(JSON.parse(text)) } catch {}
  }
  if (details.some(detail => detail?.denied === true || detail?.decision === 'deny' || detail?.outcome === 'deny' ||
      ['SESSION_MISMATCH', 'SESSION_REQUIRED', 'SESSION_AMBIGUOUS'].includes(detail?.code))) return 'deny'
  const failed = result?.isError === true || details.some(detail => detail?.ok === false)
  // 成功的协议文档也会提到拒绝，只有失败回执才用固定措辞辅助判别。
  if (failed && texts.some(text => /已拒绝|拒绝执行|不允许|\bdenied\b|\bdeny\b/i.test(text))) return 'deny'
  return failed ? 'error' : 'allow'
}

// 启动只观察冷会话，不再根据锁外旧观察硬删幽灵目录。
try {
  cleanExpiredRuns(14)
} catch {
  /* 可吞：GC 失败不影响 MCP 服务端主线程启动 */
}
// 启动时也补一次归档调度：
// 幽灵会话保守保留；有结论的会话走「归档（移动、可搬回）」这条路；
// 而归档原先只在触发引擎里被调用，不碰触发器就永远不会发生。
// scheduleAutoPrune 自带 24h 节流 + setTimeout + timer.unref，不阻塞退出、不引入常驻进程。
try {
  import('./storage.js')
    .then((m) => m.scheduleAutoPrune?.())
    .catch(() => {})
} catch {
  /* 可吞：归档调度失败不影响启动 */
}
import {
  auditRequests,
  auditIdentity,
  preflightAuditInput,
  preflightAuditEvent,
  bindAuditVersion,
  pendingAuditEntries,
  historicalAuditEntries,
  isCurrentAuditFailure,
  recoverRequestAudit,
  log,
  ok,
  readFileSync,
  serveStdio,
  loadProjectSensitiveConfig,
  loadState,
  commitState,
  formatError,
  path,
} from './handlers/shared.js'
// 工具面（v3）：默认只暴露四个门面；底层 22 个操作仍是内部实现。
// 兼容开关：CARLOS_FLOW_TOOL_SURFACE=legacy 时恢复 26 个底层工具的对外目录。
// 分发集合必须始终包含全部底层操作：门面只是“对外可见面”，
// 其动作仍要经统一校验入口路由到内部实现。把两者混成一个数组会让
// 门面动作返回 Unknown tool（真实缺陷，已修）。
const ALL_TOOLS = createCatalog(callTool)
const LEGACY_SURFACE = String(process.env.CARLOS_FLOW_TOOL_SURFACE || '').toLowerCase() === 'legacy'
const TOOLS = LEGACY_SURFACE ? ALL_TOOLS : createExternalCatalog(callTool)
// ---- 工具去重自检 ----------------------------------------------------------
//
// ALL_TOOLS（真实路由集合）里出现两个同名工具定义时：
// 路由用 ALL_TOOLS.find((t) => t.name === name) **只取第一个匹配项**，
// 后一份健壮实现就成了永不执行的死代码 —— 而整个过程**没有任何报错**，
// 属于静默失效，非常危险。
//
// 这里在模块加载时做一次硬校验：一旦发现重名就抛出带明确信息的 Error
// （指出工具名 + 首次/重复出现的索引），让 MCP server 拒绝启动。
// 正常情况下（无重名）不产生任何副作用，直接返回 true。
function assertNoDuplicateTools(tools = ALL_TOOLS) {
  const seen = new Map() // 工具名 -> 首次出现的索引
  const dups = [] // { name, first, second }
  tools.forEach((tool, idx) => {
    const key = tool && tool.name
    if (typeof key !== 'string' || key.length === 0) {
      throw new Error(
        'TOOLS[' + idx + '] 缺少合法的 name 字段，无法完成工具去重校验',
      )
    }
    if (seen.has(key)) {
      dups.push({ name: key, first: seen.get(key), second: idx })
    } else {
      seen.set(key, idx)
    }
  })
  if (dups.length > 0) {
    const detail = dups
      .map(
        (d) =>
          '「' +
          d.name +
          '」（首次出现于 TOOLS[' +
          d.first +
          ']，重复出现于 TOOLS[' +
          d.second +
          ']）',
      )
      .join('、')
    throw new Error(
      'TOOLS 中存在重复的工具名：' +
        detail +
        ' —— 重名会导致 TOOLS.find() 只路由到第一份，后一份成为永不执行的死代码。已拒绝启动 MCP server。',
    )
  }
  return true
}

// 启动前自检：重名即拒绝启动，并打印清晰错误（不静默失效）。
try {
  assertNoDuplicateTools()
} catch (e) {
  process.stderr.write(
    '[carlos-flow] 致命错误：工具定义校验失败，MCP server 拒绝启动 —— ' +
      (e && e.message ? e.message : String(e)) +
      '\n',
  )
  throw e
}

// ---- 服务器装配 ------------------------------------------------------------

// server 版本号必须从 package.json 读：写死版本号会让客户端 initialize
// 拿到错版本，无法据此判断真实能力。
const pkgVersion = (() => {
  try {
    const pkgUrl = new URL('../package.json', import.meta.url)
    return JSON.parse(readFileSync(pkgUrl, 'utf8')).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

// 对外工具清单（tools/list 的载荷）：**绝不能**把 handler 带出去 ——
// 它是函数，序列化后会变成 undefined 或被宿主拒收。
const TOOL_SCHEMAS = TOOLS.map((t) => ({
  name: t.name,
  description: t.description,
  inputSchema: t.inputSchema,
}))

// ⚠️ 必须守住：不得重复装配 handler（后装配的会覆盖先装配的），
// 否则参数校验（required / 类型 / enum）静默失效。
// 口径：只有 `callTool` 一条通路，且它**必须先过 validateToolArgs**。
// check:no-dead-handler 门禁守着「按 name 分发 + 真的调用了参数校验」这两点。

// ---- Phase 1-1: 工具参数校验器（required 字段 / 类型 / enum）----
function validateToolArgs(toolName, args) {
  // 校验也查完整目录：门面动作的目标工具不在对外可见面里，但必须被校验。
  const tool = ALL_TOOLS.find((t) => t.name === toolName)
  if (!tool || !tool.inputSchema) return { ok: true }
  const schema = tool.inputSchema
  function validate(schema, value, field = 'arguments') {
    if (schema.type === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return `${field} 类型错误，期望 object`
      for (const key of schema.required || []) {
        if (value[key] === undefined || value[key] === null || value[key] === '') return '缺少必填字段：' + key
      }
      if (schema.additionalProperties === false && Object.keys(value).some(key => !Object.hasOwn(schema.properties || {}, key)))
        return `${field} 包含未知字段`
      for (const [key, child] of Object.entries(schema.properties || {})) {
        if (value[key] === undefined) continue
        const error = validate(child, value[key], `${field}.${key}`)
        if (error) return error
      }
    } else if (schema.type === 'array') {
      if (!Array.isArray(value)) return `${field} 类型错误，期望 array`
      for (let i = 0; i < value.length; i++) {
        const error = validate(schema.items || {}, value[i], `${field}[${i}]`)
        if (error) return error
      }
    } else if (schema.type === 'number' || schema.type === 'integer') {
      if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value)))
        return `${field} 类型错误，期望 ${schema.type}`
      if ((schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum))
        return `${field} 超出允许范围`
    } else if (schema.type && typeof value !== schema.type) return `${field} 类型错误，期望 ${schema.type}`
    if (schema.enum && !schema.enum.includes(value)) return `${field} 值非法，可选：${schema.enum.join(', ')}`
    return null
  }
  const recursiveError = validate(schema, args)
  if (recursiveError) return { ok: false, error: recursiveError }

  if (Array.isArray(schema.required)) {
    for (const field of schema.required) {
      const v = args[field]
      if (v === undefined || v === null || v === '') {
        return { ok: false, error: '缺少必填字段：' + field }
      }
    }
  }

  if (schema.properties) {
    for (const [key, prop] of Object.entries(schema.properties)) {
      const v = args[key]
      if (v === undefined || v === null) continue
      if (prop.type) {
        const expected = prop.type === 'integer' ? 'number' : prop.type
        if (expected === 'number' && typeof v !== 'number') {
          return { ok: false, error: '字段 ' + key + ' 类型错误，期望 number' }
        }
        if (expected === 'array' && !Array.isArray(v)) {
          return { ok: false, error: '字段 ' + key + ' 类型错误，期望 array' }
        }
        if (expected === 'string' && typeof v !== 'string') {
          return { ok: false, error: '字段 ' + key + ' 类型错误，期望 string' }
        }
        if (expected === 'boolean' && typeof v !== 'boolean') {
          return { ok: false, error: '字段 ' + key + ' 类型错误，期望 boolean' }
        }
      }
      // 数组**元素**类型校验：schema 已声明 items:{type:"string"} 时，
      // 只校验顶层 array 类型是不够的 —— 元素类型不符会一路传到 Node 内部
      // 才报错（例：flow_check_scope 的 paths:["README.md",123] 会抛
      // "The \"path\" argument must be of type string" 这种底层错误），
      // 调用方拿到的是不可读的堆栈信息。改为在入口就给出明确提示。
      // 注意：**null 也要拦**（typeof null !== "string"）—— 否则 unknowns=[null]
      // 这类值会静默落盘（虽然不参与档位必填、不进 executor 合同文本，
      // 但会在 flow_status 回显整卡时露出 null 元素）。
      if (
        prop.type === 'array' &&
        Array.isArray(v) &&
        prop.items &&
        prop.items.type
      ) {
        const want = prop.items.type === 'integer' ? 'number' : prop.items.type
        for (let i = 0; i < v.length; i++) {
          const el = v[i]
          if (el === undefined) continue
          const bad =
            (want === 'number' && typeof el !== 'number') ||
            (want === 'string' && typeof el !== 'string') ||
            (want === 'boolean' && typeof el !== 'boolean') ||
            (want === 'object' &&
              (typeof el !== 'object' || el === null || Array.isArray(el)))
          if (bad) {
            return {
              ok: false,
              error: '字段 ' + key + '[' + i + '] 类型错误，期望 ' + want,
            }
          }
        }
      }
      if (prop.enum && !prop.enum.includes(v)) {
        return {
          ok: false,
          error: '字段 ' + key + ' 值非法，可选：' + prop.enum.join(', '),
        }
      }
    }
  }
  return { ok: true }
}



// ---- CallTool：先校验参数，再分发到工具 handler ----
async function callTool(toolName, args = {}, context, runtime) {
  if (usageCalls.getStore()) return callToolInner(toolName, args, context, runtime)
  return usageCalls.run(true, async () => {
    let outcome = 'error'
    try {
      const result = await callToolInner(toolName, args, context, runtime)
      // 观察失败不覆盖原始返回值，也不改变门禁结论。
      try { outcome = usageOutcome(result) } catch {}
      return result
    } finally {
      try {
        recordUsage({
          tool: toolName,
          outcome,
          platform: process.env.CARLOS_PLATFORM || globalThis[Symbol.for('carlos-flow.platform')],
          input: args,
        })
      } catch {}
    }
  })
}

async function callToolInner(toolName, args = {}, context, runtime) {
  // 路由与校验一律查完整目录，不受对外可见面影响。
  const t = ALL_TOOLS.find((x) => x.name === toolName)
  if (!t) {
    return {
      content: [{ type: 'text', text: 'Unknown tool: ' + toolName }],
      isError: true,
    }
  }

  const validation = validateToolArgs(toolName, args)
  if (!validation.ok) {
    const missingFields = (t.inputSchema.required || []).filter(field => args?.[field] === undefined || args?.[field] === null || args?.[field] === '')
    const minimalExample = {}
    for (const f of missingFields) {
      const p = t.inputSchema.properties?.[f]
      minimalExample[f] = p?.type === 'array' ? ['src/index.js'] : p?.type === 'boolean' ? true : p?.type === 'number' ? 1 : '示例值'
    }

    return {
      content: [{
        type: 'text',
        text: `ERROR: ${validation.error}\n💡 最小修复示例: ${JSON.stringify(minimalExample)}\n💡 提示: 获取动作完整参数规范可调用对应门面的 action: "schema_detail"`,
      }],
      isError: true,
      structuredContent: {
        ok: false,
        code: 'INVALID_TOOL_ARGUMENTS',
        tool: toolName,
        error: validation.error,
        missing: missingFields,
        minimalExample,
        schema: t.inputSchema,
        originalArguments: structuredClone(args),
        instructions: '依据 Schema 修正参数，保留已填字段；缺少授权、范围或验收事实时向用户澄清，不自动生成或确认。',
      },
    }
  }

  // 会话身份：宿主在真实任务内注入 session_context，调用方未显式给 sessionId 时沿用它。
  // 不补这一步，所有门禁状态都会落到 'unknown' 名下：卡片、审计流水与验证回执互相看不见，
  // 且 quote 锚点找不到原话而拒绝留痕。显式传入的 sessionId 优先，不被覆盖。
  // 宿主可信会话存在时（只有宿主托管进程才可能有，见 host-context.js），调用方自报的 sessionId
  // 必须与之一致：否则 A 会话里的 Agent 能改写 B 会话的任务卡、免检与确认状态。
  if (context && typeof context.session_id === 'string' && context.session_id) {
    if (args.sessionId !== undefined && args.sessionId !== null && args.sessionId !== '' &&
        String(args.sessionId) !== context.session_id) {
      return {
        content: [{ type: 'text', text: 'ERROR: sessionId 与宿主会话不一致，已拒绝（只能操作当前会话）' }],
        isError: true,
        structuredContent: { ok: false, code: 'SESSION_MISMATCH' },
      }
    }
    if (!args.sessionId) args = { ...args, sessionId: context.session_id }
  }

  // 会话 ID 必须真实：落到 'unknown' 会让所有会话共用同一张卡、同一份审计流水，
  // 症状是「查 status 拿到别的项目的卡片」。读操作允许不带（只是看不到自己的状态），
  // 写操作一律拒绝——宁可报错，也不要把证据写进一个共享垃圾桶。
  const READ_ONLY_CALLS = new Set([
    'flow_protocol', 'flow_status', 'flow_stats', 'flow_audit', 'flow_audit_guard',
    'flow_diff_hunks', 'flow_revert_plan', 'flow_check_scope', 'flow_read_artifact',
    'flow_report', 'flow_judge',
  ])
  const READ_ONLY_FACADE_ACTIONS = new Map([
    ['carlos_task', new Set(['protocol', 'schema_detail'])],
    ['carlos_manage', new Set(['status', 'stats', 'revert', 'report', 'schema_detail'])],
    ['carlos_verify', new Set(['check_scope', 'read_artifact', 'diff_hunks', 'schema_detail', 'judge'])],
    ['carlos_review', new Set(['audit', 'lessons', 'guard', 'schema_detail'])],
  ])
  const isReadOnlyCall = (name, a) => {
    if (READ_ONLY_CALLS.has(name)) return true
    const set = READ_ONLY_FACADE_ACTIONS.get(name)
    return !!(set && set.has(a && a.action))
  }
  {
    const raw = args && args.sessionId
    const sidText = typeof raw === 'string' ? raw.trim() : ''
    const missingSid = !sidText || sidText === 'unknown'
    if (missingSid && !isReadOnlyCall(toolName, args)) {
      return {
        content: [{
          type: 'text',
          text:
            'ERROR: 缺少 sessionId，已拒绝执行（写操作不允许落到共享的 unknown 会话）。\n' +
            '💡 为什么被拦：不传 sessionId 时所有会话会共用同一张卡与同一份审计流水，' +
            '症状是「查状态看到别的项目的卡片」「quote 锚点找不到原话」。\n' +
            '💡 下一步：用本次对话的会话 ID 调用，例如 {"sessionId":"<你的会话ID>"}；' +
            '先 flow_add_user_msg 登记原话，再 flow_submit_requirement。',
        }],
        isError: true,
        structuredContent: { ok: false, code: 'SESSION_REQUIRED' },
      }
    }
    // 只读兜底：只读工具缺 sessionId 时，按当前项目匹配活跃任务卡。
    //   · 唯一活跃卡 → 自动补 sessionId（不改写任何证据，只是把查询指向它）；
    //   · 多张活跃卡 → 不猜卡，返回带差异摘要的歧义提示，要求显式传 sessionId；
    //   · 没有活跃卡 → 维持原有行为（落到 unknown）。
    // 协议与 schema 查询不依赖会话状态，不做兜底（不因多卡报歧义错）。
    // 写操作绝不走这里：写操作必须显式带 sessionId。
    const sessionAgnostic =
      toolName === 'flow_protocol' ||
      toolName === 'flow_audit' ||
      toolName === 'flow_report' ||
      (toolName === 'carlos_manage' && args && args.action === 'report') ||
      (toolName === 'carlos_task' && (args && (args.action === 'protocol' || args.action === 'schema_detail'))) ||
      (toolName === 'carlos_review' && args && (args.action === 'audit' || args.action === 'lessons')) ||
      (['carlos_manage', 'carlos_verify', 'carlos_review'].includes(toolName) && args && args.action === 'schema_detail')
    if (missingSid && !sessionAgnostic) {
      try {
        const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : process.cwd()
        const cards = listActiveCardsForCwd(cwd, process.env, Date.now())
        if (cards.length === 1) {
          args = { ...args, sessionId: cards[0].sid }
        } else if (cards.length > 1) {
          const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n)
          const top = cards.slice(0, 3)
          const lines = top.map((c, i) =>
            `${i + 1}. ${clean(c.goal, 80)}（${c.sid}；范围：${c.scope.slice(0, 5).map((x) => clean(x, 60)).join('、')}；最近活跃：${new Date(c.lastTs).toISOString()}）`)
          return {
            content: [{
              type: 'text',
              text:
                'ERROR: 当前项目有多张活跃任务卡，只读调用无法唯一判定属于哪一张，未自动补 sessionId（不猜卡）。\n' +
                '💡 下一步：请显式传入 sessionId 后重试，例如 {"sessionId":"<任务卡会话ID>"}。候选：\n' +
                lines.join('\n'),
            }],
            isError: true,
            structuredContent: {
              ok: false,
              code: 'SESSION_AMBIGUOUS',
              candidates: top.map((c) => ({ sessionId: c.sid, goal: clean(c.goal, 80), scope: c.scope.slice(0, 5), lastTs: c.lastTs })),
            },
          }
        }
      } catch {
        /* 可吞：只读兜底失败时维持原有行为（落到 unknown） */
      }
    }
  }

  // 项目级敏感路径扩展：从 cwd 逐级向上找 `.carlos.json`（只追加，不能缩减）。
  // 放在这里统一加载，保证同一请求里所有路径判定用同一份规则；
  // 配置缺失 / 损坏时自动退回内置基线，不影响门禁。
  try {
    loadProjectSensitiveConfig(
      typeof args.cwd === 'string' && args.cwd ? args.cwd : process.cwd(),
    )
  } catch {
    /* 可吞：配置不可读：保持内置基线 */
  }

  return auditRequests.run([], async () => {
    let result
    let error
    try {
      // 捕获原请求版本；等待期间换卡也不能静默丢失旧卡未确认事件。
      const sid = args.sessionId || 'unknown'
      bindAuditVersion(sid, loadState(sid))
      auditRequests.getStore().tool = toolName
      auditRequests.getStore().identity = auditIdentity({ toolName, args, cwd: process.cwd() })
      if (runtime?.failure && (toolName === 'flow_run_verify' || toolName === 'flow_falsify' ||
          (toolName === 'flow_verdict' && args.verdict === 'PASS')))
        throw new Error('Host固定哈希能力不可用，未执行操作。')
      const recovered = await recoverRequestAudit(sid)
      if (!recovered) bindAuditVersion(sid, loadState(sid)) // recovery 的 await 后，handler 才实际接纳卡。
      // 恢复优先：既有巨欠账不能被新请求输入限额截掉或意外重放。
      // 覆盖所有实际工具（门面最终也路由这里），不只 audit_submit。
      // 整体脱敏 JSON 输入预算给各事件生成的常量/派生包装保留充足余量；
      // 精确事件再由生产者及 audit 最终封口，首写前显式预检长输入入口。
      const observationOnly =
        ['flow_protocol', 'flow_stats', 'flow_status', 'flow_diff_hunks',
          'flow_audit_guard', 'flow_audit', 'flow_revert_plan', 'flow_check_scope', 'flow_read_artifact', 'flow_report'].includes(toolName) ||
        (['carlos_task', 'carlos_verify', 'carlos_review', 'carlos_manage'].includes(toolName) && args.action === 'schema_detail') ||
        (toolName === 'carlos_task' && args.action === 'protocol') ||
        (toolName === 'carlos_verify' && ['diff_hunks', 'check_scope', 'read_artifact'].includes(args.action)) ||
        (toolName === 'carlos_manage' && ['status', 'stats', 'revert', 'report'].includes(args.action)) ||
        (toolName === 'carlos_review' && ['audit', 'guard'].includes(args.action)) ||
        (toolName === 'flow_judge' && args.op === 'status') ||
        (toolName === 'carlos_verify' && args.action === 'judge' && args.op === 'status')
      if (!recovered && !observationOnly) {
        preflightAuditInput(args)
        // 持久字段也会成为 goal/差异/轴摘要等事件来源；用更宽的组合包装保守预留。
        // 不含 pending 队列：它只能由上方原身份恢复，不能被新请求预算截删。
        const observed = loadState(sid)
        preflightAuditEvent('run', sid, {
          kind: 'request_capacity_envelope',
          args,
          card: observed.card,
          verdict: observed.verdict,
          tier: observed.tier,
          audit_axes: observed.audit_axes,
          audit_batch: observed.audit_batch,
        })
      }
      result = recovered ? ok(recovered) : await t.handler(args, context, runtime)
    } catch (e) {
      error = e && e.message ? e.message : String(e)
    }
    // handler（包括其 catch）已返回，所有状态临界区均已释放。
    // 失败仍返回失败；补记失败不能被原 handler 的成功回执遮掩。
    for (const failure of auditRequests.getStore()) {
      error = `审计未确认持久化，请重试并复核状态: ${failure.error}`
      try {
        await commitState(failure.sid, (latest) => {
          // 即使等待期间换卡，旧事件也必须保留；不得覆盖并发失败或新证据。
          const entries = pendingAuditEntries(latest)
          const history = historicalAuditEntries(latest)
          if (entries.some(e => e.id === failure.id) || history.some(e => e.id === failure.id)) return
          if (isCurrentAuditFailure(failure, latest)) {
            entries.push(failure)
            latest.completed_ok = false
            latest.audit_pending = {
              kind: 'events', entries,
              retry: '使用相同原操作及参数重试：仅补记匹配事件，不重跑业务；随后核对 flow_status 与产物',
            }
          } else {
            // 原卡 CAS 不匹配：只留历史事件，绝不触碰新卡完成/验证/领取。
            latest.audit_history_pending = [...history, failure]
          }
        })
      } catch (e) {
        error += `；失败状态补记也未持久化: ${e && e.message ? e.message : String(e)}`
      }
    }
    return error
      ? {
          content: [{ type: 'text', text: 'ERROR: ' + formatError(error) }],
          isError: true,
        }
      : result
  })
}

// ---- 传输模式：stdio（逐行 JSON-RPC 2.0） ----
// 启动日志必须在 await 之前写：serveStdio 会一直阻塞到 stdin 关闭（宿主退出），
// 写在后面等于「只在退出时打印」，排查时看不到任何启动痕迹。
process.stderr.write('carlos-flow MCP server ready (stdio)\n')
// ⚠️ 这里**不能**用顶层 await。
// 实测：Cindy 的随包 Node 进程用 require() 加载入口，
// ESM 图里只要有顶层 await，require 就抛 ERR_REQUIRE_ASYNC_MODULE，
// 插件表现为「一调就 Node 工作进程已退出」。
// serveStdio 返回的 Promise 不 await 也没关系：readline 订阅着 stdin，
// 进程不会被事件循环判定为空闲而退出；失败走 catch 落 stderr + 非零退出码。
serveStdio({
  name: 'carlos-flow',
  version: pkgVersion,
  tools: TOOL_SCHEMAS,
  callTool,
  log,
}).catch((e) => {
  try {
    process.stderr.write(
      '[carlos-flow] stdio 服务端异常退出：' +
        (e && e.message ? e.message : e) +
        '\n',
    )
  } catch {
    /* 可吞：stderr 不可写时静默 */
  }
  process.exitCode = 1
})
