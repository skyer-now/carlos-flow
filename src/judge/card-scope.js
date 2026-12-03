// 在 Carlos 的任务卡状态里按"目标文件所属项目"找当前有效的 scope（只读）。
//
// 口径与现有闸门的 readMcpScope 一致，保证两边对"有没有卡、在不在范围内"结论相同：
//   · 只看最近修改的 8 份会话状态；跳过已过期（stale）、无 scope、超过 4 小时的卡；
//   · 卡所属项目目录必须包含目标文件（避免别的项目的卡串台）。
// 找不到返回 null——调用方据此视为"没有卡"，不做任何放行或拦截以外的推断。
import fs from 'node:fs'
import path from 'node:path'
import { flowHome } from './home.js'
import { normalizePath, pathKey } from './paths.js'

const SCAN_LIMIT = 8
export const CARD_TTL_MS = 4 * 60 * 60 * 1000

/** 会话状态根目录：CARLOS_FLOW_STATE_DIR（可选）或 <家目录>/gate-state。 */
export function runsDir(env = process.env) {
  const root = env.CARLOS_FLOW_STATE_DIR ? path.normalize(env.CARLOS_FLOW_STATE_DIR) : path.join(flowHome(env), 'gate-state')
  return path.join(root, 'runs')
}

function within(file, dir) {
  const f = pathKey(file)
  const d = pathKey(dir).replace(/\/$/, '')
  return f === d || f.startsWith(d + '/')
}

/** scope 条目（相对或绝对，可含 *）是否覆盖目标文件。 */
export function scopeCovers(scopeList, base, filePath) {
  const file = pathKey(filePath)
  for (const entry of scopeList) {
    if (typeof entry !== 'string' || !entry.trim()) continue
    const abs = normalizePath(entry.replace(/#.*$/, ''), base)
    if (!abs) continue
    const key = pathKey(abs)
    if (file === key || file.startsWith(key.replace(/\/$/, '') + '/')) return true
    if (key.includes('*')) {
      const re = new RegExp('^' + key.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
      if (re.test(file)) return true
    }
  }
  return false
}

/**
 * 找当前有效的任务卡 scope。
 * @returns {{scope: string[], base: string, cardTs: number, goal: string} | null}
 */
export function findCardScope(filePath, env = process.env, now = Date.now()) {
  try {
    const dir = runsDir(env)
    const candidates = []
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name, 'state.json')
      try { candidates.push({ file, mtime: fs.statSync(file).mtimeMs }) } catch { /* 无状态文件 */ }
    }
    candidates.sort((a, b) => b.mtime - a.mtime)
    for (const c of candidates.slice(0, SCAN_LIMIT)) {
      let st
      try { st = JSON.parse(fs.readFileSync(c.file, 'utf8')) } catch { continue }
      if (!st || st.stale === true) continue
      const card = st.card
      if (!card || !Array.isArray(card.scope) || card.scope.length === 0) continue
      const ts = Number(st.card_ts) || c.mtime
      if (now - ts > CARD_TTL_MS) continue
      const base = (card.env && card.env.project) || st.cwd || null
      if (!base) continue
      if (filePath && !within(normalizePath(filePath, base) || '', base)) continue
      return { scope: card.scope.slice(0, 200), base, cardTs: ts, goal: String(card.goal || '').slice(0, 80) }
    }
  } catch { /* 目录不存在：没有卡 */ }
  return null
}
