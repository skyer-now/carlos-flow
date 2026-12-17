# 证据洞察引擎（公版 v1 + 第二版三类场景）产品说明

> 本文档描述 Carlos Flow 公版证据洞察引擎的能力边界。3.12.2 将检测器接到真实任务身份与有界增量采集；洞察仅供用户决定，不会改变原门禁裁定。响应签发不代表真实界面已展示或点击。

## 1. 目标与范围

普通开发流程保持原样；只有抓到当前任务的有效证据，才附带具体问题和修复建议。

支持 10 类场景：

1. 测试判别力不足（真实负对照结论为 `vacuous`）
2. 连续失败（同一验证命令、同一卡与代码版本连续失败 ≥3 次）
3. 越界写入（真实范围检查拒绝的文件）
4. 格式污染（真实 R13 结果）
5. 未声明依赖（源码引用与依赖清单对照）
6. 凭据硬编码（真实增量扫描命中，只记录位置与类别，不记录凭据值）
7. 空 catch（保守扫描跳过字符串/注释后仍为空的异常块）
8. 重复实现（跨文件规范化代码块比较，至少连续 5 行有意义代码一致，返回两处文件与起止行号；排除短块、import/export 行与单文件重复）
9. 破坏性接口变更（解析 ESM 导出函数/箭头函数签名前后差异，识别移除导出、增加必填参数、移除可选参数、移除对象参数键；不依赖 `breaking` 等关键词，也不承诺完整 AST）
10. 构建产物残留（基于执行前后文件清单、授权新文件、忽略目录与已知输出目录判断；不把普通新增源码/文档当垃圾）

## 2. 展示规则

- 0 命中：完全静默，不输出标题、空卡、夸奖或固定提醒。
- 1 命中：只展示这一项及其完整修复指令。
- 多个命中：去重后按严重度取 Top 2；完整检测记录留在证据中，不因界面截取而丢失。
- 按会话、卡片与当前证据身份隔离，先过滤已签发提示，再取 Top 2；完整证据独立保存。未知会话不生成洞察，不能拿旧卡证据说明当前问题。
- 状态查询不消费提示，只读详情仍可核完整检测记录。已签发、实际展示、消息匹配与真实点击分档；缺少宿主确认就不能标为用户已看到。
- 默认状态摘要只返回 `insights_count`，详情模式才返回 `insights`。

## 3. 双模式与完整 Prompt

- 专业模式：行业标签、事实、治理建议。
- 小白模式：通俗说明与专属修复指令，证据与验证要求不缩水。
- Prompt 由固定模板与已核实字段（文件、行号、起止行、两个文件位置、接口符号、命令、真实失败次数）生成，不拼接审查员自由文本，不包含凭据值。
- 模式复用 `state.mode`。`detectModeSwitchCommand` 只接受完整、肯定的短指令；引用、否定、疑问、代码块和方案讨论不切换。
- 口令已在真实用户消息入口生效：Cindy `carlos/user-turn` 与 OpenCode prompt 钩子会调用 `applyVerifiedModeSwitch` 后台切换 `state.mode` 并记 `mode_on` 审计；OpenCode 2.4.2 通过下一次 `context` 钩子的系统信息提示回执（无 toast / synthetic 对外通道），不改写用户原话，真实界面显示待真机确认；`carlos_manage(action:"mode")` 幂等返回模式卡，`flow_status` 暴露 `mode` / `mode_label`。

## 4. 宿主边界

| 宿主 | 展示 | 点击发送 | 双击 Ctrl 快捷填入 |
|---|---|---|---|
| Cindy | 原生 `cindy-ui` 卡片与按钮 | 使用宿主原生按钮 `send` | 未接入：公版侧声明与动作适配已就绪，宿主尚未提供原生按键/原子草稿通道 |
| OpenCode / Claude Code / Kimi / Codex | 纯文本 | 不提供卡片按钮 | 未接入 |
| Cursor / Cline / VS Code Copilot / Kilo Code / 通用 MCP/CLI | 纯文本 | 不提供卡片按钮 | 未接入 |

详细核实依据与逐宿主行见 [`docs/HOST_SUPPORT_MATRIX.md`](./HOST_SUPPORT_MATRIX.md) 的「洞察交互能力矩阵核实」一节；代码侧矩阵为 `ui/insights-renderer.js` 的 `INSIGHTS_HOST_CAPABILITY`。

- 不注册全局键盘监听，不启动常驻进程，不打开独立面板冒充双击 Ctrl。
- 动作声明（C1）：`ghost.json` 顶层 `quickFill`（`action: carlos-flow:quick-fill`、`hostEvent: quick-fill-action`、`gesture: DoubleControl`、`composerAction: inline`、`requires: [nativeKeys, atomicDraftCas]`、`writesDraftOnly: true`、`autoSend: false`）与 `ui/quick-fill-core.js` 的 `QUICK_FILL_DECLARATION` 一致；旧宿主忽略未知顶层字段，不因声明被拒装，也不改 `minCindyVersion`。
- `ui/quick-fill-core.js` 只接收宿主转交的原生按键事件；宿主未提供 `supportsNativeKeys`、`getCurrentDraft`、`writeDraft`、`getInsights` 时返回 `supported:false` 并明确原因。
- 只在当前输入框为空草稿、已聚焦且版本号有效时填入，不覆盖已有文字，不自动发送。
- 本功能不增加系统级全局键盘钩子；没有公开按键通道的宿主标为未接入。已实核 Cindy 0.1.188 宿主：插件快捷键仅支持修饰键+非修饰键单次组合，任务页面草稿接口亦未提供提交点焦点与空草稿原子校验；纯控制器已补齐误触发边界，但宿主原生接入继续保持未接入。
- 宿主通道探针：`probeHostQuickFillCapability(host)` 逐项检查 `supportsNativeKeys`、`getCurrentDraft`、`writeDraft`、`getInsights`；任何一项缺失都返回 `supported:false` 并列出缺少项，不注册监听。`resolveQuickFillStatus(probe)` 把探针结果映射为能力矩阵状态：接口形状不满足为 `unsupported`（未接入），形状满足也只到 `unverified`（待实测），探针永不返回 `verified`。
- 宿主动作适配（C2）：`main.js` 收到宿主转交的 `quick-fill-action` 后经私有方法 `carlos/quick-fill` 交给 `createQuickFillHostHandler()`；处理器校验动作名、`sessionId`、宿主显式声明的 `capabilities.nativeKeys === true` 与 `capabilities.atomicDraftCas === true`，未声明原子草稿 CAS 时拒绝生成写入指令，不降级普通 setter；成功只返回 `expected` 与 `replace` 命令供宿主原子写入，不代为写入、不发送消息。
- 单点消费（C3）：控制器与处理器本地记录会话内已填入建议，成功后标记 `quickFilled: true`；同一建议重复触发返回 `alreadyFilled: true` 且不重复给出写入指令，不调用任何发送接口，也不写入点击回执。
- 消息回执链路：响应签发时预登记 Prompt 摘要与同卡身份；可信宿主用户消息入口 `recordVerifiedTurn` 匹配后写入 JSONL。仅证明相同文本到达，不证明按钮点击。直接 `card-action` 仍需可信宿主来源与同卡、单次消费核验；真实界面点击证据尚未取得。
- `src/insights-runtime.js` 读取受限任务增量、派发快照与验证前后文件列表，支持失败和拒绝出口。缺快照、超限、不可读及不支持语言记录诊断，不当作无问题。
- 主流程结构化卡片（零新增权限）：`src/flow-cards.js` 为开卡/补齐、自动激活与模式切换生成 `cindy_ui_card`（可原样放进回复的 `cindy-ui` 代码块）、`cindy_ui_structured` 与 `card_hint`；按钮承载补齐任务卡、查看状态与切换小白/专业模式的 `send` 口令。`flow_submit_requirement`、`flow_trigger_check` 激活回执、`flow_mode` 与洞察裁定/验证回执返回同一协议；仅在对 Cindy 宿主（`hostForInsights`）返回 `cindy_ui_card` / `cindy_ui_structured` / `card_hint`，OpenCode 等纯文本宿主和直连 stdio 不返回这些字段，只保留纯数据；跨普通任务与 Orca 团队任务都走工具回执，不依赖会被 Orca 跳过的 `will-*` 钩子。卡片仍须模型按 `card_hint` 原样展示，真实宿主界面展示与点击回执未取得。

## 5. 兼容与安全约束

- 洞察模块不调用宿主、不联网、不执行修复、不派发任务，也不提供修改授权。
- 洞察字段不进入任务 Merkle 回执（`calculateTaskReceipt` 只计算卡、验证、审查三叶）。
- 「已展示」记录独立保存于 `$CARLOS_FLOW_HOME/insights/shown.json`，不写任务 `state.json`。
- 点击回执待登记保存于 `$CARLOS_FLOW_HOME/insights/pending-prompts.json`（只存 Prompt 哈希）；实际回执追加到 `$CARLOS_FLOW_HOME/insights/host-click-receipts.jsonl`（不存原始 Prompt）。
- 原门禁规则、PASS 条件与 `unverifiable` 记账保持不变。
- 仅 Cindy 渲染交互卡片；其它宿主使用纯文本，且不嵌入 `cindy-ui` 代码块。

## 6. 验证与存证

- `npm run test:insights`：单元测试（含第二版三类场景）、生产出口集成测试与安全/回执回归。
- `npm run test:quick-fill`：快捷填入与宿主通道探针测试。
- `npm run test:flow-cards`：主流程任务/激活/模式卡片协议与真实用户口令自动切换回归。
- `test/insights-host-receipt.test.mjs`：预登记、真实用户消息匹配、跨会话/过期拒绝、回执核验与通道探针。
- `npm run test:insights-acceptance`：通过生产模块入口执行冻结样例并生成证据包。
- `node test/insights-blind-eval.mjs`：在第三方真实源码语料上运行外部盲验统计；可传 `--corpus <目录> --out <stats.json>`。
- `npm run verify:insights-evidence -- <目录>`：只读核验证据包完整性。

证据格式与落盘规则见 `docs/INSIGHTS_EVIDENCE.md`。
