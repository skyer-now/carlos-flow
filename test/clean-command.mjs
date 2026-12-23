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
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

try { rmSync(HOME, { recursive: true, force: true }); } catch {}
console.log(`\n════ 结果: ${pass} 通过 / ${fail} 失败 ════`);
process.exit(fail > 0 ? 1 : 0);
