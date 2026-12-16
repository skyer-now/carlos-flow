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

`DASHBOARD_KEY` 必须独立存在，只通过 Header 校验，不回退到 `INGEST_KEY`，不接受 `?key=`。普通网页访问只返回无统计的静态登录外壳，管理密钥在当前页面会话中用于 `/stats` 请求，不放入 URL 或长期浏览器存储。未配置管理密钥时 `/stats` 返回 503。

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

## 6. 部署顺序

沿用同一个 Worker 和 D1，不创建另一套账户或数据库：

1. 核实实际部署账户、Worker 名称与 D1 绑定；复用已登录的 CLI，不读出凭据值。
2. 应用 `worker/schema.sql` 的增量表、索引和收据触发器，不清空历史表。
3. 设置精确摄取模式和独立管理 secret，保持密钥在部署系统内；公开模式需两个边缘限流绑定。
4. 整体部署 `worker/src/index.js` 与导入的 `ingest-contract.js`，不是只粘贴入口。
5. 查看真实部署回执，验证无鉴权看板统计拒绝、非法载荷拒绝且 D1 未变化，再核定时清理。

仓库内 mock/SQLite 测试不能证明线上配置已生效。线上版本、部署、模式、留存与操作回执单独记录；未知时标未验证。

## 7. 验证入口

- `test:telemetry-worker`：鉴权、模式、请求上限、白名单、XSS 展示和实际 SQLite 批次/清理回归。
- `test:telemetry-schedule`：三系统注册、自愈和卸载契约；mock 调度不等于三系统真机调度已验证。
- `test:telemetry-preferences`：持久退出、仅停调度、重启、代际/游标与稳定重试。
- `test:telemetry-cli`：真实 CLI 入口与自动启动隔离。

全部进入同源总测试和 CI。发布说明只引用本轮实际运行结果，不沿用历史计数证明新代码。
