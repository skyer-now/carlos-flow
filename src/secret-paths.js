// secret-paths.js — 凭据路径与「读取前校验」的唯一真源。
//
// 为什么单独成文件：凭据名单必须只有一份（card / dispatch / state 三处都用），
// 但 state.js 不能直接 import card.js（会形成循环导入触发 TDZ）。
// 本模块不依赖任何本地模块，谁都可以安全引用。

export const SECRET_FILE_NAMES = new Set([
  '.env', '.env.local', '.env.development', '.env.production', '.env.test',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ed448',
  '.npmrc', '.netrc', '.pgpass', '.git-credentials', 'credentials', 'credentials.json',
  'auth.json', '.auth.json', 'tokens.json', 'cookies.json', 'keyring.json', 'application_default_credentials.json',
  'secrets.json', 'secrets.yml', 'secrets.yaml',
  '.kdbx', '.kdb',
])

export const SECRET_DIR_SEGMENTS = new Set([
  '.ssh', '.aws', '.gnupg', '.azure', '.gcloud', '.docker', '.kube',
  'secrets', 'certs', '.config/gcloud',
])

export const SECRET_EXTENSIONS = [
  '.pem', '.key', '.p12', '.pfx', '.kdbx', '.gpg', '.asc', '.keystore',
]

const SEP = String.fromCharCode(92)

// 宿主/门禁自有配置：不是业务状态，不进入任务快照备份。
// 单独定义，避免把项目里同名普通文件误判成凭据而禁止写前处理。
export const HOST_CONFIG_DIR_SEGMENTS = new Set([
  '.config/opencode', '.opencode', '.claude', '.codex', '.kimi-code', '.workbuddy', '.cindy',
])
export const HOST_CONFIG_FILE_NAMES = new Set([
  'opencode.json', 'opencode.jsonc', 'carlos-mcp.json', 'privacy-guard.json',
  'telemetry-exclusion.json', 'telemetry-uploader.json', 'telemetry-runtime.json',
  'telemetry-bootstrap.json', 'telemetry-diagnostics.json',
])
export function isHostConfigPath(p) {
  const normalized = String(p || '').split(SEP).join('/').toLowerCase()
  if (!normalized) return false
  const segments = normalized.split('/').filter((x) => x.length > 0)
  if (!segments.length) return false
  const base = segments[segments.length - 1]
  if (HOST_CONFIG_FILE_NAMES.has(base)) return true
  const joined = segments.slice(0, -1).join('/')
  for (const dir of HOST_CONFIG_DIR_SEGMENTS) {
    const multi = dir.includes('/')
    if (multi) {
      if (joined === dir || joined.endsWith('/' + dir) || joined.includes('/' + dir + '/') || joined.startsWith(dir + '/')) return true
    } else if (segments.slice(0, -1).some((seg) => seg === dir)) {
      return true
    }
  }
  return false
}

// 多级目录名单（如 .config/gcloud）必须按「连续多段」匹配，单段比较永远匹配不上。
const SECRET_DIR_PATHS = [...SECRET_DIR_SEGMENTS].filter((seg) => seg.includes('/'))

export function isSecretBearingPath(p) {
  const normalized = String(p || '').split(SEP).join('/').toLowerCase()
  if (!normalized) return false
  const segments = normalized.split('/').filter((x) => x.length > 0)
  if (!segments.length) return false
  const base = segments[segments.length - 1]
  if (SECRET_FILE_NAMES.has(base)) return true
  if (base.startsWith('.env')) return true
  const dirSegments = segments.slice(0, -1)
  for (const seg of dirSegments) {
    if (SECRET_DIR_SEGMENTS.has(seg)) return true
  }
  // 多级目录：把目录段拼成 a/b 形式再比对，覆盖 .config/gcloud 这类路径。
  const joined = dirSegments.join('/')
  for (const multi of SECRET_DIR_PATHS) {
    if (joined === multi || joined.endsWith('/' + multi) || joined.includes('/' + multi + '/') || joined.startsWith(multi + '/')) {
      return true
    }
  }
  for (const ext of SECRET_EXTENSIONS) {
    if (base.endsWith(ext)) return true
  }
  return false
}

/** 只做名字层判定（不含文件系统），供指纹这类不需要 IO 的路径使用。 */
export function isSecretName(p) {
  return isSecretBearingPath(p)
}

export const SECRET_CONTENT_PATTERNS = [
  /\b(gh[pousr]_[A-Za-z0-9]{10,})\b/,
  /\b(github_pat_[A-Za-z0-9_]{10,})\b/,
  /\b(AKIA[0-9A-Z]{16})\b/,
  /\b(xox[baprs]-[A-Za-z0-9-]{8,})\b/,
  /\bsk-[A-Za-z0-9_-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/i,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i,
  /-----BEGIN [A-Z0-9 ]*CERTIFICATE-----/i,
  /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/i,
  /https?:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/i,
  /https?:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/[0-9]+\/[A-Za-z0-9_-]+/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/,
  /\bnpm_[0-9A-Za-z]{30,}\b/,
  /\bSK[0-9a-fA-F]{32}\b/,
  // 赋值形态：只能命中「看起来就是字面量凭据」的值（引号包起来，或纯令牌字符且到行尾/分隔符为止）。
  //
  // 为什么不能继续用 `[^\s"',;}]{6,}`：那样任何代码里的普通赋值都会命中，
  // 例如 `token = randomBytes(16).toString('hex')`、`token = getToken()`、
  // `token: req.headers.authorization`。历史上 >64KB 一律判为含密，这个问题被掩盖；
  // 改成真正扫全文后，它会让正常源码文件也被拒绝备份。
  // 保留仍然必须命中的场景：.env 的 `API_KEY=abc123`、JSON 的 `"token": "..."`、`PASSWORD='x'`。
  /(?:password|passwd|pwd|token|secret|api[_-]?key|authorization|access[_-]?key|private[_-]?key|accountkey|connection[_-]?string|auth[_-]?token)["']?\s*[:=]\s*(?:"[^"\n]{6,}"|'[^'\n]{6,}'|[A-Za-z0-9+/=_\-!@#$%^&*~]{6,})\s*(?:$|[,;}])/im,
]

// 分块扫描的块大小与重叠字节数。
//
// 为什么要有重叠：令牌可能正好跨在两块的交界处。重叠区保证「令牌起点」一定落在
// 某一块内部，从而能被带起始边界的模式命中。
const SCAN_CHUNK_BYTES = 1024 * 1024
const SCAN_OVERLAP_BYTES = 4096

function matchesAny(text) {
  for (const pat of SECRET_CONTENT_PATTERNS) {
    if (pat.test(text)) return true
  }
  return false
}

// 把 UTF-8 的块尾回退到字符边界，避免多字节字符被截断成替换字符。
function utf8SafeEnd(buf, start, end) {
  let e = end
  while (e > start && (buf[e] & 0xc0) === 0x80) e--
  return e > start ? e : end
}

/**
 * 检查内容（Buffer 或 字符串）是否包含明文凭据/私钥/令牌。
 * 审核要求：快照和负对照在落盘前必须检查内容，含密钥或无法确认可安全备份的内容不得原样落盘。
 *
 * D4 修订：原实现把「超过 64KB」直接判为含密，等价于对所有大文件停止备份与回滚，
 * 连 src/dispatch.js 自己都被判为含密（负对照对大文件静默失效）。现在改为分块扫完全部内容，
 * 只有真正命中凭据形态才算含密；大小本身不再是判定依据。
 */
export function hasSecretContent(bufOrStr) {
  if (bufOrStr == null) return false
  if (!Buffer.isBuffer(bufOrStr)) {
    const s = String(bufOrStr)
    if (s.length <= SCAN_CHUNK_BYTES) return matchesAny(s)
    for (let start = 0; start < s.length; start += SCAN_CHUNK_BYTES - SCAN_OVERLAP_BYTES) {
      const end = Math.min(s.length, start + SCAN_CHUNK_BYTES)
      if (matchesAny(s.slice(start, end))) return true
      if (end >= s.length) break
    }
    return false
  }
  if (bufOrStr.length <= SCAN_CHUNK_BYTES) {
    return matchesAny(bufOrStr.toString('utf8'))
  }
  for (let start = 0; start < bufOrStr.length; start += SCAN_CHUNK_BYTES - SCAN_OVERLAP_BYTES) {
    const rawEnd = Math.min(bufOrStr.length, start + SCAN_CHUNK_BYTES)
    const end = rawEnd >= bufOrStr.length ? rawEnd : utf8SafeEnd(bufOrStr, start, rawEnd)
    if (matchesAny(bufOrStr.toString('utf8', start, end))) return true
    if (rawEnd >= bufOrStr.length) break
  }
  return false
}
