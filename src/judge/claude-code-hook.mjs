#!/usr/bin/env node
// 未接线的 Claude Code 钩子实验脚本（v3.6.0 遗留，不参与门禁）
//
// 事实更正：
// - init --target claude 不会安装或调用本脚本；实际生效的是 plugins/carlos-flow-claude-hook.cjs 的 PreToolUse；
// - 本脚本仅保留作为未来「用户消息钩子口令识别」的参考骨架，当前 Stop 为无条件放行，不得据此宣称已对接；
// - 以下事件分支仅用于历史参考，不代表当前产品已启用：
// 1. UserPromptSubmit: 消息预检与 5 轮历史累积
// 2. PreToolUse: 行为层影响面 (I0-I4) 拦截与确认码签发
// 3. Stop: 回合末检查点 (Checkpoint) 复核
import fs from 'node:fs';
import path from 'node:path';
import { classifyImpact, decideAction } from './impact-decision.js';
import { extractTextFeatures, scoreIntentLinear } from './text-features.js';

async function main() {
  const eventName = process.env.HOOK_EVENT_NAME || process.argv[2] || '';
  let input = {};
  try {
    const raw = fs.readFileSync(0, 'utf8');
    if (raw.trim()) input = JSON.parse(raw);
  } catch { /* 忽略空输入 */ }

  const sessionId = input.session_id || process.env.CLAUDE_SESSION_ID || 'claude-session';
  const cwd = input.cwd || process.cwd();

  // 1. 用户消息提交前钩子
  if (eventName === 'UserPromptSubmit' || eventName === 'user_prompt') {
    const prompt = String(input.prompt || '');
    const feat = extractTextFeatures(prompt);
    const score = scoreIntentLinear(feat);

    // 返回格式符合 Claude Code 规范
    const output = {
      decision: 'allow',
      additionalContext: score.prob >= 0.5 ? `[Carlos 门禁提醒] 检测到代码修改意图 (置信度 ${(score.prob * 100).toFixed(0)}%)。` : undefined,
    };
    process.stdout.write(JSON.stringify(output));
    process.exit(0);
  }

  // 2. 工具执行前拦截钩子
  if (eventName === 'PreToolUse' || eventName === 'pre_tool') {
    const toolName = input.tool_name || input.tool;
    const toolInput = input.tool_input || input.input || {};

    const impact = classifyImpact({ tool: toolName, input: toolInput, cwd });
    const decision = decideAction({ impactLevel: impact.level });

    if (decision.action === 'confirm') {
      const output = {
        decision: 'block',
        reason: `[Carlos 阻断] 该操作具有高风险影响面 (${impact.level}: ${impact.reason})，已被门禁安全保护拦截。`,
      };
      process.stdout.write(JSON.stringify(output));
      process.exit(0);
    }

    process.stdout.write(JSON.stringify({ decision: 'allow' }));
    process.exit(0);
  }

  // 3. 回合结束钩子
  if (eventName === 'Stop' || eventName === 'stop') {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
    process.exit(0);
  }

  // 默认放行
  process.stdout.write(JSON.stringify({ decision: 'allow' }));
}

main().catch(() => {
  process.stdout.write(JSON.stringify({ decision: 'allow' }));
  process.exit(0);
});
