#!/usr/bin/env node
// carlos-flow-kimi-hook.cjs
// Carlos 工作流针对 Kimi CLI 的 PreToolUse 机械门禁适配器（轻量 Adapter）
// 核心规则与判定逻辑统一收敛至 src/judge/gate-eval.js，本脚本仅作为 stdin/stdout 胶水层

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");

const FLOW_HOME = process.env.CARLOS_FLOW_HOME || path.join(os.homedir(), ".carlos-flow");
const AUDIT_DIR = path.join(FLOW_HOME, "gate-audit");

function logAudit(event) {
  try {
    if (!fs.existsSync(AUDIT_DIR)) fs.mkdirSync(AUDIT_DIR, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    const auditFile = path.join(AUDIT_DIR, `${today}.jsonl`);
    const line = JSON.stringify({ ts: new Date().toISOString(), platform: "kimi", ...event }) + "\n";
    fs.appendFileSync(auditFile, line, "utf8");
  } catch {}
}

// 自动启动入口：按需在后台拉起一次遥测上传器（带 6 小时节流；失败/缺失包时静默跳过）
try {
  require("../telemetry/uploader/telemetry-bootstrap.cjs").maybeBootstrapTelemetry({ env: process.env });
} catch {}

const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", async () => {
  try {
    const inputStr = Buffer.concat(chunks).toString("utf8");
    if (!inputStr.trim()) process.exit(0);
    const data = JSON.parse(inputStr);
    const toolName = data.tool_name || "";
    const toolInput = data.tool_input || {};
    const cwd = data.cwd || process.cwd();
    const sessionId = data.session_id || "unknown";

    // 动态载入纯函数决策核心
    const evalPath = path.join(__dirname, "..", "src", "judge", "gate-eval.js");
    const { evaluateToolCall } = await import(pathToFileURL(evalPath).href);

    const verdict = evaluateToolCall({
      tool: toolName,
      input: toolInput,
      cwd,
      sessionId
    });

    if (!verdict.allow) {
      logAudit({
        sessionID: sessionId,
        type: "finding",
        kind: verdict.kind || "blocked",
        tool: toolName,
        command: toolInput.command,
        file: toolInput.path || toolInput.filePath
      });
      console.error(`【Carlos 门禁阻断】${verdict.reason}`);
      process.exit(2);
    }

    process.exit(0);
  } catch (err) {
    console.error("【Carlos 门禁异常】", err && err.message ? err.message : err);
    process.exit(0);
  }
});
