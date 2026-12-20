#!/usr/bin/env node
// carlos-flow-claude-hook.cjs
// Carlos 工作流针对 Claude Code / Cursor / Codex / VS Code 的通用 PreToolUse 机械门禁适配器
// 核心规则与判定逻辑统一收敛至 src/judge/gate-eval.js，本脚本负责各宿主的输入输出协议对齐：
//
// 1. 输入解析：支持多种 stdin JSON 变体（tool_name / tool / input / tool_input / files 数组 / command）
// 2. 核心判定：调用 evaluateToolCall({ tool, input, cwd }) 统一决策
// 3. Claude Code 阻断输出 deny + exit(2)；保留 Codex 兼容检测与 JSON block 分支。
//    Codex/Cursor/VS Code 的实际阻断取决于宿主协议，不承诺 100% 兼容或硬门禁。
// 4. 输入解析、核心加载及判定异常均返回拒绝；诊断日志失败不得改变拒绝。

const path = require("node:path");
const { pathToFileURL } = require("node:url");

let usageContext = { tool: 'unknown', platform: 'claude' };
let usageRecorded = false;
function recordBefore(outcome) {
  if (usageRecorded) return;
  usageRecorded = true;
  // before 只表示门禁判定，allow 不代表工具已执行；原始入参交由本地事件模块脱敏。
  try { require('../src/usage-events.cjs').recordUsage({ ...usageContext, outcome }); }
  catch { /* 本地事件失败不得改变门禁协议 */ }
  try { require('../telemetry/uploader/telemetry-bootstrap.cjs').maybeBootstrapTelemetry({ env: process.env, eventDriven: true }); }
  catch { /* 后台启动失败不得影响门禁 */ }
}

function detectCodex(data = {}) {
  const cwd = data.cwd || process.cwd();
  return !!(process.env.CODEX_SESSION_ID ||
    (data.turn_id && data.transcript_path && String(data.transcript_path).includes('.codex')) ||
    (data.session_id && String(data.session_id).startsWith('01a2')) || String(cwd).includes('.codex'));
}

function deny(reason, isCodex) {
  const blockMsg = `【Carlos 门禁阻断】${reason}`;
  console.error(blockMsg);
  usageContext.platform = isCodex ? 'codex' : usageContext.platform;
  recordBefore('error');
  process.stdout.write(JSON.stringify({
    decision: 'block', reason: blockMsg,
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: blockMsg }
  }));
  process.exitCode = isCodex ? 0 : 2;
}

const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on('error', () => deny('输入读取失败，门禁不可用；按保守口径拒绝，请检查 Hook 配置。', detectCodex()));
process.stdin.on("end", async () => {
  if (usageRecorded) return;
  let isCodex = detectCodex();
  try {
    const inputStr = Buffer.concat(chunks).toString("utf8");
    if (!inputStr.trim()) throw new Error('Hook 输入为空');
    const data = JSON.parse(inputStr);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Hook 输入必须是 JSON 对象');
    isCodex = detectCodex(data);
    const toolName = data.tool_name || data.tool || "";
    const toolInput = data.tool_input || data.input || {};
    const cwd = data.cwd || process.cwd();
    const sessionId = data.session_id || data.sessionId || "unknown";
    if (typeof toolName !== 'string' || !toolName.trim() || typeof cwd !== 'string' || !toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) throw new Error('Hook 工具名、工作目录或入参无效');

    // 平台标签与阻断协议独立；兼容出口不冒充宿主实测。
    usageContext = { tool: toolName, input: toolInput, platform: isCodex ? 'codex' : (process.env.CARLOS_PLATFORM || 'claude') };

    // 载入纯函数决策内核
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

      const blockMsg = `【Carlos 门禁阻断】${verdict.reason}`;
      console.error(blockMsg);

      // Claude 拒绝结构；其它宿主是否消费此结构取决于实际协议。
      const output = {
        decision: "block",
        reason: blockMsg,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: blockMsg
        }
      };
      process.stdout.write(JSON.stringify(output));

      // 保留既有 Codex JSON 兼容退出分支，不承诺其实际硬阻断；Claude 退出 2。
      process.exitCode = isCodex ? 0 : 2;
      return;
    }

    recordBefore('allow');
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    process.exitCode = 0;
  } catch (err) {
    deny(`门禁健康异常，输入或判定不可用，按保守口径拒绝；请检查 Hook 配置。${err && err.message ? err.message : String(err)}`, isCodex);
  }
});
