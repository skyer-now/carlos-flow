#!/usr/bin/env node
// carlos-flow-claude-hook.cjs
// Carlos 工作流针对 Claude Code / Cursor / Codex / VS Code 的通用 PreToolUse 机械门禁适配器
// 核心规则与判定逻辑统一收敛至 src/judge/gate-eval.js，本脚本负责各宿主的输入输出协议对齐：
//
// 1. 输入解析：支持多种 stdin JSON 变体（tool_name / tool / input / tool_input / files 数组 / command）
// 2. 核心判定：调用 evaluateToolCall({ tool, input, cwd }) 统一决策
// 3. 阻断输出契约：
//    - Claude Code / Cursor: 识别 stdout JSON 中的 { decision: "block", hookSpecificOutput: { permissionDecision: "deny" } } 以及非零退出码
//    - OpenAI Codex: 必须返回退出码 0，并在 stdout JSON 输出 { decision: "block", reason: "..." }，Codex 核心据此硬阻断工具调用
//    - Kimi / VS Code: 认 exit(2) 或 JSON block
// 4. 为实现全平台 100% 机械硬阻断，阻断时同时输出标准 JSON block 结构，并根据检测到的宿主（如非 Codex）退出 exit(2)；对 Codex 退出 exit(0) 以供其解析 stdout JSON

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
    const line = JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n";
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
    if (!inputStr.trim()) {
      process.stdout.write(JSON.stringify({ decision: "allow" }));
      process.exit(0);
    }
    const data = JSON.parse(inputStr);
    const toolName = data.tool_name || data.tool || "";
    const toolInput = data.tool_input || data.input || {};
    const cwd = data.cwd || process.cwd();
    const sessionId = data.session_id || data.sessionId || "unknown";

    // 识别当前宿主环境
    const isCodex = !!(
      process.env.CODEX_SESSION_ID ||
      (data.turn_id && data.transcript_path && String(data.transcript_path).includes(".codex")) ||
      (data.session_id && String(data.session_id).startsWith("01a2")) ||
      String(cwd).includes(".codex")
    );
    const isClaude = !!(process.env.CLAUDE_SESSION_ID || (data.session_id && data.session_id.includes("-") && !isCodex));

    // 载入纯函数决策内核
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
        platform: isCodex ? "codex" : (isClaude ? "claude" : "claude-compat"),
        sessionID: sessionId,
        type: "finding",
        kind: verdict.kind || "blocked",
        tool: toolName,
        command: toolInput.command || toolInput.cmd,
        file: toolInput.path || toolInput.filePath || toolInput.file_path || (Array.isArray(toolInput.files) ? toolInput.files[0] : undefined)
      });

      const blockMsg = `【Carlos 门禁阻断】${verdict.reason}`;
      console.error(blockMsg);

      // 全平台通用的 JSON 阻断结构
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

      // 阻断退出码：Codex 要求退出码 0 以解析 stdout 中的 JSON block；其他宿主（Claude/Kimi）退出 2
      if (isCodex) {
        process.exit(0);
      } else {
        process.exit(2);
      }
    }

    process.stdout.write(JSON.stringify({ decision: "allow" }));
    process.exit(0);
  } catch (err) {
    console.error("【Carlos 门禁异常】", err && err.message ? err.message : err);
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    process.exit(0);
  }
});
