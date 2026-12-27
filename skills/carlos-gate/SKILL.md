---
name: carlos-gate
description: Carlos 工作流门禁护航技能。在多 Agent 协同（Orca）或普通会话中，凡涉及代码开发、重构、修 Bug、跑测试或执行验证的需求，首轮先自动检查或开具 Carlos 任务卡，确保留痕、作用域守卫与真实验证，无需用户手动输入 $门禁。
---

# Carlos 工作流门禁护航技能

本技能为 Carlos Flow 官方捆绑技能。当遇到以下场景时自动激活：
1. 用户提出了工程开发、代码修改、重构、Bug 修复或测试验证需求；
2. 处于多 Agent 协同（Orca Lead / Worker）模式下，消息钩子未主动注入提示时；
3. 需要对现有任务卡进行状态核对、续接或新建任务卡留痕。

## 执行规程

1. **首轮自检**：在进行任何实质性代码修改或执行开发命令前，先调用 Carlos 状态查询 `carlos_manage({ action: "status", sessionId })`。
   - **OpenCode（Code Mode）**：固定使用 4 个门面，直接调用，不要用 `search` 查 Carlos 工具定义：
     ```js
     await tools["carlos-flow"].carlos_manage({ action: "status", sessionId })
     await tools["carlos-flow"].carlos_task({ action: "start", sessionId, goal, quote, scope, acceptance, verify, confirmed })
     await tools["carlos-flow"].carlos_verify({ action: "run", sessionId })
     await tools["carlos-flow"].carlos_review({ action: "verdict", sessionId, verdict: "PASS" })
     ```
   - **Cindy 插件**：通过 `ghost_call({ ghost_id: "carlos-flow", tool: "call_tool", args: { name: "carlos_manage", args: { action: "status", sessionId } } })` 调用。
   - **其它 MCP 宿主**：直接调用已暴露的 `carlos_task / carlos_verify / carlos_review / carlos_manage` 四个门面。
   - 宿主自动注入可信 `session_id`（如 Cindy）时可省略；OpenCode 没有宿主会话注入，查/改当前会话状态（`status`、`mode` 等）时必须显式传当前 `sessionId`，否则会读到共享 `unknown` 的旧卡状态。
2. **状态判定**：
   - **已有卡且仍在进行中/需续接**：先核对当前任务目标（`goal`）与已完成证据，继续按卡片作用域开发，不得重复执行已完成步骤；
   - **已有卡已过期/已完成，或本轮为全新需求**：引导用户确认是否开启新任务卡，不得直接凭空覆盖旧卡；
   - **无任务卡**：调用 `carlos_task(action: "start", ...)` 登记占位卡，补齐 `scope`、`acceptance` 与 `verify.cmd` 后再派发。
3. **闭环收尾**：代码修改完成后，必须真实执行验证命令并证明测试有判别力（负对照），记录裁定后交付。
4. **结构化卡片回执**：任何主流程工具回执带 `cindy_ui_card`（`cindy-ui` 代码块）时，必须在回复中原样展示该卡片，保留全部按钮与 `send` 指令；不得改写成纯文字、省略或删改按钮。Orca Worker 把 `cindy_ui_card` 原样交给 Lead 展示，不塞进用户原话或用纯文字代替。
5. **小白 / 专业模式**：用户明确说「开启小白模式 / 切回专业模式 / 关闭小白模式」等短口令时，已核实的用户消息入口会在后台切换 `mode`；调用 `carlos_manage(action:"mode", mode:"guide"|"pro")` 可幂等取回并展示模式卡。引用、否定、疑问、代码块和方案讨论不切换。
6. **工作流报告**：仅当用户明确要求“生成 / 导出 / 输出 / 总结 / 汇总 / 查看工作流报告”，或以 `/工作流报告` 形式明确请求时，调用 `carlos_manage(action:"report", range, format)`；支持今天、最近三天、最近一周、最近一月、安装以来（缺省今天），格式 html（缺省）或 md/markdown。问“什么是工作流报告 / 怎么写”这类信息问题只解释，不调用生成。回执中的 `summary_lines` 必须原样展示，不改数字、不重算、不编造建议；报告只读、不改门禁状态与审计链。Claude Code 与 OpenCode 执行 `init` 时会安装托管原生命令 `/carlos-report`（同名用户自有文件不覆盖；可用 `uninstall --commands` 卸载）；未注册 `/工作流报告` 原生命令，不要声称宿主已注册该固定口令命令。
