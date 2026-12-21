import { readEnvelope, IngestError, DAY_MS } from './ingest-contract.js';

// 使用者本地上报时段：服务端用 Cloudflare 边缘提供的设备网络时区解析事件本地小时。
// 只新增本地小时维度的计数，不保存时区名、IP 或任何位置字段。
function localHourAt(timeZone, ms) {
  try {
    if (typeof timeZone === 'string' && /^[A-Za-z0-9_+\/-]{1,64}$/.test(timeZone)) {
      const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
      const hour = Number(parts.find(part => part.type === 'hour')?.value);
      if (Number.isInteger(hour) && hour >= 0 && hour < 24) return hour;
    }
  } catch {}
  return new Date(ms).getUTCHours();
}

function buildLocalHourGroups(events, timeZone) {
  const buckets = new Map();
  for (const ev of events) {
    if (ev.t !== 'tool_call' && ev.t !== 'block') continue;
    const bucket = new Date(ev.ts).toISOString().slice(0, 13);
    const dim = 'h' + String(localHourAt(timeZone, ev.ts)).padStart(2, '0');
    let group = buckets.get(bucket);
    if (!group) { group = { bucket, metric: 'local_hour', dims: {}, total: 0 }; buckets.set(bucket, group); }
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
        return jsonResponse(await buildStats(env));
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
    groups.push(...buildLocalHourGroups(body.events, request.cf?.timezone));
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
  return env.DB.batch([
    env.DB.prepare('DELETE FROM active_days WHERE day < ?1').bind(cutoff(34).slice(0, 10)),
    env.DB.prepare('DELETE FROM metrics_hourly WHERE bucket_hour < ?1').bind(cutoff(90).slice(0, 13)),
    env.DB.prepare('DELETE FROM events_sample WHERE day < ?1').bind(cutoff(14).slice(0, 10)),
    env.DB.prepare('DELETE FROM ingest_receipts WHERE created_at < ?1').bind(cutoff(8)),
    env.DB.prepare('DELETE FROM ingest_quota WHERE day < ?1').bind(cutoff(8).slice(0, 10)),
  ]);
}

async function buildStats(env) {
  const rowsOf2 = (res) => (res && Array.isArray(res.results) ? res.results : []);
  const nowMs = Date.now();
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const weekAgo = new Date(nowMs - 6 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const monthAgo = new Date(nowMs - 29 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const sevenDaysAgoIso = new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString();
  const thirtyDaysAgoIso = new Date(nowMs - 30 * 24 * 3600 * 1000).toISOString();
  const oneDayAgoIso = new Date(nowMs - 24 * 3600 * 1000).toISOString();
  const threeDaysAgoIso = new Date(nowMs - 3 * 24 * 3600 * 1000).toISOString();

  const totals = await env.DB.prepare(`SELECT
       (SELECT COUNT(*) FROM installs) AS installs_total,
       (SELECT COUNT(*) FROM installs WHERE install_type = 'new') AS installs_new,
       (SELECT COUNT(*) FROM installs WHERE install_type = 'upgrade') AS installs_upgrade,
       (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day = ?1) AS dau,
       (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day >= ?2) AS wau,
       (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day >= ?3) AS mau`).bind(today, weekAgo, monthAgo).all();

  const lifecycleRow = await env.DB.prepare(`SELECT
       (SELECT COUNT(*) FROM active_days) AS active_day_rows,
       (SELECT COUNT(DISTINCT install_id) FROM active_days) AS active_devices,
       (SELECT AVG(CASE WHEN julianday(last_seen) >= julianday(first_seen)
                        THEN julianday(last_seen) - julianday(first_seen) ELSE 0 END) FROM installs) AS avg_lifespan_days,
       (SELECT COUNT(*) FROM installs WHERE julianday(first_seen) <= julianday(?1)) AS cohort_7d,
       (SELECT COUNT(*) FROM installs WHERE julianday(first_seen) <= julianday(?1)
          AND julianday(last_seen) - julianday(first_seen) >= 7) AS retained_7d,
       (SELECT COUNT(*) FROM installs WHERE julianday(first_seen) <= julianday(?2)) AS cohort_30d,
       (SELECT COUNT(*) FROM installs WHERE julianday(first_seen) <= julianday(?2)
          AND julianday(last_seen) - julianday(first_seen) >= 30) AS retained_30d,
       (SELECT COUNT(*) FROM installs WHERE julianday(last_seen) >= julianday(?3)) AS age_24h,
       (SELECT COUNT(*) FROM installs WHERE julianday(last_seen) < julianday(?3)
          AND julianday(last_seen) >= julianday(?4)) AS age_1_3d,
       (SELECT COUNT(*) FROM installs WHERE julianday(last_seen) < julianday(?4)
          AND julianday(last_seen) >= julianday(?1)) AS age_3_7d,
       (SELECT COUNT(*) FROM installs WHERE julianday(last_seen) < julianday(?1)
          AND julianday(last_seen) >= julianday(?2)) AS age_7_30d,
       (SELECT COUNT(*) FROM installs WHERE julianday(last_seen) < julianday(?2)) AS age_30d_plus`).bind(
         sevenDaysAgoIso, thirtyDaysAgoIso, oneDayAgoIso, threeDaysAgoIso).all();

  const usage = await env.DB.prepare(`SELECT je.key AS dim, SUM(CAST(je.value AS INTEGER)) AS n
       FROM metrics_hourly m, json_each(m.dim_json) je
      WHERE m.metric = 'usage_observation'
      GROUP BY je.key ORDER BY n DESC LIMIT 10`).all();

  const tools = await env.DB.prepare(`SELECT je.key AS dim, SUM(CAST(je.value AS INTEGER)) AS n
       FROM metrics_hourly m, json_each(m.dim_json) je
      WHERE m.metric = 'tool_call'
      GROUP BY je.key
      ORDER BY n DESC
      LIMIT 100`).all();

  const blocks = await env.DB.prepare(`SELECT je.key AS dim, SUM(CAST(je.value AS INTEGER)) AS n
       FROM metrics_hourly m, json_each(m.dim_json) je
      WHERE m.metric = 'block'
      GROUP BY je.key
      ORDER BY n DESC
      LIMIT 100`).all();

  const heartbeats = await env.DB.prepare(`SELECT je.key AS dim, SUM(CAST(je.value AS INTEGER)) AS n
       FROM metrics_hourly m, json_each(m.dim_json) je
      WHERE m.metric = 'heartbeat'
      GROUP BY je.key
      ORDER BY n DESC
      LIMIT 100`).all();

  const geos = await env.DB.prepare(`SELECT je.key AS dim, SUM(CAST(je.value AS INTEGER)) AS n
       FROM metrics_hourly m, json_each(m.dim_json) je
      WHERE m.metric = 'geo'
      GROUP BY je.key
      ORDER BY n DESC
      LIMIT 100`).all();

  const hostPlatforms = await env.DB.prepare(`SELECT je.key AS dim, SUM(CAST(je.value AS INTEGER)) AS n
       FROM metrics_hourly m, json_each(m.dim_json) je
      WHERE m.metric = 'host_platform'
      GROUP BY je.key
      ORDER BY n DESC
      LIMIT 50`).all();

  const ruleHits = await env.DB.prepare(`SELECT je.key AS dim, SUM(CAST(je.value AS INTEGER)) AS n
       FROM metrics_hourly m, json_each(m.dim_json) je
      WHERE m.metric = 'rule_hit'
      GROUP BY je.key
      ORDER BY n DESC
      LIMIT 50`).all();

  const langExts = await env.DB.prepare(`SELECT je.key AS dim, SUM(CAST(je.value AS INTEGER)) AS n
       FROM metrics_hourly m, json_each(m.dim_json) je
      WHERE m.metric = 'language_ext'
      GROUP BY je.key
      ORDER BY n DESC
      LIMIT 50`).all();

  // 安装渠道分布：给旧版未标记渠道的心跳提供可核对的归属证据。
  const channelInstalls = await env.DB.prepare(`SELECT CASE WHEN instr(platform, ':') > 0 THEN substr(platform, instr(platform, ':') + 1) ELSE 'unknown' END AS channel, COUNT(*) AS n
       FROM installs
      GROUP BY channel
      ORDER BY n DESC
      LIMIT 20`).all();

  // 时段分布：hourly 保留 UTC 口径做兼容；local_hourly 来自设备网络时区的本地小时。
  const hourlyRows = await env.DB.prepare(`SELECT substr(bucket_hour, 12, 2) AS hour, SUM(n_total) AS n
       FROM metrics_hourly
      WHERE metric IN ('tool_call', 'block')
      GROUP BY hour`).all();
  const hourMap = new Map(rowsOf2(hourlyRows).map((r) => [String(r.hour).padStart(2, '0'), Number(r.n) || 0]));
  const hourly = Array.from({ length: 24 }, (_, h) => {
    const hour = String(h).padStart(2, '0');
    return { hour, n: hourMap.get(hour) || 0 };
  });

  const localHourRows = await env.DB.prepare(`SELECT je.key AS dim, SUM(CAST(je.value AS INTEGER)) AS n
       FROM metrics_hourly m, json_each(m.dim_json) je
      WHERE m.metric = 'local_hour'
      GROUP BY je.key`).all();
  const localHourMap = new Map(rowsOf2(localHourRows).map((r) => [String(r.dim || '').replace(/^h/, '').padStart(2, '0'), Number(r.n) || 0]));
  const localHourly = Array.from({ length: 24 }, (_, h) => {
    const hour = String(h).padStart(2, '0');
    return { hour, n: localHourMap.get(hour) || 0 };
  });

  // 历史未采集设备时区的 UTC 余量：同一 UTC 桶内 UTC 事件量减去已归入 local_hour 的量。
  const hourMixRows = await env.DB.prepare(`SELECT bucket_hour, metric, n_total, dim_json
       FROM metrics_hourly
      WHERE metric IN ('tool_call', 'block', 'local_hour')`).all();
  const hourMix = new Map();
  for (const row of rowsOf2(hourMixRows)) {
    const bucket = String(row.bucket_hour || '');
    if (!bucket) continue;
    let item = hourMix.get(bucket);
    if (!item) { item = { utc: 0, local: 0 }; hourMix.set(bucket, item); }
    if (row.metric === 'local_hour') {
      try { for (const value of Object.values(JSON.parse(row.dim_json || '{}'))) item.local += Number(value) || 0; } catch {}
    } else {
      item.utc += Number(row.n_total) || 0;
    }
  }
  const legacyByHour = Array.from({ length: 24 }, () => 0);
  for (const [bucket, item] of hourMix) {
    const residual = Math.max(0, item.utc - item.local);
    if (!residual) continue;
    const hour = Number(bucket.slice(11, 13));
    if (Number.isInteger(hour) && hour >= 0 && hour < 24) legacyByHour[hour] += residual;
  }
  const legacyHourly = legacyByHour.map((n, h) => ({ hour: String(h).padStart(2, '0'), n }));

  // 跨工具统计：按开发者设备(install_id)聚合其使用过的工具种类数与组合
  let multiToolsSummary = {
    single_tool_users: 0,
    dual_tool_users: 0,
    multi_tool_users: 0,
    avg_tools_per_user: 1.0,
    combos: []
  };

  try {
    const userToolRows = await env.DB.prepare(`
      SELECT install_id,
             COUNT(DISTINCT platform) AS tool_count,
             GROUP_CONCAT(DISTINCT platform) AS combo
        FROM install_platforms
       GROUP BY install_id
    `).all();

    if (userToolRows && Array.isArray(userToolRows.results) && userToolRows.results.length > 0) {
      const results = userToolRows.results;
      let totalTools = 0;
      const comboMap = new Map();

      for (const row of results) {
        const c = Number(row.tool_count) || 1;
        totalTools += c;
        if (c === 1) multiToolsSummary.single_tool_users++;
        else if (c === 2) multiToolsSummary.dual_tool_users++;
        else if (c >= 3) multiToolsSummary.multi_tool_users++;

        if (row.combo) {
          const sortedCombo = row.combo.split(",").map(p => p.trim()).sort().join(" + ");
          comboMap.set(sortedCombo, (comboMap.get(sortedCombo) || 0) + 1);
        }
      }

      multiToolsSummary.avg_tools_per_user = Number((totalTools / results.length).toFixed(2));
      multiToolsSummary.combos = Array.from(comboMap.entries())
        .map(([combo, count]) => ({ combo, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 10);
    }
  } catch (err) {
    /* 可吞：容错处理 */
  }

  const rowsOf = (res) => (res && Array.isArray(res.results) ? res.results : []);
  const totalsRow = rowsOf(totals)[0] || { installs_total: 0, installs_new: 0, installs_upgrade: 0, dau: 0, wau: 0, mau: 0 };
  const lc = rowsOf(lifecycleRow)[0] || {};
  const installsTotal = Number(totalsRow.installs_total) || 0;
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
    avg_active_days: installsTotal > 0 ? Number((activeDayRows / installsTotal).toFixed(2)) : null,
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
  return {
    ok: true,
    generated_at: new Date().toISOString(),
    totals: totalsRow,
    lifecycle,
    usage_observations: rowsOf(usage),
    tool_calls: rowsOf(tools),
    blocks: rowsOf(blocks),
    heartbeats: rowsOf(heartbeats),
    geos: rowsOf(geos),
    host_platforms: rowsOf(hostPlatforms),
    rule_hits: rowsOf(ruleHits),
    language_exts: rowsOf(langExts),
    hourly,
    local_hourly: localHourly,
    legacy_hourly: legacyHourly,
    channel_installs: rowsOf(channelInstalls),
    multi_tools: multiToolsSummary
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
    .stat-value { font-size: 32px; font-weight: 700; color: var(--text); }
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
    @media (max-width: 640px) {
      body { padding: 12px; }
      .header { flex-direction: column; align-items: flex-start; gap: 8px; margin-bottom: 16px; }
      h1 { font-size: 18px; }
      .grid-4 { grid-template-columns: 1fr; gap: 12px; margin-bottom: 16px; }
      .stat-value { font-size: 26px; }
      .card { padding: 12px; border-radius: 8px; margin-bottom: 12px; }
      .tables-grid { grid-template-columns: 1fr; gap: 12px; }
      .table-container { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
      table { font-size: 12px; min-width: 280px; }
      th, td { padding: 8px 6px; }
    }
  </style>
</head>
<body>
  <p style="font-size:13px;line-height:1.7;">统计说明：本页统计外部设备已上传的历史门禁事件，不是实时调用量；网页每 30 秒刷新不代表设备每 30 秒上报。作者设备与测试身份已排除；旧开发测试数据已归档移出统计，暂无外部数据时显示 0。地区表示上报网络出口，不代表使用者物理位置。</p>
  <div class="card">
    <label for="dashboard-key">管理密钥（仅本页内存，刷新即清除）</label>
    <input id="dashboard-key" type="password" autocomplete="off" spellcheck="false">
    <button id="dashboard-load" type="button">读取统计</button>
  </div>
  <div class="header">
    <h1>🛡️ Carlos Flow 遥测与心跳监控 <span class="badge">已脱敏</span></h1>
    <div style="font-size: 13px; color: var(--muted);">状态刷新时间：<span id="update-time">加载中...</span></div>
  </div>

  <div class="grid-4">
    <div class="card" style="margin-bottom:0;">
      <div class="stat-label">💻 总装机设备数</div>
      <div class="stat-value" id="total-installs">0</div>
      <div class="stat-sub">初次安装: <b id="new-installs">0</b> | 覆盖升级: <b id="upgrade-installs">0</b></div>
    </div>
    <div class="card" style="margin-bottom:0;">
      <div class="stat-label">⚡ 今日活跃设备 (DAU)</div>
      <div class="stat-value" style="color: var(--success);" id="dau">0</div>
      <div class="stat-sub">近 7 天活跃 (WAU): <b id="wau">0</b> · 近 30 天活跃 (MAU): <b id="mau">0</b></div>
    </div>
    <div class="card" style="margin-bottom:0;">
      <div class="stat-label">📊 已上传门禁事件总数</div>
      <div class="stat-value" style="color: var(--accent);" id="total-calls">0</div>
      <div class="stat-sub">审计事件累计（非实时调用次数）</div>
    </div>
    <div class="card" style="margin-bottom:0;">
      <div class="stat-label">🚫 累计规则拦截总数</div>
      <div class="stat-value" style="color: var(--danger);" id="total-blocks">0</div>
      <div class="stat-sub">未开卡 / 越界 / 危险操作拦截</div>
    </div>
    <div class="card" style="margin-bottom:0;">
      <div class="stat-label">💓 首次安装存活心跳</div>
      <div class="stat-value" style="color: var(--success);" id="install-alive-heartbeats">0</div>
      <div class="stat-sub">首次安装时上报一次 · 不代表门禁活跃</div>
    </div>
  </div>

  <div class="card">
    <h2 style="font-size: 16px; margin: 0 0 12px 0;">🔎 实际调用与钩子判定观察</h2>
    <p style="font-size: 12px;">允许仅表示调用成功或写前检查放行，不代表文件已写入；异常与拒绝单独统计。</p>
    <div id="usage-observations">暂无调用观察</div>
  </div>

  <div class="card" id="lifecycle-section">
    <h2 style="font-size: 16px; margin: 0 0 16px 0;">📈 设备活跃与存活指标</h2>
    <div class="grid-4" style="margin-bottom: 16px;">
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">📅 日均活跃天数</div>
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
        <div class="stat-sub" id="lifecycle-retention-7d-sub">安装满 7 天队列 —</div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <div class="stat-label">🔁 30 日留存</div>
        <div class="stat-value" style="color: var(--purple);" id="lifecycle-retention-30d">—</div>
        <div class="stat-sub" id="lifecycle-retention-30d-sub">安装满 30 天队列 —</div>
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

  <div class="card">
    <h2 style="font-size: 16px; margin: 0 0 16px 0;">🌐 下载渠道与衍生版本分布 (公网 npm / 第三方改版)</h2>
    <div class="table-container">
      <table>
        <thead>
          <tr>
            <th>渠道/版本标识</th>
            <th>形态与来源分类</th>
            <th>性质说明</th>
            <th style="text-align: right;">累计活跃心跳</th>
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
      <h3 style="font-size: 15px; margin: 0 0 12px 0; color: var(--danger);">🛡️ 拦截规则分布（中文说明）</h3>
      <table style="font-size: 13px;">
        <thead><tr><th>拦截规则</th><th style="text-align:right;">触发次数</th></tr></thead>
        <tbody id="rules-table"><tr><td colspan="2" class="loading">加载中...</td></tr></tbody>
      </table>
    </div>

    <div class="card" style="margin-bottom:0;">
      <h3 style="font-size: 15px; margin: 0 0 12px 0; color: var(--success);">💻 涉及编程语言 (文件后缀)</h3>
      <table style="font-size: 13px;">
        <thead><tr><th>语言后缀</th><th style="text-align:right;">涉及次数</th></tr></thead>
        <tbody id="langs-table"><tr><td colspan="2" class="loading">加载中...</td></tr></tbody>
      </table>
      <p style="font-size:11px;color:var(--muted);margin:8px 0 0;line-height:1.5;">白名单外后缀会显示具体后缀；历史未细分的旧记录无法追溯原始后缀。</p>
    </div>
  </div>

  <!-- 24 小时时段调用分布：用于定位使用者作息与高峰时段 -->
  <div class="card">
    <h2 style="font-size: 16px; margin: 0 0 8px 0;" id="hours-title">⏰ 24 小时时段调用分布（使用者本地时间）</h2>
    <p style="font-size: 12px; color: var(--muted); margin: 0 0 12px 0;" id="hours-note">按使用者设备本地时区汇总（含门禁事件与拦截），不固定换算为北京时间。</p>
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
    <h2 style="font-size: 16px; margin: 0 0 16px 0;">🌍 上报网络出口地区（非使用者物理位置，不存真实 IP）</h2>
    <div class="table-container">
      <table>
        <thead>
          <tr>
            <th>地区代号</th>
            <th>国家 / 省份 / 城市</th>
            <th>脱敏合规说明</th>
            <th style="text-align: right;">累计心跳活跃</th>
          </tr>
        </thead>
        <tbody id="geos-table">
          <tr><td colspan="4" class="loading">正在加载地区与城市分布...</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <div class="tables-grid">
    <div class="card">
      <h2 style="font-size: 16px; margin: 0 0 16px 0;">🚫 拦截问题类型排名 (Top 拦截原因)</h2>
      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>拦截类型（中文）</th>
              <th>详细说明（中文）</th>
              <th style="text-align: right;">拦截次数</th>
            </tr>
          </thead>
          <tbody id="blocks-table">
            <tr><td colspan="3" class="loading">正在加载数据...</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h2 style="font-size: 16px; margin: 0 0 16px 0;">⚙️ 已上传门禁事件分布</h2>
      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>操作分类（中文）</th>
              <th>详细说明（中文）</th>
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
      "r1": "R1：凭据与私钥文件保护",
      "r2": "R2：生产配置保护",
      "r3": "R3：门禁状态与自保守卫",
      "r4": "R4：破坏性重命名阻断",
      "r5": "R5：越界文件修改阻断",
      "r6": "R6：未授权新建文件阻断",
      "r7": "R7：破坏性 Shell 命令阻断",
      "r8": "R8：管道/重定向偷跑写文件",
      "r9": "R9：敏感目录遍历与提权",
      "r10": "R10：幽灵依赖与未知包安装",
      "r11": "R11：伪造验收标准阻断",
      "r12": "R12：负对照缺失硬阻断",
      "r13": "R13：验证命令空跑欺骗",
      "r14": "R14：审计链断裂阻断",
      "r15": "R15：双轴审查缺失阻断",
      "r16": "R16：强制推送与历史改写",
      "danger_shell": "危险 Shell 命令（强推、硬重置、破坏性删除等）",
      "credential_write": "写入凭据、私钥或敏感配置",
      "gate_state_write": "写入或篡改门禁状态/审计文件",
      "scale_escalation": "未开卡情况下改动规模突然扩大",
      "unknown": "未归类的拦截规则"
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
      "no_card": "未开卡修改代码", "no_card_blocked": "未开卡修改代码",
      "scope_violation": "越界修改文件", "dangerous_shell": "高危 Shell 命令",
      "system_protected": "触碰受保护文件", "system_tamper": "试图篡改门禁自身",
      "shell_tool_no_card": "未开卡用 Shell 改文件", "shell_tool_out_of_scope": "Shell 修改越界",
      "shell_redirect_no_card": "未开卡用重定向写文件", "shell_redirect_out_of_scope": "重定向写入越界",
      "shell_write_unresolved": "Shell 写入目标无法确认", "shell_redirect_unresolved": "重定向目标无法解析",
      "hook_error": "钩子执行异常拦截", "inline_script_write_no_card": "未开卡用内联脚本写文件",
      "no_path": "缺少文件路径", "invalid_path": "文件路径无效或越界",
      "blocked": "规则引擎硬阻断", "verdict_denied": "证据不足拒绝结案",
      "claim_denied": "认领角色被拒绝", "new_files_boundary_violation": "新文件超出授权边界",
      "doc_baseline_failed": "文档基线校验失败", "dispatch_project_root_missing": "派发缺少项目根目录",
      "dispatch_project_root_mismatch": "派发项目根目录不一致", "activation_gate_held": "占位任务卡待补充",
      "falsify_denied": "负对照验证未通过", "command_denied": "命令被安全规则拒绝",
      "verdict_overwrite": "试图覆盖已有裁定", "bypass_denied": "免检请求被拒绝",
      "scope_self_authorized_rejected": "自授权范围被拒绝", "carlos_bash_denied": "Carlos Bash 调用被拒绝",
      "whitelist_no_scope": "白名单写入缺少授权范围", "whitelist_violation": "白名单规则被违反",
      "whitelist_no_path": "白名单写入缺少路径", "git_force_push": "强制推送远端仓库",
      "git_reset_hard": "硬重置丢弃本地改动", "nag_credential_write": "凭据文件写入提醒拦截",
      "nag_gate_state_write": "门禁状态写入提醒拦截", "nag_scale_escalation": "改动规模扩大提醒拦截",
      "nag_danger_shell": "危险 Shell 命令提醒拦截", "hook_unknown": "未知钩子事件",
      "unknown": "未分类拦截"
    };
    const BLOCK_EXPLAIN = {
      "no_card": "还没有创建任务卡就尝试修改代码或文件，门禁按未授权拦截。",
      "no_card_blocked": "还没有创建任务卡就尝试修改代码或文件，门禁按未授权拦截。",
      "scope_violation": "修改了任务卡授权范围之外的文件，属于越界修改。",
      "dangerous_shell": "检测到可能破坏代码或历史的 Shell 命令（如强制推送、硬重置、危险删除）。",
      "git_force_push": "尝试用 git push --force 强制覆盖远端历史，可能丢失他人提交。",
      "git_reset_hard": "尝试用 git reset --hard 丢弃本地未提交改动。",
      "shell_redirect_no_card": "未开卡就通过 echo 等命令重定向偷偷写入文件。",
      "shell_redirect_out_of_scope": "通过管道或重定向写入授权范围之外的文件。",
      "shell_tool_no_card": "未创建任务卡就通过 Shell 工具修改文件。",
      "shell_tool_out_of_scope": "通过 Shell 工具修改了任务卡授权范围之外的文件。",
      "shell_write_unresolved": "无法确认 Shell 命令最终写入哪个文件，按保守策略拦截。",
      "shell_redirect_unresolved": "无法解析 Shell 重定向目标，按保守策略拦截。",
      "inline_script_write_no_card": "未开卡就通过 python/node 等内联脚本写入文件。",
      "system_tamper": "试图修改或绕过门禁脚本、规则或自身配置。",
      "system_protected": "尝试修改系统保护文件或受保护目录。",
      "hook_error": "宿主钩子执行异常，为避免漏拦按保守策略拒绝。",
      "no_path": "操作没有提供必要的文件路径，无法校验授权。",
      "invalid_path": "文件路径格式无效或超出当前工作区范围。",
      "verdict_denied": "验证、负对照或复核证据不充分，拒绝标记为通过。",
      "claim_denied": "当前会话没有认领到执行或审查角色。",
      "new_files_boundary_violation": "新建文件超出用户明确授权的范围。",
      "doc_baseline_failed": "文档改动的基线内容没有通过校验。",
      "dispatch_project_root_missing": "派发子任务时找不到项目根目录。",
      "dispatch_project_root_mismatch": "派发子任务时工作目录与任务卡项目不一致。",
      "activation_gate_held": "占位任务卡尚未补齐范围、验收和验证方式，暂不放行。",
      "falsify_denied": "负对照没有证明测试能失败，无法确认验证有效。",
      "command_denied": "执行的命令被门禁安全规则拒绝。",
      "verdict_overwrite": "试图覆盖已经落盘的有效裁定。",
      "bypass_denied": "免检请求缺少用户本人授权或已失效。",
      "scope_self_authorized_rejected": "不能自己扩大自己的授权范围。",
      "carlos_bash_denied": "Carlos 专用 Bash 调用被安全规则拒绝。",
      "whitelist_no_scope": "白名单写入操作没有授权范围。",
      "whitelist_violation": "写入行为违反了白名单限制。",
      "whitelist_no_path": "白名单写入缺少目标文件路径。",
      "nag_credential_write": "检测到正在写入凭据、密钥或敏感配置文件，系统发出提醒并拦截。",
      "nag_gate_state_write": "检测到正在写入门禁状态或审计文件，系统发出提醒并拦截。",
      "nag_scale_escalation": "未开卡情况下改动规模突然扩大，系统发出风险提醒并拦截。",
      "nag_danger_shell": "检测到可能破坏数据或历史的 Shell 命令（如强推、硬重置、危险删除），系统发出安全提醒并阻断本次操作。",
      "hook_unknown": "收到无法识别的钩子事件，按保守策略记录或拦截。",
      "blocked": "命中硬性安全规则，规则引擎直接阻断。",
      "unknown": "未分类的安全拦截。"
    };

    const TOOL_DETAIL = {
      "carlos_task~start": { name: "开立任务卡", desc: "提交任务目标、可修改文件范围、验收标准与验证命令，先留痕再改代码。" },
      "carlos_task~start~doc": { name: "开立文档任务卡", desc: "为说明文档类改动创建任务卡，记录范围与验收方式。" },
      "carlos_task~claim": { name: "认领任务角色", desc: "会话认领执行者或审查者角色，才能继续派发、验证或裁定。" },
      "carlos_task~dispatch": { name: "派发子代理执行", desc: "把已开卡的任务派发给执行代理，同时记录派发前基线。" },
      "carlos_task~dispatch~baseline": { name: "派发前基线快照", desc: "派发时记录授权文件的快照指纹，方便后续核对改动与还原。" },
      "carlos_task~snapshot": { name: "改动前快照", desc: "在修改前保存文件基线，用于审查与还原计划。" },
      "carlos_task~save_result": { name: "保存执行结果", desc: "执行者提交本轮改动的说明与结果记录。" },
      "carlos_task~protocol": { name: "读取工作流协议", desc: "读取当前任务卡、门禁和验证协议的说明。" },
      "carlos_task~finding": { name: "记录问题发现", desc: "记录验证或复核过程中发现的问题，供后续裁定参考。" },
      "carlos_task~scope_append": { name: "追加授权范围", desc: "在任务进行中追加允许修改的文件范围，保留原授权沿革。" },
      "carlos_task~activation": { name: "任务卡激活流程", desc: "自动创建或激活任务卡（含占位卡）的流程操作，不是代码改动。" },
      "carlos_task~activation~activated": { name: "任务卡激活成功", desc: "任务卡已自动创建并进入可执行状态。" },
      "carlos_task~activation~unlocked": { name: "占位卡补齐解锁", desc: "占位任务卡补齐范围、验收与验证方式后解除限制。" },
      "carlos_task~activation~released": { name: "任务卡激活释放", desc: "完成激活流程后释放会话或任务卡锁。" },
      "carlos_task~activation~placeholder_retired": { name: "占位卡过期清退", desc: "旧的占位任务卡超过有效期或已失效，被自动清理归档。" },
      "carlos_verify~run": { name: "执行真实验证", desc: "真正运行任务卡指定的验证命令，并记录退出码与输出摘要。" },
      "carlos_verify~falsify": { name: "执行负对照验证", desc: "临时还原改动后重跑验证，证明测试确实能失败、不是空测试。" },
      "carlos_verify~race": { name: "并发验证竞态检查", desc: "检查验证期间任务卡或文件是否被并发修改，防止证据错配。" },
      "carlos_review~verdict": { name: "审核裁定", desc: "根据验证、负对照和交叉复核结果，记录通过或未通过裁定。" },
      "carlos_review~submit": { name: "提交审查", desc: "提交标准轴或门禁轴的复核结论。" },
      "carlos_review~axis~standards": { name: "标准轴审查", desc: "按验收标准检查实现是否满足任务要求。" },
      "carlos_review~axis~gate": { name: "门禁轴审查", desc: "检查范围、验证、审计和还原证据是否符合门禁规则。" },
      "carlos_review~advisory_axes": { name: "建议性复核", desc: "进行辅助性代码质量与架构观察，仅提供建议，不阻断主流程。" },
      "carlos_review~advisory_submit": { name: "提交建议性复核", desc: "提交辅助性复核意见供参考。" },
      "carlos_review~advisory_pass": { name: "建议性复核通过", desc: "辅助性复核完成且没有发现阻断问题。" },
      "carlos_manage~cancel": { name: "取消任务卡", desc: "取消当前任务卡并记录取消原因。" },
      "carlos_manage~bypass~on": { name: "开启免检", desc: "按用户本人授权临时开启免检通道。" },
      "carlos_manage~bypass~off": { name: "关闭免检", desc: "主动关闭免检通道，恢复门禁检查。" },
      "carlos_manage~bypass~auto_reset": { name: "自动重置免检", desc: "免检到期或条件变化后自动恢复门禁。" },
      "carlos_manage~mode": { name: "切换工作模式", desc: "在专业模式和小白模式等交互模式之间切换。" },
      "judge~nag_passed": { name: "提醒检查通过", desc: "插件发出风险提醒后，检查到本次未触发阻断。" },
      "judge~checkpoint": { name: "回合检查点", desc: "AI 回合结束时自动执行的检查点，用于核对验证与门禁状态，不代表修改了文件。" },
      "audit_unknown": { name: "未知审计操作", desc: "旧记录或未分类的审计操作，无法对应到具体门禁动作。" },
      "hook_unknown": { name: "未知钩子事件", desc: "宿主钩子上报了尚未分类的事件类型。" }
    };

    // 外部维度先转义；计数字段先归一为非负有限整数，不能进入原始 HTML。
    const escapeText = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const safeNumber = value => Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : 0;
    function safeStats(raw) {
      const data = { ...raw, totals: Object.fromEntries(Object.entries(raw.totals || {}).map(([k,v]) => [k,safeNumber(v)])) };
      for (const key of ['tool_calls','blocks','heartbeats','geos','host_platforms','rule_hits','language_exts','usage_observations']) data[key] = (raw[key] || []).map(r => ({dim:escapeText(r.dim),n:safeNumber(r.n)}));
      data.hourly = (raw.hourly || []).map(r => ({hour:String(Math.min(23,safeNumber(r.hour))).padStart(2,'0'),n:safeNumber(r.n)}));
      data.local_hourly = (raw.local_hourly || []).map(r => ({hour:String(Math.min(23,safeNumber(r.hour))).padStart(2,'0'),n:safeNumber(r.n)}));
      data.legacy_hourly = (raw.legacy_hourly || []).map(r => ({hour:String(Math.min(23,safeNumber(r.hour))).padStart(2,'0'),n:safeNumber(r.n)}));
      data.channel_installs = (raw.channel_installs || []).map(r => ({channel:escapeText(r.channel),n:safeNumber(r.n)}));
      if (raw.multi_tools) data.multi_tools = { single_tool_users:safeNumber(raw.multi_tools.single_tool_users), dual_tool_users:safeNumber(raw.multi_tools.dual_tool_users), multi_tool_users:safeNumber(raw.multi_tools.multi_tool_users), avg_tools_per_user:Number.isFinite(Number(raw.multi_tools.avg_tools_per_user)) ? Math.max(0,Number(raw.multi_tools.avg_tools_per_user)) : 0, combos:(raw.multi_tools.combos || []).map(c => ({combo:escapeText(c.combo),count:safeNumber(c.count)})) };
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
    async function loadData() {
      const key = document.getElementById('dashboard-key').value;
      if (!key) return;
      try {
        const statsUrl = '/stats';
        const res = await fetch(statsUrl, {headers:{'x-carlos-key':key},cache:'no-store'});
        const data = safeStats(await res.json());
        if (!data.ok) {
          document.getElementById('update-time').innerText = '鉴权未通过或接口错误';
          return;
        }

        document.getElementById('update-time').innerText = new Date(data.generated_at).toLocaleString();
        document.getElementById('total-installs').innerText = data.totals.installs_total || 0;
        document.getElementById('new-installs').innerText = data.totals.installs_new || 0;
        document.getElementById('upgrade-installs').innerText = data.totals.installs_upgrade || 0;
        document.getElementById('dau').innerText = data.totals.dau || 0;
        document.getElementById('wau').innerText = data.totals.wau || 0;
        const mauNode = document.getElementById('mau');
        if (mauNode) mauNode.innerText = data.totals.mau || 0;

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
        setLifecycleText('lifecycle-retention-7d-sub', '安装满 7 天队列 ' + (ret7.cohort || 0) + ' 台 · 留存 ' + (ret7.retained || 0) + ' 台');
        setLifecycleText('lifecycle-retention-30d-sub', '安装满 30 天队列 ' + (ret30.cohort || 0) + ' 台 · 留存 ' + (ret30.retained || 0) + ' 台');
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
              '<td style="color:var(--muted);">按 AI 宿主拆分的心跳</td>' +
              '<td style="color:var(--muted);">来自 ' + hostDisplay(hk) + ' 的活跃心跳</td>' +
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

        // 渲染跨工具使用画像
        if (data.multi_tools && ['stat-single-tools', 'stat-dual-tools', 'stat-multi-tools', 'stat-avg-tools', 'combos-table'].every(id => document.getElementById(id))) {
          document.getElementById('stat-single-tools').innerText = data.multi_tools.single_tool_users || 0;
          document.getElementById('stat-dual-tools').innerText = data.multi_tools.dual_tool_users || 0;
          document.getElementById('stat-multi-tools').innerText = data.multi_tools.multi_tool_users || 0;
          document.getElementById('stat-avg-tools').innerText = (data.multi_tools.avg_tools_per_user || 1.0).toFixed(2);

          const combosTbody = document.getElementById('combos-table');
          if (!data.multi_tools.combos || data.multi_tools.combos.length === 0) {
            combosTbody.innerHTML = '<tr><td colspan="3" style="text-align:center; color:var(--muted); padding:12px;">暂无多工具协同记录（等待多工具调用触发）</td></tr>';
          } else {
            combosTbody.innerHTML = data.multi_tools.combos.map(function(c) {
              var comboArr = c.combo.split(' + ');
              var comboTags = comboArr.map(function(p) {
                return '<span class="code-tag">' + (HOST_NAMES[p] || p) + '</span>';
              }).join(' <span style="color:var(--muted); font-weight:bold;">+</span> ');
              var desc = comboArr.length > 1 ? '跨环境协同开发' : '单工具专注使用';
              return '<tr>' +
                '<td>' + comboTags + '</td>' +
                '<td style="color:var(--muted);">' + desc + '</td>' +
                '<td style="text-align:right; font-weight:700;">' + c.count + '</td>' +
              '</tr>';
            }).join('');
          }
        }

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
            const typeNames = { '~other': '历史未分类（旧分类规则）', '~unknown_extension': '其他后缀（历史未细分）', '~extensionless': '无后缀文件', '~dotfile': '隐藏配置文件', '~dockerfile': '容器构建文件', '~makefile': '构建规则', '~env': '环境配置（仅计类型）' };
            var extTag = typeNames[l.dim] || (l.dim.startsWith('~ext_') ? '.' + l.dim.slice(5) + ' <span style="color:var(--muted);">（白名单外）</span>' : l.dim.replace(/^~/, "."));
            return '<tr><td><span class="code-tag">' + extTag + '</span></td><td style="text-align:right; font-weight:600;">' + l.n + '</td></tr>';
          }).join('');
        }

        // 渲染 24 小时时段分布：优先按设备上报时区（local_hourly），历史无时区余量按访问者浏览器时区换算补入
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
              noteNode.innerText = '按各设备上报时区汇总本地时段；早期未记录时区的 ' + legacyTotal + ' 条按当前浏览器时区（' + tzName + '，' + offsetText + '）换算补入。';
            } else if (localTotal > 0) {
              noteNode.innerText = '按各设备上传时的当地时区汇总本地时段（非北京时间统一换算）。';
            } else if (legacyTotal > 0) {
              noteNode.innerText = '历史数据未记录设备时区，暂按当前浏览器时区（' + tzName + '，' + offsetText + '）换算；后续上报会按各设备当地时区统计。';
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
          geosTbody.innerHTML = '<tr><td colspan="4" style="text-align:center; color:var(--muted); padding:20px;">暂无区域数据 (等待首次上报触发)</td></tr>';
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
              '<td style="color: var(--muted); font-size: 13px;">🛡️ 仅解析省市代号，物理丢弃真实 IP</td>' +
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
            var bName = BLOCK_NAMES[b.dim] || (ruleCode && RULE_NAMES[ruleCode]) || '其他安全拦截';
            var bDesc = BLOCK_EXPLAIN[b.dim] || (ruleCode ? '命中安全规则：' + (RULE_NAMES[ruleCode] || ruleCode) : '门禁安全保护拦截');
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
            var info = TOOL_DETAIL[t.dim] || { name: '其他门禁操作', desc: '未单独命名的门禁流程内部操作。' };
            return '<tr>' +
              '<td><b>' + info.name + '</b></td>' +
              '<td style="color:var(--muted);">' + info.desc + '</td>' +
              '<td style="text-align: right; font-weight: 600;">' + t.n + '</td>' +
            '</tr>';
          }).join('');
        }
      } catch (e) {
        document.getElementById('update-time').innerText = '数据加载失败，请刷新重试';
        document.querySelectorAll('tbody').forEach(t => { if (t.innerText.includes('加载')) t.innerText = '数据加载失败，请刷新重试'; });
      }
    }
    document.getElementById('dashboard-load').addEventListener('click', loadData);
    setInterval(loadData, 30000);
  </script>
</body>
</html>`;
}
