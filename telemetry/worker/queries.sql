-- Carlos Flow 遥测看板查询（D1 / Dashboard → SQL 查询）
-- 全部基于 telemetry/worker/schema.sql 建出来的表。
-- 注意：dim 的键名里 '.' 被换成了 '~'（carlos_task.start → carlos_task~start）。

-- ===========================================================================
-- 1) 总体安装量：新装 vs 覆盖安装
-- ===========================================================================

-- 1.1 累计装机量与构成
SELECT
  COUNT(*)                                              AS installs_total,
  SUM(CASE WHEN install_type = 'new'     THEN 1 ELSE 0 END) AS installs_new,
  SUM(CASE WHEN install_type = 'upgrade' THEN 1 ELSE 0 END) AS installs_first_seen_as_upgrade
FROM installs;

-- 1.2 覆盖安装次数（每次版本升级记一次）
SELECT
  bucket_hour,
  CAST(json_extract(dim_json, '$.upgrade') AS INTEGER) AS upgrades,
  CAST(json_extract(dim_json, '$.new')     AS INTEGER) AS fresh_installs
FROM metrics_hourly
WHERE metric = 'install'
ORDER BY bucket_hour DESC
LIMIT 30;

-- 1.3 按天看新装 / 覆盖安装
SELECT
  substr(bucket_hour, 1, 10)                           AS day,
  SUM(CAST(json_extract(dim_json, '$.new')     AS INTEGER)) AS new_installs,
  SUM(CAST(json_extract(dim_json, '$.upgrade') AS INTEGER)) AS upgrade_installs
FROM metrics_hourly
WHERE metric = 'install'
GROUP BY day
ORDER BY day DESC
LIMIT 30;

-- 1.4 当前在用版本分布（判断要不要继续维护老版本）
SELECT version, COUNT(*) AS installs
FROM installs
WHERE version IS NOT NULL
GROUP BY version
ORDER BY installs DESC;

-- 1.5 宿主 / 操作系统分布
SELECT platform, os, COUNT(*) AS installs
FROM installs
GROUP BY platform, os
ORDER BY installs DESC;

-- ===========================================================================
-- 2) 日活 / 周活 / 月活
-- ===========================================================================

-- 2.1 DAU / WAU / MAU
SELECT
  (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day  = date('now'))                    AS dau,
  (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day >= date('now', '-6 days'))         AS wau,
  (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day >= date('now', '-29 days'))        AS mau;

-- 2.2 逐日活跃趋势
SELECT day, COUNT(*) AS active_installs
FROM active_days
GROUP BY day
ORDER BY day DESC
LIMIT 30;

-- 2.3 留存：首次出现后第 7 天还在活跃的比例
WITH first_day AS (
  SELECT install_id, MIN(day) AS d FROM active_days GROUP BY install_id
)
SELECT
  f.d AS cohort_day,
  COUNT(DISTINCT f.install_id) AS cohort,
  COUNT(DISTINCT a.install_id) AS retained_d7
FROM first_day f
LEFT JOIN active_days a
  ON a.install_id = f.install_id
 AND a.day = date(f.d, '+7 days')
WHERE f.d >= date('now', '-30 days')
GROUP BY cohort_day
ORDER BY cohort_day DESC;

-- ===========================================================================
-- 3) 各工具调用次数分布（carlos_task.start / carlos_verify.run …）
-- ===========================================================================

-- 3.1 全量分布（累计）
SELECT
  je.key AS tool,
  SUM(CAST(je.value AS INTEGER)) AS calls
FROM metrics_hourly m, json_each(m.dim_json) je
WHERE m.metric = 'tool_call'
GROUP BY tool
ORDER BY calls DESC;

-- 3.2 按天看某个工具的调用量
SELECT
  substr(bucket_hour, 1, 10) AS day,
  je.key                     AS tool,
  SUM(CAST(je.value AS INTEGER)) AS calls
FROM metrics_hourly m, json_each(m.dim_json) je
WHERE m.metric = 'tool_call'
  AND je.key = 'carlos_task~start'
GROUP BY day, tool
ORDER BY day DESC
LIMIT 30;

-- 3.3 逐小时看总量（看高峰时段）
SELECT
  bucket_hour,
  SUM(CAST(je.value AS INTEGER)) AS calls
FROM metrics_hourly m, json_each(m.dim_json) je
WHERE m.metric = 'tool_call'
GROUP BY bucket_hour
ORDER BY bucket_hour DESC
LIMIT 48;

-- ===========================================================================
-- 4) 拦截次数与问题类型分布
--    dim 取值来自仓库里既有的判定口径（不新增分类）：
--      机械门禁：no_card / scope_violation / dangerous_shell / system_protected /
--                system_tamper / shell_tool_no_card / shell_tool_out_of_scope /
--                shell_redirect_no_card / shell_redirect_out_of_scope /
--                inline_script_write_no_card / no_path / invalid_path
--      卡片侧：blocked / verdict_denied / claim_denied / new_files_boundary_violation /
--              doc_baseline_failed / dispatch_project_root_missing /
--              dispatch_project_root_mismatch / activation_gate_held / falsify_denied …
-- ===========================================================================

-- 4.1 累计拦截分布（Top N）
SELECT
  je.key AS kind,
  SUM(CAST(je.value AS INTEGER)) AS hits
FROM metrics_hourly m, json_each(m.dim_json) je
WHERE m.metric = 'block'
GROUP BY kind
ORDER BY hits DESC;

-- 4.2 按天看拦截分布
SELECT
  substr(bucket_hour, 1, 10) AS day,
  je.key                     AS kind,
  SUM(CAST(je.value AS INTEGER)) AS hits
FROM metrics_hourly m, json_each(m.dim_json) je
WHERE m.metric = 'block'
GROUP BY day, kind
ORDER BY day DESC, hits DESC
LIMIT 200;

-- 4.3 拦截率参考：拦截数 / 工具调用数（同一小时桶内对比）
WITH calls AS (
  SELECT bucket_hour, SUM(CAST(je.value AS INTEGER)) AS n
  FROM metrics_hourly m, json_each(m.dim_json) je
  WHERE m.metric = 'tool_call' GROUP BY bucket_hour
), blocks AS (
  SELECT bucket_hour, SUM(CAST(je.value AS INTEGER)) AS n
  FROM metrics_hourly m, json_each(m.dim_json) je
  WHERE m.metric = 'block' GROUP BY bucket_hour
)
SELECT
  c.bucket_hour,
  c.n AS tool_calls,
  COALESCE(b.n, 0) AS blocks,
  ROUND(100.0 * COALESCE(b.n, 0) / c.n, 2) AS block_rate_pct
FROM calls c
LEFT JOIN blocks b ON b.bucket_hour = c.bucket_hour
ORDER BY c.bucket_hour DESC
LIMIT 48;

-- ===========================================================================
-- 5) 额度自检（每天跑一次，确认还在免费额度内）
-- ===========================================================================
SELECT
  (SELECT COUNT(*) FROM metrics_hourly) AS metric_rows,
  (SELECT COUNT(*) FROM active_days)     AS active_day_rows,
  (SELECT COUNT(*) FROM installs)       AS install_rows,
  (SELECT COUNT(*) FROM events_sample)  AS sample_rows;
