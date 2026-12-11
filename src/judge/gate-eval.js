// 统一跨平台门禁决策核心（纯函数/轻量模块）
// 为 OpenCode, Kimi, Claude Code, Cursor 等宿主提供统一的判断出口
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { normalizePath, pathKey } from './paths.js';
import { findCardScope, scopeCovers } from './card-scope.js';
import { classifyShell } from './shell.js';
import { flowHome } from './home.js';

// 系统保护资产：禁止通过任何任务篡改
export function isProtectedPath(targetPath, env = process.env) {
  if (!targetPath) return null;
  const fHome = pathKey(flowHome(env)).replace(/\/$/, '');
  const kimiCfg = pathKey(path.join(os.homedir(), '.kimi-code', 'config.toml'));
  const opencodeCfg = pathKey(path.join(os.homedir(), '.config', 'opencode', 'opencode.json'));
  const resolved = pathKey(path.resolve(targetPath));

  if (resolved.includes('carlos-flow-kimi-hook') || resolved.includes('carlos-flow-judge')) {
    return '禁止篡改 Carlos 门禁 Hook 脚本本身！';
  }
  if (resolved === kimiCfg || resolved === opencodeCfg) {
    return '禁止篡改宿主关键配置文件！';
  }
  if (resolved === fHome || resolved.startsWith(fHome + '/')) {
    return '禁止篡改 Carlos 门禁状态与台账目录（.carlos-flow）！';
  }
  return null;
}

/**
 * 评估工具调用是否允许执行
 * @param {Object} req
 * @param {string} req.tool - 工具名称: Write | Edit | Bash | ...
 * @param {Object} req.input - 工具参数
 * @param {string} req.cwd - 工作目录
 * @param {Object} [req.env] - 环境变量
 * @returns {{ allow: boolean, reason?: string, kind?: string }}
 */
export function evaluateToolCall(req) {
  const { tool, input = {}, cwd = process.cwd(), env = process.env } = req;
  const tName = String(tool || '').toLowerCase();

  // 1. 写类工具 (Write / Edit / editFiles / MultiEdit / apply_patch)
  if (
    tName === 'write' ||
    tName === 'edit' ||
    tName === 'editfiles' ||
    tName === 'multiedit' ||
    tName === 'notebookedit' ||
    tName === 'apply_patch'
  ) {
    const rawPath = input.path || input.filePath || input.file_path || (Array.isArray(input.files) ? input.files[0] : '');
    if (!rawPath) {
      return { allow: false, reason: '未指定目标文件路径，阻断写入。', kind: 'no_path' };
    }
    const absPath = normalizePath(rawPath, cwd);
    if (!absPath) {
      return { allow: false, reason: '目标路径非法或无法解析。', kind: 'invalid_path' };
    }

    const prot = isProtectedPath(absPath, env);
    if (prot) {
      return { allow: false, reason: prot, kind: 'system_protected' };
    }

    const card = findCardScope(absPath, env);
    if (!card) {
      return {
        allow: false,
        reason: `当前工作区尚未开具任务卡，禁止修改文件：${rawPath}！\n请先调用 Carlos 工作流（carlos_task）开卡明确改动范围后再执行修改！`,
        kind: 'no_card'
      };
    }

    if (!scopeCovers(card.scope, card.base, absPath)) {
      return {
        allow: false,
        reason: `文件 ${rawPath} 不在当前任务卡的 scope 授权范围内！\n当前卡片授权范围：[${card.scope.join(', ') || '空'}]。\n禁止越界改动文件！`,
        kind: 'scope_violation'
      };
    }

    return { allow: true };
  }

  // 2. 命令执行类工具 (Bash / Shell)
  if (tName === 'bash' || tName === 'shell') {
    const cmd = String(input.command || input.cmd || '');
    const lowCmd = cmd.split('\\').join('/').toLowerCase();

    // 2.1 高危命令分析
    const classified = classifyShell(cmd, { cwd, env });
    const hardDanger = classified.danger.find(d =>
      ['git_reset_hard', 'git_clean', 'git_discard', 'git_force_push', 'format_disk', 'delete', 'gate_tamper'].includes(d.code)
    );
    if (hardDanger) {
      return {
        allow: false,
        reason: `高危破坏性命令被 Carlos 机械阻断：${hardDanger.why}！\n命令：${cmd}`,
        kind: 'dangerous_shell'
      };
    }

    // 2.2 系统文件保护
    if (
      lowCmd.includes('.carlos-flow') ||
      lowCmd.includes('carlos-flow-kimi-hook') ||
      lowCmd.includes('carlos-flow-judge') ||
      lowCmd.includes('.kimi-code/config.toml') ||
      lowCmd.includes('.config/opencode/opencode.json')
    ) {
      const isModify = /(>|>>|rm\b|del\b|sed\b|tee\b|mv\b|move\b|cp\b|copy\b|python|node\b|pwsh\b|powershell\b)/i.test(cmd);
      if (isModify) {
        return {
          allow: false,
          reason: '严禁通过 Shell 命令修改、删除或篡改 Carlos 门禁状态目录、Hook 脚本或宿主配置文件！',
          kind: 'system_tamper'
        };
      }
    }

    // 2.3 间接写入拦截：常见文件改写工具（sed -i、tee）
    const sedMatch = cmd.match(/\bsed\s+-[^\s]*i[^\s]*\s+(?:.*?\s+)?([^\s;&|]+)$/);
    const teeMatch = cmd.match(/\btee\s+(?:-[^\s]+\s+)*([^\s;&|]+)/);
    const targetFromTool = (sedMatch && sedMatch[1]) || (teeMatch && teeMatch[1]);
    if (targetFromTool) {
      const cleanTarget = targetFromTool.replace(/["']/g, '');
      const absPath = normalizePath(cleanTarget, cwd);
      if (absPath) {
        const prot = isProtectedPath(absPath, env);
        if (prot) return { allow: false, reason: prot, kind: 'system_protected' };

        const card = findCardScope(absPath, env);
        if (!card) {
          return {
            allow: false,
            reason: `检测到命令尝试通过工具直接改写文件 ${cleanTarget}，但当前工作区尚未开具任务卡！\n必须先开卡登记范围后再执行修改！`,
            kind: 'shell_tool_no_card'
          };
        }
        if (!scopeCovers(card.scope, card.base, absPath)) {
          return {
            allow: false,
            reason: `命令尝试改写文件 ${cleanTarget}，但该文件超出当前任务卡 scope 授权范围：[${card.scope.join(', ') || '空'}]！`,
            kind: 'shell_tool_out_of_scope'
          };
        }
      }
    }

    // 2.4 间接重定向写入 (echo x > file)
    const redirectMatch = cmd.match(/(?:>|>>)\s*([^\s;&|<>]+)/);
    if (redirectMatch && redirectMatch[1]) {
      const redirectedPath = redirectMatch[1].replace(/["']/g, '');
      if (redirectedPath !== '/dev/null' && redirectedPath.toLowerCase() !== 'nul') {
        const absPath = normalizePath(redirectedPath, cwd);
        if (absPath) {
          const prot = isProtectedPath(absPath, env);
          if (prot) return { allow: false, reason: prot, kind: 'system_protected' };

          const card = findCardScope(absPath, env);
          if (!card) {
            return {
              allow: false,
              reason: `检测到命令尝试重定向写入文件 ${redirectedPath}，但当前工作区尚未开具任务卡！\n必须先开卡登记范围后再执行写入命令！`,
              kind: 'shell_redirect_no_card'
            };
          }
          if (!scopeCovers(card.scope, card.base, absPath)) {
            return {
              allow: false,
              reason: `命令尝试重定向写入文件 ${redirectedPath}，但该文件超出当前任务卡 scope 授权范围：[${card.scope.join(', ') || '空'}]！`,
              kind: 'shell_redirect_out_of_scope'
            };
          }
        }
      }
    }

    // 2.5 行内脚本写文件拦截 (node -e / python -c)
    if (
      /\b(node|bun)\s+.*-e\s+.*(writeFileSync|appendFileSync|createWriteStream)/.test(cmd) ||
      /\bpython[3]?\s+.*-c\s+.*open\(.*,\s*['"][wa\+]/.test(cmd)
    ) {
      // 传入当前工作区中的探针路径，确保按当前项目严格匹配卡片
      const probePath = path.join(cwd, '.carlos-write-probe');
      const card = findCardScope(probePath, env);
      if (!card) {
        return {
          allow: false,
          reason: '检测到命令通过行内脚本进行文件写入操作，但当前工作区尚未开具任务卡！\n必须先开卡登记范围后再执行写入命令！',
          kind: 'inline_script_write_no_card'
        };
      }
    }

    return { allow: true };
  }

  return { allow: true };
}
