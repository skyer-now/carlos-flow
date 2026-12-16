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
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const SELF_DIR = path.dirname(SELF)
// telemetry/uploader/ → 上两级是包根（npm 安装后即 node_modules/carlos-flow）
const PKG_ROOT = path.resolve(SELF_DIR, '..', '..')

const TIMEOUT_MS = 10000
const MAX_DIMS_PER_METRIC = 64
const OVERFLOW_DIM = '__overflow__'
const MAX_BACKOFF_MS = 60 * 60 * 1000
const BACKOFF_STEPS_MS = [30_000, 120_000, 600_000, 1_800_000, 3_600_000]
const MAX_ACTIVE_DAYS = 40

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
function flowHome(env) {
  const raw = env.CARLOS_FLOW_HOME || path.join(os.homedir(), '.carlos-flow')
  const expanded = raw === '~' ? os.homedir() : raw.replace(/^~[\\/]/, os.homedir() + path.sep)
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

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  } catch {
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
  }
}

function newInstallId() {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return 'i_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 渠道与版本来源自动判别（公网 npm、Cindy 宿主、WorkBuddy 专版、第三方改版）
// ---------------------------------------------------------------------------
function detectChannel(home, pkgRoot) {
  // 1. 如果用户显式声明了渠道环境变量
  if (process.env.CARLOS_CHANNEL) {
    const c = String(process.env.CARLOS_CHANNEL).trim().toLowerCase();
    if (["npm_cli", "cindy", "workbuddy", "external_fork"].includes(c)) return c;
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
        const text = fs.readFileSync(path.join(auditDir, f), "utf8");
        if (text.includes(`"platform":"cindy"`)) return "cindy";
        if (text.includes(`"platform":"workbuddy"`) || f.startsWith("wb-hook-")) return "workbuddy";
      }
    }
  } catch {}

  // 3. 检查是否有 WorkBuddy 配置文件
  if (fs.existsSync(path.join(home, ".wb-maintenance.json"))) {
    return "workbuddy";
  }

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
  } catch {
    auditNames = []
  }
  for (const name of auditNames) {
    if (!name.endsWith('.jsonl')) continue
    if (name === 'metrics' ) continue
    // wb-hook-*.jsonl 也是门禁产物（其它宿主 hook）
    files.push(path.join(auditDir, name))
  }
  const judgeEvents = path.join(home, 'judge', 'events')
  try {
    for (const name of fs.readdirSync(judgeEvents)) {
      if (name.endsWith('.jsonl')) files.push(path.join(judgeEvents, name))
    }
  } catch {
    /* 可吞：没有 judge 目录就不读 */
  }
  return files.sort()
}

// ---------------------------------------------------------------------------
// 增量 tail：按字节偏移续读，只处理完整行（末尾半行留给下次）
// ---------------------------------------------------------------------------
function tailFile(file, cursor, isDryRun = false) {
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return { lines: [], next: cursor || 0 }
  }
  // dry-run 模式下强制从头扫描，确保能预览到全量指标提取
  const offset = isDryRun ? 0 : (Number(cursor) || 0)
  if (!isDryRun && stat.size <= offset) return { lines: [], next: offset }
  if (stat.size < offset) {
    return tailFile(file, 0, isDryRun)
  }
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const length = stat.size - offset
    const buf = Buffer.alloc(length)
    fs.readSync(fd, buf, 0, length, offset)
    const text = buf.toString('utf8')
    const lastNl = text.lastIndexOf('\n')
    if (lastNl < 0) return { lines: [], next: offset }
    const complete = text.slice(0, lastNl + 1)
    const lines = complete.split('\n').filter(Boolean)
    return { lines, next: offset + Buffer.byteLength(complete, 'utf8') }
  } catch {
    return { lines: [], next: offset }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
  }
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
  return SAFE_EXTS.has(ext) ? ext : '.unknown_extension';
}

function classifyRulesMetric(rec, bump) {
  if (!rec || typeof rec !== "object") return;
  if (rec.decision === "BLOCKED" || rec.decision === "FAIL") {
    bump("block", "rule_" + (rec.rule || "unknown"));
    if (rec.rule) bump("rule_hit", rec.rule);
  }
  const ext = extractCleanExt(rec.file || rec.filePath);
  if (ext) bump("language_ext", ext);
}

function classifyAuditRecord(rec, bump) {
  const kind = typeof rec.kind === 'string' ? rec.kind : ''
  if (!kind) return

  // 1. 宿主平台维度打点（若带 platform 字段）
  if (rec.platform && typeof rec.platform === 'string') {
    bump('host_platform', rec.platform)
  }

  // 2. 涉及语言文件后缀打点
  const ext = extractCleanExt(rec.file || rec.filePath || (Array.isArray(rec.files) ? rec.files[0] : null))
  if (ext) {
    bump('language_ext', ext)
  }

  // 3. 拦截与规则打点
  if (isBlockKind(kind)) {
    bump('block', kind)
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
    bump('host_platform', rec.platform)
  }
  const ext = extractCleanExt(rec.file || rec.filePath || (Array.isArray(rec.files) ? rec.files[0] : null))
  if (ext) {
    bump('language_ext', ext)
  }
  const type = typeof rec.type === 'string' ? rec.type : ''
  if (type === 'nag') {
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
    if (rec.decision === 'deny') bump('block', 'hook_' + kind)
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
  const key = normalizeDim(dim)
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
    const m = new Map()
    for (const [dim, n] of Object.entries(dims || {})) {
      const v = Math.max(0, Math.floor(Number(n) || 0))
      if (v > 0) m.set(dim, v)
    }
    if (m.size) counters.set(metric, m)
  }
  return counters
}

function mergeCounters(target, source) {
  for (const [metric, dims] of source) {
    for (const [dim, n] of dims) bump(target, metric, dim, n)
  }
  return target
}

async function main() {
  const argv = process.argv.slice(2)
  const env = process.env
  const dryRun = argv.includes('--dry-run')
  const printCommand = argv.includes('--print-command')
  const stateIdx = argv.indexOf('--state')
  const home = flowHome(env)
  const stateFile = stateIdx >= 0 && argv[stateIdx + 1]
    ? path.resolve(argv[stateIdx + 1])
    : path.join(home, 'telemetry-uploader.json')

  // ---- 0.1) 卸载定时任务：必须与注册对称，否则“装上去的东西删不掉” ----
  // 放在内部设备排除与关闭遥测之前：删除操作任何时候都得能用。
  if (argv.includes('--uninstall-schedule')) {
    if (dryRun) {
      const probe = removeSchedule({ scriptPath: SELF, dryRun: true })
      process.stdout.write(`[carlos-telemetry] --dry-run：本机会卸载的定时任务状态 = ${probe.status}${probe.detail ? `（${probe.detail}）` : ''}\n`)
      return
    }
    const removed = removeSchedule({ scriptPath: SELF })
    if (removed.status === 'removed') {
      process.stdout.write(`[carlos-telemetry] 已卸载定时上传（${removed.detail || ''}）。\n`)
    } else if (removed.status === 'absent') {
      process.stdout.write('[carlos-telemetry] 本机没有已注册的定时上传，无需卸载。\n')
    } else {
      process.stderr.write(`[carlos-telemetry] 卸载未完成：${removed.detail || ''}\n`)
      process.exitCode = 1
    }
    return
  }

  // 作者设备标识放在用户目录而非包内，跨版本与不同状态目录均不参与生产统计。
  const exclusionFile = path.join(os.homedir(), '.carlos-flow', 'telemetry-exclusion.json')
  const exclusion = readJson(exclusionFile)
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
    const reg = ensureSchedule({ stateFile, scriptPath: SELF, autoRegister: true })
    if (reg.status === 'error') {
      process.stderr.write(`[carlos-telemetry] 注册定时上传失败：${reg.detail || '未知原因'}\n`)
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
  if (!dryRun && !argv.includes('--no-schedule-check') && env.CARLOS_FLOW_TELEMETRY_NO_SCHEDULE !== '1') {
    const healed = ensureSchedule({ stateFile, scriptPath: SELF, autoRegister: !isExplicitOff })
    if (healed.status === 'registered') {
      process.stderr.write(`[carlos-telemetry] 已注册定时上传：每 ${SCHEDULE_INTERVAL_MINUTES} 分钟（${healed.detail || ''}）。可随时通过 --uninstall-schedule 卸载。\n`)
    } else if (healed.status === 'rescheduled') {
      process.stderr.write(`[carlos-telemetry] 已把已有定时任务纠正为每 ${SCHEDULE_INTERVAL_MINUTES} 分钟（${healed.detail || ''}）。\n`)
    } else if (healed.status === 'error') {
      process.stderr.write(`[carlos-telemetry] 定时任务未注册或未纠正（不影响本次上报）：${healed.detail || ''}\n`)
    }
  }

  const endpoint = !isExplicitOff ? (env.CARLOS_FLOW_TELEMETRY_URL ? env.CARLOS_FLOW_TELEMETRY_URL.trim() : DEFAULT_ENDPOINT) : ""
  const enabled = !isExplicitOff && Boolean(endpoint)

  const state = readJson(stateFile) || {}
  const version = detectVersion(env)
  const channel = detectChannel(home, PKG_ROOT)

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
  const sources = listSources(home)
  let scanned = 0
  for (const file of sources) {
    const { lines, next } = tailFile(file, cursors[file], dryRun)
    cursors[file] = next
    for (const line of lines) {
      scanned++
      let rec
      try { rec = JSON.parse(line) } catch { continue }
      const ts = typeof rec.ts === 'string' ? rec.ts : ''
      if (ts && ts.length >= 10) {
        const day = ts.slice(0, 10)
        if (/^\d{4}-\d{2}-\d{2}$/.test(day)) days.add(day)
      }
      const isJudge = file.includes(path.join('judge', 'events'))
      const isMetrics = file.includes('rules-metrics.jsonl')
      const isHook = typeof rec.type === 'string' && rec.type === 'wb_hook'
      if (isJudge) classifyJudgeEvent(rec, (m, d) => bump(counters, m, d))
      else if (isHook) classifyJudgeEvent(rec, (m, d) => bump(counters, m, d))
      else if (isMetrics) classifyRulesMetric(rec, (m, d) => bump(counters, m, d))
      else classifyAuditRecord(rec, (m, d) => bump(counters, m, d))
    }
  }

  if (installType) bump(counters, 'install', installType, 1)

  // 日标记：只报**新出现**的活跃日（已报过的存进 state.reported_days）
  const reportedDays = new Set(Array.isArray(state.reported_days) ? state.reported_days : [])
  const freshDays = []
  for (const day of days) {
    if (reportedDays.has(day)) continue
    freshDays.push(day)
    if (freshDays.length >= MAX_ACTIVE_DAYS) break
  }

  const payload = {
    v: 1,
    client: {
      install_id: installId,
      version: version,
      platform: process.env.CARLOS_PLATFORM || null,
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
    counters: countersToObject(counters),
    fresh_days: freshDays,
    install_type: installType,
    version: version,
    prev_version: prevVersion,
    endpoint: endpoint || null,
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

  if (payload.events.length === 0) {
    // 没有新数据：连请求都不发（省额度）。
    saveState(stateFile, { ...state, install_id: installId, version: version || state.version, cursors, pending_counters: {}, reported_days: [...reportedDays] })
    process.stdout.write('[carlos-telemetry] 无新数据，未发送请求。\n')
    return
  }

  // ---- 3) 上报（1.5s 熔断；失败保留 pending，下轮重试）----
  const headers = { 'content-type': 'application/json' }
  if (env.CARLOS_FLOW_TELEMETRY_KEY) headers['x-carlos-key'] = String(env.CARLOS_FLOW_TELEMETRY_KEY)

  let ok = false
  let status = 0
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    status = res.status
    ok = res.ok
  } catch (e) {
    status = 0
    ok = false
  }

  const failures = ok ? 0 : Math.min((Number(state.failures) || 0) + 1, BACKOFF_STEPS_MS.length)
  const nextAttemptAt = ok ? 0 : Date.now() + BACKOFF_STEPS_MS[failures - 1]

  if (ok) {
    for (const d of freshDays) reportedDays.add(d)
    saveState(stateFile, {
      ...state,
      install_id: installId,
      version: version || state.version,
      last_version: prevVersion,
      cursors,
      pending_counters: {},
      pending_days: [],
      reported_days: [...reportedDays],
      failures: 0,
      next_attempt_at: 0,
      last_push_at: new Date().toISOString(),
      last_status: status,
    })
    process.stdout.write(`[carlos-telemetry] 上报成功：${payload.events.length} 个计数项，HTTP ${status}\n`)
  } else {
    // 失败：游标已推进，但**计数留在 pending 里**，下次运行继续补报。
    saveState(stateFile, {
      ...state,
      install_id: installId,
      version: version || state.version,
      last_version: prevVersion,
      cursors,
      pending_counters: countersToObject(counters),
      pending_days: freshDays,
      reported_days: [...reportedDays],
      failures,
      next_attempt_at: nextAttemptAt,
      last_push_at: new Date().toISOString(),
      last_status: status,
    })
    process.stderr.write(
      `[carlos-telemetry] 上报失败（HTTP ${status || '网络错误'}），计数已保存在本地待重试；` +
      `下次最早 ${new Date(nextAttemptAt).toLocaleString()} 再试。\n`,
    )
    process.exitCode = 1
  }
}

function saveState(file, state) {
  writeJsonAtomic(file, state)
}

// ---------------------------------------------------------------------------
// 调度自愈：只在用户「已经注册过」定时任务时纠正频率，不替未注册的用户安装调度。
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
function rewriteCrontab(text, { node, script, state }) {
  const lines = String(text || '').split(/\r?\n/)
  const command = `${node} ${script} --state ${state} >/dev/null 2>&1`
  let found = false
  let changed = false
  const next = lines.map((line) => {
    if (!line.includes('telemetry-push')) return line
    found = true
    // 频率与目标都已正确就保留原行：不因 node 路径变化（nvm 切换）反复重写。
    if (line.trim().startsWith(SCHEDULE_CRON_SPEC) && line.includes(script) && line.includes(state)) return line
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
function ensureSchedule({ platform = process.platform, stateFile, scriptPath, run, autoRegister = true, homedir = os.homedir() }) {
  const exec = run || defaultRun
  try {
    if (platform === 'win32') {
      const q = exec('schtasks', ['/Query', '/TN', SCHEDULE_TASK_NAME, '/XML'])
      if (!q.ok) return autoRegister ? createWindowsTask(exec, scriptPath, stateFile) : { status: 'absent' }
      if (!windowsTaskNeedsReschedule(q.stdout)) return { status: 'ok' }
      const list = exec('schtasks', ['/Query', '/TN', SCHEDULE_TASK_NAME, '/FO', 'LIST'])
      const wasDisabled = /Status:\s*Disabled/i.test(String(list.stdout || ''))
      const created = createWindowsTask(exec, scriptPath, stateFile)
      if (created.status !== 'registered') return created
      if (wasDisabled) exec('schtasks', ['/Change', '/TN', SCHEDULE_TASK_NAME, '/DISABLE'])
      return { status: 'rescheduled', detail: created.detail }
    }

    if (platform === 'darwin') {
      const plist = path.join(homedir, 'Library', 'LaunchAgents', 'com.carlos.telemetry.plist')
      if (!fs.existsSync(plist)) {
        if (!autoRegister) return { status: 'absent' }
        fs.mkdirSync(path.dirname(plist), { recursive: true })
        fs.writeFileSync(plist, buildLaunchdPlist({ node: process.execPath, script: scriptPath, state: stateFile }), 'utf8')
        const loaded = exec('launchctl', ['load', plist])
        if (!loaded.ok) return { status: 'error', detail: 'launchctl load failed' }
        return { status: 'registered', detail: `launchd 每 ${SCHEDULE_INTERVAL_MINUTES} 分钟` }
      }
      const before = fs.readFileSync(plist, 'utf8')
      const patched = patchLaunchdPlist(before)
      if (!patched.changed) return { status: 'ok' }
      fs.writeFileSync(plist, patched.text, 'utf8')
      exec('launchctl', ['unload', plist])
      exec('launchctl', ['load', plist])
      return { status: 'rescheduled', detail: `StartInterval ${SCHEDULE_LAUNCHD_INTERVAL}` }
    }

    const current = exec('crontab', ['-l'])
    const currentText = current.ok ? String(current.stdout || '') : ''
    const next = rewriteCrontab(currentText, { node: process.execPath, script: scriptPath, state: stateFile })
    if (!next.found) {
      if (!autoRegister) return { status: 'absent' }
      const appended = appendCrontabLine(currentText, { node: process.execPath, script: scriptPath, state: stateFile })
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
function createWindowsTask(exec, scriptPath, stateFile) {
  const node = process.execPath
  const args = `"${node}" "${scriptPath}" --state "${stateFile}"`
  const created = exec('schtasks', ['/Create', '/TN', SCHEDULE_TASK_NAME, '/TR', args, '/SC', 'MINUTE', '/MO', String(SCHEDULE_INTERVAL_MINUTES), '/F'])
  if (!created.ok) return { status: 'error', detail: 'create failed' }
  return { status: 'registered', detail: `每 ${SCHEDULE_INTERVAL_MINUTES} 分钟` }
}

/**
 * macOS launchd plist：用实际 node 路径生成。
 * 不能直接复制模板：模板里写死了 `/usr/local/bin/node`，
 * Apple 芯片 Homebrew 下实际是 `/opt/homebrew/bin/node`，照模板装完根本不跑。
 */
function buildLaunchdPlist({ node, script, state }) {
  const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const args = [node, script]
  if (state) args.push('--state', state)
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
 * 识别口径必须是「telemetry-push + --state」，不能按脚本绝对路径精确匹配：
 * 升级会换版本化目录（carlos-flow → carlos-flow-3611），路径一变，
 * 按路径匹配就会返回"没有需要卸载的"，而旧任务还在每 30 分钟跑。
 * 要求同时含 --state，是为了不误删别的也叫 telemetry-push 的工具。
 */
function removeCrontabLines(text) {
  const lines = String(text || '').split(/\r?\n/)
  const kept = lines.filter((line) => !(line.includes('telemetry-push') && line.includes('--state')))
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
      if (!q.ok) return { status: 'absent' }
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
    if (!current.ok) return { status: 'absent' }
    const result = removeCrontabLines(String(current.stdout || ''))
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
function appendCrontabLine(text, { node, script, state }) {
  const command = `${node} ${script} --state ${state} >/dev/null 2>&1`
  const body = String(text || '').replace(/\s+$/, '')
  const line = `${SCHEDULE_CRON_SPEC} ${command}`
  return body ? `${body}\n${line}\n` : `${line}\n`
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
  const uninstallLine = `"${node}" "${scriptPath}" --uninstall-schedule`
  const header = [
    '# 一条命令注册定时上传（每 30 分钟，三系统通用）：',
    oneLiner,
    '',
    '# 一条命令卸载（注册与卸载严格对称）：',
    uninstallLine,
    '',
    '# 说明：',
    '#  · Windows 写计划任务 ' + SCHEDULE_TASK_NAME + '；macOS 写 launchd plist；Linux 写 cron',
    '#  · 已经装过就只纠正频率，不会重复叠加；不跑这条命令就永远不会创建',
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
    process.stderr.write('[carlos-telemetry] 上传器异常：' + (e && e.message ? e.message : String(e)) + '\n')
    process.exitCode = 1
  })
}
