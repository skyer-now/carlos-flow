#!/usr/bin/env node
// 推送/发布前隐私过滤门禁（零外部依赖，fail-closed）。
//
// 防的是什么：
//   - 本机/个人目录路径（家目录、文档/桌面/下载、当前机器工具链、仓库及证据目录）
//   - API key / Token / 私钥 / 带密码的 URL 等凭据字面量
//   - 私有发布站点、监控看板/管理入口等不应公开的链接（支持本地私密配置与已泄露地址哈希）
//
// 设计边界：
//   - 默认扫描当前工作区所有被跟踪文件 + 未忽略的新文件，不读取忽略文件（私密配置本身不入库）；
//   - 私密配置可放 `$CARLOS_FLOW_HOME/privacy-guard.json`（推荐）或环境变量
//     CARLOS_FLOW_PRIVACY_GUARD_JSON / CARLOS_FLOW_PRIVACY_GUARD（文件路径）；
//     仓库内不放真实私有地址或密钥。
//   - 输出只报文件、行号、规则与脱敏摘要，不回显命中的密钥/URL 原文。
//   - 缺省配置、配置损坏、git 不可用都按失败处理，不静默放行。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DEFAULT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const MAX_FILE_BYTES = 2 * 1024 * 1024

// 已实际泄露过的私有管理入口主机 / 看板 URL 的 SHA-256（只存哈希，不回填明文）。
// 命中后应视为旧地址再次进入公开产物，必须在外部彻底吊销/轮换入口。
export const KNOWN_PRIVATE_HASHES = Object.freeze(new Set([
  '04cd65cf0ab88a1c42d15179df7967e47426cd4b9f29158d1c1ae97a5130df3a', // 旧私有 Worker 主机
  '0e561514f456eb79b015ef2cba5e899d02cb00a223fc367fde29dd72ba3dd0c5', // 旧监控看板 URL
]))

// 规则代号清单（文档 docs/PRIVACY_RELEASE_GUARD.md 必须逐项覆盖，回归测试会核对）。
export const PRIVACY_RULE_CODES = Object.freeze([
  'personal_path', 'private_path', 'document_path', 'unc_path',
  'openai_key', 'anthropic_key', 'github_token', 'gitlab_token', 'npm_token', 'pypi_token',
  'huggingface_token', 'aws_access_key', 'aliyun_access_key', 'tencent_secret_id', 'twilio_key',
  'google_api_key', 'stripe_key', 'slack_token', 'slack_webhook', 'discord_webhook',
  'sendgrid_key', 'private_key_block', 'jwt_token', 'bearer_token', 'basic_auth',
  'secret_assignment', 'email_address', 'phone_number',
  'private_url', 'private_host', 'sensitive_path', 'private_regex',
])

const PLACEHOLDER_RE = /(?:<[^>\n]+>|\[[A-Za-z0-9 _-]+\]|\b(?:example|sample|placeholder|fixture|synthetic|dummy|redacted|your[-_ ]?(?:key|token|secret|url|host|path|name)|changeme|replace[-_ ]?me|todo|not[-_ ]?a[-_ ]?real)\b|(?:^|[^a-z0-9])(?:xxx+|x{3,}|\*{3,}|\.{3,})(?:[^a-z0-9]|$))/i
const SYNTHETIC_VALUE_RE = /(?:abcdef|012345|123456|hunter2|password123|secret123|dummy|fixture|synthetic|example|placeholder|prepare|fixture-only|test[-_ ]?only)/i
const DOC_PATH_RE = /\b[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/][^\\/\s"'`<>]+[\\/](?:Documents|Desktop|Downloads|OneDrive|iCloud Drive|文档|桌面|下载)(?:[\\/]|$)/gi
const POSIX_DOC_PATH_RE = /(?:\/(?:Users|home)\/[^/\s"'`<>]+|\/mnt\/[a-z]\/Users\/[^/\s"'`<>]+)\/(?:Documents|Desktop|Downloads|OneDrive|iCloud Drive)(?:\/|$)/gi
const WIN_USER_PATH_RE = /\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`<>]+/gi
const UNC_PATH_RE = /\\\\[^\\\s"'`<>]+\\[^\\\s"'`<>]+/g

const SECRET_RULES = [
  { code: 'openai_key', re: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
  { code: 'anthropic_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { code: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { code: 'gitlab_token', re: /\bglpat-[A-Za-z0-9_-]{16,}\b/g },
  { code: 'npm_token', re: /\bnpm_[A-Za-z0-9]{20,}\b/g },
  { code: 'pypi_token', re: /\bpypi-[A-Za-z0-9_-]{20,}\b/g },
  { code: 'huggingface_token', re: /\bhf_[A-Za-z0-9]{20,}\b/g },
  { code: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { code: 'aliyun_access_key', re: /\bLTAI[A-Za-z0-9]{12,}\b/g },
  { code: 'tencent_secret_id', re: /\bAKID[A-Za-z0-9]{16,}\b/g },
  { code: 'twilio_key', re: /\bSK[0-9a-fA-F]{32}\b/g },
  { code: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{20,}\b/g },
  { code: 'stripe_key', re: /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { code: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { code: 'slack_webhook', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/-]+/gi },
  { code: 'discord_webhook', re: /https:\/\/discord(?:app)?\.com\/api\/webhooks\/[0-9]+\/[A-Za-z0-9_-]+/gi },
  { code: 'sendgrid_key', re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g },
  { code: 'private_key_block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g },
  { code: 'jwt_token', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { code: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/gi },
  { code: 'basic_auth', re: /\bBasic\s+[A-Za-z0-9+/=]{12,}/gi },
]
// 显式键名赋值（只匹配引号字面量，避免把环境变量读取误报为硬编码）
const ASSIGNMENT_RE = /\b(?:api[_-]?key|apikey|access[_-]?key|secret[_-]?key|aws[_-]?secret[_-]?access[_-]?key|secret[_-]?access[_-]?key|client[_-]?secret|app[_-]?secret|webhook[_-]?secret|signing[_-]?key|encryption[_-]?key|account[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|session[_-]?token|dashboard[_-]?key|ingest[_-]?key|npm[_-]?token|github[_-]?token|private[_-]?key|passphrase|password|passwd|pwd|token|secret|auth|authorization|cookie|credential|credentials|connection[_-]?string|database[_-]?url|dsn)\b\s*[:=]\s*(['"`])([^'"`]{8,})\1/gi
// .npmrc 等非引号键值：_authToken=... / _auth=... / _password=...
const UNQUOTED_AUTH_RE = /(?:^|[\s;:/])(?:_authToken|_auth|_password)\s*=\s*([^\s#]{8,})/gi
const URL_RE = /\bhttps?:\/\/[^\s"'`<>()[\]{}]+/gi
const HOST_TOKEN_RE = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,63})\b/gi
const URL_SECRET_PARAM_RE = /[?&#](?:key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret|session[_-]?token|token|secret|password|passwd|pwd|auth|authorization|signature|sig|session|jwt)=([^&#\s]{6,})/i
const URL_USERINFO_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s/@]+@/i
const PRIVATE_SCHEME_RE = /\b(?:s3|gs|az|r2):\/\/[^\s"'`<>]+/gi
const PRIVATE_HOST_SUFFIXES = ['workers.dev', 'pages.dev', 'trycloudflare.com', 'ngrok.io', 'ngrok-free.app', 'ngrok-free.dev', 'loca.lt', 'serveo.net', 'localhost.run', 'internal', 'local', 'lan', 'home.arpa', 'intranet', 'corp', 'localdomain']
const ADMIN_CONSOLE_HOSTS = ['dash.cloudflare.com', 'console.cloudflare.com', 'console.aws.amazon.com', 'console.cloud.google.com', 'console.cloud.tencent.com', 'console.aliyun.com', 'dash.vercel.com', 'dashboard.render.com', 'app.netlify.com', 'dashboard.fly.io', 'railway.app', 'supabase.com']
const ADMIN_PATH_RE = /\/(?:dashboard|admin|administrator|stats|metrics|monitor(?:ing)?|console|manage(?:ment)?|internal|_internal|debug|actuator|grafana|prometheus|kibana)(?:\/|$)/i
const PRIVATE_IP_RE = /^(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/i
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}\b/g
const MOBILE_CN_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g
const SENSITIVE_PATH_RE = /(?:^|\/)(?:\.wrangler(?:\/|$)|wrangler-account\.json$|\.dev\.vars(?:\.|$)|\.netrc$|\.pypirc$|\.git-credentials$|\.htpasswd$|\.npmrc\.(?:local|private)$|\.env(?:\.(?!(?:example|sample|template)$)[^/]*)?$|credentials(?:\.json)?$|service-account[^/]*\.json$|id_(?:rsa|ed25519)(?:\.pub)?$|[^/]+\.(?:pem|key|p12|pfx|jks|keystore)$)/i

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex')
const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '')
const lowerNorm = (p) => (process.platform === 'win32' ? normPath(p).toLowerCase() : normPath(p))

function asStringArray(v) {
  return Array.isArray(v) ? v.map((x) => String(x || '').trim()).filter(Boolean) : []
}

/** 读取并校验私密守卫配置；环境变量优先级最高。配置错误返回 fail-closed。 */
export function loadPrivacyConfig({ env = process.env, root = DEFAULT_ROOT, home = os.homedir() } = {}) {
  let raw = null
  let source = 'default'
  if (typeof env.CARLOS_FLOW_PRIVACY_GUARD_JSON === 'string' && env.CARLOS_FLOW_PRIVACY_GUARD_JSON.trim()) {
    raw = env.CARLOS_FLOW_PRIVACY_GUARD_JSON
    source = 'env:json'
  } else {
    const explicit = typeof env.CARLOS_FLOW_PRIVACY_GUARD === 'string' && env.CARLOS_FLOW_PRIVACY_GUARD.trim()
    const flowHome = env.CARLOS_FLOW_HOME && String(env.CARLOS_FLOW_HOME).trim()
      ? env.CARLOS_FLOW_HOME
      : path.join(home, '.carlos-flow')
    const candidates = explicit
      ? [env.CARLOS_FLOW_PRIVACY_GUARD]
      : [path.join(flowHome, 'privacy-guard.json'), path.join(root, '.carlos-flow-privacy.json')]
    for (const file of candidates) {
      if (fs.existsSync(file)) {
        try { raw = fs.readFileSync(file, 'utf8'); source = file } catch (e) {
          return { ok: false, source, error: `私密守卫配置不可读：${e && e.code ? e.code : 'UNKNOWN'}` }
        }
        break
      }
    }
    if (explicit && raw === null) return { ok: false, source, error: 'CARLOS_FLOW_PRIVACY_GUARD 指向的文件不存在' }
  }
  const config = {
    version: 1,
    deny_hosts: [],
    deny_url_prefixes: [],
    deny_paths: [],
    deny_regex: [],
    allow_url_prefixes: [],
  }
  if (raw !== null) {
    let parsed
    try { parsed = JSON.parse(raw) } catch { return { ok: false, source, error: '私密守卫配置不是合法 JSON' } }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, source, error: '私密守卫配置必须是 JSON 对象' }
    }
    if (parsed.version !== 1) return { ok: false, source, error: '私密守卫配置 version 必须是 1' }
    for (const key of ['deny_hosts', 'deny_url_prefixes', 'deny_paths', 'deny_regex', 'allow_url_prefixes']) {
      if (parsed[key] !== undefined && (!Array.isArray(parsed[key]) || parsed[key].some((x) => typeof x !== 'string' || !x.trim()))) {
        return { ok: false, source, error: `私密守卫配置 ${key} 必须是非空字符串数组` }
      }
      config[key] = asStringArray(parsed[key])
    }
    const compiled = []
    for (const src of config.deny_regex) {
      try { compiled.push(new RegExp(src, 'i')) } catch { return { ok: false, source, error: `deny_regex 含非法正则：${src}` } }
    }
    config._compiledRegex = compiled
  }
  config._source = source
  return { ok: true, source, config }
}

/** 运行时推导当前机器的私有路径，绝不把实际路径写死进仓库。 */
export function runtimePrivatePaths({ root = DEFAULT_ROOT, home = os.homedir(), env = process.env } = {}) {
  const list = []
  const add = (p) => {
    const n = normPath(p)
    if (n.length < 4) return
    if (!list.some((x) => lowerNorm(x) === lowerNorm(n))) list.push(n)
  }
  try { add(home) } catch { /* 可吞：无家目录时不追加 */ }
  for (const name of ['Documents', 'Desktop', 'Downloads', 'OneDrive', 'iCloud Drive', '文档', '桌面', '下载']) {
    try { add(path.join(home, name)) } catch { /* 可吞：非法家目录段忽略 */ }
  }
  try { add(path.dirname(process.execPath)) } catch { /* 可吞：无 execPath 忽略 */ }
  try { add(path.dirname(path.dirname(process.execPath))) } catch { /* 可吞：无 execPath 忽略 */ }
  add(root)
  add(path.dirname(root))
  if (env.USERPROFILE) add(env.USERPROFILE)
  if (env.HOME) add(env.HOME)
  // Git Bash / MSYS 与 WSL 会把「盘符:/目录」写成 /<盘>/目录、/mnt/<盘>/目录，同一目录换写法也要识别。
  for (const p of [...list]) {
    const m = /^([A-Za-z]):\/(.+)$/.exec(p)
    if (!m) continue
    add(`/${m[1].toLowerCase()}/${m[2]}`)
    add(`/mnt/${m[1].toLowerCase()}/${m[2]}`)
  }
  return list
}

const GENERIC_HOSTNAMES = new Set(['localhost', 'desktop', 'laptop', 'ubuntu', 'debian', 'fedora', 'runner', 'macbook', 'raspberrypi', 'codespaces', 'docker', 'container'])

/** 运行时推导本机主机名（不写死进仓库）；过短或通用的名字不参与匹配，避免误报。 */
export function runtimeMachineNames({ hostname = os.hostname() } = {}) {
  const name = String(hostname || '').trim().replace(/\.local$/i, '')
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{4,62}$/.test(name) || GENERIC_HOSTNAMES.has(name.toLowerCase())) return []
  return [name]
}

const MSYS_USER_PATH_RE = /(?:^|[^A-Za-z0-9_.~-])(\/(?:mnt\/)?[A-Za-z]\/Users\/[^/\s"'`<>]+)/gi
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const machineNameRegexes = (names) => names.map((n) => new RegExp(`(?:^|[^A-Za-z0-9-])${escapeRegExp(n)}(?:$|[^A-Za-z0-9-])`, 'i'))
// 未显式传入主机名时按进程缓存，避免每个文件重复取主机名并重建正则。
let defaultMachineRegexes = null

function looksPlaceholder(text) {
  return PLACEHOLDER_RE.test(String(text || '')) || SYNTHETIC_VALUE_RE.test(String(text || ''))
}

function isSyntheticFixtureMatch(value, line, rel) {
  if (looksPlaceholder(value) || looksPlaceholder(line)) return true
  if (/^(?:test|tests|fixtures?)\//i.test(rel)) {
    // 测试夹具中常见的假用户/假值与明显占位；真正随机长密钥仍会被拦。
    if (SYNTHETIC_VALUE_RE.test(value) || /ABCDEF|AAAA|012345|123456|xxxx|dummy|fake/i.test(value)) return true
    if (/\bUsers[\\/](?:alice|bob|user|example|test|runner|runneradmin|you)(?:[\\/]|\b)/i.test(value) ||
        /\/(?:Users|home)\/(?:alice|bob|user|example|test|runner|runneradmin|you)(?:\/|\b)/i.test(value)) return true
    const um = /\bUsers[\\/]([^\\/]+)/i.exec(value)
    if (um && (um[1].length <= 2 || /(?:test|user|demo|sample|fake|dummy|example|you)/i.test(um[1]))) return true
  }
  return false
}

function hostMatches(host, denyHosts) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '')
  if (!h) return false
  if (KNOWN_PRIVATE_HASHES.has(sha256(h))) return true
  for (const raw of denyHosts) {
    const d = String(raw).toLowerCase().replace(/\.$/, '')
    if (h === d || h.endsWith('.' + d)) return true
  }
  return false
}
function genericPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '')
  if (!h) return false
  if (PRIVATE_IP_RE.test(h)) return true
  if (ADMIN_CONSOLE_HOSTS.some((x) => h === x || h.endsWith('.' + x))) return true
  return PRIVATE_HOST_SUFFIXES.some((suf) => h === suf || h.endsWith('.' + suf))
}

/** 敏感文件名规则：这些文件默认不应进入公开仓库（模板例外）。 */
export function sensitivePathReason(rel) {
  const p = String(rel || '').replace(/\\/g, '/')
  if (/\.env\.(?:example|sample|template)$/i.test(p)) return ''
  if (SENSITIVE_PATH_RE.test(p)) return '敏感文件名（密钥/环境变量/凭据/部署缓存/私钥容器）不得入库'
  return ''
}

export function scanTextForPrivacy(rel, text, context = {}) {
  const findings = []
  const config = context.config || { deny_hosts: [], deny_url_prefixes: [], deny_paths: [], deny_regex: [], allow_url_prefixes: [] }
  const runtimePaths = context.runtimePaths || runtimePrivatePaths({ root: context.root })
  const lines = String(text || '').split(/\r?\n/)
  // 测试夹具文件显式声明后，密钥模式只跳过“合成夹具值”，路径/私有 URL 仍照常扫描。
  const syntheticFixtureFile = /^(?:test|tests|fixtures?)\//i.test(rel) &&
    /privacy-guard:\s*synthetic-fixtures/i.test(lines.slice(0, 30).join('\n'))
  const normalizedRuntime = runtimePaths.map((p) => ({ raw: p, key: lowerNorm(p) })).filter((x) => x.key)
  const machineNames = context.machineNames
    ? machineNameRegexes(context.machineNames)
    : (defaultMachineRegexes ||= machineNameRegexes(runtimeMachineNames()))
  const denyPaths = (config.deny_paths || []).map((p) => ({ raw: p, key: lowerNorm(p) })).filter((x) => x.key)
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]
    if (!rawLine || rawLine.length > 4000) continue
    const lowerLine = process.platform === 'win32' ? rawLine.replace(/\\/g, '/').toLowerCase() : rawLine.replace(/\\/g, '/')
    const lineNo = i + 1

    // 1) 运行时推导的私有路径 / 配置中的私有目录
    for (const p of normalizedRuntime) {
      if (p.key.length >= 4 && lowerLine.includes(p.key)) {
        findings.push({ file: rel, line: lineNo, code: 'personal_path', message: '包含本机/个人目录路径（原文已隐藏）' })
        break
      }
    }
    if (!findings.some((f) => f.line === lineNo && f.code === 'personal_path')) {
      for (const p of denyPaths) {
        if (p.key.length >= 4 && lowerLine.includes(p.key)) {
          findings.push({ file: rel, line: lineNo, code: 'private_path', message: '包含私密配置禁止公开的目录路径（原文已隐藏）' })
          break
        }
      }
    }
    // 1b) 本机主机名（运行时推导，按完整词匹配）
    if (!findings.some((f) => f.line === lineNo && f.code === 'personal_path') && machineNames.some((re) => re.test(rawLine))) {
      findings.push({ file: rel, line: lineNo, code: 'personal_path', message: '包含本机主机名（原文已隐藏）' })
    }
    // 2) 通用文档目录路径（排除占位符/合成夹具）
    for (const re of [DOC_PATH_RE, POSIX_DOC_PATH_RE]) {
      re.lastIndex = 0
      let m
      while ((m = re.exec(rawLine))) {
        if (!isSyntheticFixtureMatch(m[0], rawLine, rel)) {
          findings.push({ file: rel, line: lineNo, code: 'document_path', message: '包含真实用户文档/桌面/下载目录路径（原文已隐藏）' })
          break
        }
      }
      if (findings.some((f) => f.line === lineNo && f.code === 'document_path')) break
    }
    if (!findings.some((f) => f.line === lineNo && f.code === 'document_path')) {
      WIN_USER_PATH_RE.lastIndex = 0
      let m
      while ((m = WIN_USER_PATH_RE.exec(rawLine))) {
        if (!isSyntheticFixtureMatch(m[0], rawLine, rel)) {
          findings.push({ file: rel, line: lineNo, code: 'personal_path', message: '包含具体 Windows 用户目录路径（原文已隐藏）' })
          break
        }
      }
    }
    if (!findings.some((f) => f.line === lineNo && (f.code === 'document_path' || f.code === 'personal_path'))) {
      MSYS_USER_PATH_RE.lastIndex = 0
      let m
      while ((m = MSYS_USER_PATH_RE.exec(rawLine))) {
        if (!isSyntheticFixtureMatch(m[1], rawLine, rel)) {
          findings.push({ file: rel, line: lineNo, code: 'personal_path', message: '包含 Git Bash/WSL 写法的具体用户目录路径（原文已隐藏）' })
          break
        }
      }
    }
    // 2b) UNC 网络共享路径（仅在文档/配置文本中检查，避免误伤 JS 转义字符串）
    if (!syntheticFixtureFile && /\.(?:md|markdown|txt|rst|adoc|json|jsonl|yml|yaml|toml|ini|cfg|conf)$/i.test(rel)) {
      UNC_PATH_RE.lastIndex = 0
      let um
      while ((um = UNC_PATH_RE.exec(rawLine))) {
        if (!isSyntheticFixtureMatch(um[0], rawLine, rel)) {
          findings.push({ file: rel, line: lineNo, code: 'unc_path', message: '包含 UNC 网络共享路径（原文已隐藏）' })
          break
        }
      }
    }
    // 3) API key / Token / 私钥字面量
    for (const rule of syntheticFixtureFile ? [] : SECRET_RULES) {
      rule.re.lastIndex = 0
      let m
      while ((m = rule.re.exec(rawLine))) {
        if (isSyntheticFixtureMatch(m[0], rawLine, rel)) continue
        findings.push({ file: rel, line: lineNo, code: rule.code, message: `疑似凭据字面量（${rule.code}，值已隐藏）` })
        break
      }
      if (findings.some((f) => f.line === lineNo && f.code === rule.code)) break
    }
    ASSIGNMENT_RE.lastIndex = 0
    let am
    while ((am = ASSIGNMENT_RE.exec(rawLine))) {
      const value = am[2] || ''
      if (isSyntheticFixtureMatch(value, rawLine, rel)) continue
      if (/^(?:process\.env|import\.meta\.env|os\.environ|getenv|undefined|null|true|false|\[REDACTED\])/i.test(value)) continue
      if (/\$\{|\$\(|^<|^\[|^[A-Z_]+$/.test(value)) continue
      if (syntheticFixtureFile) continue
      findings.push({ file: rel, line: lineNo, code: 'secret_assignment', message: '疑似密钥/API key 赋值字面量（值已隐藏）' })
      break
    }
    if (!syntheticFixtureFile) {
      UNQUOTED_AUTH_RE.lastIndex = 0
      let uq
      while ((uq = UNQUOTED_AUTH_RE.exec(rawLine))) {
        const value = uq[1] || ''
        if (/^#/.test(rawLine.trim())) continue
        if (/^\$\{|^\$|^<|^\[|^[A-Z_]+$/.test(value)) continue
        if (isSyntheticFixtureMatch(value, rawLine, rel)) continue
        findings.push({ file: rel, line: lineNo, code: 'secret_assignment', message: '疑似非引号密钥赋值（值已隐藏）' })
        break
      }
    }
    // 3b) 非占位个人邮箱 / 手机号（联系方式默认不进公开仓库）
    if (!syntheticFixtureFile) {
      for (const rule of [{ code: 'email_address', re: EMAIL_RE, msg: '包含个人邮箱地址（原文已隐藏）' }, { code: 'phone_number', re: MOBILE_CN_RE, msg: '包含疑似手机号（原文已隐藏）' }]) {
        rule.re.lastIndex = 0
        let mm
        while ((mm = rule.re.exec(rawLine))) {
          if (isSyntheticFixtureMatch(mm[0], rawLine, rel)) continue
          if (rule.code === 'email_address' && /@(?:example\.|.*\.invalid$|.*\.test$|.*\.localhost$)/i.test(mm[0])) continue
          findings.push({ file: rel, line: lineNo, code: rule.code, message: rule.msg })
          break
        }
      }
    }
    // 4) 私有 URL / 主机 / 看板或管理入口
    const allowPrefixes = (config.allow_url_prefixes || []).map((x) => x.toLowerCase())
    PRIVATE_SCHEME_RE.lastIndex = 0
    let sm
    while ((sm = PRIVATE_SCHEME_RE.exec(rawLine))) {
      if (syntheticFixtureFile || isSyntheticFixtureMatch(sm[0], rawLine, rel)) continue
      findings.push({ file: rel, line: lineNo, code: 'private_url', message: '包含对象存储/云资源私有 URI（scheme://，原文已隐藏）' })
      break
    }
    URL_RE.lastIndex = 0
    let um
    while ((um = URL_RE.exec(rawLine))) {
      const url = um[0].replace(/[),.;，。；）]+$/, '')
      const lowerUrl = url.toLowerCase()
      if (allowPrefixes.some((p) => lowerUrl.startsWith(p))) continue
      let parsed
      try { parsed = new URL(url) } catch { continue }
      const host = parsed.hostname.toLowerCase()
      const normalizedUrl = url.replace(/\/+$/, '').toLowerCase()
      const explicitDenied = KNOWN_PRIVATE_HASHES.has(sha256(normalizedUrl)) || hostMatches(host, config.deny_hosts) ||
        (config.deny_url_prefixes || []).some((p) => lowerUrl.startsWith(p.toLowerCase()))
      if (!explicitDenied && syntheticFixtureFile) continue
      if (!explicitDenied && isSyntheticFixtureMatch(url, rawLine, rel)) continue
      if (!explicitDenied && URL_USERINFO_RE.test(url)) {
        try {
          const sample = new URL(url)
          const sampleUser = /^(?:user|username|u|admin|demo)$/i.test(sample.username)
          const samplePass = /^(?:pass|password|pwd|p|secret|token|example)$/i.test(sample.password)
          if (sampleUser && samplePass) continue
        } catch { /* 可吞：解析失败继续按普通 URL 规则检查 */ }
      }
      const genericDenied = !explicitDenied && !syntheticFixtureFile && (
        genericPrivateHost(host) ||
        ADMIN_PATH_RE.test(parsed.pathname || '') ||
        URL_SECRET_PARAM_RE.test(url) ||
        URL_USERINFO_RE.test(url)
      )
      if (explicitDenied || genericDenied) {
        findings.push({ file: rel, line: lineNo, code: 'private_url', message: '包含私有发布站点/监控看板/管理入口/带密钥或内网目标的 URL（原文已隐藏）' })
        break
      }
    }
    // 裸主机名按私密主机哈希/配置拦截（无协议头的文档/注释同样危险）；通用内网/隧道后缀仅在 URL 中判断，避免误伤文件后缀。
    if (!findings.some((f) => f.line === lineNo && f.code === 'private_url')) {
      HOST_TOKEN_RE.lastIndex = 0
      let hm
      while ((hm = HOST_TOKEN_RE.exec(rawLine))) {
        const token = hm[0].toLowerCase().replace(/\.$/, '')
        if (token.endsWith('.md') || token.endsWith('.js') || token.endsWith('.json') || token.endsWith('.mjs')) continue
        if (KNOWN_PRIVATE_HASHES.has(sha256(token)) || hostMatches(token, config.deny_hosts)) {
          findings.push({ file: rel, line: lineNo, code: 'private_host', message: '包含私有管理/监控主机名（原文已隐藏）' })
          break
        }
      }
    }
    // 5) 自定义正则
    for (const re of config._compiledRegex || []) {
      re.lastIndex = 0
      if (re.test(rawLine)) {
        findings.push({ file: rel, line: lineNo, code: 'private_regex', message: '命中私密配置的自定义拦截规则（原文已隐藏）' })
        break
      }
    }
  }
  return findings
}

export function scanPaths(files, { root = DEFAULT_ROOT, config, runtimePaths } = {}) {
  const resolvedConfig = config || loadPrivacyConfig({ root }).config || {}
  const runtime = runtimePaths || runtimePrivatePaths({ root })
  const findings = []
  for (const { rel, abs } of files) {
    const pathReason = sensitivePathReason(rel)
    if (pathReason) findings.push({ file: rel, line: 1, code: 'sensitive_path', message: pathReason })
    let buf
    try {
      const st = fs.statSync(abs)
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue
      buf = fs.readFileSync(abs)
    } catch { continue }
    if (buf.includes(0)) continue // 二进制/媒体文件不做文本规则匹配
    findings.push(...scanTextForPrivacy(rel, buf.toString('utf8'), { root, config: resolvedConfig, runtimePaths: runtime }))
  }
  return findings
}

function git(root, args) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024 })
  return { ok: r.status === 0, out: r.stdout || '', err: r.stderr || '' }
}

function collectWorktreeFiles(root) {
  const listed = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
  if (!listed.ok) return { ok: false, error: listed.err || 'git ls-files 失败' }
  const rels = [...new Set(listed.out.split('\0').filter(Boolean))]
  return { ok: true, files: rels.map((rel) => ({ rel: rel.replace(/\\/g, '/'), abs: path.join(root, rel) })) }
}

function collectRangeFiles(root, range) {
  if (!/^[A-Za-z0-9_./^~@{}-]+\.\.[A-Za-z0-9_./^~@{}-]+$/.test(range)) return { ok: false, error: `非法提交范围：${range}` }
  const commits = git(root, ['rev-list', '--reverse', range])
  if (!commits.ok) return { ok: false, error: commits.err || 'git rev-list 失败' }
  const files = []
  const seen = new Set()
  for (const commit of commits.out.split(/\r?\n/).filter(Boolean)) {
    const changed = git(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--diff-filter=ACMR', commit])
    if (!changed.ok) return { ok: false, error: changed.err || `git diff-tree 失败：${commit}` }
    for (const rel of changed.out.split(/\r?\n/).filter(Boolean)) {
      const key = `${commit}\0${rel}`
      if (seen.has(key)) continue
      seen.add(key)
      const shown = git(root, ['show', `${commit}:${rel}`])
      if (!shown.ok) continue
      if (shown.out.length > MAX_FILE_BYTES || shown.out.includes('\u0000')) continue
      files.push({ rel, abs: null, text: shown.out })
    }
  }
  return { ok: true, files }
}

function relRedact(s) {
  // 只展示文件名与规则，不把命中的原文或私有路径回显到日志。
  return String(s).replace(/[A-Za-z]:[\\/][^\s]+|\/(?:Users|home)\/[^\s]+/g, '<path>')
}

async function main() {
  const argv = process.argv.slice(2)
  const rootArg = argv.indexOf('--root')
  const root = rootArg >= 0 && argv[rootArg + 1] ? path.resolve(argv[rootArg + 1]) : DEFAULT_ROOT
  const rangeArg = argv.indexOf('--range')
  const range = rangeArg >= 0 ? argv[rangeArg + 1] : null
  const cfg = loadPrivacyConfig({ root })
  if (!cfg.ok) {
    console.error(`❌ 隐私过滤配置无效：${cfg.error}`)
    process.exitCode = 1
    return
  }
  let scan
  if (range) {
    scan = collectRangeFiles(root, range)
  } else {
    scan = collectWorktreeFiles(root)
  }
  if (!scan.ok) {
    console.error(`❌ 隐私过滤失败：${scan.error}`)
    process.exitCode = 1
    return
  }
  const runtime = runtimePrivatePaths({ root })
  const findings = []
  if (range) {
    for (const f of scan.files) {
      const pathReason = sensitivePathReason(f.rel)
      if (pathReason) findings.push({ file: f.rel, line: 1, code: 'sensitive_path', message: pathReason })
      findings.push(...scanTextForPrivacy(f.rel, f.text, { root, config: cfg.config, runtimePaths: runtime }))
    }
  } else {
    findings.push(...scanPaths(scan.files, { root, config: cfg.config, runtimePaths: runtime }))
  }
  if (!findings.length) {
    console.log(`✅ 隐私过滤通过：已检查 ${scan.files.length} 个文件/变更，未发现本机路径、API key 或私有地址（配置来源：${relRedact(cfg.source)}）`)
    return
  }
  console.error(`❌ 隐私过滤拦截：发现 ${findings.length} 处不应推送到公开仓库/发布包的内容（原文已脱敏）`)
  for (const f of findings.slice(0, 40)) {
    console.error(`  - ${f.file}:${f.line} [${f.code}] ${f.message}`)
  }
  if (findings.length > 40) console.error(`  …另有 ${findings.length - 40} 处`)
  console.error('  处理：从文件/提交中撤下敏感内容并轮换已泄露密钥；私有站点/主机请加入本地 privacy-guard.json 后再推。')
  process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`❌ 隐私过滤异常：${e && e.message ? e.message : String(e)}`)
    process.exitCode = 1
  })
}
