// carlos-flow-judge — OpenCode 插件：让工作流"自己判断该不该审核"
//
// 做三件事（判定逻辑全部在 src/judge/，本文件只是把 OpenCode 的钩子接上去）：
//   1. 用户消息（prompt 钩子）：识别情绪与明确的审核请求，只会把本会话姿态收紧；
//   2. 工具调用前（execute.before 钩子）：非受管 agent 写凭证文件 / 执行破坏性或对外发布命令 /
//      改动规模明显升级且没有任务卡时拦下。凭证写入与危险命令是硬门禁：错误信息附确认码，
//      只有用户本人回复「确认 <确认码>」（经 prompt 钩子）后，原样重试才放行一次；规模升级仅提示；
//   3. 回合末（experimental.idle 钩子）：对本轮改动做确定性检查（新引入的语法错误、用户配置的验证命令），
//      通过时完全静默，发现问题才把反馈作为一条系统消息交给模型，由模型当场修复。
//
// 设计红线：
//   · 只收紧、不放宽——配置缺失或损坏一律退回默认；
//   · 本插件自己出任何错都只记降级事件并放行，绝不阻塞用户；
//   · 不替代原有闸门（requirement-gate 管 carlos/executor 的硬拦），这里只管"其它 agent 的减速带"和回合末检查；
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
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEBUG = process.env.CARLOS_JUDGE_DEBUG === "1";
const PLATFORM = "opencode";
const IDLE_BUDGET_MS = 120000; // 回合末检查的总预算（验证命令自带 60s 超时）
const log = (...a) => { if (DEBUG) console.error("[carlos-flow-judge]", ...a); };

const PKG_NAMES = ["carlos-flow"];

/** 找到包根目录（含 src/judge/core.js 的那一层）。 */
function findRoot() {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [];
  if (process.env.CARLOS_FLOW_ROOT) candidates.push(resolve(process.env.CARLOS_FLOW_ROOT));
  candidates.push(resolve(here, ".."));
  for (const name of PKG_NAMES) {
    candidates.push(
      join(here, "..", "..", "node_modules", name),
      join(here, "..", "..", "..", "node_modules", name),
      join(homedir(), ".config", "opencode", "node_modules", name),
      join(homedir(), "AppData", "Roaming", "opencode", "node_modules", name),
    );
  }
  // 兜底：opencode.json 里 carlos-flow MCP 的启动参数通常指向 <root>/src/index.js
  for (const cfg of [
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode", "opencode.json"),
    join(homedir(), ".config", "opencode", "opencode.json"),
    join(homedir(), "AppData", "Roaming", "opencode", "opencode.json"),
  ]) {
    try {
      const j = JSON.parse(readFileSync(cfg, "utf8").replace(/^﻿/, ""));
      const cmd = j && j.mcp && j.mcp["carlos-flow"] && j.mcp["carlos-flow"].command;
      const entry = Array.isArray(cmd) ? cmd.find((x) => typeof x === "string" && /index\.js$/.test(x)) : null;
      if (entry) candidates.push(resolve(dirname(entry), ".."));
    } catch { /* 没有该配置：忽略 */ }
  }
  for (const c of candidates) {
    try { if (existsSync(join(c, "src", "judge", "core.js"))) return c; } catch { /* 忽略 */ }
  }
  return null;
}

// 状态目录对齐：MCP 子进程拿到的是 opencode.json 里 mcp.environment 的 CARLOS_FLOW_HOME，
// 插件进程默认拿不到；不同步会让判定状态和 MCP 读到的目录不一致。
function adoptFlowHomeFromConfig() {
  if (process.env.CARLOS_FLOW_HOME) return;
  const cfgs = [
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode", "opencode.json"),
    join(homedir(), ".config", "opencode", "opencode.json"),
    join(homedir(), "AppData", "Roaming", "opencode", "opencode.json"),
  ];
  for (const cfg of cfgs) {
    try {
      const j = JSON.parse(readFileSync(cfg, "utf8").replace(/^﻿/, ""));
      const v = j && j.mcp && j.mcp["carlos-flow"] && j.mcp["carlos-flow"].environment && j.mcp["carlos-flow"].environment.CARLOS_FLOW_HOME;
      if (typeof v === "string" && v.trim()) { process.env.CARLOS_FLOW_HOME = v.trim(); return; }
    } catch { /* 没有该配置：忽略 */ }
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
// 因此只有「顶层会话（没有父会话）且不带程序化来源标记」的消息才算用户本人输入；
// 查不到会话信息时按不可信处理（放宽类操作宁可不认，也不误认）。
async function isUserAuthored(sid, metadata, getSession) {
  if (metadata && typeof metadata === "object" && Object.keys(metadata).length) return false;
  if (typeof getSession !== "function") return false;
  try {
    const s = await getSession(sid);
    return !!s && typeof s === "object" && !s.parentID;
  } catch {
    return false;
  }
}

async function handlePrompt(sid, text, cwd, append, verified) {
  const core = await loadCore();
  if (!core || !sid) return;
  // 只有确认是用户本人输入时才走可验证入口（可兑换确认码、可开启绕过）；否则只收紧。
  const entry = verified === true ? core.onVerifiedUserMessage : core.onUserMessage;
  const r = entry({ sid, platform: PLATFORM, agent: lastAgent.get(sid), cwd, text });
  // 同步登记到门禁的可验证用户消息台账（供免检等放宽类操作核验）——同样只登记用户本人输入。
  if (verified === true) {
    try {
      const grants = await loadGrants();
      if (grants) grants.recordVerifiedTurn(sid, text);
    } catch (e) { log("记录用户消息失败", e && e.message); }
  }
  log("prompt", sid, "verified=" + (verified === true), r.kind, "strict=" + r.strict);
  if (r.reminder && typeof append === "function") append("\n\n" + r.reminder);
}

async function handleToolBefore(payload, cwd) {
  const core = await loadCore();
  if (!core) return;
  const sid = payload && payload.sessionID;
  const agent = payload && payload.agent;
  remember(sid, agent);
  const r = core.onToolBefore({
    sid, platform: PLATFORM, agent, cwd,
    tool: payload && payload.tool, input: (payload && payload.input) || {},
  });
  log("tool.before", payload && payload.tool, r.action, r.code || "");
  // 减速带：抛错让这次调用被拒，错误文本会原样回给模型。r.message 已含确认码与确认方式；
  // 同时把结构化结果挂在错误对象上，便于宿主或上层读取（不含任何凭证内容）。
  if (r.action === "nag" && r.mode === "enforce") {
    const err = new Error(r.message);
    err.__carlosNag = true;
    err.carlos = { code: r.code, confirmation: r.confirmation || null, advisory: r.advisory === true };
    throw err;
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
      await handlePrompt(sid, text, cwd, (extra) => { if (first) first.text += extra; }, verified);
    }),
    "tool.execute.before": async (input, output) => {
      // V1 入参不一定带 agent：看不出是不是受管 / 跳过的 agent 时宁可不处理，也不误拦。
      if (!input || !input.agent) return;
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
    const cwdOf = () => (context && (context.location?.directory || context.directory)) || process.cwd();
    let evaluateActive = false;
    // 首选：OpenCode 原生权限出口。判定在 evaluate 里做，拒绝走原生通道（错误信息干净、无弹窗）。
    // 实测（2.2.2 / 2.4.2）：write/edit → action=edit、resources=[相对路径]；shell → action=shell、
    // resources=[命令字符串]；被本钩子改判 deny 后工具不会执行，也不会再进 execute.before 之后的执行阶段。
    try {
      if (context.permission && typeof context.permission.hook === "function") {
        await context.permission.hook("evaluate", safe(async (ev) => {
          if (!ev || typeof ev !== "object") return;
          const sid = ev.sessionID;
          remember(sid, ev.agent);
          const core = await loadCore();
          if (!core) return;
          const r = core.onPermissionEvaluate({
            sid, platform: PLATFORM, agent: ev.agent, cwd: cwdOf(),
            action: ev.action, resources: ev.resources,
          });
          if (r.action === "nag" && r.mode === "enforce") {
            ev.effect = "deny";
            ev.message = r.message;
          } else if (ev.effect === "ask") {
            // 配置层兜底是 ask：插件在正常工作时接管判定，不再弹原生确认。
            // 只接管我们自己加的那几类兜底规则，用户自己配置的 ask 原样保留。
            const fs = await loadFailsafe();
            if (r.confirmed === true || (fs && fs.matchesFailsafe(ev.action, ev.resources))) {
              ev.effect = "allow";
            }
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
        remember(payload && payload.sessionID, payload && payload.agent);
        if (evaluateActive) return;
        await guardedToolBefore(cwdOf)(payload);
      });
      context.session.hook("prompt", safe(async (ev) => {
        const prompt = ev && ev.prompt;
        if (!prompt || typeof prompt.text !== "string") return;
        const getSession = context.session && typeof context.session.get === "function"
          ? (id) => context.session.get({ sessionID: id })
          : null;
        const verified = await isUserAuthored(ev.sessionID, ev.metadata, getSession);
        await handlePrompt(ev.sessionID, prompt.text, cwdOf(), (extra) => { prompt.text += extra; }, verified);
      }));
      context.session.hook("experimental.idle", safe((ev) => handleIdle(context, ev, cwdOf())));
      log("v2 钩子已注册", "cwd=" + cwdOf(), "evaluate=" + evaluateActive, "keys=" + Object.keys(context || {}).join(","), "loc=" + JSON.stringify(context && context.location));
    } catch (e) {
      console.error("[carlos-flow-judge] v2 注册失败：", e && e.message ? e.message : e);
    }
  },
};
