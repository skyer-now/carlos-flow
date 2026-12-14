// shell 命令分类（纯函数）。
//
// 目标：只在命令"确有破坏性或对外发布"时给出风险标记，日常命令（ls / npm test /
// 清理自己的临时文件）不打扰。判定口径与现有闸门的危险命令清单保持一致，
// 并补两点以降低误拦：
//   · 删除类命令：目标全部落在 scratch（临时/缓存）路径时视为良性；
//   · 其它风险（git push / reset --hard / clean、格式化、注册表与权限变更、
//     npm publish 等对外发布、管道直通 shell）仍标记，由上层决定"拦一次并要求确认"。
import { normalizePath, classifyPath, gateStateRoots } from './paths.js'

/** 按引号切分成词（轻量，够用于风险判定，不追求完整 shell 语法）。 */
export function shellTokens(segment) {
  const tokens = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(String(segment || '')))) tokens.push(m[1] ?? m[2] ?? m[3])
  return tokens
}

/**
 * 按 ; && || | 与换行切成子命令。
 * 引号里的分隔符不算分隔（否则 `git commit -m "fix; rm old"` 会被误判成删除命令）：
 * 先在同长度的"遮蔽串"里把引号内字符换成占位符，按遮蔽串找切点，再切原串。
 */
function splitSegments(command) {
  const text = String(command || '')
  let masked = ''
  let quote = null
  for (const c of text) {
    if (quote) {
      masked += c === quote ? c : '_'
      if (c === quote) quote = null
    } else {
      if (c === '"' || c === "'") quote = c
      masked += c
    }
  }
  const out = []
  let start = 0
  const re = /;|&&|\|\||\||(?<![>&])&(?![>&])|\r?\n/g
  let m
  while ((m = re.exec(masked))) {
    out.push(text.slice(start, m.index))
    start = m.index + m[0].length
  }
  out.push(text.slice(start))
  return out.map((s) => s.trim()).filter(Boolean)
}

const DELETE_CMDS = new Set(['rm', 'remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir'])
// 命令行开关：-rf / --force / -Recurse，或 Windows 的 /s /q（至多两个字母）。
// 注意不能写成 /^[-/][a-z]/：那样会把 /tmp/foo 这种路径也当成开关吞掉。
const FLAG_TOKEN = /^(-{1,2}[a-z][\w-]*|\/[a-z]{1,2})$/i

function isBenignDelete(tokens, cwd, env) {
  const args = tokens.slice(1).filter((t) => !FLAG_TOKEN.test(t))
  if (args.length === 0) return false
  return args.every((a) => {
    if (/[*?]/.test(a)) return false
    const abs = normalizePath(a, cwd)
    return !!abs && classifyPath(abs, env) === 'scratch'
  })
}

/**
 * 分析 shell 命令。
 * 返回 { danger: [{code, why}], publish: boolean, writes: boolean }。
 * danger 为空表示"无需额外提示"；publish 表示对外发布类动作（也计入 danger）。
 */
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'command', 'nohup', 'time', 'exec', 'call', 'start'])
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'cmd', 'powershell', 'pwsh'])

export function classifyShell(command, opts = {}, depth = 0) {
  const cwd = opts.cwd
  const danger = []
  let publish = false
  const text = String(command || '')
  for (const seg of splitSegments(text)) {
    let tokens = shellTokens(seg)
    // 剥掉 sudo / env FOO=1 / nohup 之类的前缀包装，看真正的命令。
    while (tokens.length && (WRAPPERS.has(tokens[0].toLowerCase()) || /^[A-Za-z_]\w*=/.test(tokens[0]))) tokens = tokens.slice(1)
    if (tokens.length === 0) continue
    // bash -c "…" / cmd /c … / powershell -Command …：把内层命令再分类一遍（限深 3 层）。
    const h0 = tokens[0].toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '')
    if (SHELLS.has(h0) && depth < 3) {
      const k = tokens.findIndex((t, i) => i > 0 && /^(-c|-command|\/c|\/k)$/i.test(t))
      if (k > 0 && tokens[k + 1]) {
        const inner = classifyShell(tokens.slice(k + 1).join(' '), opts, depth + 1)
        danger.push(...inner.danger)
        publish = publish || inner.publish
        continue
      }
    }
    if (h0 === 'find' && tokens.some((t) => t.toLowerCase() === '-delete')) {
      danger.push({ code: 'delete', why: '删除文件或目录' })
      continue
    }
    const head = tokens[0].toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '')
    const rest = tokens.slice(1).map((t) => t.toLowerCase())

    if (DELETE_CMDS.has(head)) {
      // 目标全部落在 scratch（临时/缓存）路径才算良性；通配符、无目标、含非 scratch 目标一律标记。
      if (!isBenignDelete(tokens, cwd, opts.env || process.env)) danger.push({ code: 'delete', why: '删除文件或目录' })
      continue
    }
    if (head === 'git') {
      // 跳过 git 的全局选项（-C dir、-c k=v、--git-dir=…），取真正的子命令。
      let gi = 0
      while (gi < rest.length && rest[gi].startsWith('-')) gi += /^-[Cc]$/.test(rest[gi]) ? 2 : 1
      const sub = rest[gi]
      const rest2 = rest.slice(gi)
      if (sub === 'push') {
        const force = rest2.some((t) => t === '--force' || t === '-f' || t.startsWith('--force-with-lease'))
        danger.push({ code: force ? 'git_force_push' : 'git_push', why: force ? '强制推送（git push --force）' : '远程推送（git push）' })
        publish = true
      } else if (sub === 'reset' && rest2.includes('--hard')) {
        danger.push({ code: 'git_reset_hard', why: '硬重置（git reset --hard）' })
      } else if (sub === 'clean') {
        danger.push({ code: 'git_clean', why: '清理工作区（git clean）' })
      } else if (sub === 'checkout' && rest2[1] === '--') {
        danger.push({ code: 'git_discard', why: '丢弃未提交改动（git checkout --）' })
      }
      continue
    }
    if ((head === 'npm' || head === 'yarn' || head === 'pnpm') && rest[0] === 'publish') {
      danger.push({ code: 'pkg_publish', why: '发布软件包（' + head + ' publish）' })
      publish = true
      continue
    }
    if (head === 'gh' && rest[0] === 'release' && (rest[1] === 'create' || rest[1] === 'delete')) {
      danger.push({ code: 'gh_release', why: '创建或删除 GitHub Release' })
      publish = true
      continue
    }
    if (/^format(-volume)?$/.test(head) && /^[a-z]:?$/i.test(tokens[1] || '')) {
      danger.push({ code: 'format_disk', why: '磁盘格式化' })
      continue
    }
    if (head === 'reg' && rest[0] === 'delete') {
      danger.push({ code: 'reg_delete', why: '删除注册表项' })
      continue
    }
    if (head === 'takeown' || head === 'icacls') {
      danger.push({ code: 'perm_change', why: '系统权限变更' })
    }
    if (head === 'pkill' && rest.includes('-f')) {
      danger.push({ code: 'pkill_pattern', why: '按模式批量终止进程（pkill -f）' })
    }
    if (head === 'chmod' && (rest.includes('-r') || rest.some(r => r.startsWith('-') && r.includes('r'))) && rest.some(r => r === '777' || r === '0777' || r.includes('777'))) {
      danger.push({ code: 'chmod_recursive_777', why: '递归赋予全开放权限（chmod -R 777）' })
    }
    if (head === 'chown' && (rest.includes('-r') || rest.some(r => r.startsWith('-') && r.includes('r')))) {
      danger.push({ code: 'chown_recursive', why: '递归变更所有者（chown -R）' })
    }
  }
  if (/(curl|wget|invoke-webrequest|iwr)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh|powershell|pwsh|iex|invoke-expression)\b/i.test(text)) {
    danger.push({ code: 'pipe_to_shell', why: '下载内容直通 shell 执行' })
  }

  // 是否可能改文件（只用于账本计数；无法逐文件核对，所以不据此拦截）。
  // 注意：去除 2>&1 等重定向后，单独的 > 才算输出重定向。命令匹配须加单词边界 \b，避免 platform/model/used 误伤。
  const sanitizedForWrites = text
    .replace(/2\s*>\s*&1/g, '')
    .replace(/(?:[0-2]|&)?>(?:>)?\s*(?:\/dev\/null|nul)\b/gi, '')
    .replace(/=>/g, '==')
  const writes =
    /(^|[^0-9&>])>{1,2}\s*[^\s&>|]/.test(sanitizedForWrites) ||
    /\b(tee|sed\s+-[^\s]*i|set-content|add-content|out-file|new-item|mkdir|md|mv|move|cp|copy|ren|rename)\b/i.test(text) ||
    /\b(npm|yarn|pnpm)\s+(i|install|uninstall|add|remove)\b/i.test(text) ||
    /\bgit\s+(apply|checkout|restore|commit|merge|rebase|stash|pull|cherry-pick)\b/i.test(text)

  // 门禁状态目录（授权台账、确认码、判定配置）：命令里涉及它且会写入或执行脚本时，必须用户确认。
  // 只读查看（cat / type / ls / git diff / git show）不拦，避免误伤日常排查。
  if (depth === 0) {
    const lowText = text.replace(/\\/g, '/').toLowerCase()
    const touchesGate = lowText.includes('.carlos-flow') || lowText.includes('user-grants') ||
      // 这里比对的是整条命令文本（不是规范化路径），两边都降为小写再查，
      // 否则 POSIX 上根保留原大小写会漏判「命令里写到了状态目录」。
      gateStateRoots(opts.env || process.env).some((r) => r && lowText.includes(r.toLowerCase()))
    const scripted = /\b(node|bun|deno|python3?|py|pwsh|powershell|perl|ruby)\b/i.test(text)
    const internals = /\b(recordVerifiedTurn|recordGrant|activateBypass|redeemFromUserText)\b/.test(text)
    const deletes = /(^|[\s;&|(])(rm|del|erase|rd|rmdir|remove-item|ri)(\s|$)/i.test(text)
    if ((touchesGate && (writes || scripted || deletes || danger.length)) || internals) {
      danger.push({ code: 'gate_tamper', why: '改写 Carlos 门禁状态（授权台账、确认码或判定配置）' })
    }
  }
  return { danger, publish, writes }
}
