# Carlos Flow 宿主支持矩阵与深度分级

本矩阵基于 2026 年 12 月真实门禁审计流水（2500+ 条记录）与各宿主钩子代码实现编制，明确各渠道支持深度与已知边界，**不将模板对接或配置导出冒充为已验收**。

## 一、支持深度分级定义

- **物理硬门禁**：在宿主派发或执行写操作前进行机械式进程级/退出码阻断，不可绕过；
- **减速带门禁**：在关键操作前拦截并下发随机确认码，仅允许真实用户在对话中确认后放行一次；
- **旁听与改写**：事件发生在工具执行之后，仅做流水记账；出口钩子检查通过时静默，异常时改写末尾提醒；
- **待实测 / 不承诺**：仅提供配置模板或处于受限环境，不宣称硬门禁。

---

## 二、全宿主支持深度矩阵

| 宿主 / 通道 | 接入机制 | 门禁深度 | 覆盖能力范围 | 已知边界与约束 |
|---|---|---|---|---|
| **Kimi CLI / Kimi Code** | `PreToolUse` 钩子 (退出码 2) | **物理硬门禁** | 未开卡阻断、偷写重定向拦截、内联脚本拦截、破坏性命令拦截 | 退出码 2 规范生效；开卡后即时无阻放行 |
| **OpenCode** (桌面端) | `plugins/carlos-flow-judge.js` (`execute.before` + `idle`) | **减速带门禁 + 回合末检查** | 非受管 Agent 破坏性操作拦截、写凭证减速带、语法诊断、自动开卡 | 需 OpenCode >=2.4.2；减速带需真实用户输入确认码 |
| **Cindy** (桌面端) | `chip` 沙箱 + `will-user-message` + `did-tool-execution` + `will-assistant-message` | **旁听记账 + 出口改写** | 智能触发自动登记占位卡、执行后审计流水记账、回合末状态检查与改写 | 旁听发生在工具执行后，不能事前物理硬拦；Orca 协同会话宿主不派发消息钩子 |
| **Claude Code** (CLI) | 进程内 Hook (`PreToolUse`) | **硬门禁** | 越界文件写入、破坏性 shell 拦截、系统配置防篡改 | 需配置对应 hook 脚本 |
| **Codex** | MCP Stdio | **不承诺硬门禁** | 任务卡状态机、流水记账、只读检查 | 处于沙箱与只读限制，不承诺外部物理硬门禁 |
| **Cursor / VS Code / Cline** | MCP Stdio (`templates/`) | **待实机充分验收** | 标准 MCP 四门面工具调用、状态管理 | 仅提供标准模板与协议支持，硬门禁取决于宿主原生策略 |
| **Bridge 快速客户端** (`client/carlos.js`) | 本地 TCP (`127.0.0.1:19099`) | **内部受信守护通道** | 跨进程状态查询、CLI 初始化、管理操作 | 仅本地访问，随机 Token 挑战握手鉴权，30 分钟空闲自退 |

---

## 二之一、操作系统维度

当前核心矩阵（test / bridge / identity / package）已接入 Windows / Linux / macOS 三系统 CI 自动化测试。核心命令行工具（Claude Code / OpenCode / Kimi CLI）已具备跨平台一键接入能力；GUI 桌面软件待实机充分验收。跨平台覆盖清单与开发计划见 [`docs/PORTABILITY.md`](./PORTABILITY.md)。

| 宿主 / 通道 | Windows | Linux | macOS |
|---|---|---|---|
| **Claude Code** (CLI) | 已验证 | CI 自动验证（一键接入） | 已验证（M系列+Intel真机实测） |
| **OpenCode** | 已验证 | CI 自动验证（一键接入） | 已验证（M5 插件加载实测 + CI 自动验证） |
| **Kimi CLI / Kimi Code** | 已验证 | CI 自动验证（一键接入） | 已验证（M系列+Intel真机实测） |
| **Cindy** (桌面端) | 已验证 | 待实测 | 待实测 |
| **Codex** | 不承诺硬门禁 | 待实测 | 待实测 |
| **Cursor / VS Code / Cline** | 待实机充分验收 | 待实测 | 待实测 |
| **Claude Desktop** | 待实机充分验收 | 不适用（无官方 Linux 版） | 待实测 |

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
