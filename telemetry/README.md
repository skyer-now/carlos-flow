# 公版遥测：数据边界、退出与接收端部署

## 1. 默认行为

公版 CLI 保留默认启用、默认尝试注册每 30 分钟系统调度的策略。全局安装、产品 init 和已安装钩子可按 6 小时节流拉起独立上传器；CI、测试隔离及内部设备不自动启动。上传器失败不改变门禁判定，也不弹出任务向导。

默认接收地址是 `https://telemetry.hellol.net/e`。不设置 `CARLOS_FLOW_TELEMETRY_URL` 并不等于关闭；自建接收端可覆盖该变量。

上传器只将本地审计映射为有限枚举与计数，不发送代码、完整文件路径、文件名、Prompt、命令正文、命令输出或凭据。随机 `install_id` 不绑定硬件和账户，也不能证明真实人数。地区只取接收端 Cloudflare 国家代号，不持久化 IP。

## 2. 持久退出与仅卸载调度

从当前 npm 包运行：

```bash
node <npm-global-root>/carlos-flow/telemetry/uploader/telemetry-push.mjs --disable
node <npm-global-root>/carlos-flow/telemetry/uploader/telemetry-push.mjs --enable
node <npm-global-root>/carlos-flow/telemetry/uploader/telemetry-push.mjs --uninstall-schedule
node <npm-global-root>/carlos-flow/telemetry/uploader/telemetry-push.mjs --install-schedule
```

- `--disable`：先持久记录关闭，再清遥测待发状态并尝试卸载本工具调度。阻止后续启动和新的发送发起；已经发出的请求无法撤回。即使卸载失败，后续进程也按关闭状态退出，返回实际错误。
- `--enable`：明确启用，重新建立当前文件末尾采集基线，不补传关闭期历史，也不发送关闭前积压计数。
- `--uninstall-schedule`：持久记录仅停调度。后续 init、钩子和升级不会自行重装；仍可明确手动运行上传器。
- `--install-schedule`：明确恢复系统调度，不等于本次立刻上报。
- `--dry-run`：只说明将执行什么，不改变偏好、调度或游标。
- `CARLOS_FLOW_TELEMETRY=0` / `DO_NOT_TRACK=1`：上传器记录持久关闭；bootstrap 不启动上传器。若仅在临时终端设置变量，不能假定已运行的系统调度继承它，应使用持久关闭命令。

偏好文件为 `$CARLOS_FLOW_HOME/telemetry-preferences.json`；与上传游标分开，以短锁、generation/revision 防止旧进程覆盖新退出决定。原始门禁审计从不删除。锁或偏好损坏时拒绝启动，不猜测为启用。

## 3. 接收端两种模式

| 模式 | 配置 | 行为 |
|---|---|---|
| 私有接收端 | `INGEST_KEY` secret | 必须通过 `x-carlos-key` 验证，客户端用 `CARLOS_FLOW_TELEMETRY_KEY` 提供；缺配置返回 503，缺失或错误密钥返回 401 |
| 显式匿名摄取 | `PUBLIC_INGEST = "1"`，不设置 `INGEST_KEY` | 维护者明确开启公开收集，必须具备可信边缘限流绑定及 D1 原子额度守卫 |
| 配置缺失或歧义 | 两者皆无或同时配置 | 503，不能因为没配密钥就自动公开 |

任何模式都不在公开 npm 包嵌入共享密钥。匿名模式不证明真实客户端身份；白名单、限流和配额降低垃圾灌入风险，不构成完全防伪。

`DASHBOARD_KEY` 必须独立存在，只通过 Header 校验，不回退到 `INGEST_KEY`，不接受 `?key=`。在未关闭管理入口时，普通网页访问只返回无统计的静态登录外壳，管理密钥在当前页面会话中用于 `/stats` 请求，不放入 URL 或长期浏览器存储；未配置管理密钥时 `/stats` 返回 503。当前部署配置设置 `ADMIN_ENTRY_DISABLED = "1"` 时，`/`、`/dashboard`、`/stats` 统一返回 404，管理页面与统计接口不对外暴露；`/health` 与公开摄取 `/e` 保持可用。若要重新开放管理入口，需先配置 Cloudflare Access/Zero Trust 或 IP allowlist，再显式将 `ADMIN_ENTRY_DISABLED` 设为非 `1` 并重新部署。

## 4. 有界摄取与可靠重试

写入前逐块计量实际请求字节，最大 256 KiB；最多 500 条事件，有限事件类型、维度、字段长度、安全整数和时间窗口。非法载荷在写库前拒绝，超限 413，频率/总额度拒绝 429 并带 `Retry-After`。

边缘限流基于可信 Cloudflare 来源，不以客户端自报的 install_id 作强身份。边缘绑定不是跨机房全局硬上限；D1 收据触发器另提供每日新批次数额度。批次 ID 是稳定内容 SHA-256，不是认证签名。历史日标记按原批次时间校验，重试接收时不将已过留存窗口的旧日桶重新写入。唯一收据、所有统计写入和全局配额在同一个 D1 原子 batch 内，重复批次不重复累计。

客户端待重试载荷保持批次 ID；遵守真实退避时间和 `Retry-After`。不把 HTTP 成功但回执未知视为可靠完成；超过接收端时间窗口的历史不能无限重放。

## 5. 数据留存与统计口径

`scheduled` 实际清理：

- `active_days`：35 个日桶；
- `metrics_hourly`：90 天；
- `events_sample`：14 天（默认不启用采样）；
- 批次收据和额度表：8 天，长于 7 天重试窗口。

`installs` 与 `install_platforms` 保留累计设备记录，不因上述窗口自动删除。看板的事件总量属于当前留存窗口，不宣称永久累计；日活与时段仅按有效接收数据计算，离线积压不得冒称实时使用。

看板统计口径：

- 「有调用的设备」以 `install_platforms` 中是否有记录为准；只上报安装与存活心跳、没有任何调用记录的一次性安装（扫描器/镜像等）单列为「仅装包未调用」。
- DAU/WAU/MAU、平均活跃天数、7/30 日留存、平均存活时长和最近上报分布只统计有调用的设备；看板同时保留全部今日活跃数供核对。
- 7/30 日留存按活跃日计算：首个活跃日（首次上报日与最早活跃日中较早者）满 7/30 天后仍有活跃记录才计入留存；平均存活时长为已观测跨度，仍在用设备只算到最近上报。
- 事件类指标（工具调用、拦截、时段、漏斗、版本/系统分布等）属于 `metrics_hourly` 90 天留存窗口；设备与存活记录为累计；日界按 UTC。看板展示最近一次上报时间、近 24h 上报批次与近 14 天趋势。
- 「累计升级事件」取 `metrics_hourly(metric='install')` 的 `upgrade` 累计值（90 天窗口）；`installs.install_type` 只表示首次上报时为新装还是升级。
- 地区分布和渠道心跳均为上报批次累加计数，同一设备多次上报会重复计入，看板明确标注为非设备数。
- 旧版 OpenCode 触发插件上报的 `raw~carlos-flow-trigger` 宿主标识在统计展示层归并到 `opencode`。
- 「有调用设备」的版本分布与操作系统分布同样排除仅装包未调用安装。
- 核心流程漏斗按近 7 天 / 近 30 天窗口统计 `tool_call` 事件次数（未按任务/设备去重，文档任务开卡并入开任务卡）：开任务卡 → 认领 → 保存结果 → 运行验证 → 给出裁定，转化率以开卡次数为基准。
- `/stats` 的独立查询并行执行，并把 8 类指标维度合并为一次分组扫描；`metrics_hourly(metric, bucket_hour)` 索引配合 90 天窗口查询；同一 D1 绑定的统计结果在 isolate 内缓存 5 分钟，看板每 5 分钟自动刷新（页面隐藏时不请求），任意新批次写入或定时清理后立即失效。
- 上报状态（最近一次上报、近 24h 上报批次/设备数）只统计有调用设备，避免被一次性扫描器推到最新时间。
- 接收契约增加单批总量上限（1,000,000）与单组维度上限（128），超限返回 413 且不写库；客户端上报的 `local_usage_hour` 仅在同批总量不超过 `usage_observation` 时采信，否则丢弃并按上传时区回退。
- 上传器对超过七天重试窗口的 pending 批次自动丢弃并继续扫描新数据，避免采集永久停在上报失败循环；对接收端确定性拒绝（HTTP 400/413/422）的批次同样直接丢弃并重置退避，401/403/408/429 与 5xx 仍保留重试。
- 新版上传器按 `usage_observation` 记录自身发生时间在本地计算 `local_usage_hour` 并上报；Worker 检测到客户端已上报该指标时不再按上传时区重复生成，旧客户端仍由服务端兜底。新客户端不发送事件原文或绝对时间，仅保留 24 个本地小时桶计数。

## 6. 部署顺序

沿用同一个 Worker 和 D1，不创建另一套账户或数据库：

1. 核实实际部署账户、Worker 名称与 D1 绑定；复用已登录的 CLI，不读出凭据值。公开仓库中的 `wrangler.toml` 只是占位模板，真实 Worker 名、D1 ID、Rate Limit namespace 与部署配置放在仓库外的私有运维目录，不提交。
2. 应用 `worker/schema.sql` 的增量表、索引和收据触发器，不清空历史表。
3. 设置精确摄取模式和独立管理 secret，保持密钥在部署系统内；公开模式需两个边缘限流绑定；生产配置使用 `PUBLIC_INGEST = "1"`、`ADMIN_ENTRY_DISABLED = "1"`、`workers_dev = false`。
4. 用私有配置整体部署 `worker/src/index.js` 与导入的 `ingest-contract.js`，不是只粘贴入口。
5. 查看真实部署回执，验证管理入口 `/dashboard`、`/stats` 与根路径返回 404（或受 Access 保护）、公开 `/e` 非法载荷拒绝且 D1 未变化、`/health` 可用，再核定时清理。

仓库内 mock/SQLite 测试不能证明线上配置已生效。线上版本、部署、模式、留存与操作回执单独记录；未知时标未验证。

## 7. 真实使用链路与诊断

真实使用记录新增于 `gate-usage`，由共享核心与宿主钩子输出有限标签；`usage_observation` 分开统计允许、拒绝与异常，不冒充已执行写入或既有审计事件数。npm MCP 配置使用独立 `mcp-start.mjs` 启动器，离线 `.cindy` 核心不启动联网。系统调度显式保持 home，并读取本地私密运行配置；失败、过期和坏行有脱敏诊断，详见 [可靠性边界与诊断](../docs/TELEMETRY_DELIVERY.md)。

`telemetry-push.mjs --status` 只读输出最近确认、待发数量与失败原因，不输出密钥或载荷。旧用户需升级及更新已生成宿主配置；不能把本地测试通过等同于全部设备已接收。

## 8. 验证入口

- `test:telemetry-worker`：鉴权、模式、请求上限、白名单、XSS 展示和实际 SQLite 批次/清理回归。
- `test:telemetry-schedule`：三系统注册、自愈和卸载契约；mock 调度不等于三系统真机调度已验证。
- `test:telemetry-preferences`：持久退出、仅停调度、重启、代际/游标与稳定重试。
- `test:telemetry-cli`：真实 CLI 入口与自动启动隔离。

全部进入同源总测试和 CI。发布说明只引用本轮实际运行结果，不沿用历史计数证明新代码。
