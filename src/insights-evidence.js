// src/insights-evidence.js — 证据采集辅助与独立的「已展示」记录
//
// 该模块不写任务 state.json，不参与任务 Merkle 回执，也不改变原门禁状态。
// 签发/展示记录单独存放在 $CARLOS_FLOW_HOME/insights/shown.json；响应签发不等于真实渲染。

import fs from 'node:fs'
import path from 'node:path'
import { FLOW_HOME } from './state.js'
import { writeFileAtomic } from './fs-atomic.js'

const BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http', 'http2',
  'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process', 'punycode',
  'querystring', 'readline', 'repl', 'stream', 'string_decoder', 'timers', 'tls', 'trace_events',
  'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib', 'test', 'sqlite',
])

function stripNodePrefix(name) {
  return name.startsWith('node:') ? name.slice(5) : name
}

function declaredPackages(packageJson) {
  const out = new Set()
  if (!packageJson || typeof packageJson !== 'object') return out
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const obj = packageJson[field]
    if (obj && typeof obj === 'object') {
      for (const name of Object.keys(obj)) out.add(name)
    }
  }
  return out
}

function extractImportSpecifiers(code) {
  const hits = []
  const re = /(?:import\s+(?:[^'"]*?\s+from\s+)?|export\s+[^'"]*?\s+from\s+|require\s*\(\s*|import\s*\(\s*)['"]([^'"]+)['"]/g
  let m
  while ((m = re.exec(code)) !== null) {
    const spec = m[1]
    const index = m.index
    const line = code.slice(0, index).split('\n').length
    hits.push({ spec, line })
  }
  return hits
}

function isLocalOrAlias(spec, aliases) {
  if (!spec) return true
  if (spec.startsWith('.') || spec.startsWith('/') || /^[A-Za-z]:[\\/]/.test(spec)) return true
  if (spec.startsWith('#')) return true
  for (const a of aliases) {
    if (a && (spec === a || spec.startsWith(a.replace(/\*$/, '')))) return true
  }
  return false
}

/** 保守扫描源码里的外部依赖引用与空 catch。不做完整 AST 承诺，只输出有明确位置的事实。 */
export function scanSourceFacts({ fileContents = {}, packageJson = null, aliases = [], apiBefore = null, apiAfter = null } = {}) {
  const undeclared = []
  const silentCatches = []
  const declared = declaredPackages(packageJson)
  const aliasList = Array.isArray(aliases) ? aliases : []

  for (const [file, rawCode] of Object.entries(fileContents)) {
    if (typeof rawCode !== 'string') continue
    const code = rawCode
    for (const hit of extractImportSpecifiers(code)) {
      if (isLocalOrAlias(hit.spec, aliasList)) continue
      const clean = hit.spec.startsWith('node:') ? hit.spec : hit.spec
      const bare = clean.startsWith('@') ? clean.split('/').slice(0, 2).join('/') : clean.split('/')[0]
      if (BUILTINS.has(stripNodePrefix(bare))) continue
      if (declared.has(bare)) continue
      undeclared.push({ file, line: hit.line, dep: bare, source: 'dependency_scan' })
    }
    for (const item of findSilentCatches(code)) {
      silentCatches.push({ file, line: item.line, source: 'catch_scan' })
    }
  }
  const duplicateBlocks = findDuplicateBlocks(fileContents)
  const breakingApiChanges = apiBefore && apiAfter
    ? detectBreakingApiChanges(apiBefore, apiAfter)
    : []
  return {
    undeclared_dependencies: undeclared,
    silent_catches: silentCatches,
    duplicate_blocks: duplicateBlocks,
    breaking_api_changes: breakingApiChanges,
  }
}

/**
 * 保守查找空 catch：
 * - 跳过字符串、模板字符串、行注释、块注释；
 * - 识别 catch (...) { } 与 catch { }；
 * - 只把块内没有实际语句（仅空白/注释/分号）的情况算作空 catch。
 */
export function findSilentCatches(code) {
  const text = String(code || '')
  const out = []
  const n = text.length
  let i = 0
  const lineAt = (pos) => text.slice(0, pos).split('\n').length
  while (i < n) {
    // 跳过字符串与注释
    const ch = text[i]
    if (ch === '/' && text[i + 1] === '/') {
      i += 2
      while (i < n && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i++
      i = Math.min(n, i + 2)
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      i++
      while (i < n) {
        if (text[i] === '\\') { i += 2; continue }
        if (text[i] === quote) { i++; break }
        i++
      }
      continue
    }
    if (text.startsWith('catch', i) && !/[A-Za-z0-9_$]/.test(text[i + 5] || '')) {
      const start = i
      let j = i + 5
      while (j < n && /\s/.test(text[j])) j++
      if (text[j] === '(') {
        let depth = 0
        while (j < n) {
          if (text[j] === '(') depth++
          else if (text[j] === ')') { depth--; if (depth === 0) { j++; break } }
          j++
        }
        while (j < n && /\s/.test(text[j])) j++
      }
      if (text[j] === '{') {
        let depth = 0
        const bodyStart = j + 1
        let k = j
        while (k < n) {
          const c = text[k]
          if (c === '"' || c === "'" || c === '`') {
            const q = c
            k++
            while (k < n) {
              if (text[k] === '\\') { k += 2; continue }
              if (text[k] === q) { k++; break }
              k++
            }
            continue
          }
          if (c === '/' && text[k + 1] === '/') {
            k += 2
            while (k < n && text[k] !== '\n') k++
            continue
          }
          if (c === '/' && text[k + 1] === '*') {
            k += 2
            while (k < n && !(text[k] === '*' && text[k + 1] === '/')) k++
            k = Math.min(n, k + 2)
            continue
          }
          if (c === '{') depth++
          else if (c === '}') {
            depth--
            if (depth === 0) {
              const body = text.slice(bodyStart, k)
              const comments = body.match(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g) || []
              const hasRationaleComment = comments.some((c) => c.replace(/[\/*\s]/g, '').length > 0)
              const meaningful = body
                .replace(/\/\*[\s\S]*?\*\//g, '')
                .replace(/\/\/[^\n]*/g, '')
                .replace(/[\s;]/g, '')
              if (!meaningful && !hasRationaleComment) out.push({ line: lineAt(start) })
              i = k + 1
              break
            }
          }
          k++
        }
        if (k >= n && depth !== 0) { i = start + 5; continue }
        continue
      }
    }
    i++
  }
  return out
}

function shownFile(flowHome) {
  return path.join(flowHome || FLOW_HOME, 'insights', 'shown.json')
}

export function loadShownInsights(options = {}) {
  const file = shownFile(options.flowHome)
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && parsed.version === 1 && parsed.sessions && typeof parsed.sessions === 'object') return parsed
  } catch {
    /* 可吞：未创建或损坏时按空记录处理，不阻断业务 */
  }
  return { version: 1, sessions: {} }
}

function sessionBucket(store, sessionId, cardTs) {
  if (!store.sessions[sessionId] || typeof store.sessions[sessionId] !== 'object') store.sessions[sessionId] = {}
  const key = String(cardTs == null ? '' : cardTs)
  if (!store.sessions[sessionId][key] || typeof store.sessions[sessionId][key] !== 'object') {
    store.sessions[sessionId][key] = {}
  }
  return store.sessions[sessionId][key]
}

export function filterUnshownInsights(insights = [], options = {}) {
  const sessionId = options.sessionId || ''
  if (!sessionId || !Number.isFinite(options.cardTs)) return []
  if (!Array.isArray(insights)) return []
  const store = loadShownInsights(options)
  const bucket = (store.sessions[sessionId] && store.sessions[sessionId][String(options.cardTs)]) || {}
  return insights.filter((item) => item && item.id && !bucket[item.id])
}

export function markInsightsShown(insights = [], options = {}) {
  const sessionId = options.sessionId || ''
  if (!sessionId || !Number.isFinite(options.cardTs) || !Array.isArray(insights) || !insights.length) {
    return { ok: false, reason: '缺少会话或卡片身份' }
  }
  const store = loadShownInsights(options)
  const bucket = sessionBucket(store, sessionId, options.cardTs)
  const now = new Date().toISOString()
  for (const item of insights) {
    if (!item || !item.id) continue
    bucket[item.id] = {
      issuedAt: now,
      action: 'issued',
      displayVerified: false,
      key: item.key || '',
    }
  }
  try {
    const file = shownFile(options.flowHome)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    writeFileAtomic(file, JSON.stringify(store, null, 2))
    return { ok: true, file, count: insights.length }
  } catch (e) {
    return { ok: false, reason: e && e.message ? e.message : String(e) }
  }
}

// 兼容旧名称；没有可信渲染确认入口，不提供可由 Agent 自报的 displayed 写入。
export const markInsightsIssued = markInsightsShown

export function clearShownInsights(options = {}) {
  const file = shownFile(options.flowHome)
  try {
    fs.rmSync(file, { force: true })
    return { ok: true }
  } catch (e) {
    return { ok: false, reason: e && e.message ? e.message : String(e) }
  }
}

// ── 第二版证据扫描：重复实现 / 破坏性接口变更 / 构建产物残留 ──

function normalizeDuplicateLine(line) {
  let s = String(line == null ? '' : line).replace(/\r$/, '').trim()
  if (!s) return ''
  if (s.startsWith('//') || s.startsWith('/*') || s.startsWith('*')) return ''
  s = s.replace(/\/\*.*?\*\//g, '').trim()
  if (!s) return ''
  if (/^(?:import|export)\b/.test(s)) return ''
  if (/^[{}()[\];,]+$/.test(s)) return ''
  s = s.replace(/[ \t]+/g, ' ')
  if (s.length < 3) return ''
  return s
}

/**
 * 跨文件规范化代码块比较：要求连续有意义行完全一致（仅忽略空白/注释/import/export 行）。
 * 返回两处文件与起止行号；默认至少 5 行，避免短样板误报。
 */
export function findDuplicateBlocks(fileContents = {}, options = {}) {
  const minLines = Number.isInteger(options.minLines) && options.minLines >= 3 ? options.minLines : 5
  const index = new Map()
  for (const [file, raw] of Object.entries(fileContents || {})) {
    if (typeof raw !== 'string' || !raw) continue
    const entries = []
    const lines = raw.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const norm = normalizeDuplicateLine(lines[i])
      if (norm) entries.push({ line: i + 1, norm })
    }
    for (let i = 0; i + minLines <= entries.length; i++) {
      const window = entries.slice(i, i + minLines)
      const key = window.map((e) => e.norm).join('\n')
      if (!index.has(key)) index.set(key, [])
      index.get(key).push({
        file: String(file).replace(/\\/g, '/'),
        startLine: window[0].line,
        endLine: window[window.length - 1].line,
      })
    }
  }
  const results = []
  for (const occ of index.values()) {
    if (!Array.isArray(occ) || occ.length < 2) continue
    const files = new Set(occ.map((o) => o.file))
    if (files.size < 2) continue
    occ.sort((a, b) => a.file.localeCompare(b.file) || a.startLine - b.startLine)
    const first = occ[0]
    const second = occ.find((o) => o.file !== first.file)
    if (!second) continue
    const overlaps = results.some((r) =>
      ((r.file === first.file && r.otherFile === second.file) ||
        (r.file === second.file && r.otherFile === first.file)) &&
      Math.abs(r.startLine - first.startLine) < minLines &&
      Math.abs(r.otherStart - second.startLine) < minLines
    )
    if (overlaps) continue
    results.push({
      file: first.file,
      startLine: first.startLine,
      endLine: first.endLine,
      otherFile: second.file,
      otherStart: second.startLine,
      otherEnd: second.endLine,
      lines: minLines,
    })
    if (results.length >= 10) break
  }
  return results
}

function splitTopLevel(text, separator = ',') {
  const parts = []
  let buf = ''
  let depth = 0
  let quote = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      buf += ch
      if (ch === '\\') { if (i + 1 < text.length) { buf += text[++i] } continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; buf += ch; continue }
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') depth = Math.max(0, depth - 1)
    if (ch === separator && depth === 0) { parts.push(buf); buf = ''; continue }
    buf += ch
  }
  if (buf.trim() !== '' || parts.length > 0) parts.push(buf)
  return parts
}

function findMatchingParen(text, openIndex) {
  let depth = 0
  let quote = null
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') { depth--; if (depth === 0) return i }
  }
  return -1
}

function parseParamList(paramsText) {
  const params = []
  for (const part of splitTopLevel(String(paramsText || ''), ',')) {
    let raw = part.trim()
    if (!raw) continue
    let rest = false
    let optional = false
    if (raw.startsWith('...')) { rest = true; optional = true; raw = raw.slice(3).trim() }
    let depth = 0
    let quote = null
    let eqIdx = -1
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]
      if (quote) { if (ch === '\\') { i++; continue } if (ch === quote) quote = null; continue }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1)
      else if (ch === '=' && depth === 0) { eqIdx = i; break }
    }
    if (eqIdx >= 0) { optional = true; raw = raw.slice(0, eqIdx).trim() }
    const keys = []
    if (raw.startsWith('{') || raw.startsWith('[')) {
      const inner = raw.slice(1, raw.endsWith('}') || raw.endsWith(']') ? -1 : undefined)
      for (const entry of splitTopLevel(inner, ',')) {
        const e = entry.trim()
        if (!e || e.startsWith('...')) continue
        const key = e.split(':')[0].split('=')[0].trim()
        if (key) keys.push(key)
      }
    }
    params.push({ rest, optional: optional || rest, destructured: raw.startsWith('{') || raw.startsWith('['), keys })
  }
  const minRequired = params.filter((p) => !p.optional && !p.rest).length
  const maxArgs = params.some((p) => p.rest) ? Infinity : params.length
  return {
    minRequired,
    maxArgs,
    destructuredKeys: new Set(params.flatMap((p) => p.keys)),
  }
}

/** 保守解析 ESM 公开导出函数/箭头函数签名（不依赖关键词，不承诺完整 AST）。 */
export function extractPublicApiSignatures(code) {
  const text = String(code || '')
  const api = new Map()
  const patterns = [
    /\bexport\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g,
    /\bexport\s+default\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g,
    /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g,
  ]
  for (const re of patterns) {
    let m
    while ((m = re.exec(text)) !== null) {
      const name = m[1]
      const open = text.indexOf('(', m.index + m[0].length - 1)
      if (open < 0) continue
      const close = findMatchingParen(text, open)
      if (close < 0) continue
      const sig = parseParamList(text.slice(open + 1, close))
      api.set(name, {
        name,
        line: text.slice(0, m.index).split('\n').length,
        ...sig,
      })
    }
  }
  const singleArrow = /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?([A-Za-z_$][\w$]*)\s*=>/g
  let sm
  while ((sm = singleArrow.exec(text)) !== null) {
    if (!api.has(sm[1])) {
      api.set(sm[1], {
        name: sm[1],
        line: text.slice(0, sm.index).split('\n').length,
        minRequired: 1,
        maxArgs: 1,
        destructuredKeys: new Set(),
      })
    }
  }
  return api
}

/**
 * 对比公开导出签名前后差异：删除导出、新增必填参数、删除解构参数键。
 * 输入为 { [file]: code }；仅比较显式提供的文件集合。
 */
export function detectBreakingApiChanges(apiBefore = {}, apiAfter = {}) {
  const out = []
  const files = new Set([...Object.keys(apiBefore || {}), ...Object.keys(apiAfter || {})])
  for (const file of files) {
    const before = extractPublicApiSignatures(apiBefore?.[file] || '')
    const after = extractPublicApiSignatures(apiAfter?.[file] || '')
    for (const [name, b] of before) {
      const a = after.get(name)
      if (!a) {
        out.push({ file, name, line: b.line, kind: 'removed_export', message: `移除公开导出 ${name}` })
        continue
      }
      const removedKeys = [...b.destructuredKeys].filter((k) => !a.destructuredKeys.has(k))
      if (removedKeys.length) {
        out.push({
          file, name, line: a.line || b.line, kind: 'removed_destructured_key',
          message: `公开导出 ${name} 移除了对象参数键 ${removedKeys.join('、')}`,
        })
      }
      if (a.minRequired > b.minRequired) {
        out.push({
          file, name, line: a.line || b.line, kind: 'added_required_param',
          message: `公开导出 ${name} 必填参数从 ${b.minRequired} 增至 ${a.minRequired}`,
        })
      }
      if (Number.isFinite(b.maxArgs) && a.maxArgs < b.maxArgs && a.minRequired <= b.maxArgs) {
        out.push({
          file, name, line: a.line || b.line, kind: 'removed_param',
          message: `公开导出 ${name} 参数上限从 ${b.maxArgs} 降至 ${a.maxArgs}`,
        })
      }
    }
  }
  return out
}

export const DEFAULT_BUILD_OUTPUT_DIRS = [
  'dist', 'build', 'coverage', 'out', '.next', '.nuxt', '.output', 'storybook-static', 'artifacts',
]

/**
 * 基于执行前后文件清单判断构建产物残留：
 * - 只检查 after 相对 before 新增的文件；
 * - 授权新文件、忽略目录、非输出目录中的普通源码/文档一律不算；
 * - 仅在已知输出目录中出现的新文件才标记为残留。
 */
export function classifyBuildArtifactResidue({
  beforeFiles = [],
  afterFiles = [],
  authorizedNewFiles = [],
  outputDirs = DEFAULT_BUILD_OUTPUT_DIRS,
  ignoreDirs = ['node_modules', '.git'],
} = {}) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  const before = new Set((Array.isArray(beforeFiles) ? beforeFiles : []).map(norm))
  const authorized = new Set((Array.isArray(authorizedNewFiles) ? authorizedNewFiles : []).map(norm))
  const outputs = new Set((Array.isArray(outputDirs) ? outputDirs : DEFAULT_BUILD_OUTPUT_DIRS).map(norm))
  const ignored = new Set((Array.isArray(ignoreDirs) ? ignoreDirs : []).map(norm))
  const out = []
  for (const raw of Array.isArray(afterFiles) ? afterFiles : []) {
    const file = norm(raw)
    if (!file || before.has(file) || authorized.has(file)) continue
    const parts = file.split('/')
    const dirs = parts.slice(0, -1)
    if (dirs.some((d) => ignored.has(d))) continue
    const dir = dirs.find((d) => outputs.has(d))
    if (!dir) continue
    if (file.endsWith('/.gitkeep') || parts[parts.length - 1] === '.gitkeep') continue
    out.push({ file, dir, reason: `执行后新出现在构建输出目录 ${dir}/ 中` })
  }
  return out
}
