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

export const WRITE_TOOLS = new Set(['write', 'edit', 'patch', 'apply_patch', 'multiedit', 'notebookedit'])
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
 * 兜底格式（统一 diff）：`+++ b/x`。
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
  if (out.length === 0) {
    for (const line of patchText.split(/\r?\n/)) {
      const m = /^\+\+\+ (?:b\/)?(.+?)\s*$/.exec(line)
      if (m && m[1] !== '/dev/null') out.push({ op: 'update', path: m[1] })
    }
  }
  return out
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
  const s = String(p || '').replace(/\\/g, '/')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

/**
 * 折成真实物理路径再取比较键。
 *
 * macOS 上 /tmp 是指向 /private/tmp 的符号链接：宿主上报的 cwd 可能是
 * /private/tmp/proj，而开卡时用的是 /tmp/proj（或反过来）。两者字面不相等，
 * 结果就是「明明开了卡却被判定为尚未开具任务卡」的误拦（2026-12 真机实测）。
 * 文件还不存在（写新文件）时折父目录再拼回文件名，同样得到稳定的键。
 */
export function realKey(p) {
  const n = normalizePath(p)
  if (!n) return ''
  try {
    return pathKey(fs.realpathSync.native(n))
  } catch {
    /* 可吞：文件/多层目录尚不存在 → 改走下面的「上溯已存在祖先」路径，不是静默失败。 */
  }
  const parts = []
  let cur = n
  for (;;) {
    const parent = path.dirname(cur)
    parts.unshift(path.basename(cur))
    if (parent === cur) break
    try {
      const real = pathKey(fs.realpathSync.native(parent))
      const rest = parts.join('/')
      return pathKey((real.replace(/\/$/, '') + '/' + rest) || real)
    } catch {
      cur = parent
    }
  }
  return pathKey(n)
}

/**
 * 从写类工具的入参里取出目标文件。
 * 返回 { targets: [{path, op}], unknown }：unknown=true 表示写类工具却没解析出任何路径
 * （此时只记账本缺口，不据此拦截——拦不拦由上层按 agent 是否受管决定）。
 */
export function extractWriteTargets(tool, input, baseDir) {
  const t = String(tool || '').toLowerCase()
  if (!WRITE_TOOLS.has(t)) return { targets: [], unknown: false }
  const inp = input && typeof input === 'object' ? input : {}
  let raw = []
  if (t === 'patch' || t === 'apply_patch') {
    raw = parsePatchPaths(inp.patchText ?? inp.patch ?? inp.input ?? '')
  } else {
    const v = inp.path ?? inp.filePath ?? inp.file_path ?? inp.file ?? inp.notebook_path
    if (typeof v === 'string') raw = [{ op: t === 'write' ? 'write' : 'update', path: v }]
  }
  const targets = []
  let unresolved = false
  for (const r of raw) {
    // 没有基准目录又是相对路径（例如 Cindy 事件不带工作目录）：无法确定真实位置，记缺口，不猜。
    if (!baseDir && typeof r.path === 'string' && !path.isAbsolute(r.path.trim()) && !r.path.trim().startsWith('file://')) { unresolved = true; continue }
    const p = normalizePath(r.path, baseDir)
    if (p) targets.push({ path: p, op: r.op })
  }
  return { targets, unknown: targets.length === 0 || unresolved }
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
