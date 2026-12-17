// 路径与工具分类（纯函数、零副作用）。
//
// 解决的现实问题（来自近 14 天真实使用数据）：
//   1. patch 工具的入参只有 patchText、没有 filePath——只读 filePath 的闸门会把
//      所有 patch 一律判成"无法确定目标文件"而误拦；这里直接解析补丁头里的路径；
//   2. 写到 Temp / 缓存 / node_modules 这类 scratch 路径不该被当成"要审的改动"；
//   3. 现有 isSensitive 把 package.json、锁文件、Dockerfile 等"高影响配置"也算敏感，
//      是给任务卡 scope 确认用的；拿它直接当"拦一下"的依据会让日常改 package.json 也被拦。
//      所以这里分两级：凭证类（才会触发减速带）与高影响配置类（只计入回合末检查）。
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isSensitive, isMetadata } from '../protocol.js'
import { flowHome } from './home.js'

export const WRITE_TOOLS = new Set(['write', 'edit', 'editfiles', 'patch', 'apply_patch', 'multiedit', 'notebookedit'])
export const SHELL_TOOLS = new Set(['shell', 'bash'])
const READ_TOOLS = new Set([
  'read', 'grep', 'glob', 'list', 'ls', 'lsp', 'webfetch', 'websearch', 'skill',
  'question', 'todo', 'todowrite', 'todoread', 'invalid', 'plan', 'subagent', 'task',
])

/** 工具大类：write / shell / code（代码模式 execute）/ read / other。 */
export function toolClass(name) {
  const n = String(name || '').toLowerCase()
  if (WRITE_TOOLS.has(n)) return 'write'
  if (SHELL_TOOLS.has(n)) return 'shell'
  if (n === 'execute') return 'code'
  if (READ_TOOLS.has(n)) return 'read'
  return 'other'
}

/**
 * 解析 patch 文本里的目标文件。
 * 主格式（OpenCode 的 apply_patch）：
 *   *** Add File: x / *** Update File: x / *** Delete File: x / *** Move to: y
 * 兜底格式（统一 diff）：同时核对旧路径与新路径，删除和移动源不能漏检。
 */
export function parsePatchPaths(patchText) {
  const out = []
  if (typeof patchText !== 'string' || !patchText) return out
  for (const line of patchText.split(/\r?\n/)) {
    let m = /^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line)
    if (m) {
      out.push({ op: m[1].toLowerCase(), path: m[2] })
      continue
    }
    m = /^\*\*\* Move to:\s*(.+?)\s*$/.exec(line)
    if (m) out.push({ op: 'move', path: m[1] })
  }
  // 混合格式也逐头核对，不能因前面有一个合法头就忽略后面的目标。
  for (const line of patchText.split(/\r?\n/)) {
    const m = /^(---|\+\+\+) (?:[ab]\/)?(.+?)\s*$/.exec(line)
    if (m && m[2] !== '/dev/null') out.push({ op: 'update', path: m[2].split('\t')[0] })
  }
  const seen = new Set()
  return out.filter((entry) => {
    const key = entry.op + ':' + entry.path
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** 归一化成正斜杠绝对路径；相对路径按 baseDir（缺省当前目录）解析。
 * 注意：只有在 Windows 平台下才使用 win32 语义并将反斜杠替换为正斜杠（B6）。
 * POSIX 平台（linux/darwin）下反斜杠是普通合法文件名字符，随意替换会导致 a\b 变成 a/b 造成越界误判或安全漏洞。
 */
export function normalizePath(p, baseDir) {
  if (typeof p !== 'string' || !p.trim()) return null
  let s = p.trim()
  if (s.startsWith('file://')) {
    try { s = fileURLToPath(s) } catch { /* 保持原样 */ }
  }
  const isWin = process.platform === 'win32'
  if (isWin) {
    const abs = path.win32.isAbsolute(s) ? path.win32.normalize(s) : path.win32.resolve(baseDir || process.cwd(), s)
    return abs.replace(/\\/g, '/')
  }
  const abs = path.posix.isAbsolute(s) ? path.posix.normalize(s) : path.posix.resolve(baseDir || process.cwd(), s)
  return abs
}

/** 路径比较用的键：Windows 下大小写不敏感。 */
export function pathKey(p) {
  const s = String(p || '')
  return process.platform === 'win32' ? s.replace(/\\/g, '/').toLowerCase() : s
}

/**
 * 折成真实物理路径再取比较键。
 *
 * macOS 上 /tmp 是指向 /private/tmp 的符号链接：宿主上报的 cwd 可能是
 * /private/tmp/proj，而开卡时用的是 /tmp/proj（或反过来）。两者字面不相等，
 * 结果就是「明明开了卡却被判定为尚未开具任务卡」的误拦（2026-12 真机实测）。
 * 文件还不存在时递归解析父目录及悬空链接的目标；无法确认或预算耗尽返回空键，不能字面放行。
 */
export function realKey(p) {
  // 点点路径与符号链接拓扑组合无法用先词法折叠证明，保守拒绝。
  if (typeof p === 'string' && p.split(/[\\/]/).includes('..')) return ''
  const n = normalizePath(p)
  if (!n) return ''
  let steps = 256, links = 40
  const resolve = (cur) => {
    if (--steps < 0) return ''
    try { return fs.realpathSync.native(cur) } catch (e) {
      // 只有不存在才能继续解析；权限、循环及非目录错误均不能冒充新文件。
      if (e.code !== 'ENOENT') return ''
    }
    let stat
    try { stat = fs.lstatSync(cur) } catch (e) {
      if (e.code !== 'ENOENT') return ''
    }
    if (stat) {
      if (!stat.isSymbolicLink() || --links < 0) return ''
      // junction 的 readlink 也返回目标；相对目标从真实父目录解析，读取失败不能字面回退。
      try {
        const target = fs.readlinkSync(cur)
        // 只允许从已物理解引用的父目录逐个上溯前导 ..；路径中段 .. 可能跨另一个链接，拒绝猜测。
        const segments = target.split(/[\\/]/).filter(Boolean)
        if (path.isAbsolute(target)) return segments.includes('..') ? '' : resolve(target)
        let parent = resolve(path.dirname(cur))
        while (segments[0] === '..') { if (!parent) return ''; parent = path.dirname(parent); segments.shift() }
        if (segments.includes('..')) return ''
        return parent ? resolve(path.join(parent, ...segments)) : ''
      } catch { return '' }
    }
    const parent = path.dirname(cur)
    if (parent === cur) return ''
    const real = resolve(parent)
    return real ? path.join(real, path.basename(cur)) : ''
  }
  return pathKey(resolve(n))
}

/**
 * 从写类工具的入参里取出目标文件。
 * 返回 { targets: [{path, op}], unknown }：unknown=true 表示写类工具却没解析出任何路径
 * 写前门禁必须拒绝 unknown；账本调用方可据此记录解析缺口。
 */
export function extractWriteTargets(tool, input, baseDir) {
  const t = String(tool || '').toLowerCase()
  if (!WRITE_TOOLS.has(t)) return { targets: [], unknown: false }
  const inp = input && typeof input === 'object' ? input : {}
  const raw = []
  let unresolved = !input || typeof input !== 'object' || Array.isArray(input)
  const collect = (value) => {
    if (typeof value === 'string') { raw.push({ op: t === 'write' ? 'write' : 'update', path: value }); return }
    if (!value || typeof value !== 'object' || Array.isArray(value)) { unresolved = true; return }
    let found = false, directPath = false
    for (const key of ['path', 'filePath', 'file_path', 'file', 'notebook_path']) {
      if (key in value) { found = true; directPath = true; collect(value[key]) }
    }
    for (const key of ['files', 'edits']) {
      if (!(key in value)) continue
      // 单文件 edits 是替换列表，不含路径；多文件 edits 每项必须有目标。
      if (key === 'edits' && directPath && Array.isArray(value[key])) {
        // 常规单文件替换没有路径；一旦夹带多文件项，其目标仍须全部核对。
        value[key].filter(x => x && typeof x === 'object' && ['path', 'filePath', 'file_path', 'file', 'notebook_path', 'files'].some(k => k in x)).forEach(collect)
        continue
      }
      found = true
      if (!Array.isArray(value[key]) || !value[key].length) unresolved = true
      else value[key].forEach(collect)
    }
    if (!found) unresolved = true
  }
  if (t === 'patch' || t === 'apply_patch') {
    const patches = typeof input === 'string' ? [input] : ['patchText', 'patch', 'input'].filter(key => key in inp).map(key => inp[key])
    unresolved = false
    for (const patch of patches) {
      raw.push(...parsePatchPaths(patch))
      // 有损坏的补丁头时，不能只授权解析成功的那一部分。
      if (typeof patch !== 'string' || patch.split(/\r?\n/).some(line => /^\*\*\* (?:Add|Update|Delete) File:|^\*\*\* Move to:|^(?:---|\+\+\+) /.test(line) && !parsePatchPaths(line).length && !/^(?:---|\+\+\+) \/dev\/null\s*$/.test(line))) unresolved = true
    }
    // 宿主若同时提供显式文件列表与补丁，不得只检查其中一个。
    if (['path', 'filePath', 'file_path', 'file', 'notebook_path', 'files', 'edits'].some(key => key in inp)) collect(inp)
  } else collect(inp)
  const targets = []
  for (const r of raw) {
    // 没有基准目录又是相对路径（例如 Cindy 事件不带工作目录）：无法确定真实位置，记缺口，不猜。
    if (!baseDir && typeof r.path === 'string' && !path.isAbsolute(r.path.trim()) && !r.path.trim().startsWith('file://')) { unresolved = true; continue }
    if (typeof r.path !== 'string' || r.path.split(/[\\/]/).includes('..')) { unresolved = true; continue }
    const p = normalizePath(r.path, baseDir)
    if (p && !/[\0*?]/.test(r.path)) targets.push({ path: p, op: r.op })
    else unresolved = true
  }
  return { targets, unknown: targets.length === 0 || unresolved }
}

// ---- 受保护的提示指令文件 ---------------------------------------------------
//
// AGENTS.md / CLAUDE.md / GEMINI.md 等是给 AI 的行为约束文件，修改它们等于改变
// Agent 的长期规则。目录级 scope（如 "src"）不能顺带授权它们，必须在 scope 里
// 逐文件精确列出该提示指令文件，才允许写入。
const PROTECTED_INSTRUCTION_FILE_NAMES = new Set([
  'agents.md', 'claude.md', 'gemini.md', 'codex.md', 'qwen.md',
  'copilot-instructions.md', 'skill.md',
  '.cursorrules', '.windsurfrules', '.clinerules',
])

/** 是否为受保护的 AI 提示 / 指令文件名（按 basename 判定，不区分目录层级）。 */
export function isProtectedInstructionFile(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false
  const normalized = String(targetPath).replace(/\\/g, '/')
  const base = (normalized.split('/').filter(Boolean).pop() || '').toLowerCase()
  return PROTECTED_INSTRUCTION_FILE_NAMES.has(base)
}

/**
 * scope 中是否存在与目标文件精确匹配的文件级条目（不接受目录前缀、通配符或符号后缀）。
 * 用于提示指令文件等必须逐文件精确授权的目标。
 */
export function scopeHasExactFile(scopeList, targetPath, baseDir) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false
  const targetKey = realKey(normalizePath(targetPath, baseDir) || targetPath)
  if (!targetKey) return false
  for (const entry of Array.isArray(scopeList) ? scopeList : []) {
    if (typeof entry !== 'string' || !entry.trim()) continue
    if (/[*?]/.test(entry) || entry.includes('#')) continue
    const abs = normalizePath(entry, baseDir)
    if (!abs) continue
    const entryKey = realKey(abs)
    if (entryKey && entryKey === targetKey) return true
  }
  return false
}

/** 写入提示指令文件是否满足精确 scope 要求；其它文件直接放行此检查。 */
export function instructionFileScopeAllowed(targetPath, scopeList, baseDir) {
  if (!isProtectedInstructionFile(targetPath)) return true
  return scopeHasExactFile(scopeList, targetPath, baseDir)
}

// ---- 路径分类 ---------------------------------------------------------------

const CRED_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.docker', '.azure', '.gcloud', '.kube', 'secrets', 'certs'])
const CRED_FILES = new Set([
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ed448',
  '.npmrc', '.netrc', '.pgpass', 'credentials', 'credentials.json', '.git-credentials', '.pypirc', 'kubeconfig', 'known_hosts', 'authorized_keys', 'auth.json',
])
const CRED_EXT = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx', '.kdb', '.gpg', '.asc']
// 注意：不再把路径里任意的 /temp/、/tmp/ 当临时文件（src/temp/app.js 是真代码）；
// 只认系统临时目录前缀与明确的缓存目录。.git 内部不算临时（改 hooks 等是高影响操作）。
const SCRATCH_MARKS = ['/appdata/local/temp/', '/.cache/', '/node_modules/', '/__pycache__/', '/scratchpad/', '/.pytest_cache/']
const SYS_TMP = (() => { try { return os.tmpdir().replace(/\\/g, '/').toLowerCase().replace(/\/$/, '') + '/' } catch { return '' } })()
function isSystemTemp(low) {
  return low.startsWith('/tmp/') || low.startsWith('/var/folders/') || (SYS_TMP.length > 1 && low.startsWith(SYS_TMP))
}
const DOC_EXT = new Set(['.md', '.txt', '.rst', '.adoc', '.csv', '.log'])
const CODE_EXT = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.ps1', '.sh', '.bat', '.cmd',
  '.rb', '.go', '.rs', '.java', '.kt', '.cs', '.cpp', '.c', '.h', '.hpp', '.php', '.lua',
  '.swift', '.sql', '.vue', '.svelte', '.html', '.css', '.scss', '.less',
  '.json', '.yml', '.yaml', '.toml', '.xml',
])

export function isCredential(segs, base) {
  if (/^\.env(\.|$)/.test(base) && !/(example|sample|template|dist)$/.test(base)) return true
  if (CRED_FILES.has(base)) return true
  for (const seg of segs.slice(0, -1)) if (CRED_SEGMENTS.has(seg)) return true
  return CRED_EXT.some((ext) => base.endsWith(ext))
}

/**
 * Carlos 自己的状态目录（默认 ~/.carlos-flow，可由 CARLOS_FLOW_HOME / CARLOS_FLOW_STATE_DIR 改到别处）：
 * 里面有用户消息授权台账、确认码、绕过期限、判定配置 judge.json 与门禁状态。
 * Agent 直接改这些文件就能伪造「用户说过免检」或关掉检查，所以写入必须用户本人确认。
 */
export function gateStateRoots(env = process.env) {
  const roots = [flowHome(env)]
  if (env.CARLOS_FLOW_STATE_DIR) roots.push(path.resolve(String(env.CARLOS_FLOW_STATE_DIR)))
  // 用 pathKey 而不是无条件 toLowerCase：POSIX 上路径区分大小写，
  // 把根一律转小写后再与真实路径比较，会导致「永远匹配不上」——
  // 结果是仓库恰好建在状态根下时（测试里的临时目录就是），
  // 普通项目文件被误判成门禁状态目录，或者反过来漏判。
  return roots.map((r) => pathKey(r).replace(/\/+$/, ''))
}

/**
 * 目标路径是否落在门禁状态目录内（比较口径统一走 pathKey）。
 * 只认两种形态：路径里含 `/.carlos-flow/` 段，或落在 gateStateRoots 之内。
 */
export function isUnderGateState(absPath, env = process.env) {
  const key = pathKey(String(absPath || ''))
  if (key.toLowerCase().includes('/.carlos-flow/')) return true
  return gateStateRoots(env).some((r) => r && (key === r || key.startsWith(r + '/')))
}

function isGateState(p, env) {
  return isUnderGateState(p, env)
}

function isConfig(low, base, abs) {
  if (low.includes('/.config/opencode/') || low.includes('/.claude/')) return true
  if (base === 'ghost.json' || base === 'opencode.json' || base === '.carlos.json') return true
  // 配置类包含两级：凭据级（isSensitive）与元数据级（isMetadata，如 package.json / 锁文件 /
  // Dockerfile / Makefile）。v3.10.x 把元数据从 isSensitive 里拆出去之后，这里必须同时认两级，
  // 否则改 package.json 会从 I2 掉到 I1（影响面分级失真）。
  return isSensitive(abs) || isMetadata(abs)
}

/**
 * 路径分类：credential（凭证）/ gate_state（Carlos 门禁状态）/ scratch（临时与缓存）/
 * config（高影响配置）/ doc（文档与数据）/ code（代码与项目文件）/ other。
 */
export function classifyPath(abs, env = process.env) {
  const p = String(abs || '').replace(/\\/g, '/')
  const low = p.toLowerCase()
  const segs = low.split('/').filter(Boolean)
  const base = segs.length ? segs[segs.length - 1] : ''
  if (isCredential(segs, base)) return 'credential'
  if (isGateState(p, env)) return 'gate_state'
  if (low.includes('/.git/')) return 'config'
  if (isSystemTemp(low) || SCRATCH_MARKS.some((m) => low.includes(m))) return 'scratch'
  if (isConfig(low, base, p)) return 'config'
  const ext = path.extname(base)
  if (DOC_EXT.has(ext)) return 'doc'
  if (CODE_EXT.has(ext)) return 'code'
  return 'other'
}

/** 是否计入"规模"的代码类文件（代码与高影响配置）。 */
export function countsTowardScale(cls) {
  return cls === 'code' || cls === 'config'
}
