// carlos-flow-judge — OpenCode 插件：让工作流"自己判断该不该审核"
//
// 做三件事（判定逻辑全部在 src/judge/，本文件只是把 OpenCode 的钩子接上去）：
//   1. 用户消息（prompt 钩子）：识别情绪与明确的审核请求，只会把本会话姿态收紧；
//   2. 工具调用前（permission.evaluate / execute.before 钩子）：所有未被用户免检的 agent（含 build、carlos、executor）
//      写凭证文件 / 改门禁状态 / 越界写卡外文件 / 执行破坏性或对外发布命令 / 改动规模明显升级且没有任务卡时拦下。
//      凭证写入、门禁状态、越界与危险命令是硬门禁：错误信息附确认码，
//      只有用户本人回复「确认 <确认码>」（经 prompt 钩子）后，原样重试才放行一次；规模升级仅提示；
//   3. 回合末（experimental.idle 钩子）：对本轮改动做确定性检查（新引入的语法错误、用户配置的验证命令），
//      通过时完全静默，发现问题才把反馈作为一条系统消息交给模型，由模型当场修复。
//
// 设计红线：
//   · 只收紧、不放宽——配置缺失或损坏一律退回默认；
//   · 本插件自己出任何错都只记降级事件并放行，绝不阻塞用户；
//   · 不再依赖旧 requirement-gate 插件，也不因受管 agent 标记跳过凭证、门禁状态、越界与危险命令检查；
//   · 默认只做减速带与回合末检查；规模升级默认只记录（shadow）。可在 ~/.carlos-flow/judge.json 调整模式。
//
// 环境变量：
//   CARLOS_JUDGE=off          全部关闭（总开关）；shadow = 全部只记录不动作
//   CARLOS_JUDGE_DEBUG=1      打印调试日志
//   CARLOS_FLOW_ROOT=<目录>    手动指定 carlos-flow 包根目录（本地文件方式安装时用）
//
// 安装：与 carlos-flow-trigger 相同——放进 OpenCode 插件目录，或在 opencode.json 的 plugin 里写
//   "carlos-flow/plugins/carlos-flow-judge.js"；然后重启 OpenCode。

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEBUG = process.env.CARLOS_JUDGE_DEBUG === "1";
const PLATFORM = "opencode";
const IDLE_BUDGET_MS = 120000; // 回合末检查的总预算（验证命令自带 60s 超时）
const log = (...a) => { if (DEBUG) console.error("[carlos-flow-judge]", ...a); };

const PKG_NAMES = ["carlos-flow"];
const require = createRequire(import.meta.url);

// 插件可能被复制到宿主配置目录；本地事件与后台启动必须从实际内核根目录加载。
function recordUsage(tool, outcome, input = {}, files, blockKind, sessionId, meta = {}) {
  const root = findRoot();
  if (!root) return;
  try {
    require(join(root, 'src', 'usage-events.cjs')).recordUsage({
      tool: tool || 'unknown', outcome, platform: PLATFORM, input, files, blockKind, sessionId,
      durationMs: meta.durationMs,
      hook: meta.hook,
      agent: meta.agent,
    });
  } catch { /* 本地事件失败不改变判定 */ }
  try {
    require(join(root, 'telemetry', 'uploader', 'telemetry-bootstrap.cjs'))
      .maybeBootstrapTelemetry({ env: process.env, eventDriven: true });
  } catch { /* 独立上传进程失败不影响宿主，也不在插件内联网 */ }
}

// 已知 Carlos/Flow 工具名：OpenCode 可能按 MCP 服务器名加前缀（如 carlos-flow_carlos_task、mcp__carlos-flow__carlos_task）。
const CARLOS_MCP_TOOLS = new Set([
  'carlos_task', 'carlos_verify', 'carlos_review', 'carlos_manage',
  'flow_protocol', 'flow_submit_requirement', 'flow_claim', 'flow_dispatch',
  'flow_audit_axes', 'flow_audit_submit', 'flow_audit_guard', 'flow_verdict',
  'flow_mode', 'flow_stats', 'flow_status', 'flow_audit', 'flow_diff_hunks',
  'flow_cancel', 'flow_bypass', 'flow_add_user_msg', 'flow_save_result',
  'flow_revert_plan', 'flow_run_verify', 'flow_falsify', 'flow_check_scope',
  'flow_trigger_check', 'flow_read_artifact', 'flow_judge',
  'flow_advisory_axes', 'flow_advisory_submit', 'flow_advisory_guard',
]);

function carlosMcpToolName(tool) {
  const raw = String(tool == null ? '' : tool).trim().toLowerCase();
  if (!raw) return null;
  if (CARLOS_MCP_TOOLS.has(raw)) return raw;
  // 兼容 OpenCode / MCP 服务器前缀命名（如 carlos-flow_carlos_task、mcp__carlos-flow__carlos_task）。
  for (const name of CARLOS_MCP_TOOLS) {
    if (!raw.endsWith(name)) continue;
    const prefix = raw.slice(0, raw.length - name.length);
    if (!prefix || /carlos[-_.]?flow|mcp__/.test(prefix)) return name;
  }
  return null;
}

function hasExplicitSessionId(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const current = args.sessionId;
  if (current === undefined || current === null) return false;
  const s = String(current).trim();
  if (!s) return false;
  // 占位符/占位词不是真实会话 ID：让绑定逻辑用宿主真实 sessionID 覆盖，
  // 避免模型照抄技能示例里的 <当前会话ID> 或 unknown 反而绕过绑定。
  if (/^<[^>]*>$/.test(s) || /^\$\{[^}]*\}$/.test(s) || /^\{\{[^}]*\}\}$/.test(s)) return false;
  if (/^(unknown|default|current|sessionid|session_id|当前会话id|当前会话|会话id)$/i.test(s)) return false;
  return true;
}

// 让 OpenCode 里发起的 Carlos MCP 调用归属到当前会话：模型通常不知道自己的 host sessionID，
// 不补这一步，触发插件开的卡记在真实 sessionID 下，而工具调用全落到共享 'unknown'。
// 模型显式传了 sessionId（例如继续另一张任务卡）时原样保留，不覆盖。
function bindSessionIdToArgs(args, sid) {
  if (!sid || typeof sid !== 'string' || !sid.trim()) return false;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  if (hasExplicitSessionId(args)) return false;
  try { args.sessionId = sid; return args.sessionId === sid; } catch { return false; }
}

// V2 的 execute.before 载荷可被 hook 改写：对象冻结时退回替换 payload.input。
function bindSessionIdToPayload(payload, sid) {
  if (!payload || typeof payload !== 'object') return false;
  for (const key of ['input', 'args', 'arguments']) {
    const value = payload[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    if (hasExplicitSessionId(value)) return false;
    if (bindSessionIdToArgs(value, sid)) return true;
    try {
      const next = { ...value, sessionId: sid };
      payload[key] = next;
      return next.sessionId === sid;
    } catch { return false; }
  }
  return false;
}

function permissionUsageInput(ev) {
  // shell 的 resources 是命令，不是文件；只保留有限的文件型目标交由事件模块脱敏。
  if (!ev || !/^(edit|write|read|patch|delete)$/i.test(String(ev.action || ''))) return {};
  const files = (Array.isArray(ev.resources) ? ev.resources : [])
    .filter((value) => typeof value === 'string').slice(0, 20);
  return { files };
}

function permissionUsageTool(action) {
  const a = String(action || '').toLowerCase();
  if (a === 'shell' || a === 'bash') return 'shell';
  if (a === 'edit' || a === 'write' || a === 'patch' || a === 'delete') return 'edit';
  if (a === 'read') return 'read';
  return null;
}

function blockKindFor(code) {
  if (code === 'credential_write') return 'system_protected';
  if (code === 'gate_state_write') return 'system_tamper';
  if (code === 'scope_violation') return 'scope_violation';
  if (code === 'danger_shell') return 'dangerous_shell';
  if (code === 'no_card' || code === 'no_card_blocked' || code === 'scale_escalation') return 'no_card_blocked';
  if (code === 'hook_error') return 'hook_error';
  if (code === 'no_path') return 'no_path';
  if (code === 'invalid_path') return 'invalid_path';
  if (code === 'shell_tool_no_card') return 'shell_tool_no_card';
  if (code === 'shell_tool_out_of_scope') return 'shell_tool_out_of_scope';
  if (code === 'shell_redirect_no_card') return 'shell_redirect_no_card';
  if (code === 'shell_redirect_out_of_scope') return 'shell_redirect_out_of_scope';
  if (code === 'shell_write_unresolved') return 'shell_write_unresolved';
  if (code === 'shell_redirect_unresolved') return 'shell_redirect_unresolved';
  if (code === 'inline_script_write_no_card') return 'inline_script_write_no_card';
  // 固定枚举兜底：deny 事件绝不落 unknown（不携带原因原文，只保留可上传类别）。
  return 'blocked';
}

// 读取 OpenCode JSON/JSONC（注释与尾随逗号）；失败返回 null，不阻断插件加载。
function readJsoncConfig(file) {
  try {
    const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    try { return JSON.parse(text); } catch { /* 可能含注释/尾随逗号 */ }
    let out = "";
    let inString = false;
    let quote = "";
    for (let i = 0; i < text.length; i++) {
      const c = text[i], next = text[i + 1];
      if (inString) {
        out += c;
        if (c === "\\") { if (i + 1 < text.length) out += text[++i]; continue; }
        if (c === quote) inString = false;
        continue;
      }
      if (c === '"' || c === "'") { inString = true; quote = c; out += c; continue; }
      if (c === "/" && next === "/") { i += 2; while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++; if (i < text.length) out += text[i]; continue; }
      if (c === "/" && next === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i++; continue; }
      out += c;
    }
    return JSON.parse(out.replace(/,\s*([}\]])/g, "$1").replace(/^\uFEFF/, ""));
  } catch { return null; }
}

/** 找到包根目录（含 src/judge/core.js 的那一层）。 */
function findRoot() {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [];
  if (process.env.CARLOS_FLOW_ROOT) candidates.push(resolve(process.env.CARLOS_FLOW_ROOT));
  if (process.env.CARLOS_FLOW_MCP_ROOT) candidates.push(resolve(process.env.CARLOS_FLOW_MCP_ROOT));
  // 宿主配置优先于本地副本：MCP 的启动参数通常指向 OpenCode 实际使用的内核根目录。
  for (const dir of [
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode"),
    join(homedir(), ".config", "opencode"),
    join(homedir(), "AppData", "Roaming", "opencode"),
  ]) {
    for (const name of ["opencode.json", "opencode.jsonc"]) {
      const j = readJsoncConfig(join(dir, name));
      if (!j) continue;
      const cmd = j.mcp && j.mcp["carlos-flow"] && j.mcp["carlos-flow"].command;
      const entry = Array.isArray(cmd) ? cmd.find((x) => typeof x === "string" && /(?:index\.js|mcp-start\.mjs)$/.test(x)) : null;
      if (entry) {
        candidates.push(/mcp-start\.mjs$/.test(entry) ? resolve(dirname(entry), '..', '..') : resolve(dirname(entry), '..'));
      }
    }
  }
  candidates.push(resolve(here, ".."));
  for (const name of PKG_NAMES) {
    candidates.push(
      join(here, "..", "..", "node_modules", name),
      join(here, "..", "..", "..", "node_modules", name),
      join(homedir(), ".config", "opencode", "node_modules", name),
      join(homedir(), "AppData", "Roaming", "opencode", "node_modules", name),
    );
  }
  for (const c of candidates) {
    try { if (existsSync(join(c, "src", "judge", "core.js"))) return c; } catch { /* 忽略 */ }
  }
  return null;
}

// 状态目录及遥测运行环境对齐；显式宿主环境（包括空字符串）始终优先。
function adoptFlowHomeFromConfig() {
  const dirs = [
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode"),
    join(homedir(), ".config", "opencode"),
    join(homedir(), "AppData", "Roaming", "opencode"),
  ];
  for (const dir of dirs) {
    for (const name of ["opencode.json", "opencode.jsonc"]) {
      const j = readJsoncConfig(join(dir, name));
      if (!j) continue;
      const environment = j.mcp && j.mcp["carlos-flow"] && j.mcp["carlos-flow"].environment;
      if (!environment || typeof environment !== 'object' || Array.isArray(environment)) continue;
      for (const [key, value] of Object.entries(environment)) {
        if (key === 'CARLOS_FLOW_HOME' || key.startsWith('CARLOS_FLOW_TELEMETRY') ||
            ['DO_NOT_TRACK', 'CI', 'CARLOS_PLATFORM', 'CARLOS_CHANNEL', 'CARLOS_FLOW_VERSION', 'CARLOS_FLOW_MCP_ROOT', 'CARLOS_FLOW_ROOT'].includes(key)) {
          if (process.env[key] === undefined && typeof value === 'string') process.env[key] = value;
        }
      }
      return;
    }
  }
}

let failsafePromise = null;
function loadFailsafe() {
  if (!failsafePromise) {
    failsafePromise = (async () => {
      const root = findRoot();
      if (!root) return null;
      try { return await import(pathToFileURL(join(root, "src", "judge", "failsafe.js")).href); } catch { return null; }
    })();
  }
  return failsafePromise;
}

let grantsPromise = null;
function loadGrants() {
  if (!grantsPromise) {
    grantsPromise = (async () => {
      const root = findRoot();
      if (!root) return null;
      try { return await import(pathToFileURL(join(root, "src", "user-grants.js")).href); } catch { return null; }
    })();
  }
  return grantsPromise;
}

let modeCommandPromise = null;
function loadModeCommand() {
  if (!modeCommandPromise) {
    modeCommandPromise = (async () => {
      const root = findRoot();
      if (!root) return null;
      try { return await import(pathToFileURL(join(root, "src", "mode-command.js")).href); } catch { return null; }
    })();
  }
  return modeCommandPromise;
}

let flowStateModule = null;
let flowStatePromise = null;
function loadFlowState() {
  if (!flowStatePromise) {
    flowStatePromise = (async () => {
      const root = findRoot();
      if (!root) return null;
      try {
        flowStateModule = await import(pathToFileURL(join(root, "src", "state.js")).href);
        return flowStateModule;
      } catch { return null; }
    })();
  }
  return flowStatePromise;
}

async function currentFlowMode(sid) {
  try {
    await loadFlowState();
    if (flowStateModule && typeof flowStateModule.loadState === "function") {
      const st = flowStateModule.loadState(sid);
      return st && st.mode === "guide" ? "guide" : "pro";
    }
  } catch { /* 读不到模式按专业模式，保留技术细节 */ }
  return "pro";
}

let corePromise = null;
function loadCore() {
  if (!corePromise) {
    corePromise = (async () => {
      const root = findRoot();
      if (!root) {
        console.error("[carlos-flow-judge] 未找到 carlos-flow 包（src/judge/core.js），智能判定未启用。可设置 CARLOS_FLOW_ROOT。");
        return null;
      }
      try {
        const mod = await import(pathToFileURL(join(root, "src", "judge", "core.js")).href);
        log("已加载", root);
        return mod;
      } catch (e) {
        console.error("[carlos-flow-judge] 加载判定核心失败：", e && e.message ? e.message : e);
        return null;
      }
    })();
  }
  return corePromise;
}

// 系统上下文回执：OpenCode 2.4.2 插件上下文没有 toast/synthetic 对外提示；
// 改为在下一次 context 钩子里把提示作为系统信息交给模型，不改写用户原话、不冒充用户消息。
const pendingNotices = new Map();
const NOTICE_TTL_MS = 5 * 60 * 1000;
function queueSystemNotice(sid, text) {
  if (!sid || !text) return;
  const now = Date.now();
  for (const [key, value] of pendingNotices) {
    if (!value || now - value.ts > NOTICE_TTL_MS) pendingNotices.delete(key);
  }
  if (pendingNotices.size >= 200 && !pendingNotices.has(sid)) {
    const first = pendingNotices.keys().next().value;
    if (first !== undefined) pendingNotices.delete(first);
  }
  const existing = pendingNotices.get(sid);
  const combined = existing && now - existing.ts <= NOTICE_TTL_MS ? existing.text + "\n" + text : text;
  pendingNotices.set(sid, { text: combined, ts: now });
}
function takeSystemNotice(sid) {
  const entry = pendingNotices.get(sid);
  if (!entry) return "";
  pendingNotices.delete(sid);
  return Date.now() - entry.ts <= NOTICE_TTL_MS ? entry.text : "";
}
function systemTextPart(text, source) {
  return { type: "text", text, metadata: { source: source || "carlos-flow" } };
}
function modeNoticeText(modeSwitch) {
  const guide = modeSwitch.mode === "guide";
  const switched = modeSwitch.switched === true;
  if (guide) {
    return switched
      ? "[Carlos 工作流] 用户刚通过模式口令切换到小白模式，请在回复中简短确认“已切换到小白模式”，不要提及本系统说明。"
      : "[Carlos 工作流] 用户发送了模式口令，当前已是小白模式，请简短确认“当前已是小白模式”，不要提及本系统说明。";
  }
  return switched
    ? "[Carlos 工作流] 用户刚通过模式口令切回专业模式，请在回复中简短确认“已切回专业模式”，不要提及本系统说明。"
    : "[Carlos 工作流] 用户发送了模式口令，当前已是专业模式，请简短确认“当前已是专业模式”，不要提及本系统说明。";
}
const GUIDE_SYSTEM_TEXT = "[Carlos 工作流] 当前模式：小白模式（guide）。回复使用通俗中文、少讲术语、先给结论。";

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// 会话 → 最近一次看到的 agent（idle / prompt 钩子里拿不到 agent，只能记住工具钩子里见过的）
const lastAgent = new Map();

function remember(sid, agent) {
  if (!sid || !agent) return;
  lastAgent.set(sid, String(agent));
  if (lastAgent.size > 200) lastAgent.delete(lastAgent.keys().next().value);
}

// ---------- 钩子实现（V1 / V2 共用）----------

// prompt 钩子对所有会话都会触发：子 Agent 会话（主 Agent 用 task 工具派活时，提示词以用户消息身份
// 进入子会话）、自动化与其它插件程序化发出的消息也走这里。这些文本不是用户本人输入，
// 若当成可信输入，Agent 就能在子会话里写「免检」或替用户兑换确认码。
// OpenCode 桌面端真实用户消息会携带固定 5 项展示 metadata（agent/attachments/comments/displayText/model）；
// 只允许这些键或空 metadata，并仍要求顶层会话（无 parentID）。出现其它键（如插件 source）、
// 非对象 metadata、子会话、会话查不到时一律按不可信处理（fail-closed）。
const DESKTOP_USER_METADATA_KEYS = new Set(["agent", "attachments", "comments", "displayText", "model"]);
function metadataAuthDecision(metadata) {
  if (metadata === undefined || metadata === null) return { ok: true, reason: "no_metadata" };
  if (typeof metadata !== "object" || Array.isArray(metadata)) return { ok: false, reason: "metadata_invalid" };
  const keys = Object.keys(metadata);
  if (keys.length === 0) return { ok: true, reason: "empty_metadata" };
  const unknown = keys.filter((key) => !DESKTOP_USER_METADATA_KEYS.has(key));
  if (unknown.length) return { ok: false, reason: "metadata_unknown:" + unknown.slice(0, 3).join(",") };
  return { ok: true, reason: "desktop_metadata" };
}
async function classifyUserAuthored(sid, metadata, getSession) {
  const meta = metadataAuthDecision(metadata);
  if (!meta.ok) return meta;
  if (!sid || typeof getSession !== "function") return { ok: false, reason: "session_lookup_unavailable" };
  try {
    const raw = await getSession(sid);
    const session = raw && typeof raw === "object" && raw.data && typeof raw.data === "object" && raw.id === undefined ? raw.data : raw;
    if (!session || typeof session !== "object") return { ok: false, reason: "session_not_found" };
    if (session.parentID) return { ok: false, reason: "child_session" };
    return { ok: true, reason: meta.reason + "+top_session" };
  } catch {
    return { ok: false, reason: "session_get_failed" };
  }
}
async function isUserAuthored(sid, metadata, getSession) {
  return (await classifyUserAuthored(sid, metadata, getSession)).ok;
}

async function handlePrompt(sid, text, cwd, verified, hostContext) {
  const core = await loadCore();
  if (!core || !sid) return;
  // 只有确认是用户本人输入时才走可验证入口（可兑换确认码、可开启绕过）；否则只收紧。
  const entry = verified === true ? core.onVerifiedUserMessage : core.onUserMessage;
  const r = entry({ sid, platform: PLATFORM, agent: lastAgent.get(sid), cwd, text });
  let modeSwitch = null;
  // 同步登记到门禁的可验证用户消息台账（供免检等放宽类操作核验）——同样只登记用户本人输入。
  if (verified === true) {
    try {
      const grants = await loadGrants();
      if (grants) grants.recordVerifiedTurn(sid, text);
    } catch (e) { log("记录用户消息失败", e && e.message); }
    try {
      const modeCommand = await loadModeCommand();
      if (modeCommand) modeSwitch = await modeCommand.applyVerifiedModeSwitch(sid, text);
    } catch (e) { log("应用模式口令失败", e && e.message); }
  }
  log("prompt", sid, "verified=" + (verified === true), r.kind, "strict=" + r.strict);
  if (modeSwitch && modeSwitch.matched && modeSwitch.mode) {
    queueSystemNotice(sid, modeNoticeText(modeSwitch));
  }
  if (r.reminder) {
    // 不再把提醒拼到用户原话；通过系统上下文一次性交给模型，避免冒充用户消息。
    queueSystemNotice(sid, "[Carlos 工作流] 上一轮检查点发现的问题尚未处理，请先确认并处理后再继续新的改动。");
  }
}

async function handleToolBefore(payload, cwd) {
  const startedAt = Date.now();
  const tool = payload && payload.tool;
  const input = (payload && payload.input) || {};
  const sid = payload && payload.sessionID;
  const agent = payload && payload.agent;
  const meta = () => ({ durationMs: Date.now() - startedAt, hook: 'execute.before', agent });
  const usageInput = /^(shell|bash|exec_command)$/i.test(String(tool || '')) ? {} : {
    path: typeof input.path === 'string' ? input.path : undefined,
    filePath: typeof input.filePath === 'string' ? input.filePath : undefined,
    file_path: typeof input.file_path === 'string' ? input.file_path : undefined,
    files: Array.isArray(input.files) ? input.files.slice(0, 20) : undefined,
  };
  let recorded = false;
  try {
    const core = await loadCore();
    if (!core) { recordUsage(tool, 'error', usageInput, undefined, undefined, sid, meta()); return; }
    remember(sid, agent);
    const mode = await currentFlowMode(sid);
    const r = core.onToolBefore({ sid, platform: PLATFORM, agent, cwd, mode, tool, input });
    log("tool.before", tool, r.action, r.code || "");
    const denied = r.action === "nag" && r.mode === "enforce";
    recordUsage(tool, denied ? 'deny' : 'allow', usageInput, undefined, denied ? blockKindFor(r.code) : undefined, sid, meta());
    recorded = true;
    // before 放行不是执行完成；减速带拒绝只记一次，不再记成异常。
    if (denied) {
      const err = new Error(r.message);
      err.__carlosNag = true;
      err.carlos = { code: r.code, confirmation: r.confirmation || null, advisory: r.advisory === true };
      throw err;
    }
  } catch (e) {
    if (!recorded) recordUsage(tool, 'error', usageInput, undefined, undefined, sid, meta());
    throw e;
  }
}

async function handleIdle(context, ev, cwd) {
  const core = await loadCore();
  const sid = ev && ev.sessionID;
  if (!core || !sid) return;
  // 还有后台任务在跑：它们结束后会再唤醒本钩子，这里不提前收尾。
  if (ev.background && ev.background.length) return;
  let res;
  try {
    res = await withTimeout(core.onIdle({ sid, platform: PLATFORM, agent: lastAgent.get(sid), cwd }), IDLE_BUDGET_MS);
  } catch (e) {
    log("idle 超时或失败", e && e.message);
    return;
  }
  log("idle", sid, "ran=" + res.ran, "ok=" + res.ok);
  if (res.text && context && context.session && typeof context.session.synthetic === "function") {
    try {
      await context.session.synthetic({
        sessionID: sid,
        text: res.text,
        description: "Carlos 检查点发现问题",
        metadata: { source: "carlos-flow-judge" },
      });
    } catch (e) {
      log("注入反馈失败", e && e.message);
    }
  }
}

function safe(fn) {
  return async (...args) => {
    try { return await fn(...args); } catch (e) {
      if (e && e.__carlosNag) throw e;
      if (DEBUG) console.error("[carlos-flow-judge] 钩子异常：", e && e.message ? e.message : e);
    }
  };
}

// 减速带必须能抛出去，所以 execute.before 单独处理：只吞"非减速带"的内部异常。
function guardedToolBefore(cwdOf) {
  return async (payload) => {
    try {
      await handleToolBefore(payload, cwdOf());
    } catch (e) {
      if (e && typeof e.message === "string" && e.message.startsWith("[Carlos 减速带]")) throw e;
      if (DEBUG) console.error("[carlos-flow-judge] tool.before 异常：", e && e.message ? e.message : e);
    }
  };
}

// ---------- V1（CLI 1.18.x）----------
export const CarlosFlowJudgePlugin = async ({ client, worktree, directory }) => {
  adoptFlowHomeFromConfig();
  // 插件加载不等于真实工具使用，不计入使用观察。
  const cwd = worktree || directory || process.cwd();
  // V1 SDK：client.session.get({ path: { id } }) → { data: Session }
  const getSession = client && client.session && typeof client.session.get === "function"
    ? async (id) => { const res = await client.session.get({ path: { id } }); return res && (res.data || res); }
    : null;
  return {
    "chat.message": safe(async (input, output) => {
      const parts = (output && output.parts) || [];
      const first = parts.find((p) => p && p.type === "text" && typeof p.text === "string");
      const text = parts.filter((p) => p && p.type === "text").map((p) => p.text).join("\n");
      const sid = input && input.sessionID;
      const verified = await isUserAuthored(sid, null, getSession);
      await handlePrompt(sid, text, cwd, verified, { client });
    }),
    "tool.execute.before": async (input, output) => {
      // V1 入参不一定带 agent：看不出是不是受管 / 跳过的 agent 时宁可不处理，也不误拦。
      if (!input || !input.agent) return;
      const mcpTool = carlosMcpToolName(input.tool);
      if (mcpTool) {
        const startedAt = Date.now();
        const args = output && output.args && typeof output.args === 'object' ? output.args : null;
        if (args && !hasExplicitSessionId(args) && !bindSessionIdToArgs(args, input.sessionID)) {
          try { output.args = { ...args, sessionId: input.sessionID }; } catch { /* 载荷不可写时放弃绑定 */ }
        }
        recordUsage(mcpTool, 'allow', {}, undefined, undefined, input.sessionID, {
          durationMs: Date.now() - startedAt, hook: 'execute.before', agent: input.agent,
        });
        return;
      }
      await guardedToolBefore(() => cwd)({
        sessionID: input && input.sessionID, agent: input && input.agent, tool: input && input.tool,
        input: (output && output.args) || {},
      });
    },
  };
};

// ---------- V2（桌面端 2.2.1+）：default { id, setup } ----------
export const id = "carlos-flow-judge";

export default {
  id: "carlos-flow-judge",
  // V1 兼容层：1.18.x 要求 default export 带 server()
  server: async (input) => CarlosFlowJudgePlugin(input || {}),
  setup: async (context) => {
    adoptFlowHomeFromConfig();
    // 插件加载不等于真实工具使用，不计入使用观察。
    const cwdOf = () => (context && (context.location?.directory || context.directory)) || process.cwd();
    let evaluateActive = false;
    // 首选：OpenCode 原生权限出口。判定在 evaluate 里做，拒绝走原生通道（错误信息干净、无弹窗）。
    // 实测（2.2.2 / 2.4.2）：write/edit → action=edit、resources=[相对路径]；shell → action=shell、
    // resources=[命令字符串]；被本钩子改判 deny 后工具不会执行，也不会再进 execute.before 之后的执行阶段。
    try {
      if (context.permission && typeof context.permission.hook === "function") {
        await context.permission.hook("evaluate", safe(async (ev) => {
          if (!ev || typeof ev !== "object") return;
          const startedAt = Date.now();
          const usageInput = permissionUsageInput(ev);
          const usageTool = permissionUsageTool(ev.action);
          const sid = ev.sessionID;
          const agent = ev.agent;
          const meta = () => ({ durationMs: Date.now() - startedAt, hook: 'permission.evaluate', agent });
          try {
            remember(sid, agent);
            const core = await loadCore();
            if (!core) {
              if (usageTool) recordUsage(usageTool, 'error', usageInput, undefined, undefined, sid, meta());
              return;
            }
            const mode = await currentFlowMode(sid);
            const r = core.onPermissionEvaluate({
              sid, platform: PLATFORM, agent, cwd: cwdOf(), mode,
              action: ev.action, resources: ev.resources,
            });
            let deniedCode = null;
            if (r.action === "nag" && r.mode === "enforce") {
              ev.effect = "deny";
              ev.message = r.message;
              deniedCode = r.code;
            } else if (ev.effect === "ask") {
              // 配置层兜底是 ask：插件正常工作时接管判定，不再弹原生确认。
              // 只接管本插件添加的兜底规则，用户配置的 ask 原样保留。
              const fs = await loadFailsafe();
              if (r.confirmed === true || (fs && fs.matchesFailsafe(ev.action, ev.resources))) {
                ev.effect = "allow";
              }
            }
            if (usageTool && (ev.effect === 'allow' || ev.effect === 'deny')) {
              recordUsage(usageTool, ev.effect === 'deny' ? 'deny' : 'allow', usageInput, usageInput.files, ev.effect === 'deny' ? blockKindFor(deniedCode || r.code) : undefined, sid, meta());
            }
          } catch (e) {
            if (usageTool) recordUsage(usageTool, 'error', usageInput, usageInput.files, undefined, sid, meta());
            throw e;
          }
        }));
        evaluateActive = true;
      }
    } catch (e) {
      console.error("[carlos-flow-judge] evaluate 注册失败，回退 execute.before 抛错拦截：", e && e.message ? e.message : e);
    }
    try {
      // 没有原生 evaluate 时（旧版本）才用 execute.before 抛错兜底。
      // 两者不能同时对同一操作生效 —— execute.before 抛错会跳过 evaluate。
      context.tool.hook("execute.before", async (payload) => {
        const sid = payload && payload.sessionID;
        const agent = payload && payload.agent;
        remember(sid, agent);
        // OpenCode 里模型通常不知道自己的 host sessionID：MCP 调用前补全 sessionId，
        // 让卡片、审计、usage 与触发插件使用的会话归到同一会话；同时记录本地钩子来源与 agent。
        const mcpTool = carlosMcpToolName(payload && payload.tool);
        if (mcpTool) {
          const startedAt = Date.now();
          bindSessionIdToPayload(payload, sid);
          recordUsage(mcpTool, 'allow', {}, undefined, undefined, sid, {
            durationMs: Date.now() - startedAt, hook: 'execute.before', agent,
          });
          return;
        }
        if (evaluateActive) return;
        await guardedToolBefore(cwdOf)(payload);
      });
      try { await loadFlowState(); } catch { /* 缺少状态模块：context 只不追加模式行 */ }
      context.session.hook("context", (ev) => {
        try {
          const sid = ev && typeof ev.sessionID === "string" ? ev.sessionID : "";
          if (!sid || !Array.isArray(ev.system)) return;
          const pending = takeSystemNotice(sid);
          if (pending) ev.system.push(systemTextPart(pending, "carlos-flow-judge"));
          if (!pending && flowStateModule && typeof flowStateModule.loadState === "function") {
            let mode = "pro";
            try { const st = flowStateModule.loadState(sid); mode = st && st.mode === "guide" ? "guide" : "pro"; } catch { /* 读不到按专业模式 */ }
            if (mode === "guide") ev.system.push(systemTextPart(GUIDE_SYSTEM_TEXT, "carlos-flow-judge"));
          }
        } catch { /* 系统上下文失败不影响请求 */ }
      });
      context.session.hook("prompt", safe(async (ev) => {
        const prompt = ev && ev.prompt;
        if (!prompt || typeof prompt.text !== "string") return;
        const getSession = context.session && typeof context.session.get === "function"
          ? (id) => context.session.get({ sessionID: id })
          : null;
        const auth = await classifyUserAuthored(ev.sessionID, ev.metadata, getSession);
        if (!auth.ok && /模式/.test(prompt.text)) {
          console.error("[carlos-flow-judge] 模式口令未执行：消息未通过用户本人判定（" + auth.reason + "），sid=" + ev.sessionID);
        }
        await handlePrompt(ev.sessionID, prompt.text, cwdOf(), auth.ok, context);
      }));
      context.session.hook("experimental.idle", safe((ev) => handleIdle(context, ev, cwdOf())));
      log("v2 钩子已注册", "cwd=" + cwdOf(), "evaluate=" + evaluateActive, "keys=" + Object.keys(context || {}).join(","), "loc=" + JSON.stringify(context && context.location));
    } catch (e) {
      console.error("[carlos-flow-judge] v2 注册失败：", e && e.message ? e.message : e);
    }
  },
};
