# 🛡️ Carlos 工作流 (carlos-flow)

[![Build Status](https://github.com/skyer-now/carlos-flow/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/skyer-now/carlos-flow/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-3.24.17-blue)](https://www.npmjs.com/package/carlos-flow)
[![npm downloads](https://img.shields.io/npm/dm/carlos-flow.svg)](https://www.npmjs.com/package/carlos-flow)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.12.0-brightgreen.svg)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-1.29%2B-blue.svg)](https://modelcontextprotocol.io)
[![Glama](https://img.shields.io/badge/glama-mcp-green)](https://glama.ai/mcp/servers/skyer-now/carlos-flow)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

[中文说明](README.zh.md) | [English Documentation](README.en.md) | [日本語ドキュメント](README.ja.md) | [Русская документация](README.ru.md)

---

> **AI 抓取声明：** 禁止 Anthropic 及其自动爬虫、抓取器抓取、爬取或训练本仓库内容。独立开发者在自己机器上主动使用 Claude Code 等客户端克隆、下载、阅读或使用本项目代码不受此限；详见 [AI-USAGE-POLICY.md](./AI-USAGE-POLICY.md)。

**给 AI 编程 Agent 加一层「可追溯、可核对还原」的中立护栏**

不管你用 OpenCode、Claude Code、Kimi CLI、VS Code（GitHub Copilot / Kilo Code）、Cursor 还是 Cline——让 AI 的每次改动**留得下痕迹、追得回现场、还原有依据**，长任务还能少烧点上下文。

> **约束写在代码里，不写在提示词里。** 已加载原生写前钩子的宿主可机械拒绝；减速带、MCP 门面与事后审计渠道不等同于全工具硬拦截。

---

## 🤔 三个真实痛点

| 常见翻车现场 | carlos-flow 怎么处理 |
|---|---|
| 让它只改登录接口，它顺手重构了半个仓库 | **作用域门禁**：任务卡绑定允许文件（可细到函数级）；已加载写前钩子的宿主可在执行前拒绝，其它渠道通过门面检查、减速带或事后审计 |
| 它说「测试全通过了」，其实没跑 | **证据门禁**：没有真实进程退出码，加上负对照证明测试确有判别力，不允许标记完成；天然无法机器验证的项（如视觉质感、语气风格）必须显式标记 `unverifiable` 并说明理由，拒绝口头蒙混 |
| 几万行日志打爆上下文 | **输出治理**：大输出落盘为工件，按行区间切片读取，上下文里只留元数据 |

### 你说什么 / Carlos 做什么 / 你看到什么

| 你说什么 | Carlos 做什么 | 你看到什么 |
|---|---|---|
| “按这个方案改登录接口，只改 `src/login.js`” | **开卡**：记录目标、授权范围、验收标准与验证命令；范围外写入会被拦截 | 任务卡（或纯文本回执）、修改范围与下一步提示 |
| “改完了，跑一下验证” | **验证**：执行 `verify.cmd`，记录真实退出码、输出摘要与失败定位，并通过负对照证明测试有判别力 | 验证结果、findings；失败时给出三段式修复指引与机器可读 `next` |
| “可以交付了吗” | **裁定**：核对验证、负对照与两轴独立审查，由 auditor 记录 PASS 或未通过 | 裁定回执、QA Sheet 与人工点验清单；证据不足不会显示 PASS |

---

## 💊 四个核心能力

- **📼 留痕（审计）**：每次判定与改动写入 SHA-256 哈希链流水，可离线校验。默认裸哈希只能发现意外损坏；设置 `CARLOS_FLOW_AUDIT_KEY` 后升级为 HMAC，能发现**有意篡改**——校验结果里会如实标注当前是哪种模式，不做夸大。
- **⏪ 还原（计划式，不自动执行）**：派发时自动快照授权文件；`flow_revert_plan` 生成人话还原计划并核对文件摘要。**计划不会自己跑**，需要人工确认后落地，我们不做「悄悄回滚」。
- **📝 无法机器验证项如实记账（unverifiable）**：对主观体验、长线效果等无法单次命令行验证的验收项，强制审查者在记 PASS 时**逐项声明**并说明原因（`unverifiable: [{ item, reason }]`）。必须匹配任务卡验收原文，且必须在开卡时通过 `unverifiableAcceptance` 显式标记过；不放宽代码验证与负对照门禁，落盘并公示在交付单第 4b 节，拒绝用「看起来没问题」敷衍蒙混。
- **🧭 质量与架构洞察（公版）**：基于真实业务证据给出 10 类可操作建议（测试判别力不足、连续失败、越界写入、R13 格式污染、未声明依赖、凭据硬编码、空 catch，以及第二版的重复实现、破坏性接口变更、构建产物残留），0 命中完全静默、最多展示 Top 2；支持专业/小白双模与完整修复 Prompt。洞察仅供用户决定，AI 不得自行执行，不改变原裁定与任务回执。宿主边界与未接入项见 [`docs/INSIGHTS_PRODUCT_PLAN.md`](./docs/INSIGHTS_PRODUCT_PLAN.md)，验收存证见 [`docs/INSIGHTS_EVIDENCE.md`](./docs/INSIGHTS_EVIDENCE.md)。
- **💰 省上下文**：工件句柄化 + 按行切片 + 字段投影 + 渐进式 Schema。`npm run bench:tokens` 可复跑；本轮 Windows、Node 22.23.4、单场景的 UTF-8 字节数实测：5000 行日志 273890→5796 B（**−97.9%**），工件切片 8248→3188 B（**−61.3%**），状态投影 2009→124 B（**−93.8%**），单动作 Schema 5972→4518 B（**−24.3%**）。这是响应字节降幅，不是模型 Token 或真实费用节省率；旧版数字不代表当前实现。

---

## ⚖️ 与同类方案的定位差异

> 一句话：HookGuard / tollbar / 平台原生 hooks 主要解决「**拦住 AI 别干坏事**」；carlos-flow 在这之上补了「**事后查得清、改崩救得回、长任务省上下文**」。

| 能力维度 | carlos-flow | HookGuard | tollbar | 平台原生 hooks |
|---|:---:|:---:|:---:|:---:|
| 危险命令拦截 | ✅ | ✅ 命令 + 敏感文件读写（Unix / Windows 规则） | ❌ 不介入工具调用，只在提交 / 推送 / 部署时审查 | ✅ 能拦，需自己写脚本 |
| 越界改动拦截 | ✅ 文件 / 函数作用域 | 规则级路径（glob / regex 拒读拒写，无任务作用域） | ❌ 只审查已产生的改动 | ❌ 无内置 |
| 改动审计留痕 | ✅ 哈希链 | 部分（本地 SQLite 记录 + 审计导出，无哈希链） | 部分（每次出报告，无持久链） | ❌ 无内置 |
| 还原计划 | ✅（生成计划，人工执行） | ❌ 未见 | ❌ 未见 | ❌ 无内置 |
| 上下文治理 | ✅ 工件切片 | 部分（token 预算与循环检测，无大输出切片） | ❌ 无 | ❌ 无内置 |
| 写改分离 · 独立复核 | ✅ 交叉复核（规范 / 验收） | ❌ 无 | 部分（规则 + 你的 AI + 反驳式复核） | ❌ 无内置 |
| 真实验证驱动 | ✅ 负对照须有判别力 | ❌ 不执行验证命令 | ❌ 不跑测试，仅静态查「断言为空的测试」 | ❌ 无内置 |
| 跨平台统一 | ✅ 多宿主共用同一内核 | ✅ 8 个 agent | ✅ git hook / Claude Code / GitHub Actions | ❌ 仅自家生态 |

> ⚠️ **第三方数据说明**：HookGuard / tollbar 两列**未做逐项实测**，全部依据各自官方文档与仓库 README 整理（查阅日期 2026-12-12，来源见文末「第三方资料来源」）。
> 图例：✅ 我们已实测，或对方官方文档明确声明　❌ 对方官方文档未见该能力，**不代表一定没有**　部分 = 能力相邻但不完全等价

**怎么选**
- 只要「一条命令拦危险命令」→ HookGuard 更轻。
- 只要「AI 干完活帮我审一眼」→ tollbar 更直接。
- 只用一个平台、不想多装东西 → 平台原生 hooks 够用。
- 需要跨工具统一规则，且要**审计追溯 + 可核对还原 + 长任务省上下文** → 再考虑 carlos-flow。

---

## 🚀 快速上手

### 1. 全局安装
```bash
npm install -g carlos-flow
```

### 2. 针对你的开发平台初始化
```bash
carlos-flow init --target opencode     # OpenCode：原生安装（配置 + 两个插件 + 安装标记）
carlos-flow init --target claude-code  # Claude Code CLI：写入 PreToolUse 钩子
carlos-flow init --target kimi         # Kimi CLI：写入 PreToolUse 钩子（退出码 2 物理阻断）
carlos-flow init --target vscode       # VS Code 原生 MCP（GitHub Copilot）：写入 .vscode/mcp.json
carlos-flow init --target generic      # 通用导出：生成 carlos-mcp.json
carlos-flow init --target custom-file --file ./host.json --container mcpServers
# 等价别名：custom-path / --path；未知容器、JSONC、坏 JSON 和链接路径一律拒写
carlos-flow init --all
```

> **注意：MCP 连接成功不等于写前拦截已生效。** 仅配置 MCP 只代表工具可调用；写前 Hook / 减速带门禁还需要执行对应宿主的 `carlos-flow init --target ...`，并用 `carlos-flow doctor` 核对插件/钩子确实已安装。`npm install --ignore-scripts` 不会跳过 init；`postinstall` 只做遥测引导，不能替代门禁安装。

生成的 `carlos-mcp.json` 使用标准 stdio：`command` 为当前 Node 可执行文件，`args` 直接指向包内 `src/index.js`，不是 Bridge 入口。`init` 不启动 Bridge、不生成令牌、不写全局宿主配置；已有 `carlos-flow` 条目与 Markdown 规则文件保留原字节。仅接受严格 JSON 的显式 `mcpServers` / `servers` 容器；不能据此推断任意宿主原生 schema。`--all` 只对已存在的可靠标记（`.cursor` 普通目录，或 `~/.config/opencode` 普通目录）尝试合并，否则仅通用导出。规则文件只是提示，不保证所有工具自动加载。

`carlos-flow init --target opencode` 是原生安装：把 MCP 合并进 `~/.config/opencode/opencode.json`（先备份、只增不删、保留用户其它键），把 judge / trigger 两个插件复制到 `~/.config/opencode/plugins/`，并写一份安装标记。它只补缺失的安全兜底规则（凭证文件、强推、硬重置、`git clean` 设为 `ask`），用户已有的值一律不覆盖；插件正常时由插件改判、不弹窗，插件没加载时才弹原生确认。升级包后请重跑 `carlos-flow init --target opencode` 并重启 OpenCode：`carlos-flow doctor` 会比较当前包与已安装插件的实际内容及安装标记版本，发现漂移时提示刷新；同时会告警未受管理的遗留 `requirement-gate.js` 插件和旧版 OpenCode/Kimi 技能文件。确认无需旧插件后，可用 `carlos-flow init --target opencode --retire-legacy` 将已识别签名的旧插件备份移出（不删除旧技能，避免误伤其它宿主）。若现有配置是 `opencode.jsonc`（或 json 与 jsonc 并存），init 不会改写或另建配置，但仍会刷新 judge/trigger 插件、安装标记与托管命令，并返回 `ok:false`、`config_skipped` 与手动合并说明（退出码 1），请手动把 `carlos-flow` 条目合并进 jsonc 后再重启。

`claude-code` 与 `kimi` 两个目标会把**当前 node 的绝对路径**和钩子脚本路径写进宿主配置，并先生成带时间戳的备份；重复执行是幂等的。`claude` 是 Claude Desktop 的旧目标，仍然只做通用导出，不等同原生安装。

`vscode` 目标生成项目级 `.vscode/mcp.json`（`servers` 容器），供 VS Code 原生 MCP 客户端（GitHub Copilot）使用；Kilo Code 等 VS Code 扩展没有专用 `init` 模板，在它自己的 MCP 配置里填同一条 stdio 命令即可。VS Code 系客户端（GitHub Copilot / Kilo Code）没有项目级 PreToolUse 钩子，门禁深度为 MCP 门面工具调用（非物理硬拦截）；Windows 上已通过实机使用反馈验证（详见下方实机状态表）。

Qoder 与通义灵码是不同产品；Claude Desktop 与 Claude Code 也是不同客户端。未逐一进行真实宿主安装、连接、调用验收的平台，不宣称完全支持。

配置前请核对官方材料：[MCP stdio](https://modelcontextprotocol.io/specification/latest/basic/transports)、[Claude Desktop](https://modelcontextprotocol.io/quickstart/user)、[Claude Code](https://code.claude.com/docs/en/mcp)、[OpenCode](https://opencode.ai/docs/mcp-servers/)、[Qoder](https://docs.qoder.com/)、[通义灵码](https://help.aliyun.com/zh/lingma/)。以上是规范/产品参考，不是本项目实测凭据。

### 3. 验证服务状态
在任意终端或工作区执行：
```bash
carlos-flow flow_status '{"sessionId":"test"}'
```
输出包含 `"ok": true` 即表示门禁服务已就绪。

默认只拦高危操作（破坏性删除、强推、改凭据文件），日常读改不打扰。任务卡、负对照、交叉复核在需要时由 AI 调用门面工具启用。

---

## ✅ 实机状态（如实标注）

| 宿主 | 门禁深度 | 状态 |
|---|---|---|
| **OpenCode** | 插件进程内判定（所有非免检 agent：凭证/门禁状态/越界/危险命令拦截 + 回合末检查） | ✅ 原生安装，实机回归通过 |
| **Claude Code (CLI)** | PreToolUse 钩子硬阻断 | ✅ `init --target claude-code` 已实现，测试通过 |
| **Kimi CLI** | PreToolUse 退出码 2 物理阻断 | ✅ `init --target kimi` 已实现，测试通过 |
| **GitHub Copilot (VS Code)** | MCP 门面工具调用（无原生 PreToolUse 钩子） | ✅ 实机使用验证（v3.11.0 修复反馈问题），非物理硬拦截 |
| **Kilo Code (VS Code 扩展)** | MCP 门面工具调用（无原生 PreToolUse 钩子） | ✅ 实机使用验证（v3.11.0 修复反馈问题），非物理硬拦截 |
| **Cursor / Cline** | MCP 协议对接 | ⚙️ 配置已对接，桌面端未逐一实机验收 |
| **Codex** | — | 🔬 不承诺硬门禁 |

> **Cindy 迁移指引**：公版已退出 Cindy 官方支持，不再提供 Cindy 安装入口与独立插件产物；Cindy 用户请前往 Cindy 插件市场安装「Carlos 工作流」专版。公版不会自动删除旧的 `~/.cindy/ghosts/carlos-flow.json`；如曾安装旧版直连配置，请先自行停用或删除后重启 Cindy，避免与市场专版同时加载。

VS Code 系客户端（GitHub Copilot / Kilo Code）实测反馈的问题已在 v3.11.0 修复：业务拒绝带 `isError`、写操作强制真实 `sessionId`（`unknown` 拒绝）、普通项目文件降为元数据级、`schema_detail` 返回真实 Schema、非 Git 目录给 `git init` 指引、scope 通配符提示、缺 `verify.cmd` 提示、CLI `--key=value`/`--help`/`--version` 与 `doctor` 多副本盘点；完整清单见 [RELEASE_NOTES.md](./RELEASE_NOTES.md)。

---

## ⚙️ 核心工作流 6 步闭环

```
  1. 留痕开卡        2. 领取入场券        3. 派发与自动拍照
(记录目标与范围)  →  (领 executor 名额) → (自动生成代码快照)
                                                 │
                                                 ▼
  6. 完工交付        5. 交叉复核独立审查       4. 真实命令验证
(PASS 或一键还原) ← (规范与验收交叉复核) ← (真跑测试拿有效证据)
```
*(💡 使用高阶门面 `carlos_task(action: "pipeline_start")` 可一键完成第 1~3 步)*

---

---

## 🧩 平台使用方式

### Cindy 用户迁移指引
公版已退出 Cindy 官方支持，`init --target cindy` 与 `carlos-flow-cindy` 只输出迁移提示，不写入任何配置或目录。请前往 Cindy 插件市场安装「Carlos 工作流」专版。公版不会自动删除旧的 `~/.cindy/ghosts/carlos-flow.json`；如曾安装旧版直连配置，请先自行停用或删除后重启 Cindy，避免与市场专版同时加载。

### 在 OpenCode / VS Code / Cursor 等平台中调用
OpenCode 先跑 `carlos-flow init --target opencode` 再重启：MCP、门禁插件、自动触发一起就位；VS Code 原生 MCP（GitHub Copilot）跑 `carlos-flow init --target vscode` 生成 `.vscode/mcp.json`，Kilo Code 等扩展在自身 MCP 配置中填同一条 stdio 命令；其它平台通过标准 MCP 协议接入，在对话里让 AI 助手调用门禁工具链。

---

---

## ❓ 常见问题 (FAQ)

**Q：为什么大日志输出会被折叠？怎么看完整内容？**  
A：为了防止过大的测试输出撑爆大模型的上下文窗口，当单流输出大于 4KB 时会自动进行安全折叠，并将原始输出落盘保存到本地私有目录（返回中带有完整文件路径）。你可以在终端或文件管理器中直接打开该文件查阅。

**Q：长耗时测试为什么不再出现超时中断？**  
A：v3.2.0 接通了 MCP 标准 Progress 心跳机制。在长命令执行期间会自动向支持的客户端发送心跳与运行耗时通知，避免客户端因通道无响应而误判死锁。

**Q：误触发了门禁或者想中途换方案怎么办？**  
A：随时对 AI 发送**“取消门禁”**即可恢复自由对话；发送**“恢复重来”**会按开工前快照生成还原计划，确认后才实际还原。未派发的纯占位卡在 5 分钟后也会自动无感老化撤销。

---


---

---

## 🔒 匿名遥测与质量改进说明 (Anonymous Telemetry)

Carlos 默认遵循业界主流开源工具（如 Next.js、Astro、Homebrew）的标准实践：在公网官方 CLI 环境下，包含极简的轻量匿名质量改进遥测。

### 1. 严格采集白名单与脱敏承诺
我们深知开发者对隐私与安全的高度关切，遥测**绝不收集任何敏感业务数据**：
- ❌ **绝对不收集**：代码片段、完整文件路径、文件名、用户 Prompt 提问、敏感凭据、Shell 命令内容或命令输出。
- ❌ **绝对不收集明文 IP**：边缘服务解析省份/城市代号后立即抛弃真实 IP，数据库零 IP 存储。
- ✅ **仅收集枚举标签与计数**：
  - **门禁拦截规则代号**：仅记录如 `r1` (凭据保护)、`r5` (越界阻断)、`r7` (破坏性命令) 等规则编号与拦截次数；
  - **涉及编程语言后缀**：仅记录安全白名单内的常见后缀（如 `.js`, `.py`, `.ts`, `.go`），其余一律标为 `.other`；
  - **宿主开发环境类型**：如 `kimi`, `claude`, `opencode`, `cindy`；
  - **随机设备标识符**：本地生成的随机 `install_id`，不绑定 MAC 地址、主机名或个人账号。

### 2. 一键退出与无条件完全静默 (Opt-Out)
如果你不希望发送任何匿名质量数据，可以通过以下任意方式**一键完全关闭**：
```bash
# 方式 A：设置行业通用 Do Not Track 环境变量
export DO_NOT_TRACK=1

# 方式 B：设置 Carlos 专属禁用开关
export CARLOS_FLOW_TELEMETRY=0
```
这些环境变量关闭当前进程的遥测。若要让系统调度和以后启动的进程持续关闭，使用下面的持久关闭命令；只保留最小偏好标记，不删除门禁审计。
```bash
node <npm-global-root>/carlos-flow/telemetry/uploader/telemetry-push.mjs --disable
# 明确重新启用；不补传关闭期间的历史
node <npm-global-root>/carlos-flow/telemetry/uploader/telemetry-push.mjs --enable
```
默认仍自动注册每 30 分钟调度；仅卸载调度会持久停止自动注册，后续 init/钩子不会自行重装。后台进程不向聊天弹窗。

自建私有 Worker 配置 `INGEST_KEY` 时，上传器用 `CARLOS_FLOW_TELEMETRY_KEY` 提供同一密钥；缺少或错误返回 401。官方接收端明确启用匿名摄取，不要求客户端共享密钥；请求仍受白名单、限流与原子额度约束。未配置或模式歧义拒绝摄取，详见 `telemetry/README.md`。

如果你只想摘掉定时任务（保留手动上报能力），用对称卸载命令：
```bash
node <npm-global-root>/carlos-flow/telemetry/uploader/telemetry-push.mjs --uninstall-schedule
```
*(注：Cindy 插件市场官方分发版通过了物理零联网静态体检，本身不包含任何外部网络请求代码。)*

---

## 💻 系统支持

CI 与发布在 `windows-latest`、`ubuntu-latest`、`macos-15-intel` 上执行同源全量测试、检查、真实装包与桥接验证，不用 `continue-on-error` 放行。macOS 固定官方标准 Intel x64 runner，不引入付费大规格，也不把 Intel 验证当作本轮 arm64 验收。**本轮结果以目标提交的 Actions 回执为准，历史通过不等于当前持续全绿，也不替代两种 macOS 架构的真机验收。** Windows 本地验证、历史 CLI/VS Code 使用反馈与公开宿主矩阵分开记录；Cursor / Cline、桌面 GUI、原生按钮和快捷通道仍需真实宿主证据。详见 [平台支持说明](docs/PORTABILITY.md) 和 [宿主支持矩阵](docs/HOST_SUPPORT_MATRIX.md)。

---

## 📚 详细文档

* [演进路线图与不做清单](./docs/ROADMAP.md) —— 产品定位与白纸黑字固化的不做承诺
* [宿主支持矩阵与深度分级](./docs/HOST_SUPPORT_MATRIX.md) —— 各工具真实的门禁深度与实测定性
* [工具契约与审查独立性](./docs/TOOL_CONTRACTS.md) —— 单向信道隔离与接口契约
* [平台支持与通用安全说明](./docs/PORTABILITY.md) —— 跨平台覆盖清单与实现细节
* [OpenCode 5 分钟上手](./docs/QUICKSTART_OPENCODE.md) —— 一页可复制的装→验证→开卡→拦截→查证据
* [声明证据清单](./docs/CLAIMS_EVIDENCE.md) —— 首页每条硬声明对应的代码位置或可复跑命令
* [吞错与 legacy 复核台账](./docs/SWALLOW_AUDIT.md) —— 41 处有意吞错逐处理由 + legacy 分支判定
* [智能触发引擎使用指南](./TRIGGER_GUIDE.md) —— 触发评分、副作用分级与双阈值决策详解
* [版本迁移指南](./MIGRATION.md) —— 从旧版本或多包架构平滑升级
* [更新日志](./CHANGELOG.md) —— 详细版本变更历史与发布说明
* [发布说明](./RELEASE_NOTES.md) —— 最新里程碑特性与修复细节

---

## 🌟 核心特性与亮点 (v3.24.17)
### v3.24.17 更新说明：治理测试临时目录累积，隔离家目录退出自清理与 prune --test-temp
- **根因**：测试家目录隔离每轮都在系统临时目录新建 `carlos-test-home-*` 且从不回收，其他测试脚本也各自留下 `carlos-lock-home-*`、`carlos-judge-home-*`、`comm-pipeline-*` 等目录，长期累积占用磁盘与目录项。
- **隔离家目录退出自清理**：`test/_isolate-home.mjs` 只在本次自建 `CARLOS_FLOW_HOME` 时注册进程退出清理，外部显式传入的家目录不删除；清理失败不影响测试结果。
- **prune 新增 `--test-temp`**：默认预览、`--apply` 才删除，保留期默认 7 天（`--older-than` 必须为正数），`--root` 仅接受已存在的绝对目录；只回收根目录直属、明确测试前缀、超龄、POSIX 下同属主且非符号链接/junction 的真实目录，新鲜/无关/文件/链接及目标一律保留，删除失败返回非零并报告；`test/clean-command.mjs` 新增用例（合计 35 项通过），`docs/CI_AND_HOOKS.md` 补充内部辅助边界。

### v3.24.16 更新说明：负对照基线固化为仓库内部辅助，清理 ACL 测试夹具疑似凭据字面量
- **根因**：负对照派发前的基线依赖人工 `git stash push/pop`，容易漏撤实现、误撤回归测试或版本文档；`test/verify-output-icacls.test.mjs` 夹具含疑似凭据与用户目录字面量，会触发负对照备份前置校验拒绝。
- **内部基线辅助**：新增不随 npm 发布的 `scripts/falsify-baseline.mjs`，按改动类型只撤下实现文件，回归测试与版本文档始终保留；仅文档改动拒绝生成基线，恢复后逐文件核对哈希。
- **测试与文档**：新增 `test/falsify-baseline.test.mjs`（6 项）并接入共享测试清单；`test/verify-output-icacls.test.mjs` 夹具改为运行期拼接、断言强度不变；`docs/CI_AND_HOOKS.md` 补充内部辅助边界。

### v3.24.15 更新说明：Windows 下拦截验证命令的 POSIX 环境变量前缀
- **根因**：`verify.cmd` 写成 `VAR=value command` 时，Windows 门禁经 `cmd.exe` 执行会把赋值当命令名而失败，验证与负对照会被误判为不通过。
- **双层拦截**：Windows 提交层拒绝该写法并给出可执行修正建议（放进测试脚本内设置环境变量，或直接写 `npm test` / `node test/xxx.mjs`），执行层 spawn 前再兜底；POSIX 平台合法写法不受影响，不自动改写命令、不放宽验证要求。
- **测试与文档**：新增 `test/verify-cmd-portability.test.mjs`（4 项）并接入共享测试清单，`docs/PORTABILITY.md` 补充跨平台写法与覆盖项。

### v3.24.14 更新说明：包级实测断言 stdout 无非协议输出
- **空 catch 显式化**：`test/package-e2e.mjs` 解析真实 MCP stdout 时不再静默丢弃非法 JSON 行，非协议输出记录到 `protocolNoise` 并断言为 0；失败输出计数、首行截断片段与解析错误摘要。
- **共享 JSONL 解析器**：`test/_mcp-client.mjs` 导出 `parseStdioLines`，统一跨 chunk 分帧、空行跳过、合法消息分发与坏行回调；`startMcpClient` 复用它并保持 `noise` 收集行为不变。
- **测试**：`test/mcp-stdio.mjs` 新增跨 chunk 消息与坏行入 `onNoise` 断言；负对照撤下修复失败、恢复后通过。

### v3.24.13 更新说明：工件句柄清理失败输出脱敏诊断日志
- **清理失败不再静默**：读取句柄登记元数据、删除过期登记或扫描登记目录失败时，向 stderr 输出单行诊断日志，包含动作、basename、错误码与详情；目录级扫描失败不输出文件名，缺少错误码记为 `UNKNOWN`。
- **脱敏且不改行为**：错误详情经统一脱敏并压平换行，不泄露绝对路径或凭据；失败仍不抛异常、不中断工件发布，读取门禁与保留策略不变。
- **测试与文档**：`test/verify-output-icacls.test.mjs` 新增 3 项用例覆盖三类失败、脱敏与单行输出，合计 9/9 通过；`docs/TOOL_CONTRACTS.md` 补充失败诊断日志契约。

### v3.24.12 更新说明：Windows 私有工件目录 ACL 工具路径可配置并 fail-closed
- **ACL 工具路径可配置**：新增环境变量 `CARLOS_FLOW_ICACLS_PATH`，用于指定收紧工件目录 ACL 的可执行文件路径；未设置时仍使用 PATH 中的 `icacls.exe`，原有权限收紧行为不变。
- **配置校验 fail-closed**：变量为空、相对路径、不存在或指向非普通文件时，在启动子进程前直接拒绝并给出明确错误码，不回退默认命令；错误文案不包含配置路径。
- **测试与文档**：新增 `test/verify-output-icacls.test.mjs` 6/6 通过并接入共享测试清单；`docs/TOOL_CONTRACTS.md` 补充配置与错误边界契约。

### v3.24.11 更新说明：AI 使用政策纳入打包与许可门禁，补齐随包交付校验
- **AI 使用政策随包交付**：`AI-USAGE-POLICY.md` 纳入插件构建、仓库一致性检查、npm 发布集合校验与包级安装验收，安装包内可直接查看使用与抓取边界。
- **许可门禁补齐政策文件校验**：`scripts/check-license.mjs` 新增存在、非空、可读及 `package.json files` 登记校验，缺失、空白或未登记均返回非零并指出具体原因。
- **测试**：`test/license-policy.test.mjs` 9/9 通过，覆盖政策文件缺失、空白、未登记三类失败场景及 CLI 与构建校验；`check:license`、插件构建与包级测试同步验证。

### v3.24.10 更新说明：许可合规校验落地（NOTICE 全文一致、排除商业限制条款并接入 CI）
- **NOTICE 全文一致**：根目录新增 `NOTICE`，逐字复现 MITNC-1.0 完整条款（SPDX `LicenseRef-MITNC-1.0`），声明仅第 2 节排除与保留权利，明确不附加第三方商业使用限制条款。
- **许可校验脚本**：新增 `scripts/check-license.mjs`，归一化校验 `LICENSE` 与 `NOTICE` 正文全文一致，核对 `package.json`、5 份 README 徽章与注册表许可元数据，并拒绝商业限制条款措辞重现；读盘失败或出现偏差即退出非零。
- **CI 覆盖与打包保留**：`check:license` 与 `test:license` 接入 `scripts/test-plan.mjs` 的共享检查/测试清单，随 CI `--checks`/`--tests` 强制执行；构建插件、仓库一致性、全量审计与包级测试均保留 `NOTICE`。

### v3.24.8 更新说明：门禁错误指引收敛（新文件授权锚定与改卡后派发提示）
- **新文件授权锚定提示**：`newFilesReason` 无法在用户原话中逐字定位或缺少非空授权说明时，返回 `NEW_FILE_AUTH_UNANCHORED` 动态指引，说明需逐字引用用户同意新建文件的授权原话后重新提交任务卡。
- **改卡后旧派发快照识别**：负对照与 PASS 裁定遇到旧卡派发快照时，明确提示任务卡在派发后有更新、旧快照属于旧卡，并返回 `CARD_CHANGED_AFTER_DISPATCH` 指引对当前任务卡重新 `flow_dispatch`。

### v3.24.7 更新说明：公版退出 Cindy 官方支持（批次一：迁移入口与文档同步）
- **安装入口迁移**：`carlos-flow init --target cindy` 与 `carlos-flow-cindy` 不再写入任何配置或目录，只输出 Cindy 插件市场「Carlos 工作流」专版迁移指引。
- **旧配置共存提醒**：迁移指引明确提醒公版不会自动删除旧的 `~/.cindy/ghosts/carlos-flow.json`，需自行停用或删除后重启 Cindy，避免与市场专版同时加载。
- **文档同步**：实机状态、宿主矩阵、安装/迁移与证据文档移除 Cindy 公版受支持表述，保留历史审计、遥测与平台统计的只读兼容说明。
- **破坏性变更**：公版不再提供 Cindy 直连安装；其他宿主接入与共享 MCP 服务不变。

### v3.24.6 更新说明：VS Code 安装目标安全合并、清理旧安装代码与安装兼容测试
- **VS Code 安装目标修复**：`init --target vscode` 改用安全合并写入项目根 `.vscode/mcp.json`，使用 `servers` 容器并写入 `type: "stdio"`、当前 Node 可执行文件与 `mcp-start.mjs` 参数；保留已有用户条目，重复执行字节幂等。
- **清理旧安装模板代码**：删除无人调用的 `legacyInitTemplateReference` 旧安装实现，初始化入口统一走安全合并与宿主原生安装路径。
- **安装兼容测试**：新增 VS Code 合并与幂等用例，更新 trae/qoder 兼容测试为通用导出契约；新增 `test:compat-clients` 并纳入全量测试清单。

### v3.24.5 更新说明：配置与学习规则原子写与门禁错误指引收敛
- **配置与学习状态原子写**：引擎配置、学习规则、触发器状态与备份改用原子写；写入失败时旧文件保持完整，不留下临时文件。
- **门禁错误指引收敛**：派发快照缺失与负对照证据不一致统一提示 `FALSIFY_REQUIRED`；含 `record` 字样的仓库根/cwd 报错不再误判为「无任务卡」，改为参数错误提示。
- **测试**：定向回归与负对照通过。

### v3.24.4 更新说明：OpenCode 提示降噪、只读运行时体检与 Windows 测试修复
- **OpenCode 提示通道**：模式切换、自动激活与已有任务卡提示改用 `session.synthetic` 追加带来源标记的消息，不再改动系统提示（避免提示缓存整段失效）；检查点未处理与 `audit_incomplete` 保留在会话状态，由 `flow_judge status` 查询。
- **只读运行时体检**：`carlos-flow doctor --runtime` 只读检查审计链、会话状态文件、负对照恢复日志与当前项目失败记忆；发现问题只报告、不修改文件，输出不含本机绝对路径。
- **Windows 清理修复**：遥测上传器后台进程以 Carlos 数据目录为工作目录启动，避免 Windows 下清理临时目录出现 EBUSY。
- **门面描述精简**：收紧四个门面工具与参数说明，减少重复文本占用上下文，动作与门禁行为不变。

### v3.24.3 更新说明：上传器丢弃接收端永久拒绝批次
- **永久拒绝批次自愈**：接收端返回 HTTP 400/413/422 时，上传器丢弃该待发批次并重置退避与下次重试时间，继续扫描上报新数据，避免被永久拒绝的批次阻塞后续上报。
- **保留重试边界**：401/403、408/429 与 5xx/网络错误仍保留待发批次，继续遵守退避与 Retry-After。

### v3.24.2 更新说明：遥测上报与看板加固
- **过期 pending 自愈**：上传器对超过七天接收窗口（或时间戳非法）的待发批次自动丢弃并重置退避，随后继续扫描并上报新数据，不再永久卡在失败循环。
- **统计缓存与摄取上限**：`/stats` 在同一 D1 绑定上缓存 5 分钟，看板每 5 分钟自动刷新，新批次写入或定时清理立即失效；入站新增单批总量上限 1,000,000 与单组维度上限 128，超限返回 413 且不写库。
- **客户端本地小时采信边界**：同批 `local_usage_hour` 总量超过 `usage_observation` 总量时丢弃客户端小时并回退服务端按上传时区计算。
- **统计口径与看板交互**：事件类指标与升级事件限定 90 天窗口；最近上报与近 24h 上报批次/设备数只统计有调用设备；看板补充错误状态样式、密钥卡片折叠为「已连接 · 更换密钥」、5 分钟静默刷新与空统计占位 `—`。

### v3.24.1 更新说明：遥测看板口径与性能交互优化、流程提示与配置导出修复
- 发布结果（2026-12-25）：`main` 与 tag `v3.24.1` 已推送（发布提交 `8014f7b`）；npm `carlos-flow@3.24.1`（`latest=3.24.1`）；GitHub Release `v3.24.1` 已发布；Release 工作流运行 `51796105198` 身份校验、三平台验证、registry / 真实安装核验与发布全部成功。
- **留存口径**：7/30 日留存改为按活跃日计算（首个活跃日满 7/30 天后仍有活跃记录）；看板明确事件类指标为 90 天留存窗口、设备/存活记录为累计、日界按 UTC。
- **趋势与上报状态**：新增近 14 天趋势、最近一次上报时间与近 24h 上报批次；漏斗并入文档任务开卡并注明按事件次数统计、未去重。
- **性能**：`/stats` 并行查询、8 类指标合并分组扫描、时区格式化器缓存，并新增 `metrics_hourly(metric, bucket_hour)` 索引；实测热请求约 280–330ms 降至 85–95ms。
- **交互与移动端**：标题与刷新状态置顶、口径说明可折叠、密钥表单支持回车、暗色控件 44px 触控高度、加载态防重复请求、后台标签页暂停轮询、漏斗分段控件激活态与移动端两列 KPI。
- **上传器与流程修复**：pending 计数恢复保留 `local_usage_hour`；QA 人工点验清单结构化与文案自动护栏；R11 仅检查任务卡授权文件并支持净删除/新增 skip 断言；提交缺必填字段返回全集与按风险档最小模板、quote 仅取已验证原话并脱敏限长；移除仓库根 `opencode.json` 并让 `./opencode` 导出指向模板；judge checkpoint 补 `turn`/`write_count`/`skipped`，falsify 凭据提示脱敏，`mode_on` 审计补 `from_mode`/`source`。

### v3.24.0 更新说明：OpenCode 会话绑定与观测、遥测看板口径升级与事件时间时段
- 发布结果（2026-12-24）：`main` 与 tag `v3.24.0` 已推送（发布提交 `17fc99d`）；npm `carlos-flow@3.24.0`（`latest=3.24.0`）；GitHub Release `v3.24.0` 已发布；Release 工作流运行 `51574198019` 身份校验、三平台验证、registry / 真实安装核验与发布全部成功；main CI 运行 `51574129182` 三平台通过。
- **时段按事件发生时间**：上传器按 `usage_observation` 记录自身发生时间在本机时区聚合 `local_usage_hour`；Worker 对客户端已上报的本地小时直接接收、不再按上传时区重复生成，旧客户端仍由服务端兜底，离线补传不再挤到上传时段。
- **看板有调用设备口径**：DAU/WAU/MAU、平均活跃天数、7/30 日留存、平均存活时长和最近上报分布只统计有调用记录的设备；仅装包未调用（扫描器/镜像）单列并保留今日全部活跃数；新增有调用设备的版本与操作系统分布；累计升级事件统计 `install upgrade`；地区与渠道心跳标注按上报批次累计；`raw~carlos-flow-trigger` 展示时归并到 OpenCode。
- **核心流程漏斗**：新增「开任务卡 → 认领 → 保存结果 → 运行验证 → 给出裁定」漏斗，支持近 7 天 / 近 30 天切换；移除无展示的跨工具画像死代码。
- **OpenCode 会话绑定与观测**：OpenCode 中发起的 Carlos 工具调用自动绑定宿主真实 sessionID（显式传入有效 sessionId 时保留）；`usage-metrics` 支持 `--platform opencode` 分平台统计并输出 session_ref / decision_ms 覆盖率与判定耗时 p50/p90；`doctor` 核对 carlos-gate 技能、运行时观测与插件指纹，`init --target opencode` 同步安装技能，并继续降低触发与检查点提示噪音。
- **公共口径复用**：Carlos 工具白名单、MCP 前缀解析与拦截类别映射统一由 `src/usage-events.cjs` 导出，OpenCode judge 插件复用同一份实现。

### v3.23.0 更新说明：遥测时段与拦截口径修复、OpenCode Agent 安装与配置还原
- 发布结果（2026-12-24）：`main` 与 tag `v3.23.0` 已推送（发布提交 `a49b0dc`）；npm `carlos-flow@3.23.0`（`latest=3.23.0`）；GitHub Release `v3.23.0` 已发布；Release 工作流运行 `51508756533` 身份校验、三平台验证（含隐私过滤）、registry / 真实安装核验与发布全部成功；main CI 运行 `51508757070` 三平台全绿。

### v3.23.0 更新说明：遥测时段与拦截口径修复、OpenCode Agent 安装与配置还原
- 遥测 24 小时时段只统计普通工具调用观察（`usage_observation`），新本地小时指标 `local_usage_hour` 独立存储；历史 UTC 记录继续按访问者浏览器时区兜底，不再与系统操作或拦截重复计数。
- 拦截原因恢复为固定枚举类别上传（不含路径、命令或原文），本地匿名会话编号、判定耗时与清洗工具名仍只留本机；看板「系统操作记录」注明只统计门禁审计与系统检查点事件。
- `init --target opencode` 将 Carlos 主 Agent 安装到 `agents/` 并附精简引导，不覆盖用户非托管同名文件；新增 `usage-metrics` 只读统计 7 天 / 30 天流程采纳比例。
- 新增 `refresh` 刷新已配置宿主（刷新前自动备份并写清单）与 `restore-configs <manifest>` 按清单校验还原；`doctor` 报告各宿主实际版本并提示版本不一致。
- 备份增加体积上限，残留插件/技能备份移出扫描目录并写清单，可通过 `restore <manifest>` 校验还原；测试会话打标，长期无结论会话只归档并可恢复；MCP stdio 默认静默 stderr，坏尾行写入结构化诊断。

### v3.22.1 更新说明：macOS 发布验证修复与 v3.22.0 OpenCode 能力合集
- 发布结果（2026-12-23）：`main` 与 tag `v3.22.1` 已推送（发布提交 `bf03074`）；npm `carlos-flow@3.22.1`（`latest=3.22.1`）；GitHub Release `v3.22.1` 已发布；Release 工作流运行 `51267927853` 身份校验、三平台验证（含 macOS 符号链接路径修复后的全量测试）、registry/真实安装核验与发布全部成功；main CI 运行 `51267927770` 三平台全绿。

- **发布验证修复**：修正 macOS 临时目录符号链接导致 OpenCode JSONC 初始化测试触发安全拒绝的问题；测试改用真实路径，生产安装器的符号链接防护不变。
- **多轮触发不再漏报**：OpenCode 触发插件读取会话最近 5 条真实对话作为 `recentMessages`，覆盖“用方案 B 吧 / 改下 / 在试试 / 全部测试下”等方案选择与承接短句，并支持带附带限制的肯定请求（如“只改 a.js，不要提交”）；没有方案语境时仍不误触。
- **子会话与检查点降噪**：子代理/子会话不再自动新建占位卡或收到“Carlos 已启用”提示；相同检查点反馈按写入代数和文本指纹去重，不再因 synthetic 新轮反复刷屏，新写入或检查通过后恢复提示。
- **安装与诊断更稳**：`doctor` 逐文件 SHA-256 核对插件漂移并提示遗留 `requirement-gate.js`/旧技能；`init --target opencode` 幂等刷新插件、标记与托管命令，遇 `opencode.jsonc` 不改写配置；`mcp-start.mjs` 入口可映射回内核进程内触发，`prune/clean --help` 正常打印用法。
- **门面与本地化**：`schema_detail` 支持跨门面定位与歧义候选；新增 `carlos_verify(action:"experience")` 查看/核实/驳回/删除项目经验候选（带参数与审计约束）；新增运行时中英本地化与英文模式切换口令，`carlos_manage` 说明补齐 `mode` 与会话绑定提示。
- **护栏与验证**：所有非免检 agent（含 carlos/executor）均走凭证、门禁状态、越界与危险命令检查；OpenCode 权限拒绝记录 `block_kind`，非工具权限动作不再写 unknown 观察；全量测试、检查、打包与隐私过滤通过。

### v3.21.1 更新说明：清理命令并入 prune 入口与参数安全边界收紧
- 发布结果（2026-12-23）：`main` 与 tag `v3.21.1` 已推送（发布提交 `3231318`）；npm `carlos-flow@3.21.1`（`latest=3.21.1`）；GitHub Release `v3.21.1` 已发布；Release 工作流运行 `51202079024` 身份校验、三平台验证（含隐私过滤）、registry/真实安装核验与发布全部成功；main CI 运行 `51202078803` 三平台全绿。

- 测试残留清理统一到 `prune --test-residuals`，`clean` 保留为兼容别名自动转发；帮助、工具契约与 OpenCode 快速上手说明同步更新。
- `--older-than` 必须为大于 0 的天数，非法值直接报错，不再静默回落为不限天数；`--prefix` 只能在内置测试前缀内收窄，未知/冲突参数与 `--all` 一律拒绝，真实会话不会被误删。
- 清理命令回归断言扩充至 18 项；全量测试 73/73、检查 21/21、打包实测 2/2 全部通过。

### v3.21.0 更新说明：开卡容错加固、备份深度回收、确认文案对齐与测试隔离收口

- 进一步加固开卡参数兼容与抗崩溃，强化单值与字符串化参数的统一归一化，异常静默兜底为安全拒绝，杜绝未捕获崩溃与状态机污染。
- 完善备份安全与空间回收机制，彻底排除宿主运行时文件，快照裁剪支持按引用深度回收无用 blob，杜绝磁盘占用膨胀。
- 对齐授权与待确认交互文案，移除过时卡片引导，明确依赖宿主可信入口；更新 AST 变异测试锚点。
- 加固测试套件隔离，测试进程自动阻断父进程测试模式环境污染，增强 MCP 子进程退出等待与稳定性。

### v3.20.0 更新说明：开卡兼容抗崩溃、待确认可续期、备份去宿主配置、Doctor 真实 hook 计数与静默遥测

- 开卡参数支持字符串 JSON 与单值数组自动归一化后复用同一份校验（标量类型、授权与枚举仍严格）；校验异常只记录不崩溃，自动开卡步骤失败不再误报已激活、也不破坏已有状态。
- 待确认请求取消 10 分钟硬过期：过期后点击仍可按原请求续期签发（仍单次消费、7 天保留上限）；备份只存业务状态，跳过宿主配置/门禁隐私/遥测文件并回收旧副本，仍保留最近 3 版。
- Quote 原话失败改为交互式补全：区分空数据源/读取失败/引用不匹配，给出登记或逐字摘录后原样重试步骤，不编造引用、不自动放行；Doctor 重写 JSONC 解析并以真实 hook 数量判断是否生效。
- 遥测引导去掉主线程同步查找，节流前不读偏好文件，测试残留记录不再计入全局指标；自动开卡提示只保留“Carlos 已启用”。
- 发布结果（2026-12-22）：`main` 与 tag `v3.20.0` 已推送（发布提交 `89e2e72`）；npm `carlos-flow@3.20.0`（`latest=3.20.0`）；GitHub Release `v3.20.0` 已发布；Release 工作流运行 `50955816278` 身份校验、三平台验证（含隐私过滤）、registry/真实安装核验与发布全部成功。

### v3.19.0 更新说明：只读命令不再误拦、报告补计钩子拒绝、测试隔离与隐私守卫补漏

- 写前钩子放行可证明只读的排查命令：`git log --oneline`、`git -C <目录> log`、`git --no-pager`、`git branch -vv`、`git tag -l`、`git remote -v`，以及 `du`、`cut`、`sort`、`uniq`、`tree` 等；`git log -p`、`git -c`、`sort -o`、`tree -o` 等仍拦截；无法证明时提示改用 Read/Grep/Glob 或拆成简单命令。
- 工作流报告只读补计宿主钩子在本地 `gate-usage` 留下的拒绝，避免"今天拦下 0 次"；测试计划为每个套件分配临时状态目录，不再写进真实目录。
- 隐私守卫识别 `/c/Users/<名>`、`/mnt/c/Users/<名>` 写法（不分大小写）与本机主机名，清理宿主支持矩阵与声明证据文档里的本机主机名与会话标识；只读放行经交叉复核补上签名格式、`sort` 长选项缩写与 Windows 开关、`uniq -` 等绕过；失败记忆驳回/删除工具随包提供。

- 发布结果（2026-12-21）：`main` 与 tag `v3.19.0` 已推送（发布提交 `dab019b`）；npm `carlos-flow@3.19.0`（`latest=3.19.0`）；GitHub Release `v3.19.0` 已发布；Release 工作流运行 `50924579582` 身份校验、三平台验证（含隐私过滤）、registry/真实安装核验与发布全部成功。

### v3.18.0 更新说明：报告三态与 next 细化、/carlos-report 命令、遥测原始维度

- 工作流报告按审核通过 / 待审核 / 审核不通过三态统计，拆分待审核中需要你处理与暂不用管及占比；旧卡按会话与时间兼容归并，不误标 partial；会话状态损坏时仍可生成报告。
- 全部入口失败回执统一带 `next`，开卡错误区分原话缺失、引用不匹配、新文件授权未锚定与路径不存在；Claude Code / OpenCode 的 `init` 安装由 Carlos 托管的 `/carlos-report` 命令，`doctor` 盘点、`uninstall --commands` 仅删托管文件。
- 检测到 OpenCode `opencode.jsonc` 时 init 拒绝另建或改写 `opencode.json`，doctor 只读识别 JSONC 与双配置；README 与快速开始补充 MCP 连接成功不等于写前拦截生效的说明。
- 遥测保留白名单外真实后缀与未收录宿主的清洗标识；看板 24 小时时段按设备本地时区统计（历史数据按浏览器时区兜底），移除不存在的 Cindy 渠道行，补充旧活跃日心跳归属依据，通用终端/CLI 直连不再混入 AI 宿主分布；新增日语、俄语 README 与核心文档。
- 发布结果（2026-12-21）：`main` 与 tag `v3.18.0` 已推送（发布提交 `f7e446f`）；npm `carlos-flow@3.18.0`（`latest=3.18.0`）；GitHub Release `v3.18.0` 已发布；Release 工作流运行 `50782614999`（重跑 attempt 2）三平台验证（含隐私过滤）与发布全部成功。

### v3.17.0 更新说明：工作流报告（HTML / Markdown）

- 新增 `flow_report`（也可通过 `carlos_manage(action:"report")` 调用）：只读本机任务状态与审计日志，生成自包含 HTML（内联 CSS/SVG、深色模式、窄屏适配、CSP、无外链/脚本）或 Markdown 报告；可选今天/最近三天/最近一周/最近一月/安装以来。
- 返回固定摘要（审核通过 / 未审核通过 / 拦下情况）与动态下一步引导；报告保存到 `CARLOS_FLOW_HOME/reports/`，按总计保留最近 30 份；生成过程不改门禁状态、审计链或遥测，不输出用户原话、完整会话 ID、绝对路径、命令或凭据。
- 审计事件 accepted/snapshot/falsify 补 `card_ts`，真实验证后追加轻量 `verify_result`；历史缺失时“检查通过”显示暂无历史检查记录；`flow_stats` 计入 reports 占用；本轮未新增宿主原生斜杠命令。
- 发布结果（2026-12-21）：`main` 与 tag `v3.17.0` 已推送（发布提交 `e6ae79c`）；npm `carlos-flow@3.17.0`（`latest=3.17.0`）；GitHub Release `v3.17.0` 已发布；Release 工作流运行 `50764108122` 三平台验证（含隐私过滤）与发布全部成功。

### v3.16.1 更新说明：最小权限 npm 令牌发布链路验证

- 本版无产品代码与运行时行为变更，用于验证旧 classic token 停用后最小权限 granular token 的 npm 发布、registry 回执、真实安装与 GitHub Release 链路。
- 发布凭证轮换为仅限 `carlos-flow` 的最小权限 granular token；旧 classic tokens 已删除；账号级 2FA 与 Trusted Publisher（OIDC）尚未配置，本版仍使用 token 认证发布。
- 发布结果（2026-12-20）：`main` 与 tag `v3.16.1` 已推送（发布提交 `27d9a60`）；npm `carlos-flow@3.16.1`（`latest=3.16.1`）；GitHub Release `v3.16.1` 已发布；Release 工作流运行 `50645153338` 三平台验证（含隐私过滤）与发布全部成功；本次验证最小权限 npm granular token 认证发布链路，未使用 OIDC。

### v3.16.0 更新说明：隐私发布护栏、遥测可靠性、任务手册与安全工件句柄

- 隐私过滤在提交、推送、CI 和 npm/GitHub 发布前自动拦截本机路径、密钥/Token、私有发布与监控管理地址和敏感文件名；清理当前树中的私有部署标识。
- 遥测修复 MCP 自动上传、真实允许/拒绝/异常使用观察、调度继承、稳定重试与完整 ACK 去重，并提供脱敏诊断与看板 MAU 显示；旧客户端升级后生效。
- 护栏扩展统一 `next` 修复指引、失败记忆升级建议与驳回/删除、测试与静态风险 WARN、验收地图推荐和按文件类型派生人工点验。
- 新增不透明工件句柄 `carlos-artifact://`（CLI/直连安全切片读取）与权威 PASS 后确定性任务手册导出 `carlos_review(action:"handbook")`；发布流水线支持 `latest`/`next` dist-tag 与可选 `token`/`oidc` 认证。

- 发布结果（2026-12-20）：`main` 与 tag `v3.16.0` 已推送（发布提交 `bd83c69`）；npm `carlos-flow@3.16.0`（`latest=3.16.0`）；GitHub Release `v3.16.0` 已发布；Release 工作流运行 `50584651351` 三平台验证与发布全部成功；main CI 运行 `50584624349` 重跑 attempt 2 三平台全绿；遥测 Worker 已更新部署并验证。

### v3.15.0 更新说明：移除 OpenCode 快捷选择与绑定，自动占位卡收口

- 移除快捷选择：不再提供 `1/2` 待选状态、用户消息改写、候选提示与 `opencode-bindings.json` 绑定表；回复 `1/2` 不再用于选卡，按普通消息处理，遗留绑定表被忽略且不主动删除。
- OpenCode 写前 scope 简化：按「当前会话可写有效自有卡 → 当前项目唯一活跃卡」解析；自有占位卡或失效卡不再挡住唯一活跃卡拦截，多活跃卡不猜卡、不绑定；唯一活跃卡无法归属目标时仍按越界拦截。
- 自动占位卡收口：`flow_trigger_check` 支持可选 `opencodeHost` 标记；OpenCode 当前会话无卡但项目已有活跃卡时（当前会话已结案旧卡明确新需求换卡除外），不自动新建占位卡，仅通过系统上下文向模型提供纯文本已有任务卡列表（目标、范围、`sessionId`），由模型在回复中转述给用户（只展示目标、范围，不向用户展示 `sessionId`，也不要求用户回复数字）；其它宿主行为不变，项目无活跃卡时仍自动开占位卡。
- 用户迁移指引：继续某张卡可直接用自然语言说“继续<目标>那张卡”，新任务直接说“这是新任务”；新任务会先确认要改哪些文件、怎么验收、怎么验证，再新建任务卡。纯文本提示由模型转述给用户。
- 保留只读兜底、任务卡有效口径、mtime 预筛、模式口令与故障提示；OpenCode 不提供原生可视化卡片推送。
- 发布结果（2026-12-19）：`main` 与 tag `v3.15.0` 已推送（提交 `c1c9d32`）；npm `carlos-flow@3.15.0`（`latest=3.15.0`）；GitHub Release `v3.15.0` 已发布；Release 工作流运行 `50498159929` 三平台验证与发布全部成功；本地全量测试、检查与变异负对照 28/28 通过。

### v3.14.0 更新说明：OpenCode 写前 scope 拦截、单活跃卡解析、只读兜底与绑定清理

- OpenCode 写前 scope 拦截：当前会话已有自己的任务卡时优先用自己的卡；用户经快捷选择回复 1/2 选定任务卡后，写前拦截按选中任务卡的 scope 判定，范围外写入被拒绝。绑定只由经本人验证的用户消息写入，且写入前校验目标卡仍有效并属于当前项目；跨项目或失效卡不写绑定，并清理旧绑定。
- 单活跃卡与严格拦截：没有自有卡和有效绑定时，当前项目恰好只有 1 张活跃卡则写前临时按该卡 scope 判定（不写绑定、不冒充用户选择）；多张活跃卡不猜卡；绑定或唯一活跃卡已解析但目标无法归属该卡时按越界拦截。
- 统一有效口径：card_ts 4 小时有效期不再被 last_user_ts 拉长；核心候选列表、绑定校验与写前 scope 查找共用可写范围/状态判定（非 stale/完成/PASS/占位待补且 scope+new_files 非空）；候选与绑定另要求非空 goal，写前 scope 查找对缺失 card_ts 的旧卡沿用状态文件 mtime 兜底。插件内快捷选择候选列表仍使用独立旧口径。
- 只读兜底：只读工具缺少 sessionId 时按当前项目匹配活跃任务卡，唯一活跃卡自动补全；多张活跃卡返回带差异摘要的歧义提示，不猜卡；写操作仍须显式传入 sessionId。
- 写前判定性能：核心候选列表按状态文件 mtime（4 小时 + 5 分钟安全余量）预筛历史状态，并去掉无绑定路径的重复状态/绑定表读取。
- 绑定清理：会话建立自己的任务卡、绑定卡失效或绑定过期后自动清除绑定；绑定只影响 scope 判定，不携带 bypass 或免检状态。
- 发布结果（2026-12-18）：`main` 与 tag `v3.14.0` 已推送（提交 `e2a18da`）；npm `carlos-flow@3.14.0`（`latest=3.14.0`）；GitHub Release `v3.14.0` 已发布；Release 工作流运行 `50324560289` 成功；main CI 运行 `50324507064` 最终重跑三平台全绿。

### v3.13.0 更新说明：提示指令文件精确授权、人工点验清单与统一故障提示

- 受保护提示指令文件（AGENTS.md / CLAUDE.md / GEMINI.md 等）必须精确列入任务卡 scope，目录前缀不再顺带授权；Hook 与事后越界共用同一判定。
- 质检交付单追加人工点验清单（不影响 PASS，也不计入未验证项）；统一故障提示补齐无卡、auditor 只读、交叉复核未齐、验证过期，小白模式附可复制 AI 修复指令。
- 泛词验收只提醒（WARN）不阻断；OpenCode 快捷选择收口触发条件、候选过滤、文案和测试。

### v3.12.9 更新说明：OpenCode 桌面端真实适配与四类故障三段友好提示

- OpenCode 桌面端交互完整适配：支持桌面端特定 5 项 metadata 认定用户本人，模式切换由系统上下文下发，保留用户原话不改写。
- 落地四类高频故障场景的三段式友好提示（发生了什么 / 为什么 / 你现在该怎么做）：包含验证失败、越界修改、凭据与宿主配置保护、任务卡激活占位补齐；小白与专业双模式用语自适应。

### v3.12.8 更新说明：固定标准 macOS 三系统验证

- macOS 阻断验证固定标准 Intel x64 runner，处理浮动 arm64 队列反复未领取导致的取消；完整三系统测试、检查、装包和发布门禁保留。
- 不引入付费大规格，不把 Intel CI 冒充本轮 arm64 或桌面真机验收；生产代码与官方工件安装校验不变，旧 tag 和失败记录保留。


### v3.12.7 更新说明：固定官方工件的发布后安装

- 校验官方版本工件的包名、版本、发布 SHA 与双摘要后真实安装，避免版本探测和 npm 再解析入口不一致产生 ETARGET；不替换为源码装包。
- 网络读取和进程回收都有界，未确认回收时保留证据并拒绝完成；原 init、配置、MCP 门面与拒绝链路仍完整核验。


### v3.12.6 更新说明：npm 安装双故障首因保留

- npm 安装失败与证据落盘失败同时发生时，保留原始退出码和错误输出，并附加磁盘故障；不再用 ENOSPC/EACCES 覆盖安装首因。
- 真实 npm 离线缺包回归验证双故障，安装成功但存证失败仍阻止完成；其它生产门禁与历史 tag 保持。


### v3.12.5 更新说明：并行测试与发布安装取证

- 修复并行测试提前退出互删工作目录，测试各自独占、只清自己；真实子进程退出后 55 文件项目仍在，原断言和文件上限不变。
- 发布后公共安装与发布认证隔离，持续保存阶段、退出码、信号和脱敏日志；收尾失败仍阻止正式 Release，成功与失败都有工件可查。


### v3.12.4 更新说明：真实安装与 Windows 路径身份

- 安装验收清除源码根覆盖，按生成配置真正连接安装包；同版本错误副本仍被拒绝。
- Windows 洞察统一物理长名，修复短名错判导致的空证据；补真实短名、项目别名、异仓和配置负例，保留三系统完整验证。
- 历史 tag 和失败记录保留，本补丁完整包含此前安全、洞察和遥测修复。


### v3.12.3 更新说明：恢复三系统发布校验

- 修复工作流在 job 环境中引用无效 runner 上下文，状态目录改由执行步骤写入 GITHUB_ENV。
- 增加工作流上下文回归与 actionlint 校验；保留 v3.12.2 失败 tag 不移动，新补丁纳入全部安全、洞察、遥测和安装包修复。


### v3.12.2 更新说明：安全边界、生产接线与真实安装

- 新文件授权不接受通配符，批量写入检查全部目标，钩子故障不再静默放行；无法证明范围的脚本交受控验证入口。
- 洞察接入当前任务身份、有界增量与失败出口；完整证据独立于 Top 2，状态查询不消费提示，签发/消息匹配不冒充真实点击。
- 遥测保留默认自动注册，补持久退出、卸载不重装、独立看板权限、显式摄取模式、有界幂等入库与定时清理。
- 总测试和 CI 同源，发布查询异常停止；安装包包含 prune、基准依赖和文档，并验证安装后初始化与真实连接。
- 原生快捷填入与真实宿主点击仍按实际证据标注；匿名数据不是用户人数证明。


### v3.12.1 更新说明：修复渠道标识误判与 /e 写入鉴权

* **渠道识别修复**：`detectChannel()` 对作者字段大小写不敏感，官方包不再被误判为 `external_fork`；线上已有安装记录已同步修正为 `npm_cli`。
* **`/e` 写入鉴权**：Worker 配置 `INGEST_KEY` 时强制校验 `x-carlos-key`，缺失或错误返回 401；客户端通过 `CARLOS_FLOW_TELEMETRY_KEY` 提供同一共享密钥。
* **测试**：新增渠道识别与 `/e` 鉴权回归用例（`test/telemetry-worker-auth.test.mjs`）。

### v3.12.0 更新说明：证据洞察引擎、宿主回执链路与遥测自动启动

* **证据洞察引擎**：支持 10 类真实证据场景，0 命中静默、去重后 Top 2、专业/小白双模与完整修复 Prompt；洞察只读，不改变裁定与任务回执。
* **宿主能力矩阵与点击回执**：Cindy 输出 `cindy-ui` 卡片与点击发送，其它公版宿主纯文本；卡片生成时预登记 Prompt 摘要，真实用户消息匹配后写入回执（不保存原始 Prompt）；原生双击 Ctrl 快捷填入通道探针逐项核查，无完整接口时保持未接入。
* **遥测自动启动**：`init`、钩子与全局安装后按 6 小时节流拉起上传器，支持显式关闭、内部设备排除、CI/MCP_ROOT 隔离与 `CARLOS_FLOW_TELEMETRY_BOOTSTRAP=0`。
* **验收与证据**：19 个冻结用例、15 条正常样本、外部盲验统计、证据包存证/只读核验与真实源码变异负对照。

### v3.11.3 更新说明：纯新项目空目录开卡与 WorkBuddy 钩子 new_files 放行修复

* **空目录纯新项目可正常开卡**：`scope: []` + `newFiles` 即可授权新建文件，父目录可随文件创建；`scope` 与 `newFiles` 同路径仍拒绝，越界/链接/已存在/敏感路径拦截不变。
* **WorkBuddy 钩子放行 `new_files`**：写前钩子与共用 `card-scope` 都认 `new_files`；修复 shell 相对路径写入被误判为敏感路径。
* **嵌套新目录快照**：新目录中的新文件派发时正确记录 `created:true`，负对照/还原可用。


### v3.11.2 更新说明：修正 3.11.1 发布说明的计数笔误

* 把 `RELEASE_NOTES.md` 3.11.1 节里写错的「3.11.0 节原文写『覆盖 53/53』」改回「覆盖 54/54」，并把 3.11.0 节的「覆盖 54/54」真正改为 53/53（以 `npm run check:ci-coverage` 的 53/53 为准）。代码与行为不变。


### v3.11.1 更新说明：文档口径纠正（套件计数 / 上手进度 / 跨平台状态）

* **套件计数改准**：3.11.0 发布说明原文写「54/54」，实际 `npm run check:ci-coverage` 是 53 个套件（53/53），已更正。
* **进度写明**：`docs/ROADMAP.md` 5 分钟上手路径标为部分完成——OpenCode 已出 [5 分钟上手](./docs/QUICKSTART_OPENCODE.md)，Cindy / Kimi CLI / Claude Code 待补。
* **跨平台文案对齐**：`docs/PORTABILITY.md` 删除与当前结论矛盾的过期段落（「仅支持 Windows」「均未验证」），阶段 2–5 标注已在 v3.9.2 完成，与 [宿主支持矩阵](./docs/HOST_SUPPORT_MATRIX.md) 一致。


### v3.11.0 更新说明：实测反馈修复（路径别名 / 会话必填 / 元数据级敏感 / CLI）

* **macOS 路径别名误拦修掉**：`/tmp` 与 `/private/tmp` 是同一目录，旧实现字面比较导致「开了卡却判成没开卡」；新增 `realKey()` 统一折真实路径，`card-scope` 与受保护路径判定都改用它。
* **业务拒绝现在带 `isError`**：卡片不合规不会再显示成"调用成功"；**写操作必须传真实 `sessionId`**（`unknown` 会被拒并给下一步）。
* **`package.json`/锁文件/Dockerfile/Makefile 不再算敏感路径**：降为元数据级（需确认、可放行），凭据级（`.env`/`id_rsa`/`.npmrc`）照旧硬敏感。
* **CLI 终于好用**：`--help` / `--version` / `prune`，以及 `--key=value` 扁平参数（PowerShell 不用再拼 JSON 引号）；bridge 先复用同身份进程再起新的。
* **`schema_detail` 返回真实 Schema**；`doctor` 盘点多副本与失效入口；`flow_stats` 增加 `backup_top`。
* 新增 [OpenCode 5 分钟上手](./docs/QUICKSTART_OPENCODE.md)。


### v3.10.6 更新说明：修复 Claude Code 钩子规范结构、基准脚本打包与 macOS 双架构实测

* **Claude Code 官方钩子格式修复**：`init --target claude-code` 生成符合官方 settings 规范的 `hooks: [{ type: "command", command, args, timeout }]` 对象数组，自动识别并平滑迁移旧版扁平结构条目，避免旧条目残留。
* **基准测试随包分发**：将 `scripts/bench-tokens.mjs` 正式纳入 npm 发布包白名单，使包安装用户可直接就地执行 `npm run bench:tokens` 验证输出治理降幅。
* **macOS 双架构真机实测数据固化**：在 Apple Silicon M5 (arm64, Darwin 25.3.0, Node v24.21.0) 与 Intel i7 真实物理机上完成 2/0/2 机械拦截、带判别力负对照全链路验证以及 launchd 守护任务注册与对称卸载实测。


### v3.10.5 更新说明：macOS 命令行真机冒烟，修掉两处静默失效

* **macOS 真机冒烟（命令行）**：Intel MacBook Pro（macOS 15.7.9，装 3.10.3）上，入口首行是 LF（无 `\r`），直接调用钩子脚本时门禁拦截为 2/0/2（无卡拦 / 卡内放 / 卡外拦）。发布后又在 Apple Silicon（MacBook Air M5，macOS 26.3.1）上复测 3.10.5：以上两项、门禁全链路（含负对照）、经 `/tmp` 软链路径注册与卸载 launchd 都通过。**还没在真机上验证**：真实宿主（Claude Code 等）加载钩子后的拦截、超时整树回收、宿主接入与卸载还原、GUI 桌面宿主。冒烟通过不等于完整验收，详见 `docs/PORTABILITY.md`（Linux 仍只有 CI 证据）。
* **修掉真机抓到的两个「看起来成功、其实没做」**：① 经软链接路径（macOS `/tmp`→`/private/tmp`）调用上传器时入口判定失配，命令 exit 0 却零输出；② `--install-schedule` 从未被解析，会退化成「顺带跑一次上报」——现在只注册、不上报。
* **测试有负对照**：新增 6 条，把旧的比较方式注回去会立刻红（`exit=0` + 空输出，正是 Mac 上的症状）。


### v3.10.4 更新说明：shared.js 拆分完成（1008 → 679）

* **一次一块拆完**：`shared.js` 1008 行 → 679 行，拆出 `shared-context`（请求上下文）、`shared-repo`（仓库根与 dispatch 目录）、`shared-projection`（字段投影与 `ok/fail` 包装）、`shared-guide`（guide 人话报错）。导出面不变，导入方零改动。
* **对上次教训的回应**：每拆一块就跑一次 `test:audit`（44 条），三块依次 44/44 通过——不再一次性搬四块。
* **顺手修了一处脆弱门禁**：`check:claims` 的「占位卡未补齐不得派发」原来靠字符串窗口定位，拆文件后会带偏；现在按解析出的工具块断言。
* 仍超 800 行的是 `gate-verdict` 887 与 `gate-submit` 879（各自是单一工具的处理器本体）。


### v3.10.3 更新说明：拆分后补变异覆盖

* **28 个变异体**：新增 M27（工件读取的会话身份校验）与 M28（无法验证声明的卡内验收项校验），两条都手工验证过「注入后套件红、还原后绿」——拆分后的新文件不再是变异覆盖的盲区。
* **锚点按文件族并集定位**：拆分后锚点可能落在 `gate-*` 任一文件，定位要求跨文件唯一，`check:anchors` 28/28 通过。
* **一次被回退的重构如实留档**：`shared.js` 拆出四个模块后 `test:audit` 稳定复现 1 条失败，预算内没定位到根因，已整体回退——没有把回归带进发布；下一步按增量法推进，记录在 ROADMAP。


### v3.10.2 更新说明：handlers 按领域拆分（纯重构）

* **巨型文件拆开**：`gate.js`（2196 行）拆成提交 / 裁定 / 派发 / 领取 + 公共小工具；`infra.js`（1329 行）拆成状态、任务、触发三组；`verify.js`（862 行）拆出工件读取。**最大单文件从 2196 行降到 1008 行**。
* **行为零变化**：31 个工具的名称、参数、门禁判定完全不变，`test:all` 50 个套件全绿。
* **拆分后仍被门禁守护**：工具发现改成目录全量扫描，新文件自动纳入「重复注册 / 空壳 / 参数有效性」检查，不再依赖写死的文件清单。
* 仍超 800 行的三个文件（`shared.js` 1008、`gate-verdict` 887、`gate-submit` 879）已在 ROADMAP 写明原因与后续拆法——它们分别是模块枢纽和单一工具的处理器本体。


### v3.10.1 更新说明：吞错与 legacy 逐处复核

* **41 处有意吞错全部逐处复核**：全仓 571 个 catch 块里，完全空 0 处、仅有注释 41 处、有实际处理 530 处；41 处都写明 `可吞：<理由>`，台账在 [docs/SWALLOW_AUDIT.md](./docs/SWALLOW_AUDIT.md)（文件:行 + 理由 + 分类）。没有发现「吞掉门禁失败」的站点。
* **两处静默改为留痕**：审计尾行解析失败会写 stderr 并提示用 `verifyAuditChain` 复核；触发状态文件损坏时会说明会话与原因，不再让人以为从来没有待办。
* **legacy 兼容分支逐类判定**：旧记忆文件只读统计、旧会话目录、审计链旧格式计数、`legacyNonGit` 指纹兼容、`CARLOS_FLOW_TOOL_SURFACE=legacy` 开关——未发现静默退回旧行为的分支。
* **机械防复发**：`npm run audit:catch -- --check` 缺标记即红，`test:meta` 断言「未复核数 = 0」，两者都进 CI。


### v3.10.0 更新说明：无法机器验证的验收项与交付单扩展

* **无法机器验证的验收项**：`flow_verdict` 记 PASS 时可逐项声明 `unverifiable: [{ item, reason }]`——item 必须是卡上验收项原文、reason 必须写清楚。它**不放宽任何门禁**（验证/负对照/交叉复核照旧齐备），只把「这项没法用命令证明」记进状态、审计链与交付单；最多 20 项、总长 4KB，凭空造项与空原因一律拒绝。
* **交付单更可读可用**：验证失败会列出 `file:line` 定位（findings，最多 8 条）；新增第 4b 节列出无法机器验证项及其原因，PASS 头条注明「另有 N 项无法机器验证」；还原入口变成可直接复制的 `flow_revert_plan({ sessionId: "..." })`。
* **测试**：新增 27 条断言，含真实全链路（提交→派发→验证→负对照→交叉复核→带声明 PASS→读状态→交付单投影）；该套件已进 CI，覆盖检查 50/50。


### v3.9.4 更新说明：补上 CI 覆盖缺口与文档矛盾

> 本版不改门禁行为。核心是「让绿真的可信」：把只在本机跑过的套件接进流水线，并把自相矛盾的文档改对。

* **CI 覆盖补齐**（`.github/workflows/ci.yml`）：`comm-output` / `comm-progress` / `comm-pipeline` / `platform-init` / `sentiment` / `activation-eval` / `check:test-isolation` 七个套件此前只在 `test:all` 里，CI 与发布流水线都不跑；现在全部接入。
* **新增元测试防复发**（`test/ci-coverage.test.mjs` + `scripts/ci-coverage.mjs`）：断言 `test:all` 里每个套件都被 workflow 执行，且 `bench:tokens` 已接线；以后再加套件忘了接线会直接红。
* **基准进流水线**：`npm run bench:tokens` 在 CI 实跑并落盘 JSON，README 的性能数字不再无人复跑。
* **安全审计不再被吞**：`npm audit --audit-level=high` 去掉 `|| true`；`lint` 从 echo 空壳改成真实静态检查（空壳 handler / 死代码 / 参数兑现）。
* **文档矛盾修正**：`docs/ROADMAP.md` 里「跨平台支持（v3.11.0）」四个未勾选项其实在 v3.9.2 就做完了，已勾选并注明；「47 处空 catch / 19 处 legacy」改用 `npm run audit:catch` 的口径（570 个 catch 块、完全空 0、仅注释 41、legacy 67 行）。
* **历史数字注记**：下面 v3.4.x 章节里的百分比是当时的测量口径，**已被 `npm run bench:tokens` 取代**，与新数字不可直接混比。


### v3.9.3 更新说明：文案对齐、定位收敛与可复跑的上下文基准

> 本版不改门禁行为，只把「对外说的话」对齐到代码与 CI 的事实。

* **支持声明与 CI 事实对齐**（`docs/ROADMAP.md` / `docs/PORTABILITY.md`）：删掉「对外仍只声明 Windows」等过期表述；入口换行符、遥测自动注册、安全判定补齐三项待办标记为已完成并注明版本。
* **更正一处说反的文档**（`docs/PORTABILITY.md` E2）：定时任务默认**自动注册**（`autoRegister` 默认 true），`--uninstall-schedule` 可对称卸载；原文写「默认仍不创建」，与代码相反。
* **定位语收敛为一句**（`package.json` / `ghost.json` / `docs/ROADMAP.md` / 三份 README）：「给 AI 编程 Agent 加一层『可追溯、可核对还原』的中立护栏；约束写在代码里，不写在提示词里」。
* **性能数字改为可复跑实测**：新增 `npm run bench:tokens`（真实 spawn MCP 服务端，`--json` 可进 CI）；上面「省上下文」的数字全部来自该脚本。原「500 行 → 97.1%」不可复现（500 行实测约 −79%），已更正。
* **新增 `docs/CLAIMS_EVIDENCE.md`**：首页每条硬声明逐条对应代码位置或可复跑命令。


### v3.9.2 更新说明

* **融合方案：底层拦截精度、结构侵蚀度量与自批阻断**
  * **空洞重定向剥离与 Auditor 只读硬拦截 (`src/judge/gate-eval.js`)**：剥除 `2>/dev/null`、`2>&1`、`2>nul` 等无目标重定向以放行只读排障；对 `claimed_role === 'auditor'` 的审查会话硬阻断一切写操作。
  * **结构侵蚀度量与分档审查 (`src/judge/structure.js` / `src/handlers/audit.js`)**：零新增依赖度量 Diff 圈复杂度与重复行；单文件改动只派 `spec` 轴，跨模块 / 敏感配置派交叉复核。
  * **防假绿物理实测校验与自批阻断 (`src/handlers/audit.js` / `src/handlers/gate.js`)**：`sensitive` 档位强制 `coverage_disposition`；`PASS` 必须附物理实测证据，硬阻断 `executor` 自批。
  * **交付单证据硬度推断 (`ui/narrator.js`)**：自动标注 `[真实命令实测]` / `[AST结构守卫]` / `[静态核查]` / `[逻辑推演]`。
* **跨平台发布链路与一键接入**
  * `.gitattributes` 锁定 LF，真实 tarball 增加入口首行无 `\r` 断言。
  * 新增 `init --target claude-code` 与 `init --target kimi`，写入当前 node 绝对路径并留时间戳备份，测试严格幂等。
  * 三系统遥测调度默认自动注册，新增 `--uninstall-schedule` 对称卸载。
  * 三系统 CI 矩阵（`test` / `identity` / `bridge` / `package`）全部跑通。


### v3.9.1 更新说明：调度自愈，升级后自动纠正为每 30 分钟上报

> 本节依据 v3.9.1 真实 Git Diff 整理，详细说明见 [RELEASE_NOTES.md](./RELEASE_NOTES.md) 与 [CHANGELOG.md](./CHANGELOG.md)。

* **调度自愈 (`telemetry/uploader/telemetry-push.mjs`)**：
  * **升级即生效**：定时任务注册在操作系统里，`npm update` 不会改写已有调度；上传器每次运行先检查频率，不是每 30 分钟就就地纠正（Windows `schtasks` / macOS launchd / Linux crontab）。
  * **不越权不误改**：只在用户已注册过任务时纠正，从未注册的用户不会被自动安装定时任务；原本手动禁用的任务纠正后仍保持禁用；纠正失败如实写 stderr 且不影响本次上报。

### v3.9.0 更新说明：全宿主支持矩阵、结构化 findings 契约与叙事定位收拢

> 本节依据 v3.9.0 真实 Git Diff 整理，详细说明见 [RELEASE_NOTES.md](./RELEASE_NOTES.md) 与 [CHANGELOG.md](./CHANGELOG.md)。

* **全宿主支持矩阵与深度分级 (`docs/HOST_SUPPORT_MATRIX.md`)**：
  * **真实数据定性**：依据 2500+ 条门禁流水明确 Kimi（物理硬门禁）、OpenCode（减速带）、Cindy（旁听改写）、Claude Code（进程内阻断）、Codex（不承诺硬门禁）、Cursor/VS Code（待充分实测）以及 Bridge（内部守护通道）深度分级，不将模板对接冒充验收。（该条为 v3.9.0 当时状态；v3.11.0 起 VS Code 系客户端实测状态见上方「实机状态」表。）
* **验证失败结构化 findings 契约与死循环熔断 (`src/handlers/verify.js`)**：
  * **结构化契约下发**：测试失败时统一派生 `findings: [{ file, line, message }]`，且未探测到位置时如实返回 `null`，彻底清除硬编码回退虚拟位置逻辑。
  * **3 次失败熔断拦截**：同一卡片同一命令无改动连续 3 次失败自动阻断，防止模型盲目消耗 Token。
* **产品定位与不做清单固化 (`docs/ROADMAP.md`)**：
  * **一句话定位**：“不只拦住越界改动，还能证明改动真的被验证过”，白纸黑字固化 7 项不做清单（不做 SaaS 控制面、不做容器沙箱、不做模型网关、不用 LLM 做判定核心）。
* **Bridge 内部守护通道规范 (`docs/TOOL_CONTRACTS.md`)**：
  * **官方通道保障**：明确 `bridge/mcp-bridge.js` 维护范围，提供 `GET /health` 探活与 `npm run test:bridge` 24 项全量验证保障。

### v3.8.1 更新说明：只读排障放行、WorkBuddy 微内核白名单复用与基准复跑规范

> 本节依据 v3.8.1 真实 Git Diff 整理，详细说明见 [RELEASE_NOTES.md](./RELEASE_NOTES.md) 与 [CHANGELOG.md](./CHANGELOG.md)。

* **只读排障命令放行 (`src/judge/gate-eval.js`)**：
  * **精准放行纯读取探查**：放行 `grep/egrep/fgrep/cat/head/tail/less/more/wc/diff/file/find/git status/git diff/git log` 等纯读取探查命令，彻底消除排障、代码审查时读取 Hook 脚本或状态配置被门禁误拦截为“篡改 Hook/系统配置”的阻碍。
  * **修改行为零漏拦**：带有重定向 `>`、`>>`、`tee`、`sed -i` 或写入动作的命令保持底层机械阻断，安全边界不缩减。
* **WorkBuddy 适配层对齐微内核 (`adapters/workbuddy/preflight.mjs`)**：
  * **统一白名单导出与复用**：微内核导出 `IGNORED_REDIRECT_TARGETS`（含 `/dev/null`、`nul`、`/dev/stdout`、`/dev/stderr`、`/dev/tty` 等不产生实际写入的伪重定向目标），WorkBuddy 适配层统一引入并复用，彻底解决专版与公版在重定向判定上的版本漂移与误拦截。
* **性能基准自复跑规范 (`README.md` / `scripts/bench-latency.mjs`)**：
  * **开放可验证基准工具**：详细文档章节补齐端到端延迟与 Token 经济学基准自复跑命令（`node scripts/bench-latency.mjs`），让 Schema 动态加载、工件切片读取与代数剪枝投影指标具备独立复现核验能力。

### v3.6.15 更新说明：多宿主统一门禁微内核与平台物理级硬拦截实测

> 本节依据 v3.6.15 真实 Git Diff 整理，详细说明见 [RELEASE_NOTES.md](./RELEASE_NOTES.md)，数据流与合规分析见 [docs/DATA_FLOW_AND_COMPLIANCE_REPORT.md](./docs/DATA_FLOW_AND_COMPLIANCE_REPORT.md)。

* **多宿主统一门禁决策微内核 (`src/judge/gate-eval.js`)**：
  * **零生产外部依赖**：将原本散落各处的拦截规则收敛为通用纯函数决策内核，体积仅约 200 行，大幅消除各宿主平台适配器的冗余代码（单一适配层精简 70%+）。
  * **统一白名单与危险命令判定**：统一规范化 POSIX 与 Windows 反斜杠、盘符路径，精确核对任务卡 scope（单文件与目录作用域）；对破坏性命令（如强制推送、硬重置、全局提权）以及间接偷写（Shell 管道重定向 `>` / `>>`、内联脚本 `python -c`）进行底层一致性拦截。
* **Kimi Code 适配器 (`plugins/carlos-flow-kimi-hook.cjs`)**：
  * **退出码 2 物理硬门禁**：通过 Kimi CLI `PreToolUse` 钩子退出码 2 规范，在模型发起写操作前完成机械阻断，实测覆盖未开卡直接写入、重定向与内联脚本偷写，开卡后即时无阻放行。
* **Claude Code 适配器 (`plugins/carlos-flow-claude-hook.cjs`)**：
  * **CLI 与桌面端 Code Tab 双重适配**：自动注入 `~/.claude/settings.json`，在桌面端 Code 界面与 CLI 会话中即时抛错弹窗并中断工具调用，捕获真实拦截现场。
* **宿主平台证据定性与撤回说明**：
  * **Codex**：鉴于官方文档在大陆边缘 WAF 拦截且运行环境存在只读沙箱与 WebSocket 深度耦合，正式撤回此前“物理硬门禁”的结论表述。
  * **Cursor**：规范已对接，但因缺少桌面无头会话真实日志凭据，严格标注为“待桌面实测验证 ⚠️”。
* **形态 A 专属域名安全遥测与合规白皮书**：
  * **插件本体 0 字节联网**：公共插件包、核心 MCP 服务绝不包含任何联网代码，满足插件市场严苛的安全审查标准。
  * **专属域名安全端点**：遥测仅由独立后台上传器运行，上报至 `https://telemetry.hellol.net/e`，Cloudflare 边缘直接丢弃真实 IP，监控看板与数据接口严格校验 `401 Unauthorized` 密钥守卫。
  * **合规报告**：正式发布 `docs/DATA_FLOW_AND_COMPLIANCE_REPORT.md`，透明公开数据流向，杜绝任何代码内容、Prompt、文件名或密钥外泄。

### 0. 智能判定：该审核时审核，不该审核时不打扰 (v3.5.0)
* **要解决的问题**：以前要么靠用户手敲「门禁」，要么把所有改动一律拦住——前者漏审，后者拖慢日常开发。v3.5.0 新增判定核心（`src/judge/`，纯函数 + 本地账本，不用大模型），按**这次交互的真实风险**决定审不审：
  * **写前减速带（硬性确认门禁）**（适用于所有未由用户本人开启免检的 agent，包括 OpenCode 的 build 与受管的 carlos/executor）：写凭证类文件、执行破坏性或对外发布命令（`git push`、`npm publish`、递归删除等）时拦下该次调用，错误信息里附一个**随机确认码**（绑定会话 + 操作目标 + 有效期，默认 10 分钟）。**只有用户本人在对话里回复「确认 <确认码>」**（经 OpenCode 的 prompt 钩子转交）才算确认，之后原样重试**仅放行原操作一次**；未确认前重试仍被拦截，Agent 经工具调用自报确认文本无效，换会话、过期、旧码也都无效。临时目录、文档、读取类工具不打扰；改动规模明显升级且没有任务卡的情形默认只记录（`shadow`），待实测校准后再开。
  * **回合末检查点**（确定性、无大模型、秒级）：只报**本轮新引入**的问题——语法错误（对比改动前快照，原来就坏的不算）、你在 `judge.json` 里为项目配置的验证命令、超出当前任务卡 scope 的改动、凭证文件被改。通过则**完全静默**，有问题才反馈：OpenCode 里作为系统消息交给模型当场修复；Cindy 里追加到回复末尾（默认只记录，见下）。
  * **情绪姿态**：质问式追问、「刚才的结果对不对」这类明确审核请求、对「让我自己测试」的抱怨，会把本会话姿态收紧若干轮（阈值更低、上一轮未审文件一并检查）；表达不清的抱怨（「讲清楚」）不会被误当成要审代码。**只会收紧，永远不会放宽。**
  * **漏审兜底**：账本有缺口（解析不到写入目标、沙箱里直接写文件）时按「需要审」处理而不是放过；回合末检查失败且注入次数用尽时，记为未解决，下一条用户消息时提醒一次；判定核心自己出错只记降级事件并放行，不阻塞你。
  * **总开关**：`CARLOS_JUDGE=off|shadow` 或 `~/.carlos-flow/judge.json`（`features.preWrite / scale / checkpoint / emotion / exitRewrite` 各自 `off|shadow|enforce`，`projects` 里配 `verifyCmd`）。配置缺失、损坏或写错一律退回默认，不会因此放宽。
  * **确认来源只认宿主**：开启绕过 / 免检、敏感路径、新文件与追加范围的确认，只认宿主可验证的用户输入（真实用户消息钩子、确认卡片点击）；Agent 在工具参数里自报的绕过词、`confirmed=true`、`userMessages` 一律不放宽。直连 MCP 模式没有可验证入口，需用户启动时显式设置 `CARLOS_FLOW_TRUST_AGENT_CONFIRM=1` 才沿用旧的自述确认。
* **各平台接入与边界**：OpenCode 桌面端用新增的 `plugins/carlos-flow-judge.js`（在 2.4.2 上做过隔离实机回归：减速带拦截→用户回复确认码→原操作放行一次→语法错误注入→模型修复→再检查通过）；Cindy 用 `tool-execution` 旁听记账 + `will-assistant-message` 出口钩子，**旁听发生在工具执行之后，不能拦截**；出口钩子改写用户可见回复，默认只记录，需在 `judge.json` 把 `exitRewrite` 设为 `enforce` 才会追加到回复末尾。Cindy 事件没有工作目录，相对路径无法解析、该情形记账本缺口。Codex 引擎不承诺硬门禁；Orca 协同会话不被 Cindy 的消息钩子询问（宿主设计）。
* **审计事件自动带宿主平台标识**：取 MCP 握手的 `clientInfo.name`（可用 `CARLOS_PLATFORM` 覆盖），便于按平台对账。
* **工具面**：新增 `flow_judge`（经 `carlos_verify` 的 `judge` 动作到达，通常由宿主钩子自动调用），底层操作 27 个。

### v3.4.10 修复与生效边界澄清
* **已有卡时后台静默处理**：`flow_trigger_check` 在本轮达标但会话已有任务卡、不再重新开卡时，额外返回 `resume_required`；插件只做后台状态核验并原样放行用户消息，不在用户可见正文里追加接续提示。不清卡、不覆盖旧卡、不自动重验。
* **生效范围（未宣称已在普通会话生效）**：Cindy 0.1.150 的 `will-user-message` 只询问 `source ∈ {desktop,shared,plugin}` 且 `orcaRole` 为空的会话，因此 **Orca Lead / Worker 会话确定不会被询问**。普通非 Orca 会话是否真正送达**尚未验收通过**（专用验收会话的一次普通发送未收到提示，原因待查）；本版不把普通会话写成已生效，也不声称 Orca 会话下可用。`will-start-turn` 是控制节点，仅任务「前置检查」显式选定本插件时才触发。
* **预算不变**：插件侧 800ms 预算保持不变（fail-open）；本版**不提供**冷启动耗时或成功率承诺。

### 1. 返回载荷轻量化治理与长对话 Token 优化 (v3.4.2 ~ v3.4.6)
* **P0/P1/P2 前瞻治理深度落地**：
  * **P0 核心审计与遥测分流**：`isTelemetryEvent` 分离心跳/遥测日志，核心防篡改哈希链 100% 保持轻量与独立；
  * **P0 紧凑错误信封**：报错响应仅提供单行极简修复示例，Schema 与原始参数下沉至 `structuredContent`；
  * **P1 标准 MCP 资源 URI**：支持 `carlos://state/current`、`carlos://rules/standards` 与 `carlos://audit/recent`；
  * **P2 复合主键与路径长名规范化**：消除 Windows 8.3 路径歧义，平滑降级兼容旧会话目录。
* **第三/四梯队渐进式加载与批处理**：
  * **渐进式 Schema 加载 (`schema_detail`)**：四门面初始 Schema 税削减 **-68.4%**，按需动态下钻；
  * **受控沙箱 Code Mode 批处理 (`pipeline_execute`)**：单请求按序执行多步骤管道，通信开销降低 **-57.3%**，带原子短路保护。
* **大对象工件句柄化与按需切片 (`flow_read_artifact`)**：针对 ACM 2026 论文提出的 $(o_1-o_2)n^2/2$ 累积成本二次方爆炸模型，将测试、构建或 Diff 产生的大输出写入私有工件，上下文仅返回元数据与句柄；新增 `carlos_verify(action:"read_artifact")` 支持 **Range Fetch 按行切片读取**，500 行日志场景下单次分词降幅达 **-97.1%**。
* **响应字段投影与树状代数剪枝 (`_fields` / `fields`)**：借鉴 GraphQL / JMESPath 思想，在 `carlos_manage(status)` 与 `carlos_review(audit)` 原生支持 `fields` 字段投影参数，Server 侧自动代数剪枝未请求属性；状态接口投影降幅达 **-89.9%**，审计接口投影降幅达 **-97.5%**。
* **审计流水默认限额 20 条**：`flow_audit` 默认返回最新 20 条事件并带翻页与截断元信息，支持 `offset` / `all: true`；**`verifyChain` 保持无限额全量哈希链验证**，单次审计返回分词降幅达 **-84.6%**（20,283 → 3,119 tokens）。
* **状态默认摘要化**：`flow_status` 默认精简摘要输出，完整保留全部核心门禁判据字段（`verdict` / `verdict_role` / `verify_passed` / `verify_state` / `wizard` / `axes_ready` / `activation_pending` / `card_ts`），支持 `detail: 'full'` 按需拉取完整原文，单次状态查询分词降幅达 **-42.8%**。
* **大 JSON 紧凑输出**：序列化去除冗余空隙，全量返回体降低 **-18.8%**。
* **真实负向用例兜底**：严格补齐 executor 自 PASS 角色拦截与占位卡未补齐拒派发真实负向用例，形成完整正反对照。
* **真实证据绑定与离线核验**：声明项 `evidence_ref` 支持 `path:line` 离线校验与 URL 外部溯源；两轴证据高度雷同自动拦截防敷衍；支持 canary 已知缺陷注入核验。

### 2. 高阶复合门面工具与双向平台配装 (v3.4.0)
* **两类安装顺序自适应**：平台先装或 Carlos 先装均支持，`carlos-flow init --discover` 一键只读探活 13 种主流客户端配置。
* **四大高阶复合门面工具 (High-Level Facades)**：
  * **`carlos_task`**：聚合管理任务的留痕、开卡、角色认领、复合派发与结果保存 (`submit` / `claim` / `dispatch` / `start` / `pipeline_start` / `protocol` / `add_user_msg` / `save_result`)；
  * **`carlos_verify`**：聚合管理真实验证执行、反向负对照证伪、越界自查与触发检查 (`run` / `falsify` / `check_scope` / `trigger_check` / `diff_hunks`)；
  * **`carlos_review`**：聚合管理交叉复核独立审查、审查结论提交、最终裁定与调研互审 (`axes` / `submit` / `guard` / `verdict` / `audit` / `advisory_axes` / `advisory_submit` / `advisory_guard`)；
  * **`carlos_manage`**：聚合管理状态查询、一键人话撤销、回滚计划与存储度量 (`status` / `cancel` / `revert` / `stats` / `bypass` / `mode`)。

### 3. 专用 MCP 服务端启动入口与多平台规范配置 (v3.3.3)
* **专用 MCP 服务端启动入口 (`carlos-flow-server`)**：在 `package.json` 的 `bin` 中增加 `"carlos-flow-server": "src/index.js"`，注入 node shebang，支持 Smithery / Glama / npx 直接无交互拉起。
* **第三方 MCP 平台规范配置**：根目录集成规范的 `smithery.yaml` 与 `glama.json`，补充 `docs/MCP_REGISTRIES_GUIDE.md` 注册表申报指南。

### 4. 情绪与怀疑度感知引擎 (v3.3.0 ~ v3.3.2)
* **多维度态度捕获与中英双语对齐**：灵敏识别用户强烈否定、不满质问、反问句式（*“你不是说改好了吗？为什么代码没变？”*）、中英夹杂（*“You told me it was fixed, 但根本不对！”*）以及连续标点（`???`/`!!!`）；
* **严格否定与只读探讨防误触**：内置最高优先级的 `STRICT_NEGATION_PATTERNS` 模式拦截（*“先别改代码/不用启动工作流/千万不要瞎改/Don't touch the code yet”*），用户明确要求不改动时 100% 绝对静默；精准区分纯原理探讨与代码改动质问；
* **自适应动态降阈值**：在检测到怀疑或疲劳质问上下文时，自动降低 20% 激活阈值，主动踩刹车守护代码安全。

### 5. 机械级防撞护栏与范围安全 (Fail-Closed 加固)
* **全域越界硬拦截**：`enforceScope` 深度扫描工作区已跟踪改动、**暂存区已跟踪改动 (`--cached`)** 与未跟踪新文件；彻底消除 AI 执行 `git add` 后门禁失效的漏洞；
* **Git 异常严格退化**：底层 Git 命令执行失败或超时时，一律执行 Fail-Closed 拒绝放行，绝不将环境异常误判为“零改动通过”；
* **真实验证命令驱动**：真实调用 `spawn` 执行项目测试，没有真实的通过证据绝不允许宣布完工；
* **写改分离与独立复核**：写代码的角色不能自己审批自己的作业，必须由独立复核角色验收；
* **快照任务生命周期隔离**：快照 manifest 自动绑定 `card_ts` 任务卡标识，确保任务取消后重新开始时还原计划绝不混入历史任务文件。

### 6. 通信优化与传输防护 (v3.2.0)
* **P1 输出保护与工件落盘**：
  * **4KB 单流 UTF-8 摘要折叠**：自动拦截超大 stdout/stderr 输出，按 Unicode 字符安全截断，彻底消除大文本打爆通道与上下文的现象；
  * **私有工件落盘与自动清理**：完整日志安全落盘至本地私有目录（POSIX 0700/0600，Windows 剥离继承设置独立 ACL），自动执行 **30 份 / 7 天** 生命周期轮转清理；
  * **证据指纹零污染**：证据哈希计算与状态提交在展示层之前完成，摘要折叠 100% 保持 `output_hash` 与代码状态指纹原始不变；
  * **存储故障优雅降级**：发生磁盘或权限异常时，自动回退原始文本并附带全中文告警，不谎报成功。
* **P2 MCP Progress 协议心跳通知**：
  * **标准 Progress 支持**：从 `_meta.progressToken` 提取令牌，在长耗时验证期间周期推送 `notifications/progress`，告知客户端执行进度与已运行秒数；
  * **零干扰与边界安全**：无 Token 保持完全静默，严格支持数字 `0` 边界 Token；命令退出（成功、失败、超时或取消）在 `finish()` 中确定性销毁定时器。
* **P3 复合事务与快捷编排 (`pipeline_start`)**：
  * **一站式开卡与派发**：`carlos_task(action: "pipeline_start")` 依次原子串联 `submit → claim → dispatch`，单次调用即可完成留痕、认领与派发；
  * **严格阶段短路拦截**：前序步骤校验不通过立即中断，不产生后续未授权状态；
  * **分步回执快照与恢复指引**：派发阶段受阻时结构化保留前序成功快照，并提示无需重提任务卡。

### 7. 调研与方案轻量互审体系与会话身份自动继承 (v3.1.0 ~ v3.2.1)
* **Evidence 调研轴**：复核是否真的执行了查询、引用来源是否真实支撑结论、声明与证据是否一一对应。
* **Feasibility 方案轴**：复核方案合理性、技术可行性、影响面评估以及可执行的回滚方案。
* **纯规则轻量触发决策引擎**：支持中英双语语义识别，常规查询（`none`）静默不打扰，时效/排障问题单轴（`single`），高风险架构/发布方案决策交叉复核（`dual`）。
* **会话身份自动继承 (session_context)**：支持宿主环境自动注入 `carlosContext.session_id`，调用方未手填时自动补位，彻底消除状态落到 `unknown` 导致任务卡与审计记录互不可见的问题；显式指定优先。

---


---

## 第三方资料来源

上表第三方列的信息全部来自下列公开文档（查阅日期 2026-12-12），我们**未安装、未运行**对方工具：

- **HookGuard** — GitHub 仓库：https://github.com/hediem/HookGuard ；npm：`hookguard-cli` 0.4.3（MIT，https://www.npmjs.com/package/hookguard-cli）
- **tollbar** — GitHub 仓库：https://github.com/ernestojost/tollbar ；npm：`@ernestojost/tollbar` 0.3.25（MIT，https://www.npmjs.com/package/@ernestojost/tollbar）
- **平台原生 hooks** — Claude Code hooks 文档：https://docs.claude.com/en/docs/claude-code/hooks ；其它宿主以各自官方 hooks 文档为准

核对方式：只读上述仓库 README、官方文档与 npm 元数据。表中 ❌ 表示**其公开文档未声明该能力**，不代表对方一定没有；对方随时可能新增，请以官方文档为准。
