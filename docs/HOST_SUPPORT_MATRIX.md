# Carlos Flow 宿主支持矩阵与深度分级

> 语言: [中文](./HOST_SUPPORT_MATRIX.md) | [日本語](./ja/HOST_SUPPORT_MATRIX.md) | [Русский](./ru/HOST_SUPPORT_MATRIX.md)

本矩阵基于 2026 年 12 月真实门禁审计流水（2500+ 条记录）与各宿主钩子代码实现编制，明确各渠道支持深度与已知边界，**不将模板对接或配置导出冒充为已验收**。

## 3.12.8 阻断矩阵与架构边界

CI 与发布仍对 Windows、Linux、macOS 执行同一完整验证，macOS 固定标准 Intel x64 `macos-15-intel`；不将 Intel CI 结果当作本轮 arm64、真实 Hook 或桌面界面验收。浮动 arm64 队列未领取导致的取消单独留证，不以历史成功或换 runner 自报功能通过。

## 3.12.2 核实口径

- 写前拦截仅声明已加载并验证对应 Hook 的渠道；MCP 四门面与事后审计不拦宿主绕开门面的所有工具。
- 公版洞察统一按可信宿主上下文选择展示，未知宿主纯文本；响应签发不等同已展示，消息摘要匹配不等同真实按钮点击。
- 本轮新增包级 init→配置→MCP 门面验证，不把三系统 CI 说成每个真实宿主均已验收；Cursor 保持待验证，Codex 按真实 Hook 日志核对。

## 一、支持深度分级定义

- **物理硬门禁**：在宿主派发或执行写操作前进行机械式进程级/退出码拒绝，前提是原生钩子已加载且宿主按协议执行；不等于 OS 沙箱，也不保证任意自定义脚本全部写入可解析；
- **减速带门禁**：在关键操作前拦截并下发随机确认码，仅允许真实用户在对话中确认后放行一次；
- **旁听与改写**：事件发生在工具执行之后，仅做流水记账；出口钩子检查通过时静默，异常时改写末尾提醒；
- **待实测 / 不承诺**：仅提供配置模板或处于受限环境，不宣称硬门禁。

---

## 二、全宿主支持深度矩阵

| 宿主 / 通道 | 接入机制 | 门禁深度 | 覆盖能力范围 | 已知边界与约束 |
|---|---|---|---|---|
| **Kimi CLI / Kimi Code** | `PreToolUse` 钩子 (退出码 2) | **物理硬门禁** | 未开卡阻断、偷写重定向拦截、内联脚本拦截、破坏性命令拦截 | 退出码 2 规范生效；开卡后即时无阻放行 |
| **OpenCode** (桌面端) | `plugins/carlos-flow-judge.js` (`permission.evaluate` / `execute.before` + `idle`) | **减速带门禁 + 回合末检查** | 所有非免检 agent 的凭证写入、门禁状态篡改、越界写入（存在有效任务卡时）、破坏性命令拦截；语法诊断、自动开卡 | 需 OpenCode >=2.4.2；减速带需真实用户输入确认码；init/doctor 检测插件版本与哈希漂移及遗留插件；`doctor --runtime` 只读体检本地审计链、状态文件与负对照恢复日志 |
| **Cindy** (桌面端) | `chip` 沙箱 + `will-user-message` + `did-tool-execution` + `will-assistant-message` | **旁听记账 + 出口改写** | 智能触发自动登记占位卡、执行后审计流水记账、回合末状态检查与改写 | 旁听发生在工具执行后，不能事前物理硬拦；Orca 协同会话宿主不派发消息钩子 |
| **Claude Code** (CLI) | 进程内 Hook (`PreToolUse`) | **硬门禁** | 越界文件写入、破坏性 shell 拦截、系统配置防篡改 | 需配置对应 hook 脚本 |
| **Codex** | MCP Stdio | **不承诺硬门禁** | 任务卡状态机、流水记账、只读检查 | 处于沙箱与只读限制，不承诺外部物理硬门禁 |
| **GitHub Copilot (VS Code)** | MCP Stdio（`init --target vscode` → `.vscode/mcp.json`） | **MCP 门面工具调用（非物理硬拦截）** | 标准 MCP 四门面工具调用、任务卡状态机、留痕/验证/复核 | 无原生 PreToolUse 钩子，不能事前物理拦截；Windows 实机使用验证（v3.11.0 修复反馈问题），Linux/macOS 待实测 |
| **Kilo Code (VS Code 扩展)** | MCP Stdio（在自身 MCP 配置填同一 stdio 命令，无专用 `init` 模板） | **MCP 门面工具调用（非物理硬拦截）** | 标准 MCP 四门面工具调用、任务卡状态机、留痕/验证/复核 | 同上：无原生 PreToolUse 钩子；Windows 实机使用验证（v3.11.0 修复反馈问题），Linux/macOS 待实测 |
| **Cursor / Cline** | MCP Stdio (`templates/`) | **待实机充分验收** | 标准 MCP 四门面工具调用、状态管理 | 仅提供标准模板与协议支持，硬门禁取决于宿主原生策略 |
| **Bridge 快速客户端** (`client/carlos.js`) | 本地 TCP (`127.0.0.1:19099`) | **内部受信守护通道** | 跨进程状态查询、CLI 初始化、管理操作 | 仅本地访问，随机 Token 挑战握手鉴权，30 分钟空闲自退 |

---

## 二之一、操作系统维度

当前核心矩阵（test / bridge / identity / package）已接入 Windows / Linux / macOS 三系统 CI 自动化测试。核心命令行工具（Claude Code / OpenCode / Kimi CLI）已具备跨平台一键接入能力；VS Code 内 GitHub Copilot / Kilo Code 已在 Windows 通过实机使用反馈验证（MCP 门面工具调用，非物理硬拦截）；GUI 桌面软件待实机充分验收。跨平台覆盖清单与开发计划见 [`docs/PORTABILITY.md`](./PORTABILITY.md)。

| 宿主 / 通道 | Windows | Linux | macOS |
|---|---|---|---|
| **Claude Code** (CLI) | 已验证 | CI 自动验证（一键接入） | 已验证（M系列+Intel真机实测） |
| **OpenCode** | 已验证 | CI 自动验证（一键接入） | 已验证（M5 插件加载实测 + CI 自动验证） |
| **Kimi CLI / Kimi Code** | 已验证 | CI 自动验证（一键接入） | 已验证（M系列+Intel真机实测） |
| **Cindy** (桌面端) | 已验证 | 待实测 | 待实测 |
| **Codex** | 不承诺硬门禁 | 待实测 | 待实测 |
| **GitHub Copilot (VS Code)** | 已验证（实机使用反馈，v3.11.0 修复） | 待实测 | 待实测 |
| **Kilo Code (VS Code 扩展)** | 已验证（实机使用反馈，v3.11.0 修复） | 待实测 | 待实测 |
| **Cursor / Cline** | 待实机充分验收 | 待实测 | 待实测 |
| **Claude Desktop** | 待实机充分验收 | 不适用（无官方 Linux 版） | 待实测 |

## 二之二、VS Code 系客户端实测反馈与修复（v3.11.0）

2026-12-14 在 VS Code 内运行 GitHub Copilot 与 Kilo Code 的真实使用反馈，推动并在 v3.11.0 修复了以下问题：

- **业务拒绝带 `isError:true`**：卡片/参数不合规不再在宿主里显示成「调用成功」。
- **写操作强制真实 `sessionId`**：缺失或 `unknown` 直接拒绝并给出下一步（读操作放行，`flow_status` 返回 `session_warning`），避免多个会话共用 `unknown` 槽位互相覆盖。
- **元数据级敏感拆分**：`package.json` / 锁文件 / `Dockerfile` / `Makefile` 不再算凭据级敏感（需确认可放行，回执单列 `metadata`）；凭据级（`.env` / `id_rsa` / `.npmrc` 等）仍硬敏感。
- **`schema_detail` 返回真实 `inputSchema`**：不再返回静态协议文本。
- **非 Git 仓库指引**：开卡返回 `non_git_workspace` + `next_step`（`git init` 或 `kind:"doc"`），`check_scope` 文案同步补齐。
- **scope 通配符提示**：明确不支持 `*` / `?`，按字面路径精确匹配并给出正确写法。
- **缺 `verify.cmd` 提示**：开卡成功但缺验证命令时返回 `verify_missing` + `next_step`（不硬拒，保持兼容）。
- **终端/宿主可用性**：CLI 支持 `--version` / `--help` / 无参用法与 `--key=value` 扁平参数（PowerShell 无需拼 JSON 引号），`doctor` 盘点多副本与失效入口，`pickBridgePort` 先复用同身份 bridge。

> 说明：这两类客户端没有项目级 `PreToolUse` 钩子，门禁深度为 **MCP 门面工具调用**，不是物理硬拦截。修复的回归由 `test/ux-fixes.test.mjs`、`test/facade-surface.test.mjs`、`test/platform-init.test.mjs`、`test/gate-path-alias.test.mjs` 与三系统 CI 保障；仓库没有自动化真实 VS Code 宿主 harness，证据是实机使用反馈 + 回归测试 + 通用 MCP 握手。

## 二之三、Codex CLI 真实日志卡点与修复闭环（v3.10.6）

依据维护者本机真实 Codex CLI 会话历史（多段会话日志，标识不公开）进行实证复原与针对性加固：

1. **PowerShell `2>$null` 伪重定向误判根治**：
   - 现象：Codex 执行环境探测（`npm ls -g --depth=0 2>$null`）触发 `shell_redirect_no_card` 硬拦截；
   - 根因：正则将 PowerShell 的标准错误重定向 `$null` 误作为磁盘文件写入；
   - 修复：在 `src/judge/shell.js` 与 `src/judge/gate-eval.js` 中将 `2>$null`、`>$null` 作为纯丢弃只读项处理，彻底消除误拦。
2. **Codex PreToolUse 钩子阻断协议对齐**：
   - 现象：如果钩子使用非零退出码阻断，Codex CLI 会判定为 Hook 脚本崩溃并产生异常；
   - 根因：Codex 要求 PreToolUse 钩子以退出码 0 退出，并通过 stdout 输出 `{ decision: "block", reason: "..." }` 结构完成拦截；
   - 修复：在 `plugins/carlos-flow-claude-hook.cjs` 中增强 `isCodex` 判定（识别 `CODEX_SESSION_ID`、`turn_id` 及 `01a2...` 会话前缀），阻断时以 `exit(0)` 输出标准 JSON block，实现温和拦截并引导模型。
3. **支持 `init --target codex` 原生安装**：
   - 现象：以往依赖手动拼接 TOML 导致出现重复的 `[mcp_servers.carlos-flow]` 条目或路径反斜杠转义错误；
   - 修复：`client/carlos.js` 原生实现 `init --target codex`，原子安全配置 `~/.codex/config.toml` 与 `~/.codex/hooks.json`，带时间戳备份且保证幂等。
4. **`doctor` 纯只读盘点集成**：
   - `client/carlos.js doctor` 增加对 `~/.codex` 的纯只读探测，诊断 MCP 声明与 Hook 注入状态；`doctor --runtime` 追加本地运行数据只读体检（不写文件、不修复）。

---

## 二之四、洞察交互能力矩阵核实（2026-12-15）

本节只记录公版洞察模块当前可核实的交互能力，不把模板或未实测能力写成已接入。核对方式：`ui/insights-renderer.js` 的能力矩阵、`test/insights-host-matrix.test.mjs` 的逐宿主渲染断言，以及 `ui/quick-fill-core.js` 对宿主原生接口的显式要求。

| 宿主 | 展示 | 点击发送 | 双击 Ctrl 快捷填入 | 核实结论 |
|---|---|---|---|---|
| **Cindy** | `cindy-ui` 交互卡片 | 宿主原生按钮 `send` | 未接入（公版侧声明与适配已就绪，待宿主接口） | `card:true`、`clickSend:true`；点击回执捕获链路已接入（预登记 + `carlos/user-turn` 匹配 + JSONL 核验），真实界面点击回执未取得。原生快捷填入当前未接入：已核对当前 Cindy 0.1.188 源码与 ASAR 构建，宿主未向插件转交原生裸 Ctrl 双击事件，现有草稿写入接口 `cindy.ui.draft` 亦未提供提交时刻的焦点、严格空草稿与取消信号原子校验。公版侧已补齐 `ghost.json.quickFill` 声明、`main.js` → `carlos/quick-fill` 动作处理器（校验 `sessionId`、能力声明与 `expected` 原子条件）及单点 `quick_filled` 本地标记与探针状态映射；这些只证明公版侧准备就绪，不改变宿主未接入结论 |
| **OpenCode** | 纯文本 | 不提供 | 未接入 | 无此洞察卡片/原生草稿通道声明 |
| **Claude Code** | 纯文本 | 不提供 | 未接入 | 公版钩子只做门禁，不提供洞察卡片/草稿通道 |
| **Kimi CLI / Kimi Code** | 纯文本 | 不提供 | 未接入 | 公版钩子只做门禁，不提供洞察卡片/草稿通道 |
| **Codex** | 纯文本 | 不提供 | 未接入 | 公版接入为 MCP/钩子，不提供洞察卡片/草稿通道 |
| **Cursor / Cline** | 纯文本 | 不提供 | 未接入 | 标准 MCP 合同，无洞察交互能力 |
| **VS Code Copilot / Kilo Code** | 纯文本 | 不提供 | 未接入 | MCP 门面工具调用，无洞察交互能力 |
| **通用 MCP / CLI** | 纯文本 | 不提供 | 未接入 | 保守降级，不假定交互能力 |

核实限制：

- 点击回执捕获/核验与 `probeHostQuickFillCapability` 通道探针已具备；真实界面点击回执仍未取得，不宣称真实宿主点击已验收。
- 公版侧 C1～C4 已落地并有本地测试：`ghost.json.quickFill` 声明（不声明 `mcpApps`、不改 `minCindyVersion`）、`createQuickFillHostHandler` 校验 `capabilities` 与 `expected` 并拒绝未声明原子草稿 CAS 的宿主、会话绑定与重复触发 `alreadyFilled` 拒绝、`resolveQuickFillStatus` 只映射为 `unsupported`（未接入）或 `unverified`（待实测）而永不因探针返回 `verified`。模拟适配测试通过不代表真实宿主通道已通。
- 所有宿主的原生双击 Ctrl 快捷填入均为“未接入/待实测”；没有宿主公开通道时不注册全局键盘监听、不伪造独立面板。当前已针对性核查 Cindy 0.1.188：插件快捷键仅支持「修饰键+普通键」且不包含裸修饰键连击，宿主亦未向插件暴露实时主输入框焦点与原子草稿 CAS 接口；公版控制器已加固组合输入、自动重复、其它修饰键、左右键交叠与时钟回退等纯算法边界，但宿主原生接入仍保持未接入。
- 未知宿主一律降级为纯文本；相关行为由 `test/insights-host-matrix.test.mjs` 验证。
- 主流程结构化卡片与模式口令（2026-12-17）：开卡/补齐、自动激活、模式切换与洞察/裁定回执只在 Cindy 宿主返回 `cindy_ui_card` + `cindy_ui_structured` + `card_hint`（OpenCode 等纯文本宿主与直连不返回，避免输出不可渲染的 `cindy-ui` 块），不依赖被 Orca 会话跳过的 `will-*` 钩子，零新增权限；真实用户消息口令会在 Cindy `carlos/user-turn` / OpenCode prompt 钩子后台切换 `state.mode`。卡片仍须模型按 `card_hint` 原样展示；真实 Cindy 界面是否渲染、按钮是否可点为未验证，不把回执签发当作已展示或已点击。
- OpenCode 状态提示（2026-12-26 调整）：不再通过 `session.hook("context")` 改动系统提示（会令提示缓存整段失效）；模式切换、自动激活与已有卡提示改走 `session.synthetic` 追加带来源标记的提示消息，不改写用户原话；检查点未处理提醒与 `audit_incomplete` 只保留在会话状态，由 `flow_judge status` 查询带出。OpenCode 桌面端真实用户消息的 metadata 固定为 `agent/attachments/comments/displayText/model` 五项；用户本人判定只允许顶层会话（无 parentID）且 metadata 为空或仅含这五项，出现 `source` 等其它键仍按不可信拒绝。真机显示与模型是否按提示回复待本次验收，不改写门禁判定逻辑。

---

已修复（v3.9.2，2026-12-12 发布）：3.9.0 的发布包 `client/carlos.js` 首行为 CRLF（`#!/usr/bin/env node\r\n`），在 macOS / Linux 上无法直接启动。v3.9.2 加入 `.gitattributes`（`* text=auto eol=lf`）并把「入口首行无 `\r`」写进 `test/package-e2e.mjs` 断言，三系统 CI 的 `package` 任务实跑通过；`npm view carlos-flow dist-tags.latest` 现为 3.9.2。

---

## 三、真实调用分布佐证（2026-12 门禁审计事实）

> 说明：以下数据几乎全部来自 Windows 环境（macOS / Linux 的 CLI 启动问题与遥测未自动上传，见 `PORTABILITY.md` E3），不能用于判断 macOS / Linux 需求。

从实际门禁审计流水提取的 2512 条有效操作分布：
- **Cindy**：1866 次（最活跃交互环境：开卡、派发、快照、两轴审查）
- **Kimi / Kimi-Code**：130 次（硬拦截：偷写重定向 5 次、未开卡破坏性写入 16 次、高危命令 7 次）
- **Claude / Codex**：43 次（越界重定向 6 次、未开卡拦截 11 次、破坏性命令 3 次）
- **OpenCode**：18 次（状态机流转、减速带校验、负对照与审查）

---

## 四、验证与排障指令

- 检查 MCP 服务端自检：`npm test`
- 检查单包与物料一致性：`npm run check:parity`
- 检查宣称与代码兑现度：`npm run check:claims`
- 检查 Bridge 守护进程身份与探活：`npm run test:bridge`
