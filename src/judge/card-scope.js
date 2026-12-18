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
export const CARD_TTL_MS = 4 * 60 * 60 * 1000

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
 * 列出某项目下当前活跃的任务卡（只读兜底与快捷选择共用口径）。
 *
 * 过滤规则（只收紧、不猜卡）：
 *   · 项目路径与 cwd 一致（realKey 比较，Windows 折叠大小写与短名）；
 *   · 跳过 stale、已完成（completed_ok）、已 PASS、待补占位（activation_pending 非空）；
 *   · 可写范围（scope + new_files）必须非空；
 *   · 最近活跃时间（last_user_ts / card_ts 取大）距今不超过 4 小时。
 * 返回按最近活跃时间倒序的数组；任何异常按空数组处理。
 */
export function listActiveCardsForCwd(cwd, env = process.env, now = Date.now()) {
  try {
    const dir = runsDir(env)
    const cwdKey = realKey(normalizePath(String(cwd || ''), cwd) || '')
    if (!cwdKey) return []
    const cards = []
    for (const name of fs.readdirSync(dir)) {
      let st
      try { st = JSON.parse(fs.readFileSync(path.join(dir, name, 'state.json'), 'utf8')) } catch { continue }
      if (!st || typeof st !== 'object') continue
      const card = st.card
      if (!card || typeof card !== 'object' || typeof card.goal !== 'string' || !card.goal.trim()) continue
      if (st.stale === true || st.completed_ok === true || st.verdict === 'PASS') continue
      if (Array.isArray(st.activation_pending) && st.activation_pending.length > 0) continue
      const scopeList = Array.isArray(card.scope) ? card.scope.filter((x) => typeof x === 'string' && x.trim()) : []
      const newFiles = Array.isArray(card.new_files) ? card.new_files.filter((x) => typeof x === 'string' && x.trim()) : []
      if (scopeList.length + newFiles.length === 0) continue
      const lastTs = Math.max(Number(st.last_user_ts) || 0, Number(st.card_ts) || 0)
      if (!lastTs || now - lastTs > CARD_TTL_MS) continue
      const base = (card.env && card.env.project) || st.cwd || null
      if (!base) continue
      const baseKey = realKey(normalizePath(String(base), base) || '')
      if (!baseKey || baseKey !== cwdKey) continue
      cards.push({
        sid: name,
        goal: String(card.goal).trim(),
        scope: [...scopeList, ...newFiles].slice(0, 200),
        base,
        lastTs,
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
      if (!st || st.stale === true) return null
      const card = st.card
      if (!card) return null
      // 可写范围 = 已存在文件（scope）+ 获授权新建的文件（new_files）。
      // 以前只看 scope：纯新项目卡（scope 为空、只有 new_files）被判成「没有卡」，
      // 普通卡里用 new_files 授权的新文件被判成「越界」。两者都会拦下已授权的写入。
      // new_files 是开卡时逐项校验过的精确文件路径，并进来不会放宽到卡外文件。
      const scopeList = Array.isArray(card.scope) ? card.scope : []
      const newFiles = Array.isArray(card.new_files)
        ? card.new_files.filter((x) => typeof x === 'string' && x.trim() !== '')
        : []
      const allowed = [...scopeList, ...newFiles]
      if (allowed.length === 0) return null
      const ts = Number(st.card_ts) || (tryMtime(file) || now)
      if (now - ts > CARD_TTL_MS) return null
      const base = (card.env && card.env.project) || st.cwd || null
      if (!base) return null
      if (filePath && !within(normalizePath(filePath, base) || '', base)) return null
      return { scope: allowed.slice(0, 200), base, cardTs: ts, goal: String(card.goal || '').slice(0, 80) }
    }

    function tryMtime(f) {
      try { return fs.statSync(f).mtimeMs } catch { return null }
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
