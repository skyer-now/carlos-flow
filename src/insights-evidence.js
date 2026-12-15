// src/insights-evidence.js — 证据采集辅助与独立的「已展示」记录
//
// 该模块不写任务 state.json，不参与任务 Merkle 回执，也不改变原门禁状态。
// 展示记录单独存放在 $CARLOS_FLOW_HOME/insights/shown.json。

import fs from 'node:fs'
import path from 'node:path'
import { FLOW_HOME } from './state.js'
import { writeFileAtomic } from './fs-atomic.js'

const BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http', 'http2',
  'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process', 'punycode',
  'querystring', 'readline', 'repl', 'stream', 'string_decoder', 'timers', 'tls', 'trace_events',
  'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib', 'test',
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
export function scanSourceFacts({ fileContents = {}, packageJson = null, aliases = [] } = {}) {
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
  return { undeclared_dependencies: undeclared, silent_catches: silentCatches }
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
              const meaningful = body
                .replace(/\/\*[\s\S]*?\*\//g, '')
                .replace(/\/\/[^\n]*/g, '')
                .replace(/[\s;]/g, '')
              if (!meaningful) out.push({ line: lineAt(start) })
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
      shownAt: now,
      action: options.action || 'displayed',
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

export function clearShownInsights(options = {}) {
  const file = shownFile(options.flowHome)
  try {
    fs.rmSync(file, { force: true })
    return { ok: true }
  } catch (e) {
    return { ok: false, reason: e && e.message ? e.message : String(e) }
  }
}
