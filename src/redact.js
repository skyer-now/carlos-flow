/**
 * 统一脱敏（阶段二）。
 *
 * 只有一份实现：失败记忆写入、质检单导出、CLI 输出都调用它，
 * 避免两套正则各漏一半（独立审查发现的真实问题）。
 *
 * 原则：
 * - 保守：宁可多遮，不可漏遮；
 * - 保留可定位信息：绝对路径只保留最后一段文件名，文件名与行号仍可用于排查；
 * - 不处理换行结构，调用方负责裁剪长度。
 */
const CREDENTIAL_PATTERNS = [
  // 常见令牌形态
  [/\b(gh[pousr]_[A-Za-z0-9]{10,})\b/g, '<凭据>'],
  [/\b(github_pat_[A-Za-z0-9_]{10,})\b/g, '<凭据>'],
  [/\b(AKIA[0-9A-Z]{16})\b/g, '<凭据>'],
  [/\b(xox[baprs]-[A-Za-z0-9-]{8,})\b/g, '<凭据>'],
  [/\bsk-[A-Za-z0-9_-]{10,}\b/g, '<凭据>'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer <凭据>'],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic <凭据>'],
  // 私钥块整体遮掉，避免残留 base64 片段（含 OPENSSH / PGP 的 BLOCK 变体）。
  // 末尾允许 $ 兑底：被截断的私钥（只有 BEGIN 没有 END）同样整体遮掉。
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, '<私钥>'],
  // URL 内嵌凭据：https://user:pass@host、postgres://u:p@host/db（保留协议与主机，便于定位）
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1<凭据>@'],
  // webhook 地址：URL 本身就是凭据
  [/https?:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g, '<webhook>'],
  [/https?:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/[0-9]+\/[A-Za-z0-9_-]+/g, '<webhook>'],
  // JWT：三段式 base64url，头部固定以 eyJ 开头
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<凭据>'],
  // 其他厂商令牌：Google API Key、Stripe 密钥、npm 令牌、Twilio 密钥
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, '<凭据>'],
  [/\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z_]{10,}\b/g, '<凭据>'],
  [/\bnpm_[0-9A-Za-z]{30,}\b/g, '<凭据>'],
  [/\bSK[0-9a-fA-F]{32}\b/g, '<凭据>'],
  // 键值与自然语言引述形态：兼顾带引号的多词值（"foo bar"）、全半角引号与反引号、带转义引号、未闭合值、反斜杠续行与截断未配对反斜杠、JSON、命令行与自然语言（支持全角冒号与跨行）
  // 英文键名使用单词边界 \b 防止 compass=enabled / bypass=enabled 等普通变量被误伤
  [
    /((?:"|'|`|“|‘)?\b(?:password|passwd|passphrase|pass|pwd|token|secret|api[_-]?key|auth|authorization|access[_-]?key|private[_-]?key|accountkey|connection[_-]?string|auth[_-]?token)\b(?:"|'|`|”|’)?\s*(?:[:=：＝]|\s+is\s+|\s+was\s+set\s+to\s+|\s+was\s+|\s+set\s+to\s+|\s+changed\s+to\s+|是|为|设为|重置为|改成)\s*)(?:"(?:\\(?:[\s\S]|$)|[^"\\])*(?:"|$)|'(?:\\(?:[\s\S]|$)|[^'\\])*(?:'|$)|`(?:\\(?:[\s\S]|$)|[^`\\])*(?:`|$)|“(?:\\(?:[\s\S]|$)|[^”\\])*(?:”|$)|‘(?:\\(?:[\s\S]|$)|[^’\\])*(?:’|$)|[^\s"',;“”‘’}]+)/gi,
    '$1<凭据>',
  ],
  [
    /((?:密码|口令|密钥|令牌|私钥)\s*(?:[:=：＝]|是|为|设为|重置为|改成)\s*)(?:"(?:\\(?:[\s\S]|$)|[^"\\])*(?:"|$)|'(?:\\(?:[\s\S]|$)|[^'\\])*(?:'|$)|`(?:\\(?:[\s\S]|$)|[^`\\])*(?:`|$)|“(?:\\(?:[\s\S]|$)|[^”\\])*(?:”|$)|‘(?:\\(?:[\s\S]|$)|[^’\\])*(?:’|$)|[^\s"',;“”‘’}]+)/gi,
    '$1<凭据>',
  ],
]

/**
 * 敏感键判定（唯一一份）：state.js 的字段脱敏与 judge/ledger.js 的账本字段共用。
 *
 * 口径（2026-12-10 恢复）：
 *   · 规范化后**精确命中**敏感名；
 *   · 或命中明确后缀（token/secret/password/…），要求比后缀更长，避免空键全命中；
 *   · 或分隔段里出现独立的 key（db_key / apiKey / private_key），不误伤 monkey / hockey。
 * 不采用「子串包含 pass/token」的宽口径：那会把 verify_passed 整值换成字符串，
 * 破坏布尔语义，也会让 bypassToken 这类令牌漏脱敏。
 */
const SENSITIVE_KEY_EXACT = new Set([
  'password', 'passwd', 'pwd', 'passphrase', 'token', 'secret', 'credential', 'credentials',
  'cookie', 'authorization', 'auth', 'key', 'apikey', 'apitoken', 'accesskey', 'privatekey',
  'secretkey', 'signingkey', 'encryptionkey', 'accountkey', 'connectionstring', 'authtoken',
  'accesstoken', 'refreshtoken', 'clientsecret', 'sessiontoken', 'bypasstoken', 'bearer', 'npmtoken',
])
const SENSITIVE_KEY_SUFFIX = [
  'token', 'secret', 'password', 'passwd', 'credential', 'credentials', 'cookie',
  'apikey', 'accesskey', 'privatekey', 'secretkey', 'signingkey', 'authtoken', 'clientsecret',
]

function keySegments(k) {
  return String(k)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

export function isSensitiveKey(k) {
  try {
    if (typeof k !== 'string' || k === '') return false
    const n = k.toLowerCase().replace(/[^a-z0-9]/g, '')
    if (SENSITIVE_KEY_EXACT.has(n)) return true
    if (SENSITIVE_KEY_SUFFIX.some((sfx) => n.length > sfx.length && n.endsWith(sfx))) return true
    const segs = keySegments(k)
    if (segs.length > 1 && segs.includes('key')) return true
    return false
  } catch {
    return false
  }
}

function baseName(p) {
  const parts = String(p).split(/[\\/]/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : ''
}

export function redact(text) {
  let s = String(text == null ? '' : text)
  // eslint-disable-next-line no-control-regex
  s = s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')

  // 用户主目录：只保留最后一段文件名，不露目录结构
  // 用户主目录：保留最后一段文件名；路径恰好止于用户目录时不回填（否则会漏出用户名）
  s = s.replace(/([A-Za-z]:\\Users\\[^\\\s"'<>|]+)(\\[^\s"'<>|]+)?/gi, (m, base, rest) => (rest ? `<用户目录>/${baseName(rest)}` : '<用户目录>'))
  s = s.replace(/([A-Za-z]:\\Documents and Settings\\[^\\\s"'<>|]+)(\\[^\s"'<>|]+)?/gi, (m, base, rest) => (rest ? `<用户目录>/${baseName(rest)}` : '<用户目录>'))
  s = s.replace(/(\/(?:Users|home)\/[^/\s"'<>|]+)(\/[^\s"'<>|]+)?/g, (m, base, rest) => (rest ? `<用户目录>/${baseName(rest)}` : '<用户目录>'))

  // UNC（\\server\share\...）与盘符路径：只保留最后一段
  s = s.replace(/\\\\[^\s"'<>|]+/g, (m) => `<绝对路径>/${baseName(m)}`)
  s = s.replace(/[A-Za-z]:\\[^\s"'<>|]+/g, (m) => `<绝对路径>/${baseName(m)}`)
  // 盘符 + 正斜杠（D:/a/b）也要按整段路径处理，否则会留下“D:”前缀。
  s = s.replace(/(?<![A-Za-z])[A-Za-z]:\/[^\s"'<>|]+/g, (m) => `<绝对路径>/${baseName(m)}`)

  // 其余 POSIX 绝对路径（至少两段）：只留最后一段；不要求带扩展名（/tmp/cf-home/flow 也要脱敏）。
  s = s.replace(/(^|[\s"'(=:])\/(?:[\w.@+-]+\/)+[\w.@+-]+/g, (m, lead) => {
    return `${lead}<绝对路径>/${baseName(String(m).slice(lead.length))}`
  })

  for (const [re, rep] of CREDENTIAL_PATTERNS) s = s.replace(re, rep)
  return s
}

/**
 * 仅对文本中的凭据/密钥/令牌进行脱敏（不破坏文件系统路径）。
 * 用于 state.json, ledger.jsonl, audit.jsonl 等需要保留项目绝对路径的内部状态落盘。
 */
export function redactCredentials(text) {
  let s = String(text == null ? '' : text)
  // eslint-disable-next-line no-control-regex
  s = s.replace(/\[[0-9;]*[A-Za-z]/g, '')
  for (const [re, rep] of CREDENTIAL_PATTERNS) s = s.replace(re, rep)
  return s
}
