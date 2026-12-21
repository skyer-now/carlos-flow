// Carlos 工作流 · 完整端到端测试（12 工具 + 审计链验证）
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync } from "node:fs";

import os from 'node:os';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { pickFreePort, assertBridgeIdentity } from './_free-port.mjs';
import { startMcpClient } from './_mcp-client.mjs';

// 测试状态目录：**强制隔离**，绝不写真实 ~/.carlos-flow。
//
// 历史问题（2026-11-14 修）：旧实现 `process.env.CARLOS_FLOW_HOME || DEFAULT_FLOW_HOME`
// 在未设环境变量时回退到真实 HOME，每跑一次 test:all 就往用户目录里写几百个会话，
// 实测 6032 个会话目录里 99% 是测试残留，把真实使用数据淹没了。
//
// 现在：优先用显式传入的 CARLOS_FLOW_HOME；没传就 mkdtemp 建临时目录，
// 测试结束在 finally 里删除（见文件末尾）。
const FLOW_HOME = process.env.CARLOS_FLOW_HOME || mkdtempSync(join(tmpdir(), 'carlos-e2e-home-'));

// 仓库根目录：优先环境变量，缺失时回退到本脚本所在目录的上一级（= 仓库根）
// 这样本地 `npm run test:e2e` 无需额外配置环境变量也能跑
const REPO_ROOT = dirname(fileURLToPath(import.meta.url)) + "/..";
const ROOT = resolve(process.env.CARLOS_FLOW_MCP_ROOT || REPO_ROOT);
// 仅本测试的直连子进程显式信任用例确认；真实宿主确认规则不变。
const TEST_ENV = { ...process.env, CARLOS_FLOW_HOME: FLOW_HOME, CARLOS_FLOW_TRUST_AGENT_CONFIRM: '1' };
// 客户端路径：优先 client/carlos.js（发布版布局），回退到根目录 carlos.js（扁平布局）
const CLIENT = [
  ROOT + "/client/carlos.js",
  ROOT + "/carlos.js",
].find((p) => fs.existsSync(p)) || ROOT + "/client/carlos.js";
const SID = "e2e-" + Date.now();
// FLOW_HOME 已改为强制隔离（见上方声明处）；此处保留常量名避免大面积改动。
//
// 独立 Bridge 端口（2026-11-17 重构）：
//   旧写法 `19100 + (process.pid % 400)` 只有 400 个槽位，几百次运行必撞上
//   **上一次测试残留的 bridge**；那个 bridge 的 FLOW_HOME 是旧的（甚至就是真实的
//   ~/.carlos-flow），于是请求被它接走 —— 测试全绿但脏数据写进真实状态目录。
//   现在改为向操作系统要一个确定空闲的端口，并在启动后校验 /health 身份。
const BRIDGE_PORT = String(process.env.BRIDGE_PORT || (await pickFreePort()));

let pass = 0, fail = 0;
const results = [];

function call(tool, args) {
  return new Promise((resolve) => {
    const p = spawn("node", [CLIENT, tool, JSON.stringify(args)], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...TEST_ENV, BRIDGE_PORT },
    });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d.toString()));
    p.stderr.on("data", (d) => (err += d.toString()));
    const timer = setTimeout(() => { p.kill(); resolve({ ok: false, error: "timeout" }); }, 60000);
    // spawn 失败（如客户端路径不存在）必须 resolve，否则 Promise 永远挂起
    p.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, error: "spawn: " + e.message }); });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        try { resolve({ ok: true, data: JSON.parse(out) }); }
        catch (e) { resolve({ ok: false, error: "parse: " + e.message + " | " + out.slice(0, 200) }); }
        return;
      }
      // 业务拒绝：工具层现在会带 isError=true（宿主据此显示失败），CLI 随之 exit 1，
      // 但 stdout/stderr 里仍是结构化 JSON（ok:false + reason/findings）。
      // 这里把「业务拒绝」与「传输/解析失败」分开：前者交回 data 让断言继续看 ok:false。
      const text = String(out || "").trim() || String(err || "").trim();
      const start = text.indexOf("{");
      if (start >= 0) {
        try {
          const data = JSON.parse(text.slice(start));
          if (data && data.ok === false) return resolve({ ok: true, data });
        } catch { /* 落到下面的通用失败 */ }
      }
      resolve({ ok: false, error: (err || out).trim().slice(0, 300) });
    });
  });
}

function check(name, cond, detail = "") {
  if (cond) { pass++; results.push(`  ✓ ${name}${detail ? "  " + detail : ""}`); }
  else { fail++; results.push(`  ✗ ${name}${detail ? "  " + detail : ""}`); }
}

/**
 * 提交双轴审计结论（Standards + Spec 均 PASS）。
 *
 * 双轴门禁口径：PASS 裁定前必须有**当前卡绑定**（card_ts 一致）的两轴证据。
 * flow_audit_axes 只生成两段 prompt，真正的结论要由 subagent 取证后
 * 经 flow_audit_submit 提交 —— 这里用人工核验结果模拟 subagent 回传。
 */
async function submitAxes(sid) {
  const axesRes = await call("flow_audit_axes", { sessionId: sid });
  const batchId = axesRes.data?.batch_id || axesRes.batch_id;
  await call("flow_audit_submit", { sessionId: sid, axis: "standards", verdict: "PASS", findings: ["符合规范"], evidence: "端测人工核验", batch_id: batchId });
  await call("flow_audit_submit", { sessionId: sid, axis: "spec", verdict: "PASS", findings: ["验收满足"], evidence: "端测人工核验", batch_id: batchId });
}

/**
 * 直接跑客户端进程并捕获 stderr（不走 MCP 直调）。
 *
 * 用途：验证**客户端激活路径**真的执行了动作，而不只是打印日志。
 * 如果 checkTrigger 里的 callMCP 被改成空实现，本函数返回的 stderr
 * 依然会说「已执行激活步骤」，但随后的 flow_status 查不到 has_card=true，
 * 因此第 17 组用例会失败——这正是用来卡住「只打印日志」退化的断言。
 */
function runClient(tool, argsObj) {
  return new Promise((resolve) => {
    const p = spawn("node", [CLIENT, tool, JSON.stringify(argsObj)], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...TEST_ENV, BRIDGE_PORT },
    });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d.toString()));
    p.stderr.on("data", (d) => (err += d.toString()));
    const timer = setTimeout(() => { p.kill(); resolve({ ok: false, error: "timeout", stderr: err, stdout: out }); }, 60000);
    p.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, error: "spawn: " + e.message, stderr: err, stdout: out }); });
    p.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, error: code !== 0 ? (err || out).trim().slice(0, 300) : "", stderr: err, stdout: out });
    });
  });
}

const QUOTE = "帮我把 carlos-flow 的端到端测试跑通，确认 12 个工具都能正常工作";

/**
 * 执行一个 node 脚本并捕获 stdout（用于断言发布脚本的结构化输出，如推送顺序）。
 * 与 runClient 分开：这个不经过 MCP/bridge，是直接跑仓库里的脚本。
 */
function runNodeScript(scriptPath, argsArr = []) {
  return new Promise((resolve) => {
    const p = spawn("node", [scriptPath, ...argsArr], {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: ROOT,
      env: { ...process.env, CARLOS_FLOW_HOME: FLOW_HOME },
    });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d.toString()));
    p.stderr.on("data", (d) => (err += d.toString()));
    const timer = setTimeout(() => { p.kill(); resolve({ ok: false, stdout: out, stderr: err, error: "timeout" }); }, 30000);
    p.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, stdout: out, stderr: err, error: "spawn: " + e.message }); });
    p.on("close", (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, stdout: out, stderr: err }); });
  });
}

async function main() {
  console.log("════════ Carlos 工作流 · 端到端测试 ════════");
  console.log(`sessionId: ${SID}`);
  console.log(`FLOW_HOME: ${FLOW_HOME}\n`);

  // 为「真实改动」准备一个临时 git 工作区：负对照要求 verify.cmd 改动前失败、改动后通过。
  // 旧版用 `process.exit(0)`（永远退 0）—— 正是负对照要抓的「空测试」。
  const WORK = mkdtempSync(join(tmpdir(), "carlos-e2e-work-"));
  const gitw = (...args) => spawnSync("git", args, { cwd: WORK, encoding: "utf8" });
  gitw("init", "-q");
  gitw("config", "user.email", "t@t");
  gitw("config", "user.name", "t");
  writeFileSync(join(WORK, "target.txt"), "broken\n");
  writeFileSync(join(WORK, "target2.txt"), "broken\n");
  gitw("add", "-A");
  gitw("commit", "-q", "-m", "init");
  const verifyFor = (f) => `node -e "const c=require('fs').readFileSync('${f}','utf8');process.exit(c.trim()==='fixed'?0:1)"`;

  // 1. flow_protocol
  let r = await call("flow_protocol", {});
  check("1. flow_protocol", r.ok && r.data?.protocol?.ROUTE_TABLE?.includes("T2"), r.ok ? "" : r.error);

  // 1b. Bridge 身份闸门：端口上的 bridge 必须是本次测试起的那个
  //
  // 为什么单独一条用例：端口/身份不符时请求会被**别人的 bridge** 接走，
  // 状态写进别人的 FLOW_HOME（实测污染事故就是这么发生的）。
  // 这里一旦不符就中止，宁可红也不要把脏数据写进真实目录。
  {
    const id = await assertBridgeIdentity(BRIDGE_PORT, FLOW_HOME);
    check("1b. Bridge 身份隔离（flow_home 一致）", id.ok, id.reason);
    if (!id.ok) {
      console.error("\n❌ " + id.reason + "\n   已中止，避免把测试状态写进不属于本次测试的目录。");
      cleanupBridge();
      process.exit(1);
    }
  }

  // 2. flow_add_user_msg
  r = await call("flow_add_user_msg", { sessionId: SID, text: QUOTE });
  check("2. flow_add_user_msg", r.ok && r.data?.ok === true, r.ok ? `text_len=${r.data.text_len}` : r.error);

  // 3. flow_submit_requirement
  r = await call("flow_submit_requirement", {
    sessionId: SID, goal: "跑通 Carlos 端到端测试",
    quote: QUOTE, scope: ["target.txt"],
    acceptance: ["12 个工具全部可用"],
    verify: { cmd: verifyFor("target.txt") }, confirmed: true, cwd: WORK,
  });
  check("3. flow_submit_requirement", r.ok && r.data?.ok === true, r.ok ? `tier=${r.data.tier}` : r.error);

  // 3b. 锚点否决（错误 quote 必须被拒）
  {
    const SID_3B = SID + "-3b";
    await call("flow_add_user_msg", { sessionId: SID_3B, text: QUOTE });
    r = await call("flow_submit_requirement", {
      sessionId: SID_3B, goal: "x", quote: "这句话不在用户原话里",
      scope: ["target.txt"], acceptance: ["a"], confirmed: true, cwd: WORK,
    });
    check("3b. 锚点否决生效", r.ok && r.data?.ok === false && /锚点/.test(r.data.reason || ""), r.ok ? "已拒绝" : r.error);
  }

  // 3c. 敏感路径拦截（敏感密钥自动规则拦截）
  {
    const SID_3C = SID + "-3c";
    await call("flow_add_user_msg", { sessionId: SID_3C, text: QUOTE });
    r = await call("flow_submit_requirement", {
      sessionId: SID_3C, goal: "x", quote: QUOTE,
      scope: [".env"], acceptance: ["a"], confirmed: false, cwd: WORK,
    });
    check("3c. 敏感路径拦截", r.ok && r.data?.ok === false && /密钥/.test(r.data.reason || ""), r.ok ? "已拒绝" : r.error);
  }

  // 3d. 不传 cwd + 相对路径 scope：必须自动按 git 仓库根解析（而不是报「文件不存在」）
  //
  // 为什么单列一条：这是「技术门槛」最坑人的一处。旧实现拿 MCP server 进程的
  // cwd（= 用户随手打开终端的位置）当基准，而 git diff 输出的永远是仓库根相对路径，
  // 两边基准不一致 → 合法卡片被拒，报错只说「路径不存在」，使用者猜不到真因。
  {
    const SID_CWD = SID + "-cwd";
    await call("flow_add_user_msg", { sessionId: SID_CWD, text: QUOTE });
    // 故意不传 cwd；scope 用仓库根相对路径
    r = await call("flow_submit_requirement", {
      sessionId: SID_CWD, goal: "不传 cwd 也能用相对路径", quote: QUOTE,
      scope: ["README.md"], acceptance: ["自动按仓库根解析"],
      verify: { cmd: "echo ok" }, confirmed: true,
    });
    const project = r.ok && r.data?.card?.env?.project;
    check(
      "3d. 不传 cwd 时 scope 按 git 仓库根解析",
      r.ok && r.data?.ok === true && !!project,
      r.ok ? (r.data?.ok ? `env.project=${project}` : r.data?.reason) : r.error,
    );
  }

  // 4. flow_status
  r = await call("flow_status", { sessionId: SID });
  check("4. flow_status", r.ok && r.data?.has_card === true && r.data?.dispatch_count === 0, r.ok ? `unreviewed=${r.data.unreviewed}` : r.error);

  // 5. flow_claim
  r = await call("flow_claim", { sessionId: SID, role: "executor" });
  check("5. flow_claim", r.ok && r.data?.ok === true && /objective:/.test(r.data.prompt || ""), r.ok ? `dispatch=${r.data.dispatch_count}` : r.error);

  // 6. flow_dispatch
  r = await call("flow_dispatch", { sessionId: SID, role: "executor", message: "只读检查", run: false, cwd: WORK });
  const snapOk = r.ok && r.data?.snapshot?.length === 1 && r.data?.snapshot[0].backup;
  check("6. flow_dispatch", r.ok && r.data?.ok === true && snapOk, r.ok ? (snapOk ? "快照已建" : "快照缺失") : r.error);

  // 7. flow_save_result
  r = await call("flow_save_result", { sessionId: SID, role: "executor", stdout: "结论：全部通过", stderr: "", code: 0 });
  check("7. flow_save_result", r.ok && r.data?.ok === true && !!r.data?.file, r.ok ? "" : r.error);

  // 7b. 真实改动 + 负对照 —— 记 PASS 的前置证据（真实验证必须跑通，且测试要有判别力）
  writeFileSync(join(WORK, "target.txt"), "fixed\n");
  r = await call("flow_falsify", { sessionId: SID, cwd: WORK });
  check("7b. flow_falsify 负对照（改动前失败 + 改动后通过）",
    r.ok && r.data?.verdict === "meaningful",
    r.ok ? `verdict=${r.data?.verdict}` : r.error);

  // 8. auditor 再 claim 后才能 verdict（role 门禁绑定会话 claimed_role）
  r = await call("flow_claim", { sessionId: SID, role: "auditor" });
  check("8. flow_claim auditor", r.ok && r.data?.ok === true && r.data?.role === "auditor", r.ok ? "" : r.error);

  // 9. flow_verdict
  // 双轴门禁：落 PASS 前必须收齐 Standards / Spec 两轴证据。
  await submitAxes(SID);
  r = await call("flow_verdict", { sessionId: SID, verdict: "PASS", notes: "端测通过", cwd: WORK });
  check("8. flow_verdict", r.ok && r.data?.verdict === "PASS" && r.data?.completed_ok === true, r.ok ? "" : r.error);

  // 9. flow_audit
  r = await call("flow_audit", { sessionId: SID, limit: 50 });
  const kinds = r.ok ? (r.data?.by_kind || {}) : {};
  const hasHash = r.ok && (r.data?.events || []).some((e) => typeof e.hash === "string");
  check("9. flow_audit", r.ok && r.data?.total >= 6 && hasHash, r.ok ? `total=${r.data.total} kinds=${Object.keys(kinds).join(",")}` : r.error);

  // 10. flow_diff_hunks
  r = await call("flow_diff_hunks", { cwd: ROOT, paths: ["README.md"] });
  check("10. flow_diff_hunks", r.ok && r.data?.ok === true, r.ok ? `files=${r.data.files?.length}` : r.error);

  // 11. 独立严格直连进程不信任自述确认；不能继承其它路径校验用例的兼容开关。
  const strict = startMcpClient({ entry: join(ROOT, 'src/index.js'), cwd: ROOT, env: { CARLOS_FLOW_HOME: FLOW_HOME }, strictConfirm: true });
  let denied = false, selfReportedDenied = false;
  try {
    await strict.initialize();
    const attempt = async confirmed => (await strict.request('tools/call', { name: 'flow_bypass', arguments: { sessionId: SID, on: true, confirmed, reason: '自述确认必须被拒' } })).result;
    const first = await attempt(false);
    // A：拒绝必须是专用稳定码，且不带确认请求/卡片模式（不诱导 Agent 再次申请免检）。
    const noCard = x => x?.structuredContent?.code === 'BYPASS_NOT_AUTHORIZED' && x.structuredContent.request === undefined && x.structuredContent.mode === undefined;
    denied = first?.isError === true && noCard(first);
    const second = await attempt(true);
    selfReportedDenied = second?.isError === true && noCard(second) && /用户本人|CARLOS_FLOW_TRUST_AGENT_CONFIRM/.test(second.content?.[0]?.text || '');
  } finally { await strict.close(); }
  r = await call("flow_bypass", { sessionId: SID, on: false, reason: "端测结束" });
  check("11. flow_bypass 开关", denied && selfReportedDenied && r.ok && r.data?.bypass === false,
    r.ok ? (selfReportedDenied ? "未确认与自述确认均被拒，关闭正常" : "自述确认未被拒") : r.error);

  // 12. flow_revert_plan
  r = await call("flow_revert_plan", { sessionId: SID });
  check("12. flow_revert_plan", r.ok && r.data?.count === 1 && r.data?.plan?.[0]?.action === "restore", r.ok ? "" : r.error);

  // 13. 最终状态
  r = await call("flow_status", { sessionId: SID });
  check("13. 终态 completed_ok", r.ok && r.data?.completed_ok === true && r.data?.verified === true, r.ok ? "" : r.error);

  // 14. 状态目录落点
  r = await call("flow_status", { sessionId: SID });
  const runDir = path.join(FLOW_HOME, "gate-state", "runs", SID);
  const landed = fs.existsSync(path.join(runDir, "state.json"));
  check("14. 状态落盘到 FLOW_HOME", landed, runDir);

  // 15. 激活占位卡闸门：占位卡未补齐时 claim / dispatch 必须被拒
  const ACT_SID = SID + "-act";
  r = await call("flow_add_user_msg", { sessionId: ACT_SID, text: "run dispatch workflow" });
  r = await call("flow_submit_requirement", {
    sessionId: ACT_SID,
    goal: "执行 Carlos 工作流任务（占位）",
    quote: "run dispatch workflow",
    scope: [],
    acceptance: [],
    confirmed: false,
    activation: true,
  });
  const actCardOk = r.ok && r.data?.ok === true;
  const actPending = r.ok ? (r.data?.state?.activation_pending || []) : [];
  check("15a. 激活占位卡提交成功", actCardOk, actCardOk ? `pending=${actPending.join(",")}` : r.error);

  r = await call("flow_status", { sessionId: ACT_SID });
  const pendingShown = r.ok && Array.isArray(r.data?.activation_pending) && r.data.activation_pending.length === 3;
  check("15b. flow_status 暴露 activation_pending", pendingShown, r.ok ? `pending=${(r.data?.activation_pending || []).join(",")}` : r.error);

  r = await call("flow_claim", { sessionId: ACT_SID, role: "executor" });
  const claimBlocked = r.ok === false && /占位卡/.test(r.error || "");
  check("15c. 占位卡未补齐时 claim 被拒", claimBlocked, r.ok ? "未被拒绝（异常）" : "已拒绝");

  r = await call("flow_dispatch", { sessionId: ACT_SID, role: "executor" });
  const dispatchBlocked = r.ok === false && /占位卡/.test(r.error || "");
  check("15d. 占位卡未补齐时 dispatch 被拒", dispatchBlocked, r.ok ? "未被拒绝（异常）" : "已拒绝");

  // 15e. 防假闭环：占位卡未补齐时不能记 PASS 裁定
  r = await call("flow_verdict", { sessionId: ACT_SID, verdict: "PASS", notes: "占位卡直接通过" });
  const verdictBlocked = r.ok === false && /占位卡/.test(r.error || "");
  check("15e. 占位卡未补齐时 verdict 被拒（防假闭环）", verdictBlocked, r.ok ? "未被拒绝（异常）" : "已拒绝");

  r = await call("flow_status", { sessionId: ACT_SID });
  const notClosed = r.ok && r.data?.completed_ok !== true;
  check("15f. 占位卡状态未标记为完成", notClosed, r.ok ? `completed_ok=${r.data?.completed_ok}` : r.error);

  // 16. 补齐后重新提交完整卡 → 闸门解除
  r = await call("flow_submit_requirement", {
    sessionId: ACT_SID,
    goal: "给 README 补一段说明",
    quote: "run dispatch workflow",
    scope: ["README.md"],
    acceptance: ["README 含新增段落"],
    verify: { cmd: "node -e \"process.exit(0)\"" },
    confirmed: true,
  });
  const refillOk = r.ok && r.data?.ok === true && r.data?.tier === "single_file";
  check("16a. 补齐后重新提交完整卡", refillOk, r.ok ? `tier=${r.data?.tier}` : r.error);

  r = await call("flow_status", { sessionId: ACT_SID });
  const cleared = r.ok && Array.isArray(r.data?.activation_pending) && r.data.activation_pending.length === 0;
  check("16b. 补齐后 activation_pending 清空", cleared, r.ok ? `pending=${(r.data?.activation_pending || []).join(",")}` : r.error);

  r = await call("flow_claim", { sessionId: ACT_SID, role: "executor" });
  check("16c. 补齐后 claim 放行", r.ok && r.data?.ok === true, r.ok ? "" : r.error);

  // 16d. 防绕过：不能靠「空 scope 的普通卡」清掉激活闸门
  const BYPASS_SID = SID + "-bypass";
  await call("flow_add_user_msg", { sessionId: BYPASS_SID, text: "run dispatch workflow" });
  await call("flow_submit_requirement", {
    sessionId: BYPASS_SID, goal: "占位", quote: "run dispatch workflow",
    scope: [], acceptance: [], confirmed: false, activation: true,
  });
  // 尝试提交一张 scope 为空的普通卡（不带 activation）
  r = await call("flow_submit_requirement", {
    sessionId: BYPASS_SID, goal: "试图绕过", quote: "run dispatch workflow",
    scope: [], acceptance: [], confirmed: false,
  });
  r = await call("flow_status", { sessionId: BYPASS_SID });
  const gateHeld = r.ok && Array.isArray(r.data?.activation_pending) && r.data.activation_pending.length === 3;
  check("16d. 空 scope 提交无法解除激活闸门", gateHeld,
    r.ok ? `pending=${(r.data?.activation_pending || []).join(",")}` : r.error);

  r = await call("flow_claim", { sessionId: BYPASS_SID, role: "executor" });
  const bypassBlocked = r.ok === false && /占位卡/.test(r.error || "");
  check("16e. 绕过尝试后 claim 仍被拒", bypassBlocked, r.ok ? "未被拒绝（异常）" : "已拒绝");

  // 17. 客户端激活路径（防退化）：必须真的执行了动作，而不只是打印日志
  // 这一组跑的是真实客户端进程，断言的是**服务端状态真的变了**，
  // 而不是 stderr 里那句「已执行激活步骤」——只要把 checkTrigger 里的
  // callMCP 换成空实现，这里就会失败。
  const CLI_SID = SID + "-cli";
  const cli = await runClient("flow_status", {
    sessionId: CLI_SID,
    triggerMessage: "run dispatch workflow",
  });
  const loggedAdd = /已执行激活步骤：flow_add_user_msg/.test(cli.stderr || "");
  const loggedCard = /已执行激活步骤：flow_submit_requirement/.test(cli.stderr || "");
  check("17a. 客户端输出激活日志", loggedAdd && loggedCard,
    `add=${loggedAdd} card=${loggedCard}${cli.ok ? "" : " | " + cli.error}`);

  // 关键断言：服务端状态必须真的改变（has_card + activation_pending）
  r = await call("flow_status", { sessionId: CLI_SID });
  const reallyActivated = r.ok && r.data?.has_card === true &&
    Array.isArray(r.data?.activation_pending) && r.data.activation_pending.length === 3;
  check("17b. 激活真实改变了服务端状态（非仅打印日志）", reallyActivated,
    r.ok ? `has_card=${r.data?.has_card} pending=${(r.data?.activation_pending || []).join(",")}` : r.error);

  // 17c. 客户端激活后，闸门对该会话同样生效
  r = await call("flow_claim", { sessionId: CLI_SID, role: "executor" });
  const cliGate = r.ok === false && /占位卡/.test(r.error || "");
  check("17c. 客户端激活后闸门生效", cliGate, r.ok ? "未被拒绝（异常）" : "已拒绝");

  // 18. 不传 triggerMessage → 不启用自动触发（防自伤）
  // 早先的兜底项是「工具名 + 参数 JSON」，参数里含触发词时会自己给自己开占位卡，
  // 导致同一次调用的 flow_dispatch 反被闸门拒绝（自伤）。
  const NO_TRIG_SID = SID + "-notrig";
  const noTrig = await runClient("flow_status", {
    sessionId: NO_TRIG_SID,
    message: "run the dispatch workflow",   // 参数里故意含触发词
  });
  const noTrigLogged = /已执行激活步骤/.test(noTrig.stderr || "");
  check("18a. 未传 triggerMessage 时不自动激活", !noTrigLogged,
    noTrigLogged ? "意外激活了（自伤）" : "未激活");

  r = await call("flow_status", { sessionId: NO_TRIG_SID });
  const noTrigCard = r.ok && r.data?.has_card !== true;
  check("18b. 未传 triggerMessage 时服务端无任务卡", noTrigCard,
    r.ok ? `has_card=${r.data?.has_card}` : r.error);

  // 18c. 该会话仍可正常走完整流程（没有被自伤污染）
  r = await call("flow_add_user_msg", { sessionId: NO_TRIG_SID, text: QUOTE });
  r = await call("flow_submit_requirement", {
    sessionId: NO_TRIG_SID, goal: "正常流程不受影响",
    quote: QUOTE, scope: [ROOT + "/README.md"],
    acceptance: ["能正常提交"], confirmed: true,
  });
  check("18c. 同一会话仍可正常提交完整卡", r.ok && r.data?.ok === true, r.ok ? "" : r.error);

  // 19. 半补齐不算补齐（独立 QA 审计发现的绕过路径）
  // activation_pending 宣称待补 scope/acceptance/verify.cmd，
  // 但早期释放判据只看 scope 非空 → 只补 scope 就能解闸 → PASS → completed_ok=true。
  const HALF_SID = SID + "-half";
  await call("flow_add_user_msg", { sessionId: HALF_SID, text: "run dispatch workflow" });
  await call("flow_submit_requirement", {
    sessionId: HALF_SID, goal: "占位", quote: "run dispatch workflow",
    scope: [], acceptance: [], confirmed: false, activation: true,
  });
  // 只补 scope，acceptance 与 verify.cmd 仍缺
  r = await call("flow_submit_requirement", {
    sessionId: HALF_SID, goal: "只补了 scope", quote: "run dispatch workflow",
    scope: [ROOT + "/README.md"], acceptance: [], confirmed: true,
  });
  r = await call("flow_status", { sessionId: HALF_SID });
  const halfPending = r.ok && Array.isArray(r.data?.activation_pending) &&
    r.data.activation_pending.length > 0 && !r.data.activation_pending.includes("scope");
  check("19a. 只补 scope 不足以解除闸门", halfPending,
    r.ok ? `pending=${(r.data?.activation_pending || []).join(",")}` : r.error);

  r = await call("flow_claim", { sessionId: HALF_SID, role: "executor" });
  check("19b. 半补齐后 claim 仍被拒", r.ok === false && /占位卡/.test(r.error || ""),
    r.ok ? "未被拒绝（异常）" : "已拒绝");

  r = await call("flow_verdict", { sessionId: HALF_SID, verdict: "PASS" });
  check("19c. 半补齐后 verdict 仍被拒", r.ok === false, r.ok ? "未被拒绝（异常）" : "已拒绝");

  // 19d. 三项补齐后才真正解闸
  r = await call("flow_submit_requirement", {
    sessionId: HALF_SID, goal: "三项齐全", quote: "run dispatch workflow",
    scope: [ROOT + "/README.md"], acceptance: ["补齐验收标准"],
    verify: { cmd: "node -e \"process.exit(0)\"" }, confirmed: true,
  });
  r = await call("flow_status", { sessionId: HALF_SID });
  const fullyCleared = r.ok && Array.isArray(r.data?.activation_pending) && r.data.activation_pending.length === 0;
  check("19d. 三项补齐后闸门解除", fullyCleared,
    r.ok ? `pending=${(r.data?.activation_pending || []).join(",")}` : r.error);

  // 19d-2. 闸门解除后**再提交一张普通卡**，不得重新上闸。
  //
  // 这一条专门盯住「普通卡分支的 activationPending」那几行：
  // 正确实现是 `activationPending = currentMissing`（按**当前卡片内容**派生），
  // 而变异体 M9 把它退回 `prevPendingBefore`（传递上一轮的 pending）。
  // 两者在「激活 → 补齐 → 再提交普通卡」这个序列下才会分岔：
  //   正确 → 当前卡齐备 → pending=[] → 放行
  //   M9   → 沿用上一轮 pending → 又被锁住 → 用户永远解不开闸
  // 缺了这一条，M9 就会一直 NOT CAUGHT（历史守护缺口）。
  const AFTER_SID = SID + "-after-clear";
  await call("flow_add_user_msg", { sessionId: AFTER_SID, text: QUOTE });
  // 先开一张占位卡（激活过 → 标记 activation_activated）
  await call("flow_submit_requirement", {
    sessionId: AFTER_SID, goal: "占位", quote: QUOTE,
    scope: [], acceptance: [], confirmed: true, activation: true,
  });
  // 再提交一张字段齐全的普通卡
  r = await call("flow_submit_requirement", {
    sessionId: AFTER_SID, goal: "齐全的普通卡", quote: QUOTE,
    scope: [ROOT + "/README.md"], acceptance: ["验收标准"],
    verify: { cmd: "node -e \"process.exit(0)\"" }, confirmed: true,
  });
  r = await call("flow_status", { sessionId: AFTER_SID });
  const afterClearPending = r.ok && Array.isArray(r.data?.activation_pending) ? r.data.activation_pending : [];
  check("19d-2. 激活过之后提交齐全的普通卡，不得重新上闸（M9 守护）",
    r.ok && afterClearPending.length === 0,
    r.ok ? `pending=${afterClearPending.join(",")}` : r.error);

  // 19d-3. 状态文件出现**不一致组合**（pending 非空但 activation_activated=false）时，
  //         提交普通卡必须能**自愈**（清空 pending），而不是把用户永久锁死。
  //
  // 这一条专门盯住「普通卡分支」的 activationPending 赋值：
  //   正确实现 → activationPending = []      （普通卡不上闸）
  //   变异体 M9 → activationPending = prevPendingBefore （沿用上一轮的 pending）
  // 在正常流程下两者等价（未激活过的会话本就没有 pending），
  // 只有在「状态文件被写成不一致组合」时才会分岔 —— 而那正是用户被锁死、
  // 门禁变成死锁的场景。所以直接构造这个状态来验证。
  const INCONSIST_SID = SID + "-inconsistent";
  const stateDir = join(FLOW_HOME, "gate-state", "runs", INCONSIST_SID);
  mkdirSync(stateDir, { recursive: true });
  // state.json 可能还不存在（新会话）—— 用 defaultState 的字段集打底
  const statePath = join(stateDir, "state.json");
  const prevState = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8") || "{}") : {};
  writeFileSync(statePath, JSON.stringify({
    ...prevState,
    activation_pending: ["scope", "acceptance", "verify.cmd"],
    activation_activated: false,
    card: null,
  }, null, 2), "utf8");
  await call("flow_add_user_msg", { sessionId: INCONSIST_SID, text: QUOTE });
  r = await call("flow_submit_requirement", {
    sessionId: INCONSIST_SID, goal: "自愈用的普通卡", quote: QUOTE,
    scope: [ROOT + "/README.md"], acceptance: ["验收标准"],
    verify: { cmd: "node -e \"process.exit(0)\"" }, confirmed: true,
  });
  r = await call("flow_status", { sessionId: INCONSIST_SID });
  const inconsistPending = r.ok && Array.isArray(r.data?.activation_pending) ? r.data.activation_pending : [];
  check("19d-3. 不一致状态下提交普通卡能自愈，不被旧 pending 锁死（M9 守护）",
    r.ok && inconsistPending.length === 0,
    r.ok ? `pending=${inconsistPending.join(",")}` : r.error);

  // 19e. 占位卡的待补项必须由**服务端从卡片内容派生**，而不是硬编码三项。
  // 这一条专门盯住「activationPending = currentMissing」这一行：
  // 若它被退回硬编码 ["scope","acceptance","verify.cmd"]，本用例会变红。
  // （否则派生逻辑与硬编码在现有用例下不可区分 —— 变异体 M11 逃逸的根因。）
  const PARTIAL_SID = SID + "-partial";
  await call("flow_add_user_msg", { sessionId: PARTIAL_SID, text: QUOTE });
  r = await call("flow_submit_requirement", {
    sessionId: PARTIAL_SID, goal: "占位（已带 scope）", quote: QUOTE,
    scope: [ROOT + "/README.md"], acceptance: [], confirmed: true, activation: true,
  });
  r = await call("flow_status", { sessionId: PARTIAL_SID });
  const derivedPending = r.ok && Array.isArray(r.data?.activation_pending) &&
    r.data.activation_pending.length === 2 &&
    !r.data.activation_pending.includes("scope") &&
    r.data.activation_pending.includes("acceptance") &&
    r.data.activation_pending.includes("verify.cmd");
  check("19e. 占位卡待补项由服务端从卡片内容派生（非硬编码三项）", derivedPending,
    r.ok ? `pending=${(r.data?.activation_pending || []).join(",")}` : r.error);

  // 19f. 规则③正向断言：普通卡（未标 activation、此前也未被锁）**不上闸门**。
  // 即：字段完整性只由 validateCard 按风险档强制（read_only 只要 goal+quote），
  // 激活闸门不重复拦截普通卡 —— 否则会误伤 T1 只读调研。
  // 变异体 M10（把普通卡也上闸）会让本用例变红。
  const PLAIN_SID = SID + "-plain";
  await call("flow_add_user_msg", { sessionId: PLAIN_SID, text: QUOTE });
  r = await call("flow_submit_requirement", {
    sessionId: PLAIN_SID, goal: "普通卡（字段不齐）", quote: QUOTE,
    scope: [], acceptance: [], confirmed: false,
  });
  r = await call("flow_status", { sessionId: PLAIN_SID });
  const plainNoGate = r.ok && Array.isArray(r.data?.activation_pending) &&
    r.data.activation_pending.length === 0;
  check("19f. 普通卡不上激活闸门（不误伤只读调研）", plainNoGate,
    r.ok ? `pending=${(r.data?.activation_pending || []).join(",")}` : r.error);

  // 19g. 同上，但普通卡字段齐全 —— 必须能正常 claim（证明不是「一律锁死」）
  const PLAIN_FULL_SID = SID + "-plainfull";
  await call("flow_add_user_msg", { sessionId: PLAIN_FULL_SID, text: QUOTE });
  r = await call("flow_submit_requirement", {
    sessionId: PLAIN_FULL_SID, goal: "普通卡（字段齐全）", quote: QUOTE,
    scope: [ROOT + "/README.md"], acceptance: ["验收项"],
    verify: { cmd: "node -e \"process.exit(0)\"" }, confirmed: true,
  });
  r = await call("flow_claim", { sessionId: PLAIN_FULL_SID, role: "executor" });
  const plainFullClaim = r.ok && r.data?.ok === true;
  check("19g. 普通卡（字段齐全）可正常 claim", plainFullClaim, r.ok ? "" : r.error);

  // 20. 未派发就记 PASS 裁定 → 必须被拒（防假闭环之二）
  const NO_DISPATCH_SID = SID + "-nodispatch";
  await call("flow_add_user_msg", { sessionId: NO_DISPATCH_SID, text: QUOTE });
  r = await call("flow_submit_requirement", {
    sessionId: NO_DISPATCH_SID, goal: "只提交不派发", quote: QUOTE,
    scope: [ROOT + "/README.md"], acceptance: ["x"],
    verify: { cmd: "node -e \"process.exit(0)\"" }, confirmed: true,
  });
  r = await call("flow_verdict", { sessionId: NO_DISPATCH_SID, verdict: "PASS", notes: "没派发就想通过" });
  const noDispatchBlocked = r.ok === false && /尚未派发/.test(r.error || "");
  check("20a. 未派发直接 PASS 被拒", noDispatchBlocked, r.ok ? "未被拒绝（异常）" : "已拒绝");

  // 20b. 未派发时 DIRECTION / LOCAL 仍可记录（返工意见不要求已完成派发）
  r = await call("flow_verdict", { sessionId: NO_DISPATCH_SID, verdict: "DIRECTION", notes: "方向需要调整" });
  check("20b. 未派发时 DIRECTION 可记录（不误伤）", r.ok && r.data?.verdict === "DIRECTION", r.ok ? "" : r.error);

  r = await call("flow_status", { sessionId: NO_DISPATCH_SID });
  check("20b. 未派发时 completed_ok 保持 false", r.ok && r.data?.completed_ok !== true,
    r.ok ? `completed_ok=${r.data?.completed_ok}` : r.error);

  // 21. 空 scope 的卡：任何改动都算越界（fail-closed）
  const EMPTY_SCOPE_SID = SID + "-emptyscope";
  await call("flow_add_user_msg", { sessionId: EMPTY_SCOPE_SID, text: QUOTE });
  r = await call("flow_submit_requirement", {
    sessionId: EMPTY_SCOPE_SID, goal: "空 scope", quote: QUOTE,
    scope: [], acceptance: ["x"], confirmed: true,
  });
  r = await call("flow_check_scope", { sessionId: EMPTY_SCOPE_SID, paths: [ROOT + "/README.md", ROOT + "/src/index.js"] });
  const emptyScopeClosed = r.ok && r.data?.ok === false && (r.data?.violations || []).length === 2;
  check("21. 空 scope 对任意改动都判越界（fail-closed）", emptyScopeClosed,
    r.ok ? `ok=${r.data?.ok} violations=${JSON.stringify(r.data?.violations)}` : r.error);

  // 22. 审计链可追溯：激活建立 / 闸门解除都有专属事件
  r = await call("flow_audit", { sessionId: HALF_SID, limit: 100 });
  const actKinds = r.ok ? (r.data?.by_kind || {}) : {};
  const traceable = actKinds.activation >= 1 && actKinds.activation_released >= 1 && actKinds.activation_gate_held >= 1;
  check("22. 审计链含 activation / activation_released / activation_gate_held", traceable,
    r.ok ? `kinds=${Object.keys(actKinds).join(",")}` : r.error);

  // 23. 真实验证闸门（防假闭环之三）：记 PASS 必须有**验证通过**的证据
  //     ——验证失败时 PASS 必须被拒；DIRECTION / LOCAL 不受影响（返工意见不误伤）。
  const VF_SID = SID + "-verifyfail";
  await call("flow_add_user_msg", { sessionId: VF_SID, text: QUOTE });
  r = await call("flow_submit_requirement", {
    sessionId: VF_SID, goal: "验证失败不许记 PASS", quote: QUOTE,
    scope: [ROOT + "/README.md"], acceptance: ["验证失败时 PASS 必须被拒"],
    verify: { cmd: "node -e \"process.exit(3)\"" }, confirmed: true,
  });
  const vfSubmitted = r.ok && r.data?.ok === true;
  await call("flow_claim", { sessionId: VF_SID, role: "executor" });
  await call("flow_dispatch", { sessionId: VF_SID, role: "executor", message: "只读检查", run: false });
  r = await call("flow_run_verify", { sessionId: VF_SID });
  const vfRan = r.ok && r.data?.ok === false && r.data?.exitCode === 3;
  check("23a. verify.cmd 失败时 run_verify 如实报失败", vfSubmitted && vfRan,
    r.ok ? `ok=${r.data?.ok} exitCode=${r.data?.exitCode}` : r.error);

  r = await call("flow_verdict", { sessionId: VF_SID, verdict: "PASS", notes: "验证没过就想通过" });
  const vfPassBlocked = r.ok === false && /验证/.test(r.error || "");
  check("23b. 验证失败时记 PASS 被拒（不认执行者自述）", vfPassBlocked,
    r.ok ? "未被拒绝（异常）" : "已拒绝");

  r = await call("flow_verdict", { sessionId: VF_SID, verdict: "DIRECTION", notes: "方向要调整" });
  check("23c. 验证失败时 DIRECTION 仍可记录（不误伤）", r.ok && r.data?.verdict === "DIRECTION",
    r.ok ? "" : r.error);

  // 23d. run_verify 的工作目录优先级：显式 cwd > 卡片提交时的项目目录 > server 进程 cwd
  //      旧实现只用 process.cwd() —— MCP server 是**常驻进程**，cwd 是启动时的目录
  //      （可能是几个月前的旧仓库）→ verify.cmd 在错误目录跑，路径全错，
  //      门禁把这种失败当成「验证不通过」→ 真 PASS 被误杀。
  const VD_SID = SID + "-verifycwd";
  await call("flow_add_user_msg", { sessionId: VD_SID, text: QUOTE });
  r = await call("flow_submit_requirement", {
    sessionId: VD_SID, goal: "verify 工作目录回落到卡片项目目录", quote: QUOTE,
    scope: [ROOT + "/README.md"], acceptance: ["verify 在卡片项目目录执行"],
    verify: { cmd: "node -e \"process.stdout.write(process.cwd())\"" }, confirmed: true,
  });
  const vdSubmitted = r.ok && r.data?.ok === true;
  await call("flow_claim", { sessionId: VD_SID, role: "executor" });
  await call("flow_dispatch", { sessionId: VD_SID, role: "executor", message: "只读检查", run: false });
  r = await call("flow_run_verify", { sessionId: VD_SID });
  const vdCwd = String(r.data?.stdout || "").trim();
  // ROOT 可能是 `.../test/..` 形式（REPO_ROOT 推导），需 resolve 归一
  const normRoot = resolve(ROOT).replace(/\\/g, "/").toLowerCase();
  const normCwd = vdCwd.replace(/\\/g, "/").toLowerCase();
  const vdFallbackOk = vdSubmitted && r.ok && r.data?.ok === true &&
    (normCwd === normRoot || normCwd.endsWith("/" + normRoot.split("/").pop()));
  check("23d. run_verify 工作目录回落到卡片项目目录（不用 server 的陈旧 cwd）", vdFallbackOk,
    r.ok ? `cwd=${vdCwd} expected=${resolve(ROOT)}` : r.error);

  // 24. 从未跑过 flow_run_verify 就记 PASS → 必须被拒；跑通后放行
  const NV_SID = SID + "-noverify";
  await call("flow_add_user_msg", { sessionId: NV_SID, text: QUOTE });
  r = await call("flow_submit_requirement", {
    sessionId: NV_SID, goal: "没验证就想通过", quote: QUOTE,
    scope: ["target2.txt"], acceptance: ["未验证时 PASS 必须被拒"],
    verify: { cmd: verifyFor("target2.txt") }, confirmed: true, cwd: WORK,
  });
  const nvSubmitted = r.ok && r.data?.ok === true;
  await call("flow_claim", { sessionId: NV_SID, role: "executor" });
  await call("flow_dispatch", { sessionId: NV_SID, role: "executor", message: "只读检查", run: false, cwd: WORK });
  r = await call("flow_verdict", { sessionId: NV_SID, verdict: "PASS", notes: "没跑过验证就想通过" });
  const nvPassBlocked = r.ok === false && /验证/.test(r.error || "");
  check("24a. 从未跑过 flow_run_verify 就记 PASS 被拒", nvSubmitted && nvPassBlocked,
    r.ok ? "未被拒绝（异常）" : "已拒绝");

  writeFileSync(join(WORK, "target2.txt"), "fixed\n");
  r = await call("flow_falsify", { sessionId: NV_SID, cwd: WORK });
  const nvRan = r.ok && r.data?.verdict === "meaningful";

  // auditor 再 claim 后 verdict
  r = await call("flow_claim", { sessionId: NV_SID, role: "auditor" });
  await submitAxes(NV_SID);
  r = await call("flow_verdict", { sessionId: NV_SID, verdict: "PASS", notes: "验证已跑通", cwd: WORK });
  const nvPassOk = r.ok && r.data?.verdict === "PASS" && r.data?.completed_ok === true;
  check("24b. 验证通过后记 PASS 放行", nvRan && nvPassOk, r.ok ? "" : r.error);

  r = await call("flow_status", { sessionId: NV_SID });
  check("24c. flow_status 暴露 verify_passed（验证是否真的通过）",
    r.ok && r.data?.verify_passed === true, r.ok ? `verify_passed=${r.data?.verify_passed}` : r.error);

  // 25. 发布推送序列守护：单包统一发布 carlos-flow
  const relOut = await runNodeScript(path.join(ROOT, "scripts", "release.mjs"), ["--print-push-sequence"]);
  let pushSeq = [];
  try {
    pushSeq = JSON.parse(String(relOut.stdout || "").trim() || "[]");
  } catch {
    /* 解析失败 → 25a 会红 */
  }
  const pushRepos = Array.isArray(pushSeq) ? pushSeq.map((x) => x && x.repo) : [];
  const cindyIdx = pushRepos.indexOf("carlos-flow");
  check("25a. release.mjs 暴露有序推送序列（--print-push-sequence）",
    relOut.ok && Array.isArray(pushSeq) && pushSeq.length >= 1 && cindyIdx >= 0,
    relOut.ok ? `order=${pushRepos.join(",")}` : String(relOut.stderr || relOut.error || "").slice(0, 160));
  check("25b. 推送序列包含 carlos-flow（单包统一发布）",
    cindyIdx >= 0, `order=${pushRepos.join(",")}`);

  // 26. MCP 路径的智能触发（历史缺陷：触发引擎只接在 CLI 客户端上，
  //     MCP server 根本不接触发引擎 —— 在 OpenCode / Cindy 里直接用 MCP 工具时，
  //     「工作流会自己认出该上场的时候」是假的）。
  // 现在 MCP server 暴露 flow_trigger_check，宿主可在消息事件里调用它。
  const TRIG_SID = SID + "-trigger";
  const TRIG_MSG = "走门禁流程，执行 dispatch 任务";
  r = await call("flow_trigger_check", { sessionId: TRIG_SID, message: TRIG_MSG });
  const trigActivated = r.ok && r.data?.activated === true && r.data?.has_card === true;
  check("26a. MCP 路径：中文流程消息能自动激活（开卡 + 写入用户原话）", trigActivated,
    r.ok ? `decision=${r.data?.decision} score=${r.data?.score} activated=${r.data?.activated}` : r.error);

  r = await call("flow_status", { sessionId: TRIG_SID });
  const trigPending = Array.isArray(r.data?.activation_pending) ? r.data.activation_pending : [];
  check("26b. 自动激活后进入门禁态（待补 scope/acceptance/verify.cmd）",
    r.ok && r.data?.has_card === true && trigPending.length === 3,
    r.ok ? `pending=${JSON.stringify(trigPending)}` : r.error);

  r = await call("flow_claim", { sessionId: TRIG_SID, role: "executor" });
  check("26c. 自动激活后补齐前不许派发（闸门拦住）", r.ok === false, r.ok ? "竟然放行了" : "已拒绝");

  const TRIG_NS = SID + "-trigger-ns";
  r = await call("flow_trigger_check", { sessionId: TRIG_NS, message: "给登录接口加一个参数校验" });
  const nsNotTriggered = r.ok && r.data?.decision === "ignore" && r.data?.activated !== true;
  check("26d. 普通中文需求不误触发（不激活、不开卡）", nsNotTriggered,
    r.ok ? `decision=${r.data?.decision} score=${r.data?.score}` : r.error);

  r = await call("flow_status", { sessionId: TRIG_NS });
  check("26e. 未触发时不开卡（has_card 保持 false）", r.ok && r.data?.has_card === false,
    r.ok ? `has_card=${r.data?.has_card}` : r.error);

  r = await call("flow_trigger_check", { sessionId: SID + "-trigger-noscore", message: TRIG_MSG, execute: false });
  check("26f. execute=false 时只评分不动作", r.ok && r.data?.execute_suppressed === true && r.data?.activated !== true,
    r.ok ? `suppressed=${r.data?.execute_suppressed} decision=${r.data?.decision}` : r.error);

  const TRIG_NS2 = SID + "-trigger-ns2";
  r = await call("flow_status", { sessionId: TRIG_NS2 });
  check("26g. execute=false 时不开卡", r.ok && r.data?.has_card === false,
    r.ok ? `has_card=${r.data?.has_card}` : r.error);

  // 27. 双轴审查门禁（Standards / Spec 两轴独立判定）
  //
  // 设计口径（借鉴 mattpocock/skills 的 code-review 双轴并行机制）：
  //   · Standards 轴：合不合仓库规范 + 有无坏味道
  //   · Spec 轴：忠不忠实实现任务卡验收
  //   · 合并成一个结论会互相掩盖 ——「符合规范但做错事」与「做对事但破坏规范」
  //     必须能分别被看见，所以拆成两轴独立留痕。
  //   · WARN（坏味道等 judgement call）不硬拦，FAIL（硬违规 / 未实现验收）拦截。
  //
  // 门禁位置：在 activation → dispatch → verify → 越界 → claimed_role → 负对照 之后，
  // 是 PASS 落定前的**最后一道**。下面每个用例都要先满足前七道门，才能测到双轴这一道。
  const AX = (n) => SID + "-ax" + n;
  const axFile = (n) => `ax-${n}.txt`;

  /** 把一个会话推到「前七道门全过、只差双轴」的状态 */
  async function readyForVerdict(sid, n, goal) {
    const f = axFile(n);
    // 先建文件：scope 存在性校验要求它已存在；这也是负对照的「改动前」状态
    writeFileSync(join(WORK, f), "original\n");
    await call("flow_add_user_msg", { sessionId: sid, text: QUOTE });
    await call("flow_submit_requirement", {
      sessionId: sid, goal: goal || "双轴审查验证", quote: QUOTE,
      scope: [f], acceptance: ["两轴证据齐全且无轴 FAIL 才允许 PASS"],
      verify: { cmd: verifyFor(f) }, confirmed: true, cwd: WORK,
    });
    await call("flow_claim", { sessionId: sid, role: "executor" });
    await call("flow_dispatch", { sessionId: sid, role: "executor", message: "只读检查", run: false, cwd: WORK });
    writeFileSync(join(WORK, f), "fixed\n");
    await call("flow_falsify", { sessionId: sid, cwd: WORK });
    await call("flow_claim", { sessionId: sid, role: "auditor" });
  }
  const axSubmit = async (sid, axis, verdict, findings) => {
    let state = (await call("flow_status", { sessionId: sid }));
    let batchId = state.data?.audit_batch?.batch_id || state.audit_batch?.batch_id;
    if (!batchId) {
      const axesRes = await call("flow_audit_axes", { sessionId: sid });
      batchId = axesRes.data?.batch_id || axesRes.batch_id;
    }
    return call("flow_audit_submit", { sessionId: sid, axis, verdict, findings: findings || ["ok"], evidence: "manual", batch_id: batchId });
  };

  // 27a. 两轴未齐（一轴都没提交）→ 拒绝 PASS
  const AX1 = AX(1);
  await readyForVerdict(AX1, 1);
  r = await call("flow_verdict", { sessionId: AX1, verdict: "PASS", notes: "未审计就想通过", cwd: WORK });
  check("27a. 两轴未齐时拒绝 PASS", r.ok === false && /审查轴未齐/.test(r.error || ""),
    r.ok ? "未被拒绝（异常）" : "已拒绝");

  // 27b. 只提交一轴 → 仍然拒绝
  await axSubmit(AX1, "standards", "PASS");
  r = await call("flow_verdict", { sessionId: AX1, verdict: "PASS", notes: "只审了一轴", cwd: WORK });
  check("27b. 只提交一轴时拒绝 PASS", r.ok === false && /审查轴未齐/.test(r.error || ""),
    r.ok ? "未被拒绝（异常）" : "已拒绝");

  // 27c. Spec 轴 FAIL → 拒绝 PASS
  await axSubmit(AX1, "spec", "FAIL", ["验收未满足"]);
  r = await call("flow_verdict", { sessionId: AX1, verdict: "PASS", notes: "Spec 挂了", cwd: WORK });
  check("27c. Spec 轴 FAIL 时拒绝 PASS", r.ok === false && /至少一轴 FAIL/.test(r.error || ""),
    r.ok ? "未被拒绝（异常）" : "已拒绝");

  // 27d. Standards 轴 FAIL → 同样拒绝（两轴对称）
  await axSubmit(AX1, "standards", "FAIL", ["硬违规"]);
  await axSubmit(AX1, "spec", "PASS");
  r = await call("flow_verdict", { sessionId: AX1, verdict: "PASS", notes: "Standards 挂了", cwd: WORK });
  check("27d. Standards 轴 FAIL 时拒绝 PASS（两轴对称）", r.ok === false && /至少一轴 FAIL/.test(r.error || ""),
    r.ok ? "未被拒绝（异常）" : "已拒绝");

  // 27e. WARN 不硬拦（坏味道是 judgement call）→ 允许 PASS
  await axSubmit(AX1, "standards", "WARN", ["一处坏味道"]);
  await axSubmit(AX1, "spec", "PASS");
  r = await call("flow_verdict", { sessionId: AX1, verdict: "PASS", notes: "带坏味道通过", cwd: WORK });
  check("27e. WARN 不硬拦（judgement call 允许 PASS）",
    r.ok === true && r.data?.verdict === "PASS" && r.data?.completed_ok === true,
    r.ok ? "" : (r.error || "").slice(0, 70));

  // 27f. DIRECTION / LOCAL 不受两轴限制（返工意见不要求双轴证据）
  const AX2 = AX(2);
  writeFileSync(join(WORK, axFile(2)), "original\n");
  await call("flow_add_user_msg", { sessionId: AX2, text: QUOTE });
  await call("flow_submit_requirement", {
    sessionId: AX2, goal: "DIRECTION 不受双轴限制", quote: QUOTE,
    scope: [axFile(2)], acceptance: ["x"],
    verify: { cmd: verifyFor(axFile(2)) }, confirmed: true, cwd: WORK,
  });
  r = await call("flow_verdict", { sessionId: AX2, verdict: "DIRECTION", notes: "方向要调整", cwd: WORK });
  check("27f. DIRECTION 不受两轴限制（未审计也可记录）", r.ok === true && r.data?.verdict === "DIRECTION",
    r.ok ? "" : (r.error || "").slice(0, 70));

  // 27g. 旧卡审查结果不冒充新卡（轴证据按 card_ts 绑定）
  //
  // submit_requirement 会刷新 card_ts 但**不清空** audit_axes（它是 prev 里的字段），
  // 所以卡A 的两轴证据会残留 —— 但 card_ts 已不等于卡B，门禁必须判定为「未齐」。
  const AX3 = AX(3);
  await readyForVerdict(AX3, 3, "卡A");
  await call("flow_audit_axes", { sessionId: AX3 });
  await axSubmit(AX3, "standards", "PASS");
  await axSubmit(AX3, "spec", "PASS");
  // 重新提交卡B：card_ts 刷新，卡A 的轴证据必须失效
  writeFileSync(join(WORK, axFile(3)), "original\n");
  await call("flow_submit_requirement", {
    sessionId: AX3, goal: "卡B（新验收）", quote: QUOTE,
    scope: [axFile(3)], acceptance: ["b"],
    verify: { cmd: verifyFor(axFile(3)) }, confirmed: true, cwd: WORK,
  });
  await call("flow_claim", { sessionId: AX3, role: "executor" });
  await call("flow_dispatch", { sessionId: AX3, role: "executor", message: "只读检查", run: false, cwd: WORK });
  writeFileSync(join(WORK, axFile(3)), "fixed\n");
  await call("flow_falsify", { sessionId: AX3, cwd: WORK });
  await call("flow_claim", { sessionId: AX3, role: "auditor" });
  r = await call("flow_verdict", { sessionId: AX3, verdict: "PASS", notes: "用卡A的审计结果冒充卡B", cwd: WORK });
  check("27g. 旧卡审查结果不冒充新卡（轴按 card_ts 绑定）",
    r.ok === false && /审查轴未齐/.test(r.error || ""), r.ok ? "未被拒绝（异常）" : "已拒绝");

  // 27h / 27i / 27j. flow_audit_guard 独立可用（与 verdict 门禁同口径）
  r = await call("flow_audit_guard", { sessionId: AX3 });
  check("27h. flow_audit_guard 独立校验（证据失效时拒绝）", r.ok === false, r.ok ? "竟然放行了" : "已拒绝");
  r = await call("flow_audit_guard", { sessionId: AX1 });
  check("27i. flow_audit_guard 独立校验（证据齐全时放行）", r.ok === true && r.data?.ok === true, r.ok ? "" : r.error);
  await axSubmit(AX1, "standards", "FAIL", ["硬违规"]);
  r = await call("flow_audit_guard", { sessionId: AX1 });
  check("27j. flow_audit_guard 有轴 FAIL 时拒绝（与 verdict 门禁同口径）",
    r.ok === false && /至少一轴 FAIL/.test(r.error || ""), r.ok ? "竟然放行了" : "已拒绝");

  // 27k. flow_status 暴露双轴状态（主 Agent 落 PASS 前可读）
  r = await call("flow_status", { sessionId: AX1 });
  check("27k. flow_status 暴露 audit_axes / axes_ready",
    r.ok && r.data?.audit_axes && typeof r.data?.axes_ready === "boolean",
    r.ok ? `axes_ready=${r.data?.axes_ready}` : r.error);

  // 28. verdict_role 落盘可追溯（「这条 PASS 是谁落的」）
  //
  // 与 claimed_role 的区别：claimed_role 是「会话最近 claim 的角色」（可能已过期），
  // verdict_role 是「实际写下这条裁定时传进来的 role」。审计流水里也有 role，
  // 但那是日志；这是状态层的持久记录，可用 flow_status 直接查。
  const VR_SID = SID + "-verdictrole";
  await readyForVerdict(VR_SID, "vr");
  await submitAxes(VR_SID);
  r = await call("flow_verdict", { sessionId: VR_SID, verdict: "PASS", notes: "显式声明角色", role: "auditor", cwd: WORK });
  check("28a. flow_verdict 返回 verdict_role",
    r.ok === true && r.data?.verdict_role === "auditor",
    r.ok ? `verdict_role=${r.data?.verdict_role}` : (r.error || "").slice(0, 70));

  r = await call("flow_status", { sessionId: VR_SID });
  check("28b. flow_status 暴露 verdict_role（可查「这条 PASS 是谁落的」）",
    r.ok && r.data?.verdict_role === "auditor",
    r.ok ? `verdict_role=${r.data?.verdict_role}` : r.error);

  // 28c. 未显式声明 role 时 verdict_role 落 null（不谎报）
  const VR2_SID = SID + "-verdictrole2";
  await readyForVerdict(VR2_SID, "vr2");
  await submitAxes(VR2_SID);
  r = await call("flow_verdict", { sessionId: VR2_SID, verdict: "PASS", notes: "未声明角色", cwd: WORK });
  r = await call("flow_status", { sessionId: VR2_SID });
  check("28c. 未声明 role 时 verdict_role 为 null（不谎报）",
    r.ok && r.data?.verdict_role === null,
    r.ok ? `verdict_role=${r.data?.verdict_role}` : r.error);

  // 29. WARN 汇总自动可见 + 轴结论审计留痕（v2.11.0）
  //
  // 29a. 一轴 WARN → flow_verdict 返回值里带 warn_findings / warn_count
  //
  // 以前 WARN 只躺在 state.audit_axes 里：主 Agent 不主动调 flow_status 就看不到，
  // 「带坏味道通过」在汇报里等于被吞掉。现在 WARN 随裁定一起返回。
  const W1 = AX("w1");
  await readyForVerdict(W1, "w1");
  await axSubmit(W1, "standards", "WARN", ["src/a.js:12 重复代码", "src/b.js:30 长参数列表"]);
  await axSubmit(W1, "spec", "PASS");
  r = await call("flow_verdict", { sessionId: W1, verdict: "PASS", notes: "带坏味道通过", cwd: WORK });
  check("29a. flow_verdict 返回 WARN 汇总（warn_findings/warn_count）",
    r.ok === true && Array.isArray(r.data?.warn_findings) && r.data?.warn_findings.length === 2 && r.data?.warn_count === 2,
    r.ok ? `warn_count=${r.data?.warn_count}` : (r.error || "").slice(0, 70));

  // 29b. flow_status 镜像同一份汇总（事后复查也能看到）
  r = await call("flow_status", { sessionId: W1 });
  check("29b. flow_status 镜像 WARN 汇总",
    r.ok === true && r.data?.warn_count === 2 && Array.isArray(r.data?.warn_findings),
    r.ok ? `warn_count=${r.data?.warn_count}` : r.error);

  // 29c. 两轴全 PASS → 不凭空产生 WARN
  const W2 = AX("w2");
  await readyForVerdict(W2, "w2");
  await submitAxes(W2);
  r = await call("flow_verdict", { sessionId: W2, verdict: "PASS", notes: "干净", cwd: WORK });
  check("29c. 两轴全 PASS 时 warn_count=0 且不凭空产生 warn_findings",
    r.ok === true && r.data?.warn_count === 0 && r.data?.warn_findings === undefined,
    r.ok ? `warn_count=${r.data?.warn_count}` : (r.error || "").slice(0, 70));

  // 29d. 换卡后旧卡 WARN 失效（口径与双轴门禁一致，按 card_ts 绑定）
  const W3 = AX("w3");
  await readyForVerdict(W3, "w3");
  await axSubmit(W3, "standards", "WARN", ["旧卡坏味道"]);
  await call("flow_submit_requirement", {
    sessionId: W3, goal: "换卡后旧 WARN 不得带进来", quote: QUOTE,
    scope: [axFile("w3")], acceptance: ["x"],
    verify: { cmd: verifyFor(axFile("w3")) }, confirmed: true, cwd: WORK,
  });
  r = await call("flow_status", { sessionId: W3 });
  check("29d. 换卡后旧卡 WARN 失效（warn_count 归零）",
    r.ok === true && r.data?.warn_count === 0 && r.data?.warn_findings === undefined,
    r.ok ? `warn_count=${r.data?.warn_count}` : r.error);

  // 29e. DIRECTION 返工意见同样带汇总（返工恰恰最需要坏味道清单）
  const W4 = AX("w4");
  await readyForVerdict(W4, "w4");
  await axSubmit(W4, "standards", "WARN", ["方向性坏味道"]);
  r = await call("flow_verdict", { sessionId: W4, verdict: "DIRECTION", notes: "要返工", cwd: WORK });
  check("29e. DIRECTION 裁定同样带 WARN 汇总",
    r.ok === true && r.data?.warn_count === 1,
    r.ok ? `warn_count=${r.data?.warn_count}` : (r.error || "").slice(0, 70));

  // 29f. 轴结论进审计流水（回答「谁在什么时候提交了什么结论」）
  r = await call("flow_audit", { sessionId: W1, limit: 100 });
  const axisEvents = (r.data?.events || []).filter((e) => e.kind === "audit_axis_submitted");
  check("29f. flow_audit_submit 写审计事件（轴结论可追溯）",
    r.ok === true && axisEvents.length > 0 &&
    axisEvents.some((e) => e.axis === "standards" && e.verdict === "WARN"),
    r.ok ? `audit_axis_submitted × ${axisEvents.length}` : r.error);

  // ── 第 30 组：向导模式报错人话翻译 --------------------------------------
  //
  // 目的：验证 mode==='guide' 时门禁拦截返回「通俗解释 + 操作指引」，
  //       且 mode==='pro'（默认）时行为绝对不变（向后兼容守护）。
  //
  // 隔离策略：用独立 sessionId（GUIDE_SID / PRO_SID），绝不碰主流程 SID 的 state，
  //           避免中途切 mode 污染前面 29 组本该是 pro 态的用例。
  //
  // ★ 关键认知（2026-11-16 修正）：flow_claim / flow_dispatch / flow_verdict 等操作
  //   在被门禁拒绝时，客户端进程以**非零退出码**结束，call() 走进 code!==0 分支，
  //   返回 {ok:false, error:"ERROR: ..."}。这与 flow_submit_requirement 不同——后者
  //   MCP 层正常返回 JSON（exit 0），只是里面 ok:false。
  //   因此断言必须检查 r.ok===false + r.error 内容，不能用 r.data?.ok===false。
  //
  // 断言锚点：guideError 的输出格式是「人话 + \n（原始提示：<技术码>）」，
  //           即原始技术码在两种模式下都可能出现在串尾。因此**不能用「是否包含技术码」**
  //           区分二者（两边都命中=假绿），必须用「人话前缀特征句」作为唯一判别锚点。
  const GUIDE_HUMAN_NO_CARD = "还没有提交任务卡哦";  // 对应 /没有留痕|record/
  const GUIDE_HUMAN_ENTRY   = "你还没有领取这次工作的「入场券」"; // 对应 /未\s*claim|领取派发名额/
  const TECH_NO_RECORD      = "没有留痕";            // 原始技术码稳定子串

  // 30a. guide 模式：未留痕直接 claim → 必须返回人话
  {
    const GUIDE_SID = "guide-e2e-" + Date.now();
    await call("flow_mode", { sessionId: GUIDE_SID, mode: "guide", reason: "e2e-guide-test" });
    const gClaim = await call("flow_claim", { sessionId: GUIDE_SID, role: "executor" });
    const errStr = String(gClaim.error || "");
    check(
      "30a. guide 模式：未留痕 claim 返回人话而非纯技术码",
      gClaim.ok === false && errStr.includes(GUIDE_HUMAN_NO_CARD),
      gClaim.ok ? "意外成功（不应放行）" : (errStr.includes(GUIDE_HUMAN_NO_CARD) ? "已翻译成人话" : "仍是技术码")
    );
  }

  // 30b. pro 模式（默认，不显式设 mode）：同场景 claim → 必须是原始技术码，不含人话前缀
  {
    const PRO_SID = "pro-e2e-" + Date.now();
    const pClaim = await call("flow_claim", { sessionId: PRO_SID, role: "executor" });
    const errStr = String(pClaim.error || "");
    check(
      "30b. pro 模式：同场景 claim 保持原始技术码（向后兼容守护）",
      pClaim.ok === false && errStr.includes(TECH_NO_RECORD) && !errStr.includes(GUIDE_HUMAN_NO_CARD),
      pClaim.ok ? "意外成功（不应放行）" : (!errStr.includes(GUIDE_HUMAN_NO_CARD) ? "未被翻译（正确）" : "被人话污染（回归！）")
    );
  }

  // 30c. guide 模式第二类报错（未 claim 直接 dispatch）：换一条映射，证明不只硬编码一句
  {
    const GUIDE_SID2 = "guide-e2e2-" + Date.now();
    await call("flow_mode", { sessionId: GUIDE_SID2, mode: "guide", reason: "e2e-guide-test-2" });
    // 留痕一张合法卡（使「没有留痕」不再是拦截原因），然后不 claim 直接 dispatch
    await call("flow_add_user_msg", { sessionId: GUIDE_SID2, text: QUOTE });
    await call("flow_submit_requirement", {
      sessionId: GUIDE_SID2, goal: "guide-dispatch-test", quote: QUOTE,
      scope: [ROOT + "/README.md"], acceptance: ["无副作用"],
      files: [{ path: ROOT + "/README.md", line: 1 }],
      verify: { cmd: "echo OK" }, confirmed: true,
    });
    // 不 claim，直接 dispatch → 应命中 /未\s*claim|领取派发名额/ 映射
    const g2Dispatch = await call("flow_dispatch", { sessionId: GUIDE_SID2, role: "executor", message: "test" });
    const errStr = String(g2Dispatch.error || "");
    check(
      "30c. guide 模式：未 claim 直接 dispatch 翻译成「入场券」人话",
      g2Dispatch.ok === false && errStr.includes(GUIDE_HUMAN_ENTRY),
      g2Dispatch.ok ? "意外放行（不应允许未 claim dispatch）" : (errStr.includes(GUIDE_HUMAN_ENTRY) ? "第二条映射也生效" : "未命中预期人话")
    );
  }

  // 30d. guide 模式不得叠加第二层机制说明（回归守护）
  //
  // 背景：fail() 会给错误追加「💡 为什么被拦：…」的机制说明。
  // guide 模式已经由 guideError() 翻译成人话，若再叠一层，用户会看到两段解释。
  // 断言：guide 输出必须不含机制说明标题；pro 输出必须含（两层各司其职）。
  {
    const MECH_TITLE = "技术信息：";
    const GUIDE_SID3 = "guide-e2e3-" + Date.now();
    await call("flow_mode", { sessionId: GUIDE_SID3, mode: "guide", reason: "e2e-guide-test-3" });
    const gClaim3 = await call("flow_claim", { sessionId: GUIDE_SID3, role: "executor" });
    const g3Err = String(gClaim3.error || "");
    check(
      "30d. guide 模式只留人话，不叠加机制说明",
      gClaim3.ok === false && g3Err.includes(GUIDE_HUMAN_NO_CARD) && !g3Err.includes(MECH_TITLE),
      gClaim3.ok ? "意外成功（不应放行）" : (g3Err.includes(MECH_TITLE) ? "叠加了机制说明（重复解释！）" : "仅人话（正确）")
    );

    const PRO_SID3 = "pro-e2e3-" + Date.now();
    const pClaim3 = await call("flow_claim", { sessionId: PRO_SID3, role: "executor" });
    const p3Err = String(pClaim3.error || "");
    check(
      "30e. pro 模式保留机制说明（解释层未被误删）",
      pClaim3.ok === false && p3Err.includes(TECH_NO_RECORD) && p3Err.includes(MECH_TITLE),
      pClaim3.ok ? "意外成功（不应放行）" : (p3Err.includes(MECH_TITLE) ? "机制说明已附上（正确）" : "机制说明丢失（回归！）")
    );
  }

  // ── 第 31 组：占位卡「补齐骨架」----------------------------------------
  //
  // 目的：guide 模式遇到 activation_pending 非空时，不能只说「还差三项」，
  //       必须给出**可复制的补齐骨架**（每一项该怎么填），否则新手 Agent
  //       会在同一条报错上来回空转。pro 模式仍保持原样（向后兼容守护）。
  {
    const ACT_SID = "guide-act-" + Date.now();
    await call("flow_mode", { sessionId: ACT_SID, mode: "guide", reason: "e2e-guide-activation" });
    await call("flow_add_user_msg", { sessionId: ACT_SID, text: QUOTE });
    // 只填 goal/quote 的占位卡：scope / acceptance / verify 全空
    const sub = await call("flow_submit_requirement", {
      sessionId: ACT_SID, goal: "占位卡补齐骨架", quote: QUOTE,
      activation: true, confirmed: true,
    });
    const st = await call("flow_status", { sessionId: ACT_SID });
    const pending = st.ok && Array.isArray(st.data?.activation_pending) ? st.data.activation_pending : [];
    check(
      "31a. 占位卡待补项由服务端派生（scope/acceptance/verify.cmd）",
      sub.ok && sub.data?.ok === true && pending.length === 3,
      sub.ok ? `pending=${pending.join(",")}` : sub.error,
    );

    // 骨架可能被 call() 的 300 字截断所掩盖，这里取**完整 stderr**（runClient）
    const claim = await runClient("flow_claim", { sessionId: ACT_SID, role: "executor" });
    const errStr = String(claim.stderr || "") + String(claim.stdout || "");
    check(
      "31b. guide 模式给出「还差几项」的具体项名",
      claim.ok === false && errStr.includes("这张卡还差 3 项") &&
        errStr.indexOf("scope") > 0 && errStr.indexOf("verify.cmd") > 0,
      claim.ok ? "意外放行（占位卡未补齐不该能 claim）" : "已给出待补项",
    );
    check(
      "31c. guide 模式给出可复制的 flow_submit_requirement 骨架",
      errStr.includes("flow_submit_requirement(") &&
        errStr.includes("<要改的文件") &&
        errStr.includes("<怎么算做完") &&
        errStr.includes("<能真正跑起来的验证命令"),
      claim.ok ? "" : (errStr.includes("flow_submit_requirement(") ? "骨架已给出" : "缺少骨架"),
    );

    // 补齐后必须能开工（证明骨架里提示的路径确实可行）
    const fixed = await call("flow_submit_requirement", {
      sessionId: ACT_SID, goal: "占位卡补齐骨架", quote: QUOTE,
      scope: [ROOT + "/README.md"], acceptance: ["补齐后可以 claim"],
      verify: { cmd: "echo OK" }, confirmed: true,
    });
    const claim2 = await call("flow_claim", { sessionId: ACT_SID, role: "executor" });
    check(
      "31d. 按骨架补齐后闸门解除（可以 claim）",
      fixed.ok && fixed.data?.ok === true && claim2.ok === true,
      claim2.ok ? "已解锁" : String(claim2.error || "").slice(0, 80),
    );

    // pro 模式：同样的占位卡场景保持原始技术码，不注入骨架
    const ACT_PRO_SID = "pro-act-" + Date.now();
    await call("flow_add_user_msg", { sessionId: ACT_PRO_SID, text: QUOTE });
    await call("flow_submit_requirement", {
      sessionId: ACT_PRO_SID, goal: "占位卡骨架（pro）", quote: QUOTE,
      activation: true, confirmed: true,
    });
    const proClaim = await runClient("flow_claim", { sessionId: ACT_PRO_SID, role: "executor" });
    const proErr = String(proClaim.stderr || "") + String(proClaim.stdout || "");
    check(
      "31e. pro 模式不注入骨架（行为保持不变）",
      proClaim.ok === false && proErr.includes("激活占位卡尚未补齐") && !proErr.includes("这张卡还差"),
      proClaim.ok ? "意外放行" : "保持原始技术码",
    );
  }

  // ════════ 32. 文档卡（kind:doc）+ 角色拒绝下一步（T12）+ 登记根一致性（T8）════════
  //
  // 经真实 bridge 客户端走完整链路（与 scope-enforcement 的 stdio 直连互补）：
  //   · 现有文档可落文档卡并走完 claim → dispatch → 双轴 → PASS，且 verify / falsify 都没有跑；
  //   · 空授权 / 代码伪装 / 敏感 / 提示指令文件都被拒（不靠自报 kind）；
  //   · executor 身份落 PASS 被拒，且带可操作的「下一步」；
  //   · 绝对路径 scope 与登记项目根错配被拒 / 正确识别单仓根。
  {
    const fwd = (p) => p.split(String.fromCharCode(92)).join("/");
    const DOCQ = "更新 docs/e2e-guide.md 的说明，只改文档，别动代码";
    mkdirSync(join(WORK, "docs"), { recursive: true });
    writeFileSync(join(WORK, "docs", "e2e-guide.md"), "# e2e guide\n");
    writeFileSync(join(WORK, "AGENTS.md"), "# agents\n");
    gitw("add", "docs");
    gitw("commit", "-q", "-m", "docs fixture");
    const docSub = async (sid, extra) => {
      await call("flow_add_user_msg", { sessionId: sid, text: DOCQ });
      return call("flow_submit_requirement", {
        sessionId: sid, goal: "更新文档", quote: DOCQ, acceptance: ["说明与现状一致"],
        kind: "doc", cwd: WORK, confirmed: true, ...extra,
      });
    };
    const tok = (p) => p + "@" + createHash("sha256").update(readFileSync(join(WORK, p))).digest("hex").slice(0, 12);

    const DOC = SID + "-doc";
    r = await docSub(DOC, { scope: ["docs/e2e-guide.md"] });
    check("32a. 现有文档可落文档卡（kind=doc，不自动塞 verify.cmd）",
      r.ok && r.data?.ok === true && r.data?.card?.kind === "doc" && !(r.data?.card?.verify && r.data.card.verify.cmd),
      r.ok ? JSON.stringify({ kind: r.data?.card?.kind, tier: r.data?.tier, reason: r.data?.reason }) : r.error);

    for (const [label, args] of [
      ["空授权（scope:[] 且无 newFiles）", { scope: [] }],
      ["代码伪装（target.txt 之外的 .js）", { scope: ["scripts-not-doc.js"] }],
      ["提示指令文件 AGENTS.md", { scope: ["AGENTS.md"] }],
      ["配置 package.json", { scope: ["package.json"] }],
      ["路径逃逸 ../x.md", { scope: ["../x.md"] }],
    ]) {
      writeFileSync(join(WORK, "scripts-not-doc.js"), "module.exports = 1\n");
      writeFileSync(join(WORK, "package.json"), "{}\n");
      const neg = await docSub(SID + "-docneg-" + Math.random().toString(36).slice(2), args);
      check("32b. 文档卡拒绝：" + label, neg.ok === false || neg.data?.ok === false,
        neg.ok ? (neg.data?.reason || "竟然放行").slice(0, 90) : "已拒绝");
    }

    r = await call("flow_claim", { sessionId: DOC, role: "executor" });
    check("32c. 文档卡可领取", r.ok && r.data?.ok === true, r.ok ? "" : r.error);
    r = await call("flow_dispatch", { sessionId: DOC, role: "executor", run: false, cwd: WORK });
    check("32c. 文档卡可派发（快照照常）", r.ok && r.data?.ok === true && r.data?.snapshot?.length === 1, r.ok ? "" : r.error);
    writeFileSync(join(WORK, "docs", "e2e-guide.md"), "# e2e guide\n新增了一段说明\n");

    // T12：executor 身份直接落 PASS → 拒绝，且给出可操作的下一步（文档卡不指向负对照）
    const roleDoc = await runClient("flow_verdict", { sessionId: DOC, verdict: "PASS", cwd: WORK });
    const roleDocText = String(roleDoc.stderr || "") + String(roleDoc.stdout || "");
    check("32d/T12. 文档卡 executor 落 PASS 被拒，并给出「下一步」（claim auditor + 两轴审查）",
      roleDoc.ok === false && /下一步/.test(roleDocText) && roleDocText.includes('flow_claim(role="auditor")') &&
        /两轴审查/.test(roleDocText) && !/flow_falsify/.test(roleDocText.split("下一步")[1] || ""),
      roleDocText.slice(0, 140));

    await call("flow_claim", { sessionId: DOC, role: "auditor" });
    const docAxes = await call("flow_audit_axes", { sessionId: DOC });
    const docBatchId = docAxes.data?.batch_id || docAxes.batch_id;
    // 证据不带当前内容令牌：拒绝
    await call("flow_audit_submit", { sessionId: DOC, axis: "standards", verdict: "PASS", findings: ["ok"], evidence: "看过了没问题可以放行的", batch_id: docBatchId });
    await call("flow_audit_submit", { sessionId: DOC, axis: "spec", verdict: "PASS", findings: ["ok"], evidence: "验收标准满足没有遗漏可放行", batch_id: docBatchId });
    r = await call("flow_verdict", { sessionId: DOC, verdict: "PASS", notes: "无令牌", cwd: WORK });
    check("32e. 两轴证据没有绑定当前文档内容 → 拒绝 PASS", r.ok === false && /没有绑定当前文档内容/.test(r.error || ""), (r.error || "").slice(0, 90));
    const T = tok("docs/e2e-guide.md");
    await call("flow_audit_submit", { sessionId: DOC, axis: "standards", verdict: "PASS", findings: ["ok"], evidence: "逐条对照验收标准检查了当前内容：" + T, batch_id: docBatchId });
    await call("flow_audit_submit", { sessionId: DOC, axis: "spec", verdict: "PASS", findings: ["ok"], evidence: "验收标准均已满足，核对对象：" + T, batch_id: docBatchId });
    r = await call("flow_verdict", { sessionId: DOC, verdict: "PASS", notes: "文档卡", cwd: WORK });
    check("32f. 文档卡全链路 PASS（未跑 verify / falsify；结果标注 code_checks=not_applicable）",
      r.ok && r.data?.completed_ok === true && r.data?.code_checks === "not_applicable" && !("verify_passed" in (r.data || {})),
      r.ok ? JSON.stringify(r.data?.doc_acceptance || {}).slice(0, 100) : (r.error || "").slice(0, 120));
    r = await call("flow_status", { sessionId: DOC });
    check("32g. 状态里没有伪造验证记录（verify_state=not_run，未做负对照）",
      r.ok && r.data?.verify_state === "not_run" && !r.data?.last_falsify, r.ok ? "verify_state=" + r.data?.verify_state : r.error);

    // T12（代码卡）：executor 身份落 PASS → 下一步里要包含负对照
    const T12 = SID + "-t12";
    writeFileSync(join(WORK, "t12-target.txt"), "original\n");
    await call("flow_add_user_msg", { sessionId: T12, text: QUOTE });
    await call("flow_submit_requirement", {
      sessionId: T12, goal: "T12 角色拒绝", quote: QUOTE, scope: ["t12-target.txt"], acceptance: ["x"],
      verify: { cmd: verifyFor("t12-target.txt") }, confirmed: true, cwd: WORK,
    });
    await call("flow_claim", { sessionId: T12, role: "executor" });
    await call("flow_dispatch", { sessionId: T12, role: "executor", run: false, cwd: WORK });
    writeFileSync(join(WORK, "t12-target.txt"), "fixed\n");
    await call("flow_falsify", { sessionId: T12, cwd: WORK });
    const roleCode = await runClient("flow_verdict", { sessionId: T12, verdict: "PASS", cwd: WORK });
    const roleCodeText = String(roleCode.stderr || "") + String(roleCode.stdout || "");
    check("32h/T12. 代码卡 executor 落 PASS 被拒，下一步包含 claim auditor、负对照与两轴审查",
      roleCode.ok === false && /下一步/.test(roleCodeText) && roleCodeText.includes('flow_claim(role="auditor")') &&
        /flow_falsify/.test(roleCodeText) && /flow_audit_axes/.test(roleCodeText) && /claimed_role=executor/.test(roleCodeText),
      roleCodeText.slice(0, 140));

    // T8：登记根一致性
    const OTHER = mkdtempSync(join(tmpdir(), "carlos-e2e-other-"));
    const gitO = (...a) => spawnSync("git", a, { cwd: OTHER, encoding: "utf8" });
    gitO("init", "-q"); gitO("config", "user.email", "t@t"); gitO("config", "user.name", "t");
    writeFileSync(join(OTHER, "y.txt"), "y\n");
    gitO("add", "-A"); gitO("commit", "-q", "-m", "init");
    const absWork = fwd(join(WORK, "t12-target.txt"));
    const absOther = fwd(join(OTHER, "y.txt"));
    const t8 = async (tag, extra) => {
      const sid = SID + "-t8" + tag;
      await call("flow_add_user_msg", { sessionId: sid, text: QUOTE });
      return call("flow_submit_requirement", { sessionId: sid, goal: "T8", quote: QUOTE, acceptance: ["a"], verify: { cmd: "echo ok" }, confirmed: true, ...extra });
    };
    r = await t8("a", { scope: [absWork] });
    check("32i/T8. 单仓绝对路径（无 cwd）识别该仓库根并规范化为相对路径",
      r.ok && r.data?.ok === true && fwd(fs.realpathSync.native(r.data?.card?.env?.project || "")) === fwd(fs.realpathSync.native(WORK)) && r.data?.card?.scope?.[0] === "t12-target.txt",
      r.ok ? JSON.stringify({ env: r.data?.card?.env, scope: r.data?.card?.scope, reason: r.data?.reason }).slice(0, 160) : r.error);
    r = await t8("b", { scope: [absOther], cwd: WORK });
    check("32j/T8. 显式 cwd 与绝对路径所属仓库错配 → 拒绝（不改写显式项目根）",
      r.ok === false || r.data?.ok === false, r.ok ? (r.data?.reason || "竟然放行").slice(0, 110) : "已拒绝");
    r = await t8("c", { scope: [absWork, absOther] });
    check("32k/T8. 绝对路径横跨两个仓库（混仓）→ 拒绝", (r.ok === false || r.data?.ok === false) && /混仓/.test(r.data?.reason || r.error || ""),
      r.ok ? (r.data?.reason || "竟然放行").slice(0, 110) : (r.error || "").slice(0, 90));
    try { fs.rmSync(OTHER, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
  }

  console.log(results.join("\n"));
  console.log(`\n════ 结果: ${pass} 通过 / ${fail} 失败 ════`);
  console.log(`sessionId=${SID}`);
  cleanupBridge();
  process.exit(fail > 0 ? 1 : 0);
}

// 清理本次测试拉起的 Bridge。
//
// 为什么不能只清 BRIDGE_PORT 那一个：客户端的 pickBridgePort() 在首选端口被占时
// 会向上另选（PORT+1、PORT+2…），并把 PID 写到 bridge-<实际端口>.pid。
// 只清 BRIDGE_PORT 会漏掉实际在跑的那个 —— 它是 detached + unref 的，
// 测试进程退出后仍然常驻（历史上一度漏了 8 个）。
// 做法：测试开始时记下已有的 PID 文件，结束时只清**本次新增**的那些。
// 工牌位置（2026-11-30 改）：$CARLOS_FLOW_HOME/pids，不再落仓库根 ——
// 仓库根是 Forge 打包树，工牌落在那儿会被打进 .cindy 产物。
const PID_DIR = path.join(FLOW_HOME, 'pids');
const preexistingBridgePids = new Set(
  (() => { try { return fs.readdirSync(PID_DIR).filter((f) => /^bridge-\d+\.pid$/.test(f)); } catch { return []; } })()
);

function cleanupBridge() {
  try {
    for (const f of fs.readdirSync(PID_DIR)) {
      if (!/^bridge-\d+\.pid$/.test(f) || preexistingBridgePids.has(f)) continue;
      const pid = parseInt(fs.readFileSync(path.join(PID_DIR, f), "utf8").trim(), 10);
      if (pid && pid !== process.pid) {
        try { process.kill(pid); } catch { /* 已退出 */ }
      }
      try { fs.unlinkSync(path.join(PID_DIR, f)); } catch {}
    }
  } catch { /* 清理失败不影响测试结果 */ }
}

main().catch((e) => { console.error("测试异常:", e); process.exit(1); });

// 清理本次测试的隔离状态目录（只在自建时删，显式传入的目录不动）
process.on('exit', () => {
  try {
    if (!process.env.CARLOS_FLOW_HOME && FLOW_HOME && FLOW_HOME.includes('carlos-e2e-home-')) {
      fs.rmSync(FLOW_HOME, { recursive: true, force: true });
    }
  } catch { /* 清理失败不影响测试结果 */ }
});
