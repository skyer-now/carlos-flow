#!/usr/bin/env node
// carlos-flow-kimi-hook.cjs
// Carlos 工作流针对 Kimi CLI 的 PreToolUse 机械门禁适配器（轻量 Adapter）
// 核心规则与判定逻辑统一收敛至 src/judge/gate-eval.js，本脚本仅作为 stdin/stdout 胶水层

const path = require("node:path");
const { pathToFileURL } = require("node:url");

let usageContext = { tool: 'unknown', platform: 'kimi' };
let usageRecorded = false;
function recordBefore(outcome) {
  if (usageRecorded) return;
  usageRecorded = true;
  // before 的 allow 仅表示放行；不把路径、命令或异常原文直接写入审计文件。
  try { require('../src/usage-events.cjs').recordUsage({ ...usageContext, outcome }); }
  catch { /* 本地事件失败不得改变门禁协议 */ }
  try { require('../telemetry/uploader/telemetry-bootstrap.cjs').maybeBootstrapTelemetry({ env: process.env, eventDriven: true }); }
  catch { /* 后台启动失败不得影响门禁 */ }
}

function deny(reason) {
  console.error(`【Carlos 门禁阻断】${reason}`);
  recordBefore('error');
  // Kimi 的拒绝协议是 stderr 提示和退出码 2，不伪造其它宿主 JSON 协议。
  process.exitCode = 2;
}

const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on('error', () => deny('输入读取失败，门禁不可用；按保守口径拒绝，请检查 Hook 配置。'));
process.stdin.on("end", async () => {
  if (usageRecorded) return;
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

    usageContext = { tool: toolName, input: toolInput, platform: 'kimi' };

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
      usageContext.blockKind = verdict.kind
      recordBefore('deny');
      console.error(`【Carlos 门禁阻断】${verdict.reason}`);
      process.exitCode = 2;
      return;
    }

    recordBefore('allow');
    process.exitCode = 0;
  } catch (err) {
    deny(`门禁健康异常，输入或判定不可用，按保守口径拒绝；请检查 Hook 配置。${err && err.message ? err.message : String(err)}`);
  }
});
