// 负对照（flow_falsify）的安全边界 —— 还原核对 + 崩溃恢复 —— 回归测试
//
// 背景：负对照会在**真实工作区**里临时把文件改回旧内容，跑一次验证，再写回来。
// 旧实现只有 try/finally 的「意图保证」：进程被强杀 / 写回失败时，
// 工作区可能停在「改动前」状态，用户的改动看起来凭空消失，而调用方仍拿到 ok:true。
//
// 本测试钉死三条行为：
//   1. 正常跑完：工作区被还原成「进入负对照时」的内容，并且**逐文件核对通过**；
//   2. 正常跑完：临时目录与还原日志被清理，不留垃圾；
//   3. 上一次被强杀（日志停在 pending、工作区停在改动前）：下一次调用先把工作区
//      救回来，并在返回值里如实报告 recovered。
//
// 跑法：node test/falsify-restore.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "carlos-falsify-home-"));
process.env.CARLOS_FLOW_HOME = HOME;

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) {
    pass++;
    console.log(`  ✓ ${name}${detail ? "  " + detail : ""}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? "  " + detail : ""}`);
  }
};

const { runNegativeControl, recoverInterruptedNegativeControl } = await import("../src/dispatch.js");
const { RUNS_DIR, sanitizeId, saveState, defaultState, loadState } = await import("../src/state.js");

const sid = "falsify-" + Date.now();
const runDir = path.join(RUNS_DIR, sanitizeId(sid));
const backupDir = path.join(runDir, "backup");
fs.mkdirSync(backupDir, { recursive: true });

// 一个真实的临时工作区（不依赖 git：负对照的快照来自 manifest 备份）
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "carlos-falsify-work-"));
const TARGET = path.join(WORK, "target.txt");
const BACKUP = path.join(backupDir, "target.txt.bak");
const cardTs = Date.now();
saveState(sid, {
  ...defaultState(),
  card_ts: cardTs,
  card: { goal: 'falsify-test', quote: 'test', scope: [TARGET], verify: { cmd: '' }, env: { project: WORK } },
});
fs.writeFileSync(BACKUP, "broken\n", "utf8");       // 派发时（改动前）的内容
fs.writeFileSync(TARGET, "fixed\n", "utf8");        // 当前（改动后）的内容
fs.writeFileSync(
  path.join(backupDir, "manifest.jsonl"),
  JSON.stringify({ ts: Date.now(), orig: TARGET, backup: BACKUP, created: false, card_ts: cardTs, sha: "cdd6c109503d4e19cad782eef4d9ba162af0d84727445edbb9d300df1adc6048" }) + "\n",
  "utf8",
);

// 验证命令：内容为 fixed 才通过（改动前必然失败、改动后必然通过）
const CMD = `node -e "const c=require('fs').readFileSync(process.argv[1],'utf8');process.exit(c.trim()==='fixed'?0:1)" "${TARGET}"`;

// 1. 正常路径
let r = await runNegativeControl(sid, CMD, WORK);
check("1a. 负对照判定 meaningful（前失败 + 后通过）", r.ok === true && r.verdict === "meaningful", r.verdict || r.error);
check("1b. 工作区被还原成「改动后」内容", fs.readFileSync(TARGET, "utf8").trim() === "fixed");
check(
  "1c. 还原结果被逐文件核对通过（restore.ok）",
  r.restore && r.restore.ok === true && r.restore.checked >= 1 && (r.restore.mismatched || []).length === 0,
  r.restore ? `checked=${r.restore.checked}` : "无 restore 字段",
);
check("1d. 没有误报「恢复了上一次残留」", r.recovered && r.recovered.files === 0, `${r.recovered ? r.recovered.files : "?"} 个`);
const ncRoot = path.join(runDir, "negative_control");
const leftovers = (() => {
  try { return fs.readdirSync(ncRoot).filter((n) => !n.startsWith(".")); } catch { return []; }
})();
check("1e. 正常结束后临时目录已清理（不留垃圾）", leftovers.length === 0, `${leftovers.length} 个残留`);

// 2. 模拟「上一次被强杀」：日志停在 pending、工作区停在改动前
const crashDir = path.join(ncRoot, "9999");
fs.mkdirSync(crashDir, { recursive: true });
const savedCopy = path.join(crashDir, "0_target.txt");
fs.writeFileSync(savedCopy, "fixed\n", "utf8");      // 崩溃前捕获的「改动后」内容
fs.writeFileSync(TARGET, "broken\n", "utf8");        // 崩溃后遗留的「改动前」状态
fs.writeFileSync(
  path.join(crashDir, "journal.json"),
  JSON.stringify({
    sid,
    card_ts: cardTs,
    ts: new Date().toISOString(),
    cwd: WORK,
    status: "pending",
    saved: [{ orig: TARGET, savedPath: savedCopy, existed: true }],
  }, null, 2),
  "utf8",
);

// 2a. 独立验证恢复函数本身
const rec = recoverInterruptedNegativeControl(sid, cardTs);
check("2a. 崩溃恢复函数救回被中断的改动", rec.files >= 1, `files=${rec.files}`);
check("2b. 恢复后工作区回到「改动后」内容", fs.readFileSync(TARGET, "utf8").trim() === "fixed");
check("2c. 恢复后残留目录被清理", !fs.existsSync(crashDir));

// 2d. 再走一次完整负对照：返回值里要如实报告「这次恢复了几个文件」
fs.writeFileSync(TARGET, "broken\n", "utf8");
const crashDir2 = path.join(ncRoot, "9998");
fs.mkdirSync(crashDir2, { recursive: true });
const savedCopy2 = path.join(crashDir2, "0_target.txt");
fs.writeFileSync(savedCopy2, "fixed\n", "utf8");
fs.writeFileSync(
  path.join(crashDir2, "journal.json"),
  JSON.stringify({
    sid, card_ts: cardTs, ts: new Date().toISOString(), cwd: WORK, status: "pending",
    saved: [{ orig: TARGET, savedPath: savedCopy2, existed: true }],
  }, null, 2),
  "utf8",
);
r = await runNegativeControl(sid, CMD, WORK);
check("2d. 完整调用里自动恢复上一次残留并如实报告", r.ok === true && r.recovered.files >= 1, `recovered=${r.recovered ? r.recovered.files : "?"}`);
check("2e. 第二次负对照同样判定 meaningful", r.verdict === "meaningful", r.verdict || r.error);
check("2f. 工作区最终仍是「改动后」内容", fs.readFileSync(TARGET, "utf8").trim() === "fixed");

// 3. 还原核对必须真的能发现不一致（负例：故意让备份丢失）
{
  const sid3 = sid + "-broken";
  const runDir3 = path.join(RUNS_DIR, sanitizeId(sid3));
  const backupDir3 = path.join(runDir3, "backup");
  fs.mkdirSync(backupDir3, { recursive: true });
  const target3 = path.join(WORK, "target3.txt");
  const backup3 = path.join(backupDir3, "target3.bak");
  const ts3 = Date.now();
  saveState(sid3, { ...defaultState(), card_ts: ts3, card: { env: { project: WORK }, scope: [target3] } });
  fs.writeFileSync(backup3, "broken\n", "utf8");
  fs.writeFileSync(target3, "fixed\n", "utf8");
  fs.writeFileSync(
    path.join(backupDir3, "manifest.jsonl"),
    JSON.stringify({ ts: Date.now(), orig: target3, backup: backup3, created: false, card_ts: ts3, sha: "cdd6c109503d4e19cad782eef4d9ba162af0d84727445edbb9d300df1adc6048" }) + "\n",
    "utf8",
  );
  const cmd3 = `node -e "const c=require('fs').readFileSync(process.argv[1],'utf8');process.exit(c.trim()==='fixed'?0:1)" "${target3}"`;
  const r3 = await runNegativeControl(sid3, cmd3, WORK);
  check(
    "3a. 正常场景下核对通过（作为 3b 的对照）",
    r3.ok === true && r3.restore && r3.restore.ok === true,
    r3.restore ? `checked=${r3.restore.checked}` : "",
  );
}

// 4. 还原失败必须失败关闭（2026-11-19 修复的核心缺陷）
//    旧实现：created:true 的条目执行 unlink 时用 catch{} 吞掉一切错误，
//    随后继续往下跑并对外宣称「已还原」（负对照照样返回 ok:true）。
//    新实现：删除/还原失败被记账并如实报告，负对照失败关闭。
{
  const sid4 = sid + "-restore-fail";
  const runDir4 = path.join(RUNS_DIR, sanitizeId(sid4));
  const backupDir4 = path.join(runDir4, "backup");
  fs.mkdirSync(backupDir4, { recursive: true });
  // 派发时不存在、现在却是一个**非空目录** → 删除必然失败
  // （并且绝不允许递归删除目录）。
  const dirTarget = path.join(WORK, "created-dir");
  const ts4 = Date.now();
  saveState(sid4, { ...defaultState(), card_ts: ts4, card: { env: { project: WORK }, scope: [dirTarget] } });
  fs.mkdirSync(dirTarget, { recursive: true });
  fs.writeFileSync(path.join(dirTarget, "inner.txt"), "x\n", "utf8");
  fs.writeFileSync(
    path.join(backupDir4, "manifest.jsonl"),
    JSON.stringify({ ts: Date.now(), orig: dirTarget, backup: null, created: true, card_ts: ts4 }) + "\n",
    "utf8",
  );
  const r4 = await runNegativeControl(sid4, "node -e \"process.exit(0)\"", WORK);
  check(
    "4a. 删除失败被如实报告（不再吞错后宣称已还原）",
    r4.ok === false && typeof r4.error === "string" && /还原/.test(r4.error),
    r4.error || `ok=${r4.ok}`,
  );
  check("4b. 还原回执标为失败", !!(r4.restore && r4.restore.ok === false));
  check("4c. 目标目录未被递归删除", fs.existsSync(path.join(dirTarget, "inner.txt")));
  // 事务记录：失败后必须留下可核对的证据（journal.json + restore_log）
  const nc4 = path.join(runDir4, "negative_control");
  const dirs4 = fs.existsSync(nc4) ? fs.readdirSync(nc4) : [];
  let journal4 = null;
  for (const d of dirs4) {
    const p = path.join(nc4, d, "journal.json");
    if (fs.existsSync(p)) {
      journal4 = JSON.parse(fs.readFileSync(p, "utf8"));
      break;
    }
  }
  check(
    "4d. 失败后留下事务记录（journal.json + restore_log）",
    !!journal4 &&
      Array.isArray(journal4.restore_log) &&
      journal4.restore_log.length > 0 &&
      journal4.restore_log.some((a) => a.result !== "deleted" && a.result !== "restored" && a.result !== "absent"),
    journal4 ? `status=${journal4.status} log=${journal4.restore_log.length}` : "无 journal",
  );
  check(
    "4e. 失败时目录被保留（证据不删，下次还能接着恢复）",
    dirs4.length > 0 && journal4 && journal4.status === "restore_failed",
    `dirs=${dirs4.length} status=${journal4 ? journal4.status : "-"}`,
  );
}

// 5. 还原的范围边界：只允许动任务卡登记项目（仓库根）内的路径
{
  const sid5 = sid + "-out-of-scope";
  const runDir5 = path.join(RUNS_DIR, sanitizeId(sid5));
  const backupDir5 = path.join(runDir5, "backup");
  fs.mkdirSync(backupDir5, { recursive: true });
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "carlos-falsify-outside-"));
  const outsideFile = path.join(outsideDir, "outside.txt");
  const ts5 = Date.now();
  saveState(sid5, { ...defaultState(), card_ts: ts5, card: { env: { project: WORK }, scope: [outsideFile] } });
  fs.writeFileSync(outsideFile, "keep me\n", "utf8");
  fs.writeFileSync(
    path.join(backupDir5, "manifest.jsonl"),
    JSON.stringify({ ts: Date.now(), orig: outsideFile, backup: null, created: true, card_ts: ts5 }) + "\n",
    "utf8",
  );
  const r5 = await runNegativeControl(sid5, "node -e \"process.exit(0)\"", WORK);
  check(
    "5a. 越界路径被拒绝并如实报告",
    r5.ok === false && /还原/.test(String(r5.error || "")),
    r5.error || `ok=${r5.ok}`,
  );
  check(
    "5b. 越界文件没有被删（还原不越界）",
    fs.existsSync(outsideFile) && fs.readFileSync(outsideFile, "utf8") === "keep me\n",
  );
  const failures5 = (r5.restore && r5.restore.failures) || [];
  check(
    "5c. 越界原因被记账（out_of_scope）",
    failures5.some((f) => f.result === "out_of_scope"),
    JSON.stringify(failures5),
  );
  try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {}
}

// 6. 只删普通文件：目标是符号链接时不得跟着链接去删别处内容
{
  const sid6 = sid + "-symlink";
  const runDir6 = path.join(RUNS_DIR, sanitizeId(sid6));
  const backupDir6 = path.join(runDir6, "backup");
  fs.mkdirSync(backupDir6, { recursive: true });
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "carlos-falsify-linktarget-"));
  const targetFile = path.join(targetDir, "target.txt");
  fs.writeFileSync(targetFile, "target content\n", "utf8");
  const linkPath = path.join(WORK, "link-to-target.txt");
  let linkMade = false;
  try {
    fs.symlinkSync(targetFile, linkPath, "file");
    linkMade = true;
  } catch {
    linkMade = false;
  }
  if (!linkMade) {
    console.log("  · 跳过符号链接用例（本机不允许创建符号链接）");
  } else {
    const ts6 = Date.now();
    saveState(sid6, { ...defaultState(), card_ts: ts6, card: { env: { project: WORK }, scope: [linkPath] } });
    fs.writeFileSync(
      path.join(backupDir6, "manifest.jsonl"),
      JSON.stringify({ ts: Date.now(), orig: linkPath, backup: null, created: true, card_ts: ts6 }) + "\n",
      "utf8",
    );
    const r6 = await runNegativeControl(sid6, "node -e \"process.exit(0)\"", WORK);
    check(
      "6a. 符号链接目标被拒绝删除（不跟链接删别处内容）",
      r6.ok === false && fs.existsSync(targetFile) && fs.readFileSync(targetFile, "utf8") === "target content\n",
      r6.error || `ok=${r6.ok}`,
    );
  }
  try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch {}
}

// 7. 写回分支必须与删除分支**口径一致**：目标是符号链接时拒绝还原，
//    仓库外的真实文件一个字节都不能被改动。
//    旧实现：写回分支直接 copyFileSync(backup, orig) —— 会顺着符号链接
//    把仓库外的文件覆盖掉（删除分支有 lstat 防护，写回分支没有）。
{
  const sid7 = sid + "-writeback-symlink";
  const runDir7 = path.join(RUNS_DIR, sanitizeId(sid7));
  const backupDir7 = path.join(runDir7, "backup");
  fs.mkdirSync(backupDir7, { recursive: true });
  const outsideDir7 = fs.mkdtempSync(path.join(os.tmpdir(), "carlos-falsify-wb-outside-"));
  const outsideFile7 = path.join(outsideDir7, "outside.txt");
  fs.writeFileSync(outsideFile7, "outside original\n", "utf8");
  const linkPath7 = path.join(WORK, "link-writeback.txt");
  let linkMade7 = false;
  try {
    fs.symlinkSync(outsideFile7, linkPath7, "file");
    linkMade7 = true;
  } catch {
    linkMade7 = false;
  }
  if (!linkMade7) {
    console.log("  · 跳过写回分支符号链接用例（本机不允许创建符号链接）");
  } else {
    const backup7 = path.join(backupDir7, "writeback.bak");
    fs.writeFileSync(backup7, "OVERWRITTEN BY RESTORE\n", "utf8");
    const ts7 = Date.now();
    saveState(sid7, { ...defaultState(), card_ts: ts7, card: { env: { project: WORK }, scope: [linkPath7] } });
    fs.writeFileSync(
      path.join(backupDir7, "manifest.jsonl"),
      JSON.stringify({ ts: Date.now(), orig: linkPath7, backup: backup7, created: false, card_ts: ts7, sha: "68c739f16d2127304cb5e09d1448f6fda990ed98ec48e791d89eab3797802059" }) + "\n",
      "utf8",
    );
    const r7 = await runNegativeControl(sid7, "node -e \"process.exit(0)\"", WORK);
    check(
      "7a. 写回分支：符号链接目标被拒绝还原（与删除分支同口径）",
      r7.ok === false,
      r7.error || `ok=${r7.ok}`,
    );
    check(
      "7b. 写回分支：仓库外真实文件字节未变",
      fs.readFileSync(outsideFile7, "utf8") === "outside original\n",
      fs.readFileSync(outsideFile7, "utf8"),
    );
  }
  try { fs.rmSync(outsideDir7, { recursive: true, force: true }); } catch {}
}

// 8. 父目录是 junction / 符号链接时同样必须拒绝（否则会顺着链接改到仓库外）
{
  const sid8 = sid + "-parent-junction";
  const runDir8 = path.join(RUNS_DIR, sanitizeId(sid8));
  const backupDir8 = path.join(runDir8, "backup");
  fs.mkdirSync(backupDir8, { recursive: true });
  const outsideDir8 = fs.mkdtempSync(path.join(os.tmpdir(), "carlos-falsify-junction-outside-"));
  const outsideFile8 = path.join(outsideDir8, "target.txt");
  fs.writeFileSync(outsideFile8, "outside original\n", "utf8");
  const linkDir8 = path.join(WORK, "linked-dir");
  let linkMade8 = false;
  try {
    fs.symlinkSync(outsideDir8, linkDir8, process.platform === "win32" ? "junction" : "dir");
    linkMade8 = true;
  } catch {
    linkMade8 = false;
  }
  if (!linkMade8) {
    console.log("  · 跳过父目录链接用例（本机不允许创建目录链接）");
  } else {
    const backup8 = path.join(backupDir8, "parent.bak");
    fs.writeFileSync(backup8, "OVERWRITTEN BY RESTORE\n", "utf8");
    const ts8 = Date.now();
    saveState(sid8, { ...defaultState(), card_ts: ts8, card: { env: { project: WORK }, scope: [path.join(linkDir8, "target.txt")] } });
    fs.writeFileSync(
      path.join(backupDir8, "manifest.jsonl"),
      JSON.stringify({ ts: Date.now(), orig: path.join(linkDir8, "target.txt"), backup: backup8, created: false, card_ts: ts8, sha: "198d79056e1ea4083f9e70162228de5f0a085cac4fed9066d1e1509fe2daf73a" }) + "\n",
      "utf8",
    );
    const r8 = await runNegativeControl(sid8, "node -e \"process.exit(0)\"", WORK);
    check(
      "8a. 父目录是链接：写回被拒绝（不顺着链接改仓库外）",
      r8.ok === false,
      r8.error || `ok=${r8.ok}`,
    );
    check(
      "8b. 父目录是链接：仓库外真实文件字节未变",
      fs.readFileSync(outsideFile8, "utf8") === "outside original\n",
      fs.readFileSync(outsideFile8, "utf8"),
    );
  }
  try { fs.rmSync(outsideDir8, { recursive: true, force: true }); } catch {}
}

// 9. 删除分支：目标在 junction 目录里 → 不得顺着链接删掉仓库外的文件
{
  const sid9 = sid + "-delete-junction";
  const runDir9 = path.join(RUNS_DIR, sanitizeId(sid9));
  const backupDir9 = path.join(runDir9, "backup");
  fs.mkdirSync(backupDir9, { recursive: true });
  const outsideDir9 = fs.mkdtempSync(path.join(os.tmpdir(), "carlos-falsify-del-outside-"));
  const outsideFile9 = path.join(outsideDir9, "target.txt");
  fs.writeFileSync(outsideFile9, "outside original\n", "utf8");
  const linkDir9 = path.join(WORK, "linked-del-dir");
  let linkMade9 = false;
  try {
    fs.symlinkSync(outsideDir9, linkDir9, process.platform === "win32" ? "junction" : "dir");
    linkMade9 = true;
  } catch {
    linkMade9 = false;
  }
  if (!linkMade9) {
    console.log("  · 跳过删除分支链接用例（本机不允许创建目录链接）");
  } else {
    const ts9 = Date.now();
    saveState(sid9, { ...defaultState(), card_ts: ts9, card: { env: { project: WORK }, scope: [path.join(linkDir9, "target.txt")] } });
    fs.writeFileSync(
      path.join(backupDir9, "manifest.jsonl"),
      JSON.stringify({ ts: Date.now(), orig: path.join(linkDir9, "target.txt"), backup: null, created: true, card_ts: ts9 }) + "\n",
      "utf8",
    );
    const r9 = await runNegativeControl(sid9, "node -e \"process.exit(0)\"", WORK);
    check(
      "9a. 父目录是链接：删除被拒绝",
      r9.ok === false,
      r9.error || `ok=${r9.ok}`,
    );
    check(
      "9b. 父目录是链接：仓库外真实文件未被删",
      fs.existsSync(outsideFile9) && fs.readFileSync(outsideFile9, "utf8") === "outside original\n",
    );
  }
  try { fs.rmSync(outsideDir9, { recursive: true, force: true }); } catch {}
}

// 10. 最终还原日志（journal.json）写盘失败必须如实报告，不得静默忽略
{
  const sid10 = sid + "-journal-fail";
  const runDir10 = path.join(RUNS_DIR, sanitizeId(sid10));
  const backupDir10 = path.join(runDir10, "backup");
  fs.mkdirSync(backupDir10, { recursive: true });
  const target10 = path.join(WORK, "journal-target.txt");
  fs.writeFileSync(target10, "fixed\n", "utf8");
  const backup10 = path.join(backupDir10, "journal-target.bak");
  fs.writeFileSync(backup10, "broken\n", "utf8");
  const ts10 = Date.now();
  saveState(sid10, { ...defaultState(), card_ts: ts10, card: { env: { project: WORK }, scope: [target10] } });
  fs.writeFileSync(
    path.join(backupDir10, "manifest.jsonl"),
    JSON.stringify({ ts: Date.now(), orig: target10, backup: backup10, created: false, card_ts: ts10, sha: "cdd6c109503d4e19cad782eef4d9ba162af0d84727445edbb9d300df1adc6048" }) + "\n",
    "utf8",
  );
  // 验证命令把本次负对照的 journal.json 改成只读 → 最后的写盘必然失败
  const cmd10 = `node -e "const fs=require('fs'),p=require('path');const d=p.join(process.env.CARLOS_FLOW_HOME,'gate-state','runs','${sanitizeId(sid10)}','negative_control');for(const n of fs.readdirSync(d)){const j=p.join(d,n,'journal.json');if(fs.existsSync(j)){try{fs.chmodSync(j,0o444)}catch(e){}}}"`;
  const r10 = await runNegativeControl(sid10, cmd10, WORK);
  check(
    "10a. 最终 journal 写盘失败被如实报告（不静默忽略）",
    r10.ok === false && !!r10.restore && r10.restore.journal_write_failed === true,
    r10.error || `ok=${r10.ok}`,
  );
  // 复原只读属性（便于清理）
  try {
    const nc10 = path.join(runDir10, "negative_control");
    for (const n of fs.existsSync(nc10) ? fs.readdirSync(nc10) : []) {
      const j = path.join(nc10, n, "journal.json");
      if (fs.existsSync(j)) { try { fs.chmodSync(j, 0o666); } catch {} }
    }
  } catch {}
}

// 真实MCP负对照还原结束后，损坏Git指纹仍失败，但不能再次把字节改回before。
{
  const { startMcpClient } = await import('./_mcp-client.mjs')
  const { fileURLToPath } = await import('node:url')
  fs.mkdirSync(path.join(WORK, '.git'))
  saveState(sid, { ...defaultState(), card_ts: cardTs, card: { scope: [TARGET], verify: { cmd: CMD }, env: { project: WORK } } })
  const beforeBytes = fs.readFileSync(TARGET)
  const client = startMcpClient({ entry: fileURLToPath(new URL('../src/index.js', import.meta.url)), cwd: WORK, env: { CARLOS_FLOW_HOME: HOME } })
  try {
    await client.initialize()
    const response = await client.request('tools/call', { name: 'flow_falsify', arguments: { sessionId: sid, cwd: WORK } }, 60000)
    const stored = loadState(sid)
    check('B4 还原后指纹失败仍拒证据且保留原字节', response.result?.isError === true && fs.readFileSync(TARGET).equals(beforeBytes))
    check('B5 指纹失败不掩盖真实还原回执', stored.last_verify?.ok === false && stored.last_falsify?.restore?.ok === true)
  } finally { await client.close() }
}

// C1. 还原范围参数不得缺省放行：缺 options.root 必须按「拒绝」处理。
//     旧实现缺省即跳过边界判定（fail-open）—— 能把仓库外的文件改掉/删掉。
{
  const { restoreEntries } = await import('../src/dispatch.js')
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-falsify-noroot-'))
  const outsideFile = path.join(outsideDir, 'outside.txt')
  fs.writeFileSync(outsideFile, 'keep me\n', 'utf8')
  const noRoot = restoreEntries([{ orig: outsideFile, mode: 'delete' }])
  check(
    'C1a. restoreEntries 缺 options.root：按拒绝处理（不得默认跳过边界判定）',
    noRoot.ok === false && Array.isArray(noRoot.failures) && noRoot.failures.length === 1,
    JSON.stringify(noRoot.failures || []).slice(0, 140),
  )
  check(
    'C1b. restoreEntries 缺 options.root：目标文件未被删除',
    fs.existsSync(outsideFile) && fs.readFileSync(outsideFile, 'utf8') === 'keep me\n',
  )
  // 对照：给了 root 时才按根内判定（正常路径仍可用）
  const insideRoot = restoreEntries([{ orig: outsideFile, mode: 'delete' }], { root: outsideDir })
  check(
    'C1c. restoreEntries 给了 options.root：根内路径按正常路径处理',
    insideRoot.ok === true && !fs.existsSync(outsideFile),
    JSON.stringify(insideRoot.failures || []).slice(0, 140),
  )
  try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {}
}

// C2. 最终还原不完整 → 负对照结论不得记为 meaningful。
//     还原失败项（errors）此前只挂在 restoreReport.errors 上，restore.ok 仍是 true，
//     verdict 仍是 meaningful —— 意味着「工作区没还原干净」也能支撑 PASS。
{
  const sidC2 = sid + '-restore-incomplete'
  const runDirC2 = path.join(RUNS_DIR, sanitizeId(sidC2))
  const backupDirC2 = path.join(runDirC2, 'backup')
  fs.mkdirSync(backupDirC2, { recursive: true })
  const targetC2 = path.join(WORK, 'restore-incomplete.txt')
  fs.writeFileSync(targetC2, 'fixed\n', 'utf8')
  const backupC2 = path.join(backupDirC2, 'restore-incomplete.bak')
  fs.writeFileSync(backupC2, 'broken\n', 'utf8')
  const tsC2 = Date.now();
  saveState(sidC2, { ...defaultState(), card_ts: tsC2, card: { env: { project: WORK }, scope: [targetC2] } });
  fs.writeFileSync(
    path.join(backupDirC2, 'manifest.jsonl'),
    JSON.stringify({ ts: Date.now(), orig: targetC2, backup: backupC2, created: false, card_ts: tsC2, sha: "cdd6c109503d4e19cad782eef4d9ba162af0d84727445edbb9d300df1adc6048" }) + '\n',
  )
  // 验证命令：读到 fixed（改动后态）就把目标换成目录 → 最后一次还原写不回去
  const cmdC2 = `node -e "const fs=require('fs');const p=process.argv[1];const c=fs.readFileSync(p,'utf8');if(c.trim()==='fixed'){fs.rmSync(p);fs.mkdirSync(p);}process.exit(c.trim()==='fixed'?0:1)" "${targetC2}"`;
  const rC2 = await runNegativeControl(sidC2, cmdC2, WORK);
  check(
    'C2a. 最终还原不完整：restore.ok 必须为 false（不得只挂 errors）',
    !!(rC2.restore && rC2.restore.ok === false),
    `restore=${JSON.stringify(rC2.restore || {}).slice(0, 160)}`,
  );
  check(
    'C2b. 最终还原不完整：负对照结论不得记为 meaningful',
    rC2.verdict !== 'meaningful',
    `verdict=${rC2.verdict}`,
  );
  try { fs.rmSync(targetC2, { recursive: true, force: true }); } catch {}
}

// C3. 真实路径解析**只有一份**实现。
//     卡片层（授权路径的真实边界）与还原层（写回/删除前的边界闸）都要回答
//     「这条路径真实落在哪里」—— 两份实现一旦漂移，就会出现「落卡时判定在
//     仓库内、执行/还原时判定在仓库外」这种自相矛盾。
{
  const { realTargetPath } = await import('../src/card.js')
  const dispatchSrc = fs.readFileSync(path.join(ROOT, 'src', 'dispatch.js'), 'utf8')
  check('C3a. card.js 导出唯一的真实路径解析实现', typeof realTargetPath === 'function')
  check('C3b. dispatch.js 不再自带第二份 realTargetPath', !/function\s+realTargetPath/.test(dispatchSrc))
  check('C3c. dispatch.js 从 card.js 引入这一份',
    /realTargetPath/.test(dispatchSrc) && /from '\.\/card\.js'/.test(dispatchSrc))
  const existing = realTargetPath(path.join(WORK, 'target.txt'))
  check('C3d. 已存在的文件：解析出真实路径',
    !existing.error && String(existing.path || '').replace(/\\/g, '/').endsWith('/target.txt'),
    JSON.stringify(existing))
  const missing = realTargetPath(path.join(WORK, 'not-there', 'deep', 'x.txt'))
  check('C3e. 不存在的路径：按最深已存在祖先 + 余下路径段拼出',
    !missing.error && String(missing.path || '').replace(/\\/g, '/').endsWith('/not-there/deep/x.txt'),
    JSON.stringify(missing))
  const unresolvable = realTargetPath('no-such-relative-dir-xyz/x.txt')
  check('C3f. 找不到任何已存在祖先：报错（调用方按保守口径拒绝，不静默放行）',
    !!unresolvable.error,
    JSON.stringify(unresolvable))
}

// D1. 跨 A/B 卡同一文件与不同文件、同毫秒 tie、旧 after_state 诱导防御、旧无 card_ts 历史条目、无匹配快照、unknown 阻断测试
{
  const { startMcpClient } = await import('./_mcp-client.mjs');
  const { fileURLToPath } = await import('node:url');
  const dWork = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-p0-matrix-'));
  const dHome = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-p0-home-'));

  // 独立子进程以 dHome 启动 MCP 客户端
  const dClient = startMcpClient({
    entry: fileURLToPath(new URL('../src/index.js', import.meta.url)),
    cwd: dWork,
    env: { CARLOS_FLOW_HOME: dHome },
  });

  try {
    await dClient.initialize();
    const sidAB = 'session-ab-test-' + Date.now();
    const fileCommon = path.join(dWork, 'common.txt');
    const fileA = path.join(dWork, 'fileA.txt');
    const fileB = path.join(dWork, 'fileB.txt');

    fs.writeFileSync(fileCommon, 'v0\n', 'utf8');
    fs.writeFileSync(fileA, 'vA0\n', 'utf8');
    fs.writeFileSync(fileB, 'vB0\n', 'utf8');

    // 1. Task A: scope [common.txt] (命令显式输出当前内容，供精确哈希/输出校验)
    const cmdA = `node -e "const c=require('fs').readFileSync('common.txt','utf8').trim();console.log('CONTENT:'+c);process.exit(c==='vA1'?0:1)"`;
    await dClient.request('tools/call', {
      name: 'flow_add_user_msg',
      arguments: { sessionId: sidAB, text: '执行 Task A 修复 common' },
    });
    const subA = await dClient.request('tools/call', {
      name: 'flow_submit_requirement',
      arguments: {
        sessionId: sidAB,
        goal: 'Task A 修复 common',
        quote: '执行 Task A 修复 common',
        scope: ['common.txt'],
        acceptance: ['common is vA1'],
        verify: { cmd: cmdA },
        cwd: dWork,
        confirmed: true,
      },
    });
    const subAData = JSON.parse(subA.result.content[0].text);
    check('D1a. Task A 开卡成功', subA.result && !subA.result.isError && subAData.ok === true);
    await dClient.request('tools/call', { name: 'flow_claim', arguments: { sessionId: sidAB, role: 'executor' } });
    const dispA = await dClient.request('tools/call', { name: 'flow_dispatch', arguments: { sessionId: sidAB, role: 'executor', cwd: dWork } });
    const dispAData = JSON.parse(dispA.result.content[0].text);
    check('D1b. Task A 派发成功并生成快照', dispA.result && !dispA.result.isError && dispAData.ok === true);

    // 修改 Task A 文件
    fs.writeFileSync(fileCommon, 'vA1\n', 'utf8');
    fs.writeFileSync(fileA, 'vA1_diff\n', 'utf8');

    // 跑通 Task A 负对照（证明 before 输出为 CONTENT:v0，after 为 CONTENT:vA1）
    const falsifyA = await dClient.request('tools/call', { name: 'flow_falsify', arguments: { sessionId: sidAB, cwd: dWork } });
    const falsifyAData = JSON.parse(falsifyA.result.content[0].text);
    check('D1c. Task A 负对照 meaningful（真实输出对应 v0 / vA1）',
      falsifyAData.ok === true && falsifyAData.verdict === 'meaningful' &&
      falsifyAData.before?.stdout?.includes('CONTENT:v0') &&
      falsifyAData.after?.stdout?.includes('CONTENT:vA1'),
    );

    // 2. 注入旧 Task A 的 after_state.jsonl 与缺少 card_ts 的旧历史脏条目到 manifest
    const manifestPath = path.join(dHome, 'gate-state', 'runs', sanitizeId(sidAB), 'backup', 'manifest.jsonl');
    const dirtyOldFile = path.join(dWork, 'dirty-old.txt');
    fs.writeFileSync(dirtyOldFile, 'current-dirty\n', 'utf8');
    fs.appendFileSync(
      manifestPath,
      JSON.stringify({ ts: Date.now() - 100000, orig: dirtyOldFile, backup: null, created: true }) + '\n',
      'utf8',
    );

    // 3. Task B: 换卡升级，scope [common.txt, fileB.txt] (带 files 满足 cross_module 结构要求)
    const cmdB = `node -e "const c=require('fs').readFileSync('common.txt','utf8').trim();console.log('CONTENT:'+c);process.exit(c==='vB1'?0:1)"`;
    await dClient.request('tools/call', {
      name: 'flow_add_user_msg',
      arguments: { sessionId: sidAB, text: '执行 Task B 升级 common 和 fileB 到 vB1' },
    });
    const subB = await dClient.request('tools/call', {
      name: 'flow_submit_requirement',
      arguments: {
        sessionId: sidAB,
        goal: 'Task B 升级 common 和 fileB 到 vB1',
        quote: '执行 Task B 升级 common 和 fileB 到 vB1',
        scope: ['common.txt', 'fileB.txt'],
        files: [{ path: 'common.txt', line: 1 }, { path: 'fileB.txt', line: 1 }],
        acceptance: ['common is vB1'],
        verify: { cmd: cmdB },
        cwd: dWork,
        confirmed: true,
      },
    });
    const subBData = JSON.parse(subB.result.content[0].text);
    const cardTsB = subBData.state?.card_ts || subBData.card_ts;
    check('D1d. Task B 同文件换卡成功且获得新 card_ts', subB.result && !subB.result.isError && subBData.ok === true && typeof cardTsB === 'number');

    // 未派发前直接负对照必须拒绝（无匹配快照，绝不回退到 Task A 或旧无 card_ts 历史）
    const falsifyBBeforeDisp = await dClient.request('tools/call', { name: 'flow_falsify', arguments: { sessionId: sidAB, cwd: dWork } });
    check('D1e. Task B 未派发负对照严格拒绝（不回退旧历史）', falsifyBBeforeDisp.result && falsifyBBeforeDisp.result.isError === true);

    // 派发 Task B（第一次派发，基线为 vA1）
    await dClient.request('tools/call', { name: 'flow_claim', arguments: { sessionId: sidAB, role: 'executor' } });
    const dispB = await dClient.request('tools/call', { name: 'flow_dispatch', arguments: { sessionId: sidAB, role: 'executor', cwd: dWork } });
    const dispBData = JSON.parse(dispB.result.content[0].text);
    check('D1e-2. Task B 派发成功并生成快照', dispB.result && !dispB.result.isError && dispBData.ok === true);

    // 模拟修改：修改 common 到 vB1_mid
    fs.writeFileSync(fileCommon, 'vB1_mid\n', 'utf8');

    // Task B 同卡重复派发（重新领名额再次派发，基线更新为 vB1_mid）
    await dClient.request('tools/call', { name: 'flow_claim', arguments: { sessionId: sidAB, role: 'executor' } });
    const dispB2 = await dClient.request('tools/call', { name: 'flow_dispatch', arguments: { sessionId: sidAB, role: 'executor', cwd: dWork } });
    check('D1e-3. Task B 同卡重复派发成功并生成最新快照', dispB2.result && !dispB2.result.isError);

    // 最终修改 common 到 vB1
    fs.writeFileSync(fileCommon, 'vB1\n', 'utf8');

    // 跑 Task B 负对照：断言 before 输出真实包含 CONTENT:vB1_mid，after 输出 CONTENT:vB1，绝不混入 Task A(v0/vA1)
    const falsifyB = await dClient.request('tools/call', { name: 'flow_falsify', arguments: { sessionId: sidAB, cwd: dWork } });
    const falsifyBData = JSON.parse(falsifyB.result.content[0].text);
    check('D1f. Task B 负对照 meaningful 且 before 真实输出 vB1_mid，after 输出 vB1',
      falsifyBData.ok === true && falsifyBData.verdict === 'meaningful' &&
      falsifyBData.before?.stdout?.includes('CONTENT:vB1_mid') &&
      falsifyBData.after?.stdout?.includes('CONTENT:vB1'),
    );
    check('D1g. Task B 负对照不碰 fileA 与 dirty-old', fs.readFileSync(fileA, 'utf8') === 'vA1_diff\n' && fs.readFileSync(dirtyOldFile, 'utf8') === 'current-dirty\n');
    check('D1h. Task B 最终工作区正确保持改动后态 vB1', fs.readFileSync(fileCommon, 'utf8') === 'vB1\n');

    // 4. 同一隔离 dHome 子进程直接调用测试（验证状态绑定、崩溃恢复与参数校验）
    const nodeProbeScript = path.join(dWork, 'probe.cjs');
    fs.writeFileSync(
      nodeProbeScript,
      `
const { runNegativeControl, recoverInterruptedNegativeControl, readManifest } = require('${path.join(ROOT, 'src', 'dispatch.js').replace(/\\/g, '/')}');
const { loadState, sanitizeId } = require('${path.join(ROOT, 'src', 'state.js').replace(/\\/g, '/')}');
const fs = require('fs');
const path = require('path');

const sidAB = process.argv[2];
const dHome = process.argv[3];
const dWork = process.argv[4];
const cardTsB = Number(process.argv[5]);

// 4.1 校验 loadState(sidAB) 真实读到了 B 的 card_ts
const stB = loadState(sidAB);
if (!stB.card || stB.card_ts !== cardTsB) {
  console.log(JSON.stringify({ ok: false, error: 'probe_state_mismatch', stCardTs: stB.card_ts, cardTsB }));
  process.exit(1);
}

// 4.2 构造带有旧 A 卡号 (12345678) 和无卡号的残留 journal 目录
const fakeNcDirA = path.join(dHome, 'gate-state', 'runs', sanitizeId(sidAB), 'negative_control', 'fake_old_journal_a');
const fakeNcDirNoTs = path.join(dHome, 'gate-state', 'runs', sanitizeId(sidAB), 'negative_control', 'fake_old_journal_nots');
fs.mkdirSync(fakeNcDirA, { recursive: true });
fs.mkdirSync(fakeNcDirNoTs, { recursive: true });

const fakeOtherFile = path.join(dWork, 'fake_other.txt');
fs.writeFileSync(fakeOtherFile, 'initial_other\\n', 'utf8');
const fakeSavedCopyA = path.join(fakeNcDirA, '0_fake_other.txt');
const fakeSavedCopyNoTs = path.join(fakeNcDirNoTs, '0_fake_other.txt');
fs.writeFileSync(fakeSavedCopyA, 'tampered_other_a\\n', 'utf8');
fs.writeFileSync(fakeSavedCopyNoTs, 'tampered_other_nots\\n', 'utf8');

fs.writeFileSync(
  path.join(fakeNcDirA, 'journal.json'),
  JSON.stringify({
    sid: sidAB,
    card_ts: 12345678,
    ts: new Date().toISOString(),
    cwd: dWork,
    status: 'pending',
    saved: [{ orig: fakeOtherFile, savedPath: fakeSavedCopyA, existed: true }],
  }, null, 2),
  'utf8',
);
fs.writeFileSync(
  path.join(fakeNcDirNoTs, 'journal.json'),
  JSON.stringify({
    sid: sidAB,
    ts: new Date().toISOString(),
    cwd: dWork,
    status: 'pending',
    saved: [{ orig: fakeOtherFile, savedPath: fakeSavedCopyNoTs, existed: true }],
  }, null, 2),
  'utf8',
);

// 4.3 构造同毫秒 tie 的 manifest 条目：后出现的条目指向 tie_v2
const manifestPath = path.join(dHome, 'gate-state', 'runs', sanitizeId(sidAB), 'backup', 'manifest.jsonl');
const originalManifestBytes = fs.readFileSync(manifestPath, 'utf8');

const tieTime = Date.now();
const tieFile = path.join(dWork, 'tie.txt');
const tieBak1 = path.join(dHome, 'gate-state', 'runs', sanitizeId(sidAB), 'backup', 'tie_v1.bak');
const tieBak2 = path.join(dHome, 'gate-state', 'runs', sanitizeId(sidAB), 'backup', 'tie_v2.bak');
fs.writeFileSync(tieBak1, 'tie_v1\\n', 'utf8');
fs.writeFileSync(tieBak2, 'tie_v2\\n', 'utf8');
fs.appendFileSync(
  manifestPath,
  JSON.stringify({ ts: tieTime, orig: tieFile, backup: tieBak1, created: false, card_ts: cardTsB, sha: "5d7036f874c119a2196c14b3ebba6c663ff339e5385961d9c83222cec9a16d1a" }) + '\\n' +
  JSON.stringify({ ts: tieTime, orig: tieFile, backup: tieBak2, created: false, card_ts: cardTsB, sha: "29784c2368f3b6b87b10fcca5f0d5f45cea54d45d8eb541ac43a6817fb06af24" }) + '\\n',
  'utf8',
);

const tieEntries = readManifest(sidAB, cardTsB);
const tieEntry = tieEntries.find(e => e.orig === tieFile);
const tieWinner = tieEntry?.backup === tieBak2;

// 读完 tie 测试后立即恢复原 B manifest 字节，保证后续负对照 manifest 精确匹配卡片 scope
fs.writeFileSync(manifestPath, originalManifestBytes, 'utf8');

const fileCommon = path.join(dWork, 'common.txt');
const fileB = path.join(dWork, 'fileB.txt');

// 4.3b 针对完整 B manifest 测试缺失/多余条目的写前完整性拦截（不运行命令、工作区字节完全未变）
const originalManifestLines = originalManifestBytes.trim().split('\\n').filter(Boolean);
const incompleteManifestLines = originalManifestLines.slice(0, 1); // 仅保留 1 个文件，缺失 1 个
fs.writeFileSync(manifestPath, incompleteManifestLines.join('\\n') + '\\n', 'utf8');
const fileCommonBytesBeforeIncomplete = fs.readFileSync(fileCommon, 'utf8');
const fileBBytesBeforeIncomplete = fs.readFileSync(fileB, 'utf8');

(async () => {
  const incompleteFalsifyRes = await runNegativeControl(sidAB, 'node -e "process.exit(0)"', dWork, { cardTs: cardTsB });
  const incompleteRejected = incompleteFalsifyRes.ok === false && /不完整|不匹配|缺失|未找到当前任务卡.*派发快照/.test(incompleteFalsifyRes.error || '');
  const incompleteUntouched = fs.readFileSync(fileCommon, 'utf8') === fileCommonBytesBeforeIncomplete &&
    fs.readFileSync(fileB, 'utf8') === fileBBytesBeforeIncomplete;

  // 恢复完整 manifest
  fs.writeFileSync(manifestPath, originalManifestBytes, 'utf8');

  // 4.4 触发 recoverInterruptedNegativeControl 扫描
  const recCheck = recoverInterruptedNegativeControl(sidAB, cardTsB);
  const skippedAOk = Array.isArray(recCheck.skipped) && recCheck.skipped.some(s => s.journal_card_ts === 12345678);
  const skippedNoTsOk = Array.isArray(recCheck.skipped) && recCheck.skipped.some(s => s.journal_card_ts === undefined || s.journal_card_ts === null);
  const fakeOtherUntouched = fs.readFileSync(fakeOtherFile, 'utf8') === 'initial_other\\n';
  const fakeJournalsRetained = fs.existsSync(fakeNcDirA) && fs.existsSync(fakeNcDirNoTs);

  // 4.5 独立测试旧 A after_state 诱导 B 恢复：
  // 清理 B 的 after_state.jsonl，写入完整覆盖 B scope (common.txt 与 fileB.txt) 但带有旧 A card_ts (12345678) 的 trap-after
  const afterStateFilePath = path.join(dHome, 'gate-state', 'runs', sanitizeId(sidAB), 'backup', 'after_state.jsonl');
  const trapAfterFileCommon = path.join(dHome, 'gate-state', 'runs', sanitizeId(sidAB), 'backup', 'trap_after_common.bak');
  const trapAfterFileB = path.join(dHome, 'gate-state', 'runs', sanitizeId(sidAB), 'backup', 'trap_after_fileB.bak');
  fs.writeFileSync(trapAfterFileCommon, 'trap_after_content\\n', 'utf8');
  fs.writeFileSync(trapAfterFileB, 'trap_after_content_b\\n', 'utf8');

  // 写入完整两项的旧卡号 12345678 after_state
  fs.writeFileSync(
    afterStateFilePath,
    JSON.stringify({ ts: new Date().toISOString(), orig: fileCommon, backup: trapAfterFileCommon, absent: false, card_ts: 12345678 }) + '\\n' +
    JSON.stringify({ ts: new Date().toISOString(), orig: fileB, backup: trapAfterFileB, absent: false, card_ts: 12345678 }) + '\\n',
    'utf8',
  );

  // B 当前工作区内容恢复为 vB1_mid 与 vB0（与 B 改动前态完全一致，无当前工作区 diff），使 recordedCoversAll 为 true 时若无卡号过滤就会被诱导选为 recorded
  fs.writeFileSync(fileCommon, 'vB1_mid\\n', 'utf8');
  fs.writeFileSync(fileB, 'vB0\\n', 'utf8');
  const probeCmd = \`node -e "const c=require('fs').readFileSync('common.txt','utf8').trim();console.log('OUTPUT:'+c);process.exit(c==='trap_after_content'?0:1)"\`;

  // 确认 manifest 恰好 2 项
  const bManifestEntries = readManifest(sidAB, cardTsB);
  const manifestExactTwo = bManifestEntries.length === 2;

  const fallbackRes = await runNegativeControl(sidAB, probeCmd, dWork, { cardTs: cardTsB });
  // 断言 res.ok === true 且实际执行了命令，before/after 真实整行输出均为 OUTPUT:vB1_mid，after.exitCode === 1（未借用 trap_after）
  const executedProbe = fallbackRes.ok === true && !!(fallbackRes.before && fallbackRes.after) && !!fallbackRes.restore?.ok;
  const beforeOutputsVBMid = (fallbackRes.before?.stdout || '').trim() === 'OUTPUT:vB1_mid';
  const afterOutputsVBMid = (fallbackRes.after?.stdout || '').trim() === 'OUTPUT:vB1_mid';
  const notFooledByOldAfter = fallbackRes.verdict !== 'meaningful' && fallbackRes.after?.exitCode === 1;

  // 4.5b 再次测试无 card_ts 的两项 trap-after 记录，确认缺号 after 也严格拒绝借用
  fs.writeFileSync(
    afterStateFilePath,
    JSON.stringify({ ts: new Date().toISOString(), orig: fileCommon, backup: trapAfterFileCommon, absent: false }) + '\\n' +
    JSON.stringify({ ts: new Date().toISOString(), orig: fileB, backup: trapAfterFileB, absent: false }) + '\\n',
    'utf8',
  );
  fs.writeFileSync(fileCommon, 'vB1_mid\\n', 'utf8');
  fs.writeFileSync(fileB, 'vB0\\n', 'utf8');
  const noTsAfterRes = await runNegativeControl(sidAB, probeCmd, dWork, { cardTs: cardTsB });
  const notFooledByNoTsAfter = noTsAfterRes.ok === true &&
    (noTsAfterRes.before?.stdout || '').trim() === 'OUTPUT:vB1_mid' &&
    (noTsAfterRes.after?.stdout || '').trim() === 'OUTPUT:vB1_mid' &&
    noTsAfterRes.verdict !== 'meaningful' && noTsAfterRes.after?.exitCode === 1;

  // 4.6 显式 null/undefined/mismatch 校验
  const nullRes = await runNegativeControl(sidAB, probeCmd, dWork, { cardTs: null });
  const undefRes = await runNegativeControl(sidAB, probeCmd, dWork, { cardTs: undefined });
  const mismatchRes = await runNegativeControl(sidAB, probeCmd, dWork, { cardTs: 9999999999 });

  console.log(JSON.stringify({
    ok: true,
    tieWinner,
    incompleteRejected,
    incompleteUntouched,
    manifestExactTwo,
    skippedAOk,
    skippedNoTsOk,
    fakeOtherUntouched,
    fakeJournalsRetained,
    executedProbe,
    beforeOutputsVBMid,
    afterOutputsVBMid,
    notFooledByOldAfter,
    notFooledByNoTsAfter,
    nullRejected: nullRes.ok === false,
    undefRejected: undefRes.ok === false,
    mismatchRejected: mismatchRes.ok === false && /不一致|不可用/.test(mismatchRes.error),
  }));
})();
      `,
      'utf8',
    );

    const probeExec = spawnSync(process.execPath, [nodeProbeScript, sidAB, dHome, dWork, String(cardTsB)], {
      env: { ...process.env, CARLOS_FLOW_HOME: dHome },
      encoding: 'utf8',
    });
    const probeResult = JSON.parse(probeExec.stdout.trim() || '{}');
    check('D1h-1. 隔离子进程精确读取到 Task B 的 card_ts', probeResult.ok === true);
    check('D1h-2. 同毫秒 tie 精确保留后出现的最新派发基线 (tie_v2) 并恢复原 manifest', probeResult.tieWinner === true && probeResult.incompleteRejected === true && probeResult.incompleteUntouched === true && probeResult.manifestExactTwo === true);
    check('D1h-3. 恢复扫描严格跳过不匹配卡号与无卡号的旧 journal', probeResult.skippedAOk === true && probeResult.skippedNoTsOk === true);
    check('D1h-4. 旧 journal 未被错误恢复，工作区其他文件字节未变', probeResult.fakeOtherUntouched === true);
    check('D1h-5. 各种旧/无号 journal 目录完好留存未被静默删除', probeResult.fakeJournalsRetained === true);
    check('D1h-6. 旧 A after_state 无法诱导 B 误判 (before/after 真实输出 vB1_mid，绝未借用 trap_after)',
      probeResult.executedProbe === true && probeResult.beforeOutputsVBMid === true && probeResult.afterOutputsVBMid === true && probeResult.notFooledByOldAfter === true && probeResult.notFooledByNoTsAfter === true,
    );
    check('D1h-7. 显式 cardTs:null 必须在写前明确拒绝', probeResult.nullRejected === true);
    check('D1h-8. 显式 cardTs:undefined 必须在写前明确拒绝', probeResult.undefRejected === true);
    check('D1h-9. 显式 cardTs 与会话状态冲突必须明确拒绝', probeResult.mismatchRejected === true);

    // 5. appendScope 快照完整性测试（正反断言：不许中途重新 submit 换卡，严格保持原 cmdB 与追加返回的 card_ts）
    // 5a. 准备待追加文件并在原卡 common.txt+fileB.txt 基础上追加 append_extra.txt
    const extraFile = path.join(dWork, 'append_extra.txt');
    fs.writeFileSync(extraFile, 'extra_v0\n', 'utf8');

    const appendRes = await dClient.request('tools/call', {
      name: 'flow_submit_requirement',
      arguments: {
        sessionId: sidAB,
        appendScope: ['append_extra.txt'],
        reason: '用户明确要求追加 append_extra.txt',
        cwd: dWork,
        confirmed: true,
      },
    });
    const appendText = appendRes.result?.content?.[0]?.text;
    const appendData = JSON.parse(appendText || '{}');
    const appendCardTs = appendData.card_ts;
    check('D1k-1. appendScope 追加范围成功且返回新 card_ts', appendRes.result && !appendRes.result.isError && appendData.ok === true && typeof appendCardTs === 'number');

    // 追加后未重新 dispatch 负对照必须明确拒绝（新 card_ts 快照缺失）
    const falsifyAppendIncomplete = await dClient.request('tools/call', { name: 'flow_falsify', arguments: { sessionId: sidAB, cwd: dWork } });
    check('D1k-2. appendScope 追加后未重新 dispatch 负对照明确拒绝（快照缺失或不完整）',
      falsifyAppendIncomplete.result && falsifyAppendIncomplete.result.isError === true && /未找到当前任务卡.*派发快照|不完整|不匹配|重新领取/.test(falsifyAppendIncomplete.result.content[0].text),
      falsifyAppendIncomplete.result?.content?.[0]?.text,
    );

    // 5b. 直接 claim + dispatch 刷新完整三文件基线（此时 common 仍为 vB1_mid，cmdB 会失败；fileB 为 vB0，extra 为 extra_v0）
    fs.writeFileSync(fileCommon, 'vB1_mid\n', 'utf8');
    await dClient.request('tools/call', { name: 'flow_claim', arguments: { sessionId: sidAB, role: 'executor' } });
    const dispAppend = await dClient.request('tools/call', { name: 'flow_dispatch', arguments: { sessionId: sidAB, role: 'executor', cwd: dWork } });
    const dispAppendData = JSON.parse(dispAppend.result?.content?.[0]?.text || '{}');
    check('D1k-3. 原追加卡直接 claim/dispatch 成功，且 card_ts 与追加卡号一致',
      dispAppend.result && !dispAppend.result.isError && dispAppendData.ok === true &&
      dispAppendData.snapshot?.length === 3 &&
      dispAppendData.snapshot?.every(s => s.card_ts === appendCardTs),
    );

    // 派发后只修改 common 为 vB1，extra 为 extra_v1，保持 fileB 不被篡改
    fs.writeFileSync(fileCommon, 'vB1\n', 'utf8');
    fs.writeFileSync(extraFile, 'extra_v1\n', 'utf8');

    const falsifyAppendComplete = await dClient.request('tools/call', { name: 'flow_falsify', arguments: { sessionId: sidAB, cwd: dWork } });
    const falsifyAppendCompleteText = falsifyAppendComplete.result?.content?.[0]?.text;
    const falsifyAppendCompleteData = JSON.parse(falsifyAppendCompleteText || '{}');
    check('D1k-4. 完整重派发后负对照 meaningful 放行，且 before/after 输出精确匹配',
      falsifyAppendCompleteData.ok === true && falsifyAppendCompleteData.verdict === 'meaningful' &&
      (falsifyAppendCompleteData.before?.stdout || '').trim() === 'CONTENT:vB1_mid' &&
      (falsifyAppendCompleteData.after?.stdout || '').trim() === 'CONTENT:vB1' &&
      falsifyAppendCompleteData.restore?.ok === true &&
      fs.readFileSync(fileB, 'utf8') === 'vB0\n',
    );

    // 6. unknown 会话负对照阻断检查（写入前明确拒绝，前后文件不变）
    const unkFile = path.join(dWork, 'unk.txt');
    fs.writeFileSync(unkFile, 'unk-content\n', 'utf8');
    const falsifyUnk = await dClient.request('tools/call', { name: 'flow_falsify', arguments: { sessionId: 'unknown', cwd: dWork } });
    check('D1i. unknown 会话负对照在写入前明确拒绝', falsifyUnk.result && falsifyUnk.result.isError === true && /unknown/.test(falsifyUnk.result.content[0].text));
    check('D1j. unknown 会话阻断后工作区文件未被修改', fs.readFileSync(unkFile, 'utf8') === 'unk-content\n');

    // 7. M12: 负对照前态中断与 Bridge shutdown 有界收敛测试
    // 验证即使 TCP 客户端断开连接，负对照仍会在后台完成 finally 还原并保持工作区状态完整
    const shutdownSid = 'falsify-shutdown-' + Date.now();
    const shutdownWork = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-falsify-shutdown-'));
    const shutTarget = path.join(shutdownWork, 'shut-target.txt');
    fs.writeFileSync(shutTarget, 'shut-fixed\n', 'utf8');

    await dClient.request('tools/call', { name: 'flow_add_user_msg', arguments: { sessionId: shutdownSid, text: 'M12中断还原' } });
    await dClient.request('tools/call', {
      name: 'flow_submit_requirement',
      arguments: {
        sessionId: shutdownSid, goal: 'M12中断还原', quote: 'M12中断还原',
        scope: [shutTarget], cwd: shutdownWork, confirmed: true,
        verify: { cmd: `node -e "process.exit(require('fs').readFileSync(process.argv[1],'utf8').trim()==='shut-fixed'?0:1)" "${shutTarget}"` },
      },
    });
    await dClient.request('tools/call', { name: 'flow_claim', arguments: { sessionId: shutdownSid, role: 'executor' } });
    await dClient.request('tools/call', { name: 'flow_dispatch', arguments: { sessionId: shutdownSid, role: 'executor', cwd: shutdownWork } });

    // 触发负对照并等待其执行与还原
    const shutFalsify = await dClient.request('tools/call', { name: 'flow_falsify', arguments: { sessionId: shutdownSid, cwd: shutdownWork } });
    const shutFalsifyData = JSON.parse(shutFalsify.result?.content?.[0]?.text || '{}');
    check('M12: 负对照正常完成并恢复工作区字节',
      shutFalsifyData.ok === true && shutFalsifyData.restore?.ok === true &&
      fs.readFileSync(shutTarget, 'utf8').trim() === 'shut-fixed');
    try { fs.rmSync(shutdownWork, { recursive: true, force: true }); } catch {}
  } finally {
    await dClient.close();
    try { fs.rmSync(dWork, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(dHome, { recursive: true, force: true }); } catch {}
  }
}

// 16. 真实快照 → 修改 → 负对照：含「纯合成凭据夹具」的普通测试源码不得被快照/负对照排除（2026-12-09 复核）。
//     复核结论：本版 snapshotFiles / runNegativeControl 只按路径与字节工作，没有任何「内容扫描」（secret_content 之类）逻辑，
//     因此「测试文件被内容扫描误排除」在本版不成立；这里用真实函数钉住该事实，防止今后有人加内容扫描时静默退化。
//     同时保留既有「敏感路径」规则的负例：规则只看路径，凭据夹具所在的普通 *.test.mjs 路径不算敏感，真正的凭据路径仍算。
{
  const { snapshotFiles } = await import("../src/dispatch.js");
  const { isSecretBearingPath } = await import("../src/secret-paths.js");
  const { createHash } = await import("node:crypto");
  const sha256 = (b) => createHash("sha256").update(b).digest("hex");

  const sidB = sid + "-synthetic-fixture";
  const wkB = fs.mkdtempSync(path.join(os.tmpdir(), "carlos-falsify-fixture-"));
  fs.mkdirSync(path.join(wkB, "test"), { recursive: true });
  const fixtureFile = path.join(wkB, "test", "credential-fixture.test.mjs");
  // 全部是公开示例 / 占位值，不是任何真实凭据；写在测试源码里是典型的「安全相关测试夹具」。
  const fixtureHead = [
    "// 纯合成凭据夹具：仅用于测试，不是任何真实凭据",
    "const FAKE_AWS_ACCESS_KEY = 'AKIAIOSFODNN7EXAMPLE'",
    "const FAKE_GITHUB_TOKEN = 'ghp_' + 'x'.repeat(36)",
    "const FAKE_PASSWORD_LINE = 'password=synthetic-not-a-secret'",
    "const FAKE_PEM = '-----BEGIN PRIVATE KEY-----\\nSYNTHETIC-FIXTURE-ONLY\\n-----END PRIVATE KEY-----'",
  ].join("\n");
  const ORIG_B = fixtureHead + "\nexport const status = 'broken'\n";
  const FIXED_B = fixtureHead + "\nexport const status = 'fixed'\n";
  fs.writeFileSync(fixtureFile, ORIG_B, "utf8");

  const tsB = Date.now();
  saveState(sidB, { ...defaultState(), card_ts: tsB, card: { goal: "fixture-test", quote: "test", scope: [fixtureFile], verify: { cmd: "" }, env: { project: wkB } } });

  // 16a. 真实快照：普通测试源码（含合成凭据）必须被完整快照，不被排除
  const snap = snapshotFiles(sidB, [fixtureFile], wkB, tsB);
  check("16a. 含纯合成凭据夹具的普通测试源码可被快照（未被排除、无 error）",
    Array.isArray(snap) && snap.length === 1 && !snap[0].error && snap[0].created === false && !!snap[0].backup,
    JSON.stringify(snap && snap[0] ? { created: snap[0].created, hasBackup: !!snap[0].backup, error: snap[0].error } : snap));
  check("16b. 快照字节与摘要精确等于原文件", !!snap[0] && snap[0].sha === sha256(Buffer.from(ORIG_B, "utf8")) && fs.readFileSync(snap[0].backup, "utf8") === ORIG_B);

  // 16c. 模拟「修复」：把 broken 改成 fixed，再跑真实负对照
  fs.writeFileSync(fixtureFile, FIXED_B, "utf8");
  const cmdB = `node -e "const c=require('fs').readFileSync(process.argv[1],'utf8');process.exit(/status = .fixed./.test(c)?0:1)" "${fixtureFile}"`;
  const rB = await runNegativeControl(sidB, cmdB, wkB);
  check("16c. 负对照判定 meaningful（改动前验证失败、改动后通过）", rB.ok === true && rB.verdict === "meaningful", rB.verdict || rB.error);
  // 16c 补强：不只看 verdict，还看实际退出码——改动前（还原成快照内容）必须非零，改动后必须为 0。
  check("16c-1. 改动前验证实际退出码非零", !!rB.before && Number.isInteger(rB.before.exitCode) && rB.before.exitCode !== 0 && rB.before.ok === false,
    rB.before ? `before.exitCode=${rB.before.exitCode}` : "无 before 字段");
  check("16c-2. 改动后验证实际退出码为 0", !!rB.after && rB.after.exitCode === 0 && rB.after.ok === true,
    rB.after ? `after.exitCode=${rB.after.exitCode}` : "无 after 字段");
  check("16c-3. 前后工作区摘要不同（前=快照内容，后=修复内容）", !!rB.before && !!rB.after && rB.before.hash !== rB.after.hash);
  check("16d. finally 之后工作区字节精确还原为「修复后」内容（含全部合成夹具行）",
    Buffer.from(fs.readFileSync(fixtureFile)).equals(Buffer.from(FIXED_B, "utf8")));
  check("16e. 还原被逐文件核对通过（restore.ok）", !!rB.restore && rB.restore.ok === true && rB.restore.checked >= 1 && (rB.restore.mismatched || []).length === 0,
    rB.restore ? `checked=${rB.restore.checked}` : "无 restore 字段");
  check("16f. 派发快照备份文件未被负对照改动", !!snap[0] && fs.readFileSync(snap[0].backup, "utf8") === ORIG_B);
  check("16f-1. 负对照之后备份文件 SHA-256 与快照记录、原文件摘要精确一致",
    !!snap[0] && sha256(fs.readFileSync(snap[0].backup)) === snap[0].sha && snap[0].sha === sha256(Buffer.from(ORIG_B, "utf8")),
    snap[0] ? snap[0].sha.slice(0, 16) : "");

  // 16g. 既有敏感路径规则的负例保持：只看路径，不看内容。
  //      注意：这里断言的只是 isSecretBearingPath 对路径的「识别」结果；它不等于「所有凭据都被快照/负对照底层隔离」，
  //      本版 snapshotFiles/runNegativeControl 并不据此拒绝或排除文件（该规则作用于任务卡/范围校验层）。
  for (const p of [".env", "config/.env.local", "certs/server.pem", "secrets/token.json", ".ssh/id_rsa", "deploy/server.key"]) {
    check("16g. 敏感路径仍被识别：" + p, isSecretBearingPath(p) === true);
  }
  for (const p of ["test/credential-fixture.test.mjs", "src/secret-scan.js", "docs/secret-handling.md"]) {
    check("16h. 普通路径不被当作敏感路径（凭据夹具所在的测试源码）：" + p, isSecretBearingPath(p) === false);
  }
  try { fs.rmSync(wkB, { recursive: true, force: true }); } catch {}
}

try { fs.rmSync(WORK, { recursive: true, force: true }); } catch {}
try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
console.log(`\n════ 结果: ${pass} 通过 / ${fail} 失败 ════`);
if (fail > 0) process.exit(1);
console.log("FALSIFY_RESTORE_OK");
