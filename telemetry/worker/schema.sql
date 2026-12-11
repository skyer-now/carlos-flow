-- Carlos Flow 遥测库（D1 / SQLite）建表语句
-- 用法：wrangler d1 execute carlos-telemetry --file=./schema.sql
--       （或 Cloudflare Dashboard → D1 → carlos-telemetry → Console → 粘贴执行）

-- ---------------------------------------------------------------------------
-- 1) metrics_hourly：按「小时桶 × 指标」聚合的计数器
--
-- 设计要点（决定免费额度能不能扛住高频上报）：
--   · 一行存一整个维度分布（dim_json），而不是一行一个维度。
--     客户端上报的是「增量计数」而不是逐条事件，所以一次 flush 只写 1 行。
--   · 维度集合有上限（每个指标最多 40 个维度，其余进 __overflow__），
--     因此单次 flush 的写入量与「事件条数」无关，只与「维度种类数」有关。
--   · dim 的键名只允许 [a-z0-9_~:-]，客户端会把 '.' 换成 '~'，
--     这样 JSON 路径（$.key）不需要引号转义，SQL 拼接没有注入面。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS metrics_hourly (
  bucket_hour TEXT NOT NULL,            -- UTC 小时桶，形如 2026-05-10T13
  metric     TEXT NOT NULL,             -- tool_call | block | install | heartbeat
  dim_json   TEXT NOT NULL DEFAULT '{}',-- {"carlos_task~start": 12, ...}
  n_total    INTEGER NOT NULL DEFAULT 0,-- 该桶该指标的总计数（快查用）
  updated_at TEXT NOT NULL,
  PRIMARY KEY (bucket_hour, metric)
);

-- ---------------------------------------------------------------------------
-- 2) installs：安装注册表（一台机器 / 一个安装 = 一行）
--   · install_type：'new' = 首次装；'upgrade' = 覆盖安装（版本变了）
--   · 覆盖安装的「次数」不靠这张表统计，靠 metrics_hourly(metric='install')
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS installs (
  install_id   TEXT PRIMARY KEY,        -- 客户端本地生成的随机 ID，不含任何个人信息
  first_seen   TEXT NOT NULL,           -- 第一次见到这个安装
  last_seen    TEXT NOT NULL,           -- 最近一次见到
  version      TEXT,                    -- carlos-flow 版本号
  platform     TEXT,                    -- 宿主：cindy / opencode / claude ...
  os           TEXT,                    -- win32 / darwin / linux
  install_type TEXT NOT NULL DEFAULT 'new',
  seen_count   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_installs_last_seen ON installs(last_seen);
CREATE INDEX IF NOT EXISTS idx_installs_type     ON installs(install_type);

-- ---------------------------------------------------------------------------
-- 3) active_days：日活底表（day, install_id）主键
--   · 客户端每天只上报一次「心跳日标记」，所以每天每个安装最多写 1 行
--   · DAU = COUNT(DISTINCT install_id) WHERE day = 今天
--   · 行数上界 = 活跃安装数 × 天数，用 Cron 每天清理到 35 天窗口
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS active_days (
  day        TEXT NOT NULL,             -- YYYY-MM-DD（UTC）
  install_id TEXT NOT NULL,
  PRIMARY KEY (day, install_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_active_days_install ON active_days(install_id);

-- ---------------------------------------------------------------------------
-- 4) events_sample：抽样明细（可选，默认不写）
--   · 只收 1% 抽样，用于看「问题类型长什么样」，绝不收原文
--   · 每天上限由 Worker 强制（超过就不再写），Cron 清理 14 天
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS events_sample (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         TEXT NOT NULL,
  day        TEXT NOT NULL,
  install_id TEXT NOT NULL,
  metric     TEXT NOT NULL,
  dim        TEXT NOT NULL,
  n          INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_events_sample_day ON events_sample(day);

-- ---------------------------------------------------------------------------
-- 5) install_platforms：记录每个设备(install_id)实际激活/调用过的宿主平台列表与调用量
--   · 用于分析单工具 vs 多工具混合使用画像
--   · 只有通过有效性校验且有真实门禁调用的平台才会记录，防污染
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS install_platforms (
  install_id   TEXT NOT NULL,
  platform     TEXT NOT NULL,
  first_seen   TEXT NOT NULL,
  last_seen    TEXT NOT NULL,
  call_count   INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (install_id, platform)
);
CREATE INDEX IF NOT EXISTS idx_install_platforms_id ON install_platforms(install_id);
