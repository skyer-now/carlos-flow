#!/usr/bin/env node
// prune.mjs — 存储清理（归档陈旧终态会话 + 备份去重迁移 + 测试残留清理）
//
// 为什么要它：flow_stats 能告诉你「占了多少、谁占的」，但真正的清理需要一个
// **有明确安全边界**的执行入口。这个入口的红线：
//   1. 默认 dry-run，只打印计划，不动任何文件；
//   2. 默认「清理」= **归档**（移动出 FLOW_HOME），不是删除 —— 随时能搬回来；
//   3. 只归档**终态**会话（verdict 非 null）。没有结论的会话可能还有人要接着跑；
//      审计目录（gate-audit）**永不参与**：它是逐日哈希链，断一天就查不回去了；
//   4. --test-residuals 模式（原 clean 合并而来）只清理测试前缀会话，永不触碰真实会话；
//      --prefix 只能在内置测试前缀内收窄，--older-than 必须是正数，写错直接报错。
//
// 用法：
//   node scripts/prune.mjs                         # 预览
//   node scripts/prune.mjs --apply                 # 执行（默认阈值 30 天）
//   node scripts/prune.mjs --apply --older-than 7  # 阈值改成 7 天
//   node scripts/prune.mjs --apply --backups-only  # 只做备份去重，不动会话
//   node scripts/prune.mjs --apply --sessions-only # 只归档会话，不动备份
//   node scripts/prune.mjs --apply --archive-root D:/somewhere
//   node scripts/prune.mjs --test-residuals [--apply] [--older-than N] [--prefix p]  # 测试残留清理（原 clean）
import fs from "node:fs";
import path from "node:path";
import { planPrune, applyPrune, restoreArchivedSession } from "../src/storage.js";
import { FLOW_HOME, AUDIT_DIR } from "../src/state.js";
import { TEST_SESSION_PREFIXES, isTestSessionId } from "../src/test-sessions.js";

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
if (has("--help") || has("-h")) {
  console.log([
    "用法：carlos-flow prune [选项]（脚本入口：node scripts/prune.mjs [选项]）",
    "  prune [--apply] [--older-than N] [--backups-only|--sessions-only] [--archive-root 目录]",
    "        归档陈旧/终态会话并回收可去重的历史备份；默认只预览，--apply 才执行；--older-than 默认 30 天",
    "  prune --restore <归档会话目录> [--apply]",
    "        把已归档的会话目录搬回 RUNS_DIR（默认只预览；目标已存在时拒绝覆盖）",
    "  prune --test-residuals [--apply] [--older-than N] [--prefix p]",
    "        只清理内置测试前缀的残留会话（原 clean，默认只列不删，--older-than 默认 0 不限）",
    "  prune --help | -h    打印本帮助",
    "说明：只处理会话状态/备份；绝不删除 gate-audit 哈希链审计流水。",
  ].join("\n"));
  process.exit(0);
}
// --older-than 必须是正数天数。写错（非数字、负数、0）一律报错退出，
// 不静默退回默认值：测试残留模式默认 0 = 不限天数，静默回退等于「全部删除」。
const positiveDays = (f, d) => {
  const i = argv.indexOf(f);
  if (i < 0) return d;
  const raw = String(argv[i + 1] ?? "").trim();
  const n = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n <= 0) {
    console.error(f + " 必须是大于 0 的天数，收到：" + (raw || "（空）"));
    process.exit(1);
  }
  return n;
};

const testResiduals = has("--test-residuals");
const apply = has("--apply");
const backupsOnly = has("--backups-only");
const sessionsOnly = has("--sessions-only");
const archiveRoot = (() => {
  const i = argv.indexOf("--archive-root");
  return i >= 0 ? argv[i + 1] : undefined;
})();

// 参数校验：未知参数与危险组合 fail-closed，不静默忽略。
const allowed = new Set(testResiduals
  ? ["--test-residuals", "--apply", "--older-than", "--prefix", "--all"]
  : ["--apply", "--older-than", "--backups-only", "--sessions-only", "--archive-root", "--restore", "--all"]);
const valueFlags = new Set(testResiduals ? ["--older-than", "--prefix"] : ["--older-than", "--archive-root", "--restore"]);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (valueFlags.has(a)) {
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      console.error(a + " 缺少值");
      process.exit(1);
    }
    i++;
    continue;
  }
  if (!allowed.has(a)) {
    console.error("未知参数：" + a);
    process.exit(1);
  }
}
if (testResiduals) {
  const conflicts = [];
  if (backupsOnly) conflicts.push("--backups-only");
  if (sessionsOnly) conflicts.push("--sessions-only");
  if (archiveRoot !== undefined) conflicts.push("--archive-root");
  if (has("--all")) conflicts.push("--all");
  if (conflicts.length) {
    console.error("--test-residuals 不能与这些参数同用：" + conflicts.join(" "));
    process.exit(1);
  }
} else if (has("--all")) {
  console.error("prune 不支持 --all；清理真实会话请先看归档模式（prune --apply），不会硬删");
  process.exit(1);
}

const olderThan = positiveDays("--older-than", testResiduals ? 0 : 30);
const restoreDir = (() => {
  const i = argv.indexOf("--restore");
  return i >= 0 ? argv[i + 1] : undefined;
})();
if (restoreDir !== undefined) {
  if (backupsOnly || sessionsOnly || archiveRoot !== undefined) {
    console.error("--restore 不能与清理选项（--backups-only/--sessions-only/--archive-root）同用");
    process.exit(1);
  }
  try {
    const out = restoreArchivedSession(restoreDir, { apply });
    console.log(JSON.stringify(out));
    process.exit(0);
  } catch (e) {
    console.error("恢复失败：" + (e && e.message ? e.message : e));
    process.exit(1);
  }
}

// --prefix 只能在内置测试前缀范围内「收窄」（如 p0-、e2e-foo），
// 不能换成任意前缀：否则 --prefix root- 就能硬删真实会话。
let prefixes = [...TEST_SESSION_PREFIXES];
if (testResiduals) {
  const raw = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--prefix") continue;
    const value = String(argv[i + 1] || "").trim();
    if (!value) {
      console.error("--prefix 缺少值");
      process.exit(1);
    }
    if (!isTestSessionId(value)) {
      console.error("--prefix 只能是内置测试前缀或其更细的前缀（" + TEST_SESSION_PREFIXES.join(" ") + "），拒绝：" + value);
      process.exit(1);
    }
    raw.push(value);
    i++;
  }
  if (raw.length) prefixes = raw;
}

const mb = (n) => (n / 1048576).toFixed(2) + " MB";

const auditSnapshot = () => {
  let bytes = 0;
  let files = 0;
  try {
    for (const n of fs.readdirSync(AUDIT_DIR)) {
      if (!/\.jsonl$/.test(n)) continue;
      files++;
      bytes += fs.statSync(path.join(AUDIT_DIR, n)).size;
    }
  } catch { /* 没有审计目录 */ }
  return { bytes, files };
};

function runTestResiduals({ apply, olderThanDays, prefixes }) {
  const runsDir = path.join(FLOW_HOME, "gate-state", "runs");
  if (!fs.existsSync(runsDir)) {
    console.log("没有需要清理的会话目录（" + runsDir + " 不存在）");
    return 0;
  }
  const now = Date.now();
  const cutoff = olderThanDays > 0 ? now - olderThanDays * 86400_000 : 0;
  // 双保险：既要匹配所选前缀，也必须本身是测试会话。
  const isTest = (name) => isTestSessionId(name) && prefixes.some((p) => name === p || name.startsWith(p));

  let names = [];
  try {
    names = fs.readdirSync(runsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (e) {
    console.error("读取会话目录失败：" + e.message);
    return 1;
  }

  const targets = [];
  const kept = [];
  for (const n of names) {
    const full = path.join(runsDir, n);
    let mtimeMs = Infinity;
    try {
      mtimeMs = fs.statSync(full).mtimeMs;
    } catch {
      /* 可吞：读不到修改时间（并发移走或权限不足）时按「刚改过」处理，
         有 --older-than 时就保留不删；宁可少删，不可误删 */
    }
    const oldEnough = !cutoff || mtimeMs < cutoff;
    if (isTest(n) && oldEnough) targets.push({ name: n, full });
    else kept.push(n);
  }

  console.log("════ 测试残留清理" + (apply ? "（执行模式）" : "（预览模式，不会删任何东西）") + " ════");
  console.log("  FLOW_HOME: " + FLOW_HOME);
  console.log("  会话目录: " + runsDir);
  console.log("  总会话数: " + names.length);
  console.log("  待清理  : " + targets.length + " 个测试残留");
  console.log("  保留    : " + kept.length + " 个（真实会话 + 不匹配前缀的）");
  if (targets.length > 0) {
    console.log("  样例    : " + targets.slice(0, 5).map((t) => t.name).join(", ") + (targets.length > 5 ? " …" : ""));
  }
  console.log("  注意    : 审计流水（gate-audit）永远不会被删 —— 它是哈希链，断一天就查不回去了");

  if (!apply) {
    console.log("\n确认无误后加 --apply 真正执行：");
    console.log("  carlos-flow prune --test-residuals --apply");
    console.log("只清更早的：  carlos-flow prune --test-residuals --apply --older-than 7");
    return 0;
  }

  let removed = 0, failed = 0;
  for (const t of targets) {
    try {
      fs.rmSync(t.full, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      removed++;
    } catch {
      failed++;
    }
  }
  console.log("\n✅ 已删除 " + removed + " 个测试残留会话" + (failed ? "；失败 " + failed + " 个（可能被占用）" : ""));
  if (failed) console.log("   补充：关闭占用这些目录的进程后重跑即可。");
  return failed === 0 ? 0 : 1;
}

const auditBefore = auditSnapshot();
let modeExit = 0;

if (testResiduals) {
  modeExit = runTestResiduals({ apply, olderThanDays: olderThan, prefixes });
} else {
  const plan = planPrune({ inactiveDays: olderThan });
  // --backups-only / --sessions-only：把不需要做的那一半从计划里摘掉
  const wanted = {
    ...plan,
    archivable: backupsOnly ? [] : plan.archivable,
    backupConversion: sessionsOnly ? [] : plan.backupConversion,
  };

  console.log("════ 存储清理" + (apply ? "（执行模式）" : "（预览模式，不会动任何文件）") + " ════");
  console.log("  FLOW_HOME   : " + FLOW_HOME);
  console.log("  会话总数    : " + plan.sessions + "（其中 " + plan.keepActive + " 个没有结论，永不动）");
  console.log("  阈值        : 超过 " + olderThan + " 天未活动");
  console.log("  可归档      : " + plan.archivable.length + " 个会话，共 " + mb(plan.archivableBytes) +
    (plan.archivableNoVerdict ? "（其中长期无结论 " + plan.archivableNoVerdict + " 个，只归档不删除）" : ""));
  if (plan.archivable.length) {
    console.log("  样例        : " + plan.archivable.slice(0, 5).map((x) => x.session + "(" + x.inactive_days + "d)").join(", "));
  }
  console.log("  备份待迁移  : " + plan.backupConversion.length + " 个会话、" +
    plan.backupConversion.reduce((n, x) => n + x.legacy_files, 0) + " 个历史文件，共 " + mb(plan.backupLegacyBytes));
  console.log("  审计目录    : 不参与（哈希链，删一天就断），当前 " + auditBefore.files + " 个文件 / " + mb(auditBefore.bytes));

  if (apply) {
    const filtered = await applyPrune(wanted, { apply: true, archiveRoot });
    console.log("");
    console.log("  已归档      : " + filtered.archived.length + " 个会话，移出 " + mb(filtered.archiveBytes));
    if (filtered.archiveDir) console.log("  归档位置    : " + filtered.archiveDir + "（随时可搬回）");
    if (filtered.archiveFailed.length) console.log("  ⚠ 归档未确认: " + filtered.archiveFailed.join(", ") + "（核查源与归档位置，勿盲重试）");
    const saved = filtered.backup.reduce((n, x) => n + x.savedBytes, 0);
    const converted = filtered.backup.reduce((n, x) => n + x.converted, 0);
    const deduped = filtered.backup.reduce((n, x) => n + x.deduped, 0);
    console.log("  备份迁移    : 改写 " + converted + " 个指针、去重 " + deduped + " 个重复文件，省下 " + mb(saved));
  } else {
    console.log("");
    console.log("确认无误后加 --apply 真正执行：");
    console.log("  node scripts/prune.mjs --apply --older-than " + olderThan);
  }
}

const auditAfter = auditSnapshot();
const auditIntact = auditAfter.files === auditBefore.files && auditAfter.bytes === auditBefore.bytes;
console.log("  审计完整性  : " + (auditIntact ? "✅ 未受影响（" + auditAfter.files + " 个文件）" : "❌ 发生变化！请立即检查"));
if (!auditIntact) modeExit = 1;
if (modeExit) process.exitCode = modeExit;
