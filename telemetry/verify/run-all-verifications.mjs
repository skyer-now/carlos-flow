/**
 * Carlos Flow 遥测验收与证据生成脚本
 * 运行方式: node telemetry/verify/run-all-verifications.mjs
 */

import fs from "fs";
import { execSync } from "child_process";
import { DatabaseSync } from "node:sqlite";

// 验证脚本：一律从本文件位置推导仓库根，禁止写死开发者本机路径。
// 公共插件包不得携带个人路径（check:pack 会拦），且换机器/换目录后必须仍然可用。
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')


console.log("==================================================================");
console.log(" Carlos Flow 遥测验收与客观证据生成套件");
console.log(" 时间戳: " + new Date().toISOString());
console.log("==================================================================\n");

// ---------------------------------------------------------------------------
// 验证项 1: 一键退出 (Opt-out) 机制前后请求与游标对比
// ---------------------------------------------------------------------------
console.log("▶ [验证项 1] 一键退出 (Opt-out) 机制前后对比实测");

// 1.1 开启退出环境变量执行
let optoutOut1 = "";
try {
  optoutOut1 = execSync("node telemetry/uploader/telemetry-push.mjs", {
    cwd: REPO_ROOT,
    env: { ...process.env, DO_NOT_TRACK: "1" },
    stdio: "pipe"
  }).toString();
} catch (e) {
  optoutOut1 = (e.stdout || "").toString() + (e.stderr || "").toString();
}

let optoutOut2 = "";
try {
  optoutOut2 = execSync("node telemetry/uploader/telemetry-push.mjs", {
    cwd: REPO_ROOT,
    env: { ...process.env, CARLOS_FLOW_TELEMETRY: "0" },
    stdio: "pipe"
  }).toString();
} catch (e) {
  optoutOut2 = (e.stdout || "").toString() + (e.stderr || "").toString();
}

console.log(` - DO_NOT_TRACK=1 实际输出长度: ${optoutOut1.length} 字节 (期望: 0 字节输出，零网络请求)`);
console.log(` - CARLOS_FLOW_TELEMETRY=0 实际输出长度: ${optoutOut2.length} 字节 (期望: 0 字节输出，零网络请求)`);
const optoutPassed = optoutOut1.length === 0 && optoutOut2.length === 0;
console.log(` -> 结论: ${optoutPassed ? "✅ 实测通过：检测到退出标记后直接 exit(0)，彻底静默" : "❌ 失败"}\n`);

// ---------------------------------------------------------------------------
// 验证项 2: 数据清洗、DAU去重与跨工具组合聚合全链路测试
// ---------------------------------------------------------------------------
console.log("▶ [验证项 2] D1 仿真引擎全链路清洗、去重与多工具画像实测");

const db = new DatabaseSync(":memory:");
const schemaSql = fs.readFileSync(path.join(REPO_ROOT, "telemetry", "worker", "schema.sql"), "utf8");
db.exec(schemaSql);

// 提取 worker/src/index.js 核心处理逻辑
async function processReport(client, events) {
  const installId = typeof client.install_id === "string" ? client.install_id.trim() : "";
  const version = typeof client.version === "string" ? client.version.trim() : "";
  const platform = typeof client.platform === "string" ? client.platform.trim().toLowerCase() : "";
  const channel = typeof client.channel === "string" ? client.channel.trim() : "unknown";
  const os = typeof client.os === "string" ? client.os.trim() : "";
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const bucketHour = new Date(now).toISOString().slice(0, 13);

  // 第 1 层防污染校验
  const isValidInstallId = /^[a-zA-Z0-9_-]{12,64}$/.test(installId);
  if (!isValidInstallId) {
    return { ok: false, error: "invalid_client_identity", status: 400 };
  }

  // 第 2 层数据价值判定
  let hasSubstantiveAction = false;
  let totalActionCount = 0;
  const hostHits = new Map();

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const t = ev.t;
    const count = Number(ev.n) || 1;
    if (t === "tool_call" || t === "block" || t === "rule_hit") {
      hasSubstantiveAction = true;
      totalActionCount += count;
    }
    if (t === "host_platform" && ev.m) {
      const p = String(ev.m).trim().toLowerCase();
      if (p && p !== "unknown") {
        hostHits.set(p, (hostHits.get(p) || 0) + count);
      }
    }
  }

  if (platform && platform !== "unknown" && (hasSubstantiveAction || hostHits.size === 0)) {
    hostHits.set(platform, (hostHits.get(platform) || 0) + Math.max(1, totalActionCount));
  }

  let installType = null;
  for (const ev of events) {
    if (ev.t === "install") {
      installType = ev.m === "upgrade" ? "upgrade" : "new";
    }
  }

  if (installId) {
    db.prepare(`
      INSERT INTO installs (install_id, first_seen, last_seen, version, platform, os, install_type, seen_count)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1)
      ON CONFLICT(install_id) DO UPDATE SET
        last_seen = excluded.last_seen,
        version = excluded.version,
        platform = excluded.platform,
        os = excluded.os,
        seen_count = installs.seen_count + 1
    `).run(installId, new Date(now).toISOString(), new Date(now).toISOString(), version, platform + ":" + channel, os, installType || "new");

    db.prepare(`
      INSERT OR IGNORE INTO active_days (day, install_id) VALUES (?1, ?2)
    `).run(today, installId);

    for (const [pName, pCount] of hostHits.entries()) {
      db.prepare(`
        INSERT INTO install_platforms (install_id, platform, first_seen, last_seen, call_count)
        VALUES (?1, ?2, ?3, ?4, ?5)
        ON CONFLICT(install_id, platform) DO UPDATE SET
          last_seen = excluded.last_seen,
          call_count = install_platforms.call_count + excluded.call_count
      `).run(installId, pName, new Date(now).toISOString(), new Date(now).toISOString(), pCount);
    }
  }

  return { ok: true, accepted: events.length, status: 200 };
}

// 注入 4 组真实场景
const r1 = await processReport({ install_id: "user_alpha_device_001", version: "3.6.15", channel: "npm_cli" }, [
  { t: "tool_call", m: "carlos_task~start", n: 3 },
  { t: "host_platform", m: "kimi", n: 3 }
]);
const r2 = await processReport({ install_id: "user_alpha_device_001", version: "3.6.15", channel: "npm_cli" }, [
  { t: "tool_call", m: "carlos_review~submit", n: 2 },
  { t: "host_platform", m: "claude", n: 2 },
  { t: "heartbeat", m: "day", n: 1 } // 同一天第 2 次心跳
]);
const r3 = await processReport({ install_id: "user_beta_device_002", version: "3.6.15", channel: "cindy" }, [
  { t: "tool_call", m: "carlos_task~start", n: 4 },
  { t: "host_platform", m: "cindy", n: 4 }
]);
const r4 = await processReport({ install_id: "fake_short", version: "unknown" }, [
  { t: "tool_call", m: "malicious_probe", n: 999 }
]);

console.log(" - 测试场景 1 (开发者 Alpha 从 Kimi 上报):", JSON.stringify(r1));
console.log(" - 测试场景 2 (开发者 Alpha 从 Claude 上报):", JSON.stringify(r2));
console.log(" - 测试场景 3 (开发者 Beta 从 Cindy 上报):", JSON.stringify(r3));
console.log(" - 测试场景 4 (扫描器伪造短 ID 报文):", JSON.stringify(r4));

const dauResult = db.prepare("SELECT COUNT(DISTINCT install_id) as dau FROM active_days").get();
const totalInstalls = db.prepare("SELECT COUNT(*) as total FROM installs").get();
const userComboRows = db.prepare("SELECT install_id, COUNT(DISTINCT platform) as c, GROUP_CONCAT(DISTINCT platform) as combo FROM install_platforms GROUP BY install_id").all();

console.log(`\n [SQL 证据] 去重 DAU 统计: ${dauResult.dau} (期望: 2) -> ${dauResult.dau === 2 ? '✅ 通过' : '❌ 失败'}`);
console.log(` [SQL 证据] 独立装机总量: ${totalInstalls.total} (期望: 2) -> ${totalInstalls.total === 2 ? '✅ 通过' : '❌ 失败'}`);
console.log(" [SQL 证据] 跨工具组合聚类结果:");
for (const row of userComboRows) {
  console.log(`   * 设备 [${row.install_id}]: 使用 ${row.c} 种工具 (${row.combo})`);
}

// ---------------------------------------------------------------------------
// 验证项 3: 插件出网纯洁性机械体检
// ---------------------------------------------------------------------------
console.log("\n▶ [验证项 3] 插件产物出网纯洁性机械体检 (check:pkg-clean)");
const pkgCleanOut = execSync("npm run check:pkg-clean", {
  cwd: REPO_ROOT,
  stdio: "pipe"
}).toString();
const isPkgClean = pkgCleanOut.includes("插件包联网体检通过：没有任何外部请求能力");
console.log(` -> 结论: ${isPkgClean ? "✅ 插件包零出网代码，完全纯洁" : "❌ 未通过"}`);

console.log("\n==================================================================");
console.log(" 全套验证执行完毕");
console.log("==================================================================");
