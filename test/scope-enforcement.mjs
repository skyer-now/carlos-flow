// 越界拦截真实验证 —— 「越界直接阻断」必须真的成立
//
// 背景：2026-11-07 的第三方审查发现 enforceScope 从不自己跑 git diff，
// 且 flow_dispatch 里零 scope 校验 —— README 承诺的「越界直接阻断派发」
// 实际不成立。本次修复把它落到「裁定前用增量阻断 PASS」。
//
// 这个脚本用**真实 git 仓库 + 真实改动**验证：
//   1) scope 内改动 → 允许 PASS
//   2) scope 外改动 → 阻断 PASS（这是核心断言）
//   3) 用户派发前就有的未提交改动 → **不误判**为越界
//
// 跑法：node test/scope-enforcement.mjs
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, existsSync, linkSync, utimesSync, realpathSync, readFileSync, statSync } from "node:fs";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { recordVerifiedTurn } from "../src/user-grants.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const SERVER = join(ROOT, "src", "index.js");

let pass = 0, fail = 0;
const check = (n, ok, d = "") => {
  if (ok) { pass++; console.log(`  ✓ ${n}`); }
  else { fail++; console.log(`  ✗ ${n}  ${d}`); }
};

// ---- 建一个真实 git 仓库 ----
const repo = mkdtempSync(join(tmpdir(), "carlos-scope-"));
const git = (...args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
const recordTurn = (sid, text) => recordVerifiedTurn(sid, text, { ...process.env, CARLOS_FLOW_HOME: join(repo, ".flowhome") });
git("init", "-q");
git("config", "user.email", "t@t");
git("config", "user.name", "t");
writeFileSync(join(repo, "in-scope.txt"), "original\n");
writeFileSync(join(repo, "out-of-scope.txt"), "original\n");
writeFileSync(join(repo, "pre-existing.txt"), "original\n");
git("add", "-A");
git("commit", "-q", "-m", "初始提交");

// ---- 起 MCP server ----
const child = spawn(process.execPath, [SERVER], {
  cwd: repo,
  stdio: ["pipe", "pipe", "pipe"],
  // 本文件验证新文件/范围规则本身（直连模式）；确认来源另由 user-confirm-source.test.mjs 覆盖
  env: { ...process.env, CARLOS_FLOW_HOME: join(repo, ".flowhome"), CARLOS_FLOW_TRUST_AGENT_CONFIRM: "1" },
});
let buf = ""; const pending = new Map(); let id = 1;
child.stdout.on("data", (d) => {
  buf += d.toString(); let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    try { const m = JSON.parse(line); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } catch {}
  }
});
// 子进程崩了 / 不回包时必须**快速失败**，而不是让整个门禁挂在超时上：
// 旧写法没有超时也没有 exit 处理，协议层一出问题就是「测试卡住」而不是「测试变红」。
child.on("exit", (code) => {
  for (const [, r] of pending) r({ error: "MCP server 退出（code=" + code + "）" });
  pending.clear();
});
const req = (method, params) => new Promise((r) => {
  const rid = id++;
  const timer = setTimeout(() => {
    if (pending.has(rid)) { pending.delete(rid); r({ error: "TIMEOUT " + method }); }
  }, 30000);
  pending.set(rid, (msg) => { clearTimeout(timer); r(msg); });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: rid, method, params }) + "\n");
});
const tool = async (name, args) => {
  const r = await req("tools/call", { name, arguments: args });
  const text = String(r.result?.content?.[0]?.text || "");
  const isError = r.result?.isError === true;
  try { return { ...JSON.parse(text), __isError: isError }; }
  catch { return { ok: false, __raw: text, __isError: isError }; }
};

await req("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "scope-test", version: "1" } });
await req("notifications/initialized", {});

console.log("\n════ 越界拦截真实验证 ════\n");

const QUOTE = "改 in-scope 文件";
// 真实测试：检查 in-scope.txt 内容 —— 改动前（original）失败、改动后（含 changed）通过。
// 旧版用 `process.stdout.write(\"OK\")`（永远退 0）—— 正是负对照要抓的「空测试」。
const VERIFY = "node -e \"const c=require(\'fs\').readFileSync(\'in-scope.txt\',\'utf8\');process.exit(c.includes(\'changed\')?0:1)\"";

/** 跑一轮：提交卡 → claim → dispatch → 改文件 → verify → verdict */
async function round(name, { mutate, expectPass, expectFalsify, verify }) {
  const sid = "scope-" + name + "-" + Date.now();
  await tool("flow_add_user_msg", { sessionId: sid, text: QUOTE });
  await tool("flow_submit_requirement", {
    sessionId: sid, goal: "测试 scope 拦截", quote: QUOTE,
    scope: ["in-scope.txt"], acceptance: ["改对了"],
    verify: { cmd: verify || VERIFY }, cwd: repo, confirmed: true,
  });
  await tool("flow_claim", { sessionId: sid, role: "executor" });
  const d = await tool("flow_dispatch", { sessionId: sid, role: "executor", run: false });
  if (d.__isError || d.ok === false) {
    check(`${name}：dispatch 成功`, false, d.__raw || JSON.stringify(d).slice(0, 100));
    return;
  }
  mutate();
  // 负对照：改动前必须失败、改动后必须通过（空测试在这里被判定为 vacuous）
  const f = await tool("flow_falsify", { sessionId: sid, cwd: repo });
  if (expectFalsify) {
    // 失败时把完整回执打出来：只写 undefined 无法定位（是没跑起来、还是被拒、还是超时）
    const raw = f.verdict ? "" : ` 回执=${String(f.__raw || JSON.stringify(f)).slice(0, 400)}`;
    check(`${name}：负对照结论 = ${expectFalsify}`, f.verdict === expectFalsify,
      `实际 ${f.verdict}${f.reason ? "（" + f.reason + "）" : ""}${raw}`);
  }
  // auditor claim 后 verdict
  await tool("flow_claim", { sessionId: sid, role: "auditor" });
  // 双轴门禁：落 PASS 前必须收齐 Standards / Spec 两轴证据。
  // 正反用例**都**提交：否则「阻断 PASS」可能是被缺两轴挡住的，
  // 而不是被被测的那道闸（越界 / 负对照）挡住 —— 断言会变成自证。
  const axesRes = await tool("flow_audit_axes", { sessionId: sid });
  const batchId = axesRes.batch_id;
  await tool("flow_audit_submit", { sessionId: sid, axis: "standards", verdict: "PASS", findings: ["符合规范"], evidence: "scope 实测人工核验", batch_id: batchId });
  await tool("flow_audit_submit", { sessionId: sid, axis: "spec", verdict: "PASS", findings: ["验收满足"], evidence: "scope 实测人工核验", batch_id: batchId });
  const verdict = await tool("flow_verdict", { sessionId: sid, verdict: "PASS", notes: "测试", cwd: repo });
  const gotPass = verdict.ok === true && verdict.completed_ok === true;
  check(`${name}：${expectPass ? "允许 PASS" : "阻断 PASS"}`,
    gotPass === expectPass,
    expectPass ? `竟然被拒：${verdict.__raw || verdict.reason || ""}` : `竟然放行了：${JSON.stringify(verdict).slice(0, 120)}`);
  return verdict;
}

// ---- 用例 1：scope 内改动 → 允许 PASS ----
await round("用例1-scope内", {
  mutate: () => writeFileSync(join(repo, "in-scope.txt"), "changed by agent\n"),
  expectPass: true, expectFalsify: "meaningful",
});

// 恢复
git("checkout", "--", "in-scope.txt");

// ---- 用例 2：scope 外改动 → 必须阻断 PASS（核心断言）----
await round("用例2-scope外", {
  mutate: () => writeFileSync(join(repo, "out-of-scope.txt"), "changed by agent OUT OF SCOPE\n"),
  expectPass: false, expectFalsify: "not_passing",
});
git("checkout", "--", "out-of-scope.txt");

// ---- 用例 3：派发【之前】就存在的未提交改动 → 不得误判为越界 ----
writeFileSync(join(repo, "pre-existing.txt"), "用户自己先改的（派发前就有）\n");
await round("用例3-派发前已有改动", {
  mutate: () => writeFileSync(join(repo, "in-scope.txt"), "changed by agent\n"),
  expectPass: true, expectFalsify: "meaningful",
});
git("checkout", "--", "in-scope.txt");
git("checkout", "--", "pre-existing.txt");

// ---- 用例 6：空测试（改动前后都退 0）→ 负对照判定 vacuous，阻断 PASS ----
// 这是负对照存在的理由：`|| true` / `process.exit(0)` 这类命令永远「验证通过」，
// 旧门禁会把它们当成证据。
await round("用例6-空测试", {
  mutate: () => writeFileSync(join(repo, "in-scope.txt"), "changed by agent\n"),
  expectPass: false, expectFalsify: "vacuous",
  verify: "node -e \"process.exit(0)\"",
});
git("checkout", "--", "in-scope.txt");

// ---- 用例 7：新文件授权（new_files）—— 授权的新文件不被判越界 ----
// 「派发时尚不存在的新文件」走独立字段精确授权：
// 允许集 = scope + new_files，授权的新文件被创建后不得判越界。
{
  const sid7 = "scope-newfile-" + Date.now();
  await tool("flow_add_user_msg", { sessionId: sid7, text: QUOTE });
  // 授权说明必须能在**用户原话**中定位（与 quote 同级锚定）：
  // 自述 confirmed 不算数，说明得真的出现在用户说过的话里。
  await tool("flow_add_user_msg", { sessionId: sid7, text: "用户原话：允许新建 authorized-new.txt" });
  const sub7 = await tool("flow_submit_requirement", {
    sessionId: sid7, goal: "新增文件授权", quote: QUOTE,
    scope: ["in-scope.txt"], acceptance: ["x"],
    verify: { cmd: VERIFY }, cwd: repo, confirmed: true,
    newFiles: ["authorized-new.txt"], newFilesReason: "用户原话：允许新建 authorized-new.txt",
  });
  check("用例7：合法新文件授权可落卡（new_files 写入卡片）",
    sub7.ok === true && Array.isArray(sub7.card?.new_files) && sub7.card.new_files.includes("authorized-new.txt"),
    JSON.stringify(sub7.card?.new_files || sub7.reason || ""));
  // 授权的新文件被创建后 → 不判越界
  writeFileSync(join(repo, "authorized-new.txt"), "created by agent\n");
  const scoped = await tool("flow_check_scope", { sessionId: sid7, cwd: repo, paths: ["authorized-new.txt"] });
  check("用例7：授权的新文件不被判越界",
    scoped.__isError === false && scoped.ok === true && (scoped.violations || []).length === 0,
    JSON.stringify(scoped).slice(0, 160));
  // 未授权的新文件 → 判越界
  const un = await tool("flow_check_scope", { sessionId: sid7, cwd: repo, paths: ["unauthorized-new.txt"] });
  check("用例7：未授权的新文件判越界",
    un.__isError === false && un.ok === false && (un.violations || []).includes("unauthorized-new.txt"),
    JSON.stringify(un).slice(0, 160));
  // 未跟踪的新文件必须纳入越界检测（2026-11-19 第二张卡）：
  // git diff --name-only 只含已跟踪文件，旧实现完全看不见新建的文件。
  writeFileSync(join(repo, "untracked-new.txt"), "created by agent\n");
  const autoAll = await tool("flow_check_scope", { sessionId: sid7, cwd: repo });
  check("用例7：自动模式能发现未授权的未跟踪新文件",
    autoAll.__isError === false && autoAll.ok === false && (autoAll.violations || []).includes("untracked-new.txt"),
    JSON.stringify(autoAll.violations || []).slice(0, 160));
  check("用例7：自动模式不误报已授权的未跟踪新文件",
    !(autoAll.violations || []).includes("authorized-new.txt"),
    JSON.stringify(autoAll.violations || []).slice(0, 160));
  try { rmSync(join(repo, "authorized-new.txt"), { force: true }); } catch {}
  try { rmSync(join(repo, "untracked-new.txt"), { force: true }); } catch {}
}

// ---- 用例 9：派发后新建未跟踪文件 → 必须阻断 PASS ----
// 新建文件不在 scope / new_files 里 = 越界。旧实现看不见未跟踪文件，
// 于是「顺手新建一个文件」这类越界改动可以畅通无阻地拿到 PASS。
await round("用例9-派发后新建未授权文件", {
  mutate: () => {
    writeFileSync(join(repo, "in-scope.txt"), "changed by agent\n");
    writeFileSync(join(repo, "sneaky-new-file.txt"), "顺手新建的\n");
  },
  expectPass: false, expectFalsify: "meaningful",
});
git("checkout", "--", "in-scope.txt");
try { rmSync(join(repo, "sneaky-new-file.txt"), { force: true }); } catch {}

// ---- 用例 10：路径键的平台语义（win32 大小写不敏感 / 其它平台敏感）----
// 授权写法与落盘写法大小写不同时，正确的行为**按平台不同**：
//   · win32 文件系统本身大小写不敏感 → “Docs/Guide.md” 与 “docs/guide.md”
//     是同一个文件，已授权的路径不得被判成越界；
//   · POSIX 大小写敏感 → 它们是两个不同文件，落盘的那个**不在**允许集里，
//     必须判越界（把它放过就是放宽门禁）。
// 断言取「当前平台应有的正确行为」，不把生产语义改宽。
{
  const { enforceScope } = await import(pathToFileURL(join(ROOT, "src", "dispatch.js")).href);
  const { pathKey } = await import(pathToFileURL(join(ROOT, "src", "card.js")).href);
  const caseInsensitive = process.platform === "win32";
  const upper = enforceScope(["Docs/Guide.md"], repo, ["docs/guide.md"]);
  check(
    `用例10：大小写不同的路径按当前平台判定（${caseInsensitive ? "win32 大小写不敏感 → 不得误判越界" : "POSIX 大小写敏感 → 必须判越界"}）`,
    caseInsensitive
      ? upper.ok === true && (upper.violations || []).length === 0
      : upper.ok === false && (upper.violations || []).includes("docs/guide.md"),
    JSON.stringify(upper.violations || []).slice(0, 120),
  );
  // 反例：确实不在允许集里的文件仍然必须被判越界（口径收紧不能变成放行一切）
  const outside = enforceScope(["Docs/Guide.md"], repo, ["other/file.md"]);
  check(
    "用例10：不在允许集里的文件仍被判越界",
    outside.ok === false && (outside.violations || []).includes("other/file.md"),
    JSON.stringify(outside.violations || []).slice(0, 120),
  );
  // 全仓只有一把平台感知的路径键：授权层与越界检测层必须给出同一个答案。
  const folded = pathKey("Docs/Guide.md") === pathKey("docs/guide.md");
  check(
    "用例10：路径键的大小写语义与当前平台一致（唯一一把 pathKey）",
    folded === caseInsensitive,
    `folded=${folded} platform=${process.platform}`,
  );
}

// ---- 用例 12：派发时复核新文件授权的真实路径边界 ----
// 授权（落卡）与执行（派发）之间可能隔很久：期间授权路径的父目录可能被换成
// 指向仓库外的符号链接 / junction —— 落卡时安全，执行时文件已经写到仓库外。
// 派发时必须复核并拒绝派发。
{
  const outsideDir = mkdtempSync(join(tmpdir(), "carlos-scope-outside-"));
  const parentDir = join(repo, "junction-parent");
  mkdirSync(parentDir, { recursive: true });
  const sid12 = "scope-nf-boundary-" + Date.now();
  await tool("flow_add_user_msg", { sessionId: sid12, text: QUOTE });
  await tool("flow_add_user_msg", { sessionId: sid12, text: "用户原话：允许新建 junction-parent/authorized.txt" });
  const sub12 = await tool("flow_submit_requirement", {
    sessionId: sid12, goal: "新文件授权", quote: QUOTE,
    scope: ["in-scope.txt"], acceptance: ["x"],
    verify: { cmd: VERIFY }, cwd: repo, confirmed: true,
    newFiles: ["junction-parent/authorized.txt"],
    newFilesReason: "用户原话：允许新建 junction-parent/authorized.txt",
  });
  check("用例12：落卡时边界合法（真实父目录在仓库内）", sub12.ok === true, String(sub12.reason || sub12.__raw || ""));
  await tool("flow_claim", { sessionId: sid12, role: "executor" });
  let linked = false;
  try {
    rmSync(parentDir, { recursive: true, force: true });
    symlinkSync(outsideDir, parentDir, process.platform === "win32" ? "junction" : "dir");
    linked = true;
  } catch {
    linked = false;
  }
  if (!linked) {
    console.log("  · 跳过派发时边界复核用例（本机不允许创建目录链接）");
  } else {
    const d12 = await tool("flow_dispatch", { sessionId: sid12, role: "executor", run: false, cwd: repo });
    const raw12 = String(d12.reason || d12.__raw || "");
    check("用例12：派发时复核发现真实路径落在仓库外 → 拒绝派发",
      d12.__isError === true || d12.ok === false,
      raw12.slice(0, 160));
    check("用例12：拒绝原因指明是新文件授权路径复核未通过",
      /复核/.test(raw12),
      raw12.slice(0, 160));
    check("用例12：仓库外一个字节都没被创建",
      !existsSync(join(outsideDir, "authorized.txt")));
  }
  try { rmSync(parentDir, { recursive: true, force: true }); } catch {}
  try { rmSync(outsideDir, { recursive: true, force: true }); } catch {}
}

// ---- 用例 13：派发基准必须按**卡片登记的项目根** ----
// 派发到别的仓库/目录时，新文件授权的越界复核不得跟着换基准重新判一遍；
// 派发目录与卡片项目根不一致 → 明确拒绝派发并说明原因。
// 同时守住「同一项目下派发仍然正常」（不得误伤既有路径）。
{
  const otherRepo = mkdtempSync(join(tmpdir(), "carlos-scope-other-"));
  const gitOther = (...args) => spawnSync("git", args, { cwd: otherRepo, encoding: "utf8" });
  gitOther("init", "-q");
  gitOther("config", "user.email", "t@t");
  gitOther("config", "user.name", "t");
  writeFileSync(join(otherRepo, "other.txt"), "other\n");
  gitOther("add", "-A");
  gitOther("commit", "-q", "-m", "初始提交");

  const sid13 = "scope-dispatch-root-" + Date.now();
  await tool("flow_add_user_msg", { sessionId: sid13, text: QUOTE });
  await tool("flow_add_user_msg", { sessionId: sid13, text: "用户原话：允许新建 dispatch-root-new.txt" });
  const sub13 = await tool("flow_submit_requirement", {
    sessionId: sid13, goal: "派发基准按卡片项目根", quote: QUOTE,
    scope: ["in-scope.txt"], acceptance: ["x"], verify: { cmd: VERIFY },
    cwd: repo, confirmed: true,
    newFiles: ["dispatch-root-new.txt"],
    newFilesReason: "用户原话：允许新建 dispatch-root-new.txt",
  });
  check("用例13：卡片落卡（项目根 = 落卡时的仓库根）",
    sub13.ok === true, String(sub13.reason || sub13.__raw || ""));
  await tool("flow_claim", { sessionId: sid13, role: "executor" });
  // 派发到**另一个仓库** → 必须拒绝
  const d13 = await tool("flow_dispatch", { sessionId: sid13, role: "executor", run: false, cwd: otherRepo });
  const raw13 = String(d13.reason || d13.__raw || "");
  check("用例13：派发目录与卡片项目根不一致 → 拒绝派发",
    d13.__isError === true || d13.ok === false, raw13.slice(0, 200));
  check("用例13：拒绝原因指明是项目根不一致",
    /项目根|不一致/.test(raw13), raw13.slice(0, 200));
  // 被拒的派发不得消耗派发名额
  const st13 = await tool("flow_status", { sessionId: sid13 });
  check("用例13：被拒的派发不消耗派发名额",
    Number(st13.dispatch_count || 0) === 0, String(st13.dispatch_count));
  // 同一项目下派发仍然正常（不得误伤既有路径）
  const d13b = await tool("flow_dispatch", { sessionId: sid13, role: "executor", run: false, cwd: repo });
  check("用例13：同一项目下派发仍然成功",
    d13b.__isError === false && d13b.ok === true,
    String(d13b.reason || d13b.__raw || "").slice(0, 160));
  try { rmSync(otherRepo, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
}

// ---- 用例 11：flow_check_scope 自动模式必须做基线相减 ----
// 派发**之前**就存在的未跟踪文件属于基线，不得被自查报成越界；
// 派发**之后**新增的未跟踪文件必须被报成越界。
{
  const sid11 = "scope-baseline-" + Date.now();
  await tool("flow_add_user_msg", { sessionId: sid11, text: QUOTE });
  await tool("flow_submit_requirement", {
    sessionId: sid11, goal: "基线相减", quote: QUOTE,
    scope: ["in-scope.txt"], acceptance: ["x"], cwd: repo, confirmed: true,
    verify: { cmd: "node -e \"process.exit(0)\"" },
  });
  // 派发前就存在的未跟踪文件
  writeFileSync(join(repo, "pre-existing-untracked.txt"), "用户自己先建的\n");
  await tool("flow_claim", { sessionId: sid11, role: "executor" });
  await tool("flow_dispatch", { sessionId: sid11, role: "executor", run: false, cwd: repo });
  // 派发后新引入的未跟踪文件
  writeFileSync(join(repo, "introduced-untracked.txt"), "本次执行新建的\n");

  const auto = await tool("flow_check_scope", { sessionId: sid11, cwd: repo });
  const violations = (auto.violations || []).map((v) => String(v).replace(/\\/g, "/"));
  check(
    "用例11：自动模式减去派发基线（派发前的未跟踪文件不报越界）",
    auto.__isError === false && !violations.includes("pre-existing-untracked.txt"),
    JSON.stringify(violations).slice(0, 140),
  );
  check(
    "用例11：自动模式仍报出本次执行引入的未跟踪文件",
    auto.__isError === false && violations.includes("introduced-untracked.txt"),
    JSON.stringify(violations).slice(0, 140),
  );
  try { rmSync(join(repo, "pre-existing-untracked.txt"), { force: true }); } catch {}
  try { rmSync(join(repo, "introduced-untracked.txt"), { force: true }); } catch {}
}

// ---- 用例 8：空 scope 只按 new_files 精确授权，不授予其他路径 ----
// 纯新项目允许 scope:[] + newFiles；空 scope 本身仍不代表任何其他路径可写。
{
  const sid8 = "scope-empty-" + Date.now();
  await tool("flow_add_user_msg", { sessionId: sid8, text: QUOTE });
  const sub8 = await tool("flow_submit_requirement", {
    sessionId: sid8, goal: "空 scope 卡", quote: QUOTE,
    scope: [], cwd: repo, confirmed: true,
  });
  check("用例8：空 scope 的卡可落卡（read_only 档）", sub8.ok === true, String(sub8.reason || ""));
  const empty = await tool("flow_check_scope", { sessionId: sid8, cwd: repo, paths: ["anything.txt"] });
  check("用例8：空 scope 仍 fail-closed（任何改动都算越界）",
    empty.__isError === false && empty.ok === false && (empty.violations || []).length > 0,
    JSON.stringify(empty).slice(0, 160));
  // 纯新项目：空 scope + newFiles 可落卡（但只授权列出的新文件）
  recordTurn(sid8, "用户同意新建");
  const sub8b = await tool("flow_submit_requirement", {
    sessionId: sid8, goal: "空 scope 卡加新文件", quote: QUOTE,
    scope: [], acceptance: ["新文件可创建"], cwd: repo, confirmed: true,
    newFiles: ["should-not-pass.txt"], newFilesReason: "用户同意新建",
  });
  check("用例8：纯新项目空 scope + newFiles 可落卡",
    sub8b.ok === true && Array.isArray(sub8b.card?.new_files) && sub8b.card.new_files.includes("should-not-pass.txt"),
    String(sub8b.reason || "").slice(0, 120));
  const emptyNew = await tool("flow_check_scope", { sessionId: sid8, cwd: repo, paths: ["anything-else.txt"] });
  check("用例8：空 scope + newFiles 仍不授予其他路径",
    emptyNew.__isError === false && emptyNew.ok === false && (emptyNew.violations || []).length > 0,
    JSON.stringify(emptyNew).slice(0, 160));
}

// ---- 用例 4：flow_check_scope 不传 paths 时自动跑 git diff ----
const sid4 = "scope-auto-" + Date.now();
await tool("flow_add_user_msg", { sessionId: sid4, text: QUOTE });
await tool("flow_submit_requirement", {
  sessionId: sid4, goal: "自动 diff 模式", quote: QUOTE,
  scope: ["in-scope.txt"], acceptance: ["x"], cwd: repo, confirmed: true,
});
writeFileSync(join(repo, "out-of-scope.txt"), "auto diff detects this\n");
const auto = await tool("flow_check_scope", { sessionId: sid4, cwd: repo });
// 语义：payload 里的 ok 是 enforceScope 的结果（false = 有越界），
// MCP 层面没报错（__isError 为 false）
check("flow_check_scope 不传 paths → 自动跑 git diff 并发现越界",
  auto.__isError === false && auto.ok === false && Array.isArray(auto.violations) && auto.violations.length > 0,
  JSON.stringify(auto).slice(0, 140));
git("checkout", "--", "out-of-scope.txt");

// ---- 用例 5：enforceScope 自己跑 git（不经调用方传 paths）----
const mod = await import(pathToFileURL(join(ROOT, "src", "dispatch.js")).href);
const gitInside = mod.enforceScope.toString().includes("git") && mod.enforceScope.toString().includes("diff");
check("enforceScope 函数体内确实包含 git diff 调用", gitInside);
const untrackedInside = mod.enforceScope.toString().includes("ls-files");
check("enforceScope 函数体内确实包含未跟踪文件扫描（ls-files）", untrackedInside);

// ---- 用例 14：暂存区越界改动（git add 后的越界文件）必须能被自动模式检出 ----
{
  const sid14 = "scope-staged-" + Date.now();
  await tool("flow_add_user_msg", { sessionId: sid14, text: QUOTE });
  await tool("flow_submit_requirement", {
    sessionId: sid14, goal: "暂存区越界测试", quote: QUOTE,
    scope: ["in-scope.txt"], acceptance: ["x"], cwd: repo, confirmed: true,
  });
  // 模拟 AI 改了越界文件并执行了 git add
  writeFileSync(join(repo, "out-of-scope.txt"), "staged out-of-scope hack\n");
  git("add", "out-of-scope.txt");
  const autoStaged = await tool("flow_check_scope", { sessionId: sid14, cwd: repo });
  check("用例14：已暂存的越界改动（git add）仍能被自动模式检出",
    autoStaged.__isError === false && autoStaged.ok === false && Array.isArray(autoStaged.violations) && autoStaged.violations.includes("out-of-scope.txt"),
    JSON.stringify(autoStaged).slice(0, 160));
  // 清理暂存与工作树
  git("reset", "HEAD", "out-of-scope.txt");
  git("checkout", "--", "out-of-scope.txt");
}

// ---- 用例 15：enforceScope 扫描阶段如果 git 异常不能误判为无改动放行 ----
{
  const mod = await import(pathToFileURL(join(ROOT, "src", "dispatch.js")).href);
  const invalidDir = join(repo, "non-existent-sub-dir-xyz");
  const failRes = mod.enforceScope(["in-scope.txt"], invalidDir);
  check("用例15：Git 命令执行失败时 fail-closed 报错，不能误判为 ok: true 放行",
    failRes.ok === false,
    JSON.stringify(failRes).slice(0, 160));
}

// ---- 用例 16：AST 函数/符号级 Scope 越界与合规拦截 (Phase 1 演进) ----
{
  const astFile = join(repo, "ast-target.js");
  writeFileSync(astFile, `export function allowedFunc() {\n  return 1;\n}\n\nexport function restrictedFunc() {\n  return 2;\n}\n`);
  git("add", "ast-target.js");
  git("commit", "-q", "-m", "add ast-target");

  const sidAst = "scope-ast-" + Date.now();
  await tool("flow_add_user_msg", { sessionId: sidAst, text: QUOTE });
  await tool("flow_submit_requirement", {
    sessionId: sidAst, goal: "AST 符号级 scope 测试", quote: QUOTE,
    scope: ["ast-target.js#allowedFunc"], acceptance: ["仅改 allowedFunc"],
    cwd: repo, confirmed: true,
  });

  // 16a. 改动在 allowedFunc 内部 → 允许通过
  writeFileSync(astFile, `export function allowedFunc() {\n  return 100;\n}\n\nexport function restrictedFunc() {\n  return 2;\n}\n`);
  const checkAllowed = await tool("flow_check_scope", { sessionId: sidAst, cwd: repo });
  check("用例16a：AST 符号级 Scope 内改动放行",
    checkAllowed.__isError === false && checkAllowed.ok === true && (checkAllowed.violations || []).length === 0,
    JSON.stringify(checkAllowed));

  // 16b. 改动超出 allowedFunc 扩散到 restrictedFunc → 拦截
  writeFileSync(astFile, `export function allowedFunc() {\n  return 100;\n}\n\nexport function restrictedFunc() {\n  return 200;\n}\n`);
  const checkRestricted = await tool("flow_check_scope", { sessionId: sidAst, cwd: repo });
  check("用例16b：AST 符号级 Scope 越界到未授权函数被阻断",
    checkRestricted.__isError === false && checkRestricted.ok === false && checkRestricted.violations.length > 0,
    JSON.stringify(checkRestricted));

  // 16c. 语法错误/非JS代码导致 AST 解析器无法工作时，符号级 scope 必须 Fail-Closed 阻断
  writeFileSync(astFile, `export function allowedFunc() {\n  return @@@INVALID_SYNTAX@@@;\n}\n`);
  const checkSyntaxError = await tool("flow_check_scope", { sessionId: sidAst, cwd: repo });
  check("用例16c：AST 解析失败时符号级 Scope 严格 Fail-Closed 阻断",
    checkSyntaxError.__isError === false && checkSyntaxError.ok === false && checkSyntaxError.violations.length > 0,
    JSON.stringify(checkSyntaxError));

  // 16d. 符号级与文件级 scope 混合声明等价性验证
  const sidAstMixed = "scope-ast-mixed-" + Date.now();
  await tool("flow_add_user_msg", { sessionId: sidAstMixed, text: QUOTE });
  const subMixed = await tool("flow_submit_requirement", {
    sessionId: sidAstMixed, goal: "AST 混合 scope 测试", quote: QUOTE,
    scope: ["in-scope.txt", "ast-target.js#allowedFunc"], acceptance: ["改两处"],
    files: [{ line: 1, path: "in-scope.txt" }, { line: 1, path: "ast-target.js" }],
    verify: { cmd: VERIFY },
    cwd: repo, confirmed: true,
  });
  check("用例16d：AST 混合 scope 提卡成功", subMixed.ok === true, String(subMixed.reason || ""));
  writeFileSync(astFile, `export function allowedFunc() {\n  return 888;\n}\n\nexport function restrictedFunc() {\n  return 2;\n}\n`);
  writeFileSync(join(repo, "in-scope.txt"), "mixed in-scope changed\n");
  const checkMixed = await tool("flow_check_scope", { sessionId: sidAstMixed, cwd: repo });
  check("用例16d：AST 符号级与普通文件级混合 Scope 正常放行",
    checkMixed.__isError === false && checkMixed.ok === true && (checkMixed.violations || []).length === 0,
    JSON.stringify(checkMixed));

  // 16e. 符号首尾前后 1 行空行/闭合花括号边界容差验证（P3 演进）
  git("checkout", "--", "in-scope.txt");
  writeFileSync(astFile, `export function allowedFunc() {\n  return 999;\n\n}\n\nexport function restrictedFunc() {\n  return 2;\n}\n`);
  const checkBoundaryTolerance = await tool("flow_check_scope", { sessionId: sidAst, cwd: repo });
  check("用例16e：AST 符号边界空行与花括号容差放行",
    checkBoundaryTolerance.__isError === false && checkBoundaryTolerance.ok === true && (checkBoundaryTolerance.violations || []).length === 0,
    JSON.stringify(checkBoundaryTolerance));

  // 还原
  git("checkout", "--", "ast-target.js", "in-scope.txt");
}

// ════════════════════════════════════════════════════════════════════════════
// 用例 17：文档卡（kind:doc）全链路 + 登记根一致性（T8）+ 角色拒绝下一步（T12）
//
// 文档卡只改变「怎么验收」（免代码 verify / 负对照），不放宽范围授权：
//   · 只认明确文档后缀且过路径保护的路径；自报 kind:doc 不能绕过；
//   · 范围检查 / 双轴审查（须带内容验收证据）/ auditor 角色 / 派发留痕照常要求。
// 下面全部走真实 MCP 服务端 + 真实 git 仓库 + 真实文件改动。
// ════════════════════════════════════════════════════════════════════════════
console.log("\n── 文档卡（kind:doc）全链路 ──");
{
  const fwd = (p) => p.split(String.fromCharCode(92)).join("/");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 要结构化内容（next_step）时用原始结果
  const toolRaw = async (name, args) => (await req("tools/call", { name, arguments: args })).result || {};

  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(repo, "docs", "guide.md"), "# guide\n");
  writeFileSync(join(repo, "docs", "second.md"), "# second\n");
  git("add", "docs");
  git("commit", "-q", "-m", "docs 夹具");

  const DOC_Q = "更新 docs/guide.md 的说明文字，只改文档";
  const submitDoc = async (sid, extra) => {
    await tool("flow_add_user_msg", { sessionId: sid, text: DOC_Q });
    return tool("flow_submit_requirement", {
      sessionId: sid, goal: "更新文档", quote: DOC_Q, acceptance: ["说明文字已更新且与现状一致"],
      kind: "doc", cwd: repo, confirmed: true, ...extra,
    });
  };
  // 文档卡的两轴证据必须带「授权文档当前内容」的摘要令牌 <路径>@<sha256 前 12 位>
  const tok = (p) => p + "@" + createHash("sha256").update(readFileSync(join(repo, p))).digest("hex").slice(0, 12);
  const axesRaw = async (sid, ev1, ev2) => {
    const axesRes = await tool("flow_audit_axes", { sessionId: sid });
    const batchId = axesRes.batch_id;
    await tool("flow_audit_submit", { sessionId: sid, axis: "standards", verdict: "PASS", findings: ["文档规范"], evidence: ev1, batch_id: batchId });
    await tool("flow_audit_submit", { sessionId: sid, axis: "spec", verdict: "PASS", findings: ["验收满足"], evidence: ev2, batch_id: batchId });
  };
  const axes = async (sid, paths) => {
    const t = paths.map(tok).join(" ");
    await axesRaw(sid, "逐条对照验收标准检查了当前内容：" + t, "验收标准均已满足，核对对象：" + t);
  };
  const passed = (v) => v.ok === true && v.completed_ok === true;
  // 代码卡提交（先登记用户原话，quote 才能锚定）
  const submitCode = async (sid, extra) => {
    await tool("flow_add_user_msg", { sessionId: sid, text: QUOTE });
    return tool("flow_submit_requirement", { sessionId: sid, goal: "g", quote: QUOTE, acceptance: ["a"], confirmed: true, ...extra });
  };

  // ---- 17a：现有文档的文档卡可落卡；不自动推断 verify.cmd；kind 落盘；档位独立 ----
  const sidA = "doc-a-" + Date.now();
  const subA = await submitDoc(sidA, { scope: ["docs/guide.md"] });
  check("用例17a：现有文档可落文档卡（kind=doc、档位独立于 kind、不自动塞 verify.cmd）",
    subA.ok === true && subA.card?.kind === "doc" && subA.tier === "single_file" &&
      !(subA.card?.verify && subA.card.verify.cmd),
    JSON.stringify({ ok: subA.ok, kind: subA.card?.kind, tier: subA.tier, verify: subA.card?.verify, reason: subA.reason }));

  // ---- 17b：派发 → 改文档 → 角色/双轴/证据逐道闸 → PASS（全程不跑 verify / falsify）----
  await tool("flow_claim", { sessionId: sidA, role: "executor" });
  const dA = await tool("flow_dispatch", { sessionId: sidA, role: "executor", run: false });
  check("用例17b：文档卡可领取并派发（留痕与快照照常）",
    dA.ok === true && Array.isArray(dA.snapshot) && dA.snapshot.length === 1, dA.__raw || JSON.stringify(dA).slice(0, 120));
  writeFileSync(join(repo, "docs", "guide.md"), "# guide\n新增说明段落\n");
  // T12：executor 身份直接落 PASS → 拒绝，且带可操作下一步
  const roleDeny = await toolRaw("flow_verdict", { sessionId: sidA, verdict: "PASS", cwd: repo });
  const roleText = String(roleDeny.content?.[0]?.text || "");
  check("用例17b/T12：角色不符被拒，并给出「下一步」与结构化 next_step",
    roleDeny.isError === true && /下一步/.test(roleText) && /flow_claim\(role="auditor"\)/.test(roleText) &&
      roleDeny.structuredContent?.code === "VERDICT_ROLE_REQUIRED" && /两轴审查/.test(roleDeny.structuredContent?.next_step || "") &&
      !/flow_falsify/.test(roleDeny.structuredContent?.next_step || ""),
    roleText.slice(0, 200));
  await tool("flow_claim", { sessionId: sidA, role: "auditor" });
  const noAxes = await tool("flow_verdict", { sessionId: sidA, verdict: "PASS", cwd: repo });
  check("用例17b：文档卡免验证但双轴不免（未提交两轴被拒）",
    !passed(noAxes) && /审查轴未齐|两轴/.test(noAxes.__raw || noAxes.reason || ""), (noAxes.__raw || "").slice(0, 120));
  await axesRaw(sidA, "看过了，没问题，文字很通顺，符合要求，可以放行", "验收标准满足，没有发现遗漏，可以放行了");
  const thin = await tool("flow_verdict", { sessionId: sidA, verdict: "PASS", cwd: repo });
  check("用例17b：两轴证据不带当前内容摘要令牌被拒，并列出需要引用的令牌",
    !passed(thin) && /没有绑定当前文档内容/.test(thin.__raw || thin.reason || "") && (thin.__raw || "").includes(tok("docs/guide.md")),
    (thin.__raw || "").slice(0, 200));
  await axes(sidA, ["docs/guide.md"]);
  const okA = await tool("flow_verdict", { sessionId: sidA, verdict: "PASS", cwd: repo });
  check("用例17b：证据绑定当前内容后文档卡 PASS（未跑 verify / falsify）", passed(okA), okA.__raw || JSON.stringify(okA).slice(0, 160));
  check("用例17b：PASS 结果把「代码检查不适用」与内容验收摘要分开表达（不伪造 verify_passed）",
    okA.code_checks === "not_applicable" && okA.doc_acceptance?.code_checks === "not_applicable" &&
      okA.doc_acceptance?.content_digests?.[0]?.path === "docs/guide.md" && !("verify_passed" in okA),
    JSON.stringify(okA.doc_acceptance || {}).slice(0, 200));
  const stA = await tool("flow_status", { sessionId: sidA });
  check("用例17b：状态里确实没有代码验证与负对照记录（免的是适用不了的检查）",
    stA.verify_state === "not_run" && !stA.last_falsify, JSON.stringify({ v: stA.verify_state, f: stA.last_falsify }).slice(0, 120));
  git("checkout", "--", "docs/guide.md");

  // ---- 17c：证据早于文档最后一次改动 → 不放行 ----
  const sidC = "doc-c-" + Date.now();
  await submitDoc(sidC, { scope: ["docs/guide.md"] });
  await tool("flow_claim", { sessionId: sidC, role: "executor" });
  await tool("flow_dispatch", { sessionId: sidC, role: "executor", run: false });
  writeFileSync(join(repo, "docs", "guide.md"), "# guide\n第一版\n");
  await tool("flow_claim", { sessionId: sidC, role: "auditor" });
  await axes(sidC, ["docs/guide.md"]);
  // 审查之后文档内容又变了（并把 mtime 回设成改动前，证明判定不靠 mtime）
  const oldTimes = statSync(join(repo, "docs", "guide.md"));
  writeFileSync(join(repo, "docs", "guide.md"), "# guide\n第二版：审查之后偷偷改了\n");
  utimesSync(join(repo, "docs", "guide.md"), oldTimes.atime, oldTimes.mtime);
  const stale = await tool("flow_verdict", { sessionId: sidC, verdict: "PASS", cwd: repo });
  check("用例17c：审查之后内容又变（mtime 已回设）→ 旧证据令牌对不上，拒绝 PASS",
    !passed(stale) && /没有绑定当前文档内容/.test(stale.__raw || stale.reason || ""), (stale.__raw || "").slice(0, 140));
  git("checkout", "--", "docs/guide.md");

  // ---- 17d：空授权 / 文档卡带 verify.cmd / 非法 cardText 的 kind ----
  const empty = await submitDoc("doc-d1-" + Date.now(), { scope: [] });
  check("用例17d：scope:[] 且无 newFiles = 零授权，文档卡被拒",
    empty.ok === false && /零授权|至少一个文档路径/.test(empty.reason || ""), empty.reason || empty.__raw);
  const withVerify = await submitDoc("doc-d2-" + Date.now(), { scope: ["docs/guide.md"], verify: { cmd: "node -e \"process.exit(0)\"" } });
  check("用例17d：文档卡不得带 verify.cmd（不能把命令塞进免验证的卡）",
    withVerify.ok === false && /verify\.cmd/.test(withVerify.reason || ""), withVerify.reason || withVerify.__raw);
  const badKindCard = await tool("flow_submit_requirement", {
    sessionId: "doc-d3-" + Date.now(), cwd: repo,
    cardText: 'FLOW_CARD:{"kind":"weird","goal":"g","quote":"' + QUOTE + '","scope":["in-scope.txt"],"acceptance":["a"],"confirmed":true}',
  });
  check("用例17d：cardText 里的非法 kind 被拒", badKindCard.ok !== true && /kind/.test(badKindCard.__raw || badKindCard.reason || ""), (badKindCard.__raw || badKindCard.reason || "").slice(0, 120));
  const kindConflict = await tool("flow_submit_requirement", {
    sessionId: "doc-d4-" + Date.now(), cwd: repo, kind: "doc",
    cardText: 'FLOW_CARD:{"kind":"code","goal":"g","quote":"' + QUOTE + '","scope":["in-scope.txt"],"acceptance":["a"],"confirmed":true}',
  });
  check("用例17d：参数 kind 与 cardText kind 冲突被拒", kindConflict.ok !== true && /冲突/.test(kindConflict.__raw || kindConflict.reason || ""), (kindConflict.__raw || kindConflict.reason || "").slice(0, 120));

  // ---- 17e：自报 doc 不能绕过：代码 / 配置 / 敏感 / 提示指令 / 隐藏 / 流 / 路径逃逸 ----
  writeFileSync(join(repo, "AGENTS.md"), "# 给 Agent 的指令\n");
  writeFileSync(join(repo, "settings.json"), "{}\n");
  writeFileSync(join(repo, "run.sh"), "echo hi\n");
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(join(repo, ".github", "workflows", "ci.md"), "# ci\n");
  writeFileSync(join(repo, "docs", ".hidden.md"), "# hidden\n");
  const evasions = [
    ["代码文件", "ast-target.js"],
    ["配置 json", "settings.json"],
    ["脚本", "run.sh"],
    ["AGENTS 提示指令", "AGENTS.md"],
    ["CI 目录下的 .md", ".github/workflows/ci.md"],
    ["隐藏文件", "docs/.hidden.md"],
    ["路径逃逸", "../outside.md"],
    ["符号级范围", "docs/guide.md#symbol"],
  ];
  for (const [label, p] of evasions) {
    const r = await submitDoc("doc-e-" + Math.random().toString(36).slice(2), { scope: [p] });
    check("用例17e：文档卡拒绝 " + label + "（" + p + "）", r.ok !== true, r.reason || r.__raw || "竟然放行");
  }
  // 不带 kind 的代码卡仍按原规则走（未被文档卡逻辑放宽，也不多出 kind 字段）
  const codeCard = await submitCode("doc-e-code-" + Date.now(), { scope: ["in-scope.txt"], verify: { cmd: VERIFY }, cwd: repo });
  check("用例17e：不带 kind 的代码卡行为不变（仍可落卡、无 kind 字段）",
    codeCard.ok === true && codeCard.card && !("kind" in codeCard.card), JSON.stringify(codeCard.card?.kind));
  // 同一份 .md 文档走代码卡且不带 verify：PASS 仍要求验证（不会因为是 .md 就被免掉）
  {
    const sid = "doc-e-md-as-code-" + Date.now();
    await tool("flow_add_user_msg", { sessionId: sid, text: DOC_Q });
    await tool("flow_submit_requirement", { sessionId: sid, goal: "g", quote: DOC_Q, scope: ["docs/guide.md"], acceptance: ["a"], cwd: repo, confirmed: true });
    await tool("flow_claim", { sessionId: sid, role: "executor" });
    await tool("flow_dispatch", { sessionId: sid, role: "executor", run: false });
    await tool("flow_claim", { sessionId: sid, role: "auditor" });
    await axesRaw(sid, "核对了 docs/guide.md，满足验收标准", "验收标准逐条满足，无遗漏");
    const v = await tool("flow_verdict", { sessionId: sid, verdict: "PASS", cwd: repo });
    check("用例17e：不自报 doc 的 .md 代码卡仍要求验证（免检只给显式文档卡）",
      !passed(v) && /验证/.test(v.__raw || v.reason || ""), (v.__raw || v.reason || "").slice(0, 140));
  }

  // ---- 17f：链接别名 / 硬链接 / 逃逸 junction 不算文档 ----
  const other = mkdtempSync(join(tmpdir(), "carlos-scope-other-"));
  const gitO = (...a) => spawnSync("git", a, { cwd: other, encoding: "utf8" });
  gitO("init", "-q"); gitO("config", "user.email", "t@t"); gitO("config", "user.name", "t");
  writeFileSync(join(other, "x.md"), "# x\n");
  gitO("add", "-A"); gitO("commit", "-q", "-m", "init");
  try { symlinkSync(join(repo, "docs"), join(repo, "alias-docs"), "junction"); } catch (e) { /* 平台不允许时跳过下一条 */ }
  if (existsSync(join(repo, "alias-docs"))) {
    const r = await submitDoc("doc-f1-" + Date.now(), { scope: ["alias-docs/guide.md"] });
    check("用例17f：经 junction/链接别名到别处的路径不算文档", r.ok !== true, r.reason || r.__raw || "竟然放行");
  }
  try { symlinkSync(other, join(repo, "out-link"), "junction"); } catch (e) { /* 同上 */ }
  if (existsSync(join(repo, "out-link"))) {
    const r = await submitDoc("doc-f2-" + Date.now(), { scope: ["out-link/x.md"] });
    check("用例17f：经 junction 落到仓库外的路径被拒", r.ok !== true, r.reason || r.__raw || "竟然放行");
  }
  try { linkSync(join(repo, "docs", "second.md"), join(repo, "docs", "hard.md")); } catch (e) { /* 平台不允许时跳过 */ }
  if (existsSync(join(repo, "docs", "hard.md"))) {
    const r = await submitDoc("doc-f3-" + Date.now(), { scope: ["docs/second.md"] });
    check("用例17f：存在硬链接的文档被拒（可能与别的文件共用内容）", r.ok !== true && /硬链接/.test(r.reason || ""), r.reason || r.__raw || "竟然放行");
    rmSync(join(repo, "docs", "hard.md"), { force: true });
  }
  try { rmSync(join(repo, "alias-docs"), { recursive: true, force: true }); } catch {}
  try { rmSync(join(repo, "out-link"), { recursive: true, force: true }); } catch {}

  // ---- 17g：只授权新文档（scope:[]）：逐路径、须说明、过文档白名单；代码卡仍不允许空 scope ----
  const NEW_REASON = "用户原话：允许新建 docs/new-note.md";
  const sidG = "doc-g-" + Date.now();
  await tool("flow_add_user_msg", { sessionId: sidG, text: NEW_REASON });
  const subG = await submitDoc(sidG, { scope: [], newFiles: ["docs/new-note.md"], newFilesReason: NEW_REASON });
  check("用例17g：scope:[] 仅授权一个新文档可落卡（tier 不落 read_only）",
    subG.ok === true && subG.card?.new_files?.[0] === "docs/new-note.md" && subG.tier === "single_file",
    JSON.stringify({ ok: subG.ok, nf: subG.card?.new_files, tier: subG.tier, reason: subG.reason }));
  await tool("flow_claim", { sessionId: sidG, role: "executor" });
  const dG = await tool("flow_dispatch", { sessionId: sidG, role: "executor", run: false });
  check("用例17g：只授权新文档的卡可领取并派发", dG.ok === true, dG.__raw || JSON.stringify(dG).slice(0, 120));
  writeFileSync(join(repo, "docs", "new-note.md"), "# 新笔记\n");
  await tool("flow_claim", { sessionId: sidG, role: "auditor" });
  await axes(sidG, ["docs/new-note.md"]);
  const okG = await tool("flow_verdict", { sessionId: sidG, verdict: "PASS", cwd: repo });
  check("用例17g：新文档卡 PASS（scope:[] 不授予其他路径，授权的新文件不判越界）", passed(okG), okG.__raw || JSON.stringify(okG).slice(0, 160));
  rmSync(join(repo, "docs", "new-note.md"), { force: true });
  const badNew = [
    ["代码新文件", "docs/new.js"],
    ["配置新文件", "docs/new.json"],
    ["受保护目录新文件", ".github/new.md"],
    ["提示指令新文件", "docs/CLAUDE.md"],
  ];
  for (const [label, p] of badNew) {
    const reason = "用户原话：允许新建 " + p;
    const sid = "doc-g-bad-" + Math.random().toString(36).slice(2);
    await tool("flow_add_user_msg", { sessionId: sid, text: reason });
    const r = await submitDoc(sid, { scope: [], newFiles: [p], newFilesReason: reason });
    check("用例17g：新文档授权拒绝 " + label + "（" + p + "）", r.ok !== true, r.reason || r.__raw || "竟然放行");
  }
  {
    const sid = "code-g-empty-" + Date.now();
    await tool("flow_add_user_msg", { sessionId: sid, text: NEW_REASON });
    const r = await tool("flow_submit_requirement", {
      sessionId: sid, goal: "g", quote: NEW_REASON, scope: [], acceptance: ["a"], cwd: repo, confirmed: true,
      newFiles: ["docs/new-note.md"], newFilesReason: NEW_REASON,
    });
    check("用例17g：代码卡（无 kind）纯新项目空 scope + newFiles 允许授权",
      r.ok === true && Array.isArray(r.card?.new_files) && r.card.new_files.includes("docs/new-note.md"),
      r.reason || r.__raw || "被误拒");
  }

  // ---- 17h：夹带代码 / 增量改动不放行 ----
  const sidH = "doc-h-" + Date.now();
  await submitDoc(sidH, { scope: ["docs/guide.md"] });
  await tool("flow_claim", { sessionId: sidH, role: "executor" });
  await tool("flow_dispatch", { sessionId: sidH, role: "executor", run: false });
  writeFileSync(join(repo, "docs", "guide.md"), "# guide\n正常文档改动\n");
  writeFileSync(join(repo, "ast-target.js"), "export function allowedFunc() { return 'smuggled' }\n");
  await tool("flow_claim", { sessionId: sidH, role: "auditor" });
  await axes(sidH, ["docs/guide.md"]);
  const smuggle = await tool("flow_verdict", { sessionId: sidH, verdict: "PASS", cwd: repo });
  check("用例17h：文档卡夹带代码改动 → 越界，拒绝 PASS",
    !passed(smuggle) && /越界/.test(smuggle.__raw || smuggle.reason || ""), (smuggle.__raw || "").slice(0, 140));
  git("checkout", "--", "docs/guide.md", "ast-target.js");

  // 控制组：派发前就已脏（用户自己的改动）且之后没再动 → 不得误判
  writeFileSync(join(repo, "ast-target.js"), "export function allowedFunc() { return 'user-own-edit' }\n");
  const sidH2 = "doc-h2-" + Date.now();
  await submitDoc(sidH2, { scope: ["docs/guide.md"] });
  await tool("flow_claim", { sessionId: sidH2, role: "executor" });
  await tool("flow_dispatch", { sessionId: sidH2, role: "executor", run: false });
  writeFileSync(join(repo, "docs", "guide.md"), "# guide\n正常文档改动 2\n");
  await tool("flow_claim", { sessionId: sidH2, role: "auditor" });
  await axes(sidH2, ["docs/guide.md"]);
  const ctrl = await tool("flow_verdict", { sessionId: sidH2, verdict: "PASS", cwd: repo });
  check("用例17h：派发前已有的用户改动、之后未再动 → 不误判（PASS）", passed(ctrl), ctrl.__raw || JSON.stringify(ctrl).slice(0, 160));
  git("checkout", "--", "docs/guide.md");

  // 增量：派发前已脏的非授权文件，派发之后被继续改动（名字在基线里，introducedChanges 看不见）
  const sidH3 = "doc-h3-" + Date.now();
  await submitDoc(sidH3, { scope: ["docs/guide.md"] });
  await tool("flow_claim", { sessionId: sidH3, role: "executor" });
  await tool("flow_dispatch", { sessionId: sidH3, role: "executor", run: false });
  await sleep(50);
  const astTimes = statSync(join(repo, "ast-target.js"));
  writeFileSync(join(repo, "docs", "guide.md"), "# guide\n正常文档改动 3\n");
  writeFileSync(join(repo, "ast-target.js"), "export function allowedFunc() { return 'incremental-smuggle' }\n");
  utimesSync(join(repo, "ast-target.js"), astTimes.atime, astTimes.mtime); // 回设 mtime：判定不能靠 mtime
  await tool("flow_claim", { sessionId: sidH3, role: "auditor" });
  await axes(sidH3, ["docs/guide.md"]);
  const incr = await tool("flow_verdict", { sessionId: sidH3, verdict: "PASS", cwd: repo });
  check("用例17h：派发前已脏的非授权文件在派发后内容又变（mtime 已回设）→ 按内容摘要拒绝 PASS",
    !passed(incr) && /内容发生了变化/.test(incr.__raw || incr.reason || ""), (incr.__raw || "").slice(0, 160));
  git("checkout", "--", "docs/guide.md", "ast-target.js");

  // 同上，但脏文件被删除（派发前已脏 → 派发后消失）也算变化
  writeFileSync(join(repo, "ast-target.js"), "export function allowedFunc() { return 'user-own-edit-2' }\n");
  const sidH4 = "doc-h4-" + Date.now();
  await submitDoc(sidH4, { scope: ["docs/guide.md"] });
  await tool("flow_claim", { sessionId: sidH4, role: "executor" });
  await tool("flow_dispatch", { sessionId: sidH4, role: "executor", run: false });
  writeFileSync(join(repo, "docs", "guide.md"), "# guide\n正常文档改动 4\n");
  rmSync(join(repo, "ast-target.js"), { force: true });
  await tool("flow_claim", { sessionId: sidH4, role: "auditor" });
  await axes(sidH4, ["docs/guide.md"]);
  const delBase = await tool("flow_verdict", { sessionId: sidH4, verdict: "PASS", cwd: repo });
  check("用例17h：派发前已脏的非授权文件在派发后被删除 → 拒绝 PASS",
    !passed(delBase) && /内容发生了变化|基线/.test(delBase.__raw || delBase.reason || ""), (delBase.__raw || "").slice(0, 160));
  git("checkout", "--", "docs/guide.md", "ast-target.js");

  // 授权新建的文档没有真的建出来 → 不能因「文件不存在」被忽略后放行
  const NEWFILE2 = "用户原话：允许新建 docs/never-created.md";
  const sidL = "doc-l-" + Date.now();
  await tool("flow_add_user_msg", { sessionId: sidL, text: NEWFILE2 });
  await submitDoc(sidL, { scope: [], newFiles: ["docs/never-created.md"], newFilesReason: NEWFILE2 });
  await tool("flow_claim", { sessionId: sidL, role: "executor" });
  await tool("flow_dispatch", { sessionId: sidL, role: "executor", run: false });
  await tool("flow_claim", { sessionId: sidL, role: "auditor" });
  await axesRaw(sidL, "核对了新文档，符合验收标准，没有问题", "验收标准逐条满足，没有遗漏的地方");
  const notCreated = await tool("flow_verdict", { sessionId: sidL, verdict: "PASS", cwd: repo });
  check("用例17l：授权新建但没有建出来 → 拒绝 PASS（不因文件不存在而忽略）",
    !passed(notCreated) && /不存在/.test(notCreated.__raw || notCreated.reason || ""), (notCreated.__raw || "").slice(0, 160));

  // 授权文档在领取之后被换成硬链接别名 → 复核时拒绝（无需符号链接权限也能覆盖「链接替换」）
  const sidM = "doc-m-" + Date.now();
  await submitDoc(sidM, { scope: ["docs/second.md"] });
  await tool("flow_claim", { sessionId: sidM, role: "executor" });
  await tool("flow_dispatch", { sessionId: sidM, role: "executor", run: false });
  rmSync(join(repo, "docs", "second.md"), { force: true });
  linkSync(join(repo, "docs", "guide.md"), join(repo, "docs", "second.md")); // 换成指向别的文件的硬链接
  await tool("flow_claim", { sessionId: sidM, role: "auditor" });
  await axes(sidM, ["docs/second.md"]);
  const swapped = await tool("flow_verdict", { sessionId: sidM, verdict: "PASS", cwd: repo });
  check("用例17m：授权文档被换成链接别名 → 拒绝 PASS",
    !passed(swapped) && /硬链接|复核未通过/.test(swapped.__raw || swapped.reason || ""), (swapped.__raw || "").slice(0, 160));
  rmSync(join(repo, "docs", "second.md"), { force: true });
  git("checkout", "--", "docs/second.md", "docs/guide.md");

  // ---- 17i：占位卡补齐 → 文档卡（待补项不再要求 verify.cmd）----
  const sidI = "doc-i-" + Date.now();
  await tool("flow_add_user_msg", { sessionId: sidI, text: DOC_Q });
  const ph = await tool("flow_submit_requirement", { sessionId: sidI, goal: "占位", quote: DOC_Q, activation: true, cwd: repo });
  check("用例17i：激活占位卡建立，待补项含 scope/acceptance/verify.cmd",
    ph.ok === true && Array.isArray(ph.state?.activation_pending) && ph.state.activation_pending.includes("verify.cmd"),
    JSON.stringify(ph.state?.activation_pending));
  const phClaim = await tool("flow_claim", { sessionId: sidI, role: "executor" });
  check("用例17i：占位卡未补齐不能领取", phClaim.__isError === true || phClaim.ok === false, (phClaim.__raw || "").slice(0, 100));
  const fill = await submitDoc(sidI, { scope: ["docs/guide.md"] });
  check("用例17i：按文档卡补齐后闸门解除（无需 verify.cmd）",
    fill.ok === true && Array.isArray(fill.state?.activation_pending) && fill.state.activation_pending.length === 0,
    JSON.stringify({ ok: fill.ok, pending: fill.state?.activation_pending, reason: fill.reason }));
  const fillClaim = await tool("flow_claim", { sessionId: sidI, role: "executor" });
  check("用例17i：补齐后的文档卡可领取", fillClaim.ok === true, (fillClaim.__raw || "").slice(0, 100));

  // ---- 17j：追加范围不能把代码文件塞进文档卡 ----
  const appendBad = await tool("flow_submit_requirement", {
    sessionId: sidI, cwd: repo, appendScope: ["ast-target.js"], reason: DOC_Q, confirmed: true,
  });
  check("用例17j：向文档卡追加代码文件被拒（kind 不可被追加改变）",
    appendBad.ok !== true && /文档|后缀/.test(appendBad.__raw || appendBad.reason || ""), (appendBad.__raw || appendBad.reason || "").slice(0, 160));
  const appendOk = await tool("flow_submit_requirement", {
    sessionId: sidI, cwd: repo, appendScope: ["docs/second.md"], reason: DOC_Q, confirmed: true,
  });
  check("用例17j：向文档卡追加另一个文档可以", appendOk.ok === true, (appendOk.__raw || appendOk.reason || "").slice(0, 160));

  // ---- 17k：T8 绝对路径 scope 与登记项目根一致性 ----
  const absGuide = fwd(join(repo, "docs", "guide.md"));
  const absOther = fwd(join(other, "x.md"));
  // 不传 cwd（服务端进程目录恰好就是本仓库）：单仓绝对路径 → 采用该仓库根，scope 规范化成仓库根相对路径
  const t8sid = "t8-a-" + Date.now();
  const t8a = await submitCode(t8sid, { scope: [absGuide], acceptance: ["a"], verify: { cmd: VERIFY }, confirmed: true, });
  check("用例17k/T8：单仓绝对路径正确识别仓库根并规范化为相对路径",
    t8a.ok === true && fwd(realpathSync.native(t8a.card?.env?.project || "")) === fwd(realpathSync.native(repo)) && t8a.card?.scope?.[0] === "docs/guide.md",
    JSON.stringify({ ok: t8a.ok, env: t8a.card?.env, scope: t8a.card?.scope, reason: t8a.reason }));
  const absoluteSelfCheck = await tool("flow_check_scope", { sessionId: t8sid, paths: [absGuide], cwd: repo });
  const relativeSelfCheck = await tool("flow_check_scope", { sessionId: t8sid, paths: ["docs/guide.md"], cwd: repo });
  check("用例17k/T8：自查绝对与相对授权路径结果一致", absoluteSelfCheck.ok === true && relativeSelfCheck.ok === true);
  const foreignSelfCheck = await tool("flow_check_scope", { sessionId: t8sid, paths: [absOther], cwd: repo });
  check("用例17k/T8：自查他仓绝对路径仍拒绝", foreignSelfCheck.__isError === true && /项目范围/.test(foreignSelfCheck.__raw || foreignSelfCheck.reason || ""));
  // 绝对路径在另一个仓库（无 cwd）：采用它所在的仓库根，而不是把 scope 当成本仓库路径
  const t8b = await submitCode("t8-b-" + Date.now(), { scope: [absOther], acceptance: ["a"], verify: { cmd: "node -e \"process.exit(0)\"" }, confirmed: true, });
  check("用例17k/T8：绝对路径属于另一个仓库（无显式 cwd）→ 登记那个仓库根",
    t8b.ok === true && fwd(realpathSync.native(t8b.card?.env?.project || "")) === fwd(realpathSync.native(other)) && t8b.card?.scope?.[0] === "x.md",
    JSON.stringify({ ok: t8b.ok, env: t8b.card?.env, scope: t8b.card?.scope, reason: t8b.reason }));
  // 显式 cwd 与绝对路径不一致 → 拒绝（尊重显式项目选择，不改写）
  const t8c = await submitCode("t8-c-" + Date.now(), { scope: [absOther], acceptance: ["a"], verify: { cmd: VERIFY }, confirmed: true, cwd: repo, });
  check("用例17k/T8：显式 cwd 与绝对路径所属仓库不一致 → 拒绝", t8c.ok !== true && /显式项目根/.test(t8c.reason || t8c.__raw || ""), t8c.reason || t8c.__raw || "竟然放行");
  // 混仓
  const t8d = await submitCode("t8-d-" + Date.now(), { scope: [absGuide, absOther], acceptance: ["a"], verify: { cmd: VERIFY }, confirmed: true, });
  check("用例17k/T8：绝对路径横跨两个仓库（混仓）→ 拒绝", t8d.ok !== true && /混仓/.test(t8d.reason || t8d.__raw || ""), t8d.reason || t8d.__raw || "竟然放行");
  // 相对 + 另一仓库绝对路径混用：项目根有歧义
  const t8e = await submitCode("t8-e-" + Date.now(), { scope: ["in-scope.txt", absOther], acceptance: ["a"], verify: { cmd: VERIFY }, confirmed: true, });
  check("用例17k/T8：相对路径与他仓绝对路径混用 → 拒绝（歧义，不盲提升到父目录）", t8e.ok !== true && /歧义|混用/.test(t8e.reason || t8e.__raw || ""), t8e.reason || t8e.__raw || "竟然放行");
  // 绝对路径指向不在任何 Git 仓库的目录：无法证明归属
  const t8f = await submitCode("t8-f-" + Date.now(), { scope: [fwd(join(tmpdir(), "carlos-no-such-dir-xyz", "a.md"))], acceptance: ["a"], verify: { cmd: VERIFY }, confirmed: true, });
  check("用例17k/T8：绝对路径不在任何 Git 仓库内 → 拒绝（无法证明项目根）", t8f.ok !== true, t8f.reason || t8f.__raw || "竟然放行");
  // ---- 17n：新卡不继承旧卡的任务证据（freshCardState 白名单）----
  // 同一会话先让一张代码卡真实走到「验证 + 负对照 + 双轴」都有结论，再提交新卡：
  // last_verify / last_falsify / audit_axes / verdict / 派发代 / 文档卡基线都不得跟到新卡上。
  {
    const sidN = "carry-" + Date.now();
    await tool("flow_add_user_msg", { sessionId: sidN, text: QUOTE });
    await tool("flow_submit_requirement", {
      sessionId: sidN, goal: "旧卡", quote: QUOTE, scope: ["in-scope.txt"], acceptance: ["改对了"],
      verify: { cmd: VERIFY }, cwd: repo, confirmed: true,
    });
    await tool("flow_claim", { sessionId: sidN, role: "executor" });
    await tool("flow_dispatch", { sessionId: sidN, role: "executor", run: false });
    writeFileSync(join(repo, "in-scope.txt"), "changed by agent\n");
    const fal = await tool("flow_falsify", { sessionId: sidN, cwd: repo });
    await tool("flow_claim", { sessionId: sidN, role: "auditor" });
    const axesOld = await tool("flow_audit_axes", { sessionId: sidN });
    const bId = axesOld.batch_id;
    await tool("flow_audit_submit", { sessionId: sidN, axis: "standards", verdict: "PASS", findings: ["ok"], evidence: "旧卡审查", batch_id: bId });
    await tool("flow_audit_submit", { sessionId: sidN, axis: "spec", verdict: "PASS", findings: ["ok"], evidence: "旧卡审查", batch_id: bId });
    const stOld = await tool("flow_status", { sessionId: sidN });
    check("用例17n：旧卡确实带着验证 / 负对照 / 双轴证据（前提成立）",
      fal.verdict === "meaningful" && stOld.verify_passed === true && stOld.axes_ready === true,
      JSON.stringify({ falsify: fal.verdict, vp: stOld.verify_passed, axes: stOld.axes_ready }));
    // 同一会话换一张新卡（文档卡 / 代码卡各验一次）
    await tool("flow_add_user_msg", { sessionId: sidN, text: DOC_Q });
    const newDoc = await tool("flow_submit_requirement", {
      sessionId: sidN, goal: "新卡（文档）", quote: DOC_Q, scope: ["docs/guide.md"], acceptance: ["x"], kind: "doc", cwd: repo, confirmed: true,
    });
    const stNew = await tool("flow_status", { sessionId: sidN });
    check("用例17n：新卡（文档卡）不继承旧卡的验证 / 负对照 / 双轴 / 裁定 / 派发代",
      newDoc.ok === true && stNew.verify_passed === false && stNew.verify_state === "not_run" &&
        stNew.axes_ready !== true && stNew.verdict === null && stNew.dispatch_count === 0 && stNew.completed_ok === false &&
        !(stNew.audit_axes && (stNew.audit_axes.standards || stNew.audit_axes.spec)),
      JSON.stringify({ submit: newDoc.ok ? "ok" : newDoc.reason || newDoc.__raw, vp: stNew.verify_passed, vs: stNew.verify_state, axes: stNew.audit_axes, verdict: stNew.verdict, d: stNew.dispatch_count }));
    const stuck = await tool("flow_verdict", { sessionId: sidN, verdict: "PASS", cwd: repo });
    check("用例17n：新卡不能靠旧卡证据直接落 PASS（尚未派发被拒）",
      !(stuck.ok === true && stuck.completed_ok === true) && /尚未派发|派发/.test(stuck.__raw || stuck.reason || ""),
      (stuck.__raw || stuck.reason || "").slice(0, 120));
    git("checkout", "--", "in-scope.txt");
  }

  // ---- 17o：git 采样失败时文档卡 PASS 必须 fail-closed ----
  // 文档卡不走验证指纹，git 采样是唯一的改动清单来源；采样失败时 enforceScope 返回 ok:false 且无 violations，
  // 若不拦截，第二次比对会拿到空清单而误得 ok:true（假 PASS）。
  // 故障只注入「隔离子进程」里对真实 child_process.spawnSync 的包装，生产代码没有任何测试开关；
  // 主服务端（无包装）作为对照：同一张卡、同一份磁盘状态，去掉注入后可以 PASS。
  {
    const faultDir = mkdtempSync(join(tmpdir(), "carlos-gitfault-"));
    const flag = join(faultDir, "inject");
    const wrapper = join(faultDir, "fault-server.mjs");
    writeFileSync(wrapper, [
      "import cp from 'node:child_process';",
      "import fs from 'node:fs';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "const orig = cp.spawnSync;",
      "cp.spawnSync = (cmd, args, ...rest) => {",
      "  if (fs.existsSync(" + JSON.stringify(flag) + ") && cmd === 'git' && Array.isArray(args) && args[0] === 'diff' && args.includes('--name-only')) {",
      "    return { status: 128, stdout: '', stderr: 'fatal: injected git failure', error: undefined, signal: null, pid: 0, output: [null, '', 'fatal: injected git failure'] };",
      "  }",
      "  return orig(cmd, args, ...rest);",
      "};",
      "syncBuiltinESMExports();",
      "await import(" + JSON.stringify(pathToFileURL(join(ROOT, "src", "index.js")).href) + ");",
      "",
    ].join("\n"));
    const fchild = spawn(process.execPath, [wrapper], {
      cwd: repo, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, CARLOS_FLOW_HOME: join(repo, ".flowhome"), CARLOS_FLOW_TRUST_AGENT_CONFIRM: "1" },
    });
    let fbuf = ""; const fpending = new Map(); let fid = 1;
    fchild.stdout.on("data", (d) => {
      fbuf += d.toString(); let i;
      while ((i = fbuf.indexOf("\n")) >= 0) {
        const line = fbuf.slice(0, i); fbuf = fbuf.slice(i + 1);
        if (!line.trim()) continue;
        try { const m = JSON.parse(line); if (m.id && fpending.has(m.id)) { fpending.get(m.id)(m); fpending.delete(m.id); } } catch {}
      }
    });
    fchild.stderr.on("data", () => {});
    const freq = (method, params) => new Promise((r) => {
      const rid = fid++;
      const timer = setTimeout(() => { if (fpending.has(rid)) { fpending.delete(rid); r({ error: "TIMEOUT " + method }); } }, 30000);
      fpending.set(rid, (m) => { clearTimeout(timer); r(m); });
      fchild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: rid, method, params }) + "\n");
    });
    await freq("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fault", version: "1" } });
    await freq("notifications/initialized", {});

    const sidO = "doc-o-" + Date.now();
    await submitDoc(sidO, { scope: ["docs/guide.md"] });
    await tool("flow_claim", { sessionId: sidO, role: "executor" });
    await tool("flow_dispatch", { sessionId: sidO, role: "executor", run: false });
    writeFileSync(join(repo, "docs", "guide.md"), "# guide\n采样失败场景\n");
    await tool("flow_claim", { sessionId: sidO, role: "auditor" });
    await axes(sidO, ["docs/guide.md"]);

    writeFileSync(flag, "1");
    const fr = await freq("tools/call", { name: "flow_verdict", arguments: { sessionId: sidO, verdict: "PASS", cwd: repo } });
    const ftext = String(fr.result?.content?.[0]?.text || "");
    check("用例17o：git 采样失败时文档卡 PASS 被拒（fail-closed，不得因空改动清单假 PASS）",
      fr.result?.isError === true && /git 采样失败/.test(ftext), ftext.slice(0, 160));
    const stO = await tool("flow_status", { sessionId: sidO });
    check("用例17o：被拒后旧卡不出现 completed / verdict", stO.completed_ok === false && stO.verdict === null,
      JSON.stringify({ completed_ok: stO.completed_ok, verdict: stO.verdict }));
    fs.unlinkSync(flag);
    const okO = await tool("flow_verdict", { sessionId: sidO, verdict: "PASS", cwd: repo });
    check("用例17o：对照——去掉注入后同一张卡可以 PASS（证明上面是采样失败所致）", passed(okO), okO.__raw || JSON.stringify(okO).slice(0, 120));
    fchild.kill();
    try { rmSync(faultDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
    git("checkout", "--", "docs/guide.md");
  }

  try { rmSync(other, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
}

child.kill();
// Windows 上子进程退出前目录仍被占用 → 清理失败不应影响测试结论
try { rmSync(repo, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}

console.log(`\n════ 结果: ${pass} 通过 / ${fail} 失败 ════`);
if (fail > 0) {
  console.log("\n⚠️  越界拦截未生效 —— README「越界直接阻断」的承诺仍然不成立。");
}
process.exit(fail === 0 ? 0 : 1);