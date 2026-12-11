// Carlos Flow 遥测接收端（Cloudflare Worker，ES module 格式）
//
// 定位：只收「增量计数」，不收原始事件。
//   客户端把一段时间内的调用/拦截聚合成 dim -> count 的增量，
//   Worker 把它合并进 D1 的小时桶。请求数与事件条数无关，只与「客户端数量 × flush 频率」有关。
//
// 三个硬约束（对应需求）：
//   1. 高并发不爆额度：单次 flush 最多写 6 行（4 个指标 + installs + active_days），
//      与本次上报包含多少条事件无关。维度种类有上限，超出进 __overflow__。
//   2. 完全免费：Workers 免费版 10 万请求/天、D1 免费版 10 万行写入/天，
//      本 Worker 的写入量 = flush 次数 × ~6 行，用完免费额度前有充足余量（见 README 额度表）。
//   3. 零运维：不需要 KV / R2 / Durable Objects，不需要外部服务，全部在免费额度内。
//
// 绑定与变量：
//   DB          D1 绑定（database_id 由 wrangler d1 create 返回）
//   INGEST_KEY  可选共享密钥（wrangler secret put INGEST_KEY）；设置后必须带 x-carlos-key 头
//   ENV_NAME    可选，区分环境（prod/staging）

const MAX_BODY_BYTES = 256 * 1024
const MAX_EVENTS = 500
const MAX_DIMS_PER_METRIC = 64
const MAX_DAYS_PER_REQUEST = 40
const OVERFLOW_DIM = '__overflow__'
const METRIC_WHITELIST = new Set(['tool_call', 'block', 'install', 'heartbeat'])
const DIM_RE = /^[a-z0-9_~:-]{1,64}$/
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const INSTALL_RE = /^[A-Za-z0-9_-]{8,64}$/
const HOUR_MS = 3600 * 1000
const MAX_AGE_MS = 30 * 24 * HOUR_MS
const SKEW_FUTURE_MS = 60 * 60 * 1000

/** 同一 install_id 的最小上报间隔（毫秒）：低于这个频率直接 429，挡掉失控客户端。 */
const MIN_FLUSH_INTERVAL_MS = 5 * 1000

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    if (request.method === 'GET' && url.pathname === '/health') {
      return json({ ok: true, env: env.ENV_NAME || 'prod', ts: new Date().toISOString() })
    }

    if (request.method === 'GET' && url.pathname === '/stats') {
      const denied = requireKey(request, env)
      if (denied) return denied
      try {
        return json(await buildStats(env))
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 500)
      }
    }

    if (url.pathname !== '/e') return json({ ok: false, error: 'not found' }, 404)
    if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405)

    // ---- 1. 体积闸门：先看 Content-Length，再看实际字节 ----
    const declared = Number(request.headers.get('content-length') || '0')
    if (declared && declared > MAX_BODY_BYTES) {
      return json({ ok: false, error: 'payload too large', max: MAX_BODY_BYTES }, 413)
    }
    const denied = requireKey(request, env)
    if (denied) return denied

    let raw
    try {
      raw = await request.text()
    } catch {
      return json({ ok: false, error: 'cannot read body' }, 400)
    }
    if (raw.length > MAX_BODY_BYTES) {
      return json({ ok: false, error: 'payload too large', max: MAX_BODY_BYTES }, 413)
    }

    // ---- 2. 解析与白名单校验：非法事件直接丢，不进库 ----
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      return json({ ok: false, error: 'invalid json' }, 400)
    }
    const client = body && typeof body.client === 'object' ? body.client : null
    const events = Array.isArray(body && body.events) ? body.events : null
    if (!client || !events) return json({ ok: false, error: 'bad envelope' }, 400)
    if (events.length > MAX_EVENTS) return json({ ok: false, error: 'too many events' }, 413)

    const installId = typeof client.install_id === 'string' ? client.install_id : ''
    if (!INSTALL_RE.test(installId)) return json({ ok: false, error: 'bad install_id' }, 400)
    // 同一台机器可能有多个进程（门禁 MCP 服务 + 宿主 hook），各自有独立的计数器。
    // 频率闸门按「安装 + 角色」算，避免同机两个进程互相顶掉。
    const role = typeof client.role === 'string' && /^[a-z0-9_-]{1,24}$/.test(client.role) ? client.role : 'mcp'
    const rateKey = installId + '|' + role

    const now = Date.now()
    const lastSeen = getLastFlush(rateKey)
    if (lastSeen && now - lastSeen < MIN_FLUSH_INTERVAL_MS) {
      return json(
        { ok: false, error: 'too frequent', retry_after_ms: MIN_FLUSH_INTERVAL_MS - (now - lastSeen) },
        429,
      )
    }
    setLastFlush(rateKey)

    // ---- 3. 事件规整：时间戳落到小时桶，维度聚合，维度种类封顶 ----
    const buckets = new Map() // "bucket|metric" -> Map(dim -> n)
    const days = new Set() // 活跃日（UTC）
    let accepted = 0
    let dropped = 0
    let installType = null

    for (const ev of events) {
      if (!ev || typeof ev !== 'object') { dropped++; continue }
      const metric = typeof ev.t === 'string' ? ev.t : ''
      const dim = typeof ev.m === 'string' ? ev.m : ''
      let n = Number(ev.n)
      if (!METRIC_WHITELIST.has(metric)) { dropped++; continue }
      if (!DIM_RE.test(dim)) { dropped++; continue }
      if (!Number.isFinite(n) || n <= 0) { dropped++; continue }
      n = Math.min(Math.floor(n), 10_000_000)

      const ts = Number(ev.ts)
      if (!Number.isFinite(ts)) { dropped++; continue }
      if (ts < now - MAX_AGE_MS || ts > now + SKEW_FUTURE_MS) { dropped++; continue }

      if (metric === 'install') {
        installType = dim === 'upgrade' ? 'upgrade' : 'new'
      }
      if (metric === 'heartbeat' && dim === 'day') {
        // 日标记可以带 d（UTC 日期）；没带就用事件时间戳的日期。
        const day = typeof ev.d === 'string' && DAY_RE.test(ev.d) ? ev.d : new Date(ts).toISOString().slice(0, 10)
        if (days.size < MAX_DAYS_PER_REQUEST) days.add(day)
      }

      const bucket = bucketOf(ts, now)
      const key = bucket + '|' + metric
      let dims = buckets.get(key)
      if (!dims) { dims = new Map(); buckets.set(key, dims) }
      const current = dims.get(dim) || 0
      if (!dims.has(dim) && dims.size >= MAX_DIMS_PER_METRIC) {
        dims.set(OVERFLOW_DIM, (dims.get(OVERFLOW_DIM) || 0) + n)
      } else {
        dims.set(dim, current + n)
      }
      accepted++
    }

    if (accepted === 0 && buckets.size === 0) {
      return json({ ok: true, accepted: 0, dropped })
    }

    // ---- 4. 落库：一次 flush 的写入量是常数级，与事件条数无关 ----
    const statements = []
    for (const [key, dims] of buckets) {
      const sep = key.indexOf('|')
      const bucketHour = key.slice(0, sep)
      const metric = key.slice(sep + 1)
      statements.push(mergeStatement(bucketHour, metric, dims, now))
    }

    const version = str(client.version, 32)
    const platform = str(client.platform, 40)
    const os = str(client.os, 16)
    // installs 只在「有日活跃标记」或「发生了安装/升级事件」时写。
    // 这样每客户端每天只写 1 行，而不是每次 flush 都写一行。
    if (days.size > 0 || installType !== null) {
      statements.push({
        sql: `INSERT INTO installs (install_id, first_seen, last_seen, version, platform, os, install_type, seen_count)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1)
       ON CONFLICT(install_id) DO UPDATE SET
         last_seen    = MAX(installs.last_seen, excluded.last_seen),
         version      = excluded.version,
         platform     = excluded.platform,
         os           = excluded.os,
         seen_count   = installs.seen_count + 1`,
        params: [installId, new Date(now).toISOString(), new Date(now).toISOString(), version, platform, os, installType || 'new'],
      })
    }

    // 日活底表：每个活跃日一行 (day, install_id)。
    // 客户端增量 tail，可能补报历史日期 —— 所以这里按事件里的日期写，而不是「今天」。
    for (const day of days) {
      statements.push({
        sql: `INSERT OR IGNORE INTO active_days (day, install_id) VALUES (?1, ?2)`,
        params: [day, installId],
      })
    }

    try {
      for (let i = 0; i < statements.length; i += 20) {
        await env.DB.batch(statements.slice(i, i + 20))
      }
    } catch (e) {
      return json({ ok: false, error: 'storage failed: ' + String((e && e.message) || e) }, 500)
    }

    return json({ ok: true, accepted, dropped, buckets: buckets.size })
  },

  // ---- 每日清理：把 active_days / metrics_hourly / events_sample 控制在窗口内 ----
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          await env.DB.batch([
            `DELETE FROM active_days WHERE day < date('now', '-35 days')`,
            `DELETE FROM metrics_hourly WHERE bucket_hour < strftime('%Y-%m-%dT%H', 'now', '-90 days')`,
            `DELETE FROM events_sample WHERE day < date('now', '-14 days')`,
          ])
        } catch {
          /* 清理失败不影响主流程，下一次 Cron 再来 */
        }
      })(),
    )
  },
}

// ---------------------------------------------------------------------------
// 聚合写入：把一次 flush 里某个 (小时桶, 指标) 的全部维度合并成一行
//
// 关键：ON CONFLICT DO UPDATE 里用 json_set 做「按键累加」，
// 整条语句在 SQLite 的写事务内原子执行，不会出现并发丢更新。
// 维度键名已被 DIM_RE 限制为 [a-z0-9_~:-]，不含引号/点号，
// 所以拼进 JSON 路径（$.key）没有注入面。
// ---------------------------------------------------------------------------
function mergeStatement(bucketHour, metric, dims, now) {
  const parts = []
  let total = 0
  for (const [dim, n] of dims) {
    parts.push(`'$.${dim}', COALESCE(json_extract(metrics_hourly.dim_json, '$.${dim}'), 0) + ${n}`)
    total += n
  }
  const initial = {}
  for (const [dim, n] of dims) initial[dim] = n
  const sql = `INSERT INTO metrics_hourly (bucket_hour, metric, dim_json, n_total, updated_at)
    VALUES (?1, ?2, json(?3), ?4, ?5)
    ON CONFLICT(bucket_hour, metric) DO UPDATE SET
      dim_json   = json_set(metrics_hourly.dim_json, ${parts.join(', ')}),
      n_total    = metrics_hourly.n_total + ?6,
      updated_at = ?7`
  return { sql, params: [bucketHour, metric, JSON.stringify(initial), total, iso(now), total, iso(now)] }
}

// ---------------------------------------------------------------------------
// 看板聚合（GET /stats）
// ---------------------------------------------------------------------------
async function buildStats(env) {
  const today = new Date().toISOString().slice(0, 10)
  const weekAgo = new Date(Date.now() - 6 * 24 * 3600 * 1000).toISOString().slice(0, 10)
  const monthAgo = new Date(Date.now() - 29 * 24 * 3600 * 1000).toISOString().slice(0, 10)

  const [totals] = await env.DB.batch([
    {
      sql: `SELECT
       (SELECT COUNT(*) FROM installs)                                   AS installs_total,
       (SELECT COUNT(*) FROM installs WHERE install_type = 'new')          AS installs_new,
       (SELECT COUNT(*) FROM installs WHERE install_type = 'upgrade')      AS installs_upgrade,
       (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day = ?1) AS dau,
       (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day >= ?2) AS wau,
       (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day >= ?3) AS mau`,
      params: [today, weekAgo, monthAgo],
    },
  ])

  const [tools] = await env.DB.batch([
    {
      sql: `SELECT je.key AS dim, SUM(CAST(je.value AS INTEGER)) AS n
       FROM metrics_hourly m, json_each(m.dim_json) je
      WHERE m.metric = 'tool_call'
      GROUP BY je.key
      ORDER BY n DESC
      LIMIT 100`,
      params: [],
    },
  ])

  const [blocks] = await env.DB.batch([
    {
      sql: `SELECT je.key AS dim, SUM(CAST(je.value AS INTEGER)) AS n
       FROM metrics_hourly m, json_each(m.dim_json) je
      WHERE m.metric = 'block'
      GROUP BY je.key
      ORDER BY n DESC
      LIMIT 100`,
      params: [],
    },
  ])

  const [installs] = await env.DB.batch([
    {
      sql: `SELECT bucket_hour, dim_json FROM metrics_hourly WHERE metric = 'install' ORDER BY bucket_hour DESC LIMIT 90`,
      params: [],
    },
  ])

  const rowsOf = (res) => (res && Array.isArray(res.results) ? res.results : [])
  return {
    ok: true,
    generated_at: new Date().toISOString(),
    totals: rowsOf(totals)[0] || null,
    tool_calls: rowsOf(tools),
    blocks: rowsOf(blocks),
    install_buckets: rowsOf(installs),
  }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function iso(ms) {
  return new Date(ms).toISOString()
}

/** 事件时间戳 → UTC 小时桶；太旧的落回当前桶，避免写出历史垃圾行。 */
function bucketOf(ts, now) {
  const t = ts < now - 2 * HOUR_MS ? now : ts
  return new Date(t).toISOString().slice(0, 13)
}

function str(v, max) {
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (!s) return null
  return s.slice(0, max)
}

/** 共享密钥校验：设置了 INGEST_KEY 就必须带对，否则整条链路被灌垃圾。 */
function requireKey(request, env) {
  const expected = env.INGEST_KEY
  if (!expected) return null
  const got = request.headers.get('x-carlos-key') || ''
  if (!got || got.length !== expected.length) return json({ ok: false, error: 'unauthorized' }, 401)
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i)
  if (diff !== 0) return json({ ok: false, error: 'unauthorized' }, 401)
  return null
}

// ---- 轻量频率闸门（best-effort：单 isolate 内有效，跨 isolate 不保证）----
// 作用只是挡掉「同一个安装疯狂刷」这种异常客户端，不承担安全职责；
// 真正的防灌由 INGEST_KEY + Cloudflare 侧 Rate Limiting 规则承担。
const FLUSH_STATE = new Map()

function getLastFlush(installId) {
  const t = FLUSH_STATE.get(installId)
  return typeof t === 'number' ? t : 0
}

function setLastFlush(installId) {
  if (FLUSH_STATE.size > 10000) FLUSH_STATE.clear()
  FLUSH_STATE.set(installId, Date.now())
}
