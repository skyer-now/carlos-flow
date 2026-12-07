// main.js —— Carlos 工作流（chip 沙箱入口）
//
// 为什么是「两段式目录」（Cindy 插件手册 §3.5）：
// 本插件底层有 22 个操作 + 4 个门面，而宿主对 tools 声明有**硬上限 16 项**；
// 21 个端点级操作塞进去必然被拒装。手册给的解法是只声明两个元工具
// `list_tools` / `call_tool`，把目录与分发表放在 main.js 里自己维护。
//
// 分工（重要，别把职责搞混）：
//   · 每个操作的**权威说明与参数 schema**不在这里抄一份 —— 一律向随包 MCP 服务端
//     取 `tools/list`（单一真源 src/index.js），避免文档与实现漂移；
//   · 这里只维护「操作 → 类目」映射与「该类目调用前必须知道的 RULES」。
//   · scripts/full-audit.mjs 会校验：类目表覆盖服务端全部工具、不多不少。
//
// 沙箱约束：本文件跑在无文件、无 Node 的沙箱页里，只有一个全局 `cindy`。
// 所有真实工作都由 `cindy.node.request` 转给随包 MCP 服务端（node.protocol = mcp-stdio）。

// ---- 类目与规则 -----------------------------------------------------------
//
// rules 会被**随结果一起下发**（手册要求：只给工具名与说明、把规则留到调用失败
// 后才说，是不合格的目录）。所以每条都写成「调用前必须知道的一句话」。
// 类目 members 同时列出底层操作与门面。运行时按 tools/list 的真实可见面过滤：
// legacy 面看到 26 个底层操作，external 面只看到四个门面——两种面都不报漂移，
// 只有“整个类目一个可用操作都没有”才判为版本不一致。
var CATEGORIES = [
  {
    name: 'gate',
    label: '门禁主链',
    summary: '留痕 → 领名额 → 派发 → 裁定',
    rules: [
      '改代码 / 配置 / 文档（T2）之前必须先 flow_submit_requirement 留痕；没卡不许派发、不许裁定。',
      'PASS 只能由已领取 auditor 角色的会话落下（executor 自批会被拒）。',
      'scope 为空的卡按 fail-closed 处理：任何文件改动都算越界。',
      '激活占位卡（activation_pending 非空）必须先补齐 scope / acceptance / verify.cmd，否则 claim / dispatch / verdict 全被拒。',
    ],
    members: ['flow_submit_requirement', 'flow_claim', 'flow_dispatch', 'flow_verdict', 'carlos_task'],
  },
  {
    name: 'verify',
    label: '验证与负对照',
    summary: '跑验证命令 + 证明测试有判别力',
    rules: [
      '验证命令由任务卡的 verify.cmd 指定，executor 不得自选测试项。',
      'flow_run_verify 通过后代码再改动即失效（STALE），必须重跑。',
      '记 PASS 前必须 flow_falsify：改动前跑必须失败、改动后跑必须通过，否则视为空测试。',
      '负对照会临时把文件改回旧内容；返回值里的 restore.ok=false 表示工作区还原没通过核对，要立刻人工确认。',
    ],
    members: ['flow_run_verify', 'flow_falsify', 'flow_read_artifact', 'carlos_verify'],
  },
  {
    name: 'audit',
    label: '双轴审查与流水',
    summary: 'Standards / Spec 两轴取证 + 审计流水查询',
    rules: [
      'PASS 前两轴（standards、spec）都必须有结论，且 card_ts 与当前卡一致（旧卡结论不算数）。',
      '任一轴 FAIL 硬拦；WARN 不硬拦，但会随裁定一起返回（warn_findings），汇报时不能吞。',
      'flow_audit 只读审计流水，可验证哈希链完整性；它不产生裁定。',
    ],
    members: [
      'flow_audit_axes', 'flow_audit_submit', 'flow_audit_guard', 'flow_audit',
      'flow_advisory_axes', 'flow_advisory_submit', 'flow_advisory_guard',
      'carlos_review',
    ],
  },
  {
    name: 'infra',
    label: '状态·协议·还原',
    summary: '看进度、读协议、免检、还原计划、越界自查',
    rules: [
      'flow_status 是唯一的进度真源；汇报「做到哪一步」前先读它，别凭记忆答。',
      '清理/归档磁盘前先看 flow_stats（只读）：它会给出各会话占用、备份去重率、审计按日增长与陈旧会话清单；没有它就只能凭感觉删目录。',
      'flow_bypass 只能在用户明确说「直接干 / 免检 / 别管流程」时开启，且每次开关都进审计流水。',
      'flow_revert_plan 只出还原计划，绝不自动执行；真正回滚要人工确认。',
      'flow_check_scope 不传 paths 时会自己跑 git diff 取当前改动，用来在裁定前自查越界。',
    ],
    members: [
      'flow_status', 'flow_stats', 'flow_protocol', 'flow_mode', 'flow_bypass', 'flow_cancel', 'flow_add_user_msg',
      'flow_save_result', 'flow_revert_plan', 'flow_check_scope', 'flow_diff_hunks', 'carlos_manage',
    ],
  },
  {
    name: 'trigger',
    label: '智能触发',
    summary: '判断这条用户消息是否该启动工作流',
    rules: [
      '由宿主在收到用户消息时调用；达标时会实际激活（写用户原话 + 开占位卡），而不只是打分。',
      '未达阈值只如实返回评分与决策，不做任何写入 —— 不要把它当「无条件开卡」用。',
      'flow_judge 是判定核心的入口（用户消息登记、旁听记账、回合末检查），通常由宿主钩子自动调用，不需要手动触发。',
    ],
    members: ['flow_trigger_check', 'flow_judge'],
  },
];

var CATEGORY_BY_TOOL = {};
CATEGORIES.forEach(function (c) {
  c.members.forEach(function (name) { CATEGORY_BY_TOOL[name] = c; });
});

// 长任务：verify / falsify 可能各跑上百秒，期间按 45s 发心跳续命，
// 免得主机把这次 tool-call 判成超时（窗口默认 330s）。
var LONG_RUNNING_TOOLS = {
  flow_run_verify: true, flow_falsify: true, flow_dispatch: true,
  carlos_verify: true, carlos_task: true, carlos_review: true,
};
var HEARTBEAT_MS = 45000;
// 单次 Node 请求：沉默窗口 120s（宿主上限），总时长放宽到 15 分钟。
// 负对照要跑两次命令，120s 的沉默窗口对「两次各 60s」仍然够用。
var NODE_TIMEOUT_MS = 120000;
var NODE_MAX_TOTAL_MS = 900000;

var toolsCache = null;

async function loadTools() {
  if (toolsCache) return toolsCache;
  var res = await cindy.node.request({
    method: 'tools/list',
    params: {},
    timeoutMs: NODE_TIMEOUT_MS,
    maxTotalMs: NODE_MAX_TOTAL_MS,
  });
  if (!res || !res.ok) {
    throw new Error('取工具目录失败：' + (res && res.message ? res.message : '未知原因'));
  }
  var list = (res.result && res.result.tools) || [];
  var byName = {};
  list.forEach(function (t) { byName[t.name] = t; });
  toolsCache = { list: list, byName: byName };
  return toolsCache;
}

function fail(msg, errorCode, message, extra) {
  var out = { type: 'tool-result', callId: msg.callId, ok: false, errorCode: errorCode, message: message };
  if (extra) out.result = extra;
  return out;
}

function visibleMembers(cat, catalog) {
  return cat.members.filter(function (name) { return !!catalog.byName[name]; });
}

// ---- will-user-message 诊断（有界内存、不持久化、不存正文）------------
//
// 目的：真实 UI 验收失败时能区分「事件未投」与「node 调用失败/未达阈值/解析失败」。
// 边界：只保留**最近一次**与一个计数；不写磁盘、不发网络；
//       不存用户正文（只存字符数）、不存 cwd、不存命令、不存原始错误文本；
//       错误只归入白名单分类。诊断有记录 ≠ 宿主已送达 ≠ 模型已遵循提示。
var HOOK_DIAG = { will_user_message_events: 0, last: null };

function classifyHookError(e) {
  var text = '';
  try {
    text = String((e && e.message) || e || '');
  } catch (_) {
    text = '';
  }
  if (/timeout|timed out|超时/i.test(text)) return 'timeout';
  if (/abort|cancel|interrupt/i.test(text)) return 'aborted';
  if (/not ready|未就绪|ENOENT|no such|ECONN|socket/i.test(text)) return 'node_unavailable';
  return 'internal';
}

function recordHookDiag(diag) {
  try {
    HOOK_DIAG.will_user_message_events++;
    HOOK_DIAG.last = diag;
  } catch (_) { /* 诊断自身绝不能影响主流程 */ }
}

function hookDiagnostics() {
  return {
    will_user_message: {
      events: HOOK_DIAG.will_user_message_events,
      last: HOOK_DIAG.last,
      note:
        '仅本插件进程内存、只保留最近一次、不持久化；不含用户正文/cwd/命令/原始错误。' +
        'events=0 表示本进程启动后从未收到 will-user-message；有记录也不等于宿主已送达或模型已遵循提示。',
    },
  };
}

async function overview() {
  var catalog = await loadTools();
  var cats = CATEGORIES.map(function (c) {
    return { cat: c, members: visibleMembers(c, catalog) };
  }).filter(function (x) { return x.members.length > 0; });
  return {
    ok: true,
    total: cats.reduce(function (n, x) { return n + x.members.length; }, 0),
    categories: cats.map(function (x) {
      return { name: x.cat.name, label: x.cat.label, count: x.members.length, summary: x.cat.summary };
    }),
    hint: '传 category 取该类目的工具明细与 RULES，再用 call_tool 执行；不传 category 只看概览。',
    diagnostics: hookDiagnostics(),
  };
}

async function listTools(msg) {
  var args = msg.args || {};
  var category = args.category;

  if (category === undefined || category === null || category === '') {
    return { type: 'tool-result', callId: msg.callId, ok: true, result: await overview() };
  }

  var cat = null;
  for (var i = 0; i < CATEGORIES.length; i++) {
    if (CATEGORIES[i].name === String(category).trim()) { cat = CATEGORIES[i]; break; }
  }
  if (!cat) {
    return fail(msg, 'UNKNOWN_CATEGORY',
      '没有这个类目：' + category + '。可用类目：' + CATEGORIES.map(function (c) { return c.name; }).join(' / ') +
      '（不传 category 可看概览）',
      { categories: CATEGORIES.map(function (c) { return c.name; }) });
  }

  var catalog = await loadTools();
  var tools = [];
  var missing = [];
  cat.members.forEach(function (name) {
    var t = catalog.byName[name];
    if (!t) { missing.push(name); return; }
    tools.push({ name: t.name, description: t.description, parameters: t.inputSchema || { type: 'object', properties: {} } });
  });
  // 整个类目一个可用操作都没有，才是真的版本不一致；
  // 部分缺失是“当前工具面不暴露底层名”（例如 external 面只有四个门面），属正常。
  if (tools.length === 0) {
    // 整类目在当前工具面全部隐藏（例如默认四门面下没有 trigger）：
    // 这是“当前面不提供”，不是版本不一致，不能误导用户去重装。
    return {
      type: 'tool-result',
      callId: msg.callId,
      ok: true,
      result: {
        ok: true, category: cat.name, label: cat.label, tool_count: 0,
        rules: cat.rules, tools: [],
        note: '该类目的操作在当前工具面不可用（默认四门面面不暴露底层 trigger；legacy 面可用）。',
        hidden_by_surface: missing,
      },
    };
  }

  return {
    type: 'tool-result',
    callId: msg.callId,
    ok: true,
    result: {
      ok: true, category: cat.name, label: cat.label, tool_count: tools.length,
      rules: cat.rules, tools: tools,
      hidden_by_surface: missing.length ? missing : undefined,
    },
  };
}

function hostSessionContext(msg) {
  var raw = msg && msg.args ? msg.args.session_context : undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (typeof msg.callId !== 'string' || !msg.callId) return undefined; // 只在真实 tool-call 内有效
  if (typeof raw.session_id !== 'string' || !raw.session_id.trim() || raw.session_id.length > 256) return undefined;
  var workdir = typeof raw.workdir === 'string' && raw.workdir && raw.workdir.length <= 4096 ? raw.workdir : undefined;
  return {
    session_id: raw.session_id,
    workdir: workdir,
    workdir_is_local: raw.workdir_is_local === true && workdir !== undefined,
    workdir_is_read_only: raw.workdir_is_read_only !== false,
  };
}

async function callToolRequest(msg) {
  var args = msg.args || {};
  var name = args.name;
  var callArgs = args.args;

  if (typeof name !== 'string' || name.trim() === '') {
    return fail(msg, 'MISSING_NAME',
      'call_tool 需要 name（操作名）。先调 list_tools 看有哪些操作，再把它返回的 name 原样传进来。',
      { categories: CATEGORIES.map(function (c) { return c.name; }) });
  }
  name = name.trim();

  var catalog = await loadTools();
  var tool = catalog.byName[name];
  if (!tool) {
    var names = catalog.list.map(function (t) { return t.name; });
    return fail(msg, 'UNKNOWN_TOOL',
      '没有这个操作：' + name + '。可用操作共 ' + names.length + ' 个：' + names.join('、') +
      '。先调 list_tools(category) 取明细（含参数说明与 RULES）再重试。',
      { available_tools: names });
  }

  if (callArgs !== undefined && callArgs !== null && (typeof callArgs !== 'object' || Array.isArray(callArgs))) {
    return fail(msg, 'INVALID_ARGS',
      'args 必须是 JSON 对象（键值对）。' + name + ' 的参数 schema 见 result.schema。',
      { schema: tool.inputSchema || { type: 'object', properties: {} }, rules: rulesOf(name) });
  }
  var payload = {}
  Object.keys(callArgs || {}).forEach(function (key) {
    if (!/^__/.test(key) && ['session_context', 'carlosContext', 'cindy', 'hostContext'].indexOf(key) < 0) payload[key] = callArgs[key]
  })
  // 会话上下文只取宿主铸造的那一份：msg.args.session_context 由 Cindy 主机在 tool-call 时注入，
  // Agent 或上游自报的同名字段会被主机剥除后重铸（ghost.json 声明 sessionContext:true）。
  // 内层 args.args 里任何 session_context / carlosContext / cindy / hostContext / __* 字段都已在上面剔除，
  // 不会进入 payload，也不会被当作上下文。这里再做严格形状校验，不合法就不转发任何上下文。
  var context = hostSessionContext(msg)

  // 参数形状自查：只提示，不改写（真正的校验在服务端 validateToolArgs）。
  var lacks = [];
  var required = (tool.inputSchema && tool.inputSchema.required) || [];
  required.forEach(function (k) {
    if (payload[k] === undefined || payload[k] === null || payload[k] === '') lacks.push(k);
  });
  if (lacks.length) {
    return fail(msg, 'MISSING_FIELDS',
      name + ' 缺少必填参数：' + lacks.join('、') + '。参数 schema 与 RULES 见 result，按它补齐后重试。',
      { schema: tool.inputSchema || {}, rules: rulesOf(name), missing: lacks });
  }

  var heartbeat = null;
  if (LONG_RUNNING_TOOLS[name]) {
    heartbeat = setInterval(function () {
      try { cindy.send({ type: 'tool-progress', callId: msg.callId }); } catch (e) { /* 续命失败不影响主流程 */ }
    }, HEARTBEAT_MS);
  }

  try {
    var res = await cindy.node.request({
      method: 'tools/call',
      params: { name: name, arguments: payload, carlosContext: context },
      callId: msg.callId,
      cancelWithCall: true,
      timeoutMs: NODE_TIMEOUT_MS,
      maxTotalMs: NODE_MAX_TOTAL_MS,
    });
    if (!res || !res.ok) {
      return fail(msg, 'NODE_REQUEST_FAILED',
        payload.expected !== undefined ? '验证请求结果未知；请查看原任务，不自动重试或回退执行。' :
        '执行 ' + name + ' 时随包 Node 服务没有正常回包：' + (res && res.message ? res.message : '未知原因') +
        '。可重试一次；仍失败请检查插件是否被停用或 Node 进程被系统拦截。');
    }
    var stale = res.result && res.result.structuredContent
    var verdictLike = name === 'flow_verdict' || (name === 'carlos_review' && payload.action === 'verdict')
    if (verdictLike && payload.verdict === 'PASS' && res.result.isError === true &&
        stale && stale.code === 'VERIFY_STALE' && stale.expected && /^[a-f0-9]{64}$/.test(stale.expected.caseKey) &&
        context && context.session_id === payload.sessionId && context.workdir_is_local === true &&
        context.workdir_is_read_only === false && Number.isFinite(stale.expiresAt) && stale.expiresAt > Date.now()) {
      await rememberStale(msg.callId, context.session_id, stale)
    }
    var need = res.result && res.result.structuredContent
    if (need && need.code === 'USER_CONFIRM_REQUIRED' && need.mode === 'card' && need.request &&
        typeof need.request.requestId === 'string' && /^[a-f0-9]{24}$/.test(need.request.requestId) &&
        context && typeof context.session_id === 'string' && context.session_id) {
      issueGrantCard(msg.callId, context.session_id, need.request, name)
    } else if (context && typeof context.session_id === 'string' && context.session_id) {
      // 原工具在授权后原样重试成功：仅用于把卡片推进到「已核销完成」展示态。
      markGrantConsumed(context.session_id, name)
    }
    // 原样透传 MCP 结果：工具自身失败用 isError 表达，宿主会按错误内容展示，
    // 这保证了「直接声明工具」与「经 call_tool 转发」两条路径的语义一致。
    return { type: 'tool-result', callId: msg.callId, ok: true, result: { mcpResult: res.result } };
  } finally {
    if (heartbeat) clearInterval(heartbeat);
  }
}

function rulesOf(toolName) {
  var cat = CATEGORY_BY_TOOL[toolName];
  return cat ? cat.rules : [];
}

// ---- 用户确认卡片（放宽类操作的唯一可验证确认入口）----
// 门禁返回 USER_CONFIRM_REQUIRED 时，在原工具结果下展示「允许本次 / 不允许」。
// 只有用户真实点击时宿主才下发 userActionToken；我们再核对：点击属于本次签发的卡（callId）、
// 同一宿主会话（sessionId）、未过期、未处理过。全部满足才经宿主私有方法 carlos/user-grant 记录授权。
// 签发记录只在内存（插件常驻），不落盘、不接受 Agent 传入。
// 本段只负责展示层（倒计时 / 敏感文件置顶折叠 / 状态文案），不改变任何授权判定语义。
var grantIssued = Object.create(null)

// 敏感资产识别：文件名命中或路径段命中即视为需要重点关注的受保护资产。
var SENSITIVE_GRANT_FILES = {
  'package.json': 1, 'package-lock.json': 1, 'ghost.json': 1, 'settings.json': 1,
  'settings.local.json': 1, '.env': 1, '.npmrc': 1, '.netrc': 1, 'credentials': 1,
  'id_rsa': 1, 'id_ed25519': 1, 'yarn.lock': 1, 'pnpm-lock.yaml': 1,
}
var SENSITIVE_GRANT_SEGMENTS = { '.github': 1, '.ssh': 1, '.aws': 1, '.gnupg': 1, 'secrets': 1, 'certs': 1, 'migrations': 1, 'deploy': 1 }

function isSensitiveGrantTarget(p) {
  var norm = String(p || '').replace(/\\/g, '/')
  var segs = norm.split('/').filter(function (s) { return s })
  if (!segs.length) return false
  var base = segs[segs.length - 1].toLowerCase()
  if (SENSITIVE_GRANT_FILES[base]) return true
  if (/\.env($|\.)/.test(base)) return true
  for (var i = 0; i < segs.length - 1; i++) {
    if (SENSITIVE_GRANT_SEGMENTS[segs[i].toLowerCase()]) return true
  }
  return false
}

// 从卡片摘要里提取授权目标路径。摘要由服务端拼成「任务卡范围：a、b；新文件：c」这种形式，
// 这里只做展示分组，绝不参与任何授权判定（授权仍只认 digest + 宿主点击）。
function parseGrantTargets(summary) {
  var raw = String(summary || '')
  var found = []
  var seen = Object.create(null)
  var re = /[^\s、；;，,：:（）()【】]+/g
  var m
  while ((m = re.exec(raw))) {
    var tok = m[0]
    // 只收看起来像文件路径的 token（含扩展名或路径分隔符），过滤掉「任务卡范围」这类叙述词。
    if (!/[./\\]/.test(tok)) continue
    if (/^\d+$/.test(tok)) continue
    if (seen[tok]) continue
    seen[tok] = 1
    found.push(tok)
  }
  var sensitive = found.filter(isSensitiveGrantTarget)
  var others = found.filter(function (p) { return !isSensitiveGrantTarget(p) })
  return { all: found, sensitive: sensitive, others: others }
}

function fmtRemain(ms) {
  var total = Math.max(0, Math.floor(ms / 1000))
  var mm = Math.floor(total / 60)
  var ss = total % 60
  return (mm < 10 ? '0' : '') + mm + ':' + (ss < 10 ? '0' : '') + ss
}

function escHtml(t) {
  return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  })
}

function stopGrantTimer(issued) {
  if (issued && issued.timer) {
    try { clearInterval(issued.timer) } catch (e) { /* 定时器已失效 */ }
    issued.timer = null
  }
}

// 5 态展示：pending / expired / denied / allowed / consumed（allowed 到期转 allowExpired）
function grantBodyHtml(issued) {
  var phase = issued.phase
  if (phase === 'expired') {
    return '<div data-grant-phase="expired" data-grant-key="grant-phase-expired"><p>📌 卡片已超过 10 分钟未确认，已按默认拒绝原则自动安全作废。</p>' +
      '<p>🛡️ 门禁未放行任何文件写入，工作区与配置文件 100% 保持原样。</p>' +
      '<p>💡 如仍需执行该操作，请在对话中让 AI 重新发起任务申请。</p></div>'
  }
  if (phase === 'denied') {
    return '<div data-grant-phase="denied" data-grant-key="grant-phase-denied"><p>📌 你已明确拒绝本次任务授权申请。</p>' +
      '<p>🛡️ 门禁已硬性阻断该操作，未放行任何文件改动。</p></div>'
  }
  if (phase === 'consumed') {
    return '<div data-grant-phase="consumed" data-grant-key="grant-phase-consumed"><p>📌 AI 已成功执行本次授权操作，单次授权凭证已立即销毁。</p>' +
      '<p>🛡️ 后续任何新的敏感文件修改或范围变更，均需发起独立确认。</p></div>'
  }
  if (phase === 'allowExpired') {
    return '<div data-grant-phase="allowExpired" data-grant-key="grant-phase-allowExpired"><p>📌 已发放的单次授权凭据超过 10 分钟未被 AI 核销，已自动销毁。</p>' +
      '<p>🛡️ 过期凭据已被物理删除，无法再用于放行操作。</p>' +
      '<p>💡 若仍需执行，请在对话中让 AI 重新发起请求并重新确认。</p></div>'
  }
  if (phase === 'allowed') {
    return '<div data-grant-phase="allowed" data-grant-key="grant-phase-allowed"><p>✅ 已允许本次；正在请原会话原样重试（单次凭据 10 分钟内有效）。</p>' +
      '<p>ℹ️ 凭据仅在原样重试同一请求时消费一次，消费后立即销毁。</p></div>'
  }
  // pending：待确认
  var t = issued.targets || { sensitive: [], others: [] }
  var html = '<div data-grant-phase="pending" data-grant-key="grant-phase-pending">' +
    '<p>📌 AI 提交的改动范围涉及受保护资产或超出免确认范围，需要你本人确认。</p>'
  if (t.sensitive.length) {
    html += '<p>🚨 核心敏感资产（' + t.sensitive.length + ' 项）：</p><ul style="margin:4px 0 8px 18px;padding:0">'
    for (var i = 0; i < t.sensitive.length && i < 20; i++) html += '<li>' + escHtml(t.sensitive[i]) + '</li>'
    html += '</ul>'
  }
  if (t.others.length) {
    html += '<details data-grant-others><summary>📦 常规代码与测试文件（' + t.others.length + ' 项）</summary>' +
      '<ul style="margin:4px 0 0 18px;padding:0">'
    for (var j = 0; j < t.others.length && j < 60; j++) html += '<li>' + escHtml(t.others[j]) + '</li>'
    html += '</ul></details>'
  }
  html += '<p style="margin-top:8px">ℹ️ 等待确认（阶段1）：请在 10 分钟内选择；归零后卡片自动作废。' +
    '点击允许后仅向 AI 签发单次重试凭据（阶段2，10 分钟内有效），执行核验后立即销毁。</p></div>'
  return html
}

function renderGrant(issued) {
  var phase = issued.phase
  var remaining = 0
  var badge = ''
  if (phase === 'pending') {
    remaining = issued.expiresAt - Date.now()
    badge = '<span data-grant-countdown style="white-space:nowrap;font-variant-numeric:tabular-nums">⏳ ' + fmtRemain(remaining) + ' 自动失效</span>'
  } else if (phase === 'allowed') {
    remaining = issued.consumeDeadline - Date.now()
    badge = '<span data-grant-countdown style="white-space:nowrap;font-variant-numeric:tabular-nums">⏳ 凭据 ' + fmtRemain(remaining) + '</span>'
  }
  var buttons = ''
  if (phase === 'pending') {
    buttons = '<div style="display:flex;gap:8px;flex-wrap:wrap"><button data-ghost-action="grant-allow" data-ghost-primary>允许本次</button>' +
      '<button data-ghost-action="grant-deny">不允许</button></div>'
  }
  var title = {
    pending: '🛡️ 任务范围与权限确认', expired: '⏳ 授权请求已过期失效', denied: '🚫 操作已拒绝',
    allowed: '✅ 已授权，等待 AI 重试', allowExpired: '⏳ 授权凭据已过期', consumed: '✅ 授权已核销完成',
  }[phase] || '🛡️ 任务范围与权限确认'
  var html = '<div style="padding:12px;color:var(--text-primary,#222)">' +
    '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">' +
    '<strong style="flex:1">' + escHtml(title) + '</strong>' + badge + '</div>' +
    grantBodyHtml(issued) + buttons + '</div>'
  cindy.send({ type: 'card-update', callId: issued.callId, v: 2, state: 'done', height: phase === 'pending' ? 300 : 180, html: html })
}

// 统一的状态推进：停旧定时器 → 设置新阶段 → 渲染 → 必要时启动倒计时。
function setGrantPhase(issued, phase) {
  if (!issued) return
  stopGrantTimer(issued)
  issued.phase = phase
  if (phase === 'allowed') {
    issued.consumeDeadline = Date.now() + 600000
  }
  renderGrant(issued)
  if (phase === 'pending' || phase === 'allowed') grantCountdown(issued)
}

function grantCountdown(issued) {
  issued.timer = setInterval(function () {
    var deadline = issued.phase === 'pending' ? issued.expiresAt
      : issued.phase === 'allowed' ? issued.consumeDeadline : 0
    if (!deadline) return
    if (Date.now() >= deadline) {
      setGrantPhase(issued, issued.phase === 'pending' ? 'expired' : 'allowExpired')
      return
    }
    renderGrant(issued)
  }, 1000)
  if (issued.timer && typeof issued.timer.unref === 'function') issued.timer.unref()
}

function issueGrantCard(callId, sid, request, toolName) {
  var exp = Date.parse(request.expires_at)
  var issued = {
    callId: callId, sid: sid, requestId: request.requestId, tool: toolName || null,
    summary: String(request.summary || '').slice(0, 600),
    targets: parseGrantTargets(request.summary),
    expiresAt: Number.isFinite(exp) ? exp : Date.now() + 600000,
    consumeDeadline: 0, phase: 'pending', done: false, timer: null,
  }
  grantIssued[callId] = issued
  setGrantPhase(issued, 'pending')
}

// 原工具在授权后原样重试成功：标记为「已核销完成」（仅展示层，不改授权判定）。
function markGrantConsumed(sid, toolName) {
  if (!sid || !toolName) return
  Object.keys(grantIssued).forEach(function (k) {
    var g = grantIssued[k]
    if (!g || g.phase !== 'allowed' || g.sid !== sid) return
    if (g.tool && g.tool !== toolName) return
    g.done = true
    setGrantPhase(g, 'consumed')
  })
}

function drawGrant(callId, text, hide) {
  var issued = grantIssued[callId]
  if (issued && !hide) { renderGrant(issued); return }
  var buttons = hide ? '' : '<div style="display:flex;gap:8px;flex-wrap:wrap"><button data-ghost-action="grant-allow" data-ghost-primary>允许本次</button><button data-ghost-action="grant-deny">不允许</button></div>'
  cindy.send({
    type: 'card-update', callId: callId, v: 2, state: 'done', height: 160,
    html: '<div style="padding:12px;color:var(--text-primary,#222)"><p>' + escHtml(text) + '</p>' + buttons + '</div>',
  })
}

async function grantAction(msg) {
  if (['grant-allow', 'grant-deny'].indexOf(msg.actionId) < 0) return false
  var issued = grantIssued[msg.callId]
  if (!issued || issued.done || issued.sid !== msg.sessionId || issued.phase !== 'pending') return true
  if (issued.expiresAt <= Date.now()) {
    issued.done = true
    setGrantPhase(issued, 'expired')
    return true
  }
  if (msg.actionId === 'grant-deny') {
    issued.done = true
    setGrantPhase(issued, 'denied')
    return true
  }
  if (!msg.userActionToken) return true // 不是宿主认可的真实用户点击
  issued.done = true
  try {
    var res = await cindy.node.request({
      method: 'carlos/user-grant',
      params: { sessionId: issued.sid, requestId: issued.requestId },
      timeoutMs: 10000,
    })
    if (!res || !res.ok || !res.result || res.result.ok !== true) throw new Error('授权未记录')
    setGrantPhase(issued, 'allowed')
    await cindy.agent.run({ mode: 'continue', userActionToken: msg.userActionToken,
      promptTemplate: '用户选择：{{user_message}}\n用户已在确认卡片上允许本次操作。请原样重试刚才被要求确认的同一个 Carlos 请求（参数不变），仅放行这一次；不要扩大范围。',
      userMessage: '允许本次',
    })
  } catch (error) {
    stopGrantTimer(issued)
    drawGrant(msg.callId, '授权状态未知；不会自动重试，请让 Agent 重新发起请求。', true)
  }
  return true
}

// KV 仅为有界展示缓存，LWW 不参与执行领取；绝不保存命令、路径、diff 或点击票。
var staleIssued = Object.create(null)
async function staleCache() {
  var response = await fetch('/kv')
  if (!response.ok) throw new Error('展示缓存未知')
  var cfg = await response.json()
  var rows = Array.isArray(cfg.staleWizard) ? cfg.staleWizard : []
  rows = rows.filter(function (row) {
    return row && typeof row.callId === 'string' && row.callId.length <= 200 &&
      typeof row.sid === 'string' && row.sid.length <= 200 && /^[a-f0-9]{64}$/.test(row.caseKey)
  }).slice(-24).map(function (row) {
    return {
      callId: row.callId, sid: row.sid, caseKey: row.caseKey,
      detectedAt: Number(row.detectedAt) || 0, expiresAt: Number(row.expiresAt) || 0,
      requested: row.requested === true, deferred: row.deferred === true,
    }
  })
  return { cfg: cfg, rows: rows }
}

async function saveStaleCache(cache) {
  cache.cfg.staleWizard = cache.rows.slice(-24)
  var response = await fetch('/kv', { method: 'PUT', body: JSON.stringify(cache.cfg) })
  if (!response.ok) throw new Error('向导展示状态未保存；请使用普通验证入口')
}

async function rememberStale(callId, sid, stale) {
  var issued = { callId: callId, sid: sid, caseKey: stale.expected.caseKey,
    expiresAt: stale.expiresAt, ready: false, requested: false, viewed: false, deferred: false }
  staleIssued[callId] = issued
  try {
    var cache = await staleCache()
    if (staleIssued[callId] !== issued || issued.expiresAt <= Date.now()) return
    cache.rows = cache.rows.filter(function (row) { return row.callId !== callId })
    cache.rows.push({ callId: callId, sid: sid, caseKey: issued.caseKey,
      detectedAt: stale.detectedAt, expiresAt: issued.expiresAt, requested: false, deferred: false })
    await saveStaleCache(cache)
    if (staleIssued[callId] !== issued || issued.expiresAt <= Date.now()) return
    issued.ready = true
    drawStale(callId, '检测时发现验证之后有变化；查看将请求原会话读取当前 Git 未暂存差异，非验证时快照。')
  } catch (error) {
    if (staleIssued[callId] === issued) {
      issued.ready = false
      drawStale(callId, '向导状态未知；不会自动重试，请查看原任务。', true)
    }
  }
}

function drawStale(callId, text, hide) {
  var buttons = hide ? '' : '<div style="display:flex;gap:8px;flex-wrap:wrap"><button data-ghost-action="stale-view">查看变化</button><button data-ghost-action="stale-retry" data-ghost-primary>重新检查</button><button data-ghost-action="stale-defer">暂不继续</button></div>'
  cindy.send({
    type: 'card-update', callId: callId, v: 2, state: 'done', height: 150,
    html: '<div style="padding:12px;color:var(--text-primary,#222)"><p>' + text + '</p>' + buttons + '</div>',
  })
}

async function staleAction(msg) {
  if (['stale-view', 'stale-retry', 'stale-defer'].indexOf(msg.actionId) < 0) return
  var issued = staleIssued[msg.callId]
  function bound() { return issued && staleIssued[msg.callId] === issued && issued.sid === msg.sessionId }
  function eligible() { return bound() && issued.ready && !issued.deferred && issued.expiresAt > Date.now() }
  // 无内存签发或跨会话事件不能改变真实卡，也不能从缓存恢复资格。
  if (!eligible()) return
  var viewing = msg.actionId === 'stale-view'
  var deferring = msg.actionId === 'stale-defer'
  if (!deferring && (!msg.userActionToken || (viewing ? issued.viewed : issued.requested))) return
  if (deferring) issued.deferred = true
  try {
    var cache = await staleCache()
    if (!bound() || !issued.ready || issued.expiresAt <= Date.now() || (!deferring && issued.deferred)) return
    var row = cache.rows.find(function (item) {
      return item.callId === issued.callId && item.sid === issued.sid && item.caseKey === issued.caseKey && item.expiresAt === issued.expiresAt
    })
    if (!row) throw new Error('展示绑定未知')
    // 最后一次读取后在同一同步段领取，保存失败也不回滚重放。
    if (deferring) row.deferred = true
    else if (viewing) { if (issued.viewed) return; issued.viewed = true }
    else { if (issued.requested) return; issued.requested = true; row.requested = true }
    await saveStaleCache(cache)
    if (!bound() || !issued.ready || issued.expiresAt <= Date.now() || (!deferring && issued.deferred)) return
    if (deferring) {
      drawStale(msg.callId, '已收起提示；不取消或撤回已经提交的请求。', true)
      return
    }
    var guidance = viewing ?
      '请在原会话的新活跃工具调用中先用 flow_status 核对当前卡与原验证；卡已变化或无法确认则停止。再用 flow_diff_hunks 读取真实 Git 差异，明确这是当前 Git 未暂存差异，非验证时快照。错误只能报告未知，不能说无变化；空结果不能推断未跟踪或已暂存无变化。仅输出数量与行区间的脱敏摘要，不输出原命令、路径或原始 diff。不执行验证、PASS 或 falsify。' :
      '请沿原会话权限调用 Carlos call_tool，name 为 flow_run_verify，args 使用以下 sessionId 与 expected；不得省略 expected 或失败后回退普通执行，不自动 PASS 或 falsify。'
    var result = await cindy.agent.run({ mode: 'continue', userActionToken: msg.userActionToken,
      promptTemplate: '用户选择：{{user_message}}\n' + guidance + '\n{{event_json}}',
      userMessage: viewing ? '查看当前变化' : '重新检查原验证',
      event: { sessionId: issued.sid, expected: { caseKey: issued.caseKey } },
    })
    if (!eligible()) return
    if (!result || result.ok !== true) throw new Error('继续请求未知')
    drawStale(msg.callId, '已请求原会话继续；不代表已读取差异、执行命令或检查通过。')
  } catch (error) {
    if (bound() && !issued.deferred) {
      issued.ready = false
      drawStale(msg.callId, '向导状态未知；请查看原任务，不自动重试。', true)
    } else if (bound() && deferring) {
      drawStale(msg.callId, '向导状态未知；已停止后续交互，不撤回已提交请求。', true)
    }
  }
}

// ---- 自动激活：will-user-message 消息钩子；智能判定：did-tool-execution 旁听 + will-assistant-message 出口钩子 ----
//
// 背景：以前自动触发只能靠 OpenCode 的 chat.message 插件，Cindy 侧从未接线，
// 导致最近 7 天 81 个真实会话里 activation = 0（全部靠用户手敲 $门禁）。
//
// 职责边界：这里只负责「把本轮用户原话转给随包 MCP 的 flow_trigger_check」，
// 评分、节流、建占位卡全部在 Node 服务端（单一真源），沙箱不抄一份规则。
//
// 生效范围（宿主能力边界，2026-12-01 实测确认）：
//   · 宿主 `subscriptionGateway.ts` 的 `screenUserMessage` 只询问**合格会话**：
//     `isGhostEligibleSessionRow` 要求 `source ∈ {desktop,shared,plugin}` **且
//     `orcaRole == null`**。Orca Lead / Worker 会话（orcaRole 非空）直接按 allow
//     放行，**根本不会询问本钩子** —— 这是宿主设计，插件侧无法绕过。
//     所以在 Orca 会话里看不到自动激活提示是预期行为，不是本插件的故障。
//   · v3.5.0 起不再订阅 `will-start-turn`（它只在用户于「前置检查」里显式选定本插件时才被询问，
//     普通消息不会走它，且会读取每轮消息；用不到就不申请）。
//
// 预算：宿主对 `will-` 钩子的契约是 3 秒内回裁决、超时按 allow 放行；
// 宿主 cindy.node.request 硬约束：timeoutMs 必须在 1000–120000 毫秒之间。
// 此前设置 800ms 触发了 INVALID_REQUEST 校验硬拒绝，导致 7ms 快速 Fail-Open。
// 改为 1500ms（既满足 >= 1000ms 规范，又远在宿主 3000ms 钩子整体超时内）。
var TURN_TRIGGER_TIMEOUT_MS = 1500;

// 用户消息历史环形缓冲区（最多保留 5 轮宿主可信用户消息）
var recentUserMessages = {};

function pushUserMessageHistory(sessionId, text) {
  if (!sessionId || typeof text !== 'string') return;
  if (!recentUserMessages[sessionId]) recentUserMessages[sessionId] = [];
  recentUserMessages[sessionId].push(text);
  if (recentUserMessages[sessionId].length > 5) {
    recentUserMessages[sessionId].shift();
  }
}

async function activateOnTurn(msg, diag) {
  var data = (msg && msg.data) || {};
  var text = typeof data.text === 'string' ? data.text : '';
  var sid = typeof data.sessionId === 'string' ? data.sessionId : '';
  if (!text.trim()) return null;
  pushUserMessageHistory(sid, text);
  var history = recentUserMessages[sid] ? recentUserMessages[sid].slice(0, -1) : [];
  var args = {
    action: 'trigger_check',
    message: text,
    sessionId: sid || undefined,
    execute: true,
  };
  if (history.length > 0) args.recentMessages = history;
  var res = await cindy.node.request({
    method: 'tools/call',
    params: {
      name: 'carlos_verify',
      arguments: args,
    },
    timeoutMs: TURN_TRIGGER_TIMEOUT_MS,
    maxTotalMs: TURN_TRIGGER_TIMEOUT_MS + 100,
  });
  if (diag) {
    diag.node_ok = !!(res && res.ok);
    diag.node_is_error = !!(res && res.result && res.result.isError === true);
    if (res && !res.ok) {
      diag.node_error = {
        code: res.errorCode || res.code || (res.error && res.error.code) || 'UNKNOWN',
        message: res.message || (res.error && res.error.message) || null,
      };
    }
  }
  if (res && res.ok && res.result && res.result.content && res.result.content[0] && res.result.content[0].text) {
    try {
      var parsed = JSON.parse(res.result.content[0].text);
      if (diag) diag.parse_ok = true;
      return parsed;
    } catch (e) {
      if (diag) diag.parse_ok = false;
    }
  }
  return null;
}

// ---- 智能判定（宿主私有通道）----
// 判定核心跑在随包 Node 里；沙箱只转发。任何失败都静默降级：判定出问题不能影响用户对话。
// v3.6.0：出口钩子与工具旁听改走宿主私有方法（carlos/assistant-turn、carlos/tool-event），
// 不再经 tools/call —— 后者 Agent 可达，自报 platform/agent 不能再触发“降级 / 收尾”。
async function hostCall(method, params, timeoutMs) {
  try {
    var res = await cindy.node.request({
      method: method,
      params: params,
      timeoutMs: timeoutMs,
      maxTotalMs: timeoutMs + 100,
    });
    if (res && res.ok && res.result && typeof res.result === 'object' && res.result.ok === true) return res.result;
  } catch (e) { /* 静默降级 */ }
  return null;
}

// 用户消息：登记情绪姿态，并取回"上一轮检查点遗留问题"的一次性提醒。
async function judgeOnUserMessage(msg) {
  var data = (msg && msg.data) || {};
  if (typeof data.text !== 'string' || typeof data.sessionId !== 'string' || !data.sessionId) return null;
  // 这是宿主 will-user-message 事件（真实用户消息）。走宿主私有方法 carlos/user-turn，
  // 不走 tools/call：Agent 的工具调用无法到达该方法，因此只有真实用户消息能登记绕过词与确认依据。
  try {
    var res = await cindy.node.request({
      method: 'carlos/user-turn',
      params: { sessionId: data.sessionId, text: data.text },
      timeoutMs: TURN_TRIGGER_TIMEOUT_MS,
      maxTotalMs: TURN_TRIGGER_TIMEOUT_MS + 100,
    });
    if (res && res.ok && res.result && res.result.ok === true) return { reminder: res.result.reminder || null };
  } catch (e) { /* 静默降级：不阻断用户消息 */ }
  return null;
}

var TOOL_EVENT_TIMEOUT_MS = 5000;
var EXIT_HOOK_TIMEOUT_MS = 90000;
var EXIT_REWRITE_MAX_CHARS = 15500;

cindy.onHostMessage(async function (msg) {
  if (msg && msg.type === 'event' && msg.name === 'did-tool-execution') {
    // 旁听：只记账，不判定、不拦截（事件发生在工具执行之后）。
    var td = msg.data || {};
    if (td.eventType === 'tool_use' && typeof td.sessionId === 'string' && td.sessionId) {
      await hostCall('carlos/tool-event', { sessionId: td.sessionId, event: td }, TOOL_EVENT_TIMEOUT_MS);
    }
    return;
  }
  if (msg && msg.type === 'event' && msg.name === 'will-assistant-message') {
    // 出口钩子：回合末检查。通过时静默放行；有问题且已启用改写时，把检查结果追加到回复末尾。
    var verdict = { type: 'event-verdict', hookId: msg.hookId, action: 'allow' };
    try {
      var ad = msg.data || {};
      var original = typeof ad.text === 'string' ? ad.text : '';
      var cp = typeof ad.sessionId === 'string' && ad.sessionId
        ? await hostCall('carlos/assistant-turn', { sessionId: ad.sessionId, text: original.slice(0, 16000) }, EXIT_HOOK_TIMEOUT_MS)
        : null;
      if (cp && typeof cp.text === 'string' && cp.text && original && original.length + cp.text.length + 8 <= EXIT_REWRITE_MAX_CHARS) {
        verdict = { type: 'event-verdict', hookId: msg.hookId, action: 'rewrite', text: original + '\n\n---\n' + cp.text };
      }
    } catch (e) { /* 失败即放行 */ }
    try { cindy.send(verdict); } catch (e) { /* 回包失败由宿主 fail-open */ }
    return;
  }
  if (msg && msg.type === 'event' && msg.name === 'will-user-message') {
    // 有界诊断：只记状态与耗时，不存正文/cwd/命令/原始错误。
    var hookStartedAt = Date.now();
    var diag = {
      sid: msg.data && typeof msg.data.sessionId === 'string' ? msg.data.sessionId : null,
      received: true,
      text_chars: msg.data && typeof msg.data.text === 'string' ? msg.data.text.length : 0,
      node_ok: null,
      node_is_error: null,
      parse_ok: null,
      should_trigger: null,
      activated: null,
      resume_required: null,
      decision: 'pending',
      error_class: null,
      verdict_sent: false,
      duration_ms: null,
    };
    var promptInfo = null;
    var judgeInfo = null;
    try {
      var both = await Promise.all([
        activateOnTurn(msg, diag).catch(function (e) { diag.error_class = classifyHookError(e); return null; }),
        judgeOnUserMessage(msg),
      ]);
      promptInfo = both[0];
      judgeInfo = both[1];
    } catch (e) {
      // 超时/服务未就绪：静默放过，不阻断用户本轮消息。只记白名单分类。
      diag.error_class = classifyHookError(e);
    }
    if (promptInfo) {
      diag.should_trigger = promptInfo.should_trigger === true;
      diag.activated = promptInfo.activated === true;
      diag.resume_required = promptInfo.resume_required === true;
    }
    try {
      if (promptInfo && promptInfo.activated === true && promptInfo.should_trigger === true) {
        var goal = promptInfo.activationPlan && promptInfo.activationPlan.goal ? promptInfo.activationPlan.goal : (promptInfo.goal || '工程开发任务');
        var judgeReminder = judgeInfo && typeof judgeInfo.reminder === 'string' && judgeInfo.reminder ? '\n\n' + judgeInfo.reminder : '';
        var hint = '\n\n[Carlos 门禁已自动激活：已登记占位卡「' + goal + '」。请先调用 carlos_task 或 flow_submit_requirement 补齐 scope、acceptance 与 verify.cmd，再进行开发派发与验证。]';
        cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'rewrite', text: msg.data.text + hint + judgeReminder });
        diag.decision = 'rewrite_activation';
        diag.verdict_sent = true;
      } else if (promptInfo && promptInfo.should_trigger === true && promptInfo.resume_required === true) {
        // 只提示重新读取状态，不把已有卡认作本轮授权，也不重复开卡或验证。
        var resumeHint = '\n\n[Carlos 门禁提示：会话已有任务卡，本次未新开卡。请先调用 carlos_manage(action:"status") 核对当前任务和证据，再判断本轮是续接还是新需求；不得仅凭本提示覆盖旧卡，不要自动重验或重复执行已完成步骤。]';
        cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'rewrite', text: msg.data.text + resumeHint + (judgeInfo && typeof judgeInfo.reminder === 'string' && judgeInfo.reminder ? '\n\n' + judgeInfo.reminder : '') });
        diag.decision = 'rewrite_resume';
        diag.verdict_sent = true;
      } else if (judgeInfo && typeof judgeInfo.reminder === 'string' && judgeInfo.reminder) {
        // 没有触发开卡，但上一轮检查点有遗留问题：只提醒一次。
        cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'rewrite', text: msg.data.text + '\n\n' + judgeInfo.reminder });
        diag.decision = 'rewrite_judge_reminder';
        diag.verdict_sent = true;
      } else {
        // 分清两类 allow：node 失败/未解析 vs 后端正常但未触发。
        cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'allow' });
        diag.verdict_sent = true;
        diag.decision = promptInfo
          ? 'allow_no_trigger'
          : (diag.error_class ? 'allow_node_error' : 'allow_no_result');
      }
    } catch (e) {
      /* 回包失败按主机 onFailure 处理 */
      diag.error_class = diag.error_class || classifyHookError(e);
      diag.decision = 'allow_verdict_error';
    }
    diag.duration_ms = Date.now() - hookStartedAt;
    recordHookDiag(diag);
    return;
  }
  if (msg && msg.type === 'event' && msg.name === 'card-action') {
    try {
      if (await grantAction(msg)) return
      await staleAction(msg)
    } catch (error) {
      drawStale(msg.callId, '向导状态未知；请查看原任务，不自动重试。', true)
    }
    return
  }
  if (!msg || msg.type !== 'tool-call') return;
  try {
    var out;
    if (msg.tool === 'list_tools') out = await listTools(msg);
    else if (msg.tool === 'call_tool') out = await callToolRequest(msg);
    else {
      out = fail(msg, 'UNKNOWN_META_TOOL',
        '本插件提供 list_tools 与 call_tool 两段式门禁入口。');
    }
    cindy.send(out);
  } catch (e) {
    if (msg.args && msg.args.args && Object.prototype.hasOwnProperty.call(msg.args.args, 'expected')) {
      cindy.send(fail(msg, 'WIZARD_UNCERTAIN', '向导请求未确认；请查看原任务，不自动重试或回退执行。'))
      return
    }
    cindy.send(fail(msg, 'INTERNAL',
      '插件内部异常：' + (e && e.message ? e.message : String(e)) + '。可重试一次；持续失败请反馈。'));
  }
});