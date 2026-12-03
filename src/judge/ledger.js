// 写入账本与判定事件（只追加的 JSONL，尽力而为、绝不抛错）。
//
// 隐私与安全边界（也是市场合规要点）：
//   · 只记元数据：路径、工具名、操作类型、分类、状态、时间；**不存文件内容、不存命令输出**；
//   · 字符串字段统一截断，数组限长，嵌套对象丢弃，防止把大块内容带进日志；
//   · 与带哈希链的 gate-audit 分开存放（本模块不碰审计链），对账脚本读取两者做交叉核对；
//   · 全部操作 try/catch：账本写失败只返回 false，由调用方标记"账本缺口"，不影响主流程。
import fs from 'node:fs'
import path from 'node:path'
import { judgeHome, safeId, localDate } from './home.js'

const MAX_LEDGER_BYTES = 2 * 1024 * 1024
const MAX_FIELD_CHARS = 300
const MAX_ARRAY = 20

function clean(value, depth = 0) {
  if (typeof value === 'string') return value.length > MAX_FIELD_CHARS ? value.slice(0, MAX_FIELD_CHARS) + '…' : value
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (Array.isArray(value) && depth < 2) return value.slice(0, MAX_ARRAY).map((v) => clean(v, depth + 1))
  if (value && typeof value === 'object' && depth < 1) {
    const out = {}
    for (const [k, v] of Object.entries(value).slice(0, 20)) out[String(k).slice(0, 40)] = clean(v, depth + 1)
    return out
  }
  return undefined
}

function sanitize(fields) {
  const out = {}
  for (const [k, v] of Object.entries(fields || {})) {
    const c = clean(v)
    if (c !== undefined) out[String(k).slice(0, 40)] = c
  }
  return out
}

function appendLine(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  try {
    if (fs.statSync(file).size > MAX_LEDGER_BYTES) fs.renameSync(file, file + '.1')
  } catch { /* 文件还不存在 */ }
  fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8')
}

/** 追加一条写入账本记录。成功返回 true；失败返回 false（调用方据此标记账本缺口）。 */
export function appendLedger(sid, entry, env = process.env) {
  try {
    const file = path.join(judgeHome(env), 'ledger', safeId(sid) + '.jsonl')
    appendLine(file, { ts: new Date().toISOString(), sid: safeId(sid), ...sanitize(entry) })
    return true
  } catch {
    return false
  }
}

/** 读取某会话账本的最近 limit 条（解析失败的行跳过）。 */
export function readLedger(sid, env = process.env, limit = 500) {
  try {
    const file = path.join(judgeHome(env), 'ledger', safeId(sid) + '.jsonl')
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    const out = []
    for (const line of lines.slice(-limit)) {
      try { out.push(JSON.parse(line)) } catch { /* 跳过坏行 */ }
    }
    return out
  } catch {
    return []
  }
}

/**
 * 记录一条判定事件（拦截 / 影子判定 / 检查点结果 / 姿态变化 / 降级 …）。
 * 事件按日分片；失败只返回 false。
 */
export function emitEvent(type, fields, env = process.env) {
  try {
    const file = path.join(judgeHome(env), 'events', localDate() + '.jsonl')
    appendLine(file, { ts: new Date().toISOString(), type: String(type).slice(0, 40), ...sanitize(fields) })
    return true
  } catch {
    return false
  }
}

/** 读取某天的判定事件（默认今天），供对账与测试使用。 */
export function readEvents(env = process.env, date = localDate()) {
  try {
    const file = path.join(judgeHome(env), 'events', date + '.jsonl')
    const out = []
    for (const line of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
      try { out.push(JSON.parse(line)) } catch { /* 跳过坏行 */ }
    }
    return out
  } catch {
    return []
  }
}

let pruned = false

/** 清理超期的账本/事件/状态文件（每个进程最多一次，尽力而为）。 */
export function pruneOld(env = process.env, maxAgeDays = 14) {
  if (pruned) return 0
  pruned = true
  let removed = 0
  const cutoff = Date.now() - maxAgeDays * 24 * 3600 * 1000
  for (const sub of ['ledger', 'events', 'state']) {
    const dir = path.join(judgeHome(env), sub)
    let names = []
    try { names = fs.readdirSync(dir) } catch { continue }
    for (const name of names) {
      const file = path.join(dir, name)
      try {
        if (fs.statSync(file).mtimeMs < cutoff) { fs.rmSync(file, { force: true }); removed++ }
      } catch { /* 忽略 */ }
    }
  }
  return removed
}

/** 仅供测试：允许同一进程再次执行清理。 */
export function resetPruneForTest() {
  pruned = false
}
