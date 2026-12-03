// 会话级判定状态（文件持久化 + 纯函数变更）。
//
// 为什么要落盘：Cindy 侧的判定经随包 Node 服务执行，该进程按需启停（空闲 300 秒即退出），
// 内存里的计数会丢；OpenCode 插件进程虽常驻，但重启也会丢。落盘后两边都能续上。
//
// 并发假设：同一会话同一时刻只有一个写入方（宿主串行投递钩子）；
// 落盘采用"写临时文件再改名"，读到半截文件按空状态处理（不会因此放宽，只会少算）。
import fs from 'node:fs'
import path from 'node:path'
import { judgeHome, safeId } from './home.js'
import { pathKey, countsTowardScale } from './paths.js'

const CAP_WRITES = 200
const CAP_DISTINCT = 500
const CAP_NAGS = 50

export function emptyState(sid, init = {}) {
  return {
    v: 1,
    sid: safeId(sid),
    platform: init.platform || null,
    agent: init.agent || null,
    cwd: init.cwd || null,
    updatedAt: 0,
    posture: { level: 'normal', turnsLeft: 0, reason: '', since: 0 },
    bypassUntil: 0,
    turnN: 0,
    turn: { n: 0, active: false, startedAt: 0, writes: [], shellWrites: 0, gap: false, userAuditRequest: false, injected: 0 },
    session: { distinct: [], injected: 0, unaudited: [], lastTurnWrote: false, nags: {}, auditsOk: 0, auditsFail: 0 },
  }
}

export function stateFile(sid, env = process.env) {
  return path.join(judgeHome(env), 'state', safeId(sid) + '.json')
}

/** 读取会话状态；缺失或损坏返回新的空状态。 */
export function loadSession(sid, env = process.env, init = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(sid, env), 'utf8'))
    if (parsed && parsed.v === 1 && parsed.turn && parsed.session && parsed.posture) {
      if (init.platform && !parsed.platform) parsed.platform = init.platform
      if (init.agent) parsed.agent = init.agent
      if (init.cwd) parsed.cwd = init.cwd
      return parsed
    }
  } catch { /* 缺失或损坏：落到空状态 */ }
  return emptyState(sid, init)
}

/** 落盘（临时文件 + 改名）；失败返回 false。 */
export function saveSession(st, env = process.env) {
  try {
    const file = stateFile(st.sid, env)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    st.updatedAt = Date.now()
    const tmp = file + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(st), 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/** 开启新一轮；轮内再次调用（运行中插话）不重置。 */
export function beginTurn(st, now = Date.now()) {
  if (st.turn.active) return st
  st.turnN += 1
  st.turn = { n: st.turnN, active: true, startedAt: now, writes: [], shellWrites: 0, gap: false, userAuditRequest: false, injected: 0 }
  return st
}

/** 记一次写入（路径已归一化并分类）。 */
export function recordWrite(st, w) {
  if (st.turn.writes.length < CAP_WRITES) st.turn.writes.push({ path: w.path, op: w.op, cls: w.cls, tool: w.tool, ts: w.ts || Date.now() })
  if (countsTowardScale(w.cls)) {
    const key = pathKey(w.path)
    if (!st.session.distinct.some((p) => pathKey(p) === key) && st.session.distinct.length < CAP_DISTINCT) {
      st.session.distinct.push(w.path)
    }
    if (!st.session.unaudited.some((p) => pathKey(p) === key) && st.session.unaudited.length < CAP_DISTINCT) {
      st.session.unaudited.push(w.path)
    }
  }
  return st
}

/** 记一次"可能改文件"的 shell 命令（无法逐文件核对，只计数）。 */
export function recordShellWrite(st) {
  st.turn.shellWrites += 1
  return st
}

/** 结束一轮：记录本轮是否写过、姿态按轮衰减。 */
export function endTurn(st) {
  st.session.lastTurnWrote = st.turn.writes.length > 0 || st.turn.shellWrites > 0
  st.turn.active = false
  if (st.posture.level === 'strict') {
    st.posture.turnsLeft -= 1
    if (st.posture.turnsLeft <= 0) st.posture = { level: 'normal', turnsLeft: 0, reason: '', since: Date.now() }
  }
  return st
}

/** 进入严格姿态（只收紧：已是严格时取更长的剩余轮数）。 */
export function setStrict(st, reason, turns, now = Date.now()) {
  const left = Math.max(st.posture.level === 'strict' ? st.posture.turnsLeft : 0, turns)
  st.posture = { level: 'strict', turnsLeft: left, reason: String(reason || '').slice(0, 60), since: now }
  return st
}

export function isStrict(st) {
  return st.posture.level === 'strict'
}

export function bypassActive(st, now = Date.now()) {
  return st.bypassUntil > now
}

export function activateBypass(st, ttlMs, now = Date.now()) {
  st.bypassUntil = now + ttlMs
  return st
}

/**
 * "拦一次"登记：同一 key 在 ttl 内第一次返回 false（应拦），之后返回 true（已提示过，放行）。
 */
export function seenNag(st, key, ttlMs, now = Date.now()) {
  const nags = st.session.nags
  const last = nags[key]
  if (typeof last === 'number' && now - last < ttlMs) return true
  nags[key] = now
  const keys = Object.keys(nags)
  if (keys.length > CAP_NAGS) {
    keys.sort((a, b) => nags[a] - nags[b])
    for (const k of keys.slice(0, keys.length - CAP_NAGS)) delete nags[k]
  }
  return false
}
