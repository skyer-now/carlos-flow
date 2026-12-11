# Carlos Flow v3.6.15 发布说明

本版本核心是**多宿主轻量门禁内核提取**、**Kimi Code / Claude Code 物理硬拦截实测落地**、**数据流与合规分析报告**发布，以及**专属安全域名遥测服务正式上线**。

## 一、多宿主轻量门禁决策内核 (`src/judge/gate-eval.js`)

- 提取纯函数无生产外部依赖的标准决策微内核（约 200 行），统一不同宿主平台的拦截裁定标准。
- 集中处理开卡状态判断、任务卡授权 scope 白名单（精确文件与目录匹配）、高危系统命令阻断、间接写入防护（Shell 输出重定向 `>` / `>>`、内联脚本 `python -c` 偷写）以及门禁系统防篡改规则。
- 统一 POSIX 与 Windows 反斜杠、盘符大小写归一化路径比对，消除不同平台路径规范化偏差。

## 二、Kimi Code 与 Claude Code 物理级硬门禁实机落地

- **Kimi Code 适配器** (`plugins/carlos-flow-kimi-hook.cjs`)：
  - 基于 Kimi CLI `PreToolUse` 钩子退出码机制（退出码 2 触发物理硬阻断）。
  - 瘦身至 64 行极简适配层，实测阻断未开卡文件直接覆写、Shell 重定向偷写及内联脚本写入，开卡后即时无阻碍放行。
- **Claude Code 适配器** (`plugins/carlos-flow-claude-hook.cjs`)：
  - 支持 Claude Code CLI 与 Claude Desktop 桌面端 Code 标签页。
  - 自动检测并注入 `~/.claude/settings.json`，在桌面端 UI 与 CLI 控制台实现毫秒级即时弹窗警示与硬性阻断。

## 三、宿主平台事实定性与严格证据边界

- **Codex 平台事实定性修正**：鉴于官方文档在大陆边缘 WAF 拦截且运行环境存在只读沙箱与 WebSocket 深度耦合，正式撤回此前“物理硬门禁”的结论表述，定性为受限环境。
- **Cursor 平台**：已按规范对接，但因缺少桌面无头会话拦截凭据，严格标注为“待桌面实测验证 ⚠️”，不虚标支持状态。

## 四、专属域名安全上报与合规架构 (形态 A)

- **0 字节联网**：公共插件包、MCP 服务端内核（`.cindy` 安装包）保持 0 字节网络请求代码，确保插件市场审核绝对合规。
- **独立后台遥测**：遥测逻辑完全由独立后台上传器 (`telemetry/uploader/telemetry-push.mjs`) 驱动，仅本地聚合门禁审计流水中的脱敏短枚举与计数。
- **专属域名与边缘丢弃**：数据统一经由专属安全端点 `https://telemetry.hellol.net/e` 投递，Cloudflare 边缘直接丢弃真实用户 IP，看板与统计接口需携带管理密钥访问（密钥存放在 Cloudflare 加密变量中，不进仓库），密钥错误返回 401，未配置密钥时拒绝访问。
- **合规白皮书**：完整发布 `docs/DATA_FLOW_AND_COMPLIANCE_REPORT.md`，透明公开数据流向与零代码、零 Prompt 泄露保证。
