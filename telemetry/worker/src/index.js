export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. 根目录 / 或 /dashboard 直接展示中文可视化网页看板
    if (url.pathname === "/" || url.pathname === "/dashboard") {
      return htmlResponse(dashboardHtml());
    }

    // 2. 健康检查
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ ok: true, env: env.ENV_NAME || "prod", ts: new Date().toISOString() });
    }

    // 3. API 统计接口
    if (request.method === "GET" && url.pathname === "/stats") {
      try {
        return jsonResponse(await buildStats(env));
      } catch (e) {
        return jsonResponse({ ok: false, error: String((e && e.message) || e) }, 500);
      }
    }

    // 4. 遥测上报入口 /e
    if (url.pathname === "/e") {
      if (request.method !== "POST") return jsonResponse({ ok: false, error: "method not allowed" }, 405);

      try {
        const body = await request.json();
        const client = body && typeof body.client === "object" ? body.client : null;
        const events = Array.isArray(body && body.events) ? body.events : null;
        if (!client || !events) return jsonResponse({ ok: false, error: "bad envelope" }, 400);

        const installId = typeof client.install_id === "string" ? client.install_id : "";
        const version = typeof client.version === "string" ? client.version : "";
        const platform = typeof client.platform === "string" ? client.platform : "unknown";
        const channel = typeof client.channel === "string" && client.channel ? client.channel : "npm_cli";
        const os = typeof client.os === "string" ? client.os : "unknown";
        const now = Date.now();
        const today = new Date(now).toISOString().slice(0, 10);
        const bucketHour = new Date(now).toISOString().slice(0, 13);

        // 核心技术：在边缘节点直接解析国家与省份代码（ISO 3166-2），真实 IP 物理丢弃不存库
        const cf = request.cf || {};
        const country = typeof cf.country === "string" ? cf.country : "XX";
        // 优先取 regionCode (如 GD, BJ, SH)，回退取 region
        const regionRaw = typeof cf.regionCode === "string" && cf.regionCode ? cf.regionCode : (typeof cf.region === "string" ? cf.region : "");
        const regionClean = regionRaw.toUpperCase().replace(/^CN-/, "").trim();
        const geoTag = country + (regionClean ? "-" + regionClean : "");

        let installType = null;
        for (const ev of events) {
          if (ev.t === "install") {
            installType = ev.m === "upgrade" ? "upgrade" : "new";
          }
        }

        if (installId) {
          await env.DB.prepare(`
            INSERT INTO installs (install_id, first_seen, last_seen, version, platform, os, install_type, seen_count)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1)
            ON CONFLICT(install_id) DO UPDATE SET
              last_seen = excluded.last_seen,
              version = excluded.version,
              platform = excluded.platform,
              os = excluded.os,
              seen_count = installs.seen_count + 1
          `).bind(installId, new Date(now).toISOString(), new Date(now).toISOString(), version, platform + ":" + channel, os, installType || "new").run();

          await env.DB.prepare(`
            INSERT OR IGNORE INTO active_days (day, install_id) VALUES (?1, ?2)
          `).bind(today, installId).run();
        }

        for (const ev of events) {
          if (ev.t === "tool_call" || ev.t === "block" || ev.t === "heartbeat" || ev.t === "install") {
            const metric = ev.t;
            const dim = ev.m;
            const count = Number(ev.n) || 1;
            await env.DB.prepare(`
              INSERT INTO metrics_hourly (bucket_hour, metric, dim_json, n_total, updated_at)
              VALUES (?1, ?2, json_object(?3, ?4), ?4, ?5)
              ON CONFLICT(bucket_hour, metric) DO UPDATE SET
                dim_json = json_set(metrics_hourly.dim_json, '$.' || ?3, COALESCE(json_extract(metrics_hourly.dim_json, '$.' || ?3), 0) + ?4),
                n_total = metrics_hourly.n_total + ?4,
                updated_at = ?5
            `).bind(bucketHour, metric, dim, count, new Date(now).toISOString()).run();
          }
        }

        // 自动累加地理位置心跳（按两字母国家/省份代码脱敏枚举）
        if (country && country !== "XX") {
          await env.DB.prepare(`
            INSERT INTO metrics_hourly (bucket_hour, metric, dim_json, n_total, updated_at)
            VALUES (?1, 'geo', json_object(?2, 1), 1, ?3)
            ON CONFLICT(bucket_hour, metric) DO UPDATE SET
              dim_json = json_set(metrics_hourly.dim_json, '$.' || ?2, COALESCE(json_extract(metrics_hourly.dim_json, '$.' || ?2), 0) + 1),
              n_total = metrics_hourly.n_total + 1,
              updated_at = ?3
          `).bind(bucketHour, geoTag, new Date(now).toISOString()).run();
        }

        return jsonResponse({ ok: true, accepted: events.length });
      } catch (e) {
        return jsonResponse({ ok: false, error: e.message }, 500);
      }
    }

    return jsonResponse({ ok: false, error: "not found" }, 404);
  }
};

async function buildStats(env) {
  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 6 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const monthAgo = new Date(Date.now() - 29 * 24 * 3600 * 1000).toISOString().slice(0, 10);

  const totals = await env.DB.prepare(`SELECT
       (SELECT COUNT(*) FROM installs) AS installs_total,
       (SELECT COUNT(*) FROM installs WHERE install_type = 'new') AS installs_new,
       (SELECT COUNT(*) FROM installs WHERE install_type = 'upgrade') AS installs_upgrade,
       (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day = ?1) AS dau,
       (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day >= ?2) AS wau,
       (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day >= ?3) AS mau`).bind(today, weekAgo, monthAgo).all();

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

  const rowsOf = (res) => (res && Array.isArray(res.results) ? res.results : []);
  return {
    ok: true,
    generated_at: new Date().toISOString(),
    totals: rowsOf(totals)[0] || { installs_total: 0, installs_new: 0, installs_upgrade: 0, dau: 0, wau: 0, mau: 0 },
    tool_calls: rowsOf(tools),
    blocks: rowsOf(blocks),
    heartbeats: rowsOf(heartbeats),
    geos: rowsOf(geos),
  };
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" }
  });
}

function htmlResponse(html) {
  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" }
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
    .channel-cindy { background: rgba(74, 222, 128, 0.15); color: #4ade80; }
    .channel-wb { background: rgba(251, 191, 36, 0.15); color: #fbbf24; }
    .channel-fork { background: rgba(192, 132, 252, 0.15); color: #c084fc; }
    .danger-tag { color: var(--danger); }
    .loading { text-align: center; color: var(--muted); padding: 40px; }
  </style>
</head>
<body>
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
      <div class="stat-sub">近 7 天活跃 (WAU): <b id="wau">0</b></div>
    </div>
    <div class="card" style="margin-bottom:0;">
      <div class="stat-label">📊 累计门禁调用总数</div>
      <div class="stat-value" style="color: var(--accent);" id="total-calls">0</div>
      <div class="stat-sub">各平台工具调用与任务执行</div>
    </div>
    <div class="card" style="margin-bottom:0;">
      <div class="stat-label">🚫 累计规则拦截总数</div>
      <div class="stat-value" style="color: var(--danger);" id="total-blocks">0</div>
      <div class="stat-sub">未开卡 / 越界 / 危险操作拦截</div>
    </div>
  </div>

  <div class="card">
    <h2 style="font-size: 16px; margin: 0 0 16px 0;">🌐 下载渠道与衍生版本分布 (公网 npm / Cindy / WorkBuddy / 第三方改版)</h2>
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

  <!-- 全球地区与中国省份脱敏分布 -->
  <div class="card">
    <h2 style="font-size: 16px; margin: 0 0 16px 0;">🌍 全球地区与中国省份分布 (IP 边缘级物理脱敏，细化到省/直辖市)</h2>
    <table>
      <thead>
        <tr>
          <th>国家与省份代码</th>
          <th>归属地区 / 省份名称</th>
          <th>脱敏合规说明</th>
          <th style="text-align: right;">累计心跳活跃</th>
        </tr>
      </thead>
      <tbody id="geos-table">
        <tr><td colspan="4" class="loading">正在加载地区分布...</td></tr>
      </tbody>
    </table>
  </div>

  <div class="tables-grid">
    <div class="card">
      <h2 style="font-size: 16px; margin: 0 0 16px 0;">🚫 拦截问题类型排名 (Top 拦截原因)</h2>
      <table>
        <thead>
          <tr>
            <th>拦截原因代号</th>
            <th>中文通俗解释</th>
            <th style="text-align: right;">拦截次数</th>
          </tr>
        </thead>
        <tbody id="blocks-table">
          <tr><td colspan="3" class="loading">正在加载数据...</td></tr>
        </tbody>
      </table>
    </div>

    <div class="card">
      <h2 style="font-size: 16px; margin: 0 0 16px 0;">⚙️ 门禁操作调用分布</h2>
      <table>
        <thead>
          <tr>
            <th>操作分类</th>
            <th>功能说明</th>
            <th style="text-align: right;">调用次数</th>
          </tr>
        </thead>
        <tbody id="tools-table">
          <tr><td colspan="3" class="loading">正在加载数据...</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <script>
    // 中国省份代码映射字典 (ISO 3166-2:CN)
    const CN_PROVINCES = {
      "BJ": "北京市", "TJ": "天津市", "HE": "河北省", "HB": "河北省", "SX": "山西省", "NM": "内蒙古自治区", "NMG": "内蒙古自治区",
      "LN": "辽宁省", "JL": "吉林省", "HL": "黑龙江省", "HLJ": "黑龙江省",
      "SH": "上海市", "JS": "江苏省", "ZJ": "浙江省", "AH": "安徽省", "FJ": "福建省", "JX": "江西省", "SD": "山东省",
      "HA": "河南省", "HEN": "河南省", "HUB": "湖北省", "HUN": "湖南省", "HN": "湖南/河南",
      "GD": "广东省", "GX": "广西壮族自治区", "HI": "海南省", "HAI": "海南省",
      "CQ": "重庆市", "SC": "四川省", "GZ": "贵州省", "YN": "云南省", "XZ": "西藏自治区",
      "SN": "陕西省", "SHA": "陕西省", "GS": "甘肃省", "QH": "青海省", "NX": "宁夏回族自治区", "XJ": "新疆维吾尔自治区",
      "HK": "中国香港特别行政区", "MO": "中国澳门特别行政区", "TW": "中国台湾省"
    };

    const GEO_NAMES = {
      "CN": "中国", "HK": "中国香港", "TW": "中国台湾", "MO": "中国澳门",
      "US": "美国", "JP": "日本", "SG": "新加坡", "GB": "英国",
      "DE": "德国", "FR": "法国", "KR": "韩国", "CA": "加拿大", "AU": "澳大利亚"
    };

    const CHANNEL_INFO = {
      "npm_cli": { name: "公网官方版 (npm CLI / Claude / Kimi / OpenCode)", desc: "GitHub 公网开源官方分发", cls: "channel-npm" },
      "cindy": { name: "Cindy 官方插件版", desc: "Cindy 插件市场官方渠道 (零联网纯本地产物汇总)", cls: "channel-cindy" },
      "workbuddy": { name: "WorkBuddy 官方专版", desc: "WorkBuddy 本地桌面专用渠道", cls: "channel-wb" },
      "external_fork": { name: "第三方修改/衍生版 (Fork / 搬运二次修改)", desc: "非三版官方指纹，检测到被他人复制后改版运行", cls: "channel-fork" }
    };

    const BLOCK_EXPLAIN = {
      "no_card": "未开卡直接修改代码",
      "no_card_blocked": "未开卡直接修改代码",
      "scope_violation": "修改未授权的文件（越界）",
      "dangerous_shell": "高危破坏性命令 (如强推/重置)",
      "git_force_push": "强制推送到远端仓库 (git push -f)",
      "git_reset_hard": "丢弃本地未提交代码 (git reset --hard)",
      "shell_redirect_no_card": "用 echo 命令行偷写文件",
      "inline_script_write_no_card": "用 python/node 脚本偷写文件",
      "system_tamper": "试图篡改门禁自身脚本或配置",
      "system_protected": "系统保护文件禁止触碰",
      "verdict_denied": "证据不充分拒绝结案",
      "blocked": "规则引擎硬阻断"
    };

    const TOOL_EXPLAIN = {
      "carlos_task~start": "提交任务卡开卡",
      "carlos_task~claim": "认领执行或审查角色",
      "carlos_task~dispatch": "派发子代理执行",
      "carlos_task~snapshot": "改动前基线快照",
      "carlos_verify~run": "执行代码真实验证",
      "carlos_verify~falsify": "负对照检验测试判别力",
      "carlos_review~verdict": "完成双轴复核并裁定结案",
      "carlos_review~submit": "提交规范或验收单轴审查"
    };

    async function loadData() {
      try {
        const res = await fetch('/stats');
        const data = await res.json();
        if (!data.ok) return;

        document.getElementById('update-time').innerText = new Date(data.generated_at).toLocaleString();
        document.getElementById('total-installs').innerText = data.totals.installs_total || 0;
        document.getElementById('new-installs').innerText = data.totals.installs_new || 0;
        document.getElementById('upgrade-installs').innerText = data.totals.installs_upgrade || 0;
        document.getElementById('dau').innerText = data.totals.dau || 0;
        document.getElementById('wau').innerText = data.totals.wau || 0;

        let totalCalls = 0;
        (data.tool_calls || []).forEach(r => totalCalls += r.n);
        document.getElementById('total-calls').innerText = totalCalls;

        let totalBlocks = 0;
        (data.blocks || []).forEach(r => totalBlocks += r.n);
        document.getElementById('total-blocks').innerText = totalBlocks;

        // 渲染三大渠道心跳分布
        const channelsTbody = document.getElementById('channels-table');
        const channelCounts = { npm_cli: 0, cindy: 0, workbuddy: 0, external_fork: 0 };
        (data.heartbeats || []).forEach(h => {
          if (h.dim.startsWith('channel~')) {
            const ch = h.dim.replace('channel~', '');
            if (channelCounts[ch] !== undefined) {
              channelCounts[ch] += h.n;
            } else {
              channelCounts.external_fork += h.n;
            }
          } else if (h.dim === 'day') {
            channelCounts.npm_cli += h.n;
          }
        });

        channelsTbody.innerHTML = Object.entries(CHANNEL_INFO).map(function(pair) {
          var k = pair[0]; var info = pair[1];
          return '<tr>' +
            '<td><span class="channel-tag ' + info.cls + '">' + k + '</span></td>' +
            '<td><b>' + info.name + '</b></td>' +
            '<td style="color: var(--muted);">' + info.desc + '</td>' +
            '<td style="text-align: right; font-weight: 700; font-size: 16px;">' + (channelCounts[k] || 0) + '</td>' +
          '</tr>';
        }).join('');

        // 渲染国家与省份分布
        const geosTbody = document.getElementById('geos-table');
        if (!data.geos || data.geos.length === 0) {
          geosTbody.innerHTML = '<tr><td colspan="4" style="text-align:center; color:var(--muted); padding:20px;">暂无区域数据 (等待首次上报触发)</td></tr>';
        } else {
          geosTbody.innerHTML = data.geos.map(function(g) {
            var parts = g.dim.split('-');
            var countryCode = parts[0];
            var regCode = parts[1] || '';
            var displayName = '';
            
            if (countryCode === 'CN') {
              var provName = CN_PROVINCES[regCode] || regCode;
              displayName = '中国 · ' + (provName ? provName : '其他地区');
            } else {
              var cName = GEO_NAMES[countryCode] || countryCode;
              displayName = cName + (regCode ? ' (' + regCode + ')' : '');
            }

            return '<tr>' +
              '<td><span class="code-tag">' + g.dim + '</span></td>' +
              '<td><b>' + displayName + '</b></td>' +
              '<td style="color: var(--muted); font-size: 13px;">🛡️ 仅解析国家与省份代号，物理丢弃真实 IP</td>' +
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
            return '<tr>' +
              '<td><span class="code-tag danger-tag">' + b.dim + '</span></td>' +
              '<td>' + (BLOCK_EXPLAIN[b.dim] || '门禁安全保护拦截') + '</td>' +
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
            return '<tr>' +
              '<td><span class="code-tag">' + t.dim + '</span></td>' +
              '<td>' + (TOOL_EXPLAIN[t.dim] || '常规门禁操作') + '</td>' +
              '<td style="text-align: right; font-weight: 600;">' + t.n + '</td>' +
            '</tr>';
          }).join('');
        }
      } catch (e) {
        console.error(e);
      }
    }
    loadData();
    setInterval(loadData, 30000);
  </script>
</body>
</html>`;
}
