import { readEnvelope, IngestError, DAY_MS } from './ingest-contract.js';

// 使用者本地上报时段：服务端用 Cloudflare 边缘提供的设备网络时区解析事件本地小时。
// 只对普通工具调用观察（usage_observation）计数，避免一次调用同时产生系统操作/拦截记录时重复统计；
// 新指标名 local_usage_hour 与历史 local_hour 分开，历史 UTC 调用记录由 hourly 兜底换算。
// 只新增本地小时维度的计数，不保存时区名、IP 或任何位置字段。
const LOCAL_HOUR_FORMATTERS = new Map();
function localHourFormatter(timeZone) {
  let formatter = LOCAL_HOUR_FORMATTERS.get(timeZone);
  if (!formatter) {
    if (LOCAL_HOUR_FORMATTERS.size >= 32) LOCAL_HOUR_FORMATTERS.clear();
    formatter = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' });
    LOCAL_HOUR_FORMATTERS.set(timeZone, formatter);
  }
  return formatter;
}
function localHourAt(timeZone, ms) {
  try {
    if (typeof timeZone === 'string' && /^[A-Za-z0-9_+\/-]{1,64}$/.test(timeZone)) {
      const parts = localHourFormatter(timeZone).formatToParts(new Date(ms));
      const hour = Number(parts.find(part => part.type === 'hour')?.value);
      if (Number.isInteger(hour) && hour >= 0 && hour < 24) return hour;
    }
  } catch {}
  return new Date(ms).getUTCHours();
}

function buildLocalHourGroups(events, timeZone) {
  const buckets = new Map();
  for (const ev of events) {
    if (ev.t !== 'usage_observation') continue;
    const bucket = new Date(ev.ts).toISOString().slice(0, 13);
    const dim = 'h' + String(localHourAt(timeZone, ev.ts)).padStart(2, '0');
    let group = buckets.get(bucket);
    if (!group) { group = { bucket, metric: 'local_usage_hour', dims: {}, total: 0 }; buckets.set(bucket, group); }
    group.dims[dim] = (group.dims[dim] || 0) + ev.n;
    group.total += ev.n;
  }
  return [...buckets.values()];
}

export default {
  async scheduled(controller, env, ctx) {
    const cleanup = pruneTelemetry(env, controller.scheduledTime || Date.now());
    if (ctx?.waitUntil) ctx.waitUntil(cleanup);
    return cleanup;
  },
  async fetch(request, env) {
    const url = new URL(request.url);

    const adminEntryDisabled = env.ADMIN_ENTRY_DISABLED === '1';
    // 管理入口默认可由 ADMIN_ENTRY_DISABLED=1 整体关闭；关闭后看板/统计路径统一 404，不泄露入口形态。
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard')) {
      if (adminEntryDisabled) return jsonResponse({ ok: false, error: 'not found' }, 404);
      const nonce = crypto.randomUUID().replace(/-/g, '');
      return htmlResponse(dashboardHtml().replace('<script>', `<script nonce="${nonce}">`), nonce);
    }

    // 2. 健康检查
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ ok: true, env: env.ENV_NAME || "prod", ts: new Date().toISOString() });
    }

    // 3. API 统计接口（内部专用权限控制）
    if (request.method === "GET" && url.pathname === "/stats") {
      if (adminEntryDisabled) return jsonResponse({ ok: false, error: 'not found' }, 404);
      const auth = checkAdminKey(request, env, url);
      if (auth === "unconfigured") return jsonResponse({ ok: false, error: "admin key not configured" }, 503);
      if (auth !== "ok") return jsonResponse({ ok: false, error: "unauthorized" }, 401);
      try {
        const cacheKey = env.DASHBOARD_KEY;
        const cached = STATS_CACHE.get(env.DB);
        if (cached && Date.now() - cached.at < STATS_CACHE_TTL_MS && safeEqual(cached.key, cacheKey)) return jsonResponse(cached.body);
        const stats = await buildStats(env);
        if (env.DB && typeof env.DB === 'object') STATS_CACHE.set(env.DB, { key: cacheKey, at: Date.now(), body: stats });
        return jsonResponse(stats);
      } catch (e) {
        return jsonResponse({ ok: false, error: 'stats unavailable' }, 503);
      }
    }

    if (url.pathname === '/e') return ingest(request, env);

    return jsonResponse({ ok: false, error: "not found" }, 404);
  }
};

async function ingest(request, env) {
  if (request.method !== 'POST') return jsonResponse({ ok: false, error: 'method not allowed' }, 405);
  const publicMode = env.PUBLIC_INGEST === '1';
  const key = typeof env.INGEST_KEY === 'string' ? env.INGEST_KEY : '';
  if ((publicMode && key) || (!publicMode && !key)) return jsonResponse({ ok: false, error: 'ingest configuration unavailable' }, 503);
  if (!publicMode && !safeEqual(request.headers.get('x-carlos-key') || '', key)) return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
  try {
    // 可信 IP 仅交给边缘绑定作限流，不入库、不记录；不使用客户端 install_id。
    if (publicMode) {
      const ip = request.headers.get('cf-connecting-ip');
      if (!ip || !request.cf || !env.INGEST_IP_LIMIT?.limit || !env.INGEST_TOTAL_LIMIT?.limit) return jsonResponse({ ok: false, error: 'public rate limits unavailable' }, 503);
      const perIp = await env.INGEST_IP_LIMIT.limit({ key: ip });
      const total = await env.INGEST_TOTAL_LIMIT.limit({ key: 'ingest-total' });
      if (!perIp.success || !total.success) return rateLimited();
    }
    const now = Date.now();
    const { body, groups, days } = await readEnvelope(request, now);
    // 新版上传器已在本地按事件发生时间算出 local_usage_hour；仅在客户端小时总量不超过 usage_observation 总量时采信，
    // 否则移除客户端本地小时并回退服务端计算，避免伪造或压制兜底。旧客户端始终走服务端兜底。
    const clientLocalEvents = body.events.filter(e => e.t === 'local_usage_hour');
    if (clientLocalEvents.length) {
      const usageTotal = body.events.filter(e => e.t === 'usage_observation').reduce((sum, e) => sum + e.n, 0);
      const localTotal = clientLocalEvents.reduce((sum, e) => sum + e.n, 0);
      if (!(usageTotal > 0 && localTotal <= usageTotal)) {
        for (let i = groups.length - 1; i >= 0; i--) if (groups[i].metric === 'local_usage_hour') groups.splice(i, 1);
        groups.push(...buildLocalHourGroups(body.events, request.cf?.timezone));
      }
    } else {
      groups.push(...buildLocalHourGroups(body.events, request.cf?.timezone));
    }
    // 旧版未握手宿主平台并入 Cindy 宿主；新客户端会直接带具体宿主或 raw~ 原始标识，不再留空桶。
    for (const g of groups) {
      if (g.metric === 'host_platform' && g.dims && g.dims.unknown) {
        const n = g.dims.unknown;
        delete g.dims.unknown;
        g.dims.cindy = (g.dims.cindy || 0) + n;
      }
    }
    const c = body.client;
    const excluded = String(env.EXCLUDED_INSTALL_IDS || '').split(',').map(s => s.trim());
    if (c.internal === true || /^(?:test_|verify_)/i.test(c.install_id) || excluded.includes(c.install_id)) return jsonResponse({ ok: true, accepted: 0, excluded: true });
    if (!env.DB?.batch) return jsonResponse({ ok: false, error: 'database unavailable' }, 503);
    const token = crypto.randomUUID();
    const iso = new Date(now).toISOString();
    const today = iso.slice(0, 10);
    const statements = [];
    const prepare = (sql, ...args) => env.DB.prepare(sql).bind(...args);
    // 唯一收据与所有写入同处 D1 原子 batch；随机 owner 令重复批次所有后续写入为零。
    // 数据库触发器额外约束全局日配额，避免边缘不同机房限流被当成全局硬上限。
    statements.push(prepare(`INSERT INTO ingest_receipts (install_id, batch_id, owner, created_at, day, accepted)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(install_id, batch_id) DO NOTHING`, c.install_id, body.batch_id, token, iso, today, body.events.length));
    const guard = 'EXISTS (SELECT 1 FROM ingest_receipts WHERE install_id = ?1 AND batch_id = ?2 AND owner = ?3)';
    const args = [c.install_id, body.batch_id, token];
    const installType = body.events.find(e => e.t === 'install')?.m === 'upgrade' ? 'upgrade' : 'new';
    statements.push(prepare(`INSERT INTO installs (install_id, first_seen, last_seen, version, platform, os, install_type, seen_count)
      SELECT ?1, ?4, ?4, ?5, ?6, ?7, ?8, 1 WHERE ${guard}
      ON CONFLICT(install_id) DO UPDATE SET last_seen=excluded.last_seen, version=excluded.version,
      platform=excluded.platform, os=excluded.os, seen_count=installs.seen_count+1`, ...args, iso, c.version, c.platform + ':' + c.channel, c.os, installType));
    // 接收契约按原批次时间校验；落库仍只保留当前 35 日，不复活重试中过期日。
    const oldestActiveDay = new Date(now - 34 * DAY_MS).toISOString().slice(0, 10);
    for (const day of new Set([today, ...days.filter(day => day >= oldestActiveDay && day <= today)])) statements.push(prepare(`INSERT OR IGNORE INTO active_days (day, install_id) SELECT ?4, ?1 WHERE ${guard}`, ...args, day));
    const hosts = new Map();
    for (const ev of body.events) if (ev.t === 'host_platform' && ev.m !== '__overflow__' && !ev.m.startsWith('raw~')) {
      const host = ev.m === 'unknown' ? 'cindy' : ev.m;
      hosts.set(host, (hosts.get(host) || 0) + ev.n);
    }
    if (c.platform !== 'unknown' && body.events.some(e => ['tool_call', 'block', 'rule_hit'].includes(e.t))) hosts.set(c.platform, (hosts.get(c.platform) || 0) + 1);
    for (const [host, n] of hosts) statements.push(prepare(`INSERT INTO install_platforms (install_id, platform, first_seen, last_seen, call_count)
      SELECT ?1, ?4, ?5, ?5, ?6 WHERE ${guard} ON CONFLICT(install_id, platform) DO UPDATE SET
      last_seen=excluded.last_seen, call_count=install_platforms.call_count+excluded.call_count`, ...args, host, iso, n));
    // 地区只用 Cloudflare 国家代号，避免城市维度无限膨胀。
    const country = request.cf?.country;
    if (typeof country === 'string' && /^[A-Z]{2}$/.test(country) && country !== 'XX') groups.push({ bucket: iso.slice(0, 13), metric: 'geo', dims: { [country]: 1 }, total: 1 });
    for (const g of groups) statements.push(prepare(`INSERT INTO metrics_hourly (bucket_hour, metric, dim_json, n_total, updated_at)
      SELECT ?4, ?5, ?6, ?7, ?8 WHERE ${guard} ON CONFLICT(bucket_hour, metric) DO UPDATE SET
      dim_json=(SELECT json_group_object(k, n) FROM (SELECT k, SUM(n) AS n FROM (
        SELECT key AS k, CAST(value AS INTEGER) AS n FROM json_each(metrics_hourly.dim_json)
        UNION ALL SELECT key AS k, CAST(value AS INTEGER) AS n FROM json_each(excluded.dim_json)
      ) GROUP BY k)), n_total=metrics_hourly.n_total+excluded.n_total, updated_at=excluded.updated_at`, ...args, g.bucket, g.metric, JSON.stringify(g.dims), g.total, iso));
    const result = await env.DB.batch(statements);
    if (!Array.isArray(result) || result.length !== statements.length || result.some(r => r.success !== true) || !Number.isFinite(Number(result[0]?.meta?.changes))) throw new Error('batch failed');
    STATS_CACHE.delete(env.DB);
    const duplicate = Number(result[0]?.meta?.changes) === 0;
    return jsonResponse({ ok: true, accepted: body.events.length, batch_id: body.batch_id, duplicate });
  } catch (e) {
    if (e instanceof IngestError) return jsonResponse({ ok: false, error: e.message }, e.status);
    if (/ingest quota exceeded/.test(String(e?.message))) return rateLimited();
    return jsonResponse({ ok: false, error: 'ingest unavailable' }, 503);
  }
}

function rateLimited() {
  const res = jsonResponse({ ok: false, error: 'rate limited' }, 429);
  res.headers.set('Retry-After', '60');
  return res;
}

async function pruneTelemetry(env, now) {
  const cutoff = n => new Date(now - n * DAY_MS).toISOString();
  // 不开启抽样，不清理长期 installs / install_platforms；收据保留超过七天重试窗口。
  const result = await env.DB.batch([
    env.DB.prepare('DELETE FROM active_days WHERE day < ?1').bind(cutoff(34).slice(0, 10)),
    env.DB.prepare('DELETE FROM metrics_hourly WHERE bucket_hour < ?1').bind(cutoff(90).slice(0, 13)),
    env.DB.prepare('DELETE FROM events_sample WHERE day < ?1').bind(cutoff(14).slice(0, 10)),
    env.DB.prepare('DELETE FROM ingest_receipts WHERE created_at < ?1').bind(cutoff(8)),
    env.DB.prepare('DELETE FROM ingest_quota WHERE day < ?1').bind(cutoff(8).slice(0, 10)),
  ]);
  STATS_CACHE.delete(env.DB);
  return result;
}

// 旧版 OpenCode 触发插件在 MCP 握手时上报过 raw~carlos-flow-trigger；
// 它不是独立宿主，展示与统计统一归并到 opencode（仅统计输出层归并，不改历史原值）。
const LEGACY_HOST_ALIASES = Object.freeze({ 'raw~carlos-flow-trigger': 'opencode' });
function mergeLegacyHostRows(rows) {
  const merged = new Map();
  for (const row of rows) {
    let dim = String(row && row.dim != null ? row.dim : '');
    if (Object.hasOwn(LEGACY_HOST_ALIASES, dim)) dim = LEGACY_HOST_ALIASES[dim];
    else if (dim.startsWith('channel~')) {
      const idx = dim.lastIndexOf('~raw~');
      if (idx > 0) {
        const host = dim.slice(idx + 1);
        if (Object.hasOwn(LEGACY_HOST_ALIASES, host)) dim = dim.slice(0, idx + 1) + LEGACY_HOST_ALIASES[host];
      }
    }
    merged.set(dim, (merged.get(dim) || 0) + (Number(row && row.n) || 0));
  }
  return [...merged.entries()].map(([dim, n]) => ({ dim, n })).sort((a, b) => b.n - a.n);
}

// 看板每 5 分钟刷新一次；缓存同样保留 5 分钟，避免同一隔离实例内重复查询 D1。
const STATS_CACHE_TTL_MS = 300000;
const STATS_CACHE = new WeakMap();

async function buildStats(env) {
  const rowsOf = (res) => (res && Array.isArray(res.results) ? res.results : []);
  const nowMs = Date.now();
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const weekAgo = new Date(nowMs - 6 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const monthAgo = new Date(nowMs - 29 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const oneDayAgoIso = new Date(nowMs - 24 * 3600 * 1000).toISOString();
  const threeDaysAgoIso = new Date(nowMs - 3 * 24 * 3600 * 1000).toISOString();
  const sevenDaysAgoDate = new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const thirtyDaysAgoDate = new Date(nowMs - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const last24hIso = new Date(nowMs - 24 * 3600 * 1000).toISOString();
  const dailyStart = new Date(nowMs - 13 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const funnelCutoff30 = new Date(nowMs - 30 * 24 * 3600 * 1000).toISOString().slice(0, 13);
  const funnelCutoff7 = new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString().slice(0, 13);
  const cutoff90 = new Date(nowMs - 90 * 24 * 3600 * 1000).toISOString().slice(0, 13);
  const days = Array.from({ length: 14 }, (_, i) => new Date(nowMs - (13 - i) * 24 * 3600 * 1000).toISOString().slice(0, 10));

  // 有调用记录的设备：在 install_platforms 留下过宿主/调用记录的安装；
  // 只发装包+存活心跳的一次性扫描器/镜像不会写入该表。DAU、留存与生命周期只统计这些设备。
  const USED_INSTALL = `EXISTS (SELECT 1 FROM install_platforms ip WHERE ip.install_id = installs.install_id)`;
  const USED_ACTIVE = (dayCond) => `SELECT COUNT(DISTINCT ad.install_id) FROM active_days ad
      WHERE ${dayCond} AND EXISTS (SELECT 1 FROM install_platforms ip WHERE ip.install_id = ad.install_id)`;

  // 独立统计查询并行发出，减少 D1 往返；合并 metrics 维度为一次 GROUP BY 扫描。
  const totalsP = env.DB.prepare(`SELECT
       (SELECT COUNT(*) FROM installs) AS installs_total,
       (SELECT COUNT(*) FROM installs WHERE install_type = 'new') AS installs_new,
       (SELECT COUNT(*) FROM installs WHERE install_type = 'upgrade') AS installs_upgrade,
       (SELECT COUNT(*) FROM installs WHERE ${USED_INSTALL}) AS installs_used,
       (SELECT COUNT(*) FROM installs WHERE NOT ${USED_INSTALL}) AS installs_unused,
       (${USED_ACTIVE('ad.day = ?1')}) AS dau,
       (${USED_ACTIVE('ad.day >= ?2')}) AS wau,
       (${USED_ACTIVE('ad.day >= ?3')}) AS mau,
       (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day = ?1) AS dau_all,
       (SELECT COALESCE(SUM(CAST(je.value AS INTEGER)), 0)
          FROM metrics_hourly m, json_each(m.dim_json) je
         WHERE m.metric = 'install' AND je.key = 'upgrade' AND m.bucket_hour >= ?4) AS upgrades_total`).bind(today, weekAgo, monthAgo, cutoff90).all();

  // 留存按活跃日计算：首个活跃日（取首次上报与最早活跃日的较早者）满 7/30 天后仍有活跃记录才算留存。
  const lifecycleP = env.DB.prepare(`WITH used_firsts AS (
       SELECT i.install_id,
              MIN(substr(i.first_seen, 1, 10),
                  COALESCE((SELECT MIN(ad.day) FROM active_days ad WHERE ad.install_id = i.install_id),
                           substr(i.first_seen, 1, 10))) AS first_day
         FROM installs i
        WHERE EXISTS (SELECT 1 FROM install_platforms ip WHERE ip.install_id = i.install_id)
     )
     SELECT
       (SELECT COUNT(*) FROM active_days ad
         WHERE EXISTS (SELECT 1 FROM install_platforms ip WHERE ip.install_id = ad.install_id)) AS active_day_rows,
       (SELECT COUNT(DISTINCT ad.install_id) FROM active_days ad
         WHERE EXISTS (SELECT 1 FROM install_platforms ip WHERE ip.install_id = ad.install_id)) AS active_devices,
       (SELECT AVG(CASE WHEN julianday(last_seen) >= julianday(first_seen)
                        THEN julianday(last_seen) - julianday(first_seen) ELSE 0 END)
          FROM installs WHERE ${USED_INSTALL}) AS avg_lifespan_days,
       (SELECT COUNT(*) FROM used_firsts WHERE first_day <= ?1) AS cohort_7d,
       (SELECT COUNT(*) FROM used_firsts f WHERE f.first_day <= ?1
          AND EXISTS (SELECT 1 FROM active_days a WHERE a.install_id = f.install_id
                 AND a.day >= date(f.first_day, '+7 days'))) AS retained_7d,
       (SELECT COUNT(*) FROM used_firsts WHERE first_day <= ?2) AS cohort_30d,
       (SELECT COUNT(*) FROM used_firsts f WHERE f.first_day <= ?2
          AND EXISTS (SELECT 1 FROM active_days a WHERE a.install_id = f.install_id
                 AND a.day >= date(f.first_day, '+30 days'))) AS retained_30d,
       (SELECT COUNT(*) FROM installs WHERE ${USED_INSTALL}
          AND julianday(last_seen) >= julianday(?3)) AS age_24h,
       (SELECT COUNT(*) FROM installs WHERE ${USED_INSTALL}
          AND julianday(last_seen) < julianday(?3)
          AND julianday(last_seen) >= julianday(?4)) AS age_1_3d,
       (SELECT COUNT(*) FROM installs WHERE ${USED_INSTALL}
          AND julianday(last_seen) < julianday(?4)
          AND julianday(last_seen) >= julianday(?1)) AS age_3_7d,
       (SELECT COUNT(*) FROM installs WHERE ${USED_INSTALL}
          AND julianday(last_seen) < julianday(?1)
          AND julianday(last_seen) >= julianday(?2)) AS age_7_30d,
       (SELECT COUNT(*) FROM installs WHERE ${USED_INSTALL}
          AND julianday(last_seen) < julianday(?2)) AS age_30d_plus`).bind(
         sevenDaysAgoDate, thirtyDaysAgoDate, oneDayAgoIso, threeDaysAgoIso).all();

  const metricRowsP = env.DB.prepare(`SELECT m.metric AS metric, je.key AS dim, SUM(CAST(je.value AS INTEGER)) AS n
       FROM metrics_hourly m, json_each(m.dim_json) je
      WHERE m.metric IN ('usage_observation','tool_call','block','heartbeat','geo','host_platform','rule_hit','language_ext')
        AND m.bucket_hour >= ?1
      GROUP BY m.metric, je.key`).bind(cutoff90).all();
  const hourMixRowsP = env.DB.prepare(`SELECT bucket_hour, metric, n_total, dim_json
       FROM metrics_hourly
      WHERE metric IN ('usage_observation', 'local_usage_hour') AND bucket_hour >= ?1`).bind(cutoff90).all();
  const channelInstallsP = env.DB.prepare(`SELECT CASE WHEN instr(platform, ':') > 0 THEN substr(platform, instr(platform, ':') + 1) ELSE 'unknown' END AS channel, COUNT(*) AS n
       FROM installs
      GROUP BY channel
      ORDER BY n DESC
      LIMIT 20`).all();
  const versionDistP = env.DB.prepare(`SELECT COALESCE(NULLIF(version, ''), 'unknown') AS dim, COUNT(*) AS n
       FROM installs WHERE ${USED_INSTALL}
      GROUP BY dim
      ORDER BY n DESC
      LIMIT 20`).all();
  const osDistP = env.DB.prepare(`SELECT COALESCE(NULLIF(os, ''), 'unknown') AS dim, COUNT(*) AS n
       FROM installs WHERE ${USED_INSTALL}
      GROUP BY dim
      ORDER BY n DESC
      LIMIT 10`).all();
  const funnelRowsP = env.DB.prepare(`SELECT bucket_hour, dim_json
       FROM metrics_hourly
      WHERE metric = 'tool_call' AND bucket_hour >= ?1`).bind(funnelCutoff30).all();
  const dailyMetricP = env.DB.prepare(`SELECT substr(bucket_hour, 1, 10) AS day, metric, SUM(n_total) AS n
       FROM metrics_hourly
      WHERE metric IN ('tool_call','block') AND bucket_hour >= ?1
      GROUP BY day, metric`).bind(dailyStart).all();
  const dailyActiveP = env.DB.prepare(`SELECT ad.day AS day, COUNT(DISTINCT ad.install_id) AS n
       FROM active_days ad
      WHERE ad.day >= ?1
        AND EXISTS (SELECT 1 FROM install_platforms ip WHERE ip.install_id = ad.install_id)
      GROUP BY ad.day`).bind(dailyStart).all();
  const reportP = env.DB.prepare(`SELECT
       (SELECT MAX(i.last_seen) FROM installs i
         WHERE EXISTS (SELECT 1 FROM install_platforms ip WHERE ip.install_id = i.install_id)) AS last_report_at,
       (SELECT COUNT(*) FROM ingest_receipts r
         WHERE r.created_at >= ?1 AND EXISTS (SELECT 1 FROM install_platforms ip WHERE ip.install_id = r.install_id)) AS reports_24h,
       (SELECT COUNT(DISTINCT r.install_id) FROM ingest_receipts r
         WHERE r.created_at >= ?1 AND EXISTS (SELECT 1 FROM install_platforms ip WHERE ip.install_id = r.install_id)) AS devices_24h`).bind(last24hIso).all();

  const [totals, lifecycleRow, metricRowsRes, hourMixRowsRes, channelInstalls, versionDist, osDist, funnelRowsRes, dailyMetricRowsRes, dailyActiveRowsRes, reportRows] = await Promise.all([
    totalsP, lifecycleP, metricRowsP, hourMixRowsP, channelInstallsP, versionDistP, osDistP, funnelRowsP, dailyMetricP, dailyActiveP, reportP
  ]);

  const buckets = { usage_observation: [], tool_call: [], block: [], heartbeat: [], geo: [], host_platform: [], rule_hit: [], language_ext: [] };
  for (const row of rowsOf(metricRowsRes)) {
    const metric = String(row.metric || '');
    if (!Object.hasOwn(buckets, metric)) continue;
    buckets[metric].push({ dim: String(row.dim == null ? '' : row.dim), n: Number(row.n) || 0 });
  }
  const topRows = (rows, limit) => rows.sort((a, b) => b.n - a.n).slice(0, limit);
  const usage = topRows(buckets.usage_observation, 10);
  const tools = topRows(buckets.tool_call, 100);
  const blocks = topRows(buckets.block, 100);
  const heartbeats = mergeLegacyHostRows(buckets.heartbeat).slice(0, 100);
  const geos = topRows(buckets.geo, 100);
  const hostPlatforms = mergeLegacyHostRows(buckets.host_platform).slice(0, 50);
  const ruleHits = topRows(buckets.rule_hit, 50);
  const langExts = topRows(buckets.language_ext, 50);

  // 时段：从同一份 metrics 行推导 UTC 历史、本地小时与历史 UTC 余量，减少重复扫描。
  const hourMap = new Map();
  const localHourMap = new Map();
  const hourMix = new Map();
  for (const row of rowsOf(hourMixRowsRes)) {
    const bucket = String(row.bucket_hour || '');
    if (!bucket) continue;
    const metric = String(row.metric || '');
    let item = hourMix.get(bucket);
    if (!item) { item = { utc: 0, local: 0 }; hourMix.set(bucket, item); }
    if (metric === 'local_usage_hour') {
      try {
        for (const [dim, value] of Object.entries(JSON.parse(row.dim_json || '{}'))) {
          const n = Number(value) || 0;
          item.local += n;
          const hour = /^h(\d{1,2})$/.exec(String(dim));
          if (hour) {
            const key = hour[1].padStart(2, '0');
            localHourMap.set(key, (localHourMap.get(key) || 0) + n);
          }
        }
      } catch {}
    } else if (metric === 'usage_observation') {
      const n = Number(row.n_total) || 0;
      item.utc += n;
      const hour = bucket.slice(11, 13);
      if (/^\d{2}$/.test(hour)) hourMap.set(hour, (hourMap.get(hour) || 0) + n);
    }
  }
  const hourly = Array.from({ length: 24 }, (_, h) => {
    const hour = String(h).padStart(2, '0');
    return { hour, n: hourMap.get(hour) || 0 };
  });
  const localHourly = Array.from({ length: 24 }, (_, h) => {
    const hour = String(h).padStart(2, '0');
    return { hour, n: localHourMap.get(hour) || 0 };
  });
  const legacyByHour = Array.from({ length: 24 }, () => 0);
  for (const [bucket, item] of hourMix) {
    const residual = Math.max(0, item.utc - item.local);
    if (!residual) continue;
    const hour = Number(bucket.slice(11, 13));
    if (Number.isInteger(hour) && hour >= 0 && hour < 24) legacyByHour[hour] += residual;
  }
  const legacyHourly = legacyByHour.map((n, h) => ({ hour: String(h).padStart(2, '0'), n }));

  // 核心流程漏斗：按近 7 天 / 近 30 天的已上报工具调用事件统计；文档任务开卡并入开任务卡。
  const funnelStages = ['start', 'claim', 'save_result', 'verify', 'verdict'];
  const funnel7 = Object.fromEntries(funnelStages.map((stage) => [stage, 0]));
  const funnel30 = Object.fromEntries(funnelStages.map((stage) => [stage, 0]));
  const FUNNEL_DIM_STAGE = {
    'carlos_task~start': 'start',
    'carlos_task~start~doc': 'start',
    'carlos_task~claim': 'claim',
    'carlos_task~save_result': 'save_result',
    'carlos_verify~run': 'verify',
    'carlos_review~verdict': 'verdict'
  };
  for (const row of rowsOf(funnelRowsRes)) {
    let dims;
    try { dims = JSON.parse(row.dim_json || '{}'); } catch { continue; }
    const bucket = String(row.bucket_hour || '');
    const in7 = bucket >= funnelCutoff7;
    for (const [dim, value] of Object.entries(dims)) {
      const stage = FUNNEL_DIM_STAGE[dim];
      if (!stage) continue;
      const n = Number(value) || 0;
      funnel30[stage] += n;
      if (in7) funnel7[stage] += n;
    }
  }
  const funnel = { '7d': funnel7, '30d': funnel30 };

  const activeByDay = new Map(rowsOf(dailyActiveRowsRes).map((row) => [String(row.day || ''), Number(row.n) || 0]));
  const metricsByDay = new Map();
  for (const row of rowsOf(dailyMetricRowsRes)) {
    const day = String(row.day || '');
    if (!metricsByDay.has(day)) metricsByDay.set(day, {});
    metricsByDay.get(day)[String(row.metric || '')] = Number(row.n) || 0;
  }
  const daily = days.map((day) => {
    const m = metricsByDay.get(day) || {};
    return { day, active: activeByDay.get(day) || 0, tool_calls: m.tool_call || 0, blocks: m.block || 0 };
  });

  const reportRow = rowsOf(reportRows)[0] || {};
  const totalsRow = rowsOf(totals)[0] || {};
  const lc = rowsOf(lifecycleRow)[0] || {};
  const totalsOut = {
    installs_total: Number(totalsRow.installs_total) || 0,
    installs_new: Number(totalsRow.installs_new) || 0,
    installs_upgrade: Number(totalsRow.installs_upgrade) || 0,
    installs_used: Number(totalsRow.installs_used) || 0,
    installs_unused: Number(totalsRow.installs_unused) || 0,
    dau: Number(totalsRow.dau) || 0,
    wau: Number(totalsRow.wau) || 0,
    mau: Number(totalsRow.mau) || 0,
    dau_all: Number(totalsRow.dau_all) || 0,
    upgrades_total: Number(totalsRow.upgrades_total) || 0
  };
  const activeDayRows = Number(lc.active_day_rows) || 0;
  const activeDevices = Number(lc.active_devices) || 0;
  const avgLifespan = lc.avg_lifespan_days === null || lc.avg_lifespan_days === undefined || !Number.isFinite(Number(lc.avg_lifespan_days))
    ? null : Number(Number(lc.avg_lifespan_days).toFixed(2));
  const buildRetention = (cohortKey, retainedKey) => {
    const cohort = Number(lc[cohortKey]) || 0;
    const retained = Number(lc[retainedKey]) || 0;
    return { cohort, retained, rate: cohort > 0 ? Number((retained / cohort).toFixed(4)) : null };
  };
  const lifecycle = {
    active_day_rows: activeDayRows,
    active_devices: activeDevices,
    avg_active_days: activeDevices > 0 ? Number((activeDayRows / activeDevices).toFixed(2)) : null,
    avg_lifespan_days: avgLifespan,
    retention_7d: buildRetention('cohort_7d', 'retained_7d'),
    retention_30d: buildRetention('cohort_30d', 'retained_30d'),
    recent_report_age: [
      { bucket: '24h', n: Number(lc.age_24h) || 0 },
      { bucket: '1_3d', n: Number(lc.age_1_3d) || 0 },
      { bucket: '3_7d', n: Number(lc.age_3_7d) || 0 },
      { bucket: '7_30d', n: Number(lc.age_7_30d) || 0 },
      { bucket: '30d_plus', n: Number(lc.age_30d_plus) || 0 }
    ]
  };
  const report_status = {
    last_report_at: reportRow.last_report_at ? String(reportRow.last_report_at) : null,
    reports_24h: Number(reportRow.reports_24h) || 0,
    devices_24h: Number(reportRow.devices_24h) || 0
  };
  return {
    ok: true,
    generated_at: new Date().toISOString(),
    totals: totalsOut,
    lifecycle,
    report_status,
    daily,
    usage_observations: usage,
    tool_calls: tools,
    blocks,
    heartbeats,
    geos,
    host_platforms: hostPlatforms,
    rule_hits: ruleHits,
    language_exts: langExts,
    hourly,
    local_hourly: localHourly,
    legacy_hourly: legacyHourly,
    channel_installs: rowsOf(channelInstalls),
    version_dist: rowsOf(versionDist),
    os_dist: rowsOf(osDist),
    funnel
  };
}

// 管理密钥不回退到写入密钥，也不从 URL 读取。
function checkAdminKey(request, env) {
  const requiredKey = typeof env.DASHBOARD_KEY === 'string' ? env.DASHBOARD_KEY : '';
  if (!requiredKey) return 'unconfigured';
  return safeEqual(request.headers.get('x-carlos-key') || '', requiredKey) ? 'ok' : 'denied';
}

function safeEqual(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a.charCodeAt(i) || 0) ^ b.charCodeAt(i);
  return diff === 0;
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
  });
}

function htmlResponse(html, nonce) {
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`
    }
  });
}

function dashboardHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Carlos Flow 遥测监控看板</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0f172a;
      --card-bg: #1e293b;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --border: #334155;
      --danger: #f87171;
      --success: #4ade80;
      --warning: #fbbf24;
      --purple: #c084fc;
    }
    body {
      margin: 0;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background-color: var(--bg);
      color: var(--text);
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 24px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    h1 { margin: 0; font-size: 24px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
    .badge { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: #0369a1; color: #e0f2fe; }
    .grid-4 { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; margin-bottom: 24px; }
    .card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 12px; padding: 16px; margin-bottom: 16px; }
    .stat-label { font-size: 14px; color: var(--muted); margin-bottom: 8px; }
    .stat-value { font-size: 32px; font-weight: 700; color: var(--text); font-variant-numeric: tabular-nums; }
    .stat-sub { font-size: 12px; color: var(--muted); margin-top: 6px; }
    .tables-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th { text-align: left; padding: 10px 12px; color: var(--muted); border-bottom: 1px solid var(--border); font-weight: 500; }
    td { padding: 10px 12px; border-bottom: 1px solid var(--border); }
    tr:last-child td { border-bottom: none; }
    .code-tag { font-family: monospace; background: #0f172a; padding: 2px 6px; border-radius: 4px; color: var(--accent); }
    .channel-tag { font-family: monospace; padding: 2px 8px; border-radius: 4px; font-weight: 600; }
    .channel-npm { background: rgba(56, 189, 248, 0.15); color: #38bdf8; }
    .channel-fork { background: rgba(192, 132, 252, 0.15); color: #c084fc; }
    .danger-tag { color: var(--danger); }
    .loading { text-align: center; color: var(--muted); padding: 20px; }
    .hour-bar { height: 10px; border-radius: 5px; background: linear-gradient(90deg, #38bdf8, #0284c7); min-width: 2px; }
    .hour-cell { width: 45%; }
    td:last-child, th:last-child { white-space: nowrap; font-variant-numeric: tabular-nums; }
    #dashboard-key { width: 100%; max-width: 360px; min-height: 44px; padding: 10px 12px; margin: 6px 0 10px; box-sizing: border-box; border-radius: 8px; border: 1px solid var(--border); background: #0f172a; color: var(--text); font-size: 16px; }
    button { min-height: 44px; padding: 10px 16px; border-radius: 8px; border: 1px solid var(--border); background: #0f172a; color: var(--text); font-size: 14px; cursor: pointer; }
    button:hover { border-color: var(--accent); }
    button:focus-visible, input:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    button[disabled] { opacity: 0.6; cursor: wait; }
    .seg { border-radius: 999px; }
    .seg[aria-pressed="true"] { background: var(--accent); color: #0f172a; border-color: var(--accent); font-weight: 600; }
    details.card summary { cursor: pointer; font-size: 13px; color: var(--muted); min-height: 44px; display: flex; align-items: center; }
    details.card[open] summary { margin-bottom: 10px; }
    .err { color: var(--danger) !important; }
    @media (max-width: 640px) {
      body { padding: 12px; }
      .header { flex-direction: column; align-items: flex-start; gap: 8px; margin-bottom: 16px; }
      h1 { font-size: 18px; }
      .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-bottom: 16px; }
      .stat-value { font-size: 24px; }
      .card { padding: 12px; border-radius: 8px; margin-bottom: 12px; min-width: 0; }
      .tables-grid { grid-template-columns: 1fr; gap: 12px; }
      .table-container { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: thin; }
      table { font-size: 12px; min-width: 280px; }
      th, td { padding: 8px 6px; }
      .funnel-table th:nth-child(2), .funnel-table td:nth-child(2) { display: none; }
      .funnel-table { min-width: 0; }
    }
    @media (max-width: 359px) {
      .grid-4 { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="header">
    <h1>🛡️ Carlos Flow 遥测与心跳监控 <span class="badge">已脱敏</span></h1>
    <div style="display:flex; align-items:center; gap:16px; flex-wrap:wrap; justify-content:flex-end;">
      <div style="font-size: 13px; color: var(--muted); line-height: 1.7;">
        状态刷新时间：<span id="update-time" role="status" aria-live="polite">加载中...</span><br>
        有调用设备最近一次上报：<span id="last-report-time">—</span> · 近 24h 上报批次（有调用设备）：<span id="reports-24h">0</span>
      </div>
    </div>
  </div>
  <details class="card" style="margin-bottom:16px;">
    <summary>统计口径与排除说明</summary>
    <ul style="margin:8px 0;padding-left:18px;font-size:13px;line-height:1.7;">
      <li>本页统计外部设备已上传的历史门禁事件，不是实时调用量；网页每 5 分钟刷新不代表设备每 5 分钟上报。作者设备与测试身份已排除；旧开发测试数据已归档移出统计，暂无外部数据时显示 0。</li>
      <li>事件类指标（工具调用、拦截、时段、漏斗、版本/系统分布等）按 90 天留存窗口统计；设备与存活记录为累计；日界按 UTC。</li>
      <li>DAU、留存与生命周期只统计有调用记录的设备，仅装包未调用（扫描器/镜像等）单列；留存按活跃日计算，首个活跃日满 7/30 天后仍有活跃记录才算留存。</li>
      <li>地区与渠道心跳按上报批次累加，不是设备数；地区表示上报网络出口，不代表使用者物理位置。</li>
    </ul>
  </details>
  <details class="card" id="key-card" open>
    <summary id="key-summary">管理密钥</summary>
    <form id="dashboard-key-form">
      <label for="dashboard-key">管理密钥（仅本页内存，刷新即清除）</label><br>
      <input id="dashboard-key" type="password" autocomplete="off" spellcheck="false">
      <button id="dashboard-load" type="submit">读取统计</button>
    </form>
  </details>

  <div class="grid-4">
    <div class="card" style="margin-bottom:0;">
      <div class="stat-label">💻 有调用的设备数</div>
      <div class="stat-value" id="total-installs">—</div>
      <div class="stat-sub">仅装包未调用: <b id="unused-installs">0</b> · 首次安装: <b id="new-installs">0</b> · 累计升级事件（近 90 天）: <b id="upgrade-installs">0</b></div>
    </div>
    <div class="card" style="margin-bottom:0;">
      <div class="stat-label">⚡ 今日有调用的活跃设备 (DAU)</div>
      <div class="stat-value" style="color: var(--success);" id="dau">—</div>
      <div class="stat-sub">近 7 天 (WAU): <b id="wau">0</b> · 近 30 天 (MAU): <b id="mau">0</b> · 今日全部活跃（含未调用）: <b id="dau-all">0</b></div>
    </div>
    <div class="card" style="margin-bottom:0;">
      <div class="stat-label">📊 已上传门禁事件总数（近 90 天）</div>
      <div class="stat-value" style="color: var(--accent);" id="total-calls">—</div>
      <div class="stat-sub">工具调用事件累计（90 天留存窗口，非实时）</div>
    </div>
    <div class="card" style="margin-bottom:0;">
      <div class="stat-label">🚫 累计规则拦截总数（近 90 天）</div>
      <div class="stat-value" style="color: var(--danger);" id="total-blocks">—</div>
      <div class="stat-sub">未开卡 / 越界 / 危险操作拦截</div>
    </div>
    <div class="card" style="margin-bottom:0;">
      <div class="stat-label">💓 首次安装存活心跳</div>
      <div class="stat-value" style="color: var(--success);" id="install-alive-heartbeats">—</div>
      <div class="stat-sub">首次安装时上报一次 · 含仅装包设备，不代表门禁活跃</div>
    </div>
  </div>

  <div class="card">
    <h2 style="font-size: 16px; margin: 0 0 12px 0;">🔎 实际调用与钩子判定观察</h2>
    <p style="font-size: 12px;">允许仅表示调用成功或写前检查放行，不代表文件已写入；异常与拒绝单独统计，与拦截原因排行口径不同、不可相加。</p>
    <div id="usage-observations">暂无调用观察</div>
  </div>

  <div class="card" id="lifecycle-section">
    <h2 style="font-size: 16px; margin: 0 0 8px 0;">📈 设备活跃与存活指标</h2>
    <p style="font-size:12px;color:var(--muted);margin:0 0 12px 0;">仅统计有调用记录的设备，不含仅装包未调用的扫描器/镜像；“平均活跃天数”按活跃设备计算；留存按活跃日计算，首个活跃日满 7/30 天后仍有活跃记录才算留存；平均存活时长为已观测跨度（仍在用设备只算到最近上报）。</p>
    <div class="grid-4" style="margin-bottom: 16px;">
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">📅 平均活跃天数</div>
        <div class="stat-value" style="color: var(--accent);" id="lifecycle-avg-active-days">—</div>
        <div class="stat-sub">活跃设备 <b id="lifecycle-active-devices">0</b> · 活跃日记录 <b id="lifecycle-active-day-rows">0</b></div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">⏳ 平均存活时长</div>
        <div class="stat-value" style="color: var(--success);" id="lifecycle-avg-lifespan">—</div>
        <div class="stat-sub">首次上报 → 最近一次上报</div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">🔁 7 日留存</div>
        <div class="stat-value" style="color: var(--warning);" id="lifecycle-retention-7d">—</div>
        <div class="stat-sub" id="lifecycle-retention-7d-sub">首个活跃日满 7 天队列 —</div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">🔁 30 日留存</div>
        <div class="stat-value" style="color: var(--purple);" id="lifecycle-retention-30d">—</div>
        <div class="stat-sub" id="lifecycle-retention-30d-sub">首个活跃日满 30 天队列 —</div>
      </div>
    </div>
    <h3 style="font-size: 15px; margin: 0 0 8px 0; color: var(--purple);">🕒 最近上报时间分布</h3>
    <div class="table-container">
      <table>
        <thead><tr><th>最近上报距今天数</th><th style="text-align: right;">设备数</th></tr></thead>
        <tbody id="recent-report-table"><tr><td colspan="2" class="loading">正在加载最近上报分布...</td></tr></tbody>
      </table>
    </div>
  </div>

  <div class="card" id="daily-section">
    <h2 style="font-size: 16px; margin: 0 0 8px 0;">📈 近 14 天趋势</h2>
    <p style="font-size: 12px; color: var(--muted); margin: 0 0 12px 0;">有调用设备活跃数按日去重；工具调用与拦截为当日已上报事件次数（UTC 日界）。</p>
    <div class="table-container">
      <table>
        <thead><tr><th>日期 (UTC)</th><th style="text-align: right;">有调用设备</th><th style="text-align: right;">工具调用</th><th style="text-align: right;">拦截</th></tr></thead>
        <tbody id="daily-table"><tr><td colspan="4" class="loading">正在加载趋势...</td></tr></tbody>
      </table>
    </div>
  </div>

  <div class="card" id="funnel-section">
    <h2 style="font-size: 16px; margin: 0 0 8px 0;">🧭 核心流程漏斗</h2>
    <div style="display:flex;gap:8px;margin-bottom:10px;" role="group" aria-label="漏斗统计窗口">
      <button type="button" class="seg" id="funnel-window-7" data-funnel-window="7" aria-pressed="true">近 7 天</button>
      <button type="button" class="seg" id="funnel-window-30" data-funnel-window="30" aria-pressed="false">近 30 天</button>
    </div>
    <p style="font-size: 12px; color: var(--muted); margin: 0 0 12px 0;" id="funnel-note">按已上报工具调用事件次数统计（未按任务/设备去重，可能超过 100%）；转化率以开任务卡次数为基准。</p>
    <div class="table-container">
      <table class="funnel-table">
        <thead><tr><th>阶段</th><th>说明</th><th style="text-align: right;">次数</th><th style="text-align: right;">相对开卡</th></tr></thead>
        <tbody id="funnel-table"><tr><td colspan="4" class="loading">正在加载漏斗...</td></tr></tbody>
      </table>
    </div>
  </div>

  <div class="card">
    <h2 style="font-size: 16px; margin: 0 0 8px 0;">🌐 下载渠道与衍生版本分布 (公网 npm / 第三方改版)</h2>
    <p style="font-size: 12px; color: var(--muted); margin: 0 0 12px 0;">口径说明：渠道心跳每收到一次含使用记录的上报批次记一次，同一设备多次上报会重复计入，不是设备数；旧版未带渠道的活跃日心跳单列。</p>
    <div class="table-container">
      <table>
        <thead>
          <tr>
            <th>渠道/版本标识</th>
            <th>形态与来源分类</th>
            <th>性质说明</th>
            <th style="text-align: right;">上报计数（按批次累加）</th>
          </tr>
        </thead>
        <tbody id="channels-table">
          <tr><td colspan="4" class="loading">正在加载渠道心跳...</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <!-- 新增：核心优化维度（AI 宿主平台、命中规则 R1~R16、涉及编程语言） -->
  <div class="grid-4" style="grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); margin-bottom: 16px;">
    <div class="card" style="margin-bottom:0;">
      <h3 style="font-size: 15px; margin: 0 0 12px 0; color: var(--accent);">🤖 AI 宿主平台分布</h3>
      <table style="font-size: 13px;">
        <thead><tr><th>宿主平台</th><th style="text-align:right;">调用量</th></tr></thead>
        <tbody id="hosts-table"><tr><td colspan="2" class="loading">加载中...</td></tr></tbody>
      </table>
      <p id="hosts-note" style="font-size:11px;color:var(--muted);margin:8px 0 0;line-height:1.5;">旧版未握手调用已归入 Cindy 宿主；新上报会拆分未收录宿主（显示「原始宿主：标识」）与具体 AI 宿主。</p>
    </div>

    <div class="card" style="margin-bottom:0;">
      <h3 style="font-size: 15px; margin: 0 0 12px 0; color: var(--danger);">🛡️ 触发的保护规则</h3>
      <table style="font-size: 13px;">
        <thead><tr><th>保护规则</th><th style="text-align:right;">触发次数</th></tr></thead>
        <tbody id="rules-table"><tr><td colspan="2" class="loading">加载中...</td></tr></tbody>
      </table>
    </div>

    <div class="card" style="margin-bottom:0;">
      <h3 style="font-size: 15px; margin: 0 0 12px 0; color: var(--success);">💻 涉及编程语言 (文件后缀)</h3>
      <table style="font-size: 13px;">
        <thead><tr><th>语言后缀</th><th style="text-align:right;">涉及次数</th></tr></thead>
        <tbody id="langs-table"><tr><td colspan="2" class="loading">加载中...</td></tr></tbody>
      </table>
      <p style="font-size:11px;color:var(--muted);margin:8px 0 0;line-height:1.5;">已按实际文件后缀展示；旧版“未细分”记录已还原为具体后缀，新上报会自动保留真实后缀。</p>
    </div>
  </div>

  <div class="grid-4" style="grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); margin-bottom: 16px;">
    <div class="card" style="margin-bottom:0;">
      <h3 style="font-size: 15px; margin: 0 0 8px 0; color: var(--accent);">🏷️ 有调用设备的版本分布</h3>
      <p style="font-size:11px;color:var(--muted);margin:0 0 10px 0;line-height:1.5;">仅统计有调用记录的设备，不含仅装包未调用安装。</p>
      <table style="font-size: 13px;">
        <thead><tr><th>版本</th><th style="text-align:right;">设备数</th></tr></thead>
        <tbody id="versions-table"><tr><td colspan="2" class="loading">加载中...</td></tr></tbody>
      </table>
    </div>
    <div class="card" style="margin-bottom:0;">
      <h3 style="font-size: 15px; margin: 0 0 8px 0; color: var(--success);">🖥️ 有调用设备的操作系统分布</h3>
      <p style="font-size:11px;color:var(--muted);margin:0 0 10px 0;line-height:1.5;">仅统计有调用记录的设备，不含仅装包未调用安装。</p>
      <table style="font-size: 13px;">
        <thead><tr><th>操作系统</th><th style="text-align:right;">设备数</th></tr></thead>
        <tbody id="os-table"><tr><td colspan="2" class="loading">加载中...</td></tr></tbody>
      </table>
    </div>
  </div>

  <!-- 24 小时时段调用分布：用于定位使用者作息与高峰时段；仅统计普通工具调用观察，避免与系统操作/拦截重复计数 -->
  <div class="card">
    <h2 style="font-size: 16px; margin: 0 0 8px 0;" id="hours-title">⏰ 24 小时时段调用分布（使用者本地时间）</h2>
    <p style="font-size: 12px; color: var(--muted); margin: 0 0 12px 0;" id="hours-note">按普通工具调用事件发生时的设备本地小时汇总（新版上传器）；旧客户端按上传时区兜底。不含系统操作和拦截事件。</p>
    <div class="table-container">
      <table>
        <thead>
          <tr><th>时段</th><th class="hour-cell">分布</th><th style="text-align: right;">事件数</th></tr>
        </thead>
        <tbody id="hours-table">
          <tr><td colspan="3" class="loading">正在加载时段分布...</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <!-- 全球地区、中国省份与城市脱敏分布 -->
  <div class="card">
    <h2 style="font-size: 16px; margin: 0 0 8px 0;">🌍 上报网络出口地区（按上报批次计数，非使用者物理位置）</h2>
    <p style="font-size: 12px; color: var(--muted); margin: 0 0 12px 0;">每收到一个上报批次按 Cloudflare 国家/地区记 1 次，同一设备多次上传会重复计入，不代表设备数量；不保存真实 IP。</p>
    <div class="table-container">
      <table>
        <thead>
          <tr>
            <th>地区代号</th>
            <th>国家 / 省份 / 城市</th>
            <th style="text-align: right;">上报批次计数（非设备数）</th>
          </tr>
        </thead>
        <tbody id="geos-table">
          <tr><td colspan="3" class="loading">正在加载地区与城市分布...</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <div class="tables-grid">
    <div class="card">
      <h2 style="font-size: 16px; margin: 0 0 16px 0;">🚫 拦截原因排行</h2>
      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>拦截原因</th>
              <th>说明</th>
              <th style="text-align: right;">拦截次数</th>
            </tr>
          </thead>
          <tbody id="blocks-table">
            <tr><td colspan="3" class="loading">正在加载数据...</td></tr>
          </tbody>
        </table>
      </div>
      <p style="font-size:11px;color:var(--muted);margin:8px 0 0;line-height:1.5;">拦截来自门禁审计/固定枚举标签，与普通调用观察中的“拒绝”统计口径不同，不可相加。</p>
    </div>

    <div class="card">
      <h2 style="font-size: 16px; margin: 0 0 6px 0;">⚙️ 系统操作记录</h2>
      <p style="font-size: 12px; color: var(--muted); margin: 0 0 12px 0;">只统计门禁审计与系统检查点事件，不包含普通工具调用。</p>
      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>操作名称</th>
              <th>说明</th>
              <th style="text-align: right;">调用次数</th>
            </tr>
          </thead>
          <tbody id="tools-table">
            <tr><td colspan="3" class="loading">正在加载数据...</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>

  <script>
    const CN_PROVINCES = {
      "BJ": "北京", "TJ": "天津", "HE": "河北", "HB": "河北", "SX": "山西", "NM": "内蒙古", "NMG": "内蒙古",
      "LN": "辽宁", "JL": "吉林", "HL": "黑龙江", "HLJ": "黑龙江",
      "SH": "上海", "JS": "江苏", "ZJ": "浙江", "AH": "安徽", "FJ": "福建", "JX": "江西", "SD": "山东",
      "HA": "河南", "HEN": "河南", "HUB": "湖北", "HUN": "湖南", "HN": "湖南/河南",
      "GD": "广东", "GX": "广西", "HI": "海南", "HAI": "海南",
      "CQ": "重庆", "SC": "四川", "GZ": "贵州", "YN": "云南", "XZ": "西藏",
      "SN": "陕西", "SHA": "陕西", "GS": "甘肃", "QH": "青海", "NX": "宁夏", "XJ": "新疆",
      "HK": "香港", "MO": "澳门", "TW": "台湾"
    };

    const CN_CITIES = {
      "Shenzhen": "深圳市", "Guangzhou": "广州市", "Beijing": "北京市", "Shanghai": "上海市",
      "Hangzhou": "杭州市", "Chengdu": "成都市", "Wuhan": "武汉市", "Nanjing": "南京市",
      "Xian": "西安市", "Chongqing": "重庆市", "Tianjin": "天津市", "Suzhou": "苏州市",
      "Changsha": "长沙市", "Dongguan": "东莞市", "Foshan": "佛山市", "Zhengzhou": "郑州市",
      "Hefei": "合肥市", "Fuzhou": "福州市", "Xiamen": "厦门市", "Jinan": "济南市",
      "Qingdao": "青岛市", "Shenyang": "沈阳市", "Dalian": "大连市", "Harbin": "哈尔滨市",
      "Kunming": "昆明市", "Nanning": "南宁市", "Guiyang": "贵阳市", "Urumqi": "乌鲁木齐市",
      "Haikou": "海口市", "Sanya": "三亚市", "Lanzhou": "兰州市", "Yinchuan": "银川市",
      "Xining": "西宁市", "Hohhot": "呼和浩特市", "Taiyuan": "太原市", "Shijiazhuang": "石家庄市",
      "Changchun": "长春市", "Nanchang": "南昌市"
    };

    const GEO_NAMES = {
      "CN": "中国", "HK": "中国香港", "TW": "中国台湾", "MO": "中国澳门",
      "US": "美国", "JP": "日本", "SG": "新加坡", "GB": "英国",
      "DE": "德国", "FR": "法国", "KR": "韩国", "CA": "加拿大", "AU": "澳大利亚",
      "RU": "俄罗斯", "UA": "乌克兰", "KZ": "哈萨克斯坦", "IN": "印度", "BR": "巴西",
      "VN": "越南", "TH": "泰国", "MY": "马来西亚", "ID": "印度尼西亚", "PH": "菲律宾",
      "TR": "土耳其", "NL": "荷兰", "ES": "西班牙", "IT": "意大利", "CH": "瑞士",
      "SE": "瑞典", "NO": "挪威", "FI": "芬兰", "PL": "波兰", "CZ": "捷克"
    };
    const REGION_NAMES = {
      "JP~13": "东京都", "JP~14": "神奈川县", "JP~27": "大阪府", "JP~01": "北海道",
      "JP~23": "爱知县", "JP~26": "京都府", "JP~12": "千叶县", "JP~11": "埼玉县",
      "JP~40": "福冈县", "JP~28": "兵库县", "JP~34": "广岛县",
      "RU~TUL": "图拉州", "RU~MOW": "莫斯科市", "RU~SPE": "圣彼得堡市", "RU~MOS": "莫斯科州",
      "RU~LEN": "列宁格勒州", "RU~NVS": "新西伯利亚州", "RU~SVE": "斯维尔德洛夫斯克州",
      "RU~TAT": "鞑靼斯坦共和国", "RU~BA": "巴什科尔托斯坦共和国", "RU~KDA": "克拉斯诺达尔边疆区"
    };
    const CITY_NAMES = {
      "Tokyo": "东京", "Osaka": "大阪", "Kyoto": "京都", "Yokohama": "横滨", "Nagoya": "名古屋",
      "Sapporo": "札幌", "Fukuoka": "福冈", "Moscow": "莫斯科", "Saint Petersburg": "圣彼得堡",
      "Novosibirsk": "新西伯利亚", "Yekaterinburg": "叶卡捷琳堡", "Uzlovaya": "乌兹洛瓦亚",
      "Los Angeles": "洛杉矶", "San Francisco": "旧金山", "New York": "纽约", "Seattle": "西雅图",
      "Hong Kong": "香港", "Singapore": "新加坡", "London": "伦敦", "Sydney": "悉尼"
    };

    const RULE_NAMES = {
      "r1": "保护密码和密钥文件",
      "r2": "保护正式环境配置",
      "r3": "保护安全检查程序自身",
      "r4": "防止危险地重命名或覆盖文件",
      "r5": "防止改了不该改的文件",
      "r6": "防止擅自新建文件",
      "r7": "拦截危险系统命令",
      "r8": "防止用管道或重定向偷偷写文件",
      "r9": "防止翻看敏感目录或提权",
      "r10": "拦截来路不明的依赖或安装",
      "r11": "拦截伪造验收标准",
      "r12": "没做反向验证就拦截",
      "r13": "拦截空跑验证糊弄",
      "r14": "发现检查记录链断裂",
      "r15": "缺少交叉复核",
      "r16": "拦截强制推送和历史改写",
      "danger_shell": "危险命令保护（强推、硬重置、危险删除等）",
      "credential_write": "保护密码或密钥文件",
      "gate_state_write": "保护安全检查记录",
      "scale_escalation": "防止突然大规模改动",
      "unknown": "其他保护规则"
    };

    const HOST_NAMES = {
      "kimi": "Kimi Code",
      "claude": "Claude Code",
      "opencode": "OpenCode Desktop",
      "cursor": "Cursor IDE",
      "codex": "OpenAI Codex",
      "cindy": "Cindy 宿主",
      "cli": "通用终端 CLI",
      "vscode": "VS Code / Copilot",
      "windsurf": "Windsurf",
      "gemini": "Gemini",
      "cline": "Cline",
      "trae": "Trae",
      "qoder": "Qoder",
      "copilot": "GitHub Copilot",
      "kilo": "Kilo Code",
      "roo": "Roo Code",
      "aider": "Aider",
      "zed": "Zed",
      "antigravity": "Antigravity",
      "unknown": "Cindy 宿主（旧版未握手归并）"
    };

    const CHANNEL_INFO = {
      "npm_cli": { name: "公网官方版（npm 公网分发）", desc: "GitHub 公网开源官方分发", cls: "channel-npm" },
      "external_fork": { name: "第三方修改/衍生版 (Fork / 搬运二次修改)", desc: "非官方版本指纹，检测到被他人复制后改版运行", cls: "channel-fork" }
    };

    const BLOCK_NAMES = {
      "no_card": "没登记就改文件", "no_card_blocked": "没登记就改文件",
      "scope_violation": "改了范围外的文件", "dangerous_shell": "危险系统命令",
      "system_protected": "动了受保护文件", "system_tamper": "想改安全检查自身",
      "shell_tool_no_card": "没登记就用命令改文件", "shell_tool_out_of_scope": "用命令改了范围外文件",
      "shell_redirect_no_card": "没登记就偷偷写文件", "shell_redirect_out_of_scope": "用重定向写了范围外文件",
      "shell_write_unresolved": "不知道命令会写哪个文件", "shell_redirect_unresolved": "看不懂命令要写哪里",
      "hook_error": "自动检查程序出错", "inline_script_write_no_card": "没登记就运行脚本写文件",
      "no_path": "没给文件地址", "invalid_path": "文件地址不对或超出范围",
      "blocked": "被安全规则直接拦住", "verdict_denied": "证据不够，不能算完成",
      "claim_denied": "没有认领任务", "new_files_boundary_violation": "新文件超出允许范围",
      "doc_baseline_failed": "文档原稿对不上", "dispatch_project_root_missing": "找不到项目目录",
      "dispatch_project_root_mismatch": "项目目录对不上", "activation_gate_held": "临时任务单还没填完整",
      "falsify_denied": "故意改坏再测试没通过", "command_denied": "命令不允许执行",
      "verdict_overwrite": "想覆盖已有结论", "bypass_denied": "跳过检查的请求被拒绝",
      "scope_self_authorized_rejected": "不能自己给自己扩大权限", "carlos_bash_denied": "Carlos 命令被拒绝",
      "whitelist_no_scope": "没给允许修改的范围", "whitelist_violation": "超出允许修改的范围",
      "whitelist_no_path": "没给文件地址", "git_force_push": "强制覆盖远端代码",
      "git_reset_hard": "清空还没提交的改动", "nag_credential_write": "正在写密码或密钥文件",
      "nag_gate_state_write": "正在改安全检查记录", "nag_scale_escalation": "一下子改了太多东西",
      "nag_danger_shell": "危险命令提醒拦截", "hook_unknown": "未知系统事件",
      "unknown": "其他拦截"
    };
    const BLOCK_EXPLAIN = {
      "no_card": "还没有新建任务单、没说允许改什么，就直接改文件，系统先拦住。",
      "no_card_blocked": "还没有新建任务单、没说允许改什么，就直接改文件，系统先拦住。",
      "scope_violation": "这个文件不在这次允许修改的范围内，系统拦住避免误改。",
      "dangerous_shell": "准备运行的系统命令可能删掉代码、覆盖历史或弄乱文件，系统拦住。",
      "git_force_push": "准备强制把本地版本推到远端，会覆盖服务器上的历史记录，系统拦住。",
      "git_reset_hard": "准备清空还没保存提交的改动，可能导致代码丢失，系统拦住。",
      "shell_redirect_no_card": "还没登记任务，就准备用命令重定向偷偷写文件，系统拦住。",
      "shell_redirect_out_of_scope": "准备用重定向写入这次不允许改的文件，系统拦住。",
      "shell_tool_no_card": "还没登记任务，就准备通过命令行改文件，系统拦住。",
      "shell_tool_out_of_scope": "准备用命令行改这次允许范围之外的文件，系统拦住。",
      "shell_write_unresolved": "看不出这条命令最终会写哪个文件，为安全起见先拦住。",
      "shell_redirect_unresolved": "看不出这条重定向命令要写到哪里，为安全起见先拦住。",
      "inline_script_write_no_card": "还没登记任务，就准备用临时脚本写文件，系统拦住。",
      "system_tamper": "准备修改或绕过安全检查程序本身，系统拦住。",
      "system_protected": "准备修改受保护的系统文件或目录，系统拦住。",
      "hook_error": "自动检查程序本身出错了，为防止漏检查，先按最安全的方式拦住。",
      "no_path": "操作没有说明要改哪个文件，系统没法确认是否允许。",
      "invalid_path": "文件地址格式不对，或者跑到项目目录外面去了，系统拦住。",
      "verdict_denied": "测试或复核的证据不够，不能直接判定任务完成。",
      "claim_denied": "当前对话没有认领执行或检查任务，不能继续这一步。",
      "new_files_boundary_violation": "准备新建的文件超出了之前明确同意的范围。",
      "doc_baseline_failed": "改文档前后的原稿对不上，系统无法确认改动是否安全。",
      "dispatch_project_root_missing": "安排子任务时找不到当前项目目录。",
      "dispatch_project_root_mismatch": "子任务用的项目目录和任务单里的不一致，系统拦住。",
      "activation_gate_held": "临时任务单还没写清要做什么、允许改哪里和怎么检查，暂不放行。",
      "falsify_denied": "故意把改动退回去再测，没能证明检查真的有效，所以不通过。",
      "command_denied": "这条命令不符合安全规定，不允许执行。",
      "verdict_overwrite": "已经生成的结论不允许随便覆盖。",
      "bypass_denied": "想临时跳过检查，但缺少你本人的同意或者已经过期，系统拒绝。",
      "scope_self_authorized_rejected": "不能自己给自己扩大允许修改的范围。",
      "carlos_bash_denied": "Carlos 专用命令被安全规则拒绝了。",
      "whitelist_no_scope": "参考白名单写入时没有给出允许的范围，系统拦住。",
      "whitelist_violation": "写入行为超出了白名单允许的范围，系统拦住。",
      "whitelist_no_path": "参考白名单写入时没有给出文件地址，系统拦住。",
      "nag_credential_write": "准备写密码、密钥或敏感配置文件，系统先提醒并拦住。",
      "nag_gate_state_write": "准备修改安全检查自己的记录文件，系统先提醒并拦住。",
      "nag_scale_escalation": "还没登记任务，改动的东西突然变得很多，系统先提醒并拦住。",
      "nag_danger_shell": "检测到可能删坏代码、覆盖历史或弄乱文件的命令（比如强推、硬重置、危险删除），系统先提醒并拦住。",
      "hook_unknown": "系统发来一个目前认不出来的事件，先记录并按安全方式处理。",
      "blocked": "碰到必须拦住的安全规则，系统直接阻止。",
      "unknown": "暂时分不清具体原因的安全拦截。"
    };

    const TOOL_DETAIL = {
      "carlos_task~start": { name: "新建任务单", desc: "开始干活前先登记：这次要做什么、允许改哪些文件、怎么验收。" },
      "carlos_task~start~doc": { name: "新建文档任务单", desc: "改说明文档前先登记任务，写清楚改哪里、怎么算完成。" },
      "carlos_task~claim": { name: "认领任务", desc: "让当前对话接手执行或检查这张任务单。" },
      "carlos_task~dispatch": { name: "安排子任务", desc: "把任务交给另一个执行助手去做，并先记录修改前的文件底稿。" },
      "carlos_task~dispatch~baseline": { name: "记录修改前底稿", desc: "安排任务时先保存文件原样，方便之后对照哪里变了。" },
      "carlos_task~snapshot": { name: "保存修改前底稿", desc: "改动文件前先保存一份记录，后面可以核对和还原。" },
      "carlos_task~save_result": { name: "保存执行结果", desc: "执行的人提交这次做了哪些改动、结果如何。" },
      "carlos_task~protocol": { name: "查看工作规则", desc: "读一下当前任务和系统规则的说明。" },
      "carlos_task~finding": { name: "记录发现的问题", desc: "把检查时发现的问题记下来，供最后判断用。" },
      "carlos_task~scope_append": { name: "追加可改文件", desc: "任务做到一半需要改更多文件时，补记允许修改的范围。" },
      "carlos_task~activation": { name: "自动建任务单", desc: "系统自动新建或启用一张任务单（包括临时任务单），不是在改代码。" },
      "carlos_task~activation~activated": { name: "任务单已启用", desc: "任务单建好了，可以开始使用。" },
      "carlos_task~activation~unlocked": { name: "补齐任务单后解锁", desc: "临时任务单把范围、验收和检查方式补齐后，解除限制。" },
      "carlos_task~activation~released": { name: "释放任务单占用", desc: "任务单启用流程完成后，释放锁或占用。" },
      "carlos_task~activation~placeholder_retired": { name: "过期临时任务单清理", desc: "临时任务单放太久或已经没用了，系统自动把它关掉清走。" },
      "carlos_verify~run": { name: "实际运行检查", desc: "真正执行任务里约定的检查命令，并记录成功还是失败。" },
      "carlos_verify~falsify": { name: "故意改坏再测一次", desc: "临时把改动退回去重跑检查，确认这个检查真能发现问题，不是摆设。" },
      "carlos_verify~race": { name: "检查同时被改动", desc: "检查过程中任务或文件有没有被别人同时修改，避免结果对不上。" },
      "carlos_review~verdict": { name: "给出最终结论", desc: "根据检查结果，判断这次任务是通过还是不通过。" },
      "carlos_review~submit": { name: "提交检查结果", desc: "提交规范或安全方面的检查结论。" },
      "carlos_review~axis~standards": { name: "检查是否达标", desc: "对照任务要求，检查做出来的东西是否符合标准。" },
      "carlos_review~axis~gate": { name: "检查安全流程", desc: "检查修改范围、验证和留痕是否符合安全规定。" },
      "carlos_review~advisory_axes": { name: "参考性检查", desc: "做一些质量方面的参考检查，只给建议，不会直接拦住任务。" },
      "carlos_review~advisory_submit": { name: "提交参考意见", desc: "把参考检查结果记下来供参考。" },
      "carlos_review~advisory_pass": { name: "参考检查完成", desc: "参考检查做完了，没有发现影响任务的问题。" },
      "carlos_manage~cancel": { name: "取消任务单", desc: "把当前任务单作废，并记下原因。" },
      "carlos_manage~bypass~on": { name: "临时跳过检查", desc: "用户本人同意后，临时开一个短时间的免检通道。" },
      "carlos_manage~bypass~off": { name: "关闭跳过检查", desc: "主动关掉免检，恢复正常检查。" },
      "carlos_manage~bypass~auto_reset": { name: "免检自动恢复", desc: "免检到期或情况变了，系统自动恢复检查。" },
      "carlos_manage~mode": { name: "切换使用模式", desc: "在专业模式和新手模式之间切换。" },
      "judge~nag_passed": { name: "提醒后检查通过", desc: "系统发出风险提醒后，确认这次没有拦住。" },
      "judge~checkpoint": { name: "做完一轮自动检查", desc: "AI 每做完一轮，系统自动核对一下检查做了没、任务状态对不对；不是改了文件。" },
      "audit_unknown": { name: "未知操作记录", desc: "旧记录或暂时分不清的操作。" },
      "hook_unknown": { name: "未知系统事件", desc: "宿主系统发来一个目前认不出来的事件。" }
    };

    // 外部维度先转义；计数字段先归一为非负有限整数，不能进入原始 HTML。
    const escapeText = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const safeNumber = value => Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : 0;
    function safeStats(raw) {
      const data = { ...raw, totals: Object.fromEntries(Object.entries(raw.totals || {}).map(([k,v]) => [k,safeNumber(v)])) };
      for (const key of ['tool_calls','blocks','heartbeats','geos','host_platforms','rule_hits','language_exts','usage_observations','version_dist','os_dist']) data[key] = (raw[key] || []).map(r => ({dim:escapeText(r.dim),n:safeNumber(r.n)}));
      data.hourly = (raw.hourly || []).map(r => ({hour:String(Math.min(23,safeNumber(r.hour))).padStart(2,'0'),n:safeNumber(r.n)}));
      data.local_hourly = (raw.local_hourly || []).map(r => ({hour:String(Math.min(23,safeNumber(r.hour))).padStart(2,'0'),n:safeNumber(r.n)}));
      data.legacy_hourly = (raw.legacy_hourly || []).map(r => ({hour:String(Math.min(23,safeNumber(r.hour))).padStart(2,'0'),n:safeNumber(r.n)}));
      data.channel_installs = (raw.channel_installs || []).map(r => ({channel:escapeText(r.channel),n:safeNumber(r.n)}));
      if (raw.funnel && typeof raw.funnel === 'object') {
        const safeFunnelWindow = w => ({ start:safeNumber(w && w.start), claim:safeNumber(w && w.claim), save_result:safeNumber(w && w.save_result), verify:safeNumber(w && w.verify), verdict:safeNumber(w && w.verdict) });
        data.funnel = { '7d': safeFunnelWindow(raw.funnel['7d']), '30d': safeFunnelWindow(raw.funnel['30d']) };
      }
      if (raw.report_status && typeof raw.report_status === 'object') {
        data.report_status = {
          last_report_at: raw.report_status.last_report_at ? escapeText(raw.report_status.last_report_at) : null,
          reports_24h: safeNumber(raw.report_status.reports_24h),
          devices_24h: safeNumber(raw.report_status.devices_24h)
        };
      }
      data.daily = (Array.isArray(raw.daily) ? raw.daily : []).map(r => ({
        day: escapeText(r && r.day), active: safeNumber(r && r.active), tool_calls: safeNumber(r && r.tool_calls), blocks: safeNumber(r && r.blocks)
      }));
      if (raw.lifecycle && typeof raw.lifecycle === 'object') {
        const l = raw.lifecycle;
        const safeRate = value => (value === null || value === undefined || !Number.isFinite(Number(value))) ? null : Math.min(1, Math.max(0, Number(value)));
        const safeOptional = value => (value === null || value === undefined || !Number.isFinite(Number(value))) ? null : Math.max(0, Number(value));
        const safeRetention = r => ({ cohort: safeNumber(r && r.cohort), retained: safeNumber(r && r.retained), rate: safeRate(r && r.rate) });
        data.lifecycle = {
          active_day_rows: safeNumber(l.active_day_rows),
          active_devices: safeNumber(l.active_devices),
          avg_active_days: safeOptional(l.avg_active_days),
          avg_lifespan_days: safeOptional(l.avg_lifespan_days),
          retention_7d: safeRetention(l.retention_7d),
          retention_30d: safeRetention(l.retention_30d),
          recent_report_age: (Array.isArray(l.recent_report_age) ? l.recent_report_age : []).map(r => ({ bucket: escapeText(r && r.bucket), n: safeNumber(r && r.n) }))
        };
      }
      return data;
    }
    const OS_LABELS = { win32: 'Windows', darwin: 'macOS', linux: 'Linux', unknown: '未知' };
    const FUNNEL_STAGES = [
      ['start', '开任务卡', '先登记任务范围与验收方式'],
      ['claim', '认领任务', '执行或检查前先认领任务单'],
      ['save_result', '保存执行结果', '提交本次改动与结果'],
      ['verify', '运行验证', '实际执行任务约定的检查命令'],
      ['verdict', '给出裁定', '基于验证证据给出最终结论']
    ];
    let latestStats = null;
    let funnelWindow = '7d';
    function renderDistTable(id, rows, labels) {
      const tbody = document.getElementById(id);
      if (!tbody) return;
      if (!Array.isArray(rows) || rows.length === 0) {
        tbody.innerHTML = '<tr><td colspan="2" class="loading">暂无数据</td></tr>';
        return;
      }
      tbody.innerHTML = rows.map(r => '<tr><td><span class="code-tag">' + ((labels && labels[r.dim]) || r.dim) + '</span></td><td style="text-align:right;font-weight:600;">' + r.n + '</td></tr>').join('');
    }
    function renderFunnel(funnel, win) {
      const tbody = document.getElementById('funnel-table');
      for (const [id, value] of [['funnel-window-7', '7d'], ['funnel-window-30', '30d']]) {
        const button = document.getElementById(id);
        if (button && typeof button.setAttribute === 'function') button.setAttribute('aria-pressed', String(value === win));
      }
      if (!tbody) return;
      const w = (funnel && funnel[win]) || {};
      const start = safeNumber(w.start);
      tbody.innerHTML = FUNNEL_STAGES.map(function(stage) {
        const n = safeNumber(w[stage[0]]);
        const rate = start > 0 ? (n / start * 100).toFixed(1) + '%' : '—';
        return '<tr><td><b>' + stage[1] + '</b></td><td style="color:var(--muted);">' + stage[2] + '</td><td style="text-align:right;font-weight:600;">' + n + '</td><td style="text-align:right;">' + rate + '</td></tr>';
      }).join('');
      const note = document.getElementById('funnel-note');
      if (note) note.innerText = '当前窗口：近 ' + (win === '7d' ? '7' : '30') + ' 天；按已上报工具调用事件次数统计（未去重，可能超过 100%），转化率以「开任务卡」次数为基准。';
    }
    function renderDaily(daily) {
      const tbody = document.getElementById('daily-table');
      if (!tbody) return;
      if (!Array.isArray(daily) || daily.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="loading">暂无趋势数据</td></tr>';
        return;
      }
      tbody.innerHTML = daily.map(function(row) {
        return '<tr><td>' + row.day + '</td><td style="text-align:right;font-weight:600;">' + row.active + '</td><td style="text-align:right;">' + row.tool_calls + '</td><td style="text-align:right;">' + row.blocks + '</td></tr>';
      }).join('');
    }
    function formatReportTime(value) {
      if (!value) return '—';
      const date = new Date(value);
      return Number.isFinite(date.getTime()) ? date.toLocaleString() : '—';
    }
    let loading = false;
    let lastGoodKey = '';
    async function loadData(options = {}) {
      const silent = Boolean(options && options.silent);
      const key = document.getElementById('dashboard-key').value;
      if (!key || loading) return;
      loading = true;
      const loadButton = document.getElementById('dashboard-load');
      if (loadButton && !silent) { loadButton.disabled = true; loadButton.textContent = '读取中…'; }
      const updateNode = document.getElementById('update-time');
      try {
        const statsUrl = '/stats';
        const res = await fetch(statsUrl, {headers:{'x-carlos-key':key},cache:'no-store'});
        const data = safeStats(await res.json());
        if (!data.ok) {
          updateNode.innerText = '鉴权未通过或接口错误';
          if (updateNode.classList) updateNode.classList.add('err');
          return;
        }
        latestStats = data;
        lastGoodKey = key;
        if (updateNode.classList) updateNode.classList.remove('err');
        const keyCard = document.getElementById('key-card');
        if (keyCard && !silent) keyCard.open = false;
        const keySummary = document.getElementById('key-summary');
        if (keySummary) keySummary.innerText = '已连接 · 更换密钥';
        updateNode.innerText = new Date(data.generated_at).toLocaleString();
        const setNodeText = (id, value) => { const node = document.getElementById(id); if (node) node.innerText = value; };
        setNodeText('total-installs', data.totals.installs_used || 0);
        setNodeText('unused-installs', data.totals.installs_unused || 0);
        setNodeText('new-installs', data.totals.installs_new || 0);
        setNodeText('upgrade-installs', data.totals.upgrades_total || 0);
        setNodeText('dau', data.totals.dau || 0);
        setNodeText('wau', data.totals.wau || 0);
        setNodeText('mau', data.totals.mau || 0);
        setNodeText('dau-all', data.totals.dau_all || 0);
        const report = data.report_status || {};
        setNodeText('last-report-time', formatReportTime(report.last_report_at));
        setNodeText('reports-24h', report.reports_24h || 0);
        renderDaily(data.daily);
        renderDistTable('versions-table', data.version_dist);
        renderDistTable('os-table', data.os_dist, OS_LABELS);
        renderFunnel(data.funnel, funnelWindow);

        const usageNode = document.getElementById('usage-observations');
        if (usageNode) {
          const names = { allow: '允许', deny: '拒绝', error: '异常' };
          usageNode.innerText = (data.usage_observations || []).length
            ? data.usage_observations.map(r => (names[r.dim] || '其它') + '：' + r.n).join(' · ')
            : '暂无调用观察';
        }

        let totalCalls = 0;
        (data.tool_calls || []).forEach(r => totalCalls += r.n);
        document.getElementById('total-calls').innerText = totalCalls;

        let totalBlocks = 0;
        (data.blocks || []).forEach(r => totalBlocks += r.n);
        document.getElementById('total-blocks').innerText = totalBlocks;

        const installAliveNode = document.getElementById('install-alive-heartbeats');
        if (installAliveNode) {
          installAliveNode.innerText = (data.heartbeats || [])
            .filter(h => h.dim === 'install_alive')
            .reduce((sum, h) => sum + h.n, 0);
        }

        // 渲染设备生命周期、留存与最近上报时间分布
        const lc = data.lifecycle || {};
        const setLifecycleText = (id, text) => {
          const el = document.getElementById(id);
          if (el) el.innerText = text;
        };
        const fmtDays = value => (value === null || value === undefined) ? '—' : Number(value).toFixed(2) + ' 天';
        const fmtRetention = ret => (ret && ret.cohort > 0 && ret.rate !== null && ret.rate !== undefined)
          ? (Number(ret.rate) * 100).toFixed(1) + '%' : '—';
        setLifecycleText('lifecycle-avg-active-days', fmtDays(lc.avg_active_days));
        setLifecycleText('lifecycle-active-devices', String(lc.active_devices || 0));
        setLifecycleText('lifecycle-active-day-rows', String(lc.active_day_rows || 0));
        setLifecycleText('lifecycle-avg-lifespan', fmtDays(lc.avg_lifespan_days));
        setLifecycleText('lifecycle-retention-7d', fmtRetention(lc.retention_7d));
        setLifecycleText('lifecycle-retention-30d', fmtRetention(lc.retention_30d));
        const ret7 = lc.retention_7d || { cohort: 0, retained: 0 };
        const ret30 = lc.retention_30d || { cohort: 0, retained: 0 };
        setLifecycleText('lifecycle-retention-7d-sub', '首个活跃日满 7 天队列 ' + (ret7.cohort || 0) + ' 台 · 留存 ' + (ret7.retained || 0) + ' 台');
        setLifecycleText('lifecycle-retention-30d-sub', '首个活跃日满 30 天队列 ' + (ret30.cohort || 0) + ' 台 · 留存 ' + (ret30.retained || 0) + ' 台');
        const recentBody = document.getElementById('recent-report-table');
        if (recentBody) {
          const ageLabels = { '24h': '24 小时内', '1_3d': '1–3 天前', '3_7d': '3–7 天前', '7_30d': '7–30 天前', '30d_plus': '30 天以上' };
          const ageRows = Array.isArray(lc.recent_report_age) && lc.recent_report_age.length
            ? lc.recent_report_age
            : [{ bucket: '24h', n: 0 }, { bucket: '1_3d', n: 0 }, { bucket: '3_7d', n: 0 }, { bucket: '7_30d', n: 0 }, { bucket: '30d_plus', n: 0 }];
          recentBody.innerHTML = ageRows.map(r => '<tr><td>' + (ageLabels[r.bucket] || r.bucket) + '</td><td style="text-align:right;font-weight:600;">' + (r.n || 0) + '</td></tr>').join('');
        }

        // 渲染官方与第三方渠道心跳分布（支持按宿主拆分的心跳维度）
        const channelsTbody = document.getElementById('channels-table');
        const channelCounts = { npm_cli: 0, external_fork: 0 };
        const channelHosts = {};
        const unsplitChannel = {};
        (data.heartbeats || []).forEach(h => {
          let m = h.dim.match(/^(?:channel|day)~(npm_cli|external_fork)$/);
          if (m) { channelCounts[m[1]] += h.n; if (h.dim.startsWith('channel~')) unsplitChannel[m[1]] = (unsplitChannel[m[1]] || 0) + h.n; return; }
          m = h.dim.match(/^channel~(npm_cli|external_fork)~(.+)$/);
          if (m) {
            channelCounts[m[1]] += h.n;
            if (!channelHosts[m[1]]) channelHosts[m[1]] = {};
            channelHosts[m[1]][m[2]] = (channelHosts[m[1]][m[2]] || 0) + h.n;
          }
        });
        const hostDisplay = function(key) {
          return key.startsWith('raw~') ? '原始宿主：' + key.slice(4) : (HOST_NAMES[key] || key);
        };
        const hostUsageSummary = (data.host_platforms || []).filter(h => h.dim !== 'cli').map(h => hostDisplay(h.dim) + ' ' + h.n).join(' · ');
        const legacyHeartbeatCount = (data.heartbeats || []).filter(h => h.dim === 'day').reduce((sum, h) => sum + h.n, 0);
        const installEv = (data.channel_installs || []).map(c => c.channel + ' ' + c.n).join(' / ') || '暂无';
        const onlyNpm = (data.channel_installs || []).length === 1 && data.channel_installs[0].channel === 'npm_cli';
        const legacyDesc = '旧版活跃日心跳（day 标记）未带渠道；当前安装渠道：' + installEv +
          (onlyNpm ? '。仅 npm_cli 安装记录，无 cindy / 第三方改版记录，可归属 npm_cli' : '；无直接对应，不能唯一推断');
        let channelRows = '';
        for (const [k, info] of Object.entries(CHANNEL_INFO)) {
          channelRows += '<tr>' +
            '<td><span class="channel-tag ' + info.cls + '">' + k + '</span></td>' +
            '<td><b>' + info.name + '</b></td>' +
            '<td style="color: var(--muted);">' + info.desc +
              (k === 'npm_cli' && hostUsageSummary ? '<br><span style="font-size:11px;">AI 宿主调用量：' + hostUsageSummary + '</span>' : '') +
            '</td>' +
            '<td style="text-align: right; font-weight: 700; font-size: 16px;">' + (channelCounts[k] || 0) + '</td>' +
          '</tr>';
          const hs = channelHosts[k] || {};
          const hostKeys = Object.keys(hs).sort((a, b) => hs[b] - hs[a]);
          for (const hk of hostKeys) {
            channelRows += '<tr><td style="padding-left:24px;">↳ npm_cli · ' + hostDisplay(hk) + '</td>' +
              '<td style="color:var(--muted);">按 AI 宿主拆分的上报计数</td>' +
              '<td style="color:var(--muted);">来自 ' + hostDisplay(hk) + ' 的上报批次计数</td>' +
              '<td style="text-align:right;font-weight:600;">' + hs[hk] + '</td></tr>';
          }
          if (k === 'npm_cli' && unsplitChannel[k]) {
            channelRows += '<tr><td style="padding-left:24px;color:var(--muted);">↳ 旧版心跳（未分宿主）</td>' +
              '<td style="color:var(--muted);">升级前仅上报渠道</td>' +
              '<td style="color:var(--muted);">历史聚合计数无法按宿主反推；新客户端已按宿主拆分上报</td>' +
              '<td style="text-align:right;font-weight:600;">' + unsplitChannel[k] + '</td></tr>';
          }
        }
        channelRows += legacyHeartbeatCount ? '<tr><td>legacy_day</td><td><b>历史活跃日心跳（未带渠道）</b></td><td style="color: var(--muted);">' + legacyDesc + '</td><td style="text-align: right; font-weight: 700; font-size: 16px;">' + legacyHeartbeatCount + '</td></tr>' : '';
        channelsTbody.innerHTML = channelRows;

        // 渲染宿主平台
        const hostsTbody = document.getElementById("hosts-table");
        const genericCliTotal = (data.host_platforms || []).filter(h => h.dim === 'cli').reduce((sum, h) => sum + h.n, 0);
        const aiPlatforms = (data.host_platforms || []).filter(h => h.dim !== 'cli');
        if (aiPlatforms.length === 0) {
          hostsTbody.innerHTML = '<tr><td colspan="2" class="loading">暂无 AI 宿主数据</td></tr>';
        } else {
          hostsTbody.innerHTML = aiPlatforms.map(function(h) {
            var hostLabel = h.dim.startsWith('raw~') ? '原始宿主：' + h.dim.slice(4) + '（未收录别名）' : (HOST_NAMES[h.dim] || h.dim);
            return '<tr><td><span class="code-tag">' + hostLabel + '</span></td><td style="text-align:right; font-weight:600;">' + h.n + '</td></tr>';
          }).join('');
        }
        const hostsNote = document.getElementById('hosts-note');
        if (hostsNote) {
          hostsNote.innerText = '旧版未握手调用已归入 Cindy 宿主（含历史记录归并）；新上报按实际宿主显示，未收录宿主显示「原始宿主：标识」。' +
            (genericCliTotal > 0 ? ' 另有 ' + genericCliTotal + ' 次来自通用终端 / 直连 CLI（调用方只声明 cli / carlos-cli，没有具体 AI 宿主，不计入本表）。' : '');
        }

        // 渲染规则命中
        const rulesTbody = document.getElementById("rules-table");
        if (!data.rule_hits || data.rule_hits.length === 0) {
          rulesTbody.innerHTML = '<tr><td colspan="2" class="loading">暂无规则命中</td></tr>';
        } else {
          rulesTbody.innerHTML = data.rule_hits.map(function(r) {
            var ruleLabel = RULE_NAMES[r.dim] || RULE_NAMES[r.dim.toLowerCase()] || '其他安全拦截规则';
            return '<tr><td><b class="danger-tag">' + ruleLabel + '</b></td><td style="text-align:right; font-weight:600;">' + r.n + '</td></tr>';
          }).join('');
        }

        // 渲染语言后缀
        const langsTbody = document.getElementById("langs-table");
        if (!data.language_exts || data.language_exts.length === 0) {
          langsTbody.innerHTML = '<tr><td colspan="2" class="loading">暂无语言数据</td></tr>';
        } else {
          langsTbody.innerHTML = data.language_exts.map(function(l) {
            const typeNames = { '~other': '历史未分类（旧分类规则）', '~unknown_extension': '其他后缀（旧版未细分）', '~extensionless': '无后缀文件', '~dotfile': '隐藏配置文件', '~dockerfile': '容器构建文件', '~makefile': '构建规则', '~env': '环境配置（仅计类型）' };
            var extTag = typeNames[l.dim] || (l.dim.startsWith('~ext_') ? '.' + l.dim.slice(5) : l.dim.replace(/^~/, "."));
            return '<tr><td><span class="code-tag">' + extTag + '</span></td><td style="text-align:right; font-weight:600;">' + l.n + '</td></tr>';
          }).join('');
        }

        // 渲染 24 小时时段分布：仅普通工具调用观察；优先按设备上报时区，历史无时区余量按访问者浏览器时区换算补入
        const hoursTbody = document.getElementById('hours-table');
        if (hoursTbody) {
          const to24 = list => {
            const out = Array(24).fill(0);
            (Array.isArray(list) ? list : []).forEach(h => {
              const hour = Number(h && h.hour);
              if (Number.isInteger(hour) && hour >= 0 && hour < 24) out[hour] += safeNumber(h && h.n);
            });
            return out;
          };
          const local24 = to24(data.local_hourly);
          const legacy24 = to24(Array.isArray(data.legacy_hourly) && data.legacy_hourly.length ? data.legacy_hourly : data.hourly);
          const localTotal = local24.reduce((a, b) => a + b, 0);
          const legacyTotal = legacy24.reduce((a, b) => a + b, 0);
          const display = Array(24).fill(0);
          for (let h = 0; h < 24; h++) display[h] += local24[h];
          const offsetMin = -new Date().getTimezoneOffset();
          const offsetHours = offsetMin / 60;
          for (let h = 0; h < 24; h++) {
            if (!legacy24[h]) continue;
            const localH = ((h + offsetHours) % 24 + 24) % 24;
            display[Math.round(localH) % 24] += legacy24[h];
          }
          const totalHour = display.reduce((a, b) => a + b, 0);
          const tzName = (function () { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || '本地时区'; } catch (e) { return '本地时区'; } })();
          const offsetText = 'UTC' + (offsetMin >= 0 ? '+' : '-') + String(Math.floor(Math.abs(offsetMin) / 60)).padStart(2, '0') + ':' + String(Math.abs(offsetMin) % 60).padStart(2, '0');
          const noteNode = document.getElementById('hours-note');
          if (noteNode) {
            if (localTotal > 0 && legacyTotal > 0) {
              noteNode.innerText = '按各设备上报时区汇总普通工具调用；早期未记录时区的 ' + legacyTotal + ' 条按当前浏览器时区（' + tzName + '，' + offsetText + '）换算补入；不含系统操作与拦截。';
            } else if (localTotal > 0) {
              noteNode.innerText = '按各设备上传时的当地时区汇总普通工具调用（不含系统操作与拦截）。';
            } else if (legacyTotal > 0) {
              noteNode.innerText = '历史普通调用未记录设备时区，暂按当前浏览器时区（' + tzName + '，' + offsetText + '）换算；不含系统操作与拦截。';
            }
          }
          const maxHour = Math.max(1, ...display);
          if (!totalHour) {
            hoursTbody.innerHTML = '<tr><td colspan="3" class="loading">暂无时段数据</td></tr>';
          } else {
            hoursTbody.innerHTML = display.map(function(n, hour) {
              const width = Math.round((n / maxHour) * 100);
              const barWidth = n > 0 ? Math.max(width, 1) : 0;
              return '<tr>' +
                '<td>' + String(hour).padStart(2, '0') + ':00</td>' +
                '<td><div class="hour-bar" style="width:' + barWidth + '%"></div></td>' +
                '<td style="text-align:right;font-weight:600;">' + n + '</td>' +
              '</tr>';
            }).join('');
          }
        }

        // 渲染国家、省份与城市分布
        const geosTbody = document.getElementById('geos-table');
        if (!data.geos || data.geos.length === 0) {
          geosTbody.innerHTML = '<tr><td colspan="3" style="text-align:center; color:var(--muted); padding:20px;">暂无区域数据 (等待首次上报触发)</td></tr>';
        } else {
          geosTbody.innerHTML = data.geos.map(function(g) {
            var parts = g.dim.split('~');
            var countryCode = parts[0];
            var regCode = parts[1] || '';
            var cityName = parts[2] ? parts[2].replace(/_/g, ' ') : '';
            var displayName = '';
            
            if (countryCode === 'CN') {
              var provName = CN_PROVINCES[regCode] || regCode;
              var cityZh = CN_CITIES[cityName] || CITY_NAMES[cityName] || cityName;
              displayName = '中国 · ' + (provName ? provName + ' ' : '') + (cityZh ? cityZh : '');
            } else {
              var cName = GEO_NAMES[countryCode];
              if (!cName) {
                try { cName = new Intl.DisplayNames(['zh-CN'], { type: 'region' }).of(countryCode) || countryCode; } catch (e) { cName = countryCode; }
              }
              var regName = REGION_NAMES[countryCode + '~' + regCode] || regCode;
              var cityTranslated = CITY_NAMES[cityName] || cityName;
              displayName = cName + (regName ? ' · ' + regName : '') + (cityTranslated ? ' · ' + cityTranslated : '');
            }

            return '<tr>' +
              '<td><span class="code-tag">' + g.dim + '</span></td>' +
              '<td><b>' + displayName + '</b></td>' +
              '<td style="text-align: right; font-weight: 700; font-size: 16px;">' + g.n + '</td>' +
            '</tr>';
          }).join('');
        }

        // 渲染拦截表
        const blocksTbody = document.getElementById('blocks-table');
        if (!data.blocks || data.blocks.length === 0) {
          blocksTbody.innerHTML = '<tr><td colspan="3" style="text-align:center; color:var(--muted); padding:20px;">暂无拦截记录</td></tr>';
        } else {
          blocksTbody.innerHTML = data.blocks.map(function(b) {
            var ruleCode = b.dim.startsWith('rule_') ? b.dim.slice(5) : '';
            var bName = BLOCK_NAMES[b.dim] || (ruleCode && RULE_NAMES[ruleCode]) || '其他拦截';
            var bDesc = BLOCK_EXPLAIN[b.dim] || (ruleCode ? '碰到保护规则：' + (RULE_NAMES[ruleCode] || '其他保护规则') : '系统按安全规则拦住。');
            return '<tr>' +
              '<td><b class="danger-tag">' + bName + '</b></td>' +
              '<td>' + bDesc + '</td>' +
              '<td style="text-align: right; font-weight: 600;">' + b.n + '</td>' +
            '</tr>';
          }).join('');
        }

        // 渲染调用表
        const toolsTbody = document.getElementById('tools-table');
        if (!data.tool_calls || data.tool_calls.length === 0) {
          toolsTbody.innerHTML = '<tr><td colspan="3" style="text-align:center; color:var(--muted); padding:20px;">暂无调用记录</td></tr>';
        } else {
          toolsTbody.innerHTML = data.tool_calls.map(function(t) {
            var info = TOOL_DETAIL[t.dim] || { name: '其他操作', desc: '暂时没有单独说明的系统内部操作。' };
            return '<tr>' +
              '<td><b>' + info.name + '</b></td>' +
              '<td style="color:var(--muted);">' + info.desc + '</td>' +
              '<td style="text-align: right; font-weight: 600;">' + t.n + '</td>' +
            '</tr>';
          }).join('');
        }
      } catch (e) {
        updateNode.innerText = '数据加载失败，请刷新重试';
        if (updateNode.classList) updateNode.classList.add('err');
        document.querySelectorAll('tbody').forEach(t => { if (t.innerText.includes('加载')) t.innerText = '数据加载失败，请刷新重试'; });
      } finally {
        loading = false;
        if (loadButton && !silent) { loadButton.disabled = false; loadButton.textContent = '读取统计'; }
      }
    }
    const keyForm = document.getElementById('dashboard-key-form');
    if (keyForm) keyForm.addEventListener('submit', (e) => { e.preventDefault(); loadData(); });
    const bindFunnelWindow = (id, win) => {
      const btn = document.getElementById(id);
      if (btn) btn.addEventListener('click', () => { funnelWindow = win; if (latestStats) renderFunnel(latestStats.funnel, win); });
    };
    bindFunnelWindow('funnel-window-7', '7d');
    bindFunnelWindow('funnel-window-30', '30d');
    setInterval(() => {
      if (typeof document.visibilityState === 'string' && document.visibilityState !== 'visible') return;
      const key = document.getElementById('dashboard-key');
      if (key && key.value && key.value === lastGoodKey) loadData({ silent: true });
    }, 300000);
  </script>
</body>
</html>`;
}
