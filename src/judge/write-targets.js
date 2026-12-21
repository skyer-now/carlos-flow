// 写前范围证明：只接受已识别的简单命令语法，不把任意程序假称为只读。
import fs from 'node:fs'
import path from 'node:path'
import { normalizePath, realKey } from './paths.js'

const DEVICES = new Set(['/dev/null', 'nul', '/dev/stdout', '/dev/stderr', '/dev/tty'])
const READ_HEADS = new Set(['cat', 'type', 'head', 'tail', 'less', 'more', 'wc', 'diff', 'file', 'ls', 'dir', 'pwd', 'echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'stat', 'readlink', 'which', 'where', 'whoami', 'uname', 'date', 'true', 'false', 'test', 'get-content', 'get-childitem', 'get-location',
  // 只把结果写到标准输出的查看/统计命令；可写文件的选项在 readHeadWrites 里逐个拒绝。
  'du', 'df', 'cut', 'tr', 'basename', 'dirname', 'realpath', 'nl', 'sort', 'uniq', 'tree', 'sha256sum', 'sha1sum', 'md5sum',
])

// git 格式串里的 %G 系列（含 %+G、%-G、% G 修饰写法）会调用签名校验程序。
const SIGNATURE_FORMAT = /%[-+ ]*G/
const signatureFormat = (a) => /^--(?:format|pretty)=/.test(a) && SIGNATURE_FORMAT.test(a)
// 不含 % 的格式值只认 git 内置格式名：其余名字可能是仓库配置 pretty.<别名>，内容无法在执行前看到。
const BUILTIN_PRETTY = new Set(['oneline', 'short', 'medium', 'full', 'fuller', 'reference', 'email', 'raw', 'mboxrd'])
const knownFormatValue = (a) => {
  const value = a.slice(a.indexOf('=') + 1).replace(/^t?format:/, '')
  return value.includes('%') || BUILTIN_PRETTY.has(value)
}

// git log 只带这些选项时不产生差异输出，因而不会触发外部 diff / textconv。
const SAFE_LOG_FLAGS = new Set(['--oneline', '--graph', '--all', '--reverse', '--decorate', '--no-decorate', '--abbrev-commit', '--no-abbrev-commit',
  '--no-merges', '--merges', '--first-parent', '--name-only', '--name-status', '--no-ext-diff', '--no-textconv', '--no-color', '--no-show-signature',
  '--date-order', '--topo-order', '--author-date-order', '--branches', '--tags', '--remotes', '--relative-date', '--left-right', '--boundary',
  '--max-count', '--skip', '--since', '--after', '--until', '--before', '--author', '--committer', '--grep', '-n',
])
function safeLogOption(a) {
  if (SAFE_LOG_FLAGS.has(a) || /^-\d+$/.test(a) || /^-n\d+$/.test(a)) return true
  if (/^--(?:max-count|skip|since|after|until|before|author|committer|grep|date|decorate|abbrev)=/.test(a)) return true
  return /^--(?:format|pretty)=/.test(a) && !signatureFormat(a) && knownFormatValue(a)
}
const GIT_BRANCH_LIST = new Set(['-v', '-vv', '--verbose', '-a', '--all', '-r', '--remotes', '--list', '-l', '--show-current', '--no-color', '--color=never'])

// git tag 只允许无参数列出，或带 -l/--list 时附加匹配模式。
function readOnlyTag(rest) {
  if (!rest.length) return true
  const listFlag = (a) => a === '-l' || a === '--list'
  return rest.some(listFlag) && rest.every((a) => listFlag(a) || !a.startsWith('-'))
}

// git 只读子命令：全局选项只剥离 -C <字面路径> 与 --no-pager/-P；-c 等可注入配置执行程序的选项一律未知。
function readOnlyGit(args) {
  if (args.length === 1 && /^(?:--version|--help)$/.test(args[0])) return true
  let g = args
  while (g.length && g[0].startsWith('-')) {
    if (g[0] === '-C' && literalTarget(g[1] || '')) { g = g.slice(2); continue }
    if (g[0] === '--no-pager' || g[0] === '-P') { g = g.slice(1); continue }
    return false
  }
  if (!g.length) return false
  const sub = g[0], rest = g.slice(1)
  const end = rest.indexOf('--')
  const options = (end < 0 ? rest : rest.slice(0, end)).filter(a => a.startsWith('-'))
  if (options.some(a => /^(?:--ext-diff|--textconv|--output(?:=|$)|--show-signature)/.test(a) || signatureFormat(a) || (/^--(?:format|pretty)=/.test(a) && !knownFormatValue(a)))) return false
  // 差异输出可能隐式执行外部 diff/textconv：show/diff 必须在路径分隔符前明确禁用两者。
  const noExternal = options.includes('--no-ext-diff') && options.includes('--no-textconv')
  if (['status', 'ls-files', 'rev-parse', 'merge-base'].includes(sub)) return true
  if (sub === 'show' || sub === 'diff') return noExternal
  if (sub === 'log') return noExternal || options.every(safeLogOption)
  if (sub === 'branch') return rest.every(a => GIT_BRANCH_LIST.has(a))
  if (sub === 'tag') return readOnlyTag(rest)
  if (sub === 'remote') return rest.every(a => a === '-v' || a === '--verbose')
  if (sub === 'worktree' || sub === 'stash') return rest.length === 1 && rest[0] === 'list'
  return false
}

// sort 的长选项按完整名放行：GNU 接受唯一前缀缩写（--out、--temp、--compress-prog），只认全名才能证明不写文件、不执行程序。
const SORT_LONG_SAFE = new Set(['--reverse', '--numeric-sort', '--general-numeric-sort', '--human-numeric-sort', '--month-sort', '--version-sort',
  '--ignore-case', '--ignore-leading-blanks', '--dictionary-order', '--ignore-nonprinting', '--unique', '--stable', '--zero-terminated',
  '--check', '--merge', '--random-sort',
])
const SORT_LONG_VALUE = /^--(?:key|field-separator|buffer-size|parallel)=/
// Windows 的 sort.exe 用 /O[UTPUT]、/T[EMPORARY] 写输出文件与临时目录，接受任意前缀缩写，也可能把路径紧贴在开关后。
// 以 /o、/t 开头的参数一律视为开关（含紧贴的带斜杠路径，如 /oC:/x/out.txt）；只放过常见的 /tmp/ 读路径，
// /opt/... 等其他以 o、t 开头的根目录路径按保守口径拒绝。
const WINDOWS_SORT_WRITE_SWITCH = /^\/[ot]/i
const POSIX_TMP_PATH = /^\/tmp\//

// 选项结束标记之后的参数都按操作数计；单独的 - 代表标准输入，也是操作数。
function operandCount(args) {
  let count = 0, end = false
  for (const a of args) {
    if (!end && a === '--') { end = true; continue }
    if (end || a === '-' || !a.startsWith('-')) count++
  }
  return count
}

// 查看/统计命令中会写文件或执行程序的形式：sort -o/-T/长选项缩写/Windows 开关、uniq 第二个操作数（输出文件）、tree -o/-R。
function readHeadWrites(head, args) {
  if (head === 'sort') {
    let end = false
    for (const a of args) {
      // sort.exe 不认 --，Windows 开关在任何位置都要拒绝。
      if (WINDOWS_SORT_WRITE_SWITCH.test(a) && !POSIX_TMP_PATH.test(a)) return true
      if (!end && a === '--') { end = true; continue }
      if (end) continue
      if (a.startsWith('--')) { if (!SORT_LONG_SAFE.has(a) && !SORT_LONG_VALUE.test(a)) return true; continue }
      if (a.startsWith('-') && a !== '-' && /[oOT]/.test(a.slice(1))) return true
    }
    return false
  }
  if (head === 'uniq') return operandCount(args) > 1
  if (head === 'tree') return args.some(a => /^-[^-]*[oR]/.test(a))
  return false
}

// 相邻引号段属于同一个词；保留 Windows 反斜杠，不猜测未知 shell 的展开结果。
function lex(command) {
  const segments = [[]], separators = []
  let word = '', active = false, quote = null, unknown = false
  const push = () => { if (active) segments.at(-1).push(word); word = ''; active = false }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      if (c === quote) quote = null
      else {
        if (quote === '"' && (c === '$' || c === '`')) unknown = true
        // cmd 不把单引号当引号；其中控制操作符不能假称跨平台只读。
        if (process.platform === 'win32' && quote === "'" && /[;&|\r\n]/.test(c)) unknown = true
        if (c === '\\' && command[i + 1] === quote) { unknown = true; word += command[++i] }
        else word += c
      }
      continue
    }
    if (c === '"' || c === "'") { quote = c; active = true; continue }
    if (c === '\n' || c === '\r') { push(); segments.push([]); separators.push('newline'); continue }
    if (/\s/.test(c)) { push(); continue }
    if (c === ';' || c === '|' || (c === '&' && command[i + 1] !== '>')) {
      push()
      const separator = command[i + 1] === c ? c + command[++i] : c
      separators.push(separator)
      segments.push([])
      continue
    }
    if (c === '>' || c === '<' || (c === '&' && command[i + 1] === '>')) {
      if (c !== '&' && /^\d+$/.test(word)) { word = ''; active = false }
      else push()
      let op = c
      if (c === '&') op += command[++i]
      if (command[i + 1] === '>' || command[i + 1] === '|' || command[i + 1] === '&' || command[i + 1] === '<') op += command[++i]
      segments.at(-1).push({ redirect: op })
      continue
    }
    if (c === '$' || c === '`' || c === '(' || c === ')' || c === '#' || c === '^' || c === '%' || c === '!') unknown = true
    // POSIX 的转义词可能与 Windows 路径歧义；只有已识别的目标才继续证明。
    if (c === '\\' && /[\s"';&|<>]/.test(command[i + 1] || '')) unknown = true
    word += c; active = true
  }
  push()
  return { segments, separators, unknown: unknown || quote !== null }
}

function literalTarget(value) {
  return typeof value === 'string' && !!value.trim() && !/[\0*?$`{}\[\]\r\n]/.test(value) && !value.startsWith('~') && !value.split(/[\\/]/).includes('..')
}

// 只证明整段符合限定语法的行内脚本；字面路径也要过同一 scope，变量/调用表达式不猜。
function inlineScript(head, code) {
  const targets = []
  const str = `(?:"[^"\\\\\r\n]*"|'[^'\\\\\r\n]*')`
  if (head === 'node' || head === 'bun') {
    const text = code.trim().replace(/;\s*$/, '')
    if (new RegExp(`^(?:console\\.(?:log|error)\\(${str}\\)|process\\.(?:exit\\([0-9]*\\)|stdout\\.write\\(${str}\\)))$`).test(text)) return { targets, unknown: false }
    let rest = text.replace(/^const\s+fs\s*=\s*require\(['"](?:node:)?fs['"]\)\s*;\s*/, '')
    const call = new RegExp(`^(?:fs|require\\(['"](?:node:)?fs['"]\\))\\.(writeFileSync|appendFileSync|createWriteStream|truncateSync|unlinkSync|renameSync|copyFileSync)\\(\\s*(${str})(?:\\s*,\\s*(${str}|[0-9]+))?(?:\\s*,\\s*(${str}))?\\s*\\)\\s*(?:;\\s*|$)`)
    while (rest) {
      const m = call.exec(rest)
      if (!m) return { targets, unknown: true }
      // fs 别名必须由本段常量声明绑定，不能借用任意外部变量。
      if (m[0].startsWith('fs.') && !/^const\s+fs\s*=\s*require\(['"](?:node:)?fs['"]\)\s*;/.test(text)) return { targets, unknown: true }
      targets.push(m[2].slice(1, -1))
      // 任意行内 rename 可能移动相对链接并改变后续拓扑，不能以执行前快照证明。
      if (m[1] === 'renameSync') return { targets, unknown: true }
      if (m[1] === 'copyFileSync') {
        if (!m[3] || !/^['"]/.test(m[3])) return { targets, unknown: true }
        if (m[1] === 'renameSync') targets.push(m[3].slice(1, -1))
        else { targets.pop(); targets.push(m[3].slice(1, -1)) }
      }
      rest = rest.slice(m[0].length)
    }
    return { targets, unknown: !targets.length }
  }
  if (/^python(?:3(?:\.\d+)?)?$/.test(head)) {
    if (new RegExp(`^print\\(${str}\\)\\s*;?$`).test(code.trim())) return { targets, unknown: false }
    const call = new RegExp(`^open\\(\\s*(${str})\\s*,\\s*(?:"[wax]"|'[wax]')\\s*\\)\\.write\\(\\s*${str}\\s*\\)\\s*;?$`)
    const m = call.exec(code.trim())
    if (m) return { targets: [m[1].slice(1, -1)], unknown: false }
  }
  return { targets, unknown: true }
}

// 仅证明简单替换或打印表达式；sed 的 w/W/e、副作用分号及转义一律不猜。
function safeSedExpression(expression) {
  if (typeof expression !== 'string' || /[;\\\r\n]/.test(expression)) return false
  if (/^(?:\d+(?:,\d+)?)?[pd]$/.test(expression)) return true
  if (!/^s[/|:]/.test(expression)) return false
  const parts = expression.split(expression[1])
  return parts.length === 4 && parts[0] === 's' && /^[gIp0-9]*$/.test(parts[3])
}

// 选项必须显式识别；未知选项可能改变目标语义，因此不吞掉后面的路径。
function operands(args, { flags = [], values = [], short = '', target = false } = {}) {
  const out = [], destinations = []
  let unknown = false, end = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!end && a === '--') { end = true; continue }
    if (!end && a.startsWith('-') && a !== '-') {
      if (target && (a === '-t' || a === '--target-directory')) { if (!args[i + 1]) unknown = true; else destinations.push(args[++i]); continue }
      if (target && a.startsWith('--target-directory=')) { destinations.push(a.slice(a.indexOf('=') + 1)); continue }
      if (flags.includes(a) || (short && new RegExp(`^-[${short}]+$`).test(a))) continue
      const eq = a.indexOf('=')
      if (values.includes(eq > 0 ? a.slice(0, eq) : a)) { if (eq < 0 && !args[++i]) unknown = true; continue }
      // sed/perl 的 -i 后缀会生成备份，不能忽略这个额外目标。
      unknown = true; continue
    }
    out.push(a)
  }
  return { out, destinations, unknown }
}

export function collectShellWriteTargets(command, cwd, depth = 0) {
  const parsed = lex(String(command || ''))
  const targets = []
  let unknown = parsed.unknown, current = cwd, changedCwd = false
  const add = (value, op = 'write') => {
    if (DEVICES.has(String(value).toLowerCase())) return
    if (!literalTarget(value)) { unknown = true; return }
    const abs = normalizePath(value, current)
    if (!abs) unknown = true
    else targets.push({ path: abs, op })
  }
  for (const segment of parsed.segments) {
    const tokens = []
    for (let i = 0; i < segment.length; i++) {
      const token = segment[i]
      if (typeof token === 'string') { tokens.push(token); continue }
      const dest = segment[++i]
      if (typeof dest !== 'string') { unknown = true; continue }
      if (token.redirect.includes('<')) { if (token.redirect !== '<') unknown = true; continue }
      if (token.redirect.endsWith('&') && /^[0-9-]+$/.test(dest)) continue
      add(dest, 'redirect')
    }
    if (!tokens.length) continue
    // 只剥离不会改变工作目录/解释语义的有限包装；环境变量赋值不能证明 PATH 未变化。
    while (tokens[0] === 'command' || (tokens[0] === 'exec' && tokens.length > 1)) tokens.shift()
    if (!tokens.length) { unknown = true; continue }
    // 任意路径下同名 ls/node 可能是用户程序，不能靠 basename 假称只读。
    if (/[\\/]/.test(tokens[0])) unknown = true
    const head = path.basename(tokens[0]).toLowerCase().replace(/\.exe$/, '')
    const args = tokens.slice(1)
    if (head === 'cd') {
      changedCwd = true
      if (args.length !== 1 || !literalTarget(args[0])) unknown = true
      else current = normalizePath(args[0], current)
      continue
    }
    if (READ_HEADS.has(head)) {
      if ((head === 'rg' && args.some(a => /^--pre(?:=|$)/.test(a))) || args.some(a => /^--(?:output|files-from)(?:=|$)/.test(a)) || (head === 'file' && args.some(a => /^--compile(?:=|$)/.test(a) || /^-[^-]*C/.test(a))) || (head === 'date' && args.some(a => /^(?:-s|--set)(?:=|$)/.test(a))) || readHeadWrites(head, args)) unknown = true
      continue
    }
    if (head === 'find') { if (args.some(a => /^(?:-exec|-execdir|-ok|-okdir|-delete|-fprint|-fprint0|-fprintf|-fls)$/.test(a))) unknown = true; continue }
    if (head === 'git') {
      if (!readOnlyGit(args)) unknown = true
      continue
    }
    if (['npm', 'pnpm', 'yarn', 'node', 'bun', 'python', 'python3', 'cmd', 'exec'].includes(head) && (args.length === 1 && /^(?:--version|-v|--help)$/.test(args[0]) || !args.length && (head === 'cmd' || head === 'exec'))) continue
    if (['node', 'bun'].includes(head) || /^python(?:3(?:\.\d+)?)?$/.test(head)) {
      if (args.length === 2 && /^(?:-e|--eval|-c)$/.test(args[0])) {
        const result = inlineScript(head, args[1])
        result.targets.forEach(v => add(v))
        unknown ||= result.unknown
      } else unknown = true
      continue
    }
    if (['bash', 'sh', 'zsh', 'dash', 'ksh', 'cmd'].includes(head)) {
      if (depth < 3 && args.length === 2 && /^(?:-c|\/c)$/i.test(args[0])) {
        const result = collectShellWriteTargets(args[1], current, depth + 1)
        targets.push(...result.targets); unknown ||= result.unknown
      } else unknown = true
      continue
    }
    if (['touch', 'tee', 'truncate', 'chmod', 'chown'].includes(head)) {
      const opts = head === 'touch' ? { short: 'acmh', flags: ['--no-create'], values: ['-t', '-d', '-r', '--date', '--reference'] }
        : head === 'tee' ? { short: 'ai', flags: ['--append', '--ignore-interrupts'] }
          : head === 'truncate' ? { short: 'co', values: ['-s', '--size', '-r', '--reference'] }
            : { short: 'vfc', flags: ['--verbose', '--changes', '--silent', '--quiet'], values: ['--reference'] }
      const p = operands(args, opts)
      if ((head === 'chmod' || head === 'chown') && !args.some(a => a === '--reference' || a.startsWith('--reference='))) p.out.shift()
      p.out.forEach(v => add(v)); unknown ||= p.unknown || !p.out.length
      continue
    }
    if (head === 'sed' || head === 'perl') {
      const inplace = args.some(a => /^-.*i|^--in-place/.test(a))
      if (!inplace) {
        if (head !== 'sed') { unknown = true; continue }
        const p = operands(args, { flags: ['-n', '-E', '-r'], values: ['-e', '--expression'] })
        const expressions = args.flatMap((a, i) => a === '-e' || a === '--expression' ? [args[i + 1]] : a.startsWith('--expression=') ? [a.slice(13)] : [])
        if (!expressions.length) expressions.push(p.out.shift())
        unknown ||= p.unknown || !expressions.every(safeSedExpression)
        continue
      }
      let p
      if (head === 'sed') {
        p = operands(args, { flags: ['-i', '--in-place', '-n', '-E', '-r'], values: ['-e', '--expression'] })
        const expressions = args.flatMap((a, i) => a === '-e' || a === '--expression' ? [args[i + 1]] : a.startsWith('--expression=') ? [a.slice(13)] : [])
        if (!expressions.length) expressions.push(p.out.shift())
        // 仅支持无额外文件/执行副作用的替换表达式；备份后缀和 -f 均保守拒绝。
        if (!expressions.every(safeSedExpression)) p.unknown = true
      } else { p = operands(args, { flags: ['-i', '-pi', '-ip'], values: ['-e'] }); p.unknown = true }
      p.out.forEach(v => add(v)); unknown ||= p.unknown || !p.out.length
      continue
    }
    if (['cp', 'mv', 'install', 'ln', 'rsync'].includes(head)) {
      const p = operands(args, { target: head !== 'rsync', short: head === 'rsync' ? 'avzqcrlptgoDH' : head === 'install' ? 'Dvp' : head === 'ln' ? 'sfvnT' : 'fvnpT', flags: ['--no-target-directory', '--verbose', '--force', '--no-clobber'], values: head === 'install' ? ['-m', '-o', '-g', '--mode', '--owner', '--group'] : [] })
      const dest = p.destinations.length ? p.destinations[0] : p.out.pop()
      const sources = p.out
      // 拼接目录目标前先检查原始路径，不能让 path.join 折掉链接后的 ..。
      if (!literalTarget(dest)) p.unknown = true
      if (p.destinations.length > 1 || !dest || !sources.length) p.unknown = true
      // 递归复制、远端 rsync、备份/删除选项、安装目录模式均不在可证明子集内。
      if (head === 'rsync' && [...sources, dest || ''].some(v => v.includes(':'))) p.unknown = true
      // install -D 可能创建任意祖先目录；按精确文件工具处理更可证明。
      if (head === 'install' && args.some(a => /^-[^-]*D/.test(a))) p.unknown = true
      let dir = p.destinations.length > 0 || /[\\/]$/.test(dest || '')
      try { dir ||= fs.statSync(normalizePath(dest, current)).isDirectory() } catch { /* 新文件按精确落点核对 */ }
      if (sources.length > 1 && !dir) p.unknown = true
      for (const source of sources) {
        if (!literalTarget(source)) { p.unknown = true; continue }
        const target = dest && (dir ? path.join(dest, path.basename(source)) : dest)
        // 符号链接的相对源从链接父目录解析；硬链接源仍从当前工作目录解析。
        const symbolic = head === 'ln' && args.some(a => /^-[^-]*s/.test(a))
        const linkParent = symbolic && target ? realKey(path.dirname(normalizePath(target, current))) : ''
        const linkSource = symbolic ? linkParent ? normalizePath(source, linkParent) : null : source
        let sourceDir = false
        try { sourceDir = fs.statSync(normalizePath(linkSource, current)).isDirectory() } catch { /* 不执行不存在源 */ }
        if (sourceDir) p.unknown = true
        if (head === 'mv') add(source, 'move-source')
        if (head === 'ln') add(linkSource, 'link-source')
        if (target) add(target, head === 'mv' ? 'move' : head === 'rsync' ? 'topology-copy' : 'write')
      }
      unknown ||= p.unknown
      continue
    }
    if (head === 'dd') {
      const outputs = args.filter(a => a.startsWith('of='))
      outputs.forEach(v => add(v.slice(3)))
      unknown ||= outputs.length !== 1 || args.some(a => !/^(?:if|of|bs|ibs|obs|count|skip|seek|conv|iflag|oflag|status)=/.test(a))
      continue
    }
    // npm test / node script.js 等脚本不由正则证明无写，使用受控验证入口。
    unknown = true
  }
  // ln/mv 改变路径拓扑，后续段不能沿用执行前快照；未模拟拓扑时拒绝复合命令（含嵌套 shell）。
  if (targets.some(t => t.op === 'link-source' || t.op === 'move-source' || t.op === 'topology-copy') && (parsed.segments.filter(s => s.length).length > 1 || targets.some(t => t.op === 'redirect'))) unknown = true
  // cd 在管道/后台中不改变父 shell；失败后仍执行的分号/或链也不能据此猜测 cwd。
  if (changedCwd && targets.length && parsed.separators.some(s => s !== '&&')) unknown = true
  return { targets, unknown }
}
