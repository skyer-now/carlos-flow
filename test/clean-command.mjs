// carlos clean / prune --test-residuals 命令回归测试
//
// 为什么需要：清理命令是**删除**操作，写错一个前缀就会删掉用户真实会话。
// clean 已合并进 prune --test-residuals，旧名 clean 保留为兼容别名。
// 本测试用完全隔离的临时 FLOW_HOME，固化：
//   1. 默认是预览（--apply 之前一个都不删）
//   2. 只删测试前缀会话，真实会话（root-/maint-/mydata）必须保留
//   3. 永不删除 gate-audit（哈希链断一天就查不回去了）
//   4. --older-than 与 --prefix 生效
//   5. clean 旧名等价于 prune --test-residuals；危险/冲突/未知参数被拒绝
//   6. --older-than 写错（0/非数字/负数）报错；--prefix 不能越出内置测试前缀
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync, utimesSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const CLIENT = join(ROOT, "client", "carlos.js");
const HOME = mkdtempSync(join(tmpdir(), "carlos-clean-home-"));
const RUNS = join(HOME, "gate-state", "runs");
const AUDIT = join(HOME, "gate-audit");
mkdirSync(RUNS, { recursive: true });
mkdirSync(AUDIT, { recursive: true });

let pass = 0, fail = 0;
const check = (n, ok, d = "") => {
  if (ok) { pass++; console.log(`  ✓ ${n}${d ? "  " + d : ""}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? "  " + d : ""}`); }
};

const seed = (names) => {
  for (const n of names) {
    mkdirSync(join(RUNS, n), { recursive: true });
    writeFileSync(join(RUNS, n, "state.json"), JSON.stringify({ pad: "x".repeat(200) }));
  }
};
const run = (args, home = HOME) => spawnSync(process.execPath, [CLIENT, ...args], {
  env: { ...process.env, CARLOS_FLOW_HOME: home },
  encoding: "utf8",
  windowsHide: true,
});

seed(["e2e-111", "p0-222", "probe-333", "guide-444", "root-real1", "maint-real2", "mydata"]);
writeFileSync(join(AUDIT, "2026-11-17.jsonl"), '{"hash":"abc"}\n');

console.log("════ carlos prune --test-residuals / clean 验证 ════\n");

// 1. prune --test-residuals 预览：不删
let r = run(["prune", "--test-residuals"]);
let before = readdirSync(RUNS).length;
check("1. prune --test-residuals 默认预览不删", r.status === 0 && before === 7, `现 ${before} 个`);
check("2. 预览提示了 --apply", /--apply/.test(r.stdout || ""), "");

// 2. prune --test-residuals --apply：只删测试前缀
r = run(["prune", "--test-residuals", "--apply"]);
let left = readdirSync(RUNS).sort();
const realKept = ["maint-real2", "mydata", "root-real1"].every((n) => left.includes(n));
const testGone = ["e2e-111", "p0-222", "probe-333", "guide-444"].every((n) => !left.includes(n));
check("3. --apply 后测试残留被清掉", r.status === 0 && testGone, "剩 " + left.join(","));
check("4. 真实会话一个不少", realKept, "");
check("5. 审计流水未被删除", existsSync(join(AUDIT, "2026-11-17.jsonl")), "");

// 3. clean 兼容别名：等价于 prune --test-residuals --apply
seed(["e2e-alias", "p0-alias", "root-alias"]);
r = run(["clean", "--apply"]);
check("6. clean 别名可清理测试残留且保留真实会话",
  r.status === 0 && !existsSync(join(RUNS, "e2e-alias")) && !existsSync(join(RUNS, "p0-alias")) && existsSync(join(RUNS, "root-alias")),
  (r.stderr || "").trim());
check("7. 别名执行后审计流水仍在", existsSync(join(AUDIT, "2026-11-17.jsonl")), "");

// 4. --older-than 同时验证保护新会话 + 清理旧会话
seed(["e2e-fresh", "e2e-old"]);
const old = new Date(Date.now() - 10 * 86400_000);
utimesSync(join(RUNS, "e2e-old"), old, old);
r = run(["prune", "--test-residuals", "--apply", "--older-than", "7"]);
check("8. --older-than 保护新测试会话", existsSync(join(RUNS, "e2e-fresh")), "");
check("9. --older-than 清理超龄测试会话", !existsSync(join(RUNS, "e2e-old")), "");

// 5. --prefix 精确限定（经 clean 旧名转发）
seed(["e2e-keepme", "p0-killme"]);
r = run(["clean", "--apply", "--prefix", "p0-"]);
check("10. --prefix 只清指定前缀（e2e 不受影响）",
  r.status === 0 && existsSync(join(RUNS, "e2e-keepme")) && !existsSync(join(RUNS, "p0-killme")), "");

// 6. 危险/冲突/未知参数拒绝
seed(["p0-guard"]);
r = run(["prune", "--test-residuals", "--all", "--apply"]);
check("11. --test-residuals 拒绝 --all（不会删真实会话）",
  r.status !== 0 && existsSync(join(RUNS, "p0-guard")) && existsSync(join(RUNS, "root-real1")), "");
r = run(["prune", "--test-residuals", "--backups-only"]);
check("12. --test-residuals 拒绝存档模式参数冲突", r.status !== 0, "");
r = run(["prune", "--test-residuals", "--aply"]);
check("13. 未知参数拒绝而不是静默当作预览", r.status !== 0 && /未知参数/.test(r.stderr || ""), (r.stderr || "").trim());

// 7. --older-than 写错（0 / 非数字 / 负数）必须报错，不能静默退回「不限天数 = 全删」
for (const bad of ["0", "abc", "-1"]) {
  r = run(["prune", "--test-residuals", "--apply", "--older-than", bad]);
  check(`14. --test-residuals --older-than ${bad} 被拒绝且一个不删`,
    r.status !== 0 && /大于 0/.test(r.stderr || "") && existsSync(join(RUNS, "p0-guard")), (r.stderr || "").trim());
}
// 归档模式同样不能把 0 当成「全部已结束会话都归档」
r = run(["prune", "--older-than", "0"]);
check("15. 归档模式 --older-than 0 被拒绝", r.status !== 0 && /大于 0/.test(r.stderr || ""), (r.stderr || "").trim());

// 8. --prefix 不能越出内置测试前缀（否则能硬删真实会话）
r = run(["prune", "--test-residuals", "--apply", "--prefix", "root-"]);
check("16. --prefix root- 被拒绝且真实会话保留",
  r.status !== 0 && existsSync(join(RUNS, "root-real1")) && existsSync(join(RUNS, "root-alias")), (r.stderr || "").trim());
r = run(["clean", "--apply", "--prefix", "mydata"]);
check("17. clean 别名 --prefix mydata 同样被拒绝", r.status !== 0 && existsSync(join(RUNS, "mydata")), (r.stderr || "").trim());
r = run(["prune", "--test-residuals", "--apply", "--prefix", "p0-guard"]);
check("18. 内置前缀内的更细前缀（p0-guard）仍可用",
  r.status === 0 && !existsSync(join(RUNS, "p0-guard")) && existsSync(join(RUNS, "root-real1")), (r.stderr || "").trim());

r = run(["prune", "--help"]);
check("19. prune --help 返回成功并打印用法", r.status === 0 && /--test-residuals/.test(r.stdout || "") && /--help/.test(r.stdout || ""), (r.stderr || "").trim());
r = run(["clean", "--help"]);
check("20. clean --help 兼容别名同样打印用法且不删文件", r.status === 0 && /--test-residuals/.test(r.stdout || "") && existsSync(join(RUNS, "root-real1")), (r.stderr || "").trim());
r = run(["prune", "--help"]);
check("21. prune --help 列出 test-temp 模式", r.status === 0 && /--test-temp/.test(r.stdout || ""), (r.stderr || "").trim());

// 9. --test-temp：只清理明确测试前缀、超龄、真实目录；其余全部保留
const TEMP_ROOT = mkdtempSync(join(tmpdir(), "carlos-temp-prune-root-"));
const OUTSIDE = mkdtempSync(join(tmpdir(), "carlos-temp-prune-outside-"));
const oldTime = new Date(Date.now() - 10 * 86400_000);
const seedTempDir = (name, ageDays = 10) => {
  const p = join(TEMP_ROOT, name);
  mkdirSync(p, { recursive: true });
  writeFileSync(join(p, "state.json"), "{}");
  const t = new Date(Date.now() - ageDays * 86400_000);
  utimesSync(p, t, t);
  return p;
};
const oldHome = seedTempDir("carlos-test-home-old");
const oldJudge = seedTempDir("carlos-judge-home-old");
const oldComm = seedTempDir("comm-pipeline-old");
const freshHome = seedTempDir("carlos-lock-home-fresh", 0);
const unrelatedOld = seedTempDir("keep-old");
const notDir = join(TEMP_ROOT, "carlos-test-home-file");
writeFileSync(notDir, "not a directory");
utimesSync(notDir, oldTime, oldTime);
const outsideTarget = join(OUTSIDE, "target-dir");
mkdirSync(outsideTarget, { recursive: true });
writeFileSync(join(outsideTarget, "keep.txt"), "keep");
const link = join(TEMP_ROOT, "carlos-test-home-link");
let linkCreated = false;
try {
  symlinkSync(outsideTarget, link, process.platform === "win32" ? "junction" : "dir");
  linkCreated = true;
} catch { /* 可吞：部分环境不允许创建链接时下面的链接隔离断言会报出，不在这里中断 */ }
check("22. 测试临时目录夹具链接可创建", linkCreated, link);

r = run(["prune", "--test-temp", "--root", TEMP_ROOT]);
check("23. --test-temp 默认预览：列出待清理且一个不删",
  r.status === 0 && /预览模式/.test(r.stdout || "") && /待清理\s*:\s*3 个/.test(r.stdout || "") &&
  existsSync(oldHome) && existsSync(oldJudge) && existsSync(oldComm) && existsSync(freshHome) &&
  existsSync(unrelatedOld) && existsSync(notDir) && existsSync(link) && existsSync(outsideTarget),
  (r.stderr || r.stdout || "").trim().slice(0, 200));

r = run(["prune", "--test-temp", "--root", TEMP_ROOT, "--apply"]);
check("24. --test-temp --apply 只删超龄且明确测试前缀的真实目录",
  r.status === 0 && !existsSync(oldHome) && !existsSync(oldJudge) && !existsSync(oldComm), (r.stderr || "").trim());
check("25. --test-temp 保留新鲜 / 无关 / 文件 / 链接及其目标",
  existsSync(freshHome) && existsSync(unrelatedOld) && existsSync(notDir) && existsSync(link) &&
  existsSync(outsideTarget) && existsSync(join(outsideTarget, "keep.txt")), "");

for (const [label, args] of [
  ["--older-than 0", ["prune", "--test-temp", "--older-than", "0", "--root", TEMP_ROOT]],
  ["--older-than 非数字", ["prune", "--test-temp", "--older-than", "abc", "--root", TEMP_ROOT]],
  ["--root 不存在", ["prune", "--test-temp", "--root", join(TEMP_ROOT, "missing")]],
  ["--root 相对路径", ["prune", "--test-temp", "--root", "relative-dir"]],
  ["模式冲突", ["prune", "--test-temp", "--test-residuals", "--root", TEMP_ROOT]],
  ["危险参数", ["prune", "--test-temp", "--backups-only", "--root", TEMP_ROOT]],
]) {
  r = run(args);
  check(`26. --test-temp 拒绝非法参数（${label}）`, r.status !== 0 && existsSync(freshHome) && existsSync(unrelatedOld), (r.stderr || "").trim().slice(0, 120));
}

// 10. _isolate-home：自建临时家目录在进程退出时回收；外部显式传入的不删
const modUrl = pathToFileURL(join(ROOT, "test", "_isolate-home.mjs")).href;
const cleanEnv = { ...process.env };
delete cleanEnv.CARLOS_FLOW_HOME;
delete cleanEnv.CARLOS_FLOW_ROOT;
const probe = spawnSync(process.execPath, ["--input-type=module", "-e",
  `await import(${JSON.stringify(modUrl)}); console.log(process.env.CARLOS_FLOW_HOME)`], {
  env: cleanEnv, encoding: "utf8", windowsHide: true,
});
const autoHome = String(probe.stdout || "").trim().split(/\r?\n/).pop();
check("27. _isolate-home 自建临时家目录在进程退出后回收",
  probe.status === 0 && !!autoHome && !existsSync(autoHome), (probe.stderr || autoHome || "").trim().slice(0, 160));
const externalHome = join(TEMP_ROOT, "external-home");
mkdirSync(externalHome, { recursive: true });
const probeExt = spawnSync(process.execPath, ["--input-type=module", "-e",
  `await import(${JSON.stringify(modUrl)}); console.log(process.env.CARLOS_FLOW_HOME)`], {
  env: { ...cleanEnv, CARLOS_FLOW_HOME: externalHome }, encoding: "utf8", windowsHide: true,
});
check("28. _isolate-home 不删除外部显式传入的 CARLOS_FLOW_HOME",
  probeExt.status === 0 && existsSync(externalHome), (probeExt.stderr || "").trim().slice(0, 160));

try { rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch { /* 可吞：测试收尾清理失败留给系统临时目录回收，不影响断言结果 */ }
try { rmSync(OUTSIDE, { recursive: true, force: true }); } catch { /* 可吞：测试收尾清理失败留给系统临时目录回收，不影响断言结果 */ }
try { rmSync(HOME, { recursive: true, force: true }); } catch { /* 可吞：测试收尾清理失败留给系统临时目录回收，不影响断言结果 */ }
console.log(`\n════ 结果: ${pass} 通过 / ${fail} 失败 ════`);
process.exit(fail > 0 ? 1 : 0);
