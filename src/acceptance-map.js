/**
 * 验收地图（P1-1）：从历史权威 PASS 任务卡自动沉淀推荐验收项。
 *
 * 约束：
 * - 独立于 QA Sheet，不新增用户手填表单，也不代填任务卡 acceptance；
 * - 只在开卡响应里推荐（acceptance_recommendations），无历史时静默缺席；
 * - 只认权威 PASS（completed_ok + auditor PASS + 当前卡有效证据），不认 executor 自批/过期/占位卡；
 * - 存储沿用 CARLOS_FLOW_HOME/projects/<projectKey>/acceptance-map.json，按项目隔离。
 */
import fs from 'node:fs'
import path from 'node:path'
import { RUNS_DIR } from './state.js'
import { writeJsonAtomic } from './fs-atomic.js'
import { redact } from './redact.js'
import { resolveProjectIdentity } from './failure-memory.js'

export const ACCEPTANCE_MAP_VERSION = 1
export const ACCEPTANCE_MAX_ITEMS = 80
export const ACCEPTANCE_MAX_BYTES = 64 * 1024
export const ACCEPTANCE_MAX_TEXT = 300
const FILE_NAME = 'acceptance-map.json'
const MAX_SCAN_STATES = 500

function cleanText(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, ACCEPTANCE_MAX_TEXT)
}

function normalizeKey(text) {
  return cleanText(text).toLowerCase()
}

function canonicalPath(p) {
  try { return fs.realpathSync.native(p) } catch { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
}

function sameProject(a, b) {
  const ca = canonicalPath(a)
  const cb = canonicalPath(b)
  return process.platform === 'win32' ? ca.toLowerCase() === cb.toLowerCase() : ca === cb
}

function mapFile(flowHome, identity) {
  return path.join(flowHome, 'projects', identity.key, FILE_NAME)
}

function normalizeItems(raw) {
  const out = []
  const seen = new Set()
  for (const entry of Array.isArray(raw) ? raw : []) {
    const item = cleanText(entry && typeof entry === 'object' ? entry.item : entry)
    if (!item) continue
    const key = item.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      item,
      count: Math.max(1, Number.isInteger(entry && entry.count) && entry.count > 0 ? entry.count : 1),
      last_seen: typeof (entry && entry.last_seen) === 'string' ? entry.last_seen : new Date(0).toISOString(),
    })
  }
  return out
}

function enforceBudget(items) {
  let list = items.slice().sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count
    return Date.parse(b.last_seen || 0) - Date.parse(a.last_seen || 0)
  }).slice(0, ACCEPTANCE_MAX_ITEMS)
  const size = (arr) => Buffer.byteLength(JSON.stringify({ v: ACCEPTANCE_MAP_VERSION, backfilled: true, items: arr }, null, 2), 'utf8')
  while (list.length > 1 && size(list) > ACCEPTANCE_MAX_BYTES - 1024) list = list.slice(0, -1)
  return list
}

function readMap(flowHome, identity) {
  try {
    const file = mapFile(flowHome, identity)
    const st = fs.statSync(file)
    if (st.size > ACCEPTANCE_MAX_BYTES * 2) return { exists: true, items: [], backfilled: true, corrupt: true }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) return { exists: true, items: [], backfilled: false, corrupt: true }
    return { exists: true, items: normalizeItems(parsed.items), backfilled: parsed.backfilled === true }
  } catch {
    return { exists: false, items: [], backfilled: false, corrupt: false }
  }
}

function writeMap(flowHome, identity, items, backfilled) {
  const file = mapFile(flowHome, identity)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const list = enforceBudget(items)
  writeJsonAtomic(file, { v: ACCEPTANCE_MAP_VERSION, backfilled: backfilled === true, items: list })
  return list
}

/** 历史权威 PASS 判定：比 completed_ok 标志更严格，不认自批/过期/缺证据。 */
export function isAuthoritativePassState(state) {
  if (!state || typeof state !== 'object' || !state.card || typeof state.card !== 'object') return false
  if (state.completed_ok !== true || state.verdict !== 'PASS' || state.verdict_role !== 'auditor') return false
  if (!Number.isSafeInteger(state.card_ts) || state.card_ts <= 0) return false
  if (state.stale === true || state.bypass === true) return false
  const acceptance = Array.isArray(state.card.acceptance)
    ? state.card.acceptance.map(cleanText).filter(Boolean)
    : []
  if (!acceptance.length) return false
  if (!(Number(state.dispatch_count) > 0)) return false
  const ax = state.audit_axes && typeof state.audit_axes === 'object' ? state.audit_axes : null
  if (!ax) return false
  for (const name of ['standards', 'spec']) {
    const a = ax[name]
    if (!a || a.card_ts !== state.card_ts || !['PASS', 'WARN'].includes(a.verdict)) return false
  }
  if (state.card.kind === 'doc') {
    return !!(state.doc_acceptance && state.doc_acceptance.card_ts === state.card_ts)
  }
  const lv = state.last_verify
  const lf = state.last_falsify
  if (!lv || lv.ok !== true || lv.card_ts !== state.card_ts) return false
  if (!lf || lf.verdict !== 'meaningful') return false
  if (!lf.restore || lf.restore.ok !== true) return false
  if (lf.after && lf.after.hash && lv.output_hash && lf.after.hash !== lv.output_hash) return false
  return true
}

function addItems(items, acceptanceList, countEach = 1) {
  const map = new Map(items.map((x) => [x.item.toLowerCase(), { ...x }]))
  const now = new Date().toISOString()
  let added = 0
  let updated = 0
  for (const raw of acceptanceList) {
    const item = cleanText(redact(raw))
    if (!item) continue
    const key = item.toLowerCase()
    if (map.has(key)) {
      const cur = map.get(key)
      cur.count += Math.max(1, countEach)
      cur.last_seen = now
      updated++
    } else {
      map.set(key, { item, count: Math.max(1, countEach), last_seen: now })
      added++
    }
  }
  return { items: enforceBudget([...map.values()]), added, updated }
}

function scanHistoricalPasses(flowHome, projectRoot) {
  const found = []
  let dirs
  try { dirs = fs.readdirSync(RUNS_DIR, { withFileTypes: true }) } catch { return found }
  for (const d of dirs.slice(0, MAX_SCAN_STATES)) {
    if (!d || typeof d.name !== 'string') continue
    const file = path.join(RUNS_DIR, d.name, 'state.json')
    try {
      const st = fs.statSync(file)
      if (!st.isFile() || st.size > 512 * 1024) continue
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!isAuthoritativePassState(parsed)) continue
      const cardProject = parsed.card?.env?.project
      if (typeof cardProject !== 'string' || !cardProject.trim() || !sameProject(cardProject, projectRoot)) continue
      const items = (parsed.card.acceptance || []).map((x) => cleanText(redact(x))).filter(Boolean)
      if (items.length) found.push(items)
    } catch { /* 单个状态损坏不影响其它历史卡 */ }
  }
  return found
}

/** 从历史权威 PASS 任务卡沉淀（一次性回填；无历史静默为空）。 */
export function backfillAcceptanceMap(options = {}) {
  const flowHome = options.flowHome
  const cwd = options.cwd || process.cwd()
  const identity = resolveProjectIdentity(cwd)
  const read = readMap(flowHome, identity)
  if (read.backfilled) return { ok: true, backfilled: false, items: read.items }
  let items = read.items.slice()
  const historical = scanHistoricalPasses(flowHome, cwd)
  for (const list of historical) {
    const res = addItems(items, list, 1)
    items = res.items
  }
  writeMap(flowHome, identity, items, true)
  return { ok: true, backfilled: true, items: enforceBudget(items) }
}

/** PASS 裁定落盘后记录该卡验收项（只写项目验收地图，不改任务卡/QA Sheet）。 */
export function recordAcceptedCard(state, options = {}) {
  try {
    if (!isAuthoritativePassState(state)) return { ok: true, recorded: false, reason: 'not_authoritative' }
    const flowHome = options.flowHome
    const cwd = options.cwd || (state.card && state.card.env && state.card.env.project) || process.cwd()
    const identity = resolveProjectIdentity(cwd)
    const read = readMap(flowHome, identity)
    const res = addItems(read.items, state.card.acceptance || [], 1)
    writeMap(flowHome, identity, res.items, true)
    return { ok: true, recorded: true, added: res.added, updated: res.updated, items: res.items.length }
  } catch (e) {
    return { ok: false, recorded: false, reason: e && e.message ? e.message : String(e) }
  }
}

/** 开卡前推荐验收项：只读、按次数与最近使用排序；没有历史返回 []。 */
export function recommendAcceptance(options = {}) {
  try {
    const flowHome = options.flowHome
    const cwd = options.cwd || process.cwd()
    const identity = resolveProjectIdentity(cwd)
    let read = readMap(flowHome, identity)
    if (!read.exists || !read.backfilled) {
      const filled = backfillAcceptanceMap({ flowHome, cwd })
      if (filled.ok && Array.isArray(filled.items)) read = { ...read, items: filled.items, backfilled: true }
    }
    const limit = Math.max(1, Math.min(10, Number.isInteger(options.limit) ? options.limit : 5))
    return enforceBudget(read.items).slice(0, limit).map((x) => ({ item: x.item, count: x.count, last_seen: x.last_seen }))
  } catch {
    return []
  }
}
