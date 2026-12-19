// 在 Carlos 的任务卡状态里按"目标文件所属项目"找当前有效的 scope（只读）。
//
// 口径与现有闸门的 readMcpScope 一致，保证两边对"有没有卡、在不在范围内"结论相同：
//   · 只看最近修改的 8 份会话状态；跳过已过期（stale）、既无 scope 也无 new_files、超过 4 小时的卡；
//   · 卡所属项目目录必须包含目标文件（避免别的项目的卡串台）。
// 找不到返回 null——调用方据此视为"没有卡"，不做任何放行或拦截以外的推断。
import fs from 'node:fs'
import path from 'node:path'
import { flowHome } from './home.js'
import { normalizePath, pathKey, realKey, isProtectedInstructionFile, scopeHasExactFile } from './paths.js'

const SCAN_LIMIT = 8
const STATE_MTIME_GRACE_MS = 5 * 60 * 1000
export const CARD_TTL_MS = 4 * 60 * 60 * 1000

/**
 * 任务卡可写范围与状态（核心层共用单一判定，不含 goal 要求）。
 *
 * 只认当前仍然可写且未失效的卡：
 *   · stale / completed_ok / verdict=PASS / activation_pending 均视为失效；
 *   · 可写范围 = scope + new_files，必须非空；
 *   · goal 是候选展示与绑定选择的额外条件，由调用方组合，不在这里收紧写前 scope 查找。
 * 返回可写范围数组；无效返回 null。
 */
export function writableCardScope(st) {
  if (!st || typeof st !== 'object') return null
  const card = st.card
  if (!card || typeof card !== 'object' || Array.isArray(card)) return null
  if (st.stale === true || st.completed_ok === true || st.verdict === 'PASS') return null
  if (Array.isArray(st.activation_pending) && st.activation_pending.length > 0) return null
  const scopeList = Array.isArray(card.scope)
    ? card.scope.filter((x) => typeof x === 'string' && x.trim())
    : []
  const newFiles = Array.isArray(card.new_files)
    ? card.new_files.filter((x) => typeof x === 'string' && x.trim())
    : []
  const allowed = [...scopeList, ...newFiles]
  return allowed.length ? allowed : null
}

/** 任务卡是否具有非空 goal（候选展示与绑定选择沿用此要求；写前 scope 查找不要求）。 */
export function hasWritableCardGoal(st) {
  const card = st && st.card && typeof st.card === 'object' && !Array.isArray(st.card) ? st.card : null
  return !!(card && typeof card.goal === 'string' && card.goal.trim())
}

/** 任务卡有效期时间戳：只认显式 card_ts；缺失或非法返回 0。 */
export function taskCardTs(st) {
  const ts = Number(st && st.card_ts)
  return Number.isFinite(ts) && ts > 0 ? ts : 0
}

/**
 * 任务卡状态是否仍可写有效（4 小时内 + 未失效 + 可写范围非空）。
 * fallbackTs 只供调用方在显式 card_ts 缺失时代入历史兜底值（如状态文件 mtime）；
 * 候选列表与绑定校验不传 fallbackTs，必须认显式 card_ts。
 */
export function isValidWritableCardState(st, now = Date.now(), fallbackTs = 0) {
  if (!writableCardScope(st)) return false
  const fb = Number(fallbackTs)
  const ts = taskCardTs(st) || (Number.isFinite(fb) && fb > 0 ? fb : 0)
  return ts > 0 && now - ts <= CARD_TTL_MS
}

/** 会话状态根目录：CARLOS_FLOW_STATE_DIR（可选）或 <家目录>/gate-state。 */
export function runsDir(env = process.env) {
  const root = env.CARLOS_FLOW_STATE_DIR ? path.normalize(env.CARLOS_FLOW_STATE_DIR) : path.join(flowHome(env), 'gate-state')
  return path.join(root, 'runs')
}

function within(file, dir) {
  // 两边都折成真实路径：/tmp/proj 与 /private/tmp/proj 是同一个目录。
  const f = realKey(file)
  const d = realKey(dir).replace(/\/$/, '')
  return !!f && !!d && (f === d || f.startsWith(d + '/'))
}

/** scope 条目仅按字面文件或目录前缀覆盖；符号后缀仍由后续 AST 门禁核对。 */
export function scopeCovers(scopeList, base, filePath) {
  const file = realKey(filePath)
  if (!file) return false
  if (isProtectedInstructionFile(filePath) && !scopeHasExactFile(scopeList, filePath, base)) return false
  for (const entry of Array.isArray(scopeList) ? scopeList : []) {
    if (typeof entry !== 'string' || !entry.trim() || /[*?]/.test(entry)) continue
    const abs = normalizePath(entry.replace(/#.*$/, ''), base)
    if (!abs) continue
    const key = realKey(abs)
    if (key && (file === key || file.startsWith(key.replace(/\/$/, '') + '/'))) return true
  }
  return false
}

/**
 * 列出某项目下当前活跃的任务卡（只读兜底、OpenCode 写前唯一活跃卡解析与自动开卡收口共用口径）。
 *
 * 过滤规则（只收紧、不猜卡）：
 *   · 项目路径与 cwd 一致（realKey 比较，Windows 折叠大小写与短名）；
 *   · 共用 writableCardScope + isValidWritableCardState：跳过 stale、已完成（completed_ok）、
 *     已 PASS、待补占位（activation_pending 非空）、空范围、缺 goal、以及 card_ts 超过 4 小时的卡；
 *   · 不认 last_user_ts，也不以文件 mtime 代替 card_ts（候选列表要求显式 card_ts）；
 *   · 解析前先按 state.json mtime 预筛：超出 4 小时有效期加 5 分钟安全余量的状态文件直接跳过，
 *     避免每次写前判定都解析全部历史会话 JSON。
 * 返回按 card_ts 倒序的数组；任何异常按空数组处理。
 */
export function listActiveCardsForCwd(cwd, env = process.env, now = Date.now()) {
  try {
    const dir = runsDir(env)
    const cwdKey = realKey(normalizePath(String(cwd || ''), cwd) || '')
    if (!cwdKey) return []
    const cards = []
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name, 'state.json')
      let st
      try {
        const mtime = fs.statSync(file).mtimeMs
        if (!Number.isFinite(mtime) || now - mtime > CARD_TTL_MS + STATE_MTIME_GRACE_MS) continue
        st = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch { continue }
      if (!isValidWritableCardState(st, now) || !hasWritableCardGoal(st)) continue
      const allowed = writableCardScope(st)
      const ts = taskCardTs(st)
      if (!allowed || !ts) continue
      const card = st.card
      const base = (card.env && card.env.project) || st.cwd || null
      if (!base) continue
      const baseKey = realKey(normalizePath(String(base), base) || '')
      if (!baseKey || baseKey !== cwdKey) continue
      cards.push({
        sid: name,
        goal: String(card.goal).trim(),
        scope: allowed.slice(0, 200),
        base,
        lastTs: ts,
      })
    }
    cards.sort((a, b) => b.lastTs - a.lastTs)
    return cards
  } catch { /* 目录不存在或不可读：没有活跃卡 */ }
  return []
}

/**
 * 找当前有效的任务卡 scope。
 * @param {string} filePath - 待检查文件路径
 * @param {Object} [env] - 环境变量
 * @param {number} [now] - 当前时间戳
 * @param {string} [sessionId] - 目标会话 ID（可选；指定时只认该会话的卡，防止借用或窜台）
 * @returns {{scope: string[], base: string, cardTs: number, goal: string} | null}
 */
export function findCardScope(filePath, env = process.env, now = Date.now(), sessionId = null) {
  try {
    const dir = runsDir(env)
    const checkStateFile = (file) => {
      let st
      try { st = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
      // 写前 scope 查找保留旧卡兜底：显式 card_ts 优先，缺失时才用状态文件 mtime 估龄。
      const mtime = tryMtime(file)
      if (!isValidWritableCardState(st, now, mtime)) return null
      // 可写范围 = 已存在文件（scope）+ 获授权新建的文件（new_files）。
      // 以前只看 scope：纯新项目卡（scope 为空、只有 new_files）被判成「没有卡」，
      // 普通卡里用 new_files 授权的新文件被判成「越界」。两者都会拦下已授权的写入。
      // new_files 是开卡时逐项校验过的精确文件路径，并进来不会放宽到卡外文件。
      const allowed = writableCardScope(st)
      const ts = taskCardTs(st) || Number(mtime) || 0
      if (!allowed || !ts) return null
      const card = st.card
      const base = (card.env && card.env.project) || st.cwd || null
      if (!base) return null
      if (filePath && !within(normalizePath(filePath, base) || '', base)) return null
      return { scope: allowed.slice(0, 200), base, cardTs: ts, goal: String(card.goal || '').slice(0, 80) }
    }

    function tryMtime(f) {
      try { return fs.statSync(f).mtimeMs } catch { return 0 }
    }

    // 1. 若显式指定了 sessionId，精确按该会话状态定位，绝不扫描其它会话
    if (sessionId) {
      const explicitFile = path.join(dir, sessionId, 'state.json')
      if (fs.existsSync(explicitFile)) {
        return checkStateFile(explicitFile)
      }
      return null
    }

    // 2. 未指定 sessionId 时退化为扫描最近修改的候选状态
    const candidates = []
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name, 'state.json')
      try { candidates.push({ file, mtime: fs.statSync(file).mtimeMs }) } catch { /* 无状态文件 */ }
    }
    candidates.sort((a, b) => b.mtime - a.mtime)
    for (const c of candidates.slice(0, SCAN_LIMIT)) {
      const res = checkStateFile(c.file)
      if (res) return res
    }
  } catch { /* 目录不存在：没有卡 */ }
  return null
}
