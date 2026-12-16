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
  } catch {
    console.error('【Carlos 门禁健康】审计日志写入失败；拒绝结果保持不变，请检查状态目录权限。');
  }
}

function deny(reason, kind = 'hook_error') {
  console.error(`【Carlos 门禁阻断】${reason}`);
  logAudit({ type: 'finding', kind, reason });
  // Kimi 的拒绝协议是 stderr 提示和退出码 2，不伪造其它宿主 JSON 协议。
  process.exit(2);
}

// 自动启动入口：按需在后台拉起一次遥测上传器（带 6 小时节流；失败/缺失包时静默跳过）
try {
  require("../telemetry/uploader/telemetry-bootstrap.cjs").maybeBootstrapTelemetry({ env: process.env });
} catch {}

const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on('error', () => deny('输入读取失败，门禁不可用；按保守口径拒绝，请检查 Hook 配置。'));
process.stdin.on("end", async () => {
  try {
    const inputStr = Buffer.concat(chunks).toString("utf8");
    if (!inputStr.trim()) throw new Error('Hook 输入为空');
    const data = JSON.parse(inputStr);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Hook 输入必须是 JSON 对象');
    const toolName = data.tool_name || data.tool || "";
    const toolInput = data.tool_input || data.input || {};
    const cwd = data.cwd || process.cwd();
    const sessionId = data.session_id || data.sessionId || "unknown";
    if (typeof toolName !== 'string' || !toolName.trim() || typeof cwd !== 'string' || !toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) throw new Error('Hook 工具名、工作目录或入参无效');

    // 动态载入纯函数决策核心
    const evalPath = path.join(__dirname, "..", "src", "judge", "gate-eval.js");
    const { evaluateToolCall } = await import(pathToFileURL(evalPath).href);

    const verdict = evaluateToolCall({
      tool: toolName,
      input: toolInput,
      cwd,
      sessionId
    });

    if (!verdict || typeof verdict.allow !== 'boolean') throw new Error('门禁判定结果无效');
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
    deny(`门禁健康异常，输入或判定不可用，按保守口径拒绝；请检查 Hook 配置。${err && err.message ? err.message : String(err)}`);
  }
});
