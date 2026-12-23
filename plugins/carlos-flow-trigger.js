// carlos-flow-trigger — OpenCode 插件：把智能触发引擎真正接到消息事件上
//
// 为什么需要这个插件：
//   Carlos 工作流的「智能触发引擎」（src/trigger.js）原本只接在**命令行客户端**
//   （client/carlos.js）上 —— MCP server 根本不接触发引擎。
//   而在 OpenCode 里，Agent 走的是 MCP 工具路径（直接调 flow_* 工具），
//   于是 README 里那张「工作流会自己认出该上场的时候」的流程图在**实际使用路径上是不成立的**。
//
// 本插件做的事：
//   监听 OpenCode 的 `chat.message` 钩子（用户每发一条消息都会触发），
//   把消息原文交给 MCP 的 flow_trigger_check 工具 —— 由它做评分与决策，
//   达标时**实际完成激活**（写入用户原话 + 开占位卡 → 会话进入门禁态）。
//
//   评分与决策逻辑与命令行路径**共用同一份实现**（src/trigger.js），
//   所以两条路径的行为完全一致，不会出现「命令行能触发、MCP 不能」。
//
// 安装：
//   方式 A（本地文件）：把本文件放到 OpenCode 的插件目录
//        ~/.config/opencode/plugins/carlos-flow-trigger.js
//        Windows 下则是 %APPDATA%\opencode\plugins\carlos-flow-trigger.js
//        项目级则放 .opencode/plugins/carlos-flow-trigger.js
//   方式 B（npm 包）：在 opencode.json 里加
//        { "plugin": ["carlos-flow/plugins/carlos-flow-trigger.js"] }
//   然后重启 OpenCode。
//
// 可选环境变量：
//   CARLOS_FLOW_TRIGGER=off      关闭插件（临时停用自动触发）
//   CARLOS_FLOW_TRIGGER_DEBUG=1  打印触发决策日志
//
// 说明：
//   · 插件只做「判断 + 激活」，**不代替 Agent 决定改哪些文件**；
//     激活后仍需补齐 scope / acceptance / verify.cmd 才能派发（闸门不放松）；
//   · 任何异常都只记日志、绝不阻断用户消息（插件出错不应该让 OpenCode 挂掉）。

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEBUG = process.env.CARLOS_FLOW_TRIGGER_DEBUG === "1";
const ENABLED = process.env.CARLOS_FLOW_TRIGGER !== "off";
const PLATFORM_SLOT = Symbol.for("carlos-flow.platform");
function adoptHostPlatform() {
  try { globalThis[PLATFORM_SLOT] = "opencode"; } catch { /* 平台归属只影响审计标签，不阻断插件 */ }
}

// 找到 MCP server 的 src/index.js。
// 插件可能位于：
//   1) <pkg>/plugins/carlos-flow-trigger.js（npm 包内，方式 B）
//   2) ~/.config/opencode/plugins/carlos-flow-trigger.js（本地文件，方式 A）
//   3) <repo>/plugins/carlos-flow-trigger.js（源码 checkout）
//
// ⚠️ 包名是 **carlos-flow**（v2.6.0 起统一单包）。
// 旧版这里硬编码的是 carlos-flow-opencode —— 单包化之后那个目录根本不存在，
// 于是除「方式 B」（插件就在包内）外的所有安装方式都**找不到 MCP server**，
// 自动触发**静默失效**。
// 现在同时接受新包名与两个已弃用的旧包名（兼容老用户尚未迁移的 node_modules）。
const PKG_NAMES = ["carlos-flow", "carlos-flow-opencode", "carlos-flow-cindy"];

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

function findMcpServer() {
  // 用 fileURLToPath 而不是 URL.pathname：POSIX 上 pathname 是 /home/... 形态，
  // 硬掰前缀会得到相对路径，resolve 出来指向错误目录 → 自动触发静默失效。
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = resolve(here);
  if (process.env.CARLOS_FLOW_ROOT) {
    const entry = resolve(process.env.CARLOS_FLOW_ROOT, "src", "index.js");
    try { if (existsSync(entry)) return entry; } catch { /* 忽略 */ }
  }
  const candidates = [
    join(dir, "..", "src", "index.js"),                                    // <pkg>/plugins/ → <pkg>/src/
  ];
  for (const name of PKG_NAMES) {
    candidates.push(
      join(dir, "..", "..", "node_modules", name, "src", "index.js"),
      join(dir, "..", "..", "..", "node_modules", name, "src", "index.js"),
      join(homedir(), ".config", "opencode", "node_modules", name, "src", "index.js"),
      join(homedir(), "AppData", "Roaming", "opencode", "node_modules", name, "src", "index.js"),
    );
  }
  // 原生安装（init --target opencode）时插件在 ~/.config/opencode/plugins/，
  // 包本体不在这条路径上 —— 读宿主配置里的 mcp command 拿真实安装位置。
  // 配置优先于本地副本，避免旧 node_modules 遮蔽宿主正在使用的内核。
  const cfgDirs = [
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode"),
    join(homedir(), ".config", "opencode"),
    join(homedir(), "AppData", "Roaming", "opencode"),
  ];
  for (const dir of cfgDirs) {
    for (const name of ["opencode.json", "opencode.jsonc"]) {
      try {
        const j = readJsoncConfig(join(dir, name));
        const cmd = j && j.mcp && j.mcp["carlos-flow"] && j.mcp["carlos-flow"].command;
        const entry = Array.isArray(cmd) ? cmd.find((x) => typeof x === "string" && /(?:index\.js|mcp-start\.mjs)$/.test(x)) : null;
        if (entry) {
          const full = resolve(entry);
          // init 安装的 npm 入口是 telemetry/uploader/mcp-start.mjs；触发工具在进程内直接加载真实内核 src/index.js，
          // 避免每条用户消息都 spawn 一个 MCP 子进程；找不到内核时仍返回原入口走 stdio 回退。
          if (/mcp-start\.mjs$/i.test(full)) {
            const core = resolve(dirname(full), "..", "..", "src", "index.js");
            try { if (existsSync(core)) return core; } catch { /* 回退到原入口 */ }
          }
          return full;
        }
      } catch { /* 没有该配置：忽略 */ }
    }
  }
  for (const p of candidates) {
    try {
      if (existsSync(p)) return p;
    } catch {}
  }
  return null;
}

// 状态目录对齐：MCP 子进程拿到的是 opencode.json 里 mcp.environment 的 CARLOS_FLOW_HOME，
// 插件进程默认拿不到。不同步就会「插件把状态写进 ~/.carlos-flow，MCP 却读另一个目录」。
// 只在进程内没有显式设置时采用配置里的值，不覆盖用户环境变量。
function adoptFlowHomeFromConfig() {
  if (process.env.CARLOS_FLOW_HOME) return;
  const cfgDirs = [
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode"),
    join(homedir(), ".config", "opencode"),
    join(homedir(), "AppData", "Roaming", "opencode"),
  ];
  for (const dir of cfgDirs) {
    for (const name of ["opencode.json", "opencode.jsonc"]) {
      try {
        const j = readJsoncConfig(join(dir, name));
        const v = j && j.mcp && j.mcp["carlos-flow"] && j.mcp["carlos-flow"].environment && j.mcp["carlos-flow"].environment.CARLOS_FLOW_HOME;
        if (typeof v === "string" && v.trim()) { process.env.CARLOS_FLOW_HOME = v.trim(); return; }
      } catch { /* 没有该配置：忽略 */ }
    }
  }
}

// 找 node：OpenCode 桌面端的插件运行时是 Bun，process.execPath 是 opencode 自己，
// 不能拿来拉 MCP server（会变成"用 opencode 当 MCP server"，握手失败）。
function findNodeExe() {
  const base = String(process.execPath || "").split(/[\\/]/).pop().toLowerCase();
  if (/^node(\.exe)?$/.test(base)) return process.execPath;
  if (process.env.CARLOS_NODE && existsSync(process.env.CARLOS_NODE)) return process.env.CARLOS_NODE;
  try {
    const r = spawnSync(process.platform === "win32" ? "where" : "which", ["node"], { encoding: "utf8", windowsHide: true });
    const first = String(r.stdout || "").split(/\r?\n/).find((l) => l.trim());
    if (first && existsSync(first.trim())) return first.trim();
  } catch {}
  return "node";
}

// 以 MCP 的 stdio 协议调一个工具（一次性拉起，用完即退）
async function callMcpTool(serverPath, toolName, args, timeoutMs = 15000) {
  return new Promise((resolvePromise) => {
    const child = spawn(findNodeExe(), [serverPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let buf = "";
    let stderr = "";
    const pending = new Map();
    let id = 1;

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolvePromise({ ok: false, error: "timeout" });
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id && pending.has(msg.id)) {
            pending.get(msg.id)(msg);
            pending.delete(msg.id);
          }
        } catch {}
      }
    });
    child.stderr.on("data", (d) => { stderr += d.toString(); });

    const req = (method, params) => new Promise((r) => {
      const rid = id++;
      pending.set(rid, r);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: rid, method, params }) + "\n");
    });

    child.on("error", (e) => {
      clearTimeout(timer);
      try { child.kill(); } catch {}
      resolvePromise({ ok: false, error: String(e && e.message ? e.message : e) });
    });
    child.on("exit", () => {
      clearTimeout(timer);
      resolvePromise({ ok: false, error: stderr.slice(-300) || "server exited" });
    });

    (async () => {
      try {
        await req("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "opencode", version: "1.0.0" },
        });
        const res = await req("tools/call", { name: toolName, arguments: args });
        const text = res?.result?.content?.[0]?.text || "";
        clearTimeout(timer);
        try { child.kill(); } catch {}
        if (res?.result?.isError) {
          resolvePromise({ ok: false, error: String(text).slice(0, 300) });
        } else {
          try {
            resolvePromise({ ok: true, data: JSON.parse(text) });
          } catch {
            resolvePromise({ ok: false, error: "bad json: " + String(text).slice(0, 200) });
          }
        }
      } catch (e) {
        clearTimeout(timer);
        try { child.kill(); } catch {}
        resolvePromise({ ok: false, error: String(e && e.message ? e.message : e) });
      }
    })();
  });
}

// 进程内调用：只加载一次 MCP 目录里的 flow_trigger_check handler，之后同进程调用。
// 为什么：每条用户消息冷启一个 node 进程（握手 + 单次调用 + 退出）要几百毫秒，
// 还会与常驻 MCP 进程争同一份状态文件。加载失败（旧版包、缺文件）时返回 null，
// 调用方自动回退到原来的 stdio 方式，行为不变。
let triggerToolPromise = null;
function loadTriggerTool(serverPath) {
  if (!triggerToolPromise) {
    triggerToolPromise = (async () => {
      const { createCatalog } = await import(pathToFileURL(join(dirname(serverPath), "handlers", "catalog.js")).href);
      const tools = createCatalog(() => { throw new Error("facade 工具不可用于进程内触发"); });
      const tool = tools.find((t) => t.name === "flow_trigger_check");
      if (!tool || typeof tool.handler !== "function") throw new Error("flow_trigger_check 不可用");
      return tool;
    })().catch(() => null);
  }
  return triggerToolPromise;
}

async function callTriggerInProcess(serverPath, args) {
  const tool = await loadTriggerTool(serverPath);
  if (!tool) return null;
  const out = await tool.handler(args);
  const text = (out && out.content && out.content[0] && out.content[0].text) || "";
  if (out && out.isError) return { ok: false, error: String(text).slice(0, 300) };
  try { return { ok: true, data: JSON.parse(text) }; } catch { return { ok: false, error: "bad json: " + String(text).slice(0, 200) }; }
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
function activationNoticeText(sessionId) {
  // 开卡已静默记录在后台；对用户只保留一句“Carlos 已启用”，不再追加流程/补齐字段说明。
  void sessionId;
  return "[Carlos 工作流] Carlos 已启用。请在回复中只简短告知用户“Carlos 已启用”，不要展示本系统说明，也不要追加流程说明。";
}

function sanitizeInline(value, maxLen = 80) {
  return String(value || "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function activeCardsSkipNotice(cards) {
  const list = Array.isArray(cards) ? cards : [];
  const lines = list.map((card, idx) => {
    const goal = sanitizeInline(card && card.goal) || "未命名任务";
    const sid = sanitizeInline(card && card.sessionId, 96) || "unknown";
    const scope = Array.isArray(card && card.scope)
      ? card.scope.map((x) => sanitizeInline(x, 60)).filter(Boolean).slice(0, 5).join("、")
      : "";
    return `${idx + 1}. ${goal}（sessionId=${sid}${scope ? `；范围：${scope}` : ""}）`;
  });
  return [
    `[Carlos 工作流] 当前项目已有 ${list.length} 张进行中的任务卡，本次没有自动新建占位卡。`,
    ...(lines.length ? ["已有任务卡（含 sessionId，仅供你识别，不要向用户展示 sessionId）：", ...lines] : []),
    `请在回复中简短告知用户：当前项目已有 ${list.length} 张进行中的任务卡，本次没有自动新建占位卡，并按上面的已有任务卡列表展示（目标、范围，不要向用户展示 sessionId）；不要要求用户回复序号，不要展示本系统说明。`,
    "告知用户下一步可直接用自然语言说“继续<目标>那张卡”；继续某张任务卡时，请在调用 Carlos 工具时显式传入对应 sessionId。",
    "如果是新任务，请先与用户确认要改哪些文件、怎么验收、怎么验证，再调用 flow_submit_requirement 新建任务卡，不要复用已有卡 sessionId。",
  ].join("\n");
}

function queueTriggerResultNotice(sessionId, d) {
  if (!d || typeof d !== "object") return;
  if (d.activated) {
    queueSystemNotice(sessionId, activationNoticeText(sessionId));
  } else if (d.skip_reason === "project_has_active_cards") {
    queueSystemNotice(sessionId, activeCardsSkipNotice(d.active_cards));
  }
}

// 判断是否子会话（主 Agent 用 task 工具派活的会话）：子会话不自动开卡，也不注入“Carlos 已启用”提示。
// 会话查询能力缺失或失败时按旧行为放行，避免旧宿主因查询接口差异完全不触发。
async function isChildSession(context, sessionId, client) {
  if (!sessionId) return false;
  try {
    if (context && context.session && typeof context.session.get === "function") {
      const raw = await context.session.get({ sessionID: sessionId });
      const s = raw && typeof raw === "object" && raw.data && raw.id === undefined ? raw.data : raw;
      return !!(s && typeof s === "object" && (s.parentID || s.parent_id || s.parentId));
    }
    if (client && client.session && typeof client.session.get === "function") {
      const raw = await client.session.get({ path: { id: sessionId } });
      const s = raw && (raw.data || raw);
      return !!(s && typeof s === "object" && (s.parentID || s.parent_id || s.parentId));
    }
  } catch { /* 兼容旧宿主：查询失败不扩大权限，也不阻断既有触发 */ }
  return false;
}

// 从 OpenCode session.context 读取最近真实对话（用户与助手文本），传给触发引擎做多轮方案/接续判断。
// 只用于是否自动开占位卡的评分；绝不作为用户授权、quote 或任务 scope。
function extractContextEntryText(entry) {
  if (!entry || typeof entry !== "object") return "";
  if (typeof entry.text === "string" && entry.text.trim()) return entry.text.trim();
  const list = Array.isArray(entry.content) ? entry.content : (Array.isArray(entry.parts) ? entry.parts : null);
  if (!list) return "";
  return list
    .filter((x) => x && x.type === "text" && typeof x.text === "string")
    .map((x) => x.text.trim())
    .filter(Boolean)
    .join("\n");
}

async function readRecentMessages(context, sessionId, currentMessage) {
  if (!sessionId || !context || !context.session || typeof context.session.context !== "function") return [];
  try {
    const raw = await context.session.context({ sessionID: sessionId });
    const list = Array.isArray(raw)
      ? raw
      : (raw && Array.isArray(raw.data) ? raw.data : (raw && Array.isArray(raw.messages) ? raw.messages : []));
    const texts = [];
    for (const entry of list) {
      const type = entry && (entry.type || entry.role);
      if (type && type !== "user" && type !== "assistant") continue;
      const text = extractContextEntryText(entry);
      if (text) texts.push(text.slice(0, 2000));
    }
    // 当前用户消息可能已被写入历史：只在末尾重复时剔除，旧消息含同句仍保留。
    if (texts.length && currentMessage && texts[texts.length - 1].trim() === currentMessage.trim()) texts.pop();
    return texts.slice(-5);
  } catch { return []; }
}

// 从 parts 里取出用户消息文本（只看 type===\"text\" 的部分）
function extractText(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

export const CarlosFlowTriggerPlugin = async ({ client, $, worktree, directory }) => {
  adoptHostPlatform();
  adoptFlowHomeFromConfig();
  const serverPath = findMcpServer();
  if (!serverPath) {
    console.error("[carlos-flow-trigger] 未找到 MCP server（src/index.js），自动触发未启用");
    console.error("[carlos-flow-trigger] 请确认已全局安装：npm install -g carlos-flow");
  }
  if (DEBUG) {
    console.error("[carlos-flow-trigger] server:", serverPath, "cwd:", worktree || directory);
  }

  return {
    "chat.message": async (input, output) => {
      if (!ENABLED) return;
      if (!serverPath) return;

      const message = extractText(output && output.parts);
      if (!message) return;

      const sessionId = input.sessionID || "default";
      try {
        if (await isChildSession(null, sessionId, client)) return;
        const args = { sessionId, message, cwd: worktree || directory || process.cwd(), opencodeHost: true };
        let res = await callTriggerInProcess(serverPath, args);
        if (!res) res = await callMcpTool(serverPath, "flow_trigger_check", args);

        if (!res.ok) {
          if (DEBUG) console.error("[carlos-flow-trigger] 调用失败:", res.error);
          return; // 插件出错绝不阻断用户消息
        }

        const d = res.data || {};
        if (DEBUG) {
          console.error(
            `[carlos-flow-trigger] decision=${d.decision} score=${d.score} activated=${d.activated}`
          );
        }
        queueTriggerResultNotice(sessionId, d);
      } catch (e) {
        if (DEBUG) console.error("[carlos-flow-trigger] 异常:", e && e.message ? e.message : e);
      }
    },
  };
};

// ---------- V2（桌面端 2.2.1+）：default { id, setup } ----------
// V2 契约没有字符串钩子 chat.message，改用 session.hook("prompt") 拿用户原话。
export const id = "carlos-flow-trigger";

export default {
  id: "carlos-flow-trigger",
  // V1 兼容层：1.18.x 要求 default export 带 server()
  server: async (input) => CarlosFlowTriggerPlugin(input || {}),
  setup: async (context) => {
    adoptHostPlatform();
    adoptFlowHomeFromConfig();
    const serverPath = findMcpServer();
    if (!serverPath) console.error("[carlos-flow-trigger] 未找到 MCP server（src/index.js），自动触发未启用");
    try {
      context.session.hook("context", (ev) => {
        try {
          const sid = ev && typeof ev.sessionID === "string" ? ev.sessionID : "";
          if (!sid || !Array.isArray(ev.system)) return;
          const pending = takeSystemNotice(sid);
          if (pending) ev.system.push({ type: "text", text: pending, metadata: { source: "carlos-flow-trigger" } });
        } catch { /* 系统上下文失败不影响请求 */ }
      });
      context.session.hook("prompt", async (ev) => {
        try {
          if (!ENABLED || !serverPath) return;
          const message = ev && ev.prompt && typeof ev.prompt.text === "string" ? ev.prompt.text.trim() : "";
          if (!message) return;
          const sessionId = ev.sessionID || "default";
          if (await isChildSession(context, ev.sessionID || "", null)) return;
          const recentMessages = await readRecentMessages(context, ev.sessionID || "", message);
          const args = {
            sessionId,
            message,
            ...(recentMessages.length ? { recentMessages } : {}),
            cwd: (context.location && context.location.directory) || process.cwd(),
            opencodeHost: true,
          };
          let res = await callTriggerInProcess(serverPath, args);
          if (!res) res = await callMcpTool(serverPath, "flow_trigger_check", args);
          if (DEBUG) console.error("[carlos-flow-trigger] v2", res.ok ? JSON.stringify(res.data).slice(0, 200) : res.error);
          if (res && res.ok) {
            queueTriggerResultNotice(ev.sessionID || "default", res.data || {});
          }
        } catch (e) {
          if (DEBUG) console.error("[carlos-flow-trigger] 异常:", e && e.message ? e.message : e);
        }
      });
    } catch (e) {
      console.error("[carlos-flow-trigger] v2 注册失败:", e && e.message ? e.message : e);
    }
  },
};
