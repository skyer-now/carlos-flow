// 统一跨平台门禁决策核心（纯函数/轻量模块）
// 为 OpenCode, Kimi, Claude Code, Cursor 等宿主提供统一的判断出口
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { normalizePath, pathKey, realKey } from './paths.js';
import { findCardScope, scopeCovers, runsDir } from './card-scope.js';
import { classifyShell } from './shell.js';
import { flowHome } from './home.js';

// 重定向到这些目标不产生文件写入
export const IGNORED_REDIRECT_TARGETS = new Set(['/dev/null', 'nul', '/dev/stdout', '/dev/stderr', '/dev/tty']);

// 命令里出现这些成分时，引号内的内容可能被二次解释执行（bash -c "… > f"、$(…)、eval 等），
// 此时不再信任引号，退回保守模式：命令里任何位置的 > 都当作重定向。
const REEVAL_RE = /\$\(|`|[<>]\(|\b(?:bash|sh|zsh|dash|ksh|fish|eval|exec|cmd(?:\.exe)?|pwsh|powershell(?:\.exe)?|wsl|ssh|xargs|sudo|su|env|nohup|timeout|watch|script|busybox|parallel|find)\b/i;

// 引号语义在不同 shell（bash / cmd / PowerShell）间有分歧的成分：转义引号、ANSI-C 引号 $'…'、
// 注释 #、换行（heredoc / 多行脚本）。出现任意一种就不信任引号。
const AMBIGUOUS_QUOTING_RE = /\\["']|\$'|#|[\r\n]/;

// 读取重定向目标“整个词”：相邻的引号段与普通段拼接（""out.txt → out.txt，"a"b → ab），
// 反斜杠原样保留（Windows 路径）；遇到未加引号的空白或 shell 元字符结束。
function readRedirectWord(s, j) {
  let word = '';
  while (j < s.length) {
    const c = s[j];
    if (c === '"' || c === "'") {
      const end = s.indexOf(c, j + 1);
      if (end === -1) { word += s.slice(j + 1); return [word, s.length]; }
      word += s.slice(j + 1, end);
      j = end + 1;
      continue;
    }
    if (/[\s;&|<>()]/.test(c)) break;
    word += c;
    j++;
  }
  return [word, j];
}

function scanRedirects(s, honorQuotes) {
  const targets = [];
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (honorQuotes) {
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
    }
    if (ch !== '>') continue;
    let j = i + 1;
    if (s[j] === '>' || s[j] === '|') j++;
    if (s[j] === '&') {
      if (/[0-9-]/.test(s[j + 1] || '')) { i = j + 1; continue; }
      j++;
    }
    while (s[j] === ' ' || s[j] === '\t') j++;
    const [word, next] = readRedirectWord(s, j);
    targets.push(word); // 空目标也返回，由调用方按“无法解析”拦截
    i = next - 1;
  }
  return { targets, unbalanced: honorQuotes && quote !== null };
}

/**
 * 提取命令中全部输出重定向的目标文件（可能含空字符串，表示目标无法解析）。
 * - 识别 >、>>、>|、&>、&>>、N>、>&file；跳过文件描述符复制（2>&1、>&2、>&-）。
 * - 只在“简单命令”里信任引号：单/双引号内的 > 是字面字符（如 grep '^[<>]'）。
 * - 命令含二次解释成分（REEVAL_RE）、引号语义有歧义的成分（AMBIGUOUS_QUOTING_RE）
 *   或引号不配对时，不信任引号，命令里任何位置的 > 都当作重定向（保守模式）。
 * @param {string} cmd
 * @returns {string[]}
 */
export function extractRedirectTargets(cmd) {
  const s = String(cmd || '');
  const trustQuotes = !REEVAL_RE.test(s) && !AMBIGUOUS_QUOTING_RE.test(s);
  if (trustQuotes) {
    const r = scanRedirects(s, true);
    if (!r.unbalanced) return r.targets;
  }
  return scanRedirects(s, false).targets;
}

// 系统保护资产：禁止通过任何任务篡改
// 注意：拦截判断必须大小写不敏感（B1），防止 macOS APFS 等大小写不敏感卷上通过大小写变体绕过。
export function isProtectedPath(targetPath, env = process.env) {
  if (!targetPath) return null;
  // 受保护路径一律先折成真实路径再比较：macOS 上 /tmp 与 /private/tmp 是同一目录，
  // 字面比较会让「经别名访问 .carlos-flow / 宿主配置」绕过保护（或反过来误拦）。
  const fHome = realKey(flowHome(env)).replace(/\/$/, '').toLowerCase();
  const kimiCfg = realKey(path.join(os.homedir(), '.kimi-code', 'config.toml')).toLowerCase();
  const opencodeCfg = realKey(path.join(os.homedir(), '.config', 'opencode', 'opencode.json')).toLowerCase();
  const resolved = realKey(targetPath).toLowerCase();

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

function getSessionClaimedRole(req) {
  try {
    const rDir = runsDir(req.env || process.env);
    if (req.sessionId) {
      const f = path.join(rDir, req.sessionId, 'state.json');
      if (fs.existsSync(f)) {
        const st = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (st && st.claimed_role) return st.claimed_role;
      }
      return null; // 指定了 sessionId 时只看本会话，绝不借用其它会话的角色
    }
    for (const name of fs.readdirSync(rDir)) {
      const file = path.join(rDir, name, 'state.json');
      try {
        const st = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (st && st.claimed_role && !st.stale) return st.claimed_role;
      } catch {}
    }
  } catch {}
  return null;
}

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
    const claimedRole = getSessionClaimedRole(req);
    if (claimedRole === 'auditor') {
      return {
        allow: false,
        reason: '审查者（auditor）处于只读审查模式，严禁修改或写入任何工作区文件。',
        kind: 'auditor_write_blocked'
      };
    }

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

    const card = findCardScope(absPath, env, Date.now(), req.sessionId);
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
      [
        'git_reset_hard', 'git_clean', 'git_discard', 'git_force_push',
        'format_disk', 'delete', 'gate_tamper',
        'pkill_pattern', 'chmod_recursive_777', 'chown_recursive'
      ].includes(d.code)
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
      // 仅拦截可能产生修改、写入或删除的行为；只读排障命令（如 grep/cat/head/tail/less/git status/git diff/git show 等）放行
      // 注意：输出重定向到 /dev/null、nul 不属于写入（B4）；2>&1 亦非写入；箭头 => 亦非重定向符号
      const sanitizedForReadonly = cmd
        .replace(/2\s*>\s*&1/g, '')
        .replace(/2\s*>\s*(?:\/dev\/null|nul)\b/gi, '')
        .replace(/(?:[0-2]|&)?>(?:>)?\s*(?:\/dev\/null|nul)\b/gi, '')
        .replace(/=>/g, '==');

      // 拆分子命令段逐段检查（支持 cd ... && git show ... 形式）
      const segs = cmd.split(/(?:;|&&|\|\||\r?\n)/).map(s => s.trim()).filter(Boolean);
      const isEverySegReadonly = segs.length > 0 && segs.every(seg => {
        const cleanSeg = seg.replace(/2\s*>\s*&1/g, '').replace(/(?:[0-2]|&)?>(?:>)?\s*(?:\/dev\/null|nul)\b/gi, '').replace(/=>/g, '==');
        const isReadHead = /^\s*(grep|egrep|fgrep|cat|head|tail|less|more|wc|diff|file|find|cd|ls|dir|echo|git\s+status|git\s+diff|git\s+show|git\s+log)\b/i.test(cleanSeg);
        const hasWriteOp = /(>|>>|\btee\b|\bsed\s+-[^\s]*i)/i.test(cleanSeg);
        return isReadHead && !hasWriteOp;
      });

      const isModify = !isEverySegReadonly && /(>|>>|\brm\b|\bdel\b|\bsed\b|\btee\b|\bmv\b|\bmove\b|\bcp\b|\bcopy\b|\bpython[3]?\b|\bnode\b|\bpwsh\b|\bpowershell\b|\bchmod\b|\bln\b|\btruncate\b|\btouch\b|\bdd\b|\bperl\b|\brsync\b)/i.test(sanitizedForReadonly);
      if (isModify) {
        return {
          allow: false,
          reason: '严禁通过 Shell 命令修改、删除或篡改 Carlos 门禁状态目录、Hook 脚本或宿主配置文件！',
          kind: 'system_tamper'
        };
      }
    }

    // 2.3 间接写入拦截：常见文件改写工具（sed -i、tee、chmod、ln、truncate、touch、dd、perl -i、rsync）
    const sedMatch = cmd.match(/\bsed\s+-[^\s]*i[^\s]*\s+(?:.*?\s+)?([^\s;&|]+)$/);
    const teeMatch = cmd.match(/\btee\s+(?:-[^\s]+\s+)*([^\s;&|]+)/);
    const perlMatch = cmd.match(/\bperl\s+-[^\s]*i[^\s]*\s+(?:.*?\s+)?([^\s;&|]+)$/);
    const touchMatch = cmd.match(/\btouch\s+(?:-[^\s]+\s+)*([^\s;&|]+)/);
    const truncateMatch = cmd.match(/\btruncate\s+(?:-[^\s]+\s+)*([^\s;&|]+)/);
    const chmodMatch = cmd.match(/\bchmod\s+(?:-[^\s]+\s+)*[0-7a-z+=,-]+\s+([^\s;&|]+)/i);
    const lnMatch = cmd.match(/\bln\s+(?:-[^\s]+\s+)*\S+\s+([^\s;&|]+)/);
    const ddMatch = cmd.match(/\bdd\s+.*?\bof=([^\s;&|]+)/i);
    const rsyncMatch = cmd.match(/\brsync\s+(?:-[^\s]+\s+)*.*?\s+([^\s;&|]+)$/);

    const targetFromTool = (sedMatch && sedMatch[1]) ||
      (teeMatch && teeMatch[1]) ||
      (perlMatch && perlMatch[1]) ||
      (touchMatch && touchMatch[1]) ||
      (truncateMatch && truncateMatch[1]) ||
      (chmodMatch && chmodMatch[1]) ||
      (lnMatch && lnMatch[1]) ||
      (ddMatch && ddMatch[1]) ||
      (rsyncMatch && rsyncMatch[1]);
    if (targetFromTool) {
        const claimedRole = getSessionClaimedRole(req);
        if (claimedRole === 'auditor') {
          return {
            allow: false,
            reason: '审查者（auditor）处于只读审查模式，严禁修改或写入任何工作区文件。',
            kind: 'auditor_write_blocked'
          };
        }
      const cleanTarget = targetFromTool.replace(/["']/g, '');
      const absPath = normalizePath(cleanTarget, cwd);
      if (absPath) {
        const prot = isProtectedPath(absPath, env);
        if (prot) return { allow: false, reason: prot, kind: 'system_protected' };

        const card = findCardScope(absPath, env, Date.now(), req.sessionId);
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

    // 2.4 间接重定向写入 (echo x > file)：逐个检查全部重定向目标，不只看第一个
    const strippedHollowCmd = String(cmd || '')
      .replace(/(?:2>&1|2>\s*nul|&>\s*(?:\/dev\/null|nul)|(?:[0-2]|&)?>(?:>)?\s*(?:\/dev\/null|nul))\b/gi, '');
    for (const redirectedPath of extractRedirectTargets(strippedHollowCmd)) {
      if (!IGNORED_REDIRECT_TARGETS.has(redirectedPath.toLowerCase())) {
        const absPath = redirectedPath ? normalizePath(redirectedPath, cwd) : null;
        if (!absPath) {
          return {
            allow: false,
            reason: `命令包含无法解析目标的重定向写入，按 fail-closed 拦截！\n命令：${cmd}`,
            kind: 'shell_redirect_unresolved'
          };
        }
        if (absPath) {
        const claimedRole = getSessionClaimedRole(req);
        if (claimedRole === 'auditor') {
          return {
            allow: false,
            reason: '审查者（auditor）处于只读审查模式，严禁修改或写入任何工作区文件。',
            kind: 'auditor_write_blocked'
          };
        }
          const prot = isProtectedPath(absPath, env);
          if (prot) return { allow: false, reason: prot, kind: 'system_protected' };

          const card = findCardScope(absPath, env, Date.now(), req.sessionId);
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
        const claimedRole = getSessionClaimedRole(req);
        if (claimedRole === 'auditor') {
          return {
            allow: false,
            reason: '审查者（auditor）处于只读审查模式，严禁修改或写入任何工作区文件。',
            kind: 'auditor_write_blocked'
          };
        }

      // 传入当前工作区中的探针路径，确保按当前项目严格匹配卡片
      const probePath = path.join(cwd, '.carlos-write-probe');
      const card = findCardScope(probePath, env, Date.now(), req.sessionId);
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
