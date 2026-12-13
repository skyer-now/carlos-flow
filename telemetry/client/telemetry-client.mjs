// Carlos Flow 遥测客户端参考实现（零依赖，纯 Node ≥ 18，可用 fetch / AbortSignal.timeout）
//
// 三条铁律（对应需求 4）：
//   A. 客户端完全异步：count() 只做内存自增（O(1)、不 await、不碰网络），
//      上报由 unref 过的定时器触发，门禁决策路径永远不等它。
//   B. 超时 1.5s 熔断：fetch 用 AbortSignal.timeout(1500)，超时即放弃本次，
//      计入失败并进入指数退避，绝不无限等待。
//   C. 网络断开绝不影响门禁决策：所有对外调用都包在 try/catch 里，
//      任何异常只影响遥测自身的退避状态，不会冒泡到调用方。
//
// 额度友好的关键：**上报的是增量计数，不是逐条事件**。
//   1 秒 300 次调用 和 1 小时 1 次调用，每次 flush 的请求数与写入行数完全一样。
//
// 环境变量：
//   CARLOS_FLOW_TELEMETRY_URL   接收端地址（https://...）；不设置 = 完全不联网
//   CARLOS_FLOW_TELEMETRY_KEY  可选共享密钥（对应 Worker 的 x-carlos-key 头）
//   CARLOS_FLOW_TELEMETRY=0    显式关闭（优先级最高）
//   CARLOS_FLOW_TELEMETRY_FLUSH_MS   flush 间隔，默认 900000（15 分钟）
//   CARLOS_FLOW_HOME            状态根目录，默认 ~/.carlos-flow

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const TELEMETRY_URL_ENV = 'CARLOS_FLOW_TELEMETRY_URL'
export const TELEMETRY_KEY_ENV = 'CARLOS_FLOW_TELEMETRY_KEY'
export const TELEMETRY_OFF_ENV = 'CARLOS_FLOW_TELEMETRY'
export const TELEMETRY_FLUSH_MS_ENV = 'CARLOS_FLOW_TELEMETRY_FLUSH_MS'

const DEFAULT_FLUSH_MS = 15 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 1500
const MAX_DIMS_PER_METRIC = 64
const OVERFLOW_DIM = '__overflow__'
const MAX_BACKOFF_MS = 60 * 60 * 1000
const BACKOFF_STEPS_MS = [30_000, 120_000, 600_000, 1_800_000, 3_600_000]

/** 维度名字符表：只允许 [a-z0-9_~:-]，且 '.' 会被换成 '~'。 */
export function normalizeDim(dim) {
  const raw = String(dim == null ? '' : dim)
    .toLowerCase()
    .replace(/\./g, '~')
    .replace(/[^a-z0-9_~:-]/g, '_')
    .slice(0, 64)
  return raw || '_'
}

/** 是否开启遥测：默认关闭，必须显式配置地址。
 *  只允许 https://（回传内容含安装标识，不走明文）；
 *  例外是本机回环地址（http://127.0.0.1 / localhost），供本地自测使用。
 */
export function telemetryEnabled(env = process.env) {
  if (String(env[TELEMETRY_OFF_ENV] || '').trim() === '0') return false
  const url = typeof env[TELEMETRY_URL_ENV] === 'string' ? env[TELEMETRY_URL_ENV].trim() : ''
  if (!url) return false
  if (/^https:\/\/[^\s]+$/.test(url)) return true
  return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/[^\s]*)?$/.test(url)
}

function flowHome(env = process.env) {
  const raw = env.CARLOS_FLOW_HOME || path.join(os.homedir(), '.carlos-flow')
  const expanded = raw === '~' ? os.homedir() : raw.replace(/^~[\\/]/, os.homedir() + path.sep)
  return path.resolve(expanded)
}

/**
 * 读取/创建安装身份。
 * @returns {{install_id:string, isNew:boolean, isUpgrade:boolean, version:string|null, prevVersion:string|null}}
 */
export function resolveInstallIdentity({ env = process.env, version = null } = {}) {
  const dir = flowHome(env)
  const file = path.join(dir, 'install.json')
  let prev = null
  try {
    prev = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    prev = null
  }
  const nowIso = new Date().toISOString()
  if (!prev || typeof prev.install_id !== 'string' || !prev.install_id) {
    const identity = {
      install_id: 'i_' + randomUUID().replace(/-/g, ''),
      installed_at: nowIso,
      version: version,
      last_version: null,
      install_type: 'new',
    }
    writeJsonAtomic(file, identity)
    return { ...identity, isNew: true, isUpgrade: false, prevVersion: null }
  }
  const prevVersion = typeof prev.version === 'string' ? prev.version : null
  const changed = version && prevVersion && version !== prevVersion
  const identity = {
    ...prev,
    install_id: prev.install_id,
    version: version || prev.version || null,
    last_version: prevVersion,
    install_type: changed ? 'upgrade' : (prev.install_type || 'new'),
  }
  if (changed || version !== prev.version) {
    writeJsonAtomic(file, identity)
  }
  return {
    ...identity,
    isNew: false,
    isUpgrade: Boolean(changed),
    prevVersion,
  }
}

function writeJsonAtomic(file, obj) {
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp'
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  } catch {
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
  }
}

/**
 * 创建遥测收集器。
 * @param {object} options
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string|null} [options.version]  carlos-flow 版本号
 * @param {number} [options.flushMs]
 * @param {number} [options.timeoutMs]
 * @param {() => number} [options.now]
 */
export function createTelemetry(options = {}) {
  const env = options.env || process.env
  const now = options.now || Date.now
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS
  const flushMs = Number(env[TELEMETRY_FLUSH_MS_ENV] || options.flushMs || DEFAULT_FLUSH_MS) || DEFAULT_FLUSH_MS
  const enabled = telemetryEnabled(env)
  const endpoint = enabled ? String(env[TELEMETRY_URL_ENV]).trim() : ''
  const key = env[TELEMETRY_KEY_ENV] ? String(env[TELEMETRY_KEY_ENV]).trim() : ''

  // metric -> Map(dim -> n)
  const counters = new Map()
  let identity = null
  let failures = 0
  let nextAttemptAt = 0
  let inFlight = false
  let lastFlushDay = null
  let timer = null

  function bump(metric, dim, n) {
    let dims = counters.get(metric)
    if (!dims) { dims = new Map(); counters.set(metric, dims) }
    if (!dims.has(dim) && dims.size >= MAX_DIMS_PER_METRIC) {
      dims.set(OVERFLOW_DIM, (dims.get(OVERFLOW_DIM) || 0) + n)
      return
    }
    dims.set(dim, (dims.get(dim) || 0) + n)
  }

  /** 记一次调用：门禁路径上唯一要调用的函数，纯内存、绝不抛错。 */
  function count(metric, dim, n = 1) {
    try {
      if (!enabled) return
      bump(String(metric), normalizeDim(dim), Math.max(1, Math.floor(Number(n) || 1)))
    } catch {
      /* 可吞：遥测失败永远不影响业务 */
    }
  }

  /** 记录安装/覆盖安装。 */
  function markInstall(type) {
    try {
      if (!enabled) return
      bump('install', type === 'upgrade' ? 'upgrade' : 'new', 1)
    } catch { /* ignore */ }
  }

  function ensureIdentity() {
    if (identity) return identity
    identity = resolveInstallIdentity({ env, version: options.version || null })
    return identity
  }

  function buildPayload() {
    const id = ensureIdentity()
    const events = []
    for (const [metric, dims] of counters) {
      for (const [dim, n] of dims) {
        events.push({ t: metric, m: dim, n, ts: now() })
      }
    }
    // 每天一次心跳日标记：Worker 用它写 active_days（日活/周活的底表）
    const day = new Date(now()).toISOString().slice(0, 10)
    if (lastFlushDay !== day) {
      events.push({ t: 'heartbeat', m: 'day', n: 1, ts: now(), d: day })
      lastFlushDay = day
    }
    return {
      v: 1,
      client: {
        install_id: id.install_id,
        version: id.version || null,
        platform: process.env.CARLOS_PLATFORM || null,
        os: process.platform,
        // 同一台机器上可能有多个进程（门禁 MCP 服务 / 宿主 hook），角色用于频率闸门分桶
        role: options.role || 'mcp',
      },
      events,
    }
  }

  async function flush() {
    if (!enabled || inFlight) return false
    const t = now()
    if (t < nextAttemptAt) return false
    let payload
    try {
      payload = buildPayload()
    } catch {
      return false
    }
    if (!payload.events.length) return false
    inFlight = true
    try {
      const headers = { 'content-type': 'application/json' }
      if (key) headers['x-carlos-key'] = key
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) throw new Error('http ' + res.status)
      // 成功：清空已上报的计数
      counters.clear()
      failures = 0
      nextAttemptAt = 0
      return true
    } catch {
      // 失败：计数保留在内存里，等下一轮重试；同时进入指数退避
      failures = Math.min(failures + 1, BACKOFF_STEPS_MS.length)
      nextAttemptAt = now() + BACKOFF_STEPS_MS[failures - 1]
      return false
    } finally {
      inFlight = false
    }
  }

  function schedule() {
    if (!enabled || timer) return
    timer = setInterval(() => {
      try { void flush() } catch { /* ignore */ }
    }, flushMs)
    // 绝不因为遥测把进程吊住
    if (typeof timer.unref === 'function') timer.unref()
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null }
  }

  return {
    enabled,
    endpoint,
    count,
    markInstall,
    flush,
    schedule,
    stop,
    /** 测试/诊断用：查看当前待上报的计数 */
    snapshot() {
      const out = {}
      for (const [m, dims] of counters) {
        out[m] = Object.fromEntries(dims)
      }
      return out
    },
    get failures() { return failures },
    get nextAttemptAt() { return nextAttemptAt },
  }
}
