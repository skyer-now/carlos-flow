// 工作流报告核心：只读采集、固定口径聚合、摘要与 Markdown 渲染。
//
// 约束：
//   · 不修改门禁状态与审计链，不调用 loadState（避免迁移/写盘），只读解析当前状态；
//   · 只做白名单投影，原始 quote / verify.cmd / scope / reason / 完整 sessionID 不进入模型；
//   · 所有输出文本在渲染阶段转义；时间按本地自然日判断，筛选依据事件 ts 而非文件 mtime/日期；
//   · 读盘、行数、事件数与耗时有上限，超限如实标记 partial 并给出不含路径的警告码。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomBytes } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { redact } from './redact.js'

export class ReportError extends Error {
  constructor(message, code = 'REPORT_ERROR') {
    super(message)
    this.name = 'ReportError'
    this.code = code
  }
}

export const REPORT_RANGES = Object.freeze({
  today: Object.freeze({ label: '今天', days: 1 }),
  '3d': Object.freeze({ label: '最近三天', days: 3 }),
  week: Object.freeze({ label: '最近一周', days: 7 }),
  month: Object.freeze({ label: '最近一月', days: 30 }),
  all: Object.freeze({ label: '安装以来', days: null }),
})

export const REPORT_FORMATS = Object.freeze({ html: 'HTML', md: 'Markdown' })

export const REPORT_DETAIL_LIMIT = 300
const LEGACY_STATE_MATCH_WINDOW_MS = 5000
const MIN_VALID_EVENT_TS = Date.UTC(2000, 0, 1)

const RANGE_ALIASES = Object.freeze({
  today: ['今天', '当天', '今日', 'today'],
  '3d': ['最近三天', '三天', '3天', '近三天', '最近3天', '近3天', '3d'],
  week: ['最近一周', '一周', '7天', '近一周', '最近7天', '近7天', 'week', '7d'],
  month: ['最近一月', '一月', '30天', '近一月', '最近30天', '近30天', '一个月', 'month', '30d'],
  all: ['安装以来', '全部', '所有', '历史', '从安装以来', 'all'],
})

const RANGE_ALIAS_LOOKUP = new Map()
for (const [range, aliases] of Object.entries(RANGE_ALIASES)) {
  for (const alias of aliases) {
    RANGE_ALIAS_LOOKUP.set(alias.normalize('NFKC').toLowerCase().replace(/\s+/g, ''), range)
  }
}

const FORMAT_LOOKUP = new Map([
  ['html', 'html'],
  ['md', 'md'],
  ['markdown', 'md'],
])

function nfkc(value) {
  return String(value ?? '').normalize('NFKC').trim()
}

/** 规范化时间范围；空值默认今天，未知值明确拒绝而非静默回退。 */
export function normalizeReportRange(value) {
  if (value === undefined || value === null) return 'today'
  const raw = nfkc(value)
  if (raw === '') return 'today'
  const key = raw.toLowerCase().replace(/\s+/g, '')
  const range = RANGE_ALIAS_LOOKUP.get(key)
  if (range) return range
  throw new ReportError(
    `未知时间范围：${raw.slice(0, 40)}。可用值：今天(today)、最近三天(3d)、最近一周(week)、最近一月(month)、安装以来(all)`,
    'INVALID_REPORT_RANGE',
  )
}

/** 规范化输出格式；空值默认 HTML，未知值明确拒绝。 */
export function normalizeReportFormat(value) {
  if (value === undefined || value === null) return 'html'
  const raw = nfkc(value)
  if (raw === '') return 'html'
  const format = FORMAT_LOOKUP.get(raw.toLowerCase())
  if (format) return format
  throw new ReportError(
    `未知输出格式：${raw.slice(0, 40)}。可用格式：html、md/markdown`,
    'INVALID_REPORT_FORMAT',
  )
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function findRangeSet(text) {
  const lower = nfkc(text).toLowerCase()
  const found = new Map()
  const aliases = [...RANGE_ALIAS_LOOKUP.keys()].sort((a, b) => b.length - a.length)
  for (const alias of aliases) {
    const range = RANGE_ALIAS_LOOKUP.get(alias)
    if (found.has(range)) continue
    const isAscii = /^[a-z0-9]+$/.test(alias)
    const hit = isAscii
      ? new RegExp(`(?<![a-z0-9])${escapeRegex(alias)}(?![a-z0-9])`, 'i').test(lower)
      : lower.includes(alias)
    if (hit) found.set(range, lower.indexOf(alias))
  }
  return found
}

function findFormatSet(text) {
  const lower = nfkc(text).toLowerCase()
  const units =
    lower.includes('markdown') ||
    /(?<![a-z0-9])md(?![a-z0-9])/i.test(lower)
  const html = /(?<![a-z0-9])html(?![a-z0-9])/i.test(lower)
  const found = new Set()
  if (units) found.add('md')
  if (html) found.add('html')
  return found
}

/**
 * 解析固定口令或自然语言报告请求（纯函数，不读写文件）。
 * 固定口令：/工作流报告 [范围] [格式]；自然语言必须含“工作流报告”与明确生成/查看动作。
 * 信息类问题（“什么是工作流报告”“怎么写”）返回 triggered:false，不生成。
 */
export function parseReportRequest(text) {
  const raw = nfkc(text)
  if (raw === '') return { triggered: false, reason: 'empty' }

  const fixed = raw.match(/^[/／]\s*工作流报告(?:\s+([\s\S]*))?$/)
  if (fixed) {
    const tokens = String(fixed[1] || '').trim().split(/\s+/).filter(Boolean)
    let range = null
    let format = null
    for (const rawToken of tokens) {
      const token = rawToken.replace(/^[，,。.；;：:]+|[，,。.；;：:]+$/g, '')
      if (!token) continue
      const key = token.toLowerCase().replace(/\s+/g, '')
      const r = RANGE_ALIAS_LOOKUP.get(key)
      const f = FORMAT_LOOKUP.get(key)
      if (!r && !f) {
        throw new ReportError(
          `无法识别的工作流报告参数：${token.slice(0, 40)}。可用范围：今天、最近三天、最近一周、最近一月、安装以来；可用格式：html、md/markdown`,
          'INVALID_REPORT_ARGUMENT',
        )
      }
      if (r) {
        if (range && range !== r) {
          throw new ReportError('一次只能生成一个时间范围的工作流报告，请只保留一个范围', 'INVALID_REPORT_ARGUMENT')
        }
        range = r
      }
      if (f) {
        if (format && format !== f) {
          throw new ReportError('一次只能选择一种报告格式，请只保留 html 或 Markdown', 'INVALID_REPORT_ARGUMENT')
        }
        format = f
      }
    }
    return { triggered: true, fixed: true, range: range || 'today', format: format || 'html' }
  }

  if (!raw.includes('工作流报告')) return { triggered: false, reason: 'not_report' }

  const informational =
    /^(?:什么是|请问什么是|啥是|解释一下|说明一下)/.test(raw) ||
    /(?:如何|怎么|怎样)(?:生成|做|导出|输出|查看|写|使用|整理).{0,16}工作流报告/.test(raw) ||
    /工作流报告.{0,10}(?:怎么写|怎么做|是什么|有什么用|怎么用|如何写|如何做)/.test(raw)
  if (informational) return { triggered: false, reason: 'informational' }

  if (!/(?:生成|导出|输出|总结|汇总|查看|看一下|看看|打开|整理|给我|发我|来一份|做一份)/.test(raw)) {
    return { triggered: false, reason: 'no_action' }
  }

  const ranges = findRangeSet(raw)
  let range = 'today'
  if (ranges.size > 1) {
    throw new ReportError('一次只能生成一个时间范围的工作流报告，请只保留一个范围', 'INVALID_REPORT_RANGE')
  }
  if (ranges.size === 1) {
    range = [...ranges.keys()][0]
  } else if (
    /(?:昨天|昨日|前天|上周|上个月|上月|去年)/.test(raw) ||
    /最近\s*(?:\d+|[一二两三四五六七八九十]+)\s*(?:天|日|周|个?月|年)/.test(raw)
  ) {
    throw new ReportError(
      '无法识别这个时间范围。可用值：今天、最近三天、最近一周、最近一月、安装以来',
      'INVALID_REPORT_RANGE',
    )
  }

  const formats = findFormatSet(raw)
  if (formats.size > 1) {
    throw new ReportError('一次只能选择一种报告格式，请只保留 html 或 Markdown', 'INVALID_REPORT_FORMAT')
  }
  const format = formats.size === 1 ? [...formats][0] : 'html'
  return { triggered: true, fixed: false, range, format }
}

function toDate(value) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value)
  if (!Number.isFinite(date.getTime())) throw new ReportError('无效的生成时间', 'INVALID_REPORT_TIME')
  return date
}

function toMs(value) {
  if (value === undefined || value === null) return null
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const ms = Date.parse(String(value))
  return Number.isFinite(ms) ? ms : null
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

export function localDateKey(value) {
  const d = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(d.getTime())) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function localMinuteKey(value) {
  const d = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(d.getTime())) return ''
  return `${localDateKey(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function formatLocalMinute(value) {
  return localMinuteKey(value)
}

function formatLocalTimeShare(value) {
  const d = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(d.getTime())) return ''
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function startOfLocalDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0)
}

/**
 * 计算报告统计时段（本地时区自然日）。
 * today/3d/week/month 含今天在内的 1/3/7/30 个自然日；all 从最早可证明记录时间到生成时刻。
 */
export function resolveReportPeriod(rangeInput, nowInput = new Date(), earliestTs = null) {
  const range = normalizeReportRange(rangeInput)
  const end = toDate(nowInput)
  let start
  let rangeLabel = REPORT_RANGES[range].label
  if (range === 'all') {
    const earliest = toMs(earliestTs)
    if (earliest !== null && earliest <= end.getTime()) {
      start = new Date(earliest)
    } else if (earliest !== null) {
      start = new Date(end.getTime())
    } else {
      // 没有记录时不伪造很早的起点，避免误导为长期历史。
      start = new Date(end.getTime())
    }
    rangeLabel = '安装以来'
  } else {
    const days = REPORT_RANGES[range].days
    start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - (days - 1), 0, 0, 0, 0)
  }
  return {
    range,
    range_label: rangeLabel,
    start,
    end,
    start_ms: start.getTime(),
    end_ms: end.getTime(),
    start_local: formatLocalMinute(start),
    end_local: formatLocalMinute(end),
    start_date: localDateKey(start),
    end_date: localDateKey(end),
  }
}

const DEFAULT_BOUNDS = Object.freeze({
  maxFiles: 1000,
  maxTotalBytes: 128 * 1024 * 1024,
  maxFileBytes: 16 * 1024 * 1024,
  maxLineBytes: 1024 * 1024,
  maxEvents: 200000,
  maxDurationMs: 10000,
  maxStates: 10000,
  maxStateFileBytes: 4 * 1024 * 1024,
  maxTotalStateBytes: 64 * 1024 * 1024,
  maxStateDurationMs: 10000,
})

function mergeBounds(bounds) {
  const out = { ...DEFAULT_BOUNDS }
  if (bounds && typeof bounds === 'object') {
    for (const [key, value] of Object.entries(bounds)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value
    }
  }
  return out
}

function warningBag() {
  const counts = new Map()
  return {
    add(code, n = 1) {
      if (n <= 0) return
      counts.set(code, (counts.get(code) || 0) + n)
    },
    list() {
      return [...counts.keys()].sort().map((code) => `${code}:${counts.get(code)}`)
    },
  }
}

function safeToken(value, max = 32) {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const out = String(value).trim()
  if (!out) return null
  return /^[A-Za-z0-9_.-]+$/.test(out) ? out.slice(0, max) : null
}

function safeSession(raw) {
  const s = typeof raw === 'string' ? raw : String(raw ?? '')
  const clean = s.replace(/[^A-Za-z0-9_.-]/g, '_')
  const usable = clean && !clean.includes('..')
  const identity = usable ? clean : 'unknown'
  const hash = createHash('sha256').update(identity).digest('hex')
  return {
    sessionKey: hash,
    idShort: `S-${hash.slice(0, 8)}`,
    conversationEligible: usable && identity !== 'unknown',
  }
}

/** 目标摘要白名单投影：脱敏、去控制字符、折叠空白、最多 60 字。 */
export function sanitizeGoal(raw) {
  let text = redact(String(raw ?? ''))
  text = text.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').replace(/\s+/g, ' ').trim()
  const chars = Array.from(text)
  if (chars.length <= 60) return chars.join('')
  return chars.slice(0, 59).join('') + '…'
}

const PLATFORM_DISPLAY = Object.freeze({
  opencode: 'OpenCode',
  claude: 'Claude Code',
  codex: 'Codex',
  kimi: 'Kimi',
  cindy: 'Cindy',
  vscode: 'VS Code',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
  gemini: 'Gemini',
  cli: 'CLI',
  other: '其他',
})

const PLATFORM_ALIASES = new Map([
  ['opencode', 'opencode'], ['opencode-ai', 'opencode'], ['opencode.cli', 'opencode'], ['opencode-desktop', 'opencode'],
  ['claude', 'claude'], ['claude-code', 'claude'], ['claude_code', 'claude'], ['claudecode', 'claude'], ['claude code', 'claude'], ['claude-cli', 'claude'],
  ['codex', 'codex'], ['codex-cli', 'codex'], ['codex_cli', 'codex'], ['codex-mcp-client', 'codex'],
  ['kimi', 'kimi'], ['kimi-code', 'kimi'], ['kimi-cli', 'kimi'], ['kimi_code', 'kimi'],
  ['cindy', 'cindy'], ['cindy-cli', 'cindy'],
  ['vscode', 'vscode'], ['vs-code', 'vscode'], ['visual studio code', 'vscode'],
  ['cursor', 'cursor'], ['cursor-cli', 'cursor'], ['cursor-vscode', 'cursor'],
  ['windsurf', 'windsurf'], ['gemini', 'gemini'], ['cli', 'cli'], ['carlos-cli', 'cli'],
])

function normalizePlatform(value) {
  if (typeof value !== 'string') return null
  const key = value.trim().toLowerCase()
  if (!key) return null
  return PLATFORM_ALIASES.get(key) || (PLATFORM_DISPLAY[key] ? key : 'other')
}

function platformDisplay(key) {
  return PLATFORM_DISPLAY[key] || PLATFORM_DISPLAY.other
}

function countArray(value) {
  return Array.isArray(value) ? value.length : 0
}

function verdictField(value) {
  if (typeof value === 'string') return safeToken(value, 32)
  if (value && typeof value === 'object' && !Array.isArray(value)) return safeToken(value.verdict, 32)
  return null
}

function projectAuditEvent(rec, ts) {
  const session = safeSession(rec.sessionID)
  const type = safeToken(rec.type, 32) || ''
  const kind = safeToken(rec.kind, 40) || ''
  const event = {
    ts,
    type,
    kind,
    sessionKey: session.sessionKey,
    id_short: session.idShort,
    conversationEligible: session.conversationEligible,
    platform: normalizePlatform(rec.platform),
  }
  const cardTs = Number(rec.card_ts)
  if (Number.isSafeInteger(cardTs) && cardTs > 0) event.card_ts = cardTs
  if (typeof rec.ok === 'boolean') event.ok = rec.ok
  if (Number.isFinite(Number(rec.exitCode))) event.exitCode = Number(rec.exitCode)
  const role = safeToken(rec.role, 20)
  if (role) event.role = role
  const verdict = verdictField(rec.verdict)
  if (verdict) event.verdict = verdict
  const standards = verdictField(rec.standards)
  if (standards) event.standards = standards
  const spec = verdictField(rec.spec)
  if (spec) event.spec = spec
  const falsifyVerdict = verdictField(rec.falsify_verdict)
  if (falsifyVerdict) event.falsify_verdict = falsifyVerdict
  if (Array.isArray(rec.violations) && rec.violations.length) event.violations_count = rec.violations.length
  if (Array.isArray(rec.introduced) && rec.introduced.length) event.introduced_count = rec.introduced.length
  if (((type === 'decision' && kind === 'accepted') || (type === 'run' && kind === 'activation')) && typeof rec.goal === 'string') {
    event.goal = sanitizeGoal(rec.goal)
  }
  return event
}

function regularFileInfo(filePath) {
  try {
    const st = fs.lstatSync(filePath)
    if (st.isSymbolicLink()) return { kind: 'symlink' }
    if (!st.isFile()) return { kind: 'nonregular' }
    return { kind: 'file', size: st.size }
  } catch (e) {
    if (e && e.code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'error' }
  }
}

function forEachCompleteLine(file, maxBytes, maxLineBytes, onLine, handlers) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
  } catch (e) {
    handlers.onError?.(e)
    return { bytesRead: 0, stopped: true }
  }
  let bytesRead = 0
  let fileTruncated = false
  let lineTooLarge = false
  const buf = Buffer.allocUnsafe(64 * 1024)
  const decoder = new StringDecoder('utf8')
  let rest = ''
  try {
    for (;;) {
      if (maxBytes === 0 || bytesRead >= maxBytes) {
        if (bytesRead >= maxBytes) fileTruncated = true
        break
      }
      const want = Math.min(buf.length, maxBytes - bytesRead)
      const n = fs.readSync(fd, buf, 0, want, null)
      if (n <= 0) break
      bytesRead += n
      rest += decoder.write(buf.subarray(0, n))
      let index
      while ((index = rest.indexOf('\n')) >= 0) {
        const rawLine = rest.slice(0, index).replace(/\r$/, '')
        rest = rest.slice(index + 1)
        if (lineTooLarge) {
          lineTooLarge = false
          continue
        }
        if (Buffer.byteLength(rawLine, 'utf8') > maxLineBytes) {
          handlers.onOversizeLine?.()
          continue
        }
        if (onLine(rawLine) === false) return { bytesRead, stopped: true, fileTruncated }
      }
      if (Buffer.byteLength(rest, 'utf8') > maxLineBytes) {
        handlers.onOversizeLine?.()
        rest = ''
        lineTooLarge = true
      }
    }
    rest += decoder.end()
    if (!fileTruncated && rest.length > 0) {
      // 没有换行结尾的尾部按截断行处理，不把可能写了一半的记录当完整证据。
      handlers.onTruncatedTail?.()
    }
  } catch (e) {
    handlers.onError?.(e)
    return { bytesRead, stopped: true, fileTruncated }
  } finally {
    try { fs.closeSync(fd) } catch {}
  }
  return { bytesRead, stopped: false, fileTruncated }
}

function dateKeysInRange(startMs, endMs) {
  if (startMs === null || endMs === null) return null
  const startKey = localDateKey(startMs)
  const endKey = localDateKey(endMs)
  return { startKey, endKey }
}

/**
 * 只读、有界扫描 gate-audit 日文件及滚动分片。
 * 仅按文件名日期选候选文件；事件是否计入由 ts 与 start/end 判定，并按事件本地自然日归日。
 */
export function collectAuditEvents({ auditDir, start = null, end = null, bounds = {} } = {}) {
  const b = mergeBounds(bounds)
  const warnings = warningBag()
  const stats = {
    files_scanned: 0,
    lines_scanned: 0,
    bytes_read: 0,
    events: 0,
    invalid_lines: 0,
    invalid_timestamps: 0,
    oversized_lines: 0,
    truncated_tails: 0,
    missing_dir: false,
    earliest_ts: null,
  }
  const events = []
  if (!auditDir || typeof auditDir !== 'string') {
    return { events, stats, partial: false, warnings: [] }
  }
  let names
  try {
    names = fs.readdirSync(auditDir)
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      stats.missing_dir = true
      return { events, stats, partial: false, warnings: [] }
    }
    warnings.add('audit_read_error')
    return { events, stats, partial: true, warnings: warnings.list() }
  }

  const startMs = toMs(start)
  const endMs = toMs(end)
  const keys = dateKeysInRange(startMs, endMs)
  const matched = []
  for (const name of names) {
    const m = /^(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.jsonl$/.exec(name)
    if (!m) continue
    if (keys && (m[1] < keys.startKey || m[1] > keys.endKey)) continue
    matched.push({ name, date: m[1], seq: m[2] === undefined ? 0 : Number(m[2]) })
  }
  matched.sort((a, b) => (a.date === b.date ? a.seq - b.seq : a.date < b.date ? -1 : 1))

  const startedAt = Date.now()
  let stopAll = false
  for (const item of matched) {
    if (stopAll) break
    if (stats.files_scanned >= b.maxFiles) {
      warnings.add('audit_file_budget_exceeded')
      break
    }
    const file = path.join(auditDir, item.name)
    const info = regularFileInfo(file)
    if (info.kind === 'missing') continue
    if (info.kind === 'symlink') {
      warnings.add('audit_link_skipped')
      continue
    }
    if (info.kind !== 'file') {
      warnings.add('audit_non_regular_skipped')
      continue
    }
    stats.files_scanned += 1
    const remainingTotal = b.maxTotalBytes - stats.bytes_read
    if (remainingTotal <= 0) {
      warnings.add('audit_total_budget_exceeded')
      break
    }
    const maxBytes = Math.min(b.maxFileBytes, remainingTotal)
    if (info.size > b.maxFileBytes) warnings.add('audit_file_budget_exceeded')
    else if (info.size > remainingTotal) warnings.add('audit_total_budget_exceeded')

    const result = forEachCompleteLine(
      file,
      maxBytes,
      b.maxLineBytes,
      (line) => {
        if (Date.now() - startedAt > b.maxDurationMs) {
          warnings.add('audit_duration_budget_exceeded')
          stopAll = true
          return false
        }
        if (!line.trim()) return true
        stats.lines_scanned += 1
        let rec
        try {
          rec = JSON.parse(line)
          if (!rec || typeof rec !== 'object' || Array.isArray(rec)) throw new Error('invalid record')
        } catch {
          stats.invalid_lines += 1
          warnings.add('audit_invalid_lines')
          return true
        }
        const ts = Date.parse(rec.ts)
        if (!Number.isFinite(ts) || ts < MIN_VALID_EVENT_TS) {
          stats.invalid_timestamps += 1
          warnings.add('audit_invalid_timestamp')
          return true
        }
        if (startMs !== null && ts < startMs) return true
        if (endMs !== null && ts > endMs) return true
        if (events.length >= b.maxEvents) {
          warnings.add('audit_event_budget_exceeded')
          stopAll = true
          return false
        }
        events.push(projectAuditEvent(rec, ts))
        stats.events += 1
        if (stats.earliest_ts === null || ts < stats.earliest_ts) stats.earliest_ts = ts
        return true
      },
      {
        onOversizeLine() {
          stats.oversized_lines += 1
          warnings.add('audit_line_too_large')
        },
        onTruncatedTail() {
          stats.truncated_tails += 1
          warnings.add('audit_truncated_tail')
        },
        onError() {
          warnings.add('audit_read_error')
        },
      },
    )
    stats.bytes_read += result.bytesRead
    if (result.stopped) stopAll = true
  }
  return { events, stats, partial: warnings.list().length > 0, warnings: warnings.list() }
}

/**
 * 宿主钩子（Claude Code / Kimi / OpenCode 插件等）的写前拒绝只落在 gate-usage（不含命令原文），
 * 不进 gate-audit 哈希链。报告只读补计其中「宿主工具」的拒绝；MCP 门面（carlos_* / flow_*）的拒绝
 * 已在 gate-audit 留痕，这里跳过以免重复计数。读取预算与告警口径与 collectAuditEvents 一致。
 */
export function collectUsageDenials({ usageDir, start = null, end = null, bounds = {} } = {}) {
  const b = mergeBounds(bounds)
  const warnings = warningBag()
  const events = []
  if (!usageDir || typeof usageDir !== 'string') return { events, partial: false, warnings: [] }
  let names
  try {
    names = fs.readdirSync(usageDir)
  } catch (e) {
    if (e && e.code === 'ENOENT') return { events, partial: false, warnings: [] }
    warnings.add('usage_read_error')
    return { events, partial: true, warnings: warnings.list() }
  }
  const startMs = toMs(start)
  const endMs = toMs(end)
  const keys = dateKeysInRange(startMs, endMs)
  const files = names
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && (!keys || (name.slice(0, 10) >= keys.startKey && name.slice(0, 10) <= keys.endKey)))
    .sort()
  if (files.length > b.maxFiles) warnings.add('usage_file_budget_exceeded')
  const unknownSession = safeSession('unknown')
  const startedAt = Date.now()
  let bytesRead = 0
  for (const name of files.slice(0, b.maxFiles)) {
    const file = path.join(usageDir, name)
    const info = regularFileInfo(file)
    if (info.kind === 'missing') continue
    if (info.kind !== 'file') {
      warnings.add(info.kind === 'symlink' ? 'usage_link_skipped' : 'usage_non_regular_skipped')
      continue
    }
    const remaining = b.maxTotalBytes - bytesRead
    if (remaining <= 0) {
      warnings.add('usage_total_budget_exceeded')
      break
    }
    let stop = false
    const result = forEachCompleteLine(
      file,
      Math.min(b.maxFileBytes, remaining),
      b.maxLineBytes,
      (line) => {
        if (Date.now() - startedAt > b.maxDurationMs) {
          warnings.add('usage_duration_budget_exceeded')
          stop = true
          return false
        }
        if (!line.trim()) return true
        let rec
        try { rec = JSON.parse(line) } catch { warnings.add('usage_invalid_lines'); return true }
        if (!rec || rec.type !== 'usage_observation' || rec.outcome !== 'deny') return true
        if (/^(?:carlos_|flow_)/.test(String(rec.tool || ''))) return true
        const ts = Date.parse(rec.ts)
        if (!Number.isFinite(ts) || ts < MIN_VALID_EVENT_TS) return true
        if (startMs !== null && ts < startMs) return true
        if (endMs !== null && ts > endMs) return true
        if (events.length >= b.maxEvents) {
          warnings.add('usage_event_budget_exceeded')
          stop = true
          return false
        }
        const rawKind = safeToken(rec.block_kind, 40) || ''
        const finding = BLOCKED_FINDING_KINDS.has(rawKind)
        events.push({
          ts,
          // 未知类别按通用「blocked」决策计入，保证宿主拒绝不会因类别缺失而被漏计。
          type: finding ? 'finding' : 'decision',
          kind: finding || BLOCKED_DECISION_KINDS.has(rawKind) ? rawKind : 'blocked',
          source: 'hook',
          sessionKey: unknownSession.sessionKey,
          id_short: unknownSession.idShort,
          conversationEligible: false,
          platform: normalizePlatform(rec.platform),
        })
        return true
      },
      {
        onOversizeLine() { warnings.add('usage_line_too_large') },
        onTruncatedTail() { warnings.add('usage_truncated_tail') },
        onError() { warnings.add('usage_read_error') },
      },
    )
    bytesRead += result.bytesRead
    if (stop || result.stopped) break
  }
  return { events, partial: warnings.list().length > 0, warnings: warnings.list() }
}

function projectStateSnapshot(rec, dirName) {
  const baseSid = dirName.replace(/_[0-9a-f]{8}$/i, '') || dirName
  const session = safeSession(baseSid)
  const card = rec.card && typeof rec.card === 'object' && !Array.isArray(rec.card) ? rec.card : null
  const cardTs = Number(rec.card_ts)
  const verify = rec.last_verify && typeof rec.last_verify === 'object' && !Array.isArray(rec.last_verify) ? rec.last_verify : null
  const falsify = rec.last_falsify && typeof rec.last_falsify === 'object' && !Array.isArray(rec.last_falsify) ? rec.last_falsify : null
  const axes = rec.audit_axes && typeof rec.audit_axes === 'object' && !Array.isArray(rec.audit_axes) ? rec.audit_axes : null
  return {
    sessionKey: session.sessionKey,
    id_short: session.idShort,
    card_ts: Number.isSafeInteger(cardTs) && cardTs > 0 ? cardTs : null,
    has_card: Boolean(card),
    goal: sanitizeGoal(card && typeof card.goal === 'string' ? card.goal : ''),
    verdict: safeToken(rec.verdict, 24),
    completed_ok: rec.completed_ok === true,
    stale: rec.stale === true,
    activation_pending_count: countArray(rec.activation_pending),
    dispatch_count: Number.isFinite(Number(rec.dispatch_count)) ? Number(rec.dispatch_count) : null,
    last_verify_ok: verify && typeof verify.ok === 'boolean' ? verify.ok : null,
    last_verify_card_ts: verify && Number.isSafeInteger(Number(verify.card_ts)) ? Number(verify.card_ts) : null,
    last_falsify_verdict: falsify ? safeToken(falsify.verdict, 24) : null,
    last_falsify_card_ts: falsify && Number.isSafeInteger(Number(falsify.card_ts)) ? Number(falsify.card_ts) : null,
    standards: verdictField(axes && axes.standards),
    spec: verdictField(axes && axes.spec),
  }
}

/**
 * 只读扫描 runs/<会话>/state.json 当前保留快照。
 * 不调用 loadState（避免迁移/写盘），跳过符号链接/非普通文件/损坏文件并计入警告。
 */
export function collectStateSnapshots({ runsDir, bounds = {} } = {}) {
  const b = mergeBounds(bounds)
  const warnings = warningBag()
  const stats = {
    files_scanned: 0,
    states: 0,
    bytes_read: 0,
    invalid_states: 0,
    missing_dir: false,
    links_skipped: 0,
  }
  const states = []
  if (!runsDir || typeof runsDir !== 'string') {
    return { states, stats, partial: false, warnings: [] }
  }
  let entries
  try {
    entries = fs.readdirSync(runsDir)
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      stats.missing_dir = true
      return { states, stats, partial: false, warnings: [] }
    }
    warnings.add('state_read_error')
    return { states, stats, partial: true, warnings: warnings.list() }
  }
  entries.sort()
  const startedAt = Date.now()
  for (const name of entries) {
    if (stats.states >= b.maxStates) {
      warnings.add('state_count_budget_exceeded')
      break
    }
    if (Date.now() - startedAt > b.maxStateDurationMs) {
      warnings.add('state_duration_budget_exceeded')
      break
    }
    const dir = path.join(runsDir, name)
    let dirInfo
    try {
      dirInfo = fs.lstatSync(dir)
    } catch (e) {
      if (e && e.code === 'ENOENT') continue
      warnings.add('state_read_error')
      continue
    }
    if (dirInfo.isSymbolicLink()) {
      stats.links_skipped += 1
      warnings.add('state_link_skipped')
      continue
    }
    if (!dirInfo.isDirectory()) {
      warnings.add('state_non_regular_skipped')
      continue
    }
    const stateFile = path.join(dir, 'state.json')
    const info = regularFileInfo(stateFile)
    if (info.kind === 'missing') continue
    if (info.kind === 'symlink') {
      stats.links_skipped += 1
      warnings.add('state_link_skipped')
      continue
    }
    if (info.kind !== 'file') {
      warnings.add('state_non_regular_skipped')
      continue
    }
    if (stats.bytes_read + info.size > b.maxTotalStateBytes) {
      warnings.add('state_total_budget_exceeded')
      break
    }
    if (info.size > b.maxStateFileBytes) {
      warnings.add('state_file_budget_exceeded')
      continue
    }
    let parsed
    try {
      const raw = fs.readFileSync(stateFile, 'utf8')
      stats.files_scanned += 1
      stats.bytes_read += Buffer.byteLength(raw, 'utf8')
      parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid state')
    } catch {
      stats.invalid_states += 1
      warnings.add('state_invalid')
      continue
    }
    states.push(projectStateSnapshot(parsed, name))
    stats.states += 1
  }
  return { states, stats, partial: warnings.list().length > 0, warnings: warnings.list() }
}

const BLOCKED_DECISION_KINDS = new Set([
  'blocked',
  'verdict_denied',
  'scope_violation',
  'bypass_denied',
  'command_denied',
  'verify_loop_blocked',
  'verify_race_detected',
  'doc_baseline_failed',
])

const BLOCKED_FINDING_KINDS = new Set([
  'dangerous_shell',
  'no_card',
  'no_card_blocked',
  'system_protected',
  'system_tamper',
  'shell_tool_no_card',
  'shell_tool_out_of_scope',
  'shell_redirect_no_card',
  'shell_redirect_out_of_scope',
  'shell_write_unresolved',
  'shell_redirect_unresolved',
  'hook_error',
  'inline_script_write_no_card',
  'no_path',
  'invalid_path',
])

function isBlockedEvent(event) {
  if (event.type === 'decision' && BLOCKED_DECISION_KINDS.has(event.kind)) return true
  if (event.type === 'run' && event.kind === 'falsify_denied') return true
  if (event.type === 'finding' && BLOCKED_FINDING_KINDS.has(event.kind)) return true
  return false
}

export const BLOCKED_REASON_LABELS = Object.freeze([
  '改了允许范围外的文件',
  '审核条件未满足',
  '检查或反向验证未通过',
  '危险操作 / 没建任务就改动',
  '授权或免检不允许',
  '其他规则拦截',
  '暂时无法确认',
])

function classifyBlocked(event) {
  const kind = event.kind || ''
  if (
    kind === 'scope_violation' ||
    kind === 'shell_redirect_out_of_scope' ||
    kind === 'shell_tool_out_of_scope' ||
    (event.violations_count || 0) > 0 ||
    (event.introduced_count || 0) > 0
  ) {
    return BLOCKED_REASON_LABELS[0]
  }
  if (kind === 'verdict_denied') {
    const standardsOk = event.standards === 'PASS'
    const specOk = event.spec === 'PASS'
    if (!standardsOk || !specOk) return BLOCKED_REASON_LABELS[1]
    if (event.exitCode !== undefined && event.exitCode !== 0) return BLOCKED_REASON_LABELS[2]
    return BLOCKED_REASON_LABELS[5]
  }
  if (
    kind === 'falsify_denied' ||
    kind === 'verify_loop_blocked' ||
    kind === 'verify_race_detected' ||
    (event.exitCode !== undefined && event.exitCode !== 0) ||
    (event.falsify_verdict && event.falsify_verdict !== 'meaningful')
  ) {
    return BLOCKED_REASON_LABELS[2]
  }
  if (
    kind === 'command_denied' ||
    kind === 'dangerous_shell' ||
    kind === 'no_card' ||
    kind.startsWith('no_card_') ||
    kind === 'shell_tool_no_card' ||
    kind === 'shell_redirect_no_card' ||
    kind === 'system_tamper' ||
    kind.startsWith('system_tamper') ||
    kind === 'inline_script_write_no_card'
  ) {
    return BLOCKED_REASON_LABELS[3]
  }
  if (kind === 'bypass_denied') return BLOCKED_REASON_LABELS[4]
  if (kind === 'blocked' || BLOCKED_FINDING_KINDS.has(kind) || BLOCKED_DECISION_KINDS.has(kind)) {
    return BLOCKED_REASON_LABELS[5]
  }
  return BLOCKED_REASON_LABELS[6]
}

function taskKeyForAccepted(event) {
  if (event.card_ts) return `${event.sessionKey}|c:${event.card_ts}`
  return `${event.sessionKey}|legacy:${event.ts}`
}

function findStateForTask(task, stateMap, statesBySession) {
  if (task.card_ts) {
    const exact = stateMap.get(`${task.sessionKey}|c:${task.card_ts}`)
    if (exact) return exact
    return null
  }
  const list = statesBySession.get(task.sessionKey) || []
  if (!list.length) return null
  // 旧记录缺 card_ts 时按时间就近匹配当前快照，不取读取顺序的第一个，也不能跨到远处卡片。
  let best = null
  let bestDiff = Infinity
  for (const state of list) {
    if (!Number.isFinite(state.card_ts) || state.card_ts <= 0) continue
    const diff = Math.abs(state.card_ts - task.accepted_ts)
    if (diff < bestDiff) {
      best = state
      bestDiff = diff
    }
  }
  return best && bestDiff <= LEGACY_STATE_MATCH_WINDOW_MS ? best : null
}

const TASK_STATUS_LABELS = Object.freeze({
  approved: '审核通过',
  pending: '待审核',
  rejected: '审核不通过',
})

/** 统一任务状态判定：每个任务只在这里判定一次，指标、趋势、摘要与明细共用。 */
function classifyTask(task) {
  const resolution = task.resolutionVerdict || null
  const stateVerdict = task.state && task.state.verdict ? task.state.verdict : null
  if (resolution === 'PASS') return { statusCode: 'approved', verdict: 'PASS' }
  if (!resolution && stateVerdict === 'PASS' && task.state && !task.state.stale) {
    return { statusCode: 'approved', verdict: 'PASS' }
  }
  if (resolution && resolution !== 'PASS') return { statusCode: 'rejected', verdict: resolution }
  // 仅状态里保留旧 PASS 但已过期时不算最终通过，按待审核/过期处理。
  if (!resolution && stateVerdict && stateVerdict !== 'PASS') return { statusCode: 'rejected', verdict: stateVerdict }
  return { statusCode: 'pending', verdict: resolution || stateVerdict || null }
}

function pickStage(task, classification) {
  const state = task.state
  if (state) {
    if (state.stale) return '已过期'
    if (state.activation_pending_count > 0) return '占位卡待补'
    if (classification.statusCode === 'approved') return '已通过'
    if (classification.statusCode === 'rejected') return `已裁定 ${classification.verdict}`
    if (state.verdict) return `已裁定 ${state.verdict}`
    if (state.last_verify_ok === false) return '检查未通过'
    if (state.last_falsify_verdict && state.last_falsify_verdict !== 'meaningful') return '反向验证未通过'
    return '待审'
  }
  if (classification.statusCode === 'rejected' && classification.verdict) {
    return `已裁定 ${classification.verdict}`
  }
  return '仅日志记录'
}

function isTestOrPlaceholderGoal(goal) {
  return /^(?:测试|试一下|试运行|占位|示例|demo(?:$|[\s:：])|test(?:$|[\s:：]))/i.test(String(goal || '').trim())
}

/** 面向普通用户的进度说明；needsAction 只用于待审核任务的“需要你处理”拆分。 */
function taskProgress(task, statusCode, verdict) {
  if (statusCode === 'approved') return { note: '', short: '', needsAction: false }
  if (statusCode === 'rejected') {
    const v = verdict || 'DIRECTION'
    if (v === 'DIRECTION') return { note: '审核不通过：需要按审核意见调整后重新审核', short: '需按审核意见调整', needsAction: true }
    if (v === 'LOCAL') return { note: '审核不通过：局部问题修正后重新审核', short: '局部问题需修正', needsAction: true }
    return { note: `审核不通过：已裁定 ${v}`, short: '审核不通过', needsAction: true }
  }
  const state = task.state
  if (state) {
    if (state.activation_pending_count > 0) {
      return { note: '还没开始：任务信息待补齐', short: '任务信息没补齐', needsAction: true }
    }
    if (state.stale) {
      return { note: '卡住了：任务已过期，需要重新检查', short: '任务已过期', needsAction: true }
    }
    if (state.last_verify_ok === false) {
      return { note: '已安排执行，但检查没通过，需要修复后重新检查', short: '检查没通过', needsAction: true }
    }
    if (state.last_falsify_verdict && state.last_falsify_verdict !== 'meaningful') {
      return { note: '已安排执行，反向验证没通过，需要调整', short: '反向验证没通过', needsAction: true }
    }
    if (state.dispatch_count === 0) {
      return { note: '还没开始：还没有人认领或安排执行', short: '还没认领或安排执行', needsAction: true }
    }
    return { note: '已安排执行，正在等待交叉复核和最终审核', short: '等待复核与审核', needsAction: false }
  }
  if (verdict === 'PASS') return { note: '等待最终确认', short: '等待最终确认', needsAction: false }
  return { note: '只有提交记录，当前状态文件不在：可能还没开始或已归档', short: '缺少当前状态', needsAction: true }
}

function taskFailureReason(task, statusCode) {
  if (statusCode === 'approved') return '-'
  if (task.lastBlockedCategory) return task.lastBlockedCategory
  const state = task.state
  if (state) {
    if (state.activation_pending_count > 0) return '任务信息没填齐'
    if (state.stale) return '已过期'
    if (state.last_verify_ok === false) return '检查或反向验证未通过'
    if (state.last_falsify_verdict && state.last_falsify_verdict !== 'meaningful') return '检查或反向验证未通过'
    if (state.dispatch_count === 0) return '还没安排执行'
  }
  if (statusCode === 'rejected') return '审核条件未满足'
  return '-'
}

function pendingSplitPercents(metrics = {}) {
  const total = Number(metrics.pending_review) || 0
  if (total <= 0) return { needsPct: '0%', idlePct: '0%' }
  const needs = Math.max(0, Math.min(total, Number(metrics.pending_needs_action) || 0))
  const needsRaw = Math.round((needs / total) * 1000) / 10
  const idleRaw = Math.round((100 - needsRaw) * 10) / 10
  return { needsPct: `${needsRaw}%`, idlePct: `${idleRaw}%` }
}

const COMPAT_LABELS = Object.freeze({
  legacy_card_ts_fallback: '部分旧记录缺少任务卡号，已按会话时间就近兼容归并',
})

function compatibilitySummary(notes) {
  if (!Array.isArray(notes) || !notes.length) return ''
  const parts = notes
    .filter((n) => n && n.code)
    .map((n) => `${COMPAT_LABELS[n.code] || '部分旧记录已用兼容方式处理'}（${n.count} 条）`)
  return parts.length ? `兼容说明：${parts.join('；')}。` : ''
}

function summaryStateLine(metrics = {}) {
  const tasks = Number(metrics.tasks) || 0
  if (tasks === 0) return '⏳ 没有任务记录'
  const approved = Number(metrics.approved) || 0
  const pending = Number(metrics.pending_review) || 0
  const needs = Number(metrics.pending_needs_action) || 0
  const idle = Number(metrics.pending_no_action) || 0
  const rejected = Number(metrics.review_rejected) || 0
  const pendingPart = `待审核 ${pending} 个（需要你处理 ${needs} 个、暂不用管 ${idle} 个）`
  if (approved > 0) return `✅ 审核通过 ${approved} 个 · ${pendingPart} · ❌ 审核不通过 ${rejected} 个`
  return `⏳ ${pendingPart} · 审核通过没有 · ❌ 审核不通过 ${rejected} 个`
}

function escapeMarkdownCell(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/`/g, '\\`')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\r?\n/g, ' ')
}

function summaryPathFormat(format) {
  return format === 'md' ? 'Markdown' : 'HTML'
}

function timeShare(model) {
  const raw = model.period?.end_local || ''
  const m = /^\d{4}-(\d{2}-\d{2}) (\d{2}:\d{2})$/.exec(raw)
  return m ? `${m[1]} ${m[2]}` : raw
}

/** 生成服务端摘要行；模型原样展示，不自行重算数字。 */
export function buildSummaryLines(model) {
  const m = model || {}
  const rangeLabel = m.range_label || REPORT_RANGES[m.range]?.label || '今天'
  const lines = []
  lines.push(`📊 ${rangeLabel}的工作流报告 · 截至 ${timeShare(m)}`)
  if (m.empty) {
    lines.push('🌙 这段时间还没有工作记录')
  } else {
    const metrics = m.metrics || {}
    lines.push(summaryStateLine(metrics))
    const blocked = metrics.blocked ?? 0
    if (blocked > 0) {
      const top = (m.blocked_categories || []).find((x) => x.count > 0)
      const reason = top ? top.category : BLOCKED_REASON_LABELS[5]
      lines.push(`🛡️ 拦下 ${blocked} 次：${reason}`)
    } else {
      lines.push('🛡️ 没有被拦下的修改')
    }
  }
  if (m.file_path) {
    lines.push(`📄 详细报告（${summaryPathFormat(m.format)}）：\`${m.file_path}\``)
  }
  const suggestions = Array.isArray(m.next_suggestions) && m.next_suggestions.length
    ? m.next_suggestions
    : buildNextSuggestions(m)
  if (suggestions.length) {
    const joined = suggestions.length === 1
      ? suggestions[0]
      : `${suggestions.slice(0, -1).join('、')}，或${suggestions[suggestions.length - 1]}`
    lines.push(`${m.empty ? '💡 可以问我' : '💡 还可以问我'}：${joined}`)
  }
  return lines
}

/** 根据当前范围、格式与是否有数据生成 2~3 条可执行引导（空数据按规则收敛）。 */
export function buildNextSuggestions(model) {
  const m = model || {}
  const range = m.range || 'today'
  const format = m.format === 'md' ? 'md' : 'html'
  if (m.empty) {
    if (range === 'today') return ['看最近一周的工作流报告']
    if (range === 'week') return ['看最近一月的工作流报告', '看安装以来的工作流报告']
    if (range === 'month') return ['看最近一周的工作流报告', '看安装以来的工作流报告']
    return ['看今天的工作流报告', '看最近一周的工作流报告']
  }
  const ranges = {
    today: ['看最近三天', '看最近一周'],
    '3d': ['看今天', '看最近一周'],
    week: ['看最近一月', '看安装以来'],
    month: ['看最近一周', '看安装以来'],
    all: ['看今天', '看最近一周'],
  }[range] || ['看最近一周']
  return [...ranges, format === 'md' ? '换成 HTML' : '换成 Markdown'].slice(0, 3)
}

function warningSummary(warnings) {
  if (!Array.isArray(warnings) || !warnings.length) return ''
  return warnings.slice(0, 6).join('、')
}

function taskGroupDefs(model = {}) {
  const metrics = model.metrics || {}
  const groups = model.taskGroups || {}
  const count = (key, fallback) => Number.isFinite(Number(groups[key])) ? Number(groups[key]) : Number(fallback ?? 0)
  return [
    { bucket: 'action', title: '需要你处理（待审核）', count: count('action', metrics.pending_needs_action) },
    { bucket: 'progress', title: '处理中，暂不用管（待审核）', count: count('progress', 0) },
    { bucket: 'test', title: '测试/占位记录（待审核，暂不用管）', count: count('test', 0) },
    { bucket: 'rejected', title: '审核不通过', count: count('rejected', metrics.review_rejected) },
    { bucket: 'approved', title: '审核通过（生效）', count: count('approved', metrics.approved) },
  ]
}

function taskProgressText(task) {
  return String(task.progress_note || task.progress_short || task.stage || '-').trim() || '-'
}

function renderTaskGroupsMarkdown(model) {
  const tasks = Array.isArray(model.tasks) ? model.tasks : []
  if (!model.detailTotal) return '本时段没有任务记录。\n'
  const lines = []
  if (model.detailTruncated) {
    lines.push(`> 明细仅列出最近 ${tasks.length} 条任务，共 ${model.detailTotal} 条；以下分组标题按全量统计，行内容为最近样本，完整明细见报告文件。`, '')
  }
  const visibleByBucket = new Map()
  for (const task of tasks) {
    const key = task.bucket || (task.status_code === 'approved' ? 'approved' : task.status_code === 'rejected' ? 'rejected' : 'action')
    if (!visibleByBucket.has(key)) visibleByBucket.set(key, [])
    visibleByBucket.get(key).push(task)
  }
  for (const group of taskGroupDefs(model)) {
    if (!group.count) continue
    lines.push(`### ${group.title}（${group.count} 条）`, '')
    const rows = visibleByBucket.get(group.bucket) || []
    if (!rows.length) {
      lines.push('最近明细样本中未包含此类任务，完整明细见报告文件。', '')
      continue
    }
    lines.push('| 时间 | 对话 | 目标摘要 | 状态 | 进度/卡住原因 | 拦截/失败原因 |', '|---|---|---|---|---|---|')
    for (const task of rows) {
      const stage = task.stage && task.stage !== '已通过' && task.stage !== '待审' ? `（${task.stage}）` : ''
      lines.push(
        `| ${escapeMarkdownCell(task.time)} | ${escapeMarkdownCell(task.id_short)} | ${escapeMarkdownCell(task.goal || '-')} | ` +
          `${escapeMarkdownCell(task.status + stage)} | ${escapeMarkdownCell(taskProgressText(task))} | ${escapeMarkdownCell(task.reason || '-')} |`,
      )
    }
    lines.push('')
  }
  return lines.join('\n')
}

/** 渲染 Markdown 报告（HTML 与 Markdown 共用同一模型；本函数在 W1 先落地）。 */
export function renderMarkdown(model) {
  const m = model || {}
  const label = m.range_label || REPORT_RANGES[m.range]?.label || '今天'
  const lines = []
  lines.push(`# Carlos 工作流报告 · ${label}`, '')
  lines.push(`- 统计范围：${label}（${m.period?.start_local || ''} 至 ${m.period?.end_local || ''}）`)
  lines.push(`- 生成时间：${m.period?.end_local || ''}`)
  lines.push('- 数据范围：本机全部 Carlos 记录（按当前保留的任务状态与可用审计日志统计）')
  if (m.partial) lines.push('- 数据完整性：部分记录读取受限，以下指标仅基于可用记录。')
  lines.push('')

  if (m.empty) {
    lines.push('本时段没有记录。', '')
    lines.push('## 数据说明', '')
    lines.push('- 依据本机当前保留的任务状态与可用审计日志只读统计；没有记录时不堆砌 0 指标与空图表。')
    lines.push('- 报告正文不含用户原话、完整会话 ID、绝对路径、命令输出或凭据。')
    lines.push('- 报告保留：reports 目录按总计保留最近 30 份；数据截至生成时刻。')
    if (m.partial) lines.push(`- 读取警告：${warningSummary(m.warnings)}`)
    const compat = compatibilitySummary(m.compatibilityNotes)
    if (compat) lines.push(`- ${compat}`)
    return lines.join('\n') + '\n'
  }

  const metrics = m.metrics || {}
  const suggestions = Array.isArray(m.next_suggestions) ? m.next_suggestions : buildNextSuggestions(m)
  const { needsPct, idlePct } = pendingSplitPercents(metrics)
  const oneLine =
    `这段时间共记录 ${metrics.conversations ?? 0} 个对话、${metrics.tasks ?? 0} 个任务；` +
    `审核通过 ${metrics.approved ?? 0} 个，待审核 ${metrics.pending_review ?? 0} 个` +
    `（需要你处理 ${metrics.pending_needs_action ?? 0} 个（${needsPct}）、暂不用管 ${metrics.pending_no_action ?? 0} 个（${idlePct}）），` +
    `审核不通过 ${metrics.review_rejected ?? 0} 个；拦下 ${metrics.blocked ?? 0} 次。`
  lines.push('## 一句话总结', '', oneLine, '')

  lines.push('## 关键数字', '')
  lines.push('| 指标 | 数值 | 说明 |', '|---|---:|---|')
  const keys = [
    ['对话数', metrics.conversations ?? 0, '有记录的不同对话数'],
    ['任务记录', metrics.tasks ?? 0, '登记了目标与验收的任务数'],
    ['安排执行', metrics.dispatched ?? 0, '实际安排执行的次数'],
    ['检查通过', metrics.verify_passed === null ? '暂无历史检查记录' : (metrics.verify_passed ?? 0), '真实执行检查并通过的次数（旧记录暂无此事件）'],
    ['反向验证有效', metrics.reverse_verified ?? 0, '故意改坏一次后，检查能发现问题的次数'],
    ['审核通过', metrics.approved ?? 0, '按最终审核结果统计'],
    ['待审核', metrics.pending_review ?? 0, `其中需要你处理 ${metrics.pending_needs_action ?? 0} 条（${needsPct}）、暂不用管 ${metrics.pending_no_action ?? 0} 条（${idlePct}）`],
    ['审核不通过', metrics.review_rejected ?? 0, '已有审核结论为不通过，需要调整后重新审核'],
    ['拦下操作', metrics.blocked ?? 0, '按规则被拦下的操作次数'],
  ]
  for (const [name, value, desc] of keys) {
    lines.push(`| ${name} | ${escapeMarkdownCell(value)} | ${escapeMarkdownCell(desc)} |`)
  }
  lines.push('')
  if (Array.isArray(m.platforms) && m.platforms.length) {
    lines.push(`来自哪些工具：${m.platforms.map((p) => `${escapeMarkdownCell(p.name)} × ${p.count}`).join('、')}。`, '')
  }

  lines.push('## 每天的变化', '')
  if (Array.isArray(m.trend) && m.trend.length) {
    lines.push('| 日期 | 新任务 | 审核通过 | 拦下 | 检查通过 |', '|---|---:|---:|---:|---:|')
    for (const p of m.trend) {
      const verify = p.verify_passed === null ? '—' : p.verify_passed
      lines.push(`| ${p.date} | ${p.new_tasks} | ${p.approved} | ${p.blocked} | ${verify} |`)
    }
    lines.push('')
    if (m.metrics?.verify_passed === null) lines.push('> 检查通过：暂无历史检查记录；新增检查事件后，后续报告会按天展示。', '')
    if (m.trend_truncated) lines.push('> 图表仅展示最近 60 天，关键数字仍按整个统计范围统计。', '')
  } else {
    lines.push('本时段没有按天趋势可展示。', '')
  }

  lines.push('## 被拦下的原因', '')
  if (Array.isArray(m.blocked_categories) && m.blocked_categories.some((x) => x.count > 0)) {
    lines.push('| 原因 | 次数 |', '|---|---:|')
    for (const item of m.blocked_categories) {
      if (item.count > 0) lines.push(`| ${escapeMarkdownCell(item.category)} | ${item.count} |`)
    }
    lines.push('')
  } else {
    lines.push('没有被拦下的修改。', '')
  }

  lines.push('## 任务明细', '')
  lines.push(renderTaskGroupsMarkdown(m))

  lines.push('## 接下来可以问我', '')
  for (const item of suggestions) lines.push(`- ${item}`)
  lines.push('')

  lines.push('## 数据说明', '')
  lines.push('- 依据本机当前保留的任务状态与可用审计日志只读统计；不联网、不新增遥测，不读取用户原话全文。')
  lines.push('- 报告正文不含用户原话、完整会话 ID、绝对路径、命令输出或凭据；所有动态文本均已转义。')
  lines.push('- 报告保留：reports 目录按总计保留最近 30 份；数据截至生成时刻。')
  if (m.partial) lines.push(`- 读取警告：${warningSummary(m.warnings)}`)
  const compat = compatibilitySummary(m.compatibilityNotes)
  if (compat) lines.push(`- ${compat}`)
  return lines.join('\n') + '\n'
}

/**
 * 聚合入口：一次解析、一次聚合，供 Markdown 与后续 HTML 共用。
 * events/states 来自 collectAuditEvents / collectStateSnapshots；仅在 [start, end] 内的事件计入。
 */
export function aggregateReport({
  events = [],
  states = [],
  start = null,
  end = null,
  range: rangeInput = 'today',
  format: formatInput = 'html',
  now = null,
  partial = false,
  warnings = [],
} = {}) {
  const range = normalizeReportRange(rangeInput)
  const format = normalizeReportFormat(formatInput)
  const rangeLabel = REPORT_RANGES[range].label
  const endMs = toMs(end) ?? toMs(now) ?? Date.now()
  const endDate = new Date(endMs)
  const compatCounts = new Map()
  const addCompat = (code) => compatCounts.set(code, (compatCounts.get(code) || 0) + 1)

  const rawEvents = []
  for (const raw of Array.isArray(events) ? events : []) {
    if (!raw || typeof raw !== 'object') continue
    const ts = toMs(raw.ts)
    if (ts === null || ts > endMs || ts < MIN_VALID_EVENT_TS) continue
    rawEvents.push({ ...raw, ts })
  }
  rawEvents.sort((a, b) => a.ts - b.ts)

  let startMs = toMs(start)
  if (startMs === null && range === 'all') {
    const earliest = rawEvents.length ? Math.min(...rawEvents.map((e) => e.ts)) : null
    startMs = earliest !== null ? earliest : endMs
  }
  if (startMs === null) startMs = resolveReportPeriod(range, endDate).start_ms
  const cleanEvents = rawEvents.filter((event) => event.ts >= startMs)
  const period = {
    start_local: formatLocalMinute(new Date(startMs)),
    end_local: formatLocalMinute(new Date(endMs)),
    start_ms: startMs,
    end_ms: endMs,
    start_date: localDateKey(new Date(startMs)),
    end_date: localDateKey(new Date(endMs)),
  }

  const warningList = []
  const seenWarnings = new Set()
  for (const w of [...(Array.isArray(warnings) ? warnings : [])]) {
    if (typeof w === 'string' && w && !seenWarnings.has(w)) {
      seenWarnings.add(w)
      warningList.push(w)
    }
  }

  const taskEvents = []
  const taskSessions = new Set()
  const resolutionEvents = []
  const blockedEvents = []
  const verifyEvents = []
  let dispatched = 0
  let reverseVerified = 0
  const platformCounts = new Map()

  for (const event of cleanEvents) {
    if ((event.type === 'decision' && event.kind === 'accepted') || (event.type === 'run' && event.kind === 'activation')) {
      taskEvents.push(event)
      if (event.platform) platformCounts.set(event.platform, (platformCounts.get(event.platform) || 0) + 1)
    }
    if (event.type === 'resolution' && event.kind === 'verdict' && event.verdict) {
      resolutionEvents.push(event)
    }
    if (isBlockedEvent(event)) blockedEvents.push(event)
    if (event.type === 'run' && event.kind === 'snapshot' && event.ok === true && (event.role === 'executor' || event.role === 'auditor')) {
      dispatched += 1
    }
    if (event.type === 'run' && event.kind === 'falsify' && event.verdict === 'meaningful') {
      reverseVerified += 1
    }
    if (event.type === 'verify_result' || (event.type === 'run' && event.kind === 'verify_result')) {
      verifyEvents.push(event)
    }
  }

  const stateMap = new Map()
  const statesBySession = new Map()
  for (const st of Array.isArray(states) ? states : []) {
    if (!st || typeof st !== 'object') continue
    if (st.card_ts) stateMap.set(`${st.sessionKey}|c:${st.card_ts}`, st)
    if (!statesBySession.has(st.sessionKey)) statesBySession.set(st.sessionKey, [])
    statesBySession.get(st.sessionKey).push(st)
  }

  const tasks = []
  const taskByKey = new Map()
  const tasksBySession = new Map()
  for (const event of taskEvents) {
    // accepted 与 activation 都算任务记录；同会话同 card_ts 只算一条。
    let key = taskKeyForAccepted(event)
    if (event.kind === 'activation' && !event.card_ts) {
      const list = tasksBySession.get(event.sessionKey) || []
      const prev = list.length ? list[list.length - 1] : null
      if (prev && event.ts - prev.accepted_ts <= 10000) key = prev.key
    }
    const existing = taskByKey.get(key)
    if (existing) {
      if (event.goal && !existing.goal) existing.goal = event.goal
      existing.last_activity_ts = Math.max(existing.last_activity_ts, event.ts)
      continue
    }
    const state = findStateForTask(
      { sessionKey: event.sessionKey, card_ts: event.card_ts || null, accepted_ts: event.ts },
      stateMap,
      statesBySession,
    )
    const task = {
      key,
      sessionKey: event.sessionKey,
      id_short: event.id_short || 'S-unknown',
      card_ts: event.card_ts || null,
      accepted_ts: event.ts,
      last_activity_ts: event.ts,
      goal: state?.goal || event.goal || '',
      state: state || null,
      resolutionVerdict: null,
      resolutionTs: null,
      lastBlockedCategory: null,
      legacyNoCardTs: !event.card_ts,
    }
    if (task.legacyNoCardTs) addCompat('legacy_card_ts_fallback')
    tasks.push(task)
    taskByKey.set(key, task)
    if (event.conversationEligible !== false) taskSessions.add(event.sessionKey)
    if (!tasksBySession.has(event.sessionKey)) tasksBySession.set(event.sessionKey, [])
    tasksBySession.get(event.sessionKey).push(task)
  }
  for (const list of tasksBySession.values()) list.sort((a, b) => a.accepted_ts - b.accepted_ts || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))

  const findTaskForEvent = (event) => {
    const list = tasksBySession.get(event.sessionKey) || []
    if (!list.length) return null
    if (event.card_ts) {
      const exact = taskByKey.get(`${event.sessionKey}|c:${event.card_ts}`)
      if (exact) return exact
      // 有 card_ts 的旧事件不跨卡猜测；直接传入的夹具可能缺 accepted 对应卡。
      return null
    }
    // 旧事件缺少 card_ts：按同会话时间就近归属，不套到尚未接受的卡。
    let picked = null
    for (const t of list) {
      if (t.accepted_ts <= event.ts) picked = t
      else break
    }
    if (picked && event.type === 'resolution') addCompat('legacy_card_ts_fallback')
    return picked
  }

  for (const event of resolutionEvents) {
    const task = findTaskForEvent(event)
    if (!task) continue
    task.resolutionVerdict = event.verdict
    task.resolutionTs = event.ts
    task.last_activity_ts = Math.max(task.last_activity_ts, event.ts)
  }
  for (const event of blockedEvents) {
    const task = findTaskForEvent(event)
    if (!task) continue
    task.lastBlockedCategory = classifyBlocked(event)
    task.last_activity_ts = Math.max(task.last_activity_ts, event.ts)
  }
  for (const event of cleanEvents) {
    if (event.type !== 'run' || event.kind !== 'falsify' && event.kind !== 'snapshot' || !event.card_ts) continue
    if (event.kind === 'falsify' && event.verdict !== 'meaningful') continue
    if (event.kind === 'snapshot' && event.ok !== true) continue
    const task = taskByKey.get(`${event.sessionKey}|c:${event.card_ts}`)
    if (task) task.last_activity_ts = Math.max(task.last_activity_ts, event.ts)
  }

  const blockedByCategory = new Map(BLOCKED_REASON_LABELS.map((label) => [label, 0]))
  for (const event of blockedEvents) {
    const category = classifyBlocked(event)
    blockedByCategory.set(category, (blockedByCategory.get(category) || 0) + 1)
  }
  const blockedCategories = BLOCKED_REASON_LABELS
    .map((category) => ({ category, count: blockedByCategory.get(category) || 0 }))
    .filter((item) => item.count > 0)

  const verifyAvailable = verifyEvents.length > 0
  let verifyPassed = verifyAvailable ? 0 : null
  if (verifyAvailable) {
    verifyPassed = verifyEvents.filter((e) => e.ok === true).length
  }

  // 状态只计算一次：指标、待审核拆分、趋势 daily approved 与任务明细都读这一份结果。
  const classified = tasks.map((task) => {
    const classification = classifyTask(task)
    const progress = taskProgress(task, classification.statusCode, classification.verdict)
    const goal = task.goal || ''
    const bucket = classification.statusCode === 'approved'
      ? 'approved'
      : classification.statusCode === 'rejected'
        ? 'rejected'
        : isTestOrPlaceholderGoal(goal)
          ? 'test'
          : progress.needsAction ? 'action' : 'progress'
    const state = task.state
    const row = {
      id_short: task.id_short,
      goal: sanitizeGoal(goal || ''),
      status: TASK_STATUS_LABELS[classification.statusCode],
      status_code: classification.statusCode,
      bucket,
      stage: pickStage(task, classification),
      reason: taskFailureReason(task, classification.statusCode),
      progress_note: progress.note,
      progress_short: progress.short,
      time: formatLocalMinute(new Date(task.last_activity_ts)),
      source: state ? 'state' : 'log',
    }
    return { task, classification, progress, bucket, row }
  })

  const approvedCount = classified.filter((x) => x.classification.statusCode === 'approved').length
  const pendingRows = classified.filter((x) => x.classification.statusCode === 'pending')
  const pendingReview = pendingRows.length
  const pendingNeedsAction = pendingRows.filter((x) => x.bucket === 'action').length
  const pendingNoAction = Math.max(0, pendingReview - pendingNeedsAction)
  const reviewRejected = classified.filter((x) => x.classification.statusCode === 'rejected').length
  const taskGroups = { action: 0, progress: 0, test: 0, rejected: 0, approved: 0 }
  for (const item of classified) taskGroups[item.bucket] = (taskGroups[item.bucket] || 0) + 1

  const metrics = {
    conversations: taskSessions.size,
    tasks: tasks.length,
    dispatched,
    verify_passed: verifyPassed,
    reverse_verified: reverseVerified,
    approved: approvedCount,
    pending_review: pendingReview,
    pending_needs_action: pendingNeedsAction,
    pending_no_action: pendingNoAction,
    review_rejected: reviewRejected,
    unapproved: pendingReview + reviewRejected,
    blocked: blockedEvents.length,
  }
  const empty =
    metrics.conversations === 0 &&
    metrics.tasks === 0 &&
    metrics.dispatched === 0 &&
    metrics.reverse_verified === 0 &&
    metrics.blocked === 0 &&
    !verifyAvailable

  // 按天趋势：只展示最近 60 个自然日；总览数字仍按完整时段。
  let trend = []
  let trendTruncated = false
  if (!empty) {
    const endDayKey = localDateKey(new Date(endMs))
    const startDayKey = localDateKey(new Date(startMs))
    const days = []
    for (let offset = 0; offset < 60; offset += 1) {
      const d = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate() - offset)
      const key = localDateKey(d)
      if (key < startDayKey) break
      days.unshift(key)
      if (key === startDayKey) break
    }
    trendTruncated = days.length > 0 && days[0] > startDayKey
    const dayMap = new Map(days.map((key) => [key, { date: key, new_tasks: 0, approved: 0, blocked: 0, verify_passed: verifyAvailable ? 0 : null }]))
    const bump = (ts, field, amount = 1) => {
      const key = localDateKey(new Date(ts))
      const point = dayMap.get(key)
      if (point && point[field] !== null) point[field] += amount
    }
    for (const task of tasks) bump(task.accepted_ts, 'new_tasks')
    for (const item of classified) {
      if (item.classification.statusCode !== 'approved') continue
      const ts = item.task.resolutionTs || item.task.accepted_ts
      bump(ts, 'approved')
    }
    for (const event of blockedEvents) bump(event.ts, 'blocked')
    if (verifyAvailable) {
      for (const event of verifyEvents) if (event.ok === true) bump(event.ts, 'verify_passed')
    }
    trend = days.map((key) => dayMap.get(key))
  }

  const ordered = [...classified].sort((a, b) => {
    if (b.task.last_activity_ts !== a.task.last_activity_ts) return b.task.last_activity_ts - a.task.last_activity_ts
    return a.task.key < b.task.key ? -1 : a.task.key > b.task.key ? 1 : 0
  })
  const detailTotal = ordered.length
  const detailTruncated = detailTotal > REPORT_DETAIL_LIMIT
  const taskRows = ordered.slice(0, REPORT_DETAIL_LIMIT).map((item) => item.row)

  const platforms = [...platformCounts.entries()]
    .map(([key, count]) => ({ name: platformDisplay(key), count }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  const compatibilityNotes = [...compatCounts.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([code, count]) => ({ code, count }))

  const model = {
    ok: true,
    action: 'report',
    range,
    range_label: rangeLabel,
    format,
    title: `Carlos 工作流报告 · ${rangeLabel}`,
    generated_at_ms: endMs,
    generated_at_local: formatLocalMinute(new Date(endMs)),
    period,
    metrics,
    platforms,
    blocked_categories: blockedCategories,
    trend,
    trend_truncated: trendTruncated,
    tasks: taskRows,
    detailTotal,
    detailTruncated,
    taskGroups,
    empty,
    partial: Boolean(partial) || warningList.length > 0,
    warnings: warningList,
    compatibilityNotes,
  }
  model.next_suggestions = buildNextSuggestions(model)
  model.summary_lines = buildSummaryLines(model)
  return model
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeSvgText(value) {
  return escapeHtml(value).replace(/\r?\n/g, ' ')
}

function trendPeak(trend) {
  let peak = null
  for (const point of trend || []) {
    if (!peak || point.new_tasks > peak.new_tasks) peak = point
  }
  return peak
}

function renderTrendSvg(trend) {
  const points = Array.isArray(trend) ? trend : []
  if (!points.length) return ''
  const width = 920
  const height = 220
  const pad = { left: 44, right: 16, top: 18, bottom: 42 }
  const plotW = width - pad.left - pad.right
  const plotH = height - pad.top - pad.bottom
  const maxValue = Math.max(1, ...points.map((p) => Math.max(p.new_tasks, p.approved, p.blocked)))
  const step = plotW / points.length
  const gap = Math.min(4, step * 0.12)
  const inner = Math.max(1, step - gap * 2)
  const barW = Math.max(1, inner / 3)
  const y = (v) => pad.top + plotH - (v / maxValue) * plotH
  const grid = [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
    const gy = pad.top + plotH - ratio * plotH
    const label = Math.round(maxValue * ratio)
    return `<line x1="${pad.left}" y1="${gy.toFixed(1)}" x2="${width - pad.right}" y2="${gy.toFixed(1)}" class="grid"/><text x="${pad.left - 8}" y="${(gy + 4).toFixed(1)}" class="axis" text-anchor="end">${label}</text>`
  }).join('')
  const labelStep = Math.max(1, Math.ceil(points.length / 10))
  const bars = points.map((p, i) => {
    const x0 = pad.left + i * step + gap
    const parts = []
    const vals = [
      ['tasks', p.new_tasks],
      ['approved', p.approved],
      ['blocked', p.blocked],
    ]
    vals.forEach(([cls, value], j) => {
      const bh = Math.max(0, (value / maxValue) * plotH)
      const bx = x0 + j * barW
      const by = pad.top + plotH - bh
      parts.push(`<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${Math.max(0.8, barW - 0.6).toFixed(1)}" height="${bh.toFixed(1)}" class="bar ${cls}"><title>${escapeSvgText(p.date)} ${cls}: ${value}</title></rect>`)
    })
    if (i % labelStep === 0 || i === points.length - 1) {
      parts.push(`<text x="${(pad.left + i * step + step / 2).toFixed(1)}" y="${height - 14}" class="axis" text-anchor="middle">${escapeSvgText(p.date.slice(5))}</text>`)
    }
    return parts.join('')
  }).join('')
  return `<svg class="trend" viewBox="0 0 ${width} ${height}" role="img" aria-label="每天的变化趋势"><g>${grid}</g>${bars}</svg>`
}

function renderTaskTableHtml(tasks) {
  const rows = tasks.map((task) => {
    const stage = task.stage && task.stage !== '已通过' && task.stage !== '待审' ? `<span class="stage">(${escapeHtml(task.stage)})</span>` : ''
    const cls = task.status_code === 'approved' ? 'pass' : task.status_code === 'rejected' ? 'reject' : 'pending'
    return `<tr>
      <td data-label="时间">${escapeHtml(task.time)}</td>
      <td data-label="对话">${escapeHtml(task.id_short)}</td>
      <td data-label="目标摘要" class="goal">${escapeHtml(task.goal || '-')}</td>
      <td data-label="状态"><span class="badge ${cls}">${escapeHtml(task.status)}</span>${stage}</td>
      <td data-label="进度/卡住原因">${escapeHtml(taskProgressText(task))}</td>
      <td data-label="拦截/失败原因">${escapeHtml(task.reason || '-')}</td>
    </tr>`
  }).join('')
  return `<div class="table-wrap"><table class="tasks"><thead><tr><th>时间</th><th>对话</th><th>目标摘要</th><th>状态</th><th>进度/卡住原因</th><th>拦截/失败原因</th></tr></thead><tbody>${rows}</tbody></table></div>`
}

function renderTasksHtml(model) {
  const tasks = Array.isArray(model.tasks) ? model.tasks : []
  if (!model.detailTotal) return '<p class="muted">本时段没有任务记录。</p>'
  const byBucket = new Map()
  for (const task of tasks) {
    const key = task.bucket || (task.status_code === 'approved' ? 'approved' : task.status_code === 'rejected' ? 'rejected' : 'action')
    if (!byBucket.has(key)) byBucket.set(key, [])
    byBucket.get(key).push(task)
  }
  const parts = []
  if (model.detailTruncated) {
    parts.push(`<p class="note">明细仅列出最近 ${tasks.length} 条任务，共 ${model.detailTotal} 条；以下分组标题按全量统计，行内容为最近样本，完整明细见报告文件。</p>`)
  }
  for (const group of taskGroupDefs(model)) {
    if (!group.count) continue
    const rows = byBucket.get(group.bucket) || []
    parts.push(`<div class="task-group"><h3>${escapeHtml(group.title)}（${group.count} 条）</h3>`)
    parts.push(rows.length ? renderTaskTableHtml(rows) : '<p class="muted">最近明细样本中未包含此类任务，完整明细见报告文件。</p>')
    parts.push('</div>')
  }
  return parts.join('')
}

/** 渲染自包含 HTML 报告：内联 CSS/SVG、CSP、无外部资源、无 script/iframe/link，支持窄屏与深色模式。 */
export function renderHtml(model) {
  const m = model || {}
  const label = m.range_label || REPORT_RANGES[m.range]?.label || '今天'
  const title = `Carlos 工作流报告 · ${label}`
  const style = `
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--fg:#18202a;--muted:#5d6876;--line:#dce2ea;--accent:#0f6b5c;--warn:#b14b16;--pass:#0c6b3f;--pending:#8a5a00}
@media (prefers-color-scheme:dark){:root{--bg:#101418;--card:#171d24;--fg:#e8edf2;--muted:#a8b3bf;--line:#2b3540;--accent:#43c3ad;--warn:#ff9a62;--pass:#5fd296;--pending:#ffd166}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}.wrap{max-width:1040px;margin:0 auto;padding:20px 16px 40px}h1{font-size:1.55rem;margin:0 0 8px;line-height:1.3}h2{font-size:1.12rem;margin:26px 0 12px;border-bottom:1px solid var(--line);padding-bottom:6px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:14px 0}.meta{color:var(--muted);font-size:.9rem}.muted{color:var(--muted)}.one{font-weight:600}.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}.stat{border:1px solid var(--line);border-radius:10px;padding:12px}.stat .k{color:var(--muted);font-size:.84rem}.stat .v{font-size:1.45rem;font-weight:700;margin:2px 0}.stat .d{color:var(--muted);font-size:.78rem;line-height:1.45}.note{color:var(--muted);font-size:.84rem}.badge{display:inline-block;border-radius:999px;padding:1px 8px;font-size:.82rem;border:1px solid currentColor}.badge.pass{color:var(--pass)}.badge.pending{color:var(--pending)}.badge.reject{color:var(--warn)}.stage{color:var(--muted);font-size:.82rem;margin-left:4px}.task-group{margin-top:14px}.task-group h3{font-size:.98rem;margin:14px 0 6px}.table-wrap{overflow:auto}.trend{width:100%;height:auto;display:block}.trend .grid{stroke:var(--line);stroke-width:1}.trend .axis{fill:var(--muted);font-size:11px}.trend .bar{opacity:.9}.trend .bar.tasks{fill:var(--accent)}.trend .bar.approved{fill:var(--pass)}.trend .bar.blocked{fill:var(--warn)}.legend{display:flex;gap:14px;flex-wrap:wrap;font-size:.84rem;color:var(--muted);margin:6px 0 10px}.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:5px}.dot.t{background:var(--accent)}.dot.a{background:var(--pass)}.dot.b{background:var(--warn)}table{width:100%;border-collapse:collapse;font-size:.9rem}th,td{padding:8px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top;overflow-wrap:anywhere}th{color:var(--muted);font-weight:600}td.goal{max-width:340px}.foot{font-size:.82rem;color:var(--muted)}.foot li{margin:4px 0}ul.suggest{margin:6px 0 0;padding-left:20px}
@media (max-width:640px){.wrap{padding:14px 12px 32px}.stats{grid-template-columns:repeat(2,minmax(0,1fr))}table.tasks thead{display:none}table.tasks,table.tasks tbody,table.tasks tr,table.tasks td{display:block;width:100%}table.tasks tr{border:1px solid var(--line);border-radius:10px;margin:0 0 10px;padding:6px 10px}table.tasks td{border:0;padding:5px 0}table.tasks td[data-label]::before{content:attr(data-label) "：";color:var(--muted);font-size:.82rem}}
`
  const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${style}</style>`
  const meta = `<p class="meta">统计范围：${escapeHtml(label)}（${escapeHtml(m.period?.start_local || '')} 至 ${escapeHtml(m.period?.end_local || '')}）<br>生成时间：${escapeHtml(m.period?.end_local || '')}<br>数据范围：本机全部 Carlos 记录（按当前保留的任务状态与可用审计日志统计）</p>`
  if (m.empty) {
    const compatEmpty = compatibilitySummary(m.compatibilityNotes)
    return `<!doctype html><html lang="zh-CN"><head>${head}</head><body><div class="wrap"><h1>${escapeHtml(title)}</h1>${meta}<div class="card"><p>本时段没有记录。</p><p class="muted">依据本机当前保留的任务状态与可用审计日志只读统计；没有记录时不堆砌 0 指标与空图表。</p></div><ul class="foot"><li>报告正文不含用户原话、完整会话 ID、绝对路径、命令输出或凭据。</li><li>报告保留：reports 目录按总计保留最近 30 份；数据截至生成时刻。</li>${m.partial ? `<li>读取警告：${escapeHtml(warningSummary(m.warnings))}</li>` : ''}${compatEmpty ? `<li>${escapeHtml(compatEmpty)}</li>` : ''}</ul></div></body></html>`
  }
  const metrics = m.metrics || {}
  const suggestions = Array.isArray(m.next_suggestions) ? m.next_suggestions : buildNextSuggestions(m)
  const { needsPct, idlePct } = pendingSplitPercents(metrics)
  const oneLine =
    `这段时间共记录 ${metrics.conversations ?? 0} 个对话、${metrics.tasks ?? 0} 个任务；` +
    `审核通过 ${metrics.approved ?? 0} 个，待审核 ${metrics.pending_review ?? 0} 个` +
    `（需要你处理 ${metrics.pending_needs_action ?? 0} 个（${needsPct}）、暂不用管 ${metrics.pending_no_action ?? 0} 个（${idlePct}）），` +
    `审核不通过 ${metrics.review_rejected ?? 0} 个；拦下 ${metrics.blocked ?? 0} 次。`
  const statDefs = [
    ['对话数', metrics.conversations ?? 0, '有记录的不同对话数'],
    ['任务记录', metrics.tasks ?? 0, '登记了目标与验收的任务数'],
    ['安排执行', metrics.dispatched ?? 0, '实际安排执行的次数'],
    ['检查通过', metrics.verify_passed === null ? '暂无历史检查记录' : (metrics.verify_passed ?? 0), '真实执行检查并通过的次数（旧记录暂无此事件）'],
    ['反向验证有效', metrics.reverse_verified ?? 0, '故意改坏一次后，检查能发现问题的次数'],
    ['审核通过', metrics.approved ?? 0, '按最终审核结果统计'],
    ['待审核', metrics.pending_review ?? 0, `其中需要你处理 ${metrics.pending_needs_action ?? 0} 条（${needsPct}）、暂不用管 ${metrics.pending_no_action ?? 0} 条（${idlePct}）`],
    ['审核不通过', metrics.review_rejected ?? 0, '已有审核结论为不通过，需要调整后重新审核'],
    ['拦下操作', metrics.blocked ?? 0, '按规则被拦下的操作次数'],
  ]
  const statsHtml = statDefs.map(([k, v, d]) => `<div class="stat"><div class="k">${escapeHtml(k)}</div><div class="v">${escapeHtml(v)}</div><div class="d">${escapeHtml(d)}</div></div>`).join('')
  const platformHtml = Array.isArray(m.platforms) && m.platforms.length
    ? `<p class="meta">来自哪些工具：${m.platforms.map((p) => `${escapeHtml(p.name)} × ${p.count}`).join('、')}。</p>`
    : ''
  const peak = trendPeak(m.trend)
  const trendNote = peak && peak.new_tasks > 0
    ? `新增最多的一天是 ${escapeHtml(peak.date)}（${peak.new_tasks} 个新任务）。`
    : '本时段没有新增任务。'
  const trendHtml = Array.isArray(m.trend) && m.trend.length
    ? `<div class="legend"><span><i class="dot t"></i>新任务</span><span><i class="dot a"></i>审核通过</span><span><i class="dot b"></i>拦下</span></div>${renderTrendSvg(m.trend)}<p class="note">${trendNote}${m.metrics?.verify_passed === null ? ' 检查通过：暂无历史检查记录。' : ''}${m.trend_truncated ? ' 图表仅展示最近 60 天，关键数字仍按整个统计范围统计。' : ''}</p>`
    : '<p class="muted">本时段没有按天趋势可展示。</p>'
  const blockedRows = Array.isArray(m.blocked_categories) ? m.blocked_categories.filter((x) => x.count > 0) : []
  const blockedHtml = blockedRows.length
    ? `<div class="table-wrap"><table><thead><tr><th>原因</th><th>次数</th></tr></thead><tbody>${blockedRows.map((x) => `<tr><td>${escapeHtml(x.category)}</td><td>${x.count}</td></tr>`).join('')}</tbody></table></div>`
    : '<p class="muted">没有被拦下的修改。</p>'
  const footLines = [
    '依据本机当前保留的任务状态与可用审计日志只读统计；不联网、不新增遥测，不读取用户原话全文。',
    '报告正文不含用户原话、完整会话 ID、绝对路径、命令输出或凭据；所有动态文本均已转义。',
    '报告保留：reports 目录按总计保留最近 30 份；数据截至生成时刻。',
  ]
  if (m.partial) footLines.push(`读取警告：${warningSummary(m.warnings)}`)
  const compat = compatibilitySummary(m.compatibilityNotes)
  if (compat) footLines.push(compat)
  return `<!doctype html><html lang="zh-CN"><head>${head}</head><body><div class="wrap"><h1>${escapeHtml(title)}</h1>${meta}${m.partial ? '<p class="note">部分记录读取受限，以下指标仅基于可用记录。</p>' : ''}<div class="card"><h2>一句话总结</h2><p class="one">${escapeHtml(oneLine)}</p></div><div class="card"><h2>关键数字</h2><div class="stats">${statsHtml}</div>${platformHtml}</div><div class="card"><h2>每天的变化</h2>${trendHtml}</div><div class="card"><h2>被拦下的原因</h2>${blockedHtml}</div><div class="card"><h2>任务明细（共 ${m.detailTotal ?? (Array.isArray(m.tasks) ? m.tasks.length : 0)} 条）</h2>${renderTasksHtml(m)}</div><div class="card"><h2>接下来可以问我</h2><ul class="suggest">${suggestions.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul></div><ul class="foot">${footLines.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></div></body></html>`
}

function expandHomePath(p) {
  if (typeof p !== 'string' || p === '') return p
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return p
}

const REPORT_FILE_RE = /^workflow-report-(today|3d|week|month|all)-(\d{8})-(\d{6})-([0-9a-f]{4})\.(html|md)$/

function insideDir(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function formatStamp(now) {
  const d = now instanceof Date ? now : new Date(now)
  if (!Number.isFinite(d.getTime())) throw new ReportError('无效的报告时间', 'INVALID_REPORT_TIME')
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
}

function cleanupReports(dir, currentName, keep) {
  const warnings = []
  let cleaned = 0
  const keepCount = Math.max(1, Number.isSafeInteger(keep) && keep > 0 ? keep : 30)
  let names
  try {
    names = fs.readdirSync(dir)
  } catch {
    return { cleaned, warnings: ['report_cleanup_failed:1'] }
  }
  const candidates = []
  for (const name of names) {
    const m = REPORT_FILE_RE.exec(name)
    if (!m) continue
    const full = path.join(dir, name)
    let st
    try {
      st = fs.lstatSync(full)
    } catch {
      continue
    }
    if (!st.isFile() || st.isSymbolicLink()) continue
    candidates.push({ name, stamp: `${m[2]}${m[3]}`, full })
  }
  candidates.sort((a, b) => (a.stamp === b.stamp ? (a.name < b.name ? 1 : -1) : (a.stamp < b.stamp ? 1 : -1)))
  const kept = candidates.slice(0, keepCount)
  if (!kept.some((x) => x.name === currentName)) {
    const cur = candidates.find((x) => x.name === currentName)
    if (cur) {
      if (kept.length >= keepCount) kept.pop()
      kept.push(cur)
    }
  }
  const keptNames = new Set(kept.map((x) => x.name))
  let failed = 0
  for (const item of candidates) {
    if (keptNames.has(item.name)) continue
    try {
      fs.unlinkSync(item.full)
      cleaned += 1
    } catch (e) {
      if (e && e.code === 'ENOENT') continue
      failed += 1
    }
  }
  if (failed > 0) warnings.push(`report_cleanup_failed:${failed}`)
  return { cleaned, warnings }
}

/** 安全落盘：目录校验 + 同目录独占临时文件 + 原子改名；写失败不返回假路径、不清理旧报告。 */
export function safeWriteReport({ content, html, md, flowHome, range, format, now = new Date(), keep = 30 } = {}) {
  let rangeValue
  let formatValue
  try {
    rangeValue = normalizeReportRange(range)
    formatValue = normalizeReportFormat(format)
  } catch (e) {
    return { ok: false, reason: e.message }
  }
  const text = content !== undefined ? content : (formatValue === 'md' ? md : html)
  if (typeof text !== 'string') return { ok: false, reason: '报告内容为空' }
  const rawHome = flowHome || process.env.CARLOS_FLOW_HOME || path.join(os.homedir(), '.carlos-flow')
  const homeAbs = path.resolve(expandHomePath(String(rawHome)))
  let realHome
  try {
    fs.mkdirSync(homeAbs, { recursive: true, mode: 0o700 })
    realHome = fs.realpathSync.native ? fs.realpathSync.native(homeAbs) : fs.realpathSync(homeAbs)
  } catch {
    return { ok: false, reason: '报告目录不可用' }
  }
  const reportsDir = path.join(realHome, 'reports')
  let st = null
  try { st = fs.lstatSync(reportsDir) } catch (e) { if (!e || e.code !== 'ENOENT') return { ok: false, reason: '报告目录不可用' } }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: 'reports 目录不是安全的普通目录' }
  } else {
    try { fs.mkdirSync(reportsDir, { mode: 0o700 }) } catch { return { ok: false, reason: '报告目录创建失败' } }
  }
  let realReports
  try {
    const check = fs.lstatSync(reportsDir)
    if (check.isSymbolicLink() || !check.isDirectory()) return { ok: false, reason: 'reports 目录不是安全的普通目录' }
    realReports = fs.realpathSync.native ? fs.realpathSync.native(reportsDir) : fs.realpathSync(reportsDir)
  } catch {
    return { ok: false, reason: '报告目录不可用' }
  }
  if (!insideDir(realHome, realReports) || realReports !== path.join(realHome, 'reports')) {
    return { ok: false, reason: 'reports 目录解析越界' }
  }
  const ext = formatValue === 'md' ? 'md' : 'html'
  const stamp = formatStamp(now)
  let finalPath = null
  let tmpPath = null
  let bytes = 0
  let lastError = null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const rand = randomBytes(2).toString('hex')
    const name = `workflow-report-${rangeValue}-${stamp}-${rand}.${ext}`
    const candidate = path.join(realReports, name)
    try {
      fs.lstatSync(candidate)
      continue
    } catch (e) {
      if (!e || e.code !== 'ENOENT') { lastError = e; break }
    }
    const tmpName = `.${name}.tmp-${randomBytes(3).toString('hex')}`
    const tmp = path.join(realReports, tmpName)
    let fd = null
    try {
      fd = fs.openSync(tmp, 'wx', 0o600)
      const buf = Buffer.from(text, 'utf8')
      bytes = buf.length
      let offset = 0
      while (offset < buf.length) {
        const n = fs.writeSync(fd, buf, offset, buf.length - offset)
        if (n <= 0) throw new Error('write stalled')
        offset += n
      }
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = null
      fs.renameSync(tmp, candidate)
      finalPath = candidate
      tmpPath = null
      break
    } catch (e) {
      lastError = e
      if (fd !== null) { try { fs.closeSync(fd) } catch {} }
      if (tmpPath || fs.existsSync(tmp)) { try { fs.unlinkSync(tmp) } catch {} }
    }
  }
  if (!finalPath) {
    return { ok: false, reason: '报告写入失败' + (lastError && lastError.code ? `（${String(lastError.code).slice(0, 24)}）` : '') }
  }
  const cleanup = cleanupReports(realReports, path.basename(finalPath), keep)
  return { ok: true, path: finalPath, file_name: path.basename(finalPath), bytes, cleaned: cleanup.cleaned, warnings: cleanup.warnings }
}

/** 唯一对外入口：只读采集 + 聚合 + 渲染 + 安全写入，返回短回执（不含明细数组/HTML 全文）。 */
export function generateWorkflowReport({ range: rangeInput = 'today', format: formatInput = 'html', flowHome, now = new Date(), bounds = {}, keep = 30 } = {}) {
  const range = normalizeReportRange(rangeInput)
  const format = normalizeReportFormat(formatInput)
  const generated = now instanceof Date ? new Date(now.getTime()) : new Date(now)
  if (!Number.isFinite(generated.getTime())) throw new ReportError('无效的报告生成时间', 'INVALID_REPORT_TIME')
  const rawHome = flowHome || process.env.CARLOS_FLOW_HOME || path.join(os.homedir(), '.carlos-flow')
  const homeAbs = path.resolve(expandHomePath(String(rawHome)))
  const auditDir = path.join(homeAbs, 'gate-audit')
  const runsDir = path.join(homeAbs, 'gate-state', 'runs')
  let period
  let audit
  if (range === 'all') {
    audit = collectAuditEvents({ auditDir, start: null, end: generated.getTime(), bounds })
    period = resolveReportPeriod('all', generated, audit.stats.earliest_ts)
  } else {
    period = resolveReportPeriod(range, generated)
    audit = collectAuditEvents({ auditDir, start: period.start_ms, end: period.end_ms, bounds })
  }
  const snapshots = collectStateSnapshots({ runsDir, bounds })
  const usage = collectUsageDenials({ usageDir: path.join(homeAbs, 'gate-usage'), start: period.start_ms, end: period.end_ms, bounds })
  const warnings = [...audit.warnings, ...snapshots.warnings, ...usage.warnings]
  const model = aggregateReport({
    events: [...audit.events, ...usage.events].sort((a, b) => a.ts - b.ts),
    states: snapshots.states,
    start: period.start_ms,
    end: period.end_ms,
    range,
    format,
    now: generated,
    partial: audit.partial || snapshots.partial || usage.partial,
    warnings,
  })
  model.period.start_local = period.start_local
  model.period.end_local = period.end_local
  const text = format === 'md' ? renderMarkdown(model) : renderHtml(model)
  const written = safeWriteReport({ content: text, flowHome: homeAbs, range, format, now: generated, keep })
  if (!written.ok) return { ok: false, action: 'report', reason: written.reason || '报告写入失败' }
  const modelForReply = {
    ...model,
    file_path: written.path,
    partial: model.partial || written.warnings.length > 0,
    warnings: [...model.warnings, ...written.warnings],
  }
  modelForReply.summary_lines = buildSummaryLines(modelForReply)
  modelForReply.next_suggestions = buildNextSuggestions(modelForReply)
  return {
    ok: true,
    action: 'report',
    range: modelForReply.range,
    range_label: modelForReply.range_label,
    format: modelForReply.format,
    file_path: modelForReply.file_path,
    period: { start: modelForReply.period.start_local, end: modelForReply.period.end_local },
    metrics: modelForReply.metrics,
    summary_lines: modelForReply.summary_lines,
    next_suggestions: modelForReply.next_suggestions,
    detail_total: modelForReply.detailTotal,
    detail_truncated: modelForReply.detailTruncated,
    empty: modelForReply.empty,
    partial: modelForReply.partial,
    warnings: modelForReply.warnings,
    compatibility_notes: modelForReply.compatibilityNotes || [],
  }
}
