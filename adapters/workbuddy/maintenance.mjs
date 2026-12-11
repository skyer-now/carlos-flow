// adapters/workbuddy/maintenance.mjs — 钩子侧节流归档（gate-state/runs）
//
// 实测背景（2026-12-09）：~/.carlos-flow/gate-state/runs 已 363 个目录 / 186MB，
// 而 ~/.carlos-flow/archive 目录根本不存在 —— 说明既有 scheduleAutoPrune 一次都没真正跑成。
// 原因很直接：scheduleAutoPrune 用 setTimeout(100)+unref 在后台执行，
// 而钩子进程是「一次调用即退出」的短命进程，定时器永远不会被触发。
//
// 本模块的做法：
//   · 同步执行，但受 24h 节流戳 + 单次条数上限约束，绝不拖住钩子；
//   · 只归档 gate-state/runs 下「终态且超过保留期」的会话目录；
//   · 铁律不变：gate-audit 审计流水、judge、backups 一律不碰（与 src/storage.js 同口径）；
//   · 任何异常静默吞掉：维护失败绝不能影响门禁判定。

import fs from 'node:fs'
import path from 'node:path'
import { AUDIT_DIR } from '../../src/state.js'

export const DEFAULT_HOME = path.dirname(AUDIT_DIR)
const DAY_MS = 24 * 60 * 60 * 1000

function dirMtimeMs(p) {
  try {
    const st = fs.statSync(p)
    return st.mtimeMs
  } catch {
    return null
  }
}

/**
 * 判断 run 目录存活三态（带 30 分钟活动窗口防误杀）：
 *   · live     —— 有 state.json 且最近活动（last_user_ts / last_verify.ts / 目录 mtime）在 30 分钟内，永不归档；
 *   · terminal —— 有 state.json 且已终态（已裁定/已完成/卡已取消），超过保留期可归档；
 *   · orphan   —— 没有 state.json（测试残留、失败半成品），没有可丢失的状态，超过保留期可归档；
 *   · idle     —— 其余非终态未超期或无状态活动，只保留不移动。
 * 读不到/解析失败一律当 live：宁可少归档，绝不把活会话挪走。
 */
export function classifyRun(dir, now = Date.now()) {
  const statePath = path.join(dir, 'state.json')
  if (!fs.existsSync(statePath)) return 'orphan'
  try {
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    if (!st || typeof st !== 'object') return 'live'

    // 活跃窗口：30 分钟内发生过用户消息或验证，属于活跃会话
    const LIVE_WINDOW_MS = 30 * 60 * 1000
    const lastUserTs = Number(st.last_user_ts) || 0
    const lastVerifyTs = st.last_verify && st.last_verify.ts ? Date.parse(st.last_verify.ts) : 0
    const mtime = dirMtimeMs(dir) || 0
    const lastActivity = Math.max(lastUserTs, Number.isFinite(lastVerifyTs) ? lastVerifyTs : 0, mtime)

    if (now - lastActivity < LIVE_WINDOW_MS && st.completed_ok !== true && st.verdict !== 'PASS') {
      return 'live'
    }

    if (st.completed_ok === true) return 'terminal'
    if (st.verdict === 'PASS' || st.verdict === 'DIRECTION' || st.verdict === 'LOCAL') return 'terminal'
    if (st.card && st.card.cancelled === true) return 'terminal'
    return 'idle'
  } catch {
    return 'live'
  }
}

/** 保持内部向后兼容（同 classifyRun）。 */
function runStateKind(dir, now = Date.now()) {
  const c = classifyRun(dir, now)
  if (c === 'live' || c === 'idle') return 'active'
  return c
}

/**
 * 归档超过保留期的终态 run 目录。
 * @returns {{archived:number, scanned:number, bytes:number, archiveRoot:string}}
 */
export function pruneOldRuns({ home = DEFAULT_HOME, olderThanDays = 7, limit = 60, now = Date.now() } = {}) {
  const runsRoot = path.join(home, 'gate-state', 'runs')
  const archiveRoot = path.join(home, 'archive', 'runs')
  const result = { archived: 0, scanned: 0, bytes: 0, archiveRoot }
  if (!fs.existsSync(runsRoot)) return result

  const cutoff = now - olderThanDays * DAY_MS
  let names
  try {
    names = fs.readdirSync(runsRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return result
  }

  const bucket = new Date(now).toISOString().slice(0, 10)
  for (const name of names) {
    if (result.archived >= limit) break
    result.scanned++
    const src = path.join(runsRoot, name)
    const mtime = dirMtimeMs(src)
    if (mtime === null || mtime > cutoff) continue
    if (runStateKind(src) === 'active') continue
    const dst = path.join(archiveRoot, bucket, name)
    if (fs.existsSync(dst)) continue
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      const before = dirSize(src)
      fs.renameSync(src, dst)
      result.archived++
      result.bytes += before
    } catch {
      /* 单个目录失败不影响其余 */
    }
  }
  return result
}

function dirSize(dir) {
  let total = 0
  const stack = [dir]
  while (stack.length) {
    const cur = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const full = path.join(cur, e.name)
      if (e.isDirectory()) stack.push(full)
      else {
        try { total += fs.statSync(full).size } catch { /* ignore */ }
      }
    }
  }
  return total
}

/** 节流戳文件：默认 24h 内只跑一次。 */
export function maintenanceStampPath(home = DEFAULT_HOME) {
  return path.join(home, '.wb-maintenance.json')
}

/**
 * 需要时执行一次归档（24h 节流）。永不抛错。
 * @returns {{ran:boolean, archived?:number, bytes?:number, reason?:string}}
 */
export function maybeRunMaintenance({ home = DEFAULT_HOME, intervalMs = DAY_MS, now = Date.now(), limit = 60 } = {}) {
  const retentionDays = Number(process.env.CARLOS_FLOW_RETENTION_DAYS || 7)
  const olderThanDays = Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : 7
  const stampPath = maintenanceStampPath(home)
  try {
    if (fs.existsSync(stampPath)) {
      const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'))
      if (stamp && Number(stamp.ts) && now - Number(stamp.ts) < intervalMs) {
        return { ran: false, reason: 'throttled' }
      }
    }
  } catch {
    /* 戳文件坏了就当没跑过 */
  }

  try {
    const res = pruneOldRuns({ home, now, limit, olderThanDays })
    try {
      fs.mkdirSync(home, { recursive: true })
      fs.writeFileSync(stampPath, JSON.stringify({ ts: now, archived: res.archived, bytes: res.bytes }) + '\n', 'utf8')
    } catch {
      /* 戳写不进去下次再跑 */
    }
    return { ran: true, archived: res.archived, bytes: res.bytes }
  } catch (e) {
    return { ran: false, reason: e instanceof Error ? e.message : String(e) }
  }
}
// ---- 手动触发入口（运维/首次验证用）----
// 用法：node adapters/workbuddy/maintenance.mjs [--force] [--retention-days=N]
//   --force            跳过 24h 节流戳，立即扫描一次
//   --retention-days   覆盖保留期（默认取 CARLOS_FLOW_RETENTION_DAYS，再默认 7）
// 输出一行 JSON：{ ran, archived, bytes, scanned, reason }
if (process.argv[1] && process.argv[1].endsWith('maintenance.mjs')) {
  const args = process.argv.slice(2)
  const force = args.includes('--force')
  const rd = args.find((a) => a.startsWith('--retention-days='))
  if (rd) process.env.CARLOS_FLOW_RETENTION_DAYS = rd.split('=')[1]
  const res = force
    ? (() => {
        const retentionDays = Number(process.env.CARLOS_FLOW_RETENTION_DAYS || 7)
        const days = Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : 7
        const r = pruneOldRuns({ olderThanDays: days })
        try {
          fs.writeFileSync(maintenanceStampPath(), JSON.stringify({ ts: Date.now(), archived: r.archived, bytes: r.bytes }) + '\n', 'utf8')
        } catch { /* 戳写不进去不影响本次结果 */ }
        return { ran: true, archived: r.archived, bytes: r.bytes, scanned: r.scanned }
      })()
    : maybeRunMaintenance()
  console.log(JSON.stringify(res))
}
