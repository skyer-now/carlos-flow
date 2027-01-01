// 仅用于协议展示层：调用方必须在调用本模块前完成证据与状态提交。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { redact } from './redact.js'

export const VERIFY_SUMMARY_BYTES = 4096 // 单流摘要上限字节数（含折叠标记）
export const ARTIFACT_KEEP_MAX_COUNT = 30 // 最多保留最近 30 份 artifact
export const ARTIFACT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000 // 最长保留 7 天

const activeArtifacts = new Set() // 跨 await 保护本进程正在写入的工件。
// 仅本进程确认的失败记录；不把不可信跨进程标记当作删除授权。
const failedArtifacts = new Map()
function directoryIdentity(dir) {
  const st = fs.lstatSync(dir, { bigint: true })
  if (!st.isDirectory() || st.isSymbolicLink() || st.ino === 0n || st.birthtimeNs === 0n) return null
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`
}
function requireDirectoryIdentity(dir, identity) {
  if (!identity || directoryIdentity(dir) !== identity) throw new Error('目录身份无法确认或路径已替换，保守保留')
}
function removeFailedDirectory(dir, identity) {
  requireDirectoryIdentity(dir, identity)
  // 最终检查与 rm 之间仍存在 TOCTOU；不承诺跨进程原子安全。
  fs.rmSync(dir, { recursive: true, force: true })
  failedArtifacts.delete(dir)
}
const sha = (text) => createHash('sha256').update(text).digest('hex')

// ---- 工件读取范围门禁（安全回填，2026-12-02）-------------------------------
//
// 背景：提审驳回——`flow_read_artifact` 旧实现只剥掉 `carlos://` 前缀就把
// `artifact_uri` 当任意本地路径读回，指向凭据文件时内容会直接进入模型上下文。
// 这里只补「读取句柄校验」，不动折叠/去重/清理、不动写入路径。
// 四层限制，任一层不满足即拒绝，不做降级读取：
//   1) 结构：必须落在 <flowHome>/verify-output/<工件目录>/available-output.json；
//   2) 归属：工件目录名前缀必须是 sha256(当前 sessionId)；
//   3) 类型：逐层 lstat 拒绝符号链接/junction，末级必须是普通文件；
//   4) 真实路径：realpath 归一后仍须与句柄一致，防短名/大小写/链接绕过。
const ARTIFACT_DIR_RE = /^[a-f0-9]{64}-[a-f0-9]{32}-p\d+$/ // <sha256(sessionId)>-<32hex>-p<pid>
const ARTIFACT_FILE_NAME = 'available-output.json' // 本插件唯一写入的工件文件名
const ARTIFACT_READ_MAX_BYTES = 8 * 1024 * 1024 // 单次读取上限，避免超大文件直接进上下文
const ARTIFACT_HANDLE_PREFIX = 'carlos-artifact://' // 不透明工件句柄 URI 前缀
const ARTIFACT_HANDLE_RE = /^[a-f0-9]{64}$/ // 32 字节随机句柄（仅小写十六进制）
const ARTIFACT_HANDLE_DIR_NAME = 'verify-output-handles' // 句柄登记目录（与工件目录同属 FLOW_HOME）
const ARTIFACT_HANDLE_MAX_FILES = 60 // 句柄登记最多保留条数
const ARTIFACT_HANDLE_FILE_MAX_BYTES = 4096 // 单条登记文件上限
const securedHandleDirs = new Set() // 已在本进程收紧权限的句柄目录，避免重复 icacls

// 路径比较口径：Windows 大小写不敏感，真实长名与句柄大小写可能不同。
const samePath = (a, b) => process.platform === 'win32'
  ? a.toLowerCase() === b.toLowerCase()
  : a === b

const realPath = (p) => (fs.realpathSync.native || fs.realpathSync)(p)

/**
 * 校验「读取工件」句柄是否为本插件生成、且归属当前会话的工件。
 * 返回 { ok:true, path } 或 { ok:false, error }；错误文案只说明拒绝原因，不回显被拒路径内容。
 *
 * 边界说明（不夸大）：只做 lstat 逐层检查 + realpath 归一比对；校验与后续
 * readFile 之间仍存在 TOCTOU，也不声称能防住硬链接。入参归一与取值均在 try 内，
 * 包括 getter 抛错的情形，一律收敛为拒绝。
 */
export function resolveArtifactForRead(input) {
  try {
    const opts = input && typeof input === 'object' ? input : {}
    const uri = opts.uri
    const flowHome = opts.flowHome
    const sessionId = opts.sessionId
    if (typeof flowHome !== 'string' || flowHome.trim() === '') {
      return { ok: false, error: '未提供工件根目录' }
    }
    return resolveArtifactForReadUnguarded(uri, flowHome, sessionId)
  } catch (e) {
    // 任何取值/路径/文件系统异常一律收敛为拒绝，不把内部细节漏给调用方。
    return { ok: false, error: '工件句柄校验异常，拒绝读取' }
  }
}

function resolveArtifactForReadUnguarded(uri, flowHome, sessionId) {
  let raw = String(uri == null ? '' : uri).trim()
  if (!raw) return { ok: false, error: '未指定工件句柄' }
  if (raw.startsWith('carlos://')) raw = raw.slice('carlos://'.length).trim()
  if (!raw) return { ok: false, error: '工件句柄为空' }
  // 只接受本机绝对路径；UNC / 设备路径一律拒绝。
  if (!path.isAbsolute(raw)) return { ok: false, error: '工件句柄必须是绝对路径' }
  if (/^[\\/]{2}/.test(raw)) return { ok: false, error: '拒绝读取网络或设备路径' }

  const base = path.resolve(flowHome, 'verify-output')
  const target = path.resolve(raw)
  const rel = path.relative(base, target)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: '拒绝读取工件目录以外的文件' }
  }
  const parts = rel.split(path.sep).filter(Boolean)
  if (parts.length !== 2) return { ok: false, error: '工件路径层级不合法' }
  const dirName = parts[0]
  if (parts[1] !== ARTIFACT_FILE_NAME) {
    return { ok: false, error: '只允许读取本插件生成的工件文件' }
  }
  if (!ARTIFACT_DIR_RE.test(dirName)) {
    return { ok: false, error: '工件目录名不符合本插件生成规则' }
  }
  const sid = typeof sessionId === 'string' && sessionId ? sessionId : 'unknown'
  if (!dirName.startsWith(sha(String(sid)) + '-')) {
    return { ok: false, error: '该工件不属于当前会话' }
  }
  return resolveArtifactDirForRead(flowHome, dirName)
}

function resolveArtifactDirForRead(flowHome, dirName) {
  if (!ARTIFACT_DIR_RE.test(String(dirName || ''))) {
    return { ok: false, error: '工件目录名不符合本插件生成规则' }
  }
  const base = path.resolve(flowHome, 'verify-output')
  const target = path.join(base, dirName, ARTIFACT_FILE_NAME)
  let baseStat
  let dirStat
  let fileStat
  try {
    baseStat = fs.lstatSync(base)
    dirStat = fs.lstatSync(path.join(base, dirName))
    fileStat = fs.lstatSync(target)
  } catch (e) {
    return { ok: false, error: '工件不存在或已按保留周期清理' }
  }
  if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) {
    return { ok: false, error: '工件根目录不安全，拒绝读取' }
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return { ok: false, error: '工件目录不安全或为符号链接，拒绝读取' }
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    return { ok: false, error: '工件不是普通文件或为符号链接，拒绝读取' }
  }
  if (fileStat.size > ARTIFACT_READ_MAX_BYTES) {
    return { ok: false, error: `工件超过单次读取上限 ${ARTIFACT_READ_MAX_BYTES} 字节` }
  }
  // 真实路径必须与句柄逐段一致：短名、大小写别名、junction 都会在这里被拒。
  let realBase
  let realTarget
  try {
    realBase = realPath(base)
    realTarget = realPath(target)
  } catch (e) {
    return { ok: false, error: '工件真实路径无法确认，拒绝读取' }
  }
  const realRel = path.relative(realBase, realTarget)
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
    return { ok: false, error: '工件路径不安全：真实路径越界，拒绝读取' }
  }
  if (!samePath(realRel.split(path.sep).filter(Boolean).join('/'), `${dirName}/${ARTIFACT_FILE_NAME}`)) {
    return { ok: false, error: '工件真实路径与句柄不一致，拒绝读取' }
  }
  if (!samePath(path.dirname(realTarget), path.join(realBase, dirName))) {
    return { ok: false, error: '工件所在目录与句柄不一致，拒绝读取' }
  }
  return { ok: true, path: target }
}

function handleProof(handle, dirName, sessionHash, artifactHash) {
  return sha(['carlos-artifact-handle-v1', handle, dirName, sessionHash, artifactHash].join('\n'))
}

function handleBase(flowHome) {
  return path.resolve(flowHome, ARTIFACT_HANDLE_DIR_NAME)
}

async function ensureHandleBase(flowHome) {
  const base = handleBase(flowHome)
  guard(flowHome)
  try { fs.mkdirSync(base, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
  guard(base)
  if (!securedHandleDirs.has(base)) {
    await privateDirectory(base)
    securedHandleDirs.add(base)
  }
  return base
}

function logHandlePruneFailure(action, error, file) {
  const code = error && typeof error.code === 'string' ? error.code : 'UNKNOWN'
  const rawDetail = error && error.message ? String(error.message) : ''
  const detail = rawDetail ? redact(rawDetail).replace(/[\r\n]+/g, ' ') : ''
  const target = file ? `（${path.basename(file)}）` : ''
  process.stderr.write(`[carlos-flow] 清理旧工件句柄失败：${action}${target} ${code}${detail ? ` ${detail}` : ''}\n`)
}

function pruneHandleFiles(base) {
  try {
    const entries = fs.readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isFile() && /^[a-f0-9]{64}\.json$/.test(e.name))
      .map((e) => {
        const full = path.join(base, e.name)
        try { return { full, mtimeMs: fs.lstatSync(full).mtimeMs } } catch (e) {
          logHandlePruneFailure('读取条目元数据', e, full)
          return null
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const item of entries.slice(ARTIFACT_HANDLE_MAX_FILES)) {
      try { fs.unlinkSync(item.full) } catch (e) {
        logHandlePruneFailure('删除过期登记', e, item.full)
      }
    }
  } catch (e) {
    logHandlePruneFailure('扫描登记目录', e)
  }
}

/** 仅供测试：直接触发句柄登记清理，验证失败日志与脱敏边界。 */
export function pruneHandleFilesForTest(base) {
  pruneHandleFiles(base)
}

async function issueArtifactHandle({ flowHome, dirName, sessionId, artifactSha256 }) {
  const base = await ensureHandleBase(flowHome)
  const handle = randomBytes(32).toString('hex')
  const sessionHash = sha(String(sessionId ?? 'unknown'))
  const record = {
    v: 1,
    dir: dirName,
    session_sha256: sessionHash,
    artifact_sha256: artifactSha256,
    created_at: Date.now(),
    proof: handleProof(handle, dirName, sessionHash, artifactSha256),
  }
  const file = path.join(base, sha(handle) + '.json')
  const fd = fs.openSync(file, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify(record), 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  pruneHandleFiles(base)
  return { handle: ARTIFACT_HANDLE_PREFIX + handle, handle_sha256: sha(handle), file }
}

/**
 * 通过不透明随机句柄读取工件（CLI/直连安全路径）：
 * 句柄仅由本插件签发，不包含路径；登记文件按 sha256(handle) 索引，且用
 * 包含句柄本身的 proof 防篡改。读前重新校验目录归属、符号链接、文件指纹。
 * URI 形如 `carlos-artifact://<64 hex>`，不接受调用方传入的路径。
 */
export function resolveArtifactForHandle(input) {
  try {
    const opts = input && typeof input === 'object' ? input : {}
    const flowHome = opts.flowHome
    const uri = String(opts.handle ?? opts.uri ?? '').trim()
    if (typeof flowHome !== 'string' || !flowHome.trim()) return { ok: false, error: '未提供工件根目录' }
    if (!uri.startsWith(ARTIFACT_HANDLE_PREFIX)) return { ok: false, error: '工件句柄格式不合法' }
    const handle = uri.slice(ARTIFACT_HANDLE_PREFIX.length)
    if (!ARTIFACT_HANDLE_RE.test(handle)) return { ok: false, error: '工件句柄格式不合法' }
    const base = handleBase(flowHome)
    let baseStat
    try { baseStat = fs.lstatSync(base) } catch { return { ok: false, error: '工件句柄不存在或已清理' } }
    if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) {
      return { ok: false, error: '工件句柄目录不安全，拒绝读取' }
    }
    const recFile = path.join(base, sha(handle) + '.json')
    let recStat
    try { recStat = fs.lstatSync(recFile) } catch { return { ok: false, error: '工件句柄不存在或已清理' } }
    if (!recStat.isFile() || recStat.isSymbolicLink() || recStat.size > ARTIFACT_HANDLE_FILE_MAX_BYTES) {
      return { ok: false, error: '工件句柄登记不安全，拒绝读取' }
    }
    let rec
    try { rec = JSON.parse(fs.readFileSync(recFile, 'utf8')) } catch { return { ok: false, error: '工件句柄登记无法解析' } }
    if (!rec || typeof rec !== 'object' || rec.v !== 1) return { ok: false, error: '工件句柄登记版本不支持' }
    if (typeof rec.dir !== 'string' || !ARTIFACT_DIR_RE.test(rec.dir) ||
        typeof rec.session_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(rec.session_sha256) ||
        typeof rec.artifact_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(rec.artifact_sha256) ||
        typeof rec.proof !== 'string' || !/^[a-f0-9]{64}$/.test(rec.proof)) {
      return { ok: false, error: '工件句柄登记字段不合法' }
    }
    if (rec.proof !== handleProof(handle, rec.dir, rec.session_sha256, rec.artifact_sha256)) {
      return { ok: false, error: '工件句柄校验失败' }
    }
    const resolved = resolveArtifactDirForRead(flowHome, rec.dir)
    if (resolved.ok !== true) return resolved
    let content
    try { content = fs.readFileSync(resolved.path) } catch { return { ok: false, error: '工件不存在或已按保留周期清理' } }
    if (sha(content) !== rec.artifact_sha256) {
      return { ok: false, error: '工件内容与句柄登记的指纹不一致，拒绝读取' }
    }
    return {
      ok: true,
      path: resolved.path,
      session_sha256: rec.session_sha256,
      artifact_sha256: rec.artifact_sha256,
      handle_sha256: sha(handle),
    }
  } catch (e) {
    return { ok: false, error: '工件句柄校验异常，拒绝读取' }
  }
}

// 诊断同样有界，防止巨大异常绕过保护。
function bounded(text, max = 1024) {
  let out = '', bytes = 0
  for (const char of String(text)) {
    const n = Buffer.byteLength(char, 'utf8')
    if (bytes + n > max) break
    out += char
    bytes += n
  }
  return out
}
const errorText = e => bounded(e?.message || String(e))

function summary(text = '', persisted = true) {
  if (Buffer.byteLength(text, 'utf8') <= VERIFY_SUMMARY_BYTES) return text
  const marker = persisted ? '\n…[输出已折叠；完整内容请查阅落盘工件]…\n'
    : '\n…[输出已折叠；可用 runner 文本未持久保存，摘要内容有损失]…\n'
  const budget = Math.floor((VERIFY_SUMMARY_BYTES - Buffer.byteLength(marker, 'utf8')) / 2)
  const prefix = (value) => {
    let bytes = 0
    let out = ''
    for (const char of value) {
      const n = Buffer.byteLength(char, 'utf8')
      if (bytes + n > budget) break
      out += char
      bytes += n
    }
    return out
  }
  return prefix(text) + marker + [...prefix([...text].reverse().join(''))].reverse().join('')
}

function guard(dir) {
  const absolute = path.resolve(dir)
  const realAbsolute = fs.realpathSync(absolute)
  let current = path.parse(absolute).root
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    const st = fs.lstatSync(current)
    // 注意顺序：符号链接的 lstat().isDirectory() 恒为 false，必须先判链接再判目录。
    if (st.isSymbolicLink()) {
      // 系统级祖先别名（macOS /var → /private/var）是正常环境，不是越界：
      // 只有「解析后仍指向本目录真实祖先」的别名才放行，指向别处一律拒绝。
      const realCurrent = fs.realpathSync(current)
      if (realAbsolute !== realCurrent && !realAbsolute.startsWith(realCurrent + path.sep)) {
        throw new Error('工件路径不安全：目录链中包含符号链接')
      }
      continue
    }
    if (!st.isDirectory()) throw new Error('工件路径不安全：父路径不是目录')
  }
  // 目录自身不是链接，且真实路径必须由真实父目录 + 自身名字解释（防止隐藏改道）
  if (path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute)) !== realAbsolute) {
    throw new Error('工件路径不安全：真实路径与父目录不一致（疑似改道）')
  }
}

const ICACLS_PATH_ENV = 'CARLOS_FLOW_ICACLS_PATH'

function icaclsConfigError(code, detail) {
  const error = new Error(`设置工件目录 ACL 失败：${detail}`)
  error.code = code
  return error
}

// Windows ACL 工具路径默认沿用 PATH 中的 icacls.exe；显式配置时只接受存在的绝对文件路径，
// 配置为空、相对路径或不可用路径一律在 spawn 前拒绝（fail-closed），不回退默认命令。
export function resolveIcaclsPath(env = process.env) {
  const raw = env?.[ICACLS_PATH_ENV]
  if (raw === undefined) return 'icacls.exe'
  if (typeof raw !== 'string') throw icaclsConfigError('ICACLS_PATH_INVALID', 'ICACLS 路径配置无效')
  const value = raw.trim()
  if (!value) throw icaclsConfigError('ICACLS_PATH_INVALID', 'ICACLS 路径配置为空')
  if (value.includes('\0')) throw icaclsConfigError('ICACLS_PATH_INVALID', 'ICACLS 路径配置无效')
  if (!path.isAbsolute(value)) throw icaclsConfigError('ICACLS_PATH_INVALID', 'ICACLS 路径必须为绝对路径')
  let stat
  try {
    stat = fs.statSync(value)
  } catch {
    throw icaclsConfigError('ICACLS_PATH_UNAVAILABLE', 'ICACLS 路径不可用')
  }
  if (!stat.isFile()) throw icaclsConfigError('ICACLS_PATH_UNAVAILABLE', 'ICACLS 路径不可用')
  return value
}

export async function privateDirectory(dir) {
  if (process.platform !== 'win32') {
    fs.chmodSync(dir, 0o700)
    if ((fs.statSync(dir).mode & 0o077) !== 0) throw new Error('私有目录权限设置未生效')
    return
  }
  const icaclsPath = resolveIcaclsPath()
  // 移除继承权限，仅授予当前用户完整控制权限。
  await new Promise((resolve, reject) => {
    const child = spawn(
      icaclsPath,
      [dir, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(OI)(CI)F`],
      { windowsHide: true, stdio: 'ignore' },
    )
    const timer = setTimeout(() => {
      try { child.kill() } catch (e) { /* 可吞：超时后强杀失败不影响既有超时拒绝 */ }
      reject(new Error('设置工件目录 ACL 超时'))
    }, 10000)
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(icaclsConfigError('ICACLS_EXEC_FAILED', `ICACLS 执行失败${e?.code ? ` (${e.code})` : ''}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve() : reject(new Error(`设置工件目录 ACL 失败 (${code})`))
    })
  })
}

// PID 只用于保守存活检查：仅 ESRCH 可确认死亡，权限不足/PID 复用均保留。
function ownerState(pid) {
  const value = Number(pid)
  if (!Number.isSafeInteger(value) || value <= 0) return 'unknown'
  try { process.kill(value, 0); return 'alive' } catch (e) {
    return e.code === 'ESRCH' ? 'dead' : 'unknown'
  }
}

export function pruneArtifacts(baseDir, options = {}) {
  const keep = Number.isInteger(options.keep) ? options.keep : ARTIFACT_KEEP_MAX_COUNT
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? options.maxAgeMs : ARTIFACT_MAX_AGE_MS
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  let removed = 0
  let scanFailures = 0
  let cleanupFailures = 0
  let warning = ''
  const warn = text => { warning = bounded(warning ? `${warning}；${text}` : text) }
  try {
    // existsSync 会吞掉访问错误，必须区分不存在与扫描失败。
    try { fs.lstatSync(baseDir) } catch (e) {
      if (e.code === 'ENOENT') return { removed: 0, kept: 0 }
      throw e
    }
    guard(baseDir)
    const confirmedFailed = new Set()
    // 即使目录被替换成非目录，也要持续报告风险，不能悄悄丢失失败记录。
    for (const [full, identity] of failedArtifacts) {
      if (path.dirname(full) !== path.resolve(baseDir)) continue
      try {
        if (identity && directoryIdentity(full) === identity) {
          confirmedFailed.add(full)
        } else warn('失败目录身份无法确认或路径已替换，保守保留')
      } catch (e) {
        if (e.code === 'ENOENT') failedArtifacts.delete(full)
        else warn(`失败目录身份检查失败，保守保留：${errorText(e)}`)
      }
    }
    const entries = fs.readdirSync(baseDir, { withFileTypes: true })
    const dirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => {
        const full = path.resolve(baseDir, e.name)
        try {
          const identity = directoryIdentity(full)
          if (!identity) throw new Error('扫描目录身份无法确认，保守保留')
          const st = fs.statSync(full)
          // 所有权随目录创建原子登记，不能拿文件已 open 当作发布完成。
          const artifact = /^[a-f0-9]{64}-[a-f0-9]{32}(?:-p(\d+))?$/.exec(e.name)
          let published = false
          if (artifact?.[1]) {
            try { fs.lstatSync(path.join(full, '.published')); published = true } catch (e) {
              if (e.code !== 'ENOENT') throw e
            }
          }
          const owner = artifact && !published ? ownerState(artifact[1]) : null
          const failed = confirmedFailed.has(full)
          const failedUnverified = failedArtifacts.has(full) && !failed
          const protectedDir = activeArtifacts.has(full) || full === options.protect || failedUnverified ||
            (!failed && artifact && !published && owner !== 'dead')
          return { full, identity, mtimeMs: st.mtimeMs, protectedDir, failed, abandoned: failed || owner === 'dead', unknown: owner === 'unknown' }
        } catch (e) {
          scanFailures++
          warn(`工件扫描失败，保守保留：${errorText(e)}`)
          return null
        }
      })
      .filter(Boolean)
      .sort((a, b) => Number(b.protectedDir) - Number(a.protectedDir) || b.mtimeMs - a.mtimeMs)

    dirs.forEach((d, index) => {
      const tooOld = now - d.mtimeMs > maxAgeMs
      if (d.protectedDir || (!d.abandoned && index < keep && !tooOld)) {
        if (d.failed) warn('本进程已确认失败工件尚待清理，将在活动调用结束后重试回收')
        return
      }
      try {
        // 扫描后再次核对身份；旧路径记录不能授权删除替换目录。
        if (d.failed) removeFailedDirectory(d.full, failedArtifacts.get(d.full))
        else removeFailedDirectory(d.full, d.identity)
        removed++
      } catch (e) {
        cleanupFailures++
        warn(`工件清理失败：${errorText(e)}`)
      }
    })
    const unknown = dirs.filter(d => d.unknown).length
    if (unknown) warn(`保留 ${unknown} 个归属未知的未发布工件；无法安全回收，存储可能超出数量/年龄限制。`)
    return {
      removed, kept: Math.max(0, dirs.length + scanFailures - removed), unknown,
      scan_failures: scanFailures, cleanup_failures: cleanupFailures,
      ...(warning ? { warning } : {}),
    }
  } catch (e) {
    const error = errorText(e)
    return { removed, kept: null, error, warning: bounded(`工件扫描/清理失败，保留数量未知：${error}`) }
  }
}

export async function presentVerifyOutput(result, { flowHome, sessionId, outputHash }) {
  const original = { ok: result.ok, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }
  const stdoutBytes = Buffer.byteLength(result.stdout || '', 'utf8')
  const stderrBytes = Buffer.byteLength(result.stderr || '', 'utf8')
  const streamInfo = (key) => ({
    available_bytes: Buffer.byteLength(result[key] || '', 'utf8'),
    runner_reported_bytes: result[`${key}_bytes`] ?? null,
    sha256: sha(result[key] || ''),
  })
  const baseMeta = {
    truncated: false,
    presentation_ok: true,
    available_runner_text_persisted: false,
    summary_content_loss: false,
    summary_max_bytes_per_stream: VERIFY_SUMMARY_BYTES,
    upstream_truncated:
      result.output_truncated === true ||
      ['stdout', 'stderr'].some((k) => (result[`${k}_bytes`] ?? 0) > Buffer.byteLength(result[k] || '', 'utf8')),
    original_complete: false,
    source: 'runner返回文本（不保证原进程绝对完整性）',
    evidence_output_hash: outputHash,
    stdout: streamInfo('stdout'),
    stderr: streamInfo('stderr'),
    artifact: null,
  }

  // 小输出路径：统一带上上游截断与流信息，保持结构一致。
  if (stdoutBytes <= VERIFY_SUMMARY_BYTES && stderrBytes <= VERIFY_SUMMARY_BYTES) {
    return {
      ...original,
      output_metadata: baseMeta,
    }
  }

  // 超限大输出路径：进行摘要折叠并尝试落盘。
  let file
  let dir
  let base
  let owned = false
  let ownedIdentity = null
  try {
    guard(flowHome)
    base = path.resolve(flowHome, 'verify-output')
    try {
      fs.mkdirSync(base, { mode: 0o700 })
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
    guard(base)

    dir = path.join(base, `${sha(String(sessionId))}-${randomBytes(16).toString('hex')}-p${process.pid}`)
    fs.mkdirSync(dir, { mode: 0o700 })
    owned = true
    activeArtifacts.add(dir)
    ownedIdentity = directoryIdentity(dir)
    guard(dir)
    await privateDirectory(dir)
    guard(dir)
    requireDirectoryIdentity(dir, ownedIdentity)

    file = path.join(dir, 'available-output.json')
    // 落盘前脱敏：工件会交给审计员读，磁盘上不该留明文凭据。
    // 元数据里的 sha256 与 output_hash 仍基于原始文本（它们是证据指纹，不是内容）。
    const available = JSON.stringify({
      exitCode: result.exitCode,
      stdout: redact(result.stdout),
      stderr: redact(result.stderr),
      redacted: true,
      output_hash: outputHash,
      source: 'runner-returned text; not complete original process output',
    })
    requireDirectoryIdentity(dir, ownedIdentity)
    const fd = fs.openSync(file, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, available, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (process.platform !== 'win32' && (fs.statSync(file).mode & 0o077) !== 0) {
      throw new Error('私有文件权限设置未生效')
    }
    if (fs.readFileSync(file, 'utf8') !== available) throw new Error('工件回读内容校验不一致')
    // 回读校验后才发布；其他进程看到空/部分文件时仍按 owner PID 保护。
    requireDirectoryIdentity(dir, ownedIdentity)
    fs.writeFileSync(path.join(dir, '.published'), '', { flag: 'wx', mode: 0o600 })
    activeArtifacts.delete(dir)
    const retention = pruneArtifacts(base, { protect: dir })
    let handle = null
    let handleError = null
    try {
      const issued = await issueArtifactHandle({
        flowHome,
        dirName: path.basename(dir),
        sessionId,
        artifactSha256: sha(available),
      })
      handle = issued.handle
    } catch (e) {
      handleError = bounded(errorText(e))
    }

    return {
      ...original,
      ...(retention.warning ? { output_warning: retention.warning } : {}),
      stdout: summary(result.stdout),
      stderr: summary(result.stderr),
      output_metadata: {
        ...baseMeta,
        truncated: true,
        available_runner_text_persisted: true,
        summary_content_loss: true,
        retention,
        artifact: {
          path: file,
          bytes: Buffer.byteLength(available, 'utf8'),
          sha256: sha(available),
          handle,
          ...(handleError ? { handle_error: handleError } : {}),
          available: true,
          availability_scope: 'at_publication',
          retention_may_remove: true,
          availability_note: 'available 仅表示发布时可用；后续数量/年龄保留策略或并行清理可能使工件失效',
        },
      },
    }
  } catch (e) {
    // 本次 mkdir 成功且已确认失败：可直接回收自有目录，不能留给永久保护。
    let cleanupWarning = ''
    if (owned) {
      failedArtifacts.set(dir, ownedIdentity)
      try { removeFailedDirectory(dir, ownedIdentity) } catch (cleanupError) {
        cleanupWarning = bounded(`失败工件回收失败，可能残留自有目录：${errorText(cleanupError)}`)
      }
    }
    // 展示降级不改变业务结论与证据；清理风险必须随结果返回。
    const retention = base ? pruneArtifacts(base, { protect: dir }) : null
    return {
      ...original,
      stdout: summary(result.stdout, false),
      stderr: summary(result.stderr, false),
      output_metadata: {
        ...baseMeta,
        truncated: true,
        presentation_ok: false,
        available_runner_text_persisted: false,
        summary_content_loss: true,
        retention,
        ...(cleanupWarning ? { cleanup_warning: cleanupWarning } : {}),
        artifact: { available: false, error: errorText(e) },
      },
      output_warning: bounded(`验证输出工件保存失败，可用 runner 文本未持久保存，摘要内容有损失：${errorText(e)}${cleanupWarning ? `；${cleanupWarning}` : ''}${retention?.warning ? `；${retention.warning}` : ''}`),
    }
  } finally {
    // 正常路径已在发布后清理；失败路径只移除本进程的活动登记。
    if (owned) activeArtifacts.delete(dir)
  }
}
