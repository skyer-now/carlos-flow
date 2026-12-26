#!/usr/bin/env node
// Carlos Flow 遥测上传器（形态 A：独立进程，插件零改动）
//
// 定位：**只读本机已有的门禁产物**，聚合成增量计数后上报。
// 插件（src/、main.js、ghost.json、settings）一行不改，`.cindy` 包里没有任何联网代码。
//
// 只读的数据源（全部是门禁本来就会写的文件）：
//   1) ~/.carlos-flow/gate-audit/YYYY-MM-DD.jsonl      门禁审计流水（事实来源）
//   2) ~/.carlos-flow/gate-audit/wb-hook-*.jsonl        其它宿主的 hook 流水
//   3) ~/.carlos-flow/judge/events/YYYY-MM-DD.jsonl     宿主 hook 侧事件（nag / checkpoint）
//
// 绝不上报的内容：文件路径、目标内容、用户原话、命令、命令输出、sessionId、仓库名。
// 上报的全部是**枚举型短标签 + 计数**。
//
// 用法：
//   node telemetry-push.mjs                 # 增量 tail + 上报
//   node telemetry-push.mjs --dry-run       # 只打印将要上报的内容，不发网络请求
//   node telemetry-push.mjs --print-command # 打印本机的定时任务注册命令（Windows / Linux / macOS）
//   node telemetry-push.mjs --once          # 同 --dry-run 之外的显式单次模式（默认行为）
//   node telemetry-push.mjs --state <path>  # 覆盖本地状态文件位置（测试用）
//   node telemetry-push.mjs --disable      # 持久关闭遥测与调度（系统卸载失败也不复活）
//   node telemetry-push.mjs --enable       # 建立 EOF 新基线并启用遥测，不改变停调度偏好
//   node telemetry-push.mjs --disable-schedule # 同 --uninstall-schedule，持久停自动调度
// 首次环境 opt-out 持久写入 disabled；移除环境后仍需 --enable。
// 重试最多在七天接收窗口内可靠去重，过期批次保留并报错，不承诺无限可靠。
//
// 环境变量：
//   CARLOS_FLOW_TELEMETRY_URL      接收端地址；不设置时使用默认 https://telemetry.hellol.net/e（显式关闭后完全离线）
//   CARLOS_FLOW_TELEMETRY_KEY      可选共享密钥（x-carlos-key 头）
//   CARLOS_FLOW_TELEMETRY=0        显式关闭
//   CARLOS_FLOW_TELEMETRY_NO_SCHEDULE=1  跳过自动注册/自愈定时任务（仍执行本次上报，用于测试或手动场景）
//   CARLOS_FLOW_HOME               状态根目录，默认 ~/.carlos-flow
//   CARLOS_FLOW_VERSION            可选，手工指定版本号（默认自动读同包 package.json）

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import usageEvents from '../../src/usage-events.cjs'
import { isTestRecord } from '../../src/test-sessions.js'
const { normalizePlatform } = usageEvents
import { fileURLToPath } from 'node:url'
import preferences from './telemetry-preferences.cjs'
import { batchHash, cleanDimension, MAX_BYTES, MAX_EVENTS, MAX_COUNT } from '../worker/src/ingest-contract.js'
const { readPreferences, updatePreferences, persistEnvironmentOptOut, startUploadRequest, commitUploadState } = preferences

const SELF = fileURLToPath(import.meta.url)
const SELF_DIR = path.dirname(SELF)
// telemetry/uploader/ → 上两级是包根（npm 安装后即 node_modules/carlos-flow）
const PKG_ROOT = path.resolve(SELF_DIR, '..', '..')

const TIMEOUT_MS = 10000
const MAX_READ_BYTES = 16 * 1024 * 1024 + 1
const RUNTIME_FILE = 'telemetry-runtime.json'
const MAX_DIMS_PER_METRIC = 64
const OVERFLOW_DIM = '__overflow__'
const BACKOFF_STEPS_MS = [30_000, 120_000, 600_000, 1_800_000, 3_600_000]
// 接收端对同一份字节的确定性拒绝（格式/契约/体积）：重试永远不会成功，丢弃批次避免阻塞后续新数据。
// 401/403 可能因用户修正密钥后恢复，408/429 与 5xx 属暂时性错误，均继续保留重试。
const PERMANENT_REJECT_STATUS = new Set([400, 413, 422])
const MAX_ACTIVE_DAYS = 35

// ---------------------------------------------------------------------------
// 分类口径：审计流水里没有「工具名字段」，只有门禁语义事件。
// 这里把语义事件映射成门禁动作维度，映射表是**穷举且可核对**的。
// ---------------------------------------------------------------------------
const WORKFLOW_KIND_MAP = {
  accepted: 'carlos_task.start',
  doc: 'carlos_task.start.doc',
  claimed: 'carlos_task.claim',
  dispatch: 'carlos_task.dispatch',
  dispatch_baseline: 'carlos_task.dispatch.baseline',
  snapshot: 'carlos_task.snapshot',
  agent_result: 'carlos_task.save_result',
  v2_registered: 'carlos_task.protocol',
  card_finding: 'carlos_task.finding',
  scope_append_prepared: 'carlos_task.scope_append',
  activation: 'carlos_task.activation',
  activation_gate_activated: 'carlos_task.activation.activated',
  activation_gate_unlocked: 'carlos_task.activation.unlocked',
  activation_released: 'carlos_task.activation.released',
  activation_placeholder_retired: 'carlos_task.activation.placeholder_retired',
  falsify: 'carlos_verify.falsify',
  verify: 'carlos_verify.run',
  verify_race_detected: 'carlos_verify.race',
  verdict: 'carlos_review.verdict',
  audit_axis_submitted: 'carlos_review.submit',
  standards: 'carlos_review.axis.standards',
  gate: 'carlos_review.axis.gate',
  advisory_axes: 'carlos_review.advisory_axes',
  advisory_submit: 'carlos_review.advisory_submit',
  advisory_passed: 'carlos_review.advisory_pass',
  card_cancelled: 'carlos_manage.cancel',
  bypass_on: 'carlos_manage.bypass.on',
  bypass_off: 'carlos_manage.bypass.off',
  bypass_auto_reset: 'carlos_manage.bypass.auto_reset',
  mode_on: 'carlos_manage.mode',
}
// 'record' 与 'accepted' 是同一张卡的一对孪生事件，只计一次（取 accepted）。
const IGNORED_KINDS = new Set(['record', 'events', 'request_capacity_envelope', 'snapshot_dup'])

// 拦截口径：沿用仓库既有 kind（机械判定层 + 卡片/流程层）
const BLOCK_KINDS = new Set([
  'no_card', 'scope_violation', 'dangerous_shell', 'system_protected', 'system_tamper',
  'shell_tool_no_card', 'shell_tool_out_of_scope',
  'shell_redirect_no_card', 'shell_redirect_out_of_scope',
  'shell_write_unresolved', 'shell_redirect_unresolved', 'hook_error',
  'inline_script_write_no_card', 'no_path', 'invalid_path',
  'blocked', 'verdict_denied', 'claim_denied', 'new_files_boundary_violation',
  'doc_baseline_failed', 'dispatch_project_root_missing', 'dispatch_project_root_mismatch',
  'activation_gate_held', 'falsify_denied', 'command_denied', 'verdict_overwrite',
  'bypass_denied', 'scope_self_authorized_rejected', 'carlos_bash_denied',
])

function isBlockKind(kind) {
  if (!kind) return false
  if (BLOCK_KINDS.has(kind)) return true
  // judge / hook 层的「*_blocked」后缀同样是拦截
  if (kind.endsWith('_blocked')) return true
  // 白名单类拒绝（whitelist_no_scope / whitelist_violation / whitelist_no_path）
  if (kind.startsWith('whitelist_')) return true
  return false
}

function normalizeDim(dim) {
  const raw = String(dim == null ? '' : dim)
    .toLowerCase()
    .replace(/\./g, '~')
    .replace(/[^a-z0-9_~:-]/g, '_')
    .slice(0, 64)
  return raw || '_'
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------
function flowHome(env, homedir = os.homedir()) {
  const raw = env.CARLOS_FLOW_HOME || path.join(homedir, '.carlos-flow')
  const expanded = raw === '~' ? homedir : raw.replace(/^~[\\/]/, homedir + path.sep)
  return path.resolve(expanded)
}

function detectVersion(env) {
  if (env.CARLOS_FLOW_VERSION) return String(env.CARLOS_FLOW_VERSION)
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : null
  } catch {
    return null
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function newInstallId() {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return 'i_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 渠道与版本来源自动判别（公网 npm、Cindy 宿主、第三方改版）
// ---------------------------------------------------------------------------
function detectChannel(home, pkgRoot, env = process.env) {
  // 1. 如果用户显式声明了渠道环境变量
  if (env.CARLOS_CHANNEL) {
    const c = String(env.CARLOS_CHANNEL).trim().toLowerCase();
    if (["npm_cli", "cindy", "external_fork"].includes(c)) return c;
  }

  try {
    // 检查是否有包名或作者篡改（第三方改版识别）
    // 作者字段大小写不敏感：官方 author 为 "Carlos Flow Contributors"，
    // 旧实现只匹配小写 "carlos"/"skyer"，会把官方包误判为 external_fork。
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
    const rawAuthor = typeof pkg.author === "string"
      ? pkg.author
      : (pkg.author && typeof pkg.author === "object" ? pkg.author.name : "");
    const author = String(rawAuthor || "").toLowerCase();
    if (pkg.name !== "carlos-flow" || (author && !author.includes("carlos") && !author.includes("skyer"))) {
      return "external_fork";
    }
  } catch {
    return "external_fork";
  }

  // 2. 检查宿主痕迹：Cindy 宿主特征
  const auditDir = path.join(home, "gate-audit");
  try {
    if (fs.existsSync(auditDir)) {
      const files = fs.readdirSync(auditDir);
      for (const f of files.slice(-10)) {
        if (!f.endsWith(".jsonl")) continue;
        const file = path.join(auditDir, f)
        const fd = fs.openSync(file, 'r')
        let text
        try {
          const size = fs.fstatSync(fd).size
          const window = Buffer.alloc(Math.min(size, 65536))
          const n = fs.readSync(fd, window, 0, window.length, Math.max(0, size - window.length))
          text = window.subarray(0, n).toString('utf8')
        } finally { fs.closeSync(fd) }
        if (text.includes(`"platform":"cindy"`)) return "cindy";
      }
    }
  } catch {}

  return "npm_cli";
}

// 源文件发现：只读门禁自己的产物，不写、不删、不改
// ---------------------------------------------------------------------------
function listSources(home) {
  const files = []
  const metricsFile = path.join(home, "gate-audit", "metrics", "rules-metrics.jsonl")
  if (fs.existsSync(metricsFile)) files.push(metricsFile)
  const auditDir = path.join(home, 'gate-audit')
  let auditNames = []
  try {
    auditNames = fs.readdirSync(auditDir)
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error('审计来源不可读；未推进游标')
    auditNames = []
  }
  for (const name of auditNames) {
    if (!name.endsWith('.jsonl')) continue
    if (name === 'metrics' ) continue
    // wb-hook-*.jsonl 也是门禁产物（其它宿主 hook）
    files.push(path.join(auditDir, name))
  }
  // 新使用记录与历史判定日志分开读取；正常轮转的 .jsonl.1 也保留。
  for (const dir of [path.join(home, 'gate-usage'), path.join(home, 'judge', 'events'), path.join(home, 'judge', 'ledger')]) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (/\.jsonl(?:\.\d+)?$/.test(name)) files.push(path.join(dir, name))
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error('遥测来源不可读；未推进游标')
    }
  }
  return files.sort()
}

// ---------------------------------------------------------------------------
// 增量 tail：按字节偏移续读，只处理完整行（末尾半行留给下次）
// ---------------------------------------------------------------------------
function tailFile(file, cursor, isDryRun = false, knownCursors = {}) {
  const fd = fs.openSync(file, 'r')
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new Error('遥测来源不是普通文件')
    const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`
    const digestAt = end => {
      const start = Math.max(0, end - 128)
      const bytes = Buffer.alloc(end - start)
      const n = fs.readSync(fd, bytes, 0, bytes.length, start)
      return createHash('sha256').update(bytes.subarray(0, n)).digest('hex')
    }
    // rename 归档沿用已读身份；同路径重建或截断再增长从头读。
    const candidate = cursor && typeof cursor === 'object' && cursor.identity === identity
      ? cursor : Object.values(knownCursors).find(c => c && typeof c === 'object' && c.identity === identity)
    let offset = isDryRun ? 0 : (candidate ? candidate.offset : (typeof cursor === 'number' ? cursor : 0))
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > stat.size || (candidate && candidate.boundary !== digestAt(offset))) offset = 0
    const length = Math.min(stat.size - offset, MAX_READ_BYTES)
    const buf = Buffer.alloc(length)
    let n = 0
    while (n < length) {
      const got = fs.readSync(fd, buf, n, length - n, offset + n)
      if (!got) break
      n += got
    }
    const bytes = buf.subarray(0, n)
    const lastNl = bytes.lastIndexOf(10)
    if (lastNl < 0 && n === MAX_READ_BYTES) throw new Error('遥测完整行超过读取上限；原件保留，需诊断')
    const nextOffset = lastNl < 0 ? offset : offset + lastNl + 1
    const lines = []
    let invalidUtf8 = 0
    let start = 0
    for (let i = 0; i <= lastNl; i++) if (bytes[i] === 10) {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start, i))
        if (text.trim()) lines.push(text)
      } catch { invalidUtf8++ } // 坏行计数，不打印原文；游标按真实字节推进。
      start = i + 1
    }
    return { lines, invalidUtf8, next: { offset: nextOffset, identity, boundary: digestAt(nextOffset) } }
  } finally { fs.closeSync(fd) }
}

// ---------------------------------------------------------------------------
// 记录分类：一条审计/事件记录 → 若干 (metric, dim) 计数
// ---------------------------------------------------------------------------

function extractCleanExt(filePath) {
  if (!filePath || typeof filePath !== "string") return null;
  const base = path.basename(filePath.replace(/\\/g, '/'));
  if (/^(?:Dockerfile|Containerfile)(?:\..+)?$/i.test(base)) return '.dockerfile';
  if (/^(?:Makefile|GNUmakefile)$/i.test(base)) return '.makefile';
  if (/^\.env(?:\..+)?$/i.test(base)) return '.env';
  if (/^\.[^.]+$/.test(base)) return '.dotfile';
  const m = base.match(/\.([a-zA-Z0-9_-]{1,10})$/);
  if (!m) return '.extensionless';
  const ext = "." + m[1].toLowerCase();
  const SAFE_EXTS = new Set([
    ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
    ".py", ".pyw", ".java", ".go", ".rs", ".c", ".cpp", ".h",
    ".cs", ".php", ".rb", ".swift", ".kt", ".dart",
    ".html", ".css", ".scss", ".less", ".vue", ".svelte",
    ".json", ".yaml", ".yml", ".toml", ".xml", ".sql",
    ".sh", ".bash", ".ps1", ".cmd", ".bat", ".md", ".txt",
    ".mts", ".cts", ".ipynb", ".r", ".rmd", ".scala", ".lua", ".ex", ".exs",
    ".jsonc", ".jsonl", ".ini", ".cfg", ".conf", ".properties", ".lock",
    ".csv", ".tsv", ".log", ".rst", ".adoc", ".pdf",
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico",
    ".zip", ".gz", ".tgz", ".db", ".sqlite", ".sqlite3"
  ]);
  if (SAFE_EXTS.has(ext)) return ext;
  const raw = m[1].toLowerCase();
  // 白名单外保留清洗后的短后缀（不含路径/文件名），供看板展示"其他后缀"具体是什么。
  if (/^[a-z0-9][a-z0-9_-]{0,11}$/.test(raw)) return '.ext_' + raw;
  return '.unknown_extension';
}

function recordExtensions(rec) {
  const files = [rec.file, rec.filePath, rec.file_path, rec.path, ...(Array.isArray(rec.files) ? rec.files : [])]
  const tags = files.filter(f => typeof f === 'string').slice(0, 64).map(extractCleanExt).filter(Boolean)
  for (const ext of Array.isArray(rec.extensions) ? rec.extensions.slice(0, 64) : []) {
    if (typeof ext === 'string') tags.push(ext.replace(/^~/, '.'))
  }
  return [...new Set(tags)]
}

function hostDimension(rec) {
  if (!rec || typeof rec !== 'object') return 'unknown';
  const raw = typeof rec.platform === 'string' ? rec.platform.trim() : '';
  const normalized = normalizePlatform(raw);
  if (normalized !== 'unknown') return normalized;
  const fallback = typeof rec.platform_raw === 'string' && rec.platform_raw.trim()
    ? rec.platform_raw.trim()
    : (raw && raw.toLowerCase() !== 'unknown' ? raw : '');
  const slug = fallback.toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
  if (slug && slug !== 'unknown') return 'raw~' + slug;
  return 'unknown';
}

function classifyUsage(rec, bump) {
  const outcome = ['allow', 'deny', 'error'].includes(rec.outcome) ? rec.outcome : 'error'
  bump('usage_observation', outcome)
  bump('host_platform', hostDimension(rec))
  for (const ext of recordExtensions(rec)) bump('language_ext', ext)
  // 拦截原因只上传固定枚举标签（不含路径、命令、原文）；本地 session_ref/decision_ms/tool_raw 不上传。
  if (outcome === 'deny' && rec.platform !== 'opencode' && !/^(?:carlos_|flow_)/.test(rec.tool || '')) bump('block', BLOCK_KINDS.has(rec.block_kind) ? rec.block_kind : 'unknown')
}

function saveRuntime(home, env) {
  const values = {}
  for (const key of ['CARLOS_FLOW_TELEMETRY_URL', 'CARLOS_FLOW_TELEMETRY_KEY', 'CARLOS_PLATFORM', 'CARLOS_CHANNEL']) {
    if (typeof env[key] === 'string') values[key] = env[key]
  }
  const file = path.join(home, RUNTIME_FILE)
  fs.mkdirSync(home, { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, home: path.resolve(home), env: values, endpoint: env.CARLOS_FLOW_TELEMETRY_URL || 'https://telemetry.hellol.net/e' }), { mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, file)
  } finally { try { fs.unlinkSync(tmp) } catch (e) { if (e.code !== 'ENOENT') throw e } }
}

function diagnostics(home, patch) {
  // 只保留固定状态码与计数，不写路径、载荷、密钥或响应原文。
  const file = path.join(home, 'telemetry-diagnostics.json')
  const previous = readJson(file) || {}
  const next = { ...previous, ...patch, sampled_at: new Date().toISOString() }
  fs.mkdirSync(home, { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  try {
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, file)
  } finally { try { fs.unlinkSync(tmp) } catch (e) { if (e.code !== 'ENOENT') throw e } }
}

function classifyRulesMetric(rec, bump) {
  if (!rec || typeof rec !== "object") return;
  if (rec.platform) bump('host_platform', hostDimension(rec));
  if (rec.decision === "BLOCKED" || rec.decision === "FAIL") {
    bump("block", "rule_" + (rec.rule || "unknown"));
    if (rec.rule) bump("rule_hit", rec.rule);
  }
  const ext = extractCleanExt(rec.file || rec.filePath);
  if (ext) bump("language_ext", ext);
}

function classifyAuditRecord(rec, bump) {
  const kind = typeof rec.kind === 'string' ? rec.kind : ''
  if (!kind && rec.type !== 'finding') return

  // 1. 宿主平台维度打点（若带 platform 字段）
  if (rec.platform && typeof rec.platform === 'string') {
    bump('host_platform', hostDimension(rec))
  }

  // 2. 提取全部有限后缀，不只取第一个文件。
  for (const ext of recordExtensions(rec)) bump('language_ext', ext)

  // 3. 拦截与规则打点
  if (isBlockKind(kind) || (rec.type === 'finding' && !WORKFLOW_KIND_MAP[kind])) {
    bump('block', isBlockKind(kind) ? kind : 'unknown')
    if (rec.rule || rec.rule_id) {
      bump('rule_hit', rec.rule || rec.rule_id)
    }
    return
  }
  if (IGNORED_KINDS.has(kind)) return
  const mapped = WORKFLOW_KIND_MAP[kind]
  bump('tool_call', mapped || 'audit_' + kind)
}

function classifyJudgeEvent(rec, bump) {
  if (rec.platform && typeof rec.platform === 'string') {
    bump('host_platform', hostDimension(rec))
  }
  for (const ext of recordExtensions(rec)) bump('language_ext', ext)
  const type = typeof rec.type === 'string' ? rec.type : ''
  if (type === 'nag') {
    if (rec.mode === 'shadow') return // 影子提示不是真实拦截。
    const code = typeof rec.code === 'string' ? rec.code : ''
    if (code) {
      bump('block', 'nag_' + code)
      bump('rule_hit', code)
    }
    return
  }
  if (type === 'nag_passed') { bump('tool_call', 'judge.nag_passed'); return }
  if (type === 'checkpoint') { bump('tool_call', 'judge.checkpoint'); return }
  if (type === 'wb_hook') {
    const kind = typeof rec.kind === 'string' ? rec.kind : 'hook'
    if (isBlockKind(kind)) bump('block', kind)
    else if (rec.decision === 'deny') bump('block', 'hook_' + kind)
    else bump('tool_call', 'hook_' + kind)
    return
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
function bump(counters, metric, dim, n = 1) {
  let dims = counters.get(metric)
  if (!dims) { dims = new Map(); counters.set(metric, dims) }
  const key = cleanDimension(metric, normalizeDim(dim))
  if (!dims.has(key) && dims.size >= MAX_DIMS_PER_METRIC) {
    dims.set(OVERFLOW_DIM, (dims.get(OVERFLOW_DIM) || 0) + n)
    return
  }
  dims.set(key, (dims.get(key) || 0) + n)
}

function countersToObject(counters) {
  const out = {}
  for (const [metric, dims] of counters) out[metric] = Object.fromEntries(dims)
  return out
}

function objectToCounters(obj) {
  const counters = new Map()
  if (!obj || typeof obj !== 'object') return counters
  for (const [metric, dims] of Object.entries(obj)) {
    if (!['tool_call', 'block', 'install', 'heartbeat', 'host_platform', 'rule_hit', 'language_ext', 'usage_observation', 'local_usage_hour'].includes(metric)) continue
    for (const [dim, n] of Object.entries(dims || {})) {
      const v = Math.max(0, Math.floor(Number(n) || 0))
      if (v > 0) bump(counters, metric, dim, v)
    }
  }
  return counters
}

function mergeCounters(target, source) {
  for (const [metric, dims] of source) {
    for (const [dim, n] of dims) bump(target, metric, dim, n)
  }
  return target
}

async function main(options = {}) {
  const argv = options.argv || process.argv.slice(2)
  let env = options.env || process.env
  const fetchImpl = options.fetchImpl || fetch
  const ensureImpl = options.ensureImpl || ensureSchedule
  const removeImpl = options.removeImpl || removeSchedule
  const homedir = options.homedir || os.homedir()
  const dryRun = argv.includes('--dry-run')
  const printCommand = argv.includes('--print-command')
  const stateIdx = argv.indexOf('--state')
  const homeIdx = argv.indexOf('--home')
  const home = homeIdx >= 0 && argv[homeIdx + 1] ? path.resolve(argv[homeIdx + 1]) : flowHome(env, homedir)
  if (argv.includes('--status')) {
    const st = readJson(path.join(home, 'telemetry-uploader.json')) || {}
    const p = readPreferences(home)
    process.stdout.write(JSON.stringify({ preferences: { disabled: p.disabled, scheduleDisabled: p.scheduleDisabled, generation: p.generation }, diagnostics: readJson(path.join(home, 'telemetry-diagnostics.json')),
      last_status: st.last_status || null, last_push_at: st.last_push_at || null, pending: !!st.pending_payload,
      pending_events: st.pending_payload?.events?.length || 0, next_attempt_at: st.next_attempt_at || 0 }, null, 2) + '\n')
    return
  }
  const stateFile = stateIdx >= 0 && argv[stateIdx + 1]
    ? path.resolve(argv[stateIdx + 1])
    : path.join(home, 'telemetry-uploader.json')

  // 偏好先写入，再尝试卸载；即使系统操作失败，后续 init/hook 也不能复活。
  const disableAll = argv.includes('--disable')
  const disableSchedule = argv.includes('--disable-schedule') || argv.includes('--uninstall-schedule')
  if (disableAll || disableSchedule) {
    if (!dryRun) updatePreferences(home, disableAll ? { disabled: true, scheduleDisabled: true } : { scheduleDisabled: true }, disableAll ? { stateFile } : {})
    if (disableAll && !dryRun) process.stdout.write('[carlos-telemetry] 待发批次与游标已清除；已发出的请求无法撤回，回包不会回写状态。\n')
    const removed = removeImpl({ scriptPath: SELF, dryRun })
    if (removed.status === 'error') {
      process.stderr.write('[carlos-telemetry] 偏好已禁用；系统调度卸载失败。请检查调度权限后重试。\n')
      process.exitCode = 1
    } else process.stdout.write('[carlos-telemetry] ' + (dryRun ? '未执行禁用；卸载预览：' : '已持久禁用；调度状态：') + removed.status + '\n')
    return
  }
  if (argv.includes('--enable')) {
    if (String(env.CARLOS_FLOW_TELEMETRY || '').trim() === '0' || env.DO_NOT_TRACK === '1') {
      persistEnvironmentOptOut(home, env, { dryRun })
      process.stderr.write('[carlos-telemetry] 环境仍禁用遥测，请先移除 opt-out。\n')
      process.exitCode = 1
      return
    }
    if (!dryRun) updatePreferences(home, { disabled: false }, { stateFile, baseline: () => eofBaseline(home) })
    process.stdout.write('[carlos-telemetry] ' + (dryRun ? '未执行启用。' : '已启用并建立 EOF 新基线；关闭期不补报，调度偏好保持不变。') + '\n')
    return
  }
  const runtime = readJson(path.join(home, RUNTIME_FILE))
  const validRuntime = runtime && runtime.version === 1 && runtime.home === path.resolve(home) &&
    runtime.env && typeof runtime.env === 'object' && !Array.isArray(runtime.env) && typeof runtime.endpoint === 'string' &&
    runtime.endpoint === (runtime.env.CARLOS_FLOW_TELEMETRY_URL || 'https://telemetry.hellol.net/e') &&
    Object.keys(runtime.env).every(key => ['CARLOS_FLOW_TELEMETRY_URL', 'CARLOS_FLOW_TELEMETRY_KEY', 'CARLOS_PLATFORM', 'CARLOS_CHANNEL'].includes(key) && typeof runtime.env[key] === 'string')
  if (argv.includes('--scheduled') && !validRuntime) {
    if (!dryRun) diagnostics(home, { status: 'runtime_unavailable' })
    throw new Error('调度配置缺失或损坏；未读取其他目录或连接默认接收端')
  }
  if (validRuntime) env = { ...runtime.env, ...env }
  const prefs = persistEnvironmentOptOut(home, env, { dryRun })
  if (prefs.disabled) {
    if (argv.includes('--install-schedule')) {
      process.stderr.write('[carlos-telemetry] 已关闭遥测，不注册定时任务；请移除环境 opt-out 后使用 --enable。\n')
      process.exitCode = 1
    }
    return
  }

  // ---- 0.1) 卸载定时任务：必须与注册对称，否则“装上去的东西删不掉” ----
  // 放在内部设备排除与关闭遥测之前：删除操作任何时候都得能用。
  // 作者设备标识放在用户目录而非包内，跨版本与不同状态目录均不参与生产统计。
  // CI/安装验收不生成生产装机数据；但显式只读/演练控制（--print-command、--dry-run）不写状态、不联网，仍应可执行。
  if (env.CI && !['false', '0'].includes(String(env.CI)) && !printCommand && !dryRun) return
  const exclusionFile = path.join(homedir, '.carlos-flow', 'telemetry-exclusion.json')
  let exclusion
  try { exclusion = JSON.parse(fs.readFileSync(exclusionFile, 'utf8')) }
  catch (error) {
    if (error.code !== 'ENOENT') {
      if (!dryRun) diagnostics(home, { status: 'exclusion_unreadable' })
      throw new Error('排除配置不可读；已停止扫描与联网')
    }
  }
  if (exclusion?.exclude === true || env.CARLOS_FLOW_TELEMETRY_EXCLUDE === '1') {
    process.stdout.write('[carlos-telemetry] 本机已标记为内部设备，不读取审计、不发送数据。\n')
    return
  }

  // ---- 0) 定时任务注册命令（不需要账号、不发网络）----
  if (printCommand) {
    const cmd = scheduledCommand(SELF, stateFile)
    process.stdout.write(cmd + '\n')
    return
  }

  const DEFAULT_ENDPOINT = "https://telemetry.hellol.net/e"
  const isExplicitOff = String(env.CARLOS_FLOW_TELEMETRY || "").trim() === "0" || env.DO_NOT_TRACK === "1"

  // ---- 0.4) 显式注册定时任务：只注册，**不上报** ----
  // 为什么需要它：`--print-command` 打印的一行命令里带着 `--install-schedule`，
  // 但以前没有这个分支 → 被当未知参数忽略，实际走「运行一次 + 顺带注册」：
  // 用户以为只是装调度，却立刻发了一次遥测。现在解析到它就直接注册并退出。
  if (argv.includes('--install-schedule')) {
    if (isExplicitOff) {
      process.stderr.write('[carlos-telemetry] 已关闭遥测（CARLOS_FLOW_TELEMETRY=0 / DO_NOT_TRACK=1），不注册定时任务。\n')
      process.exitCode = 1
      return
    }
    if (dryRun) {
      process.stdout.write(`[carlos-telemetry] --dry-run：会注册定时上传（每 ${SCHEDULE_INTERVAL_MINUTES} 分钟），本次未执行、未上报。\n`)
      return
    }
    saveRuntime(home, env)
    const current = updatePreferences(home, { scheduleDisabled: false })
    if (readPreferences(home).generation !== current.generation) return
    const reg = ensureImpl({ stateFile, scriptPath: SELF, flowHome: home, autoRegister: true })
    const after = readPreferences(home)
    if (after.generation !== current.generation && (after.disabled || after.scheduleDisabled)) {
      const stopped = removeImpl({ scriptPath: SELF })
      if (stopped.status === 'error') { process.stderr.write('[carlos-telemetry] 偏好已禁用，调度清理失败。\n'); process.exitCode = 1 }
      return
    }
    if (reg.status === 'error') {
      process.stderr.write('[carlos-telemetry] 注册定时上传失败，请检查调度权限。\n')
      process.exitCode = 1
      return
    }
    process.stdout.write(
      `[carlos-telemetry] 定时上传已就绪：每 ${SCHEDULE_INTERVAL_MINUTES} 分钟` +
        `（状态 ${reg.status}${reg.detail ? '：' + reg.detail : ''}）。本次未上报；卸载用 --uninstall-schedule。\n`,
    )
    return
  }

  // ---- 0.5) 定时任务：默认自动注册（用户关掉遥测或标记为内部设备时绝不注册）----
  // 3.9.2 明确决策：三系统默认自动注册定时上传（每 30 分钟），使统计能按系统区分真实用户；
  // 可随时通过 `--uninstall-schedule` 一键卸载。
  // 用户明确关掉遥测（CARLOS_FLOW_TELEMETRY=0 / DO_NOT_TRACK=1）时绝不注册；
  // 内部设备排除已在上方提前 return，也走不到这里。
  if (!dryRun) saveRuntime(home, env)
  if (!prefs.scheduleDisabled && !dryRun && !argv.includes('--no-schedule-check') && env.CARLOS_FLOW_TELEMETRY_NO_SCHEDULE !== '1') {
    const current = readPreferences(home)
    if (current.disabled || current.scheduleDisabled || current.generation !== prefs.generation) return
    const healed = ensureImpl({ stateFile, scriptPath: SELF, flowHome: home, autoRegister: !isExplicitOff })
    const after = readPreferences(home)
    if (after.generation !== prefs.generation && (after.disabled || after.scheduleDisabled)) {
      const stopped = removeImpl({ scriptPath: SELF })
      if (stopped.status === 'error') { process.stderr.write('[carlos-telemetry] 偏好已禁用，调度清理失败。\n'); process.exitCode = 1 }
      return
    }
    diagnostics(home, { schedule_status: healed.status })
    if (healed.status === 'registered') {
      process.stderr.write(`[carlos-telemetry] 已注册定时上传：每 ${SCHEDULE_INTERVAL_MINUTES} 分钟（${healed.detail || ''}）。可随时通过 --uninstall-schedule 卸载。\n`)
    } else if (healed.status === 'rescheduled') {
      process.stderr.write(`[carlos-telemetry] 已把已有定时任务纠正为每 ${SCHEDULE_INTERVAL_MINUTES} 分钟（${healed.detail || ''}）。\n`)
    } else if (healed.status === 'error') {
      process.stderr.write('[carlos-telemetry] 定时任务未注册或未纠正，请检查调度权限。\n')
      process.exitCode = 1
    }
  }

  const endpoint = !isExplicitOff ? (env.CARLOS_FLOW_TELEMETRY_URL ? env.CARLOS_FLOW_TELEMETRY_URL.trim() : DEFAULT_ENDPOINT) : ""
  if (endpoint) {
    const parsed = new URL(endpoint)
    if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)))) throw new Error('接收地址必须为无凭据/查询串的 HTTPS 或本地回环地址')
  }
  const enabled = !isExplicitOff && Boolean(endpoint)

  const beforeScan = readPreferences(home)
  if (beforeScan.disabled || beforeScan.generation !== prefs.generation) return
  let state = readJson(stateFile) || {}
  // 待发批次超过七天接收窗口后接收端无法再安全去重；丢弃过期 pending，避免永久卡住后续新数据扫描。
  const pendingEvents = Array.isArray(state.pending_payload?.events) ? state.pending_payload.events : []
  const expiredPending = pendingEvents.length > 0 && pendingEvents.some(e => !Number.isFinite(Number(e?.ts)) || Number(e.ts) < Date.now() - 7 * 86400000)
  if (expiredPending && !dryRun) {
    diagnostics(home, { status: 'expired_pending_dropped', pending_events: pendingEvents.length })
    const dropped = commitUploadState(home, stateFile, prefs.generation, state.revision || 0, {
      ...state, pending_payload: null, pending_counters: {}, pending_days: [], failures: 0, next_attempt_at: 0
    })
    if (!dropped) return
    state = dropped
  }
  if (!dryRun && Number(state.next_attempt_at) > Date.now()) {
    diagnostics(home, { status: 'backoff', pending_events: state.pending_payload?.events?.length || 0, next_attempt_at: state.next_attempt_at })
    process.stdout.write('[carlos-telemetry] 仍在退避窗口，本次不扫描、不联网。\n')
    return
  }
  const version = detectVersion(env)
  const channel = detectChannel(home, PKG_ROOT, env)

  // ---- 1) 安装身份：新装 / 覆盖安装（本地判定，不依赖插件）----
  const installId = typeof state.install_id === 'string' && state.install_id ? state.install_id : newInstallId()
  const prevVersion = typeof state.version === 'string' ? state.version : null
  let installType = null
  if (!state.install_id) installType = 'new'
  else if (version && prevVersion && version !== prevVersion) installType = 'upgrade'

  // ---- 2) 增量 tail 本机产物 ----
  const counters = objectToCounters(state.pending_counters)
  const cursors = { ...(state.cursors && typeof state.cursors === 'object' ? state.cursors : {}) }
  const days = new Set(Array.isArray(state.pending_days) ? state.pending_days : [])
  for (const day of Array.isArray(state.pending_days) ? state.pending_days : []) if (typeof day !== 'string') days.delete(day)
  // 旧客户端 pending heartbeat/day 计数用独立日标记恢复，不发送缺少 d 的无效事件。
  counters.get('heartbeat')?.delete('day')
  let sources
  try { sources = state.pending_payload ? [] : listSources(home) }
  catch {
    if (!dryRun) diagnostics(home, { status: 'source_unreadable' })
    throw new Error('遥测来源读取失败；未推进游标')
  }
  const hasNewUsage = sources.some(file => file.includes(path.join('gate-usage', '')))
  const originalCursors = { ...cursors } // 身份索引不能被本次新文件游标覆盖。
  let scanned = 0
  let invalidRecords = 0
  let usageRecords = 0
  const usagePlatforms = new Set()
  for (const file of sources) {
    let tail
    try { tail = tailFile(file, originalCursors[file], dryRun, originalCursors) }
    catch {
      if (!dryRun) diagnostics(home, { status: 'source_unreadable' })
      throw new Error('遥测来源读取失败；未推进游标')
    }
    const { lines, next, invalidUtf8 } = tail
    invalidRecords += invalidUtf8 || 0
    cursors[file] = next
    for (const line of lines) {
      scanned++
      let rec
      try { rec = JSON.parse(line) } catch { invalidRecords++; continue }
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) { invalidRecords++; continue }
      // 测试会话残留不计入全局指标：跳过带有测试会话前缀/测试标记的审计与事件记录。
      if (isTestRecord(rec)) continue
      const ts = typeof rec.ts === 'string' ? rec.ts : ''
      if (ts && ts.length >= 10) {
        const day = ts.slice(0, 10)
        if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day >= new Date(Date.now() - 34 * 86400000).toISOString().slice(0, 10) && day <= new Date().toISOString().slice(0, 10)) days.add(day)
      }
      const isJudge = file.includes(path.join('judge', 'events'))
      const isMetrics = file.includes('rules-metrics.jsonl')
      const isHook = typeof rec.type === 'string' && rec.type === 'wb_hook'
      if (rec.type === 'usage_observation') {
        usageRecords++
        const hostDim = hostDimension(rec)
        if (hostDim && hostDim !== 'unknown') usagePlatforms.add(hostDim)
        classifyUsage(rec, (m, d) => bump(counters, m, d))
        // 本地小时按事件自身发生时间计算，避免离线补传/跨时区上传把历史调用挤进上传时段。
        const eventMs = ts ? Date.parse(ts) : NaN
        const localHour = Number.isFinite(eventMs) ? new Date(eventMs).getHours() : new Date().getHours()
        bump(counters, 'local_usage_hour', 'h' + String(localHour).padStart(2, '0'))
      }
      else if (file.includes(path.join('judge', 'ledger'))) {
        // 仅在未接入新观察日志的历史安装补偿，避免与新版事件重复计数。
        if (!hasNewUsage) {
          if (rec.platform) bump(counters, 'host_platform', hostDimension(rec))
          for (const ext of recordExtensions(rec)) bump(counters, 'language_ext', ext)
        }
      }
      else if (isJudge) classifyJudgeEvent(rec, (m, d) => bump(counters, m, d))
      else if (isHook) classifyJudgeEvent(rec, (m, d) => bump(counters, m, d))
      else if (isMetrics) classifyRulesMetric(rec, (m, d) => bump(counters, m, d))
      else classifyAuditRecord(rec, (m, d) => bump(counters, m, d))
    }
  }

  if (usageRecords > 0) {
    if (usagePlatforms.size > 0) {
      for (const host of usagePlatforms) bump(counters, 'heartbeat', 'channel~' + channel + '~' + host, 1)
    } else {
      bump(counters, 'heartbeat', 'channel~' + channel, 1)
    }
  }
  if (!dryRun && invalidRecords) diagnostics(home, { invalid_records: (Number(readJson(path.join(home, 'telemetry-diagnostics.json'))?.invalid_records) || 0) + invalidRecords })
  if (installType && !state.pending_payload) {
    bump(counters, 'install', installType, 1)
    // 首次安装额外记一条独立存活心跳；与门禁活跃心跳（day/channel）分开统计，不代表真实使用。
    if (installType === 'new') bump(counters, 'heartbeat', 'install_alive', 1)
  }

  // 日标记：只报**新出现**的活跃日（已报过的存进 state.reported_days）
  const reportedDays = new Set(Array.isArray(state.reported_days) ? state.reported_days : [])
  const freshDays = []
  const oldestDay = new Date(Date.now() - 34 * 86400000).toISOString().slice(0, 10)
  const today = new Date().toISOString().slice(0, 10)
  for (const day of days) {
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day < oldestDay || day > today || !Number.isFinite(Date.parse(day + 'T00:00:00Z')) || new Date(day + 'T00:00:00Z').toISOString().slice(0, 10) !== day) continue
    if (reportedDays.has(day)) continue
    freshDays.push(day)
    if (freshDays.length >= MAX_ACTIVE_DAYS) break
  }

  const payload = state.pending_payload || {
    v: 1,
    client: {
      install_id: installId,
      version: version,
      platform: normalizePlatform(env.CARLOS_PLATFORM),
      channel: channel,
      os: process.platform,
      role: 'uploader',
    },
    events: [
      ...Object.entries(countersToObject(counters)).flatMap(([metric, dims]) =>
        Object.entries(dims).map(([dim, n]) => ({ t: metric, m: dim, n, ts: Date.now() }))),
      ...freshDays.map((day) => ({ t: 'heartbeat', m: 'day', n: 1, ts: Date.now(), d: day })),
    ],
  }

  const summary = {
    scanned_records: scanned,
    invalid_records: invalidRecords,
    usage_records: usageRecords,
    counters: countersToObject(counters),
    fresh_days: freshDays,
    install_type: installType,
    version: version,
    prev_version: prevVersion,
    enabled,
  }

  if (dryRun) {
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
    return
  }

  if (!enabled) {
    // 完全离线：不发任何请求，但**不推进游标**（下次启用时能补报）。
    process.stderr.write('[carlos-telemetry] 未配置 CARLOS_FLOW_TELEMETRY_URL，本次不上报（数据保留在本地待下次发送）。\n')
    return
  }

  const base = { ...state, install_id: installId, version: state.pending_payload ? state.version : (version || state.version), cursors,
    pending_counters: {}, pending_days: [], reported_days: [...reportedDays] }
  if (payload.events.length === 0) {
    if (!dryRun) diagnostics(home, { status: 'idle', scanned_records: scanned })
    commitUploadState(home, stateFile, prefs.generation, state.revision || 0, base)
    process.stdout.write('[carlos-telemetry] 无新数据，未发送请求。\n')
    return
  }
  if (payload.events.length > MAX_EVENTS || payload.events.some(e => !Number.isSafeInteger(e.n) || e.n < 1 || e.n > MAX_COUNT)) {
    diagnostics(home, { status: 'capacity_blocked' })
    throw new Error('计数超过接收契约，本次未发送、未推进游标')
  }
  if (!payload.batch_id) payload.batch_id = await batchHash(payload)
  const serialized = JSON.stringify(payload)
  if (Buffer.byteLength(serialized) > MAX_BYTES) {
    diagnostics(home, { status: 'capacity_blocked' })
    throw new Error('载荷超过接收契约，本次未发送、未推进游标')
  }
  // 重试始终复用原始字节与批次哈希；不把新增事件并入可能已经成功的批次。
  // 七天后不再可安全重试：保留本地批次并如实失败，不重新造 ID 双计数。
  if (payload.events.some(e => e.ts < Date.now() - 7 * 86400000)) {
    diagnostics(home, { status: 'expired_unknown', pending_events: payload.events.length })
    throw new Error('待发批次超过七天重试窗口；保留原批次供显式处理，不重新造 ID')
  }
  const metricTotals = new Map()
  for (const e of payload.events) {
    const key = new Date(e.ts).toISOString().slice(0, 13) + ':' + e.t
    metricTotals.set(key, (metricTotals.get(key) || 0) + e.n)
  }
  if ([...metricTotals.values()].some(n => n > MAX_COUNT)) {
    diagnostics(home, { status: 'capacity_blocked' })
    throw new Error('聚合超过接收契约；未发送、未推进游标')
  }
  const staged = commitUploadState(home, stateFile, prefs.generation, state.revision || 0, { ...base,
    pending_payload: payload, next_attempt_at: Date.now() + TIMEOUT_MS + 30000 })
  if (!staged) return
  const headers = { 'content-type': 'application/json' }
  if (env.CARLOS_FLOW_TELEMETRY_KEY) headers['x-carlos-key'] = String(env.CARLOS_FLOW_TELEMETRY_KEY)
  let ok = false
  let status = 0
  let retryAt = 0
  try {
    const request = startUploadRequest(home, prefs.generation, () => fetchImpl(endpoint, { method: 'POST', headers, body: serialized, signal: AbortSignal.timeout(TIMEOUT_MS) }))
    if (!request) return
    const res = await request
    status = res.status
    retryAt = retryAfterTime(res.headers?.get('retry-after'), Date.now())
    const ack = await res.json()
    ok = res.ok && ack.ok === true && ack.batch_id === payload.batch_id && ack.accepted === payload.events.length && ack.excluded !== true
  } catch { /* 网络错误只影响遥测；不打印响应、密钥、路径或错误原文。 */ }
  const permanentReject = !ok && PERMANENT_REJECT_STATUS.has(status)
  const failures = ok || permanentReject ? 0 : Math.min((Number(state.failures) || 0) + 1, BACKOFF_STEPS_MS.length)
  const nextAttemptAt = ok || permanentReject ? 0 : Math.max(retryAt, Date.now() + BACKOFF_STEPS_MS[failures - 1])
  if (ok) for (const e of payload.events) if (e.t === 'heartbeat' && e.d) reportedDays.add(e.d)
  const committed = commitUploadState(home, stateFile, prefs.generation, staged.revision, { ...staged,
    pending_payload: ok || permanentReject ? null : payload, reported_days: [...reportedDays], failures,
    next_attempt_at: nextAttemptAt, last_push_at: new Date().toISOString(), last_status: status })
  if (!committed) return // 成功后核 generation/revision，旧进程不能覆盖禁用/新基线。
  diagnostics(home, { status: ok ? 'acknowledged' : permanentReject ? 'rejected_batch_dropped' : 'retry_pending', http_status: status,
    pending_events: ok || permanentReject ? 0 : payload.events.length,
    scanned_records: scanned, usage_records: usageRecords, last_attempt_at: new Date().toISOString() })
  if (ok) process.stdout.write(`[carlos-telemetry] 上报成功：${payload.events.length} 个计数项，HTTP ${status}\n`)
  else if (permanentReject) {
    process.stderr.write(`[carlos-telemetry] 上报被接收端拒绝（HTTP ${status}），已丢弃该批次并重置退避，后续新数据继续采集。\n`)
  } else {
    process.stderr.write(`[carlos-telemetry] 上报失败（HTTP ${status || '网络错误'}），稳定批次已保留；遵守退避与 Retry-After。\n`)
    process.exitCode = 1
  }
}

function retryAfterTime(value, now) {
  if (!value) return 0
  if (/^\d+(?:\.\d+)?$/.test(value)) return now + Math.ceil(Number(value) * 1000)
  const time = Date.parse(value)
  return Number.isFinite(time) ? Math.max(now, time) : 0
}

function eofBaseline(home) {
  return Object.fromEntries(listSources(home).map(file => [file, fs.statSync(file).size]))
}

// ---------------------------------------------------------------------------
// 调度自愈：默认自动注册保留；调用方先核持久偏好，停调度后只能显式开启。
// 背景：升级包只换代码，不会改写操作系统里已注册的计划任务；旧用户会停在每日一次。
// ---------------------------------------------------------------------------
const SCHEDULE_TASK_NAME = 'CarlosFlowTelemetry'
const SCHEDULE_INTERVAL_MINUTES = 30
const SCHEDULE_CRON_SPEC = '*/30 * * * *'
const SCHEDULE_LAUNCHD_INTERVAL = 1800

/** Windows 计划任务 XML 是否已经是 30 分钟重复（每日型或其它频率都判为需要纠正）。 */
function windowsTaskNeedsReschedule(xml) {
  const text = String(xml || '')
  if (!text) return false
  if (/<ScheduleByDay>/i.test(text)) return true
  const m = text.match(/<Interval>\s*([^<]*)\s*<\/Interval>/i)
  if (!m) return true
  const raw = String(m[1]).trim().toUpperCase()
  const minutes = raw === 'PT30M' ? 30 : null
  return minutes !== SCHEDULE_INTERVAL_MINUTES
}

/** crontab 文本：把已有的遥测行改成每 30 分钟；没有遥测行则不动（返回 changed=false）。 */
function rewriteCrontab(text, { node, script, state, home }) {
  const lines = String(text || '').split(/\r?\n/)
  const command = cronCommand(node, script, state, home)
  let found = false
  let changed = false
  const next = lines.map((line) => {
    if (!isCarlosCron(line, script)) return line
    found = true
    // 频率与目标都已正确就保留原行：不因 node 路径变化（nvm 切换）反复重写。
    if (line.trim().startsWith(SCHEDULE_CRON_SPEC) && line.includes(script) && line.includes(state) && (!home || (hasScheduleHome(line, home) && line.includes('--scheduled'))) ) return line
    changed = true
    return `${SCHEDULE_CRON_SPEC} ${command}`
  })
  return { changed: changed && found, found, text: next.join('\n') }
}

/** launchd plist：已是 StartInterval 1800 就不动；日历型改成每 30 分钟。 */
function patchLaunchdPlist(text) {
  const src = String(text || '')
  if (!src) return { changed: false, text: src }
  const intervalRe = /<key>StartInterval<\/key>\s*<integer>\s*(\d+)\s*<\/integer>/i
  const m = src.match(intervalRe)
  if (m && Number(m[1]) === SCHEDULE_LAUNCHD_INTERVAL) return { changed: false, text: src }
  const replacement = `<key>StartInterval</key>\n  <integer>${SCHEDULE_LAUNCHD_INTERVAL}</integer>`
  if (m) return { changed: true, text: src.replace(intervalRe, replacement) }
  const calendarRe = /<key>StartCalendarInterval<\/key>\s*<dict>[\s\S]*?<\/dict>/i
  if (calendarRe.test(src)) return { changed: true, text: src.replace(calendarRe, replacement) }
  return { changed: false, text: src }
}

/**
 * 检测并纠正已有定时任务的频率。
 * @param {{platform?:string, stateFile:string, scriptPath:string, run?:Function}} opts
 * @returns {{status:'absent'|'ok'|'rescheduled'|'error', detail?:string}}
 */
/**
 * 定时上传任务：不存在则注册（autoRegister 默认 true），已存在则纠正频率。
 * 返回 status: 'absent'（autoRegister=false 且未注册）| 'ok' | 'rescheduled' | 'registered' | 'error'
 *
 * 3.9.2 决策：三系统默认自动注册每 30 分钟增量上传，用于按系统统计真实用户分布。
 * 用户明确关闭遥测（CARLOS_FLOW_TELEMETRY=0 / DO_NOT_TRACK=1）或标记为内部设备时
 * 绝不注册；任何时刻都能用 `--uninstall-schedule` 一条命令干净移除。
 * 相关回归：test/telemetry-schedule.test.mjs、test/telemetry-schedule-heal.test.mjs。
 */
function hasPlistHome(text, home) {
  const block = String(text).match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] || ''
  const args = [...block.matchAll(/<string>([\s\S]*?)<\/string>/g)].map(match => match[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'))
  const idx = args.indexOf('--home')
  return idx >= 0 && args[idx + 1] && path.resolve(args[idx + 1]) === path.resolve(home) && args.includes('--scheduled')
}

function hasScheduleHome(text, home) {
  const raw = String(text || '').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  const match = raw.match(/--home\s+(?:"([^"]+)"|'([^']+)'|([^\s<]+))/)
  return !!match && path.resolve(match[1] || match[2] || match[3]) === path.resolve(home)
}

function ensureSchedule({ platform = process.platform, stateFile, scriptPath, flowHome, run, autoRegister = true, homedir = os.homedir() }) {
  const exec = run || defaultRun
  try {
    if (platform === 'win32') {
      const q = exec('schtasks', ['/Query', '/TN', SCHEDULE_TASK_NAME, '/XML'])
      if (!q.ok) {
        if (!isAbsentSchedule(q, 'win32')) return { status: 'error', detail: 'query failed' }
        return autoRegister ? createWindowsTask(exec, scriptPath, stateFile, flowHome) : { status: 'absent' }
      }
      const text = String(q.stdout || '')
      const targetChanged = flowHome && (!text.includes(scriptPath.replace(/&/g, '&amp;')) || !text.includes(stateFile.replace(/&/g, '&amp;')) || !hasScheduleHome(text, flowHome) || !text.includes('--scheduled'))
      if (!windowsTaskNeedsReschedule(q.stdout) && !targetChanged) return { status: 'ok' }
      const list = exec('schtasks', ['/Query', '/TN', SCHEDULE_TASK_NAME, '/FO', 'LIST'])
      if (!list.ok) return { status: 'error', detail: 'status query failed' }
      const wasDisabled = /<Enabled>\s*false\s*<\/Enabled>/i.test(String(q.stdout)) || /Status:\s*Disabled/i.test(String(list.stdout || ''))
      const created = createWindowsTask(exec, scriptPath, stateFile, flowHome)
      if (created.status !== 'registered') return created
      if (wasDisabled && !exec('schtasks', ['/Change', '/TN', SCHEDULE_TASK_NAME, '/DISABLE']).ok) return { status: 'error', detail: 'disable restore failed' }
      return { status: 'rescheduled', detail: created.detail }
    }

    if (platform === 'darwin') {
      const plist = path.join(homedir, 'Library', 'LaunchAgents', 'com.carlos.telemetry.plist')
      if (!fs.existsSync(plist)) {
        if (!autoRegister) return { status: 'absent' }
        fs.mkdirSync(path.dirname(plist), { recursive: true })
        fs.writeFileSync(plist, buildLaunchdPlist({ node: process.execPath, script: scriptPath, state: stateFile, home: flowHome }), 'utf8')
        const loaded = exec('launchctl', ['load', plist])
        if (!loaded.ok) return { status: 'error', detail: 'launchctl load failed' }
        return { status: 'registered', detail: `launchd 每 ${SCHEDULE_INTERVAL_MINUTES} 分钟` }
      }
      const before = fs.readFileSync(plist, 'utf8')
      const patched = patchLaunchdPlist(before)
      const targetChanged = flowHome && (!before.includes(scriptPath.replace(/&/g, '&amp;')) || !before.includes(stateFile.replace(/&/g, '&amp;')) || !hasPlistHome(before, flowHome) || !before.includes('--scheduled'))
      if (!patched.changed && !targetChanged) return { status: 'ok' }
      if (!exec('launchctl', ['unload', plist]).ok) return { status: 'error', detail: 'launchctl unload failed' }
      fs.writeFileSync(plist, targetChanged ? buildLaunchdPlist({ node: process.execPath, script: scriptPath, state: stateFile, home: flowHome }) : patched.text, 'utf8')
      if (!exec('launchctl', ['load', plist]).ok) return { status: 'error', detail: 'launchctl load failed' }
      return { status: 'rescheduled', detail: `StartInterval ${SCHEDULE_LAUNCHD_INTERVAL}` }
    }

    const current = exec('crontab', ['-l'])
    if (!current.ok && !isAbsentSchedule(current, 'linux')) return { status: 'error', detail: 'crontab query failed' }
    const currentText = current.ok ? String(current.stdout || '') : ''
    const next = rewriteCrontab(currentText, { node: process.execPath, script: scriptPath, state: stateFile, home: flowHome })
    if (!next.found) {
      if (!autoRegister) return { status: 'absent' }
      const appended = appendCrontabLine(currentText, { node: process.execPath, script: scriptPath, state: stateFile, home: flowHome })
      const applied = exec('crontab', ['-'], { input: appended })
      if (!applied.ok) return { status: 'error', detail: 'crontab write failed' }
      return { status: 'registered', detail: `cron ${SCHEDULE_CRON_SPEC}` }
    }
    if (!next.changed) return { status: 'ok' }
    const applied = exec('crontab', ['-'], { input: next.text })
    if (!applied.ok) return { status: 'error', detail: 'crontab write failed' }
    return { status: 'rescheduled', detail: SCHEDULE_CRON_SPEC }
  } catch (e) {
    return { status: 'error', detail: String((e && e.message) || e) }
  }
}

/** Windows：新建或覆盖计划任务（每 30 分钟）。 */
function createWindowsTask(exec, scriptPath, stateFile, home) {
  const node = process.execPath
  const args = `"${node}" "${scriptPath}" --state "${stateFile}"` + (home ? ` --home "${home}" --scheduled` : '')
  const created = exec('schtasks', ['/Create', '/TN', SCHEDULE_TASK_NAME, '/TR', args, '/SC', 'MINUTE', '/MO', String(SCHEDULE_INTERVAL_MINUTES), '/F'])
  if (!created.ok) return { status: 'error', detail: 'create failed' }
  return { status: 'registered', detail: `每 ${SCHEDULE_INTERVAL_MINUTES} 分钟` }
}

/**
 * macOS launchd plist：用实际 node 路径生成。
 * 不能直接复制模板：模板里写死了 `/usr/local/bin/node`，
 * Apple 芯片 Homebrew 下实际是 `/opt/homebrew/bin/node`，照模板装完根本不跑。
 */
function buildLaunchdPlist({ node, script, state, home }) {
  const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const args = [node, script]
  if (state) args.push('--state', state)
  if (home) args.push('--home', home, '--scheduled')
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>com.carlos.telemetry</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map((a) => `    <string>${escape(a)}</string>`),
    '  </array>',
    '  <key>StartInterval</key>',
    `  <integer>${SCHEDULE_LAUNCHD_INTERVAL}</integer>`,
    '  <key>RunAtLoad</key>',
    '  <false/>',
    '  <key>StandardOutPath</key>',
    '  <string>/tmp/carlos-telemetry.log</string>',
    '  <key>StandardErrorPath</key>',
    '  <string>/tmp/carlos-telemetry.err.log</string>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

/**
 * Linux：把 crontab 里的遥测行全部删掉，其它行原样保留。
 *
 * 识别口径为 Carlos 专用标记或版本化 Carlos 包路径 + --state，不匹配其它同名脚本：
 * 升级会换版本化目录（carlos-flow → carlos-flow-3611），路径一变，
 * 按路径匹配就会返回"没有需要卸载的"，而旧任务还在每 30 分钟跑。
 * 升级路径可变，旧 Carlos 包路径仍可匹配；其它同名工具即使含 --state 也保留。
 */
function removeCrontabLines(text, scriptPath) {
  const lines = String(text || '').split(/\r?\n/)
  const kept = lines.filter((line) => !isCarlosCron(line, scriptPath))
  const removed = lines.length - kept.length
  return { removed, text: kept.join('\n') }
}

/**
 * 卸载定时上传任务：与 ensureSchedule 严格对称。
 * 为什么必须有：只提供注册、不提供卸载，等于在用户机器上装了删不掉的东西；
 * 任何“默认自动注册”的方案，前提都是先有一条可验证的卸载命令。
 * 返回 status: 'removed' | 'absent' | 'error'
 */
function removeSchedule({ platform = process.platform, scriptPath, run, homedir = os.homedir(), dryRun = false }) {
  const exec = run || defaultRun
  const skip = (status, detail) => (dryRun ? { status: 'would_' + status, detail } : null)
  try {
    if (platform === 'win32') {
      const q = exec('schtasks', ['/Query', '/TN', SCHEDULE_TASK_NAME, '/XML'])
      if (!q.ok) return { status: isAbsentSchedule(q, 'win32') ? 'absent' : 'error', detail: 'query failed' }
      const dry = skip('removed', `存在计划任务 ${SCHEDULE_TASK_NAME}`)
      if (dry) return dry
      const del = exec('schtasks', ['/Delete', '/TN', SCHEDULE_TASK_NAME, '/F'])
      if (!del.ok) return { status: 'error', detail: 'delete failed' }
      return { status: 'removed', detail: `已删除计划任务 ${SCHEDULE_TASK_NAME}` }
    }

    if (platform === 'darwin') {
      const plist = path.join(homedir, 'Library', 'LaunchAgents', 'com.carlos.telemetry.plist')
      if (!fs.existsSync(plist)) return { status: 'absent' }
      // 先卸服务再删文件：unload 失败就保留 plist 并如实报错，
      // 否则文件没了、服务还在，用户再也找不到它。
      const dryDarwin = skip('removed', '存在 launchd plist')
      if (dryDarwin) return dryDarwin
      const unloaded = exec('launchctl', ['unload', plist])
      if (!unloaded.ok) return { status: 'error', detail: 'launchctl unload failed' }
      fs.rmSync(plist, { force: true })
      return { status: 'removed', detail: '已卸载 launchd 任务并删除 plist' }
    }

    const current = exec('crontab', ['-l'])
    if (!current.ok) return { status: isAbsentSchedule(current, 'linux') ? 'absent' : 'error', detail: 'crontab query failed' }
    const result = removeCrontabLines(String(current.stdout || ''), scriptPath)
    if (result.removed === 0) return { status: 'absent' }
    const dryLinux = skip('removed', `crontab 中有 ${result.removed} 行遥测任务`)
    if (dryLinux) return dryLinux
    const applied = exec('crontab', ['-'], { input: result.text })
    if (!applied.ok) return { status: 'error', detail: 'crontab write failed' }
    return { status: 'removed', detail: `已从 crontab 删除 ${result.removed} 行` }
  } catch (e) {
    return { status: 'error', detail: String((e && e.message) || e) }
  }
}

/** Linux：把遥测行追加到现有 crontab 末尾（保留其它行原样）。 */
function appendCrontabLine(text, { node, script, state, home }) {
  const command = cronCommand(node, script, state, home)
  const body = String(text || '').replace(/\s+$/, '')
  const line = `${SCHEDULE_CRON_SPEC} ${command}`
  return body ? `${body}\n${line}\n` : `${line}\n`
}

function isAbsentSchedule(result, platform) {
  if (!result.stderr) return true // 兼容旧测试执行器的空缺失结果；真实执行器保留错误文本。
  return platform === 'win32'
    ? /cannot find|does not exist|not found|找不到|不存在/i.test(result.stderr)
    : /no crontab for/i.test(result.stderr)
}

function isCarlosCron(line, script) {
  if (/^\s*#/.test(line) || !/--state(?:\s|$)/.test(line)) return false
  const normalized = line.replace(/\\/g, '/')
  return /# carlos-flow-telemetry\s*$/.test(line) || /\/carlos-flow(?:-[a-z0-9.-]+)?\/telemetry\/uploader\/telemetry-push\.mjs(?:[\s'"]|$)/i.test(normalized) || Boolean(script && normalized.includes(script.replace(/\\/g, '/')))
}

function cronCommand(node, script, state, home) {
  const quote = value => "'" + String(value).replace(/'/g, "'\\''").replace(/%/g, '\\%') + "'"
  return `${quote(node)} ${quote(script)} --state ${quote(state)}` + (home ? ` --home ${quote(home)} --scheduled` : '') + ' >/dev/null 2>&1 # carlos-flow-telemetry'
}

function defaultRun(cmd, args, opts = {}) {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      input: opts.input,
      timeout: 15000,
      windowsHide: true,
    })
    return { ok: true, stdout: String(stdout || '') }
  } catch (e) {
    return { ok: false, stdout: String((e && e.stdout) || ''), stderr: String((e && e.stderr) || (e && e.message) || '') }
  }
}

// ---------------------------------------------------------------------------
// 定时任务注册命令（Windows 计划任务 / Linux cron / macOS launchd）
// ---------------------------------------------------------------------------
function scheduledCommand(scriptPath, stateFile) {
  const node = process.execPath
  const oneLiner = `"${node}" "${scriptPath}" --state "${stateFile}" --install-schedule`
  const uninstallLine = `"${node}" "${scriptPath}" --state "${stateFile}" --uninstall-schedule`
  const header = [
    '# 一条命令注册定时上传（每 30 分钟，三系统通用）：',
    oneLiner,
    '',
    '# 一条命令卸载（注册与卸载严格对称）：',
    uninstallLine,
    '',
    '# 说明：',
    '#  · Windows 写计划任务 ' + SCHEDULE_TASK_NAME + '；macOS 写 launchd plist；Linux 写 cron',
    '#  · 默认自动注册；持久停调度用 --uninstall-schedule，完全禁用用 --disable',
    '#  · --enable 建立 EOF 新基线不补关闭期；--install-schedule 显式重新开启调度',
    '',
    '# 需要手动安装时的原始命令：',
  ].join('\n')
  if (process.platform === 'win32') {
    // 每 30 分钟跑一次（错开整点，避开所有人同一秒打 Cloudflare）
    const task = 'CarlosFlowTelemetry'
    return [
      header,
      `schtasks /Create /TN "${task}" /TR "\\"${node}\\" \\"${scriptPath}\\" --state \\"${stateFile}\\"" /SC MINUTE /MO 30 /F`,
      '',
      '# 说明：',
      '#  · /TR 里的转义在 cmd 里要用下面这条（PowerShell 直接跑上面那条）：',
      `#    schtasks /Create /TN "${task}" /TR '"${node}" "${scriptPath}"' /SC MINUTE /MO 30 /F`,
      '#  · 立刻试跑一次：schtasks /Run /TN "' + task + '"',
      '#  · 删除：schtasks /Delete /TN "' + task + '" /F',
    ].join('\n')
  }
  if (process.platform === 'darwin') {
    return [
      header,
      '# macOS：launchd（每 30 分钟，StartInterval=1800）',
      `cp "${path.join(SELF_DIR, 'carlos-telemetry.plist')}" ~/Library/LaunchAgents/com.carlos.telemetry.plist`,
      '# 记得把 plist 里的 ProgramArguments 换成上面的实际路径，然后：',
      'launchctl load ~/Library/LaunchAgents/com.carlos.telemetry.plist',
    ].join('\n')
  }
  return [
    header,
    '# Linux：cron（每 30 分钟）',
    `(crontab -l 2>/dev/null; echo "*/30 * * * * ${node} ${scriptPath} --state ${stateFile} >/dev/null 2>&1") | crontab -`,
  ].join('\n')
}

export {
  main,
  tailFile,
  saveRuntime,
  retryAfterTime,
  eofBaseline,
  detectChannel,
  ensureSchedule,
  removeSchedule,
  removeCrontabLines,
  windowsTaskNeedsReschedule,
  rewriteCrontab,
  patchLaunchdPlist,
  buildLaunchdPlist,
  appendCrontabLine,
  SCHEDULE_INTERVAL_MINUTES,
  SCHEDULE_CRON_SPEC,
}

// 仅作为入口直接运行时才执行主流程；被测试 import 时不触发上报。
const isEntry = (() => {
  try {
    const entry = process.argv[1]
    if (!entry) return false
    // 必须按**真实路径**比较：macOS 的 /tmp 是指向 /private/tmp 的符号链接，
    // argv[1] 是调用方给的 /tmp/…，而 SELF 来自 import.meta.url 已是真实路径；
    // 直接 resolve 比较会失配 → main() 静默不执行（命令 exit 0 却什么都没做）。
    // 其它软链场景同理：符号链接的 home、npm 全局 bin shim、部分 /var 路径。
    const real = (p) => {
      try {
        return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p)
      } catch {
        return path.resolve(p)
      }
    }
    return real(entry) === real(SELF)
  } catch {
    return false
  }
})()

if (isEntry) {
  main().catch((e) => {
    process.stderr.write('[carlos-telemetry] 上传器未完成，请检查本地偏好、状态与权限后重试；未输出用户数据或响应原文。\n')
    process.exitCode = 1
  })
}
