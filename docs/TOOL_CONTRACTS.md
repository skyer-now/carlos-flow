# Carlos Flow 工具契约文档

## 公版 3.12.2 增量契约

- `new_files` 与 scope 一样拒绝通配符；写前核心只认字面目标，批量补丁/移动检查全部目标。已识别写入而无法证明目标范围时拒绝；明确只读操作保留，不把任意脚本当作正则可证明的无副作用程序。
- 所有洞察生产入口显式传入当前 sessionId，不持久化新的任务身份字段，不改变 Merkle 叶、PASS/负对照与审查规则。完整证据、读取降级与 Top 2 提示分开；状态读不消费，签发不是展示或点击。
- 洞察按可信宿主上下文分流，未知纯文本；摘要消息回执只证明文本匹配，直接按钮事件缺真实宿主证明时仍未接通。草稿写前二次读取与原子 revision 契约并行，不替宿主提供未存在的原生按键 API。
- 总测试与 CI 读取 `scripts/test-plan.mjs` 同源清单；PR 覆盖只扫描受支持的实际 run 步骤并递归展开，不把注释/手动工作流当覆盖。隔离子进程失败与泄漏均拒绝通过。
- 发布身份从目标 tag 解析为唯一提交；工作流、包、版本正文和安装必须一致。文档先定稿，查询异常关闭，旧 tag 不移动。只有 registry 和真实安装核验后才报发布完成。


## 验证事实增量：V1 / M3（本地候选，渠道状态另核）

- 验证缓存异步采样后，在短锁内回读完整卡片与原 `last_verify` 身份；期间换卡、新失败或新验证拒绝旧缓存，不沿旧命令启动。正常缓存未命中、普通及 expected 验证在命令前采样后也核原身份。此为采样/CAS 边界，不是锁住外部编辑器或绝对消除 TOCTOU。
- 命令已执行，但结束指纹失败、执行期间内容变化或隔离清理异常时，按同一原证据身份条件提交 `last_verify.ok=false`、`evidence_state=unavailable` 并清对应旧完成/裁定。记录已知非负退出码及 `execution_ok`；无法确认退出则 `execution_state=unknown`，不虚构成功或非零退出。新卡/后来证据身份变化时拒绝覆盖。
- 隔离 HOME 清理失败的异常携内部 `verifyResult`，不吞已知退出事实；这不是给 Agent 自报结果的参数。证据提交失败按原保存异常明确未确认，不假称旧成功已持久作废，不自动重放命令。已确认业务结果后的展示/工件故障只降级展示，不篡改业务结果。
- `test:cas` 接入真实 Git、验证命令、异步哈希屏障、第二进程状态提交及局部 IO 故障反例，含清理期间后来证据、超时结果未知和公开 `carlos_verify` 门面正常/缓存/force/隔离真实 marker；`test:hardening` 核清理异常仍携退出结果。新增哈希子进程超时仅回收自己持有的 Windows 进程树或 POSIX 独立进程组，等待 close 回执；未取得回收确认如实报错。日志按当前冻结测试另存，不覆盖旧成功或失败。隔离边界测试不等于已安装包、真实宿主或其他操作系统已验收。

## v3.6.1 增量契约（覆盖下方同主题的历史描述）

> 本节对应 3.6.1 源码；发布、市场审核及本地安装状态以各渠道实际回执为准。旧章节为历史追溯，遇到负对照、换卡、触发评分、文档卡及范围路径的冲突描述时，以本节为准。专项测试不构成所有故障场景、所有宿主或其它操作系统均已验证的保证。

### A. 负对照 / 快照 P0（按任务卡 `state.card_ts` 严格隔离）

| 项 | 契约（候选） | 主要实现位置 |
|---|---|---|
| 快照落盘 | 每次派发（含追加范围时的新文件快照）写入 `manifest.jsonl` 的记录都带当前任务卡的 `card_ts` | `src/handlers/gate.js`（`flow_dispatch` / 追加范围）→ `src/dispatch.js: snapshotFiles(sid, paths, cwd, cardTs)` |
| 读取快照 | `readManifest(sid, filterCardTs)`：传入卡号时必须 `card_ts` 严格相等；**缺 `card_ts` 的旧历史条目一律跳过**，不降级为全历史 | `src/dispatch.js: readManifest` |
| 负对照入口 | `unknown` 会话拒绝；必须能 `loadState` 到真实任务卡且 `state.card_ts` 为正安全整数；显式传入的 `cardTs` 与状态不一致或非法一律拒绝；**当前卡没有匹配快照也拒绝**（提示先 `flow_dispatch`） | `src/dispatch.js: runNegativeControl`、`src/handlers/verify.js`（`flow_falsify`） |
| 改动后态记录 | `after_state` 记录携带 `card_ts`，读取时按当前卡精确过滤 | `src/dispatch.js: readAfterState / writeAfterState` |
| 事务日志 | `journal.json` 绑定 `card_ts`；恢复前须有真实当前卡及正安全整数卡号；异卡或缺号日志跳过并保留诊断。匹配当前卡的未完成恢复可继续；成功恢复负责清理自身已解决目录 | `src/dispatch.js: recoverInterruptedNegativeControl` |
| 恢复失败证据清理 | `pruneNegativeControlDirs` 当前为无条件保守零删除；`finishedAt` 只代表尝试结束，不代表问题解决，不据此淘汰未解决证据 | `src/dispatch.js: pruneNegativeControlDirs` |
| 快照完整性 | 当前卡规范化的 `scope + new_files` 路径集合必须与同卡号有效 manifest 完全相等；缺失或多余均写前拒绝。追加范围后须在继续修改前重新 claim/dispatch 取得完整基线，不自动消耗名额 | `src/dispatch.js: runNegativeControl`、`src/handlers/gate.js` |

仍然成立的边界（如实）：快照只覆盖 `card.scope + card.new_files` 的授权文件，verify 命令依赖 scope 外文件时“改动前”只是近似；这是**按任务卡隔离的还原与对照**，**不是全层沙箱**，也不隔离网络、进程或 scope 外目录。恢复失败时保留备份与日志供下次恢复/人工核对，不会当作已还原。

### B. 已完成任务卡的“明确新需求换卡”

触发入口是 `flow_trigger_check`（`src/handlers/infra.js`），底层是 `src/state.js: switchCardCas` 与 `src/handlers/shared.js: completedCardEligibility`：

1. **只认权威完成**：`completed_ok === true`、`verdict === 'PASS'`、`verdict_role === 'auditor'`（PASS 必须由审查角色落下，executor 自批、老状态缺 `verdict_role` 都不算）、`dispatch_count > 0`、无未决审计、无待补激活项、非 stale、`card_ts` 合法。未完成或非权威完成的卡**绝不**走这条路，也绝不归档。
2. **必须是带具体新对象的明确新需求**（`classifyExplicitNewTask`，触发分数只是前置条件，不是充分条件）：需要“新任务”之类的新需求标记，或“动作 + 与旧卡不同的具体实体（路径 / 标识符 / 足够具体的名词）”；以下情形一律不换卡——继续 / 就这么干 / 选 A 等续接、咨询与提问、进度询问、报错重试、对上一件事的指代、被否定的动作、与旧卡目标重合度过高、只有“门禁 / 任务卡 / 派发”这类通用流程词而没有具体对象。
3. **归档与提交的顺序**：锁外读取旧卡完整状态并写入**完整、脱敏**的候选归档（`history/`）→ 短锁内重新读取，用 `card_ts` + 内容摘要（`cardStateDigest`）做 CAS 复核，并再次检查权威完成条件 → 仅白名单继承 `mode` / `mode_ts` / `advisory_log` / 审计待补历史（`CARD_SWITCH_KEEP`）构造 **fresh 任务状态**（`last_verify` / `last_falsify` / `approval` / `bypass` / `task` 等任务字段全部回到默认）→ 单文件原子写入。两个文件之间**没有跨文件原子事务**。
4. **结果状态**：`switched` / `rejected` / `archive_failed` / `cas_conflict` / `not_committed` / `unknown`。**候选归档（`archive.status: candidate`）只是备份，不代表旧卡已退场**；只有回读命中 `previous_card.transition_id` 才算已换卡。写入失败时先回读：仍是旧卡 → `not_committed`，旧卡保留；既不是旧卡也不是新卡 → `unknown`，**必须先用 `carlos_manage status` 核对当前卡，不要重复触发换卡**。
5. 用户原话（`quote` 锚点来源）在换卡真正提交后才写入，换卡失败不留半截痕迹；占位卡过期清退与本条是两条独立旧语义，互不放宽。

### C. 触发评分：双车道与阈值语义（详见 `TRIGGER_GUIDE.md`「线性意图模型接线」）

- 生产入口 `TriggerEngine.processUserMessage` 真实调用线性意图模型；最终分数 = max(旧关键词/上下文/意图/情绪分, 模型分)，**是双车道兼容，不是替换旧评分**；非代码形态 / 进度询问由抑制车道压到复核线以下。
- `intentModel.mode`（`enforce` / `shadow` / `off`）只决定这条车道是否参与评分，**与 `gate.mode`（pro / guide）、判官 `judge.json` 的 `off|shadow|enforce` 是三套互不相干的开关**。
- `triggerThreshold` / `autoTriggerThreshold` 只影响旧分数车道；模型车道的触发线由 `intentModel.triggerProb` / `autoProb` 决定。
- 宿主工具 `flow_trigger_check` 的评分输入为 `message / recentMessages / complexity`（另有通用 `sessionId / cwd / execute` 与仅 OpenCode 使用的 `opencodeHost`），没有 `proposal`；短确认的“方案语境”只能从 `recentMessages` 保守推断，且**不是修改授权**。

- **OpenCode 触发插件多轮与子会话边界**：V2 `prompt` 钩子先查会话父子关系，子会话（task/子代理）不调用自动开卡、不排队“Carlos 已启用”提示，避免给只读调研子代理污染占位卡；顶层会话通过 `context.session.context({sessionID})` 读取最近 5 条用户/助手文本，作为 `recentMessages` 传给 `flow_trigger_check`（只供评分/方案语境判断，不是授权或 quote）。短确认词表同时覆盖“用 uiautomation + 方案 B / 用方案1吧 / 改下 / 在试试 / 全部测试下”等日常方案选择与承接短句；只有上下文存在方案/接续依据时才触发，无方案时保持低分不误触。`carlos_manage(description/schema)` 明确列出 `mode` 动作与 OpenCode 必须显式传当前 `sessionId`，避免 `status` 落到共享 `unknown` 旧卡。
- **检查点注入去重与信息性提醒**：`src/judge/core.js` 在同一会话按 `writeGen + 反馈文本指纹` 记住已注入的检查点；相同反馈再次到达时不再消耗注入配额或重复输出（避免 synthetic 反馈开启新轮后再次触发 idle 导致同一提示刷屏）。真实新写入递增 `writeGen`，或检查结果清空/变化后允许重新提示；不放宽判定、不减少审计计数。仅 `audit_incomplete`（文件超限/格式不支持跳过深度检查）这类信息性提醒不再通过 synthetic 新开一轮，也不再改系统提示（避免提示缓存整段失效），只写入会话 `pendingWarnings` 待审清单，由 `flow_judge status` 查询时带出；真实 `fail` 与需确认的警告仍保持原注入逻辑。`prune --help/-h` 与 `clean --help/-h` 直接打印用法并退出 0。

### D. 文档卡、范围自查与验收展示

- `kind:'doc'` 独立于风险档位，只允许明确普通文档后缀和受保护的真实路径；敏感配置、代码、提示指令、隐藏目录、链接或别名逃逸均拒绝。空 `scope` 不授予任何一般写权限；可另行明确授权 `new_files`。
- 文档卡只免代码 verify、代码指纹及 falsify，不免范围、内容验收、适用审查轴或 auditor 裁定。派发记录授权文档摘要及范围外既脏文件内容基线；Git 失败或超限拒绝，授权产物必须存在且为普通文件。
- 两轴证据必须包含当前文档摘要令牌和实际检查说明；令牌不证明审查者独立。PASS 记录的 `doc_acceptance.sampled_at` 是采样时间，不是持续有效保证。
- `flow_status` 分开返回 `code_checks:'not_applicable'` 与当前 `document_acceptance`；代码验证仍保持 `not_run/false`。向导及 QA 须消费当前卡、当前内容的 `doc_observation`；缺观察或采样期间状态变化为 unknown，不把历史 PASS 冒充当前验收。
- 完整提交使用 `freshCardState + nextCardTs`，旧卡损坏卡号拒绝替换，不继承旧 verify/falsify、approval、bypass、派发基线和审查轴证据。
- `flow_check_scope` 显式绝对/相对路径统一按任务卡真实项目根核对，再转为仓库相对路径；他仓、`..` 逃逸和链接外逃拒绝。文件级和 AST 符号级授权仍按原规则检查。
- 本版保留原敏感确认规则，不包含“普通项目文件减少重复确认”改动。触发评测仅为离线证据；没有线上零误报、完整宿主多轮支持或整体提速保证。

---

### Cindy 自动激活与已有卡静默处理（本地修补）

`flow_trigger_check` 在本轮达到原有触发条件、但因当前会话已有卡而拒绝重新开卡时，额外返回 `resume_required: true`。包括锁内发现卡片已出现的竞争路径；不改变卡片、验证、领取或裁定状态。`main.js` 在 `will-user-message` 收到 `should_trigger: true` 且 `resume_required` 为真时，只完成后台状态核验并原样放行（`allow`），不在用户可见正文追加任何接续提示；不凭状态覆盖旧卡、不自动重验。首次自动开卡仍按原规则追加激活提示。不改变只读保护、限流、占位卡清退规则、工具参数及请求预算；没有该标志的旧后端继续原样放行。

#### 生效范围（宿主能力边界，2026-12-01 实测确认）

1. **Orca 会话不会被询问。** 宿主 `subscriptionGateway.ts` 的 `screenUserMessage` 在进入钩子循环前先做会话资格判定：`isGhostEligibleSessionRow` 要求 `source ∈ {desktop, shared, plugin}` **且 `orcaRole == null`**；不合格会话直接 `return { action: 'allow' }`，钩子根本不会下发。
   实测：当前验收会话 `sessions` 行为 `source=desktop, orca_role=lead`，因此收不到自动激活提示属于**宿主设计下的预期行为**，不是插件故障，也不能靠改插件绕过。
   推论（未验证）：Orca Lead / Worker 会话下的自动激活在本架构下无法通过 `will-user-message` 生效；能否等价接入需宿主侧诊断，不在本仓库修补范围。
2. **`will-start-turn` 不是消息钩子。** 它是宿主控制节点（`runtime.ts` 的 `screenGhostControlPoint`），只有用户在任务「前置检查」里显式选定本插件时才被询问；普通用户消息永远不会走该分支。它不能替代 `will-user-message`。
3. **VM 模拟不等于桌面验收。** 下述测试只证明「钩子被调用时能产出正确裁决」，不证明已安装插件已加载修补、真实冷启动落在预算内、宿主确实下发了事件，也不证明 AI 已遵循提示。

#### 诊断通道（有界、不持久化、不新工具）

为区分「事件未投」与「node 调用失败」，`main.js` 在内存里只保留**最近一次** `will-user-message` 诊断，并在 `list_tools` **不传 `category`** 的概览结果中作为可选 `diagnostics` 字段返回（不新增工具、不改任何调用参数与裁决行为）：

| 字段 | 含义 |
| --- | --- |
| `events` | 本插件进程启动后收到 `will-user-message` 的次数（`events: 0` 表示事件从未到达） |
| `last.received` | 最近一次是否收到（恒为 `true`，存在性即含义） |
| `last.sid` | 会话 ID，仅用于关联；不是正文 |
| `last.text_chars` | 用户原话的**字符数**（不存正文） |
| `last.node_ok` / `last.node_is_error` | node 请求是否成功、MCP 结果是否 `isError` |
| `last.parse_ok` | 结果 JSON 是否解析成功（未拿到响应时为 `null`，不冒充成功） |
| `last.should_trigger` / `activated` / `resume_required` | 后端判定 |
| `last.decision` | `rewrite_activation` / `allow_resume_silent` / `rewrite_judge_reminder` / `allow_no_trigger` / `allow_node_error` / `allow_no_result` / `allow_verdict_error` |
| `last.error_class` | 仅白名单：`timeout` / `aborted` / `node_unavailable` / `internal`（不存原始错误文本） |
| `last.verdict_sent` | 是否已发出裁决 |
| `last.duration_ms` | 从收到事件到裁决结束的耗时 |

边界：只存内存、重启即失、不写磁盘、不上报网络；不存用户正文、cwd、命令、原始错误或堆栈。**有记录不等于宿主已送达，更不等于模型已遵循提示**；诊断只回答“本插件这一侧发生了什么”。

#### 预算边界

宿主对 `will-` 钩子的契约是 3 秒内回裁决、超时按 allow 放行；插件自设为 800ms（`main.js` 的 `TURN_TRIGGER_TIMEOUT_MS`）且失败一律 allow（fail-open）。该 800ms 是**插件保守值，不是宿主预算**。MCP 为 on-demand 生命周期，冷启动是否落在 800ms 内**尚无时延证据**；未经实测前不得据此扩大预算，也不得添加重试或缓存来「补救」。

#### 测试契约

`node test/cindy-activation-resume.mjs` 使用隔离状态目录、真实 MCP 后端与 VM 中的真实 `main.js`；覆盖五类已有卡静默放行及状态逐字节不变、首次开卡、只读放行、一次请求和原预算，并验证诊断与裁决一致、`node` 失败与「后端未触发」可区分、诊断不存正文/路径/原始错误。它**不覆盖**会话资格判定、钩子投递、cold start 时延与真实桌面送达 —— 这几项只能在普通（非 Orca）桌面会话里按上文三条判据验收。

Cindy 0.1.150 对应官方 tag 提交 `49da5e4cefdedc7b486e1371c8e8bc5e5dcf2815`：`subscriptionGateway.ts` 的 `screenUserMessage/askOne` 仅向消息钩子发送 sessionId、text 及可选 model；`will-start-turn` 契约同样没有项目目录及近期消息。`session_context` 是工具调用注入，不是消息事件字段。本轮不增加历史读取权限、不猜 cwd、不从活动窗口或其他会话拼接历史，项目绑定缺口保留待后续宿主能力核实。不能将工具调用的上下文能力冒称为消息钩子的现成字段。

测试范围与局限见上文「测试契约」一节；源码修补不等于安装或发布。

### 主流程结构化卡片与模式口令（公版）

- **模式口令生效**：`applyVerifiedModeSwitch(sid, text)` 在 Cindy 私有方法 `carlos/user-turn` 与 OpenCode prompt 钩子的已核实用户消息入口运行，复用 `detectModeSwitchCommand`；命中时在短锁内更新 `state.mode` / `mode_ts` 并记 `mode_on` 审计，响应返回 `mode` / `mode_switched`。只接受完整肯定短口令；引用、否定、疑问、代码块、方案讨论不切换，也不改卡片、证据或验证状态。
- **OpenCode 回执与不改写原话**：OpenCode 插件不再通过 `session.hook("context")` 临时改动系统提示（插入/撤除都会使整段提示缓存失效）；模式切换、自动激活、项目已有活跃卡跳过占位卡的提示改走 `session.synthetic` 追加带来源标记的提示消息，不拼进用户原话或 `prompt.text`；检查点未处理提醒与 `audit_incomplete` 只留在会话状态，由 `flow_judge status` 查询带出。OpenCode 桌面端用户本人判定：顶层会话且 metadata 为空或只含 `agent/attachments/comments/displayText/model`；出现其它键（如 `source`）或子会话一律拒绝。真机显示与模型回复仍待验收，不把写入 synthetic 当作用户已看到。
- **模式切换回执**：`flow_mode` / `carlos_manage(action:"mode")` 幂等返回 `mode`、`mode_label`、`mode_switched`，并附 `cindy_ui_card`、`cindy_ui_structured`、`card_hint`。`flow_status` 返回 `mode` / `mode_label` / `mode_ts`。
- **主流程卡片回执（零新增权限）**：`src/flow-cards.js` 生成 `cindy_ui_card`（`cindy-ui` 代码块）、`cindy_ui_structured`（同一组 JSON 操作）与 `card_hint` 展示要求。开卡/补齐回执带任务卡卡片（目标、范围、验收、待补项与风险档位，按钮含补齐任务卡、查看状态与切换对立模式）；`flow_trigger_check` 激活成功回执带「Carlos 已自动激活」卡片；`flow_mode` 带模式卡。按钮只含原生 `send` 文本指令，不代点、不自动发送。
- **洞察/验证/裁定卡片**：`insights_card` 保留兼容，同时返回同一协议的 `cindy_ui_card` / `cindy_ui_structured` / `card_hint`；小白的按钮文案为「🌱 一键发给 AI 修复」，专业模式为「🚀 一键发送修复指令」；0 命中仍完全静默。
- **宿主边界**：主流程卡片字段只在宿主判定为 Cindy（`hostForInsights(context, sessionId) === 'cindy'`）时返回；OpenCode、Claude Code、Codex、通用 MCP/CLI 及直连 stdio 不返回 `cindy_ui_card` / `cindy_ui_structured` / `card_hint`（只保留 `mode`、`card` 等纯数据字段），避免要求模型输出宿主无法渲染的 `cindy-ui` 代码块。
- **展示边界**：卡片走工具回执，不依赖会被 Orca 会话跳过的 `will-*` 消息钩子，普通任务与团队任务均可拿到；但响应签发不等于界面已展示或按钮已点击，真实显示仍取决于模型按 `card_hint` 原样输出 `cindy-ui` 代码块；`insights_display_verified` / 真实点击回执仍未取得，不伪造为已验证。

### 调研/方案互审

`flow_advisory_*` 与门面 `carlos_review` 的 advisory 动作详见 `docs/ADVISORY_REVIEW.md`：不改变 T0/T1/T2 路由，不参与 PASS 交叉复核门禁，只对结构化调研/方案做交付前检查。

### 验证输出解码（Windows 中文）

`flow_run_verify` / `flow_falsify` 的输出按字节收集后再解码：严格 UTF-8 优先，失败才回退 GB18030（GBK 超集），可用 `CARLOS_VERIFY_ENCODING=utf8|gb18030` 强制指定。命令、shell、退出码与超时行为不变。

## v3.0.0 对外工具面（四门面）

对外 MCP 目录默认只暴露四个门面，底层 22 个操作仍是内部实现，通过门面动作路由并经过同一套参数校验：

| 门面 | 主要动作 |
|---|---|
| `carlos_task` | submit / claim / dispatch / protocol / add_user_msg / save_result |
| `carlos_verify` | run / falsify / check_scope / trigger_check / diff_hunks / judge / schema_detail / experience |
| `carlos_review` | axes / submit / guard / verdict / audit |
| `carlos_manage` | status / cancel / revert / stats / bypass / mode |

兼容开关：`CARLOS_FLOW_TOOL_SURFACE=legacy` 恢复 26 个底层工具目录（旧客户端、脚本与本文档下方以 `flow_*` 描述的内部契约仍然有效）。
门面 schema 覆盖底层必填参数与关键参数，转发时剔除门面专属 `action` 字段；装配期会双向校验“每个底层能力都有门面动作”与“门面动作不指向未登记操作”。

`schema_detail` 跨门面定位（动作名唯一匹配其它门面时自动返回所属门面的真实 `inputSchema` 并附 `requested_facade`/`facade`/`relocated`；本地动作返回 `local:true`）；同名动作存在于多个门面（如 `submit` 同时属于 `carlos_task` 与 `carlos_review`）时返回 `ambiguous:true` 与候选 `matches` 及查询方式，不猜测；未知动作返回 `UNKNOWN_ACTION` 失败回执，`structuredContent` 同时包含可读 `error`、`available_actions` 与专用 `next.hint`。

`carlos_verify(action:"experience")` 项目经验入口：`experience_op` 支持 `list`（只读查看当前项目候选）/ `confirm`（核实转正）/ `reject`（驳回候选）/ `delete`（删除已确认经验）。`confirm/reject/delete` 必须提供 `candidate_id` 与 `note`（处理依据/理由）；`cwd` 与宿主工作目录不一致时拒绝访问其他项目；成功后按项目记录审计事件 `experience_confirm` / `experience_reject` / `experience_delete`（不含凭据），失败返回带 `message` 的 `EXPERIENCE_*_FAILED` 结构化失败回执。数据仍落在原项目分区（`$CARLOS_FLOW_HOME/projects/<项目>/`），不新建第二套知识库。

**运行时本地化**：`src/i18n.js` 默认 `zh-CN`，仅当显式传入 `locale/lang/language`、状态含 locale，或设置 `CARLOS_FLOW_LOCALE` / `CARLOS_FLOW_LANG` 时切换（支持 `zh-CN` / `en`）；英文缺键先回退中文目录再回退中文原文。当前覆盖主流程 `cindy_ui_card`（任务/激活/模式卡片正文、按钮 label 与 send、`card_hint`）、Gate 前置提醒（非 Git / 缺 `verify.cmd`）、`pipeline_start` 派发失败说明、自动激活 note 与经验入口错误；默认中文输出逐字保持兼容。英文模式口令也支持 `Enable beginner mode` / `Switch back to professional mode` 等（否定、疑问、引用不切换）。

## 阶段一领域化定位（2.28.1，本地准备）

原 26 项（22 原子 + 4 门面）工具的顺序、描述与 inputSchema 保持冻结；v3.1 追加 3 个调研/方案互审内部操作（flow_advisory_*），底层 22 项摘要不变，摘要由 `test/handler-parity.mjs` 对照 42b19d6 固定。真实实现移至 `src/handlers/`：gate 留痕/领取/派发/裁定，verify 验证/负对照，audit 交叉复核/审计查询，infra 状态/触发/辅助操作，facade 只做明确路由；catalog 拒绝重复、遗漏与未登记工具；shared 不依赖任何领域模块或入口。

门面统一经过 `callTool` 的原子工具 Schema 校验、Host 能力故障检查与同一 AsyncLocalStorage 审计补偿口径，不直接调用底层 handler。参数拒绝新增 `structuredContent={ok:false,code:INVALID_TOOL_ARGUMENTS,tool,error,missing,schema,originalArguments,instructions}`；占位卡 guide 拒绝新增 `ACTIVATION_INCOMPLETE` 与 missing/preservedCard/澄清说明，不生成授权、范围或验收事实。pro 的占位卡文本路径保持原状。

短锁重验卡身份、pending、额度与 claim，原子消费后仅按同卡同派发计数合并基线。范围检查以卡片项目根为准，显式异仓 cwd 拒绝。负对照失败先按完整旧证据 CAS 作废，再追加审计；新卡提交成功后审计请求绑定新版本。非 verdict 审计待确认不能消费旧证据 PASS；最终 verdict 追加失败可重试全部门禁并重新持久化 resolution，遵守原审计恢复测试，不把待确认状态当已完成。宿主权限、UI、锁实现和长命令锁外原则不变。

### 阶段一增量：审计待确认恢复

- `audit_pending.entries` 按随机事件 ID 保存多个活跃未确认追加：原请求的工具及规范化参数摘要、原卡 `card_ts`/脱敏持久化卡摘要、已脱敏的原审计事件（不含链 hash）、失败时间与错误。入口补偿在短锁内合并最新列表，不覆盖并发失败。同卡失败置 `completed_ok=false`；扩 scope、LOCAL/DIRECTION 和无关成功事件不得清除活跃条目。
- `audit_history_pending` 是独立的历史未确认事件数组（缺省不存在，读取视为空）。失败补偿抵达时，原卡完整身份既不匹配当前卡、也不在当前任务的 scope 沿革中，将该迟到事件追加历史，不改新卡完成/验证/领取。明确完整换新卡或取消任务，则在清除/替换原身份前的同一短锁内，将具备 ID、请求摘要、事件载荷且身份匹配旧卡或其 scope 祖先的活动条目合并历史，去重保留全部 ID/载荷并移除对应活动项；新卡自身审计失败仍进入活动队列。取消自身事件绑定锁内实际取消的卡，追加失败保留为对应旧卡历史；若原本无卡则绑定空卡身份，后续新卡提交仍可归档完整事件。取消重试优先匹配补记，不能重新取消 B。两种先后顺序都不丢旧事件，也不让旧失败阻塞新任务独立完成。历史不参与当前卡门禁，也不会被 scope 或裁定静默清除。无完整载荷或归属不明的旧活动标记保守保留，不猜测迁移或自动补记。
- `audit_scope_ancestors` 是同一任务经 `appendScope` 更新前的卡身份列表（`card_ts` 和完整卡摘要，缺省空）。真实 scope 变更时在同一短锁内追加旧身份，因此旧请求在 scope 变更后才补偿，仍按活跃失败关闭门禁。完整新卡提交/触发建卡及取消清除该沿革，并按上述归属规则迁移可确认的旧活动项；`appendScope` 绝不迁移活动项。未采用此协议的外部 writer/人工回滚无法提供同任务沿革保证。`flow_status` 分别返回 `audit_pending` 和 `audit_history_pending`，不将历史混作当前门禁故障。
- 原工具以相同参数重试时，优先进行**仅审计补记**：短锁内逐条追加 `resolution/audit_recovery`，记录 `pending_id`、原卡身份、`original_event`、`business_replayed:false`；确认追加持久化后只移除对应 ID。补记失败仍报错并保留 pending；清状态失败也报错，之后允许同 ID 重复补记。请求不保存原始参数，只有摘要；参数对象键顺序不影响匹配，数组顺序及实际参数值必须一致。门面与原子工具经过相同入口。
- 这不是业务重跑或原操作完整成功的证明。尤其 dispatch 已消费 claim/额度、expected 验证已永久领取时，恢复不能再执行该业务：响应明确带 `audit_recovered`、`business_replayed:false`，`completed_ok` 如实反映当前存储值。恢复仅清对应队列条目，不修改完成、验证或领取状态；活跃失败此前的 false 不会被恢复自动翻绿，历史补记成功或失败也不能取消新卡已有完成状态。旧卡请求只能补记旧事件，不能将旧业务重放到当前卡；同一请求存在多个卡代失败时，每条补记分别保留原卡身份。需核对状态与产物再决定后续动作。
- 最终 `resolution/verdict` 失败是例外：同请求且完整当前卡身份匹配时，仍走原来的**全部门禁重审**，重新确认 resolution 持久化才清匹配 verdict 条目；不能以补记旧 PASS 自动完成。其他活跃 pending（含不同裁定、归属不明的旧卡失败、不同参数事件）仍阻断 PASS。LOCAL/DIRECTION 只保留返工意见，不洗掉别的失败。
- 老版本仅有 kind/card_ts/error、没有完整事件或请求摘要的非 verdict pending 不可自动推测恢复，保持 fail-closed，需人工核验。旧 verdict 中断标记可按原全门禁重审规则恢复；不同裁定或卡代不会将其删除。此为可选状态字段演进，不改变默认 state/schema 或原26项工具描述/Schema 摘要。
- 卡身份摘要对卡先采用与 `saveState` 相同的 `sanitizeFields` 再规范化哈希，避免落盘脱敏导致新卡当前失败被误分历史。`bindAuditVersion` 在 handler 实际读取/接纳卡、短锁实际提交 mode/claim/dispatch/axes/bypass、新卡保存以及取消前绑定对应快照；入口 recovery 的 await 后重取接纳快照，不能沿用入口 A 为后续实际接纳的 B 记账。验证/负对照在锁外命令前绑定，之后审计沿用该快照，不在失败时猜测 latest 身份。expected 领取返回的 caseKey 若不再对应命令前快照则不执行，永久领取仍不回滚。原请求参数摘要仍对原参数计算，不以脱敏摘要合并不同请求；测试仅使用合成秘密。
- 生产身份入口盘点：gate 完整提交在短锁内归档已知旧活动项并建立新卡；appendScope 保存祖先、保留活动项；infra cancel 在清身份前归档并绑定取消事件；trigger 及 CLI 最终 activation 提交都在短锁内再次检查 `prev.card`，已有卡即返回未激活、不保存状态、不归档 B 或追加 activation，不能用锁外空卡观察覆盖新 B。src 其余状态写入（claim/dispatch/verdict、verify/falsify、axes、mode/bypass、审计补偿/恢复）不替换 card/card_ts；axes/bypass 在短锁内重验已接纳卡身份，冲突拒绝写新卡。client/bridge 未发现直接状态写入。verdict 仅按匹配 ID 清当前裁定条目，不丢其他 pending。
- 边界：依赖可信本地状态存储与遵守协议的 writer，不是防本机任意改文件的认证机制。不是事务 outbox：进程在审计失败与请求退出补偿之间崩溃，或状态与审计介质同时不可写时，无法保证跨进程留下完整事件；失败会报告未确认，不保证硬件掉电 exactly-once。审计回执 unknown 与补记状态保存 unknown 都可能重复，不删除/重写历史链。没有自动重放长命令或放宽永久领取协议。

以下历史 `src/index.js` 实现定位现在按工具域查阅；历史版本说明不重写。阶段验证与已知未完成项见 `docs/STAGE_1_REPORT.md`，不声明已公开发布或完成桌面验收。


## PhaseB候选：固定哈希子入口与Host请求能力

此为未安装候选适配，不声明当前安装版0.1.139具备新接口；不虚设尚未发布的最低Host版本。`node.entries=['src/state.js']`及`node.childSpawn=true`是实际权限扩展，待后续安装批准与真实Desktop验收。两public元工具、21后端操作、guide/pro及expected永久领取语义不变。

MCP在同步收行内调用真实Host `bindLaunch()` 捕获请求专用闭包，作为独立内部参数传递，JSON arguments/carlosContext/rpcId/signal不能供给此能力。无binding、收行scope丢失或getter异常的Host采样不可用，不回退Electron execPath或spawnEntry。普通Node CLI保持旧同步API及原环境兼容，不冒称其为Host白名单。

同步与异步指纹共享全部Git采样及哈希结果校验，Host仅改执行边界为 `launch('src/state.js',['--hash-child'],{deadlineMs:5000})`。收到句柄即取completion并监听输出，再分64KiB块write/end，不等待不存在的drain。输出总预算64KiB，合法JSON不是完成证明；须候选05的direct completion真实exited/code0且stdout end，才消费结果。cleanup_unknown不可用，不等待未来exit翻回成功；期限及清理未知由Host新completion收敛，不本地race丢弃生命周期。候选05源码绑定SHA `729ef31531b3b37c9c226fcf7a862252457e9953f416f42b672741514597ac54`；类型/单元/真实Host链通过是父提供的独立证据，不替代安装版Desktop验收。

所有长采样在锁外：status采样后重读卡与完整验证身份，变化时使用最新卡但采样不可用；run_verify普通/expected均在短锁核完整卡及旧last_verify；falsify完成finally还原后才采样，短锁核卡/验证/负对照身份，冲突拒绝旧证据覆盖；verdict短锁比对完整判定状态快照，不因同卡axes/role/bypass等变化拼接PASS，也不自动重试。状态仅局部合并，旧恢复算法不改。输出错误仍单次受控退出1，无原始路径/环境错误回传。


## 增量：验证失效向导与永久领取

只有 `flow_verdict(verdict=PASS)` 的真实 fingerprint STALE 分支返回 `isError:true` 与 `structuredContent.code=VERIFY_STALE`；关键词不是触发依据。满足当前本地、非只读会话位置条件时，后端在既有短锁内首次发行 offer。未确认发行时仍拒绝 PASS，只保留普通手动验证指引。

`caseKey=SHA256(物理session身份,card_ts,完整规范化card,完整规范化last_verify)`，包括旧验证 ts/cmd/cwd/output/fingerprint；当前工作区 fingerprint 不参与代号。物理session身份由RUNS和session的dev/ino以BigInt读取、精确转十进制字符串后哈希；分区、caseKey、offer.sid绑定和完成CAS统一用此身份，不按process.platform lower路径或sid。ino为0、类型未知或无法读取即fail-closed。receipt入口在任何转换前拒绝预存在的session符号链接/junction，普通CLI与r2状态锁的别名行为不变；不是把链接绕过口头排除出威胁模型。每代一个不可变 `<caseKey>.offer.json`，同代反复 STALE 不换 ID、不延长首次10分钟有效期。使用 canonical RUNS 的同级 `verify-receipts/<物理session身份摘要>/`，继承 r2 物理布局约束，并仅对receipt进一步拒绝session路径链接。offer/claim 不属于 state reset 字段，新卡不能删除旧历史；不新增 ledger、epoch、verifyRunId、boot资格或后台服务。

`flow_run_verify.expected` 为可选对象 `{caseKey}`。不带 expected 的旧 CLI/cwd 行为不变；提供后空值、未知字段、过期、跨会话、卡或原验证变化、cmd/canonical cwd 变化均拒绝，绝不 fallback。main 剥 Agent 自报内部字段，只由 Host 顶层重铸 session_context 取四字段关联。stdio metadata 不是 Host 授权，原 Agent 新工具调用仍受原权限；Node 原生权限不是沙箱。

领取在短锁内重新读 state/offer，核绑定并冻结 cmd/cwd，然后真实 `wx` 创建 `<caseKey>.claim`，write → file fsync → close → 支持的目录 fsync。claim 存在即永久消耗，空/partial/坏文件也阻断；永不删除、移动或修复 claim。缺失/损坏 offer 的 expected 请求只拒绝，不借领取路径重建。领取不需写 state 投影，权威来自永久文件存在；锁释放也必须确认后才在锁外 spawn。任一领取/同步/关闭/锁退出异常均不 spawn，不自动重试；open失败若未留下文件不能假称已有持久 tombstone。

完成仅在卡与完整旧 last_verify 身份仍一致时合并新验证；换卡不停止已经启动的旧命令，但旧结果不能覆盖新卡或后来验证。超时、取消、断线、重启及完成写入 unknown 不删除 claim、不重新执行、不自动 PASS/falsify。broker取消不增加业务取消协议。

每会话最多128代；offer发行预留相应claim槽，共最多256文件，不做bounded淘汰/自动GC。满额/未知目录只关闭向导，不禁止普通验证。人工删除/目录回滚、混跑不遵守协议的writer、任意外部文件替换及硬件掉电丢记录不在保证内。Windows只做file fsync、不冒充目录项耐久；POSIX目录同步返回成功也不是硬件掉电exactly-once。

main 原callId交卷前仅在本地可写且 expiresAt 为有限未来时供三按钮卡：「查看变化」「重新检查」「暂不继续」。本实例内存绑定 callId/SID/caseKey/期限，KV仅24条白名单展示记录、整体LWW，不含cmd、路径、diff、点击token，不能恢复重启或未知后的执行资格。回调每次await后重核当前对象；view/retry各一次，在读取后同一同步段领取再保存，互不阻止；失败不回滚。跨SID无效点击不更新真实卡。GET必须ok，GET/PUT/Agent异常中文未知，不泄露、不自动重试。暂缓终止后续交互但不撤已提交请求。

查看与重验仅消费真实callback userActionToken，通过 `agent.run(mode=continue)` 续接原会话，不复用旧callId调Node。查看引导新活跃工具调用先flow_status核当前卡，再flow_diff_hunks读真实当前Git未暂存差异，明确非验证时快照；错误不能说无变化，空结果不推断未跟踪/暂存无变化；摘要仅数量/行区间，不输出原命令、路径或原始diff，不执行验证。重验始终携expected、不fallback。纯规则不变，Agent只是原会话工具续接而非新增AI决策层；capability/receipt身份不等于Host auth，同实例去重不是跨实例CAS。

UI验证为VM运行真实main、仅模拟Host边界；后端用真实文件/子进程/marker。没有安装或手机桌面真人点击验收，不宣称实际UI E2E。Host依据0.1.139/9ffef649…匹配证据，不以latest代替；最低宿主版本以 ghost.json 为准；v2.18.x 的保守支持基线为 0.1.139，不宣称是相关能力的首次引入版本。原型阶段曾保留含义未明的 1.0.2，该记录不再代表当前清单；不新增 background 能力。

> 适用版本：v2.18.1
> 生成时间：2026-11-20
> 数据来源：直接读 `src/index.js`、`src/state.js`、`src/dispatch.js`、`test/*.mjs`，不采信二手描述

---

## 0. 怎么用这份文档

每个工具一张契约卡，固定四维：

| 维度 | 回答的问题 |
|---|---|
| **状态门** | 它在门禁链路上是哪一环？删掉/跳过会怎样？ |
| **问题层** | 它解决的是哪一类真实故障？没有它会漏掉什么？ |
| **读写字段** | 读 `state.json` 哪些字段、写哪些字段、写哪些外部文件？ |
| **测试覆盖** | 哪些测试文件在测它、回归保护强度如何？ |

新增或修改工具时，按第 5 节的检查清单逐项过一遍。

### 测试覆盖数字怎么来的

文档里的「N 个文件 / M 处调用」统计口径：

- **文件数**：该工具在 `test/` 下被**真实调用**过的测试文件个数
- **调用次数**：真实调用出现的总次数，包含四种调用形式：
  1. `call("flow_x", ...)` / `tool("flow_x", ...)` —— 进程内直接调用
  2. `req("tools/call", { name: "flow_x", ... })` —— JSON-RPC 请求形式
  3. `spawnSync(node, [carlos.js, "flow_x", ...])` —— CLI 子进程调用
  4. `result.activationPlan.steps.find(s => s.tool === "flow_x")` —— 激活计划断言
- **不计入**：注释里提到工具名、错误文案里提到工具名（这些只是提及，不是调用）

复核方法（在仓库根目录跑，两个脚本已入库）：

```bash
node test/count-tool-refs.mjs    # 每个工具：真调用文件数 + 仅提及文件数 + 文件明细
node test/count-tool-calls.mjs   # 每个工具：真调用总次数
```

> 新增测试后数字会变，属于正常；如果发现某工具从「N 个文件」变成「0 个」，说明它的测试被删了，要补上。

---

## 1. 全景：三层 + 一条门禁链

### 1.1 分层

```
┌─────────────────────────────────────────────────────────┐
│ 第一层：状态门（写 state 的关键字段）                     │  9 个
│   flow_trigger_check → flow_submit_requirement           │
│                      → flow_claim → flow_dispatch      │
│                      → flow_run_verify → flow_falsify  │
│                      → flow_audit_axes → flow_audit_submit │
│                      → flow_verdict                    │
├─────────────────────────────────────────────────────────┤
│ 第二层：工作流辅助（主 Agent 实际调用，不写门禁字段）      │  3 个
│   flow_status · flow_check_scope · flow_bypass           │
├─────────────────────────────────────────────────────────┤
│ 第三层：追溯与查询（只读，低频，独立价值）                 │  8 个
│   flow_audit · flow_protocol · flow_add_user_msg         │
│   flow_save_result · flow_revert_plan                    │
│   flow_diff_hunks · flow_audit_guard                     │
└─────────────────────────────────────────────────────────┘
```

### 1.2 门禁链（T2 改动的完整流转）

```
用户消息
   │
   ├─ flow_trigger_check          评分：T0 / T1 / T2
   │     └─ 达标时自动：flow_add_user_msg + flow_submit_requirement(占位卡)
   │
   ├─ flow_submit_requirement     留痕：写 card / card_ts / tier / activation_pending
   │     └─ 校验：quote 锚点 / scope 存在性 / 必填字段 / 敏感路径确认
   │
   ├─ flow_claim                  领名额：写 claimed / claimed_role
   │
   ├─ flow_dispatch               派发：写 dispatch_count / dispatch_baseline
   │     └─ 副作用：快照 scope 文件 → manifest.jsonl
   │
   ├─ flow_run_verify             验证：写 last_verify{ok, cmd, fingerprint}
   │
   ├─ flow_falsify                负对照：写 last_falsify + last_verify(=改动后那次)
   │
   ├─ flow_audit_axes             生成两轴审计合同（Standards / Spec）
   │
   ├─ flow_audit_submit           提交单轴：写 audit_axes[axis] + audit_axes_ts
   │
   └─ flow_verdict                ★ 核心闸门
         └─ 9 组判断 / 17 个 return 点（顺序固定，不可调换）：
              【无条件 · 2 组】不管什么裁定都要过
              1. 有卡
              2. 占位卡已补齐（activation_pending 为空）
              【仅 PASS · 7 组】DIRECTION / LOCAL 不要求
              3. 派发过（dispatch_count > 0）
              4. 验证有效（卡片有 verify.cmd / 跑过 / ok===true / 命令对得上）
              5. 验证结果未过期（fingerprint 一致）
              6. 无越界改动（当前 diff - dispatch_baseline ⊆ scope）
              7. role 必须是 auditor（claimed_role === "auditor"）
              8. 负对照通过（verdict === "meaningful" + 证据哈希一致）
              9. 交叉复核齐且无 FAIL（两轴 card_ts 与当前卡一致）
              【前置否决闸 · 仅 PASS】8e 既有负对照结论可作废
              （作废失败时状态写不进「已作废」，由状态目录里的持久标记作证；
                标记也写不进去时由进程内硬拒名单兜底）
```

> **门禁顺序是有意的**：先证实验证有效（4/5）→ 再证改动合规（6/7）→ 再证测试有判别力（8）→ 再证审查到位（9）。
> 若调换顺序，「未验证」这类更基础的问题会被「交叉复核未齐」的错误信息掩盖，调用方拿到不可操作的下一步。
>
> **注释编号口径**：`src/index.js` 里的注释统一写成
> `门禁 N/9（无条件|仅 PASS）：...`，与本表的 9 组一一对应。
> 编号必须连续、且与本节表格一一对应（否则「读注释理解出的顺序 ≠ 代码真实顺序」，
> 使用者会按错的那道闸排查问题）。
> 改动这 9 组时，**注释编号与本节表格必须同时改**。

---

### 1.3 Cindy 侧的两段式目录（chip，v2.14.1 起）

Cindy 对插件 `tools` 声明有**硬上限 16 项**，本插件有 21 个操作 —— 直接声明必然被拒装
（v2.14.0 的 `kind:"mcp"` 声明更是已被宿主移除）。因此插件清单改成宿主手册 §3.5 的
「两段式目录」：

| 层 | 位置 | 职责 |
|---|---|---|
| 清单 | `ghost.json` | `kind: chip`，声明 `list_tools` / `call_tool` 两个元工具；`node.protocol = mcp-stdio`，`node.entry = src/index.js` |
| 分发 | `main.js` | 类目表（5 类）+ 每类 RULES；向随包 MCP 服务端取 `tools/list`（说明与参数 schema 的**唯一真源**），再按 name 转发 `tools/call` |
| 能力 | `src/index.js` | 21 个 `flow_*` 操作的实现 |

**为什么要这么接**：`tools/list` 由服务端提供，所以操作说明与参数 schema 不会在
main.js 里再抄一份（抄一份必漂移）；main.js 只维护「操作 → 类目」映射与规则文本。

**约定（宿主手册的硬要求，本仓库按它守）**

- 元工具名固定 `list_tools` / `call_tool`，不自创同义词；
- `list_tools` 支持类目下钻：不传 category 给概览，传了给明细；
- 下钻结果**同一份里**下发该类目 RULES（不能留到调用失败才说）；
- `call_tool` 对未知 name 附全部可用操作名 + 回查提示；对缺参/非法参数附参数 schema 与 RULES；
- 长任务（`flow_run_verify` / `flow_falsify` / `flow_dispatch`）按 45s 发 `tool-progress` 续命，
  避免 330s 工具窗口把慢验证判超时。

**类目划分（类目成员同时列出底层操作与门面；运行时按工具面过滤：默认四门面、`legacy` 26 个底层操作。`scripts/full-audit.mjs` 校验类目表覆盖全部声明，不多不少）**

| 类目 | 操作 |
|---|---|
| `gate` | submit_requirement / claim / dispatch / verdict |
| `verify` | run_verify / falsify |
| `audit` | audit_axes / audit_submit / audit_guard / audit / advisory_axes / advisory_submit / advisory_guard |
| `infra` | status / stats / protocol / mode / bypass / add_user_msg / save_result / revert_plan / check_scope / diff_hunks |
| `trigger` | trigger_check（默认面不暴露，legacy 面可用） |

**测试**：`test/cindy-dispatch.mjs`（23 条，真实起服务端 + vm 里跑 main.js）、
`test/mcp-stdio.mjs`（20 条，协议握手 / stdout 纯净 / 通知不回包 / 未知方法 -32601 / require 可加载）。

---

## 2. 状态字段字典

`state.json` 共 26 个字段，`schemaVersion` 当前为 **4**。

| 字段 | 类型 | 写入者 | 读取者 | 作用 |
|---|---|---|---|---|
| `schemaVersion` | number | migrate() | loadState | 迁移版本号，旧状态按版本逐步升级 |
| `card` | object\|null | submit_requirement, trigger_check | 几乎所有工具 | 任务卡（goal/quote/scope/new_files/acceptance/verify…） |
| `card_ts` | number | submit_requirement, trigger_check | verdict, status, audit_submit | 卡片时间戳，**审计轴绑定它防跨卡拼接** |
| `tier` | string | submit_requirement, trigger_check | claim, verdict, status | 风险档：read_only / single_file / cross_module / sensitive |
| `dispatch_count` | number | dispatch, submit_requirement(重置) | claim, dispatch, verdict | 已派发次数，上限 5 |
| `claimed` | boolean | claim, dispatch | dispatch | 是否已领名额（dispatch 时清零，需重新 claim） |
| `claimed_role` | string\|null | claim | verdict | 最近 claim 的角色，**PASS 必须是 auditor** |
| `write_files` | number | submit_requirement, dispatch | — | 本轮写入文件数（预留，当前不参与判定） |
| `last_user_ts` | number | submit_requirement, claim | — | 最近用户活动时间（判 stale 用） |
| `bypass` | boolean | bypass, dispatch | claim, status | 免检开关（dispatch 后自动清零） |
| `bypass_ts` | number | bypass, dispatch | — | 免检时间戳 |
| `verdict` | string\|null | verdict | status | PASS / DIRECTION / LOCAL |
| `completed_ok` | boolean | verdict | status | **只有 PASS 才置 true** |
| `stale` | boolean | submit_requirement | claim, dispatch, status | 卡片是否过期 |
| `activation_pending` | array | submit_requirement, trigger_check | claim, dispatch, verdict | 占位卡待补字段，非空则拒绝派发 |
| `activation_activated` | boolean | submit_requirement, trigger_check | submit_requirement | 是否曾被激活过（单调，只增不减） |
| `dispatch_baseline` | array | dispatch | verdict | 派发时的工作区改动基线，**越界判定的参照点** |
| `last_falsify` | object\|null | falsify | verdict, status | 负对照结果{verdict, before, after, restore{ok, checked, mismatched}} |
| `audit_axes` | object | audit_submit | verdict, status, audit_guard | 两轴结论{standards, spec} |
| `audit_axes_ts` | number | audit_submit | status | 两轴最后提交时间（审计留痕） |
| `verdict_role` | string\|null | verdict | status | 实际落裁定者角色 |
| `last_verify` | object\|null | run_verify, falsify | verdict, status | 验证结果{ok, cmd, exitCode, output_hash, fingerprint, **card_ts**} |
| `verdict_ts` | number | verdict | — | 裁定时间戳 |
| `task_id` | string\|null | — | — | 预留 |

### 2.1 迁移链

| 版本 | 新增 | 迁移动作 |
|---|---|---|
| v0 → v1 | `schemaVersion`、`dispatch_baseline`、`activation_pending`、`activation_activated` | 补默认值 |
| v1 → v2 | `last_falsify` | 补 `null`（表示未做负对照 → 拒绝 PASS） |
| v2 → v3 | `audit_axes`、`audit_axes_ts` | 补两轴 null（未审查 → 拒绝 PASS） |
| v3 → v4 | `verdict_role` | 补 `null` |

> 迁移的意义：旧用户的 `state.json` 会被**显式升级**而不是静默丢弃字段。
> 历史上没有版本号时，改字段名会让老用户状态被当成"未知字段"丢掉，表现为「免检没清零」「待补项丢失」。

### 2.3 并发与存储（v2.15.0 → v2.16.0）

**写状态的三条铁律**

1. **命令在锁外跑**：`flow_run_verify` / `flow_falsify` 的读-改-写窗口若横跨命令执行期
   （最长 120s / 240s），持锁超过 `staleMs`（30s）会被判陈旧并回收 → 另一进程拿到同一把锁
   → 同时写入。现在：命令跑完再进短锁。
2. **短锁内重新读最新状态**（`commitState`），只合并自己那份字段，绝不把执行前的快照整体写回。
3. **裁定要 CAS**：`flow_verdict` 判定在锁外，写入时核对 `card_ts`；不一致就拒写。

**证据绑定**：`last_verify.card_ts` 记录这次验证针对哪张卡；PASS 门禁要求它与当前卡一致，
旧卡的绿灯不能被新卡复用（缺该字段的历史状态退化为「验证时间必须晚于卡提交时间」）。

**存储清理（`carlos prune` / `scripts/prune.mjs`，v2.16.0；`clean` 已合并为 `prune --test-residuals`）**

| 维度 | 行为 |
|---|---|
| 度量 | 与 `flow_stats` 共用 `src/storage.js`，避免「统计说 4MB、清理删 6MB」 |
| 默认 | **dry-run**：只打印计划（可归档会话、可迁移备份、节省字节），不动任何文件 |
| 会话 | 只归档可确认的已知终态、无活动/历史审计欠账且超过阈值天数的会话；状态未知或计划后身份变化保留；移动至 `<FLOW_HOME>-archive/<stamp>/runs/`，不删除数据 |
| 保护 | 没有结论的会话永不动；**审计目录一字节不碰**（脚本执行前后自校验文件数与字节，变了就退出码 1） |
| 备份 | 历史时间戳命名 → 内容寻址（blob 名只带扩展名，跨文件名也去重），manifest 指针同步改写，迁移后仍可还原 |
| 开关 | `--apply`、`--older-than N`、`--backups-only`、`--sessions-only`、`--archive-root` |
| 测试残留清理 | `--test-residuals` 模式（原 `clean` 合并而来）：仅清理测试前缀会话，默认 dry-run，`--apply` 才硬删；支持 `--older-than N`、`--prefix`；`--prefix` 只能在内置测试前缀内收窄（如 `p0-`、`e2e-foo`），`root-` 等其他前缀直接拒绝；不接受归档参数或 `--all`。旧名 `carlos-flow clean` 保留为等价别名 |
| 参数校验 | 未知参数直接报错拒绝，不静默忽略；`--older-than` 必须是大于 0 的天数，0、负数、非数字直接报错退出，不回退默认值 |
| 测试 | `test:prune`（当前 70 条：既有回归及两类欠账、身份 CAS、真实排队 writer、owner/EXDEV/未知结果故障矩阵）；`test:clean` 覆盖 `--test-residuals` 与 `clean` 别名 |

**跨平台门禁（`check:portability`，v2.16.0）**

v2.15.0 在 ubuntu CI 上挂的两处（`URL.pathname` 取路径、超时只杀外壳）本地全绿、CI 才红。
门禁把这两类写法变成「写下去就红」：禁止 `import.meta.url).pathname`、要求 spawn 设
`detached: !isWindows` 且终止只能经 `killProcessTree`、校验路径归一。

**存储形态**

| 项目 | 策略 | 为什么 |
|---|---|---|
| 派发快照 | 内容寻址 `sha-<hash>_<name>`，同内容只存一份；仅派发快照 manifest 每个文件留最近 3 版 | 多轮返工常改同一批文件；实测单会话 94% 占用在 backup/。该上限不是整个 backup/ 目录或未解决恢复证据的总容量上限 |
| 审计日志 | 单文件超 `CARLOS_FLOW_AUDIT_MAX_BYTES`（默认 8MB）滚动为 `<date>.N.jsonl` | 单日实测 2MB、全年 ~180MB；整文件读入会随使用线性变慢 |
| 审计校验 | 256KB 缓冲 + StringDecoder 逐行流式累加哈希 | 不整文件读入；跨分片严格串联，篡改中间分片仍被抓 |
| 命令输出 | 头尾各 256KB + 中间折叠，记录原始字节数 | 一次 50MB 输出足以撑爆内存/磁盘 |
| 度量 | `flow_stats`（只读） | 先能回答「占了多少、谁占的」，再谈清理阈值 |

### 2.2 协议漂移防护

`src/protocol.js` 的 `STATE_FIELDS` 由 `JSON.stringify(defaultState())` 生成，**不是手写常量**。

`test/protocol-consistency.mjs` 三道断言钉住：
1. `STATE_FIELDS` 是合法 JSON
2. 字段名集合与 `defaultState()` **双向一致**（漏一个、多一个都红）
3. 每个字段默认值也要一致
4. 源码文本层面禁止回退为手写常量

> 背景：手写副本曾漏掉 9 个字段（claimed / claimed_role / activation_pending / dispatch_baseline…），
> Agent 通过 `flow_protocol` 读到过期字段表，按错误字段名做决策 —— 这类漂移不会让任何现有用例变红。

---

## 3. 工具契约卡

### 3.1 第一层：状态门（9 个）

---

#### `flow_trigger_check`

| 维度 | 内容 |
|---|---|
| **状态门** | 入口。未达阈值时只评分不动作；达标时**自动执行** `flow_add_user_msg` + `flow_submit_requirement(activation:true)`，会话进入门禁态 |
| **问题层** | 避免每条普通需求都弹完整门禁（T0 讨论/解释直接答）。三层评分：关键词权重 + 上下文 + 意图识别，含动态上限与限流 |
| **读写字段** | 读：无 state。写：通过内联 submit 逻辑写 `card, card_ts, tier, dispatch_count, claimed, claimed_role, write_files, last_user_ts, bypass, verdict, completed_ok, stale, activation_pending=[scope,acceptance,verify.cmd], activation_activated=true`。外部：用户原话文件 |
| **测试覆盖** | `e2e-acceptance.mjs`、`e2e-carlos.mjs`、`package-e2e.mjs`（3 个文件，8 处调用） |

**关键约束**
- `message` 必填（quote 锚点与评分都依赖它）
- `execute=false` 只评分不动作（供测试与预演）
- 会话已有 `card` 时**不覆盖**（保护用户已有任务）
- 可选 `opencodeHost: true`（仅 OpenCode 触发插件传入）：当前会话无卡、cwd 项目已有活跃任务卡时不自动新建占位卡（当前会话已有已结案权威完成卡且本条是明确新需求换卡时不受此限制）；返回 `activated: false`、`skip_reason: "project_has_active_cards"`、`active_cards`（`sessionId` / `goal` / `scope`）并记 `run/activation_skipped_project_has_active_cards` 审计。未传该标记的其它宿主保持原行为。

---

#### `flow_submit_requirement`

| 维度 | 内容 |
|---|---|
| **状态门** | 留痕门。**任何 T2 改动前必须调用**，否则后续全链报错 |
| **问题层** | ① 防止"替用户编需求"（quote 必须在用户原话中可定位）② 防止改不存在的文件（scope 路径存在性校验）③ 防止误改敏感路径（.env / migrations / .github / *.pem 等需 `confirmed:true`）④ 占位卡未补齐时阻断派发 |
| **读写字段** | 读：`card`、`activation_activated`、`activation_pending`（判断闸门保持/解除）。写：`card, card_ts, tier, dispatch_count=0, claimed=false, claimed_role=null, write_files=0, last_user_ts, bypass=false, verdict=null, completed_ok=false, stale=false, activation_pending, activation_activated` |
| **测试覆盖** | 8 个文件：`concurrency-e2e.mjs`、`e2e-acceptance.mjs`、`e2e-carlos.mjs`、`p0-gates.mjs`、`package-e2e.mjs`、`scope-enforcement.mjs`、`trigger-e2e.mjs`、`verify-stale.test.mjs`（50 处调用，**最深**） |

**审计事件**：`finding/card_finding`、`decision/blocked`、`decision/activation_gate_activated`、`decision/activation_gate_unlocked`、`decision/activation_gate_held`、`run/record`、`decision/accepted`、`run/activation`、`decision/activation_released`

**关键约束**
- 读-改-写包在 `withStateLock` 里（跨进程排他锁），否则多进程并发会丢更新导致闸门被绕过
- `activation_pending` 由**当前卡片内容幂等派生**，不依赖上一轮传递
- 两条入口（结构化参数 / `cardText`）口径必须一致，否则 `cardText` 路径可绕开闸门

#### 新增：新文件授权（`new_files`）

「派发时尚不存在的新文件」**不走 `scope`**，走独立字段 `card.new_files`（仓库根相对路径数组）。

**为什么分开**：`scope` 的语义是「只准改这些**已存在**的文件」，存在性校验一字未改；
新文件在派发时**本来就不存在**，硬塞进 `scope` 只会把存在性校验变成谎言，
或者被迫放宽成「scope 可以不存在」——那会让「scope 越宽 = 授权越宽」的老路重开。
所以新文件走单独的字段、单独的授权说明、单独的拒绝条件。

| 入参 | 卡片字段 | 含义 |
|---|---|---|
| `newFiles` | `card.new_files` | 获授权可新建的文件路径（相对仓库根，派发时尚不存在） |
| `newFilesReason` | `card.new_files_reason`（cardText 入口） | 新文件授权的**用户授权说明**（必填且非空） |
| — | `card.new_files_reasons` | **逐文件**的授权说明（`{路径: 说明}`）；追加授权时旧文件的说明不被覆盖 |

**拒绝条件（任一不满足即返回 `ok:false`，且不落卡）**

| 条件 | 拒绝原因 |
|---|---|
| `confirmed !== true` | 新文件授权需要用户明确确认 |
| `newFilesReason` 缺失 / 为空 | 新文件授权必须提供非空授权说明 |
| **授权说明无法在用户原话中定位** | 与 `quote` 同级锚定：自述 `confirmed` 不算数，说明必须真的出现在用户说过的话里 |
| `newFiles` 不是非空数组 | 新文件授权必须是非空路径数组 |
| 数组元素不是非空字符串 | 新文件授权包含无效路径 |
| 绝对路径，或解析后越出仓库根（`..` 逃逸 / 指向仓库外） | 必须是仓库内相对路径 |
| **父目录是符号链接 / junction 且指向仓库外** | 真实路径落在仓库之外（否则文件会写到仓库外） |
| **真实路径解析失败**（权限不足 / 特殊文件系统） | 按保守口径拒绝 |
| 路径已存在且是**目录** | 目录请放入 `scope` |
| 路径已存在且是**普通文件** | 已存在文件请放入 `scope` |
| 路径已存在且是**符号链接** | 拒绝经链接写到别处 |
| **父目录尚不存在** | 允许（纯新项目随新文件创建目录）；最近的已存在祖先必须是目录，若已有同名文件占位则拒绝 |
| 与 `scope` 里的路径重复 | 同一路径只留一处授权 |
| **授权列表内部出现重复路径**（`'a.txt'` 与 `'./a.txt'`、`'a/b.txt'` 与 `'a\b.txt'`） | 同一路径只留一条授权：重复授权会让「授权了几条」与「快照覆盖了哪些文件」对不上 |
| `cardText` 的 `new_files` 与参数 `newFiles` 同时给且内容不同 | 冲突：不得静默丢弃其中一份授权依据 |
| `cardText` 的 `new_files_reason` 与参数 `newFilesReason` 同时给且内容不同 | 冲突：不得静默丢弃其中一份授权说明 |

**纯新项目（空目录）**：没有已存在文件时允许 `scope: []` + `newFiles: ['main.py', 'src/lib/app.py']`；空 `scope` 不授予任何其他路径，只按 `newFiles` 逐项精确授权（父目录可随文件创建）。风险档按新文件数量判定（单文件 `single_file` / 多文件 `cross_module`），必填 goal/quote/acceptance 仍不可少。`scope` 与 `newFiles` 仍不得填同一路径（已存在文件放 scope，新文件放 newFiles）。

**唯一实现**

规则本体**只有一份**：`src/card.js` 的 `validateNewFiles(raw, scope, root, options)`。
提交入口（`flow_submit_requirement` 的结构化参数 / `cardText` 两条入口）与
`appendScope` 分支都调用它；卡片层复核（`validateCard`）也调用同一份。
规则一旦有多份副本就会漂移，而漂移的后果是**门禁口径自相矛盾**
（落卡时判在仓库内、执行时判在仓库外），所以规则只允许存在一份。

- 路径比较口径统一：全仓**只有一把**平台感知的路径键（`src/card.js` 的 `pathKey`）——
  `win32` 下大小写不敏感（文件系统本身就是大小写不敏感的），
  其它平台（POSIX）**敏感**（大小写不同的就是两个不同文件，折叠大小写会把真越界当成授权内）。
  授权校验、越界检测（`src/dispatch.js` 的 `enforceScope`）、`scope` 追加层共用它，
  三处不得各写一份。
  同一把 `pathKey` 也被 `src/dispatch.js` 的 `enforceScope` 复用 ——
  授权写法与落盘写法大小写不同时（授权 `Docs/Guide.md`、落盘 `docs/guide.md`），
  在 `win32` 上已授权的新文件不会被误判成越界；在 POSIX 上它们本就是两个文件，
  落盘的那个必须判越界。
- **仓库内判定按真实路径**：父目录是符号链接 / junction 且指向仓库外时拒绝授权
  （词法比较看不出这一点：`<root>/link/new.txt` 看着在仓库内，真实落点却在仓库外）。
  真实路径解析失败（权限不足 / 特殊文件系统）按保守口径拒绝。
- **真实路径解析只有一份**：卡片层（授权边界）与还原层（`flow_falsify` 写回/删除前的
  边界闸）调用同一个 `src/card.js` 的 `realTargetPath` —— 两份实现一旦漂移，
  就会出现「落卡时判定在仓库内、执行/还原时判定在仓库外」的自相矛盾。
- **派发时再核一次**：`flow_dispatch` 对已登记的 `new_files` 重做一次真实路径边界复核
  （与落卡同口径，解析失败按保守口径拒绝）并拒绝派发。
  理由：授权与执行之间可能隔很久，期间授权路径的父目录可能被换成指向仓库外的
  符号链接 / junction —— 落卡时安全，执行时文件已经写到仓库外了。
- 卡片层校验**不依赖可选参数**：卡片含 `new_files` 但校验上下文里没有仓库根时，
  按保守口径**拒绝**（无法判定「是否落在仓库内」= 不能默默放宽范围）。
- 触发器落卡路径（`flow_trigger_check` 自动激活）与提交路径**口径一致**：
  同样补上仓库根，同样用 `validateNewFiles` 校新文件授权。

**通过后的语义**
- 派发快照把 `new_files` 一并纳入：派发时不存在 → 快照记 `created:true`
- 派发后的范围校验**允许集 = `scope` + `new_files`**：已登记的新文件被创建后不得判越界
- 还原时 `created:true` 的条目按「删除该文件」处理（只删普通文件，见 `flow_falsify`）
- 派发合同的「任务边界」必须**列出获授权的新文件**：执行者只看得到 prompt，
  看不到卡片字段 —— 不列出来就等于没授权
- `appendScope` 分支同样可追加新文件授权（需提供非空授权说明 `newFilesReason` 并过自动规则，
  且说明要能在**可验证的**用户原话中定位；用户在卡片上看到完整清单并允许时，清单本身即授权依据），追加后既有派发次数、快照、角色与证据保持不变
- **逐文件保留授权依据**：每个获授权新文件各自记一条说明（`card.new_files_reasons`）。
  追加授权时旧文件的说明**不得被新说明覆盖** —— 覆盖等于抹掉历史授权依据。
  `card.new_files_reason` 保留首次授权的说明作为汇总字段。
- `appendScope` 追加新文件后**必须补记快照**（`created:true`）：否则负对照的
  「改动前态」删不掉它 → 负对照退化成 `vacuous`（空测试）

---

#### `flow_claim`

| 维度 | 内容 |
|---|---|
| **状态门** | 派发名额门。领取 executor/auditor 身份，返回四段合同 prompt |
| **问题层** | ① 防止无卡开工 ② 防止卡片过期后继续派发 ③ 防止超过 5 次派发上限 ④ 防止占位卡未补齐就派发 ⑤ 让 `claimed_role` 有可信来源（verdict 的 role 门禁依赖它） |
| **读写字段** | 读：`card, stale, dispatch_count, activation_pending`。写：`claimed=true, claimed_role, last_user_ts` |
| **测试覆盖** | 7 个文件：`concurrency-e2e.mjs`、`e2e-acceptance.mjs`、`e2e-carlos.mjs`、`p0-gates.mjs`、`package-e2e.mjs`、`scope-enforcement.mjs`、`verify-stale.test.mjs`（27 处调用） |

**审计事件**：`decision/claimed`

**关键约束**
- **claim 不消耗额度**（`dispatch_count` 不变），只标记 `claimed=true`；额度在 dispatch 时才 +1
- `role` 只接受 `executor` / `auditor`，非法值直接报错（不静默降级）

---

#### `flow_dispatch`

| 维度 | 内容 |
|---|---|
| **状态门** | 派发门。生成合同、快照 scope 文件、记录改动基线 |
| **问题层** | ① 防止未 claim 就派发 ② **记录派发前基线** —— 这是越界判定的参照点（派发时子 Agent 还没动手，此时判定只会误伤用户已有改动）③ 快照用于事后还原与负对照 ④ 派发后自动清零免检（防"忘记关免检"长期生效） |
| **读写字段** | 读：`card, stale, dispatch_count, activation_pending, claimed`。写：`dispatch_count+1, claimed=false, write_files=0, bypass=false, bypass_ts=0, dispatch_baseline`。外部：`runs/<sid>/backup/manifest.jsonl`（快照）、`runs/<sid>/dispatch/*.prompt.txt`（合同） |
| **测试覆盖** | 5 个文件：`e2e-carlos.mjs`、`p0-gates.mjs`、`package-e2e.mjs`、`scope-enforcement.mjs`、`verify-stale.test.mjs`（11 处调用） |

**审计事件**：`decision/bypass_auto_reset`、`run/snapshot`、`run/dispatch_baseline`、`run/dispatch`

**关键约束**
- `run=false`（默认）只返回 prompt，由主 Agent 自行派子 Agent；`run=true` 也只写 prompt 文件 + 返回路径，**不直接起子进程**
- 快照只覆盖 `card.scope` 内文件 —— 这是负对照的已知局限（scope 外依赖只是近似还原）
- 快照同时覆盖 `card.new_files`（获授权可新建的文件）：派发时它们不存在 → 记 `created:true`，
  还原时按「删除该文件」处理
- 派发前对已登记的 `card.new_files` **重做一次真实路径边界复核**（与落卡同口径）：
  授权与执行之间可能隔很久，期间授权路径的父目录可能被换成指向仓库外的
  符号链接 / junction —— 落卡时安全，执行时文件已经写到仓库外了。
  复核不通过（真实路径落在仓库外 / 解析失败）→ **拒绝派发**并给出原因
- **复核的根 = 卡片登记的项目根**（`card.env.project`），不是派发时 cwd 的仓库根：
  拿新根复核等于「换个基准重新判一次」，原本越出卡片项目根的授权路径会被放行
- **派发目录必须落在卡片项目根之内**：不一致（派发到别的仓库/目录）→
  **拒绝派发**并说明两个根分别是什么；卡片未登记项目根且有待复核的新文件 → 同样拒绝派发
  （无从判定边界 = 不能默认放行）。未传 `cwd` 时派发基准回落到卡片项目根
  （卡片已经定义了「这次工作在哪个项目」，没传 cwd 不等于「换个项目」）
- 派发合同 prompt 的「任务边界」必须列出**获授权的新文件**（`scope` + `new_files`）：
  执行者只看得到 prompt，看不到卡片字段
- 派发时记录的改动基线（`dispatch_baseline`）必须包含**未跟踪文件**：
  `git diff --name-only` 只含已跟踪文件，旧实现因此看不见「新建文件」

---

#### `flow_run_verify`

| 维度 | 内容 |
|---|---|
| **状态门** | 验证门。执行 `card.verify.cmd` 并写入验证证据 |
| **问题层** | ① 防止"我说测试过了" —— 必须真实执行并记 exitCode ② **绑定代码状态**（fingerprint）—— 防止验证通过后继续改坏代码再记 PASS ③ 记录输出哈希，防止证据被换掉 |
| **读写字段** | 读：`card`、`card.env.project`（工作目录）。写：`last_verify{ts, cmd, cwd, exitCode, ok, output_hash, fingerprint}` |
| **测试覆盖** | 3 个文件：`e2e-carlos.mjs`、`p0-gates.mjs`、`verify-stale.test.mjs`（6 处调用） |

**关键约束**
- 工作目录优先级：**显式 cwd > 卡片提交时的 `card.env.project` > `process.cwd()`**
- **失败结构化反馈契约 (`findings[]`)**：
  当 `flow_run_verify` 验证失败（`!result.ok`）时，除了原有 `exitCode`、`stdout`、`stderr` 及工件句柄外，统一派生下发结构化 `findings: [{ file, line, message }]`。
  - `file`: 出错源码相对路径（无法准确定位时为 `null`，严禁编造虚拟位置）；
  - `line`: 出错行号（正整数；无法定位时为 `null`）；
  - `message`: 出错信息摘要（截短至 300 字符内）。
- **相同改动连续 3 次失败死循环熔断**：
  同一张任务卡内、同一条验证命令、工作区无改动（Git Diff 摘要相同）的连续失败会记录在 `verify_loop_tracker` 中；当连续失败达到 3 次且未显式指定 `force: true` 时，直接 fail-closed 拦截，阻断模型盲目空转。
- Git 指纹的 HEAD / diff / 未跟踪列表命令均限时 5 秒、缓冲上限 8 MiB；必须无 error、status 为 0 且无 signal 才能消费全文。超时、超限、非零或 null status 返回 `git_command_failed`（含 phase），不生成 hash，不把错误当空输出或非 Git。
- 只有 Git 明确确认 `not_a_git_repo`，且 cwd 祖先发现路径没有 `.git` 元数据或未知 IO/链接时，才保留非 Git 项目兼容。损坏 `.git`、明确 Git 环境路径、未知故障（包括缺失 Git、损坏仓库、无有效 HEAD）一律 fail-closed。`flow_run_verify` / `flow_falsify` 的命令即使成功，指纹失败也不形成有效验证证据：保存 `last_verify.ok=false` 及失败指纹并返回错误，命令原始 exitCode 与还原回执仍保留。
- `flow_status` 不将旧或当前失败指纹标成 pass；`flow_verdict(PASS)` 拒绝未知失败。Git 指纹必须有合法 HEAD 与 64 位 SHA256；双方完整指纹的 HEAD 或 diff hash 真的变化才产生 `VERIFY_STALE` 与向导入口。旧字段缺失/畸形不产生向导，缺失旧指纹仅在当前明确非 Git 时保留旧项目兼容。
- 未跟踪列表用 NUL 分隔、保留原始字节并严格 UTF8 roundtrip；不支持的非法字节路径显式失败，不映射成 U+FFFD 后读取另一文件。HEAD/diff/未跟踪采集统一真实 Git root，仅剥离 Git 记录末尾 LF，不 trim 或删除路径自身的 CR；异常协议明确失败，不误选相邻库。验证命令的 cwd 仍保持原选择；子目录调用也绑定父/兄弟未跟踪依赖。
- 未跟踪 metadata/content/close/hash 全部在短命受信 Node 子进程中运行，固定 `node -e` 入口，仅通过 stdin JSON 传路径，不用 shell 拼接。父从启动开始设 5 秒 timeout，超时 SIGKILL 并同步等待该无后继进程退出；不是 Promise.race 遗留任务。最终出口也检查读取 deadline。不可中断的 OS 内核 IO/进程回收仍可能延长实际返回，不宣称硬件绝对 5 秒。
- 读取以 64 KiB 块流式 hash 全文，未跟踪内容累计上限 8 MiB；输入 JSON 另限 8 MiB，输出/诊断总缓冲限 64 KiB，不把 Node 运行时 RSS 声称为 64 KiB。读取/关闭/类型/读取期间变化等失败显式返回不可用，不将错误文本或空输出当 hash，也不把诊断中的路径/环境秘密回传。超过 1 MiB 的文件不能仅 hash 大小；同尺寸内容变化须可检出。小文件保留原路径分隔符＋原内容 SHA256 算法，大文件旧大小摘要与新全文摘要不兼容，需重新验证。
  （MCP server 是常驻进程，它的 cwd 是启动时的目录，可能是几个月前的旧仓库）
- `verify.cmd` 为空时直接拒绝（没有可核验依据）
- **Windows 跨平台写法**：`verify.cmd` 不得使用 POSIX 环境变量前缀（如 `FOO=bar node test.mjs`），否则 `cmd.exe /c` 会把赋值当作命令名导致验证与负对照误判。Windows 下提交层直接拒绝并提示改为脚本内设置环境变量或直接写 `npm test` / `node test/xxx.mjs`；执行层在启动子进程前再次拦截兜底。不会自动改写命令，不放宽验证要求；POSIX 平台合法的前缀写法不受影响。

---

#### `flow_falsify`

| 维度 | 内容 |
|---|---|
| **状态门** | 负对照门。PASS 前必须做，且必须 `meaningful` |
| **问题层** | **证明 verify.cmd 真的在测本次改动**。`verify.cmd` 可以是 `echo ok` / `cmd \|\| true` 这类空测试 —— 改动前后都退 0，门禁却以为验证通过。负对照要求：改动前跑必须**失败**，改动后跑必须**通过** |
| **读写字段** | 读：`card`、`card.env.project`。写：`last_falsify{ts, cmd, cwd, verdict, reason, before{exitCode,ok,hash}, after{...}, restore{ok,checked,mismatched}}` + `last_verify`（= 改动后那次运行，让裁定证据绑定到这次运行） |
| **测试覆盖** | 5 个文件：`e2e-carlos.mjs`、`package-e2e.mjs`、`scope-enforcement.mjs`、`verify-stale.test.mjs`、`falsify-restore.mjs`（8 处调用） |

**审计事件**：`run/falsify_denied`、`run/falsify`

**判定口径**

| verdict | 含义 | 能否 PASS |
|---|---|---|
| `meaningful` | 改动前失败 + 改动后通过 | ✅ 可以 |
| `vacuous` | 改动前就通过（空测试） | ❌ 拒绝 |
| `not_passing` | 改动后仍失败（改动本身有问题） | ❌ 拒绝 |
| `restore_failed` | 最终还原不完整（工作区没回到进入负对照时的状态） | ❌ 拒绝 |
| `inconclusive` | 其他 | ❌ 拒绝 |

**关键约束**
- 需要派发快照（`manifest.jsonl`），没派发过直接拒绝
- 先把"改动后"状态备份到临时目录，`finally` 里一定还原 —— 即使 verify 命令本身改文件，也不会把工作区留在改动前状态
- **还原是可核验的**（v2.14.0）：进入临界区前写 `negative_control/<ts>/journal.json`；`finally` 里还原后逐文件比对内容摘要，结果写回 `restore{ok, checked, mismatched}`，失败时**保留备份目录**并写 stderr 告警
- **还原失败关闭**：删除/还原失败一律**记账并如实报告**，不得吞错后继续、
  更不得对外宣称「已还原」。具体：
  - 删除/还原失败一律**记账并如实报告**，负对照返回 `ok:false`（`verdict=restore_failed`），
    **不拿半还原状态当「改动前态」去跑对照**；
  - **范围边界**：只允许对任务卡登记项目（仓库根）内的路径执行还原，越界路径拒绝并记账；
  - **只删普通文件**：目标是目录（含非空目录）或符号链接时失败关闭，不递归删除、不跟随符号链接；
  - **事务记录**：每次还原动作与结果追加到 `journal.json` 的 `restore_log`，
    失败时目录保留（证据不删），下次调用可据此恢复；
  - 负对照语义不变：还原到改动前态 → 验证必须失败；还原到改动后态 → 验证必须通过
- **还原只有一份实现**：边界判定、只删普通文件、失败记账、
  结果结构全部收敛到 `dispatch.js` 的 `restoreEntries()`；四个调用点
  （manifest 还原 / 崩溃恢复 / 还原当前态 / 还原记录态）都调用它。
  多份实现必然漂移 —— 写回分支一旦漏了 `lstat` 防护，就会顺着符号链接把
  **仓库外**的文件改掉，而删除分支有，口径不一致 = 门禁有洞
- **写回分支与删除分支口径一致**：还原前统一过三道闸：
  ① 范围边界按 **realpath 解析后的真实路径**判定（路径里只要有符号链接/junction，
  真实路径就落到别处 → 越界）；
  ② 目标本身不能是符号链接（`lstat` 不跟随链接）；
  ③ 目标沿途的**父目录**不能是符号链接/junction；
  任一不满足 → 拒绝执行、记账、失败关闭，**仓库外的真实文件一个字节都不会被改动**
- **最终 journal 写盘失败必须如实报告**：`journal.json` 是崩溃恢复的
  唯一依据，写不下去就如实标记 `restore.journal_write_failed=true` 并**失败关闭**
  （不静默忽略），备份目录保留
- **负对照失败即作废既有结论**：本次负对照失败（还原失败关闭等）时，
  立即清空 `last_falsify` —— 否则上一轮的 `meaningful` 旧结论会被沿用，
  坏掉的负对照照样能放行 PASS；`last_falsify` 同时记录 `card_ts`，
  裁定时校验证据属于**当前卡**（旧卡结论不得冒充新卡）
- **负对照抛异常同样作废既有结论**：负对照**抛异常**
  （参数非法、工作区不可读等）与「返回失败」是同一类后果 ——
  本次没拿到有效结论就不能留旧结论。异常路径同样清空 `last_falsify`，
  否则旧 `meaningful` 结论会继续支撑 PASS
- **作废失败必须失败关闭**：作废（写状态清空 `last_falsify`）本身失败
  （状态锁损坏 / 超时）时，旧结论会继续支撑 PASS —— 而作废失败的原因往往
  正是状态存储坏了，**没有地方能写下「旧结论已作废」**。
  因此作废失败会另外落一个**不依赖状态锁**的持久标记
  （`<CARLOS_FLOW_HOME>/gate-state/runs/<session>/falsify_invalidation_failed.json`），
  裁定闸（门禁 8e）看到标记一律拒 PASS；作废成功或负对照成功写入新结论时标记被撤销。
  防线分三层（由弱到强）：① 状态写入成功 → 旧结论真被清空；
  ② 状态写入失败但标记写得进去 → 标记作证，跨进程拒 PASS；
  ③ 状态与标记**都写不进去** → 落进程内硬拒名单（本进程内一律拒 PASS），
  此时存储不可写，跨进程持久化在物理上不可能 —— 宁可拒，也不能让旧结论冒充新证据。
  标记写入失败必须**如实报告**（不得当作已作废、也不得声称已标记）
- **标记清除失败必须如实报告**：旧的「不可 PASS」标记撤不掉时（权限/占用等），
  不能静默吞掉 —— 它会一直挡着 PASS，而用户重跑负对照也清不掉。
  负对照成功但清除失败时，返回值与 `note` 里必须写明「标记清除失败」
- **还原不完整不得支撑 PASS**：最终还原失败项
  ① 置 `restore.ok=false`；② 负对照结论降级为 `restore_failed`（不得仍是 `meaningful`）。
  裁定闸门另外独立核一次 `restore.ok` —— 还原没核对通过就不给 PASS
- **还原范围根不得缺省放行**：`restoreEntries()` 的
  `options.root` 是**必填**边界根；缺了时每一项都按「拒绝」记账并返回 `ok:false`
  （缺省即跳过边界判定 = fail-open，能把仓库外的文件改掉/删掉）
- **崩溃可恢复**（v2.14.0）：上一次被强杀（日志停在 `pending`）时，本次调用先按日志把工作区救回来，并在返回值 `recovered{dirs, files, unresolved}` 里如实报告
- **局限**：快照只覆盖 scope 内文件，scope 外依赖被改时结论仅供参考

---

#### `flow_audit_axes`

| 维度 | 内容 |
|---|---|
| **状态门** | 交叉复核的入口。生成两段审计合同 prompt |
| **问题层** | 把"审查"拆成两个独立视角：**Standards 轴**（仓库规范 + 18 项坏味道基线）与 **Spec 轴**（验收标准忠实度 + 越界）。分开审比一份报告更可靠 |
| **读写字段** | 读：`card`。写：无 state。外部：`runs/<sid>/dispatch/*.prompt.txt`（两份合同） |
| **测试覆盖** | 4 个文件：`e2e-carlos.mjs`、`package-e2e.mjs`、`scope-enforcement.mjs`、`verify-stale.test.mjs`（5 处调用） |

**审计事件**：无

**关键约束**
- 坏味道基线（`SMELL_BASELINE`，18 项）由项目自维护，**术语对齐 Fowler《Refactoring》第二版第 3 章**，但不是原书全表 —— 文档里如实标注边界
- 判定词表必须与 `flow_audit_submit` 的 enum（PASS/WARN/FAIL）对齐，否则 FAIL（硬拦）与 WARN（不拦）的差别会在映射时失效

---

#### `flow_audit_submit`

| 维度 | 内容 |
|---|---|
| **状态门** | 交叉复核的提交口。PASS 前必须两轴都提交 |
| **问题层** | ① 让审计结论落盘可查（此前只躺在对话里）② **按 card_ts 绑定** —— 防止旧卡结论冒充新卡、防止两轴跨卡拼接（卡A的 standards + 卡B的 spec 不算数） |
| **读写字段** | 读：`card`、`card_ts`。写：`audit_axes[axis]{verdict, findings, evidence, card_ts, ts}`、`audit_axes_ts` |
| **测试覆盖** | 4 个文件：`e2e-carlos.mjs`、`package-e2e.mjs`、`scope-enforcement.mjs`、`verify-stale.test.mjs`（9 处调用） |

**审计事件**：`decision/audit_axis_submitted`

**判定口径**

| verdict | 含义 | 是否硬拦 |
|---|---|---|
| `PASS` | 通过 | 否 |
| `WARN` | 坏味道等 judgement call | **否**（由主 Agent 读 `audit_axes` 后标注） |
| `FAIL` | 规范硬违规 / 未实现验收 | **是** |

---

#### `flow_verdict`

| 维度 | 内容 |
|---|---|
| **状态门** | **核心闸门**。唯一能把 `completed_ok` 置 true 的工具 |
| **问题层** | 六类「假闭环」的拦截点（详见下方判断表）。没有它，一张刚提交、什么都没跑的卡也能标完成 |
| **读写字段** | 读：`card, card_ts, activation_pending, dispatch_count, dispatch_baseline, last_verify, last_falsify, audit_axes, claimed_role, verdict, tier`。写：`verdict, completed_ok, verdict_ts, verdict_role, unverifiable`（仅 PASS 且显式声明时） |
| **测试覆盖** | 8 个文件：`concurrency-e2e.mjs`、`e2e-carlos.mjs`、`p0-gates.mjs`、`package-e2e.mjs`、`scope-enforcement.mjs`、`verify-stale.test.mjs`、`unverifiable.test.mjs`（含无法验证声明的合法/非法/落盘/交付单投影）、`unverifiable-bypass.test.mjs`（反向回归：环境变量 / 配置 / 启动参数 / 工具参数均不能关闭校验） |

**审计事件**：`decision/verdict_denied`、`decision/scope_violation`、`finding/verdict_overwrite`、`resolution/verdict`

**9 组判断 / 17 个 return 点（顺序固定，不可调换）**

前 2 组**无条件适用**（任何裁定都要过）；第 3 组起**仅 PASS 适用**（DIRECTION / LOCAL 是返工意见，不构成「完成」）。

| # | 适用 | 判断 | 拒绝原因（`return fail` 的实际文案要点） |
|---|---|---|---|
| 1 | 无条件 | 有卡 | 没有留痕，无法记录裁定 |
| 2 | 无条件 | 占位卡已补齐 | `activation_pending` 非空 |
| 3 | 仅 PASS | 派发过 | `dispatch_count = 0` |
| 4a | 仅 PASS | 卡片有 `verify.cmd` | 无可核验依据 |
| 4b | 仅 PASS | 验证跑过 | 无 `last_verify` |
| 4c | 仅 PASS | 验证通过 | `last_verify.ok !== true` |
| 4d | 仅 PASS | 命令对得上 | `last_verify.cmd` ≠ 当前卡 `verify.cmd` |
| 5 | 仅 PASS | 验证结果未过期 | fingerprint 变化（A1 门）；旧或当前 Git 指纹读取失败也拒绝，但不是 STALE 向导 |
| 6 | 仅 PASS | 无越界改动 | `当前 diff - dispatch_baseline ⊄ scope` |
| 7 | 仅 PASS | role 是 auditor | `claimed_role !== "auditor"` |
| 8a | 仅 PASS | 负对照已做 | 无 `last_falsify` |
| 8b | 仅 PASS | 负对照通过 | `verdict !== "meaningful"` |
| 8c | 仅 PASS | 负对照还原核对通过 | `last_falsify.restore.ok === false` |
| 8d | 仅 PASS | 负对照证据一致 | `last_verify.output_hash !== last_falsify.after.hash` |
| 8e | 仅 PASS | 既有负对照结论**可作废** | 作废失败标记存在（`falsify_invalidation_failed.json`） |
| 9a | 仅 PASS | 交叉复核已齐 | 两轴 `card_ts` 与当前卡不一致 |
| 9b | 仅 PASS | 交叉复核无 FAIL | `standards` 或 `spec` 判 FAIL |

> **编号说明**：`4a~4d`、`8a~8e`、`9a~9b` 在代码里是独立的 `return fail` 点（共 17 个），
> 本表按语义归为 9 组。统计数据时请以 17 个判断点为准。
>
> **8e 是前置否决闸**：它在其它组之前求值（标记存在 = 旧负对照结论不可信，
> 任何 PASS 都不该落），但语义上属于第 8 组（负对照）。
> 放在前面是因为它给出的下一步最具体（先修状态存储，再重做负对照）。

**WARN 汇总**：两轴判 WARN 的结论会随裁定一起返回（`warn_count` / `warn_findings`），上限 20 条，防止 WARN 通胀成噪音。

**无法机器验证的声明（`unverifiable`，v3.10.0；v3.11.x 加固白名单）**
- 形态：`unverifiable: [{ item, reason }]`，**只能随 PASS** 提交；非 PASS 时出现即拒。
- `item` 必须是当前卡 `acceptance` 的原文（不做模糊匹配），**且必须在开卡时通过 `flow_submit_requirement` 的 `unverifiableAcceptance`（cardText 里为 `unverifiable_acceptance`）显式标记过**；未标记的普通可验证项（如「代码能跑通」）事后不能标成无法验证，`unverifiableAcceptance` 自身也只能引用 `acceptance` 原文，否则开卡即拒。
- `reason` 必填；最多 20 项、单项 item ≤200 字 / reason ≤300 字、总长 ≤4096 字节，重复项与超限一律拒绝。
- **不放宽任何门禁**：验证、负对照、交叉复核照旧必须齐备，它只是把「无法机器验证」变成可追溯记录。
- **无关闭开关**：`src/unverifiable.js` 不读取任何 `process.env` / 配置文件；环境变量（`CARLOS_RULES_BYPASS`、`CARLOS_RULES_MODE`、`CARLOS_JUDGE` 等）、服务器启动参数和工具调用参数尝试关闭校验一律无效（反向回归由 `test/unverifiable-bypass.test.mjs` 守护）。同理，`src/rules.js` 的 16 条规则已移除 `CARLOS_RULES_MODE` / `CARLOS_RULES_BYPASS` / `rules-config.json mode` 降级，恒为 `enforce`。
- 落盘形态：`unverifiable = { card_ts, items: [{ item, reason }] }`，与卡绑定；换卡不继承，非 PASS 清除。
- 投影位置：裁定回执的 `unverifiable_count` / `unverifiable`，交付单第 4b 节，审计链 `resolution/verdict` 事件。

**关键约束**
- 第 1~2 组**无条件**；第 3 组起**仅 PASS**。`DIRECTION` / `LOCAL` 是"有问题"的裁定，不构成"完成"，允许在未派发时先记录返工意见
- 越界判定用**增量**：`当前 diff - 派发基线`，避免误伤用户自己原有的未提交改动
- **还原不完整不得支撑 PASS**：负对照的最终还原没核对通过
  （`last_falsify.restore.ok === false`）时，即使 `verdict` 写着 `meaningful` 也拒 PASS ——
  工作区没回到进入负对照时的状态，「改动后」那一态就不是我们以为的那一态
- **作废失败不得支撑 PASS**：负对照失败/异常时要作废上一轮的 `last_falsify`；
  作废这一步失败（状态锁损坏 / 超时）时，旧结论会继续支撑 PASS ——
  而作废失败的原因往往正是状态存储坏了，状态里写不进「已作废」。
  因此作废失败会落一个不依赖状态锁的持久标记，门禁 8e 看到标记一律拒 PASS

---

### 3.2 第二层：工作流辅助（3 个）

---

#### `flow_status`

| 维度 | 内容 |
|---|---|
| **状态门** | 只读。不参与门禁判定 |
| **问题层** | 回答"现在到哪一步了"。主 Agent 每轮汇报、CLI 查询、测试断言都靠它 |
| **读写字段** | 读：`card, card_ts, tier, dispatch_count, verdict, verdict_role, completed_ok, stale, bypass, activation_pending, audit_axes, audit_axes_ts, last_verify`。**不写任何字段**（无 `saveState` 调用） |
| **测试覆盖** | 4 个文件：`bridge-identity.mjs`、`e2e-acceptance.mjs`、`e2e-carlos.mjs`、`verify-stale.test.mjs`（30 处调用） |

**返回的关键派生字段**

| 字段 | 含义 |
|---|---|
| `verify_passed` | 真实验证是否通过（boolean，不破坏下游） |
| `verify_state` | 四态：`not_run` / `fail` / `stale` / `pass`；Git 指纹读取失败为 `fail`，不得报 `pass` |
| `axes_ready` | 两轴都有结论 + `card_ts` 一致 + 无 FAIL |
| `warn_count` / `warn_findings` | 与 `flow_verdict` 同一份派生口径 |
| `unreviewed` | 有卡但无裁定 |
| `wizard` | 本次只读安全向导摘要；不等于原 `completed_ok` 或 `verified` |

**Phase1 安全向导投影**

`ui/narrator.js` 的 `deriveWizardStatus(state, observation)` 是纯函数，保留原 `narrate` 导出，顶层无 DOM、Host 或文件依赖。`flow_status` 只调用一次已有权威 `verifyState`，将同次 `verify_state`、`verify_passed`、指纹可用性和采样时间传给投影，不在 UI 模块重算工作区指纹。原返回字段、schema 与非 Git 兼容口径不变；向导在无可用指纹时保守停在检查，不能借兼容绿灯宣称完整完成。

摘要白名单仅为 `stage/stage_label/status/completed_ok/goal/scope_count/reason/next_responsible/sampled_at/warning_count`。目标只显示“已记录目标/尚未记录目标”，不回传任意目标原文；范围只给数量。命令、路径、原始错误、输出、diff、审查原文与秘密不进入摘要。采样时间是本次工具调用观察，不宣称页面实时；缺观察时纯投影返回未知。现有 flow_status 原字段不是这个脱敏白名单，页面不得直接广播整个工具结果。

阶段由真实卡及证据派生：无卡启动，缺目标停目标，范围/验收/命令或占位待补项停范围；没有验证证据时执行状态待确认，派发次数不是执行完成。验证必须绑定当前 `card_ts`、命令与时间，真实 `ok`、退出码、输出哈希及本次权威采样均有效，才检查负对照。负对照须有当前命令/时间、改动前真实非零退出、改动后成功及匹配哈希，并明确还原核对成功。现有负对照无独立卡代，使用其时间、命令与当前验证输出哈希关联；显式旧卡代拒绝，缺失/空证据/超时不算有效。

审查须两轴当前卡代、时间不早于验证、有证据且结论属于 PASS/WARN；FAIL 阻塞，WARN 以计数保留。最终完成还要求真实 `completed_ok`、auditor PASS、派发记录及不早于验证和交叉复核的最终裁定时间。审计待确认、还原失败、陈旧任务、免检均阻塞。自报步骤、缓存、`verified`、executor 自批与未知结果不参与推进。投影是状态存储内的保守一致性摘要，不证明文件未被外部伪造，也不代替后端裁定、审计链核验或 Host 授权。

验证：`test/verify-ui.mjs` 保留原 narrator 风格断言，新增完整正负矩阵及真实 stdio `flow_status` fixture（无卡、占位卡、非 Git 指纹不可用），逐字节确认工具不写 fixture 状态。真实 Host 页面、启动工具及点击续接属于后续 Phase2，Phase1 不声称完整桌面向导验收。

> **注意**：`verify_passed` 与 `verified` 语义不同。`verified` 只表示"是否已有裁定"，不代表验证通过。

---

#### `flow_check_scope`

| 维度 | 内容 |
|---|---|
| **状态门** | 只读。不参与门禁判定（但 `flow_verdict` 内部用**同一份** `enforceScope` 逻辑） |
| **问题层** | 提交裁定前自查越界。auditor 合同明确要求调用 |
| **读写字段** | 读：`card.scope`。**不写 state** |
| **测试覆盖** | 3 个文件：`e2e-carlos.mjs`、`p0-gates.mjs`、`scope-enforcement.mjs`（6 处调用） |

**行为**
- 传 `paths` → 检查调用方给的清单
- 不传 `paths` → 自动跑 `git diff --name-only`（已跟踪文件的改动）
  **+ `git ls-files --others --exclude-standard`（未跟踪的新文件）** 取当前实际改动
- 空 `scope` → **fail-closed**（所有改动都算越界），不是 fail-open
- 允许集 = `card.scope` + `card.new_files`（获授权可新建的文件被创建后不得误报）
- **未跟踪的新文件同样纳入越界判定**：`git diff --name-only`
  只含已跟踪文件，只看它会完全看不见「新建了一个没授权的文件」——
  越界检测漏了最大的一类。尊重 `.gitignore`（被忽略的文件不算改动）；
  `CARLOS_FLOW_HOME` 若落在仓库内，其状态文件不计入改动（避免自我误报）
- **自动模式做基线相减**：不传 `paths` 时，
  「当前改动 − 派发时基线」= 本次执行**引入**的改动，只有它参与越界判定。
  不做相减 → 派发**之前**就存在的未跟踪文件会被报成越界
  （与裁定路径的口径不一致：裁定做了相减，自查没做，自查说没问题、裁定说有问题）。
  传了 `paths` → 按调用方给的清单逐项判（调用方自己指定要查什么，不做相减）
- **路径键与卡片层同一把**：允许集比对用 `card.js` 的 `pathKey`
  （平台感知：`win32` 折叠大小写、其它平台敏感）—— 授权写法与落盘写法大小写不同时，
  在 `win32` 上已授权的新文件不得被误判成越界；在 POSIX 上大小写不同本就是两个文件，
  落盘的那个必须判越界。路径键**不得**无条件小写（那会在 POSIX 上把真越界当成授权内）

---

#### `flow_bypass`

| 维度 | 内容 |
|---|---|
| **状态门** | 只读 `card` 判存在性；写 `bypass` / `bypass_ts`。派发后自动清零 |
| **问题层** | 用户说"直接干 / 跳过门禁 / 免检"时的**逃生阀**。只认宿主可验证的用户授权，Agent 自述 `confirmed:true` 不算；无可验证授权时**直接拒绝**，不生成确认请求/卡片 |
| **读写字段** | 读：`card`。写：`bypass, bypass_ts` |
| **测试覆盖** | 2 个文件：`e2e-carlos.mjs`、`p0-gates.mjs`（4 处调用） |

**审计事件**：`decision/bypass_denied`、`decision/bypass_on`、`decision/bypass_off`

**关键约束**
- 无卡时不允许开启（免检只能在已留痕的前提下使用）
- `on=true` 需要宿主可验证的用户授权，来源只有：① 近 30 分钟内**用户本人**真实消息（Cindy will-user-message / OpenCode prompt 钩子登记）里明确说了绕过词（否定式不算）；② 直连 stdio 模式下用户启动 MCP 服务时显式设置 `CARLOS_FLOW_TRUST_AGENT_CONFIRM=1` 才沿用 Agent 自述 `confirmed=true`（宿主托管时忽略该变量）；③ 兼容：升级前已签发、未过期（≤10 分钟）的单次卡片授权仍可兑现一次（`userAuthorized` 仍会消费该授权；本版起不再为免检产生任何新的卡片授权）
- 没有可验证授权时**直接拒绝**：返回 `isError:true` 与专用稳定码 `structuredContent.code = BYPASS_NOT_AUTHORIZED`（`kind:"bypass"`），**不**调用 `requestGrant`、**不**返回 `request` / `mode`、**不**返回 `USER_CONFIRM_REQUIRED`（宿主 `main.js` 只对 `USER_CONFIRM_REQUIRED` + `mode:card` 弹卡，所以不会向用户弹免检卡）；`bypass` 状态不变，并记录审计 `decision/bypass_denied`。中文提示要求 Agent 回头处理原先的阻断，不要再次申请免检。Agent 的 `confirmed=true` / `reason` / `flow_add_user_msg` 文本 / 引用方案里的免检词都不算授权；授权词表不变（直接干 / 跳过门禁 / 免检），未扩大。关闭免检（`on=false`）无需授权，行为不变
- 已知边界：用户本人真实消息里未被否定的绕过词（哪怕是在引用某份方案）仍会被视为授权——这是既有的词表判定，本次未改动
- 直连 stdio 模式没有可验证入口：只有用户在启动 MCP 服务时设置 `CARLOS_FLOW_TRUST_AGENT_CONFIRM=1`，才沿用 Agent 自述 `confirmed=true`（宿主托管时忽略该变量）
- 每次 dispatch 后自动清零，防止"忘记关免检"长期生效

---

### 3.3 第三层：追溯与查询（8 个）

#### `flow_stats`

| 维度 | 内容 |
|---|---|
| **状态门** | 无（只读）。清理/归档前的度量入口 |
| **问题层** | 存储问题的真痛点是「说不出占了多少、谁占的、删了会不会影响回溯」，于是清理只能靠猜。它把三件事量出来：各会话占用 Top N、备份去重率、审计按日增长 + 陈旧会话清单（含是否终态） |
| **读写字段** | 只读：扫 `RUNS_DIR/*`（按目录大小）、`backup/manifest.jsonl`（算去重率）、`AUDIT_DIR`（按日分片大小）、`trigger-state`。**不写任何文件** |
| **测试覆盖** | `test/hardening.mjs`（4a–4f 六条断言，含「只读」验证） |

**关键约束**
- 目录扫描有上限（会话 300、文件 20000），不会因为历史堆积而卡死；
- 只报度量与建议，**不执行任何删除**；真正的清理口径要靠人决定（哪些是终态、哪些还在跑）。


---

#### `flow_audit`

| 维度 | 内容 |
|---|---|
| **状态门** | 只读。不参与门禁判定 |
| **问题层** | 事后回答"到底派发了什么、改了什么、谁批的"。同时可验证审计链完整性（HMAC 模式可发现有意篡改） |
| **读写字段** | 读：`gate-audit/*.jsonl`。**不写 state** |
| **测试覆盖** | 2 个文件：`e2e-carlos.mjs`、`package-e2e.mjs`（4 处调用） |

**参数**：`sessionId`（不传则聚合全部）、`type`（run/finding/decision/resolution）、`limit`、`date`、`verifyChain`

**返回**：`total, by_type, by_kind, events, chain, mode`

> `mode` 如实标注审计链模式：设了 `CARLOS_FLOW_AUDIT_KEY`（≥16 字符）走 HMAC-SHA256，否则 plain。
> README/SECURITY 不笼统宣称"防篡改"，而是准确表述两种模式的保障强度。

---

#### `flow_protocol`

| 维度 | 内容 |
|---|---|
| **状态门** | 只读。不参与门禁判定 |
| **问题层** | Agent 查协议定义（档位表、四段合同、报告规格、错误分层、状态字段、审计事件类型、免检触发词、任务卡模板），避免"凭记忆猜" |
| **读写字段** | 无读写。返回 `PROTOCOL` 常量（其中 `STATE_FIELDS` 由 `defaultState()` 生成） |
| **测试覆盖** | 2 个文件：`e2e-carlos.mjs`、`p0-gates.mjs`（2 处调用）+ `protocol-consistency.mjs`（字段一致性） |

**关键约束**
- `STATE_FIELDS` 必须与 `defaultState()` 完全一致（测试逐字段比对）
- `ERROR_LAYERS` 必须包含"门禁拒绝"层，并注明"不要重试同一调用"

---

#### `flow_add_user_msg`

| 维度 | 内容 |
|---|---|
| **状态门** | 不写 state。写用户原话文件（quote 锚点的唯一数据源） |
| **问题层** | 为 `flow_submit_requirement` 的 quote 锚点校验提供数据源。通常由 `flow_trigger_check` 自动调用，不是独立入口 |
| **读写字段** | 无 state 读写。外部：用户原话文件 |
| **测试覆盖** | 9 个文件（**最广**）：`bridge-identity.mjs`、`concurrency-e2e.mjs`、`e2e-acceptance.mjs`、`e2e-carlos.mjs`、`p0-gates.mjs`、`package-e2e.mjs`、`scope-enforcement.mjs`、`trigger-e2e.mjs`、`verify-stale.test.mjs`（41 处调用） |

**数据源合并**：调用方传入的 `userMessages` + 自动从 OpenCode SQLite 读取的用户原话（`getUserMessages`）

**平台兼容**：`OPENCODE_DB_CANDIDATES` 按平台探测 —— Linux XDG 路径 / macOS `~/Library/Application Support/opencode/` / Windows `%APPDATA%\opencode\`。只探 XDG 路径会导致 macOS/Windows 用户永远拿不到用户原话，quote 校验直接失败。

---

#### `flow_save_result`

| 维度 | 内容 |
|---|---|
| **状态门** | 不写 state。写结果文件 + 审计事件 |
| **问题层** | 持久化子 Agent（executor/auditor）的执行结果，便于后续审计与还原 |
| **读写字段** | 无 state 读写。外部：`runs/<sid>/dispatch/*.result.json` |
| **测试覆盖** | 1 个文件：`e2e-carlos.mjs`（1 处调用，**极浅**） |

**审计事件**：`run/agent_result`

---

#### `flow_revert_plan`

| 维度 | 内容 |
|---|---|
| **状态门** | 只读。不参与门禁判定 |
| **问题层** | 改动出问题时的还原计划。**只返回计划，绝不自动执行** |
| **读写字段** | 读：`runs/<sid>/backup/manifest.jsonl`。不写 state |
| **测试覆盖** | 1 个文件：`e2e-carlos.mjs`（1 处调用，**极浅**） |

**返回**：`plan[{action, target, source}]`、`count`、`note`
- 新建文件（`created:true`）→ `delete`
- 原有文件 → `restore`（从 backup 恢复到 orig）

---

#### `flow_diff_hunks`

| 维度 | 内容 |
|---|---|
| **状态门** | 只读。不参与门禁判定 |
| **问题层** | 独立复核 executor 到底改了哪些**行**（不只是哪些文件）。审计争议时提供证据 |
| **读写字段** | 无 state 读写。执行 `git diff -U0` |
| **测试覆盖** | 1 个文件：`e2e-carlos.mjs`（1 处调用，**极浅**） |

**返回**：`files[{path, hunks[{oldStart, oldCount, newStart, newCount}]}]`、`raw_length`
- 非 git 目录 / git 失败时返回 `files:[]` + `error`（不算工具错误）

---

#### `flow_audit_guard`

| 维度 | 内容 |
|---|---|
| **状态门** | 只读。不参与门禁判定（`flow_verdict` 不受此调用影响，仍会再拦一道） |
| **问题层** | 主 Agent 落 PASS 前**提前自查**两轴是否齐。属于"便利入口"，不是必需门 |
| **读写字段** | 读：`audit_axes`、`card_ts`。不写 state |
| **测试覆盖** | 1 个文件：`e2e-carlos.mjs`（3 处调用，**浅**） |

> **冗余说明**：其 `axisOk` 逻辑与 `flow_verdict` 内部的「门禁 9/9（交叉复核）」完全一致（仅 28 行）。
> 保留它作为"提前自查"的便利入口，删除收益约等于零。

---

## 4. 读写矩阵总表

### 4.1 写 state 的工具（9 个）

| 工具 | saveState 次数 | 写入字段 |
|---|---|---|
| `flow_submit_requirement` | 1 | card, card_ts, tier, dispatch_count, claimed, claimed_role, write_files, last_user_ts, bypass, verdict, completed_ok, stale, activation_pending, activation_activated |
| `flow_claim` | 1 | claimed, claimed_role, last_user_ts |
| `flow_dispatch` | 2 | dispatch_count, claimed, write_files, bypass, bypass_ts, dispatch_baseline |
| `flow_audit_submit` | 1 | audit_axes[axis], audit_axes_ts |
| `flow_verdict` | 1 | verdict, completed_ok, verdict_ts, verdict_role |
| `flow_bypass` | 1 | bypass, bypass_ts |
| `flow_run_verify` | 1 | last_verify |
| `flow_falsify` | 1 | last_falsify, last_verify |
| `flow_trigger_check` | 1 | （内联 submit 逻辑）card, card_ts, tier, activation_pending, activation_activated |

### 4.2 只读工具（10 个，saveState 调用 0 次）

`flow_status` · `flow_check_scope` · `flow_audit_guard` · `flow_audit` · `flow_protocol` · `flow_diff_hunks` · `flow_revert_plan` · `flow_add_user_msg` · `flow_save_result` · `flow_audit_axes`

### 4.3 审计事件产出

| 工具 | 事件 |
|---|---|
| `flow_submit_requirement` | finding/card_finding, decision/blocked, decision/activation_gate_activated, decision/activation_gate_unlocked, decision/activation_gate_held, run/record, decision/accepted, run/activation, decision/activation_released |
| `flow_claim` | decision/claimed |
| `flow_dispatch` | decision/bypass_auto_reset, run/snapshot, run/dispatch_baseline, run/dispatch |
| `flow_audit_submit` | decision/audit_axis_submitted |
| `flow_verdict` | decision/verdict_denied, decision/scope_violation, finding/verdict_overwrite, resolution/verdict |
| `flow_bypass` | decision/bypass_denied, decision/bypass_on, decision/bypass_off |
| `flow_save_result` | run/agent_result |
| `flow_falsify` | run/falsify_denied, run/falsify |
| `flow_trigger_check` | run/activation |
| 其余 10 个 | 无 |

---

### 4.4 项目级敏感规则（`.carlos.json`，v2.14.0）

内置敏感名单（`.env` / 私钥 / 锁文件 / `migrations` 目录…）是**不可缩减的安全基线**。
项目可以在仓库根放一个 `.carlos.json` **追加**自己的敏感面：

```json
{
  "sensitive": {
    "names": ["pay_api_key.txt"],
    "segments": ["ledger"],
    "extensions": [".vault"],
    "prefixes": ["billing/ledger/"]
  }
}
```

| 维度 | 行为 |
|---|---|
| 生效范围 | 从工具调用的 `cwd`（缺省为 `process.cwd()`）逐级向上最多 12 层查找 |
| 匹配方式 | `names` 命中文件名；`segments` 命中目录段；`extensions` 命中文件名后缀（不带点也认）；`prefixes` 命中路径前缀 |
| 只增不减 | **没有**删减 / 豁免语法；以 `!` 或 `-` 开头的条目一律忽略并写 stderr |
| 配置损坏 | JSON 解析失败 → 退回内置基线并写 stderr（不抛错、不放宽） |
| 缓存 | 按「文件路径 + mtime + size」缓存，避免每次工具调用重读 |
| 换项目 | 找不到配置时清空扩展，避免上一个项目的规则污染 |
| 测试 | `test/sensitive-config.mjs`（25 条断言：基线 / 追加 / 否定式 / 坏配置 / 切项目 / riskTier） |

> 为什么只许追加：AGENTS.md 第 1 条红线是「门禁只许收紧，不许放宽」。
> 一旦允许 `"!package.json"` 这类否定式，任何一次误配置都会静默把基线放出去。

### 4.5 状态锁（`withStateLock`，v2.14.0 加固）

| 维度 | 行为 |
|---|---|
| 排他性 | `openSync(lockFile, "wx")`（O_CREAT\|O_EXCL）—— 原子排他，M12 变异体守着这条 |
| 持有者标识 | 同一 wx fd 写入 PID＋随机 nonce 后关闭；完整内容用于身份核验，兼容旧纯 PID 的死亡判定 |
| 陈旧回收 | 仅严格有效 PID 且 ESRCH 才回收；活 PID、EPERM、空锁、坏锁和未知持有者即使超龄也不抢占。staleMs 不再授予年龄回收权 |
| 转换互斥 | 独立异步 bakery gate 覆盖创建、死 PID 回收、身份核验、rename 核验/重试与释放；不跨业务 fn。死槽仅忽略不删除，未知槽拒绝。RUNS_DIR 与 session 目录先 realpath，实际 IO 保留其大小写；仅 Windows gate key 小写归一。session 必须是物理 RUNS_DIR 的直接子目录，relative 与父目录 dev/ino 双重校验，在转换前拒绝逃逸的 session junction/符号链接及非直接子目录；不支持两个不同 RUNS 根通过外部 session 链接共享锁的布局 |
| 释放 | 完整 owner 身份相符才 rename 到唯一 retired 路径；只清理自身 retired。错误有 phase，业务首因与释放/槽清理错误用 AggregateError 同时保留 |
| 重试 | gate 与业务锁等待均异步且有界；释放使用独立预算。非竞争 IO 错误传播，不无限 continue |
| 超时 | fail-closed：`timeoutMs`（默认 5s）内拿不到锁就报错，**绝不无锁写状态**，错误里点明持有者 pid |
| 测试 | `test/state-lock.mjs`（11 条断言）、`test/concurrency-e2e.mjs`（跨进程回归） |

### 4.6 状态保存确认与部署边界

`saveState` 使用同目录唯一 wx temp，顺序为完整 write → 文件 fsync → close → rename → 支持平台的目录同步。POSIX 同步祖先目录链以覆盖新建目录项；Windows Node 不执行不受支持的目录 fsync，因此只确认文件同步及原子替换，不承诺掉电目录项耐久或硬件 exactly-once。

创建成功但 owner 写入/close 失败时，在原 gate 内用 fstat 与当前文件的 dev/ino/birthtime 身份核对后私有 retire 补偿；不能证明身份则保留 fail-closed 并显式报未确认。取得 owner 后、业务回调前若自身槽清理失败，只有仍能证明持有原 gate 才补偿 owner，保留槽清理错误；永久 IO 可能留下阻断槽，不能声称完全恢复或越过它执行。目录 fsync 与 close 同时失败按发生顺序聚合，不以 close 覆盖同步首因。

错误提供 `phase` 与 `commitStatus`：rename 前失败为 not-committed，rename 本身异常或其后失败为 unknown；这只是本次保存的提交观测，不是业务重放许可。失败不回滚或删除 target；close/temp 清理错误也显式聚合，不能假称已存或没存。本阶段不实现 receipt 或命令执行去重。

新旧 writer 混跑不受新 gate 全面保护：旧实现仍可能按年龄删除活 owner，或无身份 unlink。未来严格执行能力部署前须使共享 CARLOS_FLOW_HOME 的 writer 全部采用新协议；本补丁不扫描、停止或清理用户进程/业务状态，也不声称 Node 是 OS 沙箱。未知旧空锁须人工核验，不再自动抢占；`test/state-lock.mjs` 旧 4a/4b 因此是安全契约修订，其余旧断言保留。

### 4.7 归档与状态 writer 协调（P2 候选）

`applyPrune` 是异步 API，返回 Promise；CLI 实执行及自动调度都必须 `await` 后消费结果，自动调度在自身异步回调内 await/catch，不把“已调度”当“已归档”。默认 dry-run 不移动会话；实执行报告 `archived`、`archiveFailed`、`archiveErrors`，不能仅凭计划宣称已完成。

计划与执行均排除 `audit_pending` 和 `audit_history_pending` 欠账；旧式/未知标记、坏 JSON、非对象状态及未知终态均保守保留。计划保存精确目录身份、state 文件身份/时间和完整原始 state SHA256。执行取得原状态业务锁后重验，并在 owner 正常退出后的同一 `stateTransition` gate 内再次核对完整身份、实际时间阈值、状态与欠账；不允许旧计划搬走同名新 B，即使其仍是终态且 mtime 被恢复。归档定位不为缺失源重建 session。

`archiveStateSession` 复用原 `withStateLock`/转换 gate，不另造一把互不协调的锁：确认 retire 自身 owner 完成后，仍持原 gate 时同步重验并紧接 `rename`，不带 `.state.lock` 搬目录。普通 writer 在等待后取得 wx 前、业务回调前及退出时核 canonical 路径与目录 dev/ino/birthtime；若原目录已归档或被同名替换，排队 writer 以 `session-identity` 失败关闭，不写替换目录。活 owner 未正常退出或释放失败时不得移动。

归档目标必须在物理 FLOW_HOME/RUNS 之外，使用随机独占批次名，目标已存在则拒绝覆盖。明确 `EXDEV` 直接失败保留源，不降级为 cp+rm；不盲重试 rename。rename 报未知 after-effect，或 rename 已发生后 gate 清理失败，会报告归档未确认：源可能已在归档位置，**不保证失败时源仍在原路径**，也不回滚删除数据。必须核查在线与归档两处，未知结果不能盲目重放；这不是硬件掉电 exactly-once 承诺。

保证针对已持久化状态及遵守本协议的 writer；未持久化的迟到审计补偿、任意外部编辑/目录替换、人工回滚及旧 writer 混跑不在保证内。归档不是事务 outbox，也未为备份、长命令和审计介质引入全局事务。两类已保存欠账不能归档，但不能据此声称尚未保存的未来补偿绝不会迟到。

---

## 5. 维护检查清单

### 5.1 新增一个工具

- [ ] 在 `src/index.js` 的 `TOOLS` 数组末尾追加（**不要插中间**，避免影响行号引用）
- [ ] `inputSchema` 里 `required` 字段要写全 —— `validateToolArgs` 会校验 required / 类型 / enum / 数组元素类型
- [ ] 若写 state，必须走 `withStateLock`（读-改-写临界区），否则并发丢更新
- [ ] 若写 state，考虑是否需要 bump `schemaVersion` 并加 `migrate()` 分支
- [ ] 若改 `defaultState()` 字段，`protocol.js` 的 `STATE_FIELDS` 会自动跟随（无需手改），但 `test/protocol-consistency.mjs` 必须过
- [ ] 同步 `ghost.json` 的工具声明
- [ ] 同步 `client/carlos.js` 的 CLI 工具列表
- [ ] 在本文档第 3 节加一张契约卡
- [ ] 加测试：至少 1 个正向 + 1 个反向（拒绝路径）

### 5.2 修改一个工具的 state 字段

- [ ] 检查 `migrate()` 是否需要新分支
- [ ] 检查 `test/protocol-consistency.mjs` 是否红
- [ ] 检查 `flow_status` 是否需要回显新字段
- [ ] 检查 `flow_verdict` 的门禁是否需要读新字段

### 5.3 修改门禁逻辑

- [ ] **不要调换 `flow_verdict` 的判断顺序**（错误信息的可操作性依赖顺序）
- [ ] 新增门禁时，确认它是 fail-closed 还是 fail-open，并在文档里写明
- [ ] 跑 `npm run test:all`（含 concurrency / acceptance / p0 / scope / audit / stale）

### 5.4 提交前必跑

```bash
npm run check:lang          # 产物语言体检（提交信息/注释必须中文）
npm run check:claims        # 行为兑现门禁
npm run check:params        # 参数真实被读 + 无死变量
npm run check:no-dead-handler  # 重复 handler / 分发与校验未丢
npm run check:anchors       # 变异锚点未失效（20/20）
npm run test:all            # 全量测试（含 sensitive / lock / falsify）
```

---

## 6. 已知局限（如实记录）

| 局限 | 影响 | 缓解 |
|---|---|---|
| `flow_falsify` 快照只覆盖 `card.scope` 内文件 | scope 外依赖被改时，"改动前"状态只是近似 | 文档如实标注，结论仅供参考 |
| 越界判定已包含未跟踪文件 | `git diff --name-only` 只含已跟踪文件；越界判定另外跑 `git ls-files --others --exclude-standard`，自动模式能看见新建的未跟踪文件 | 尊重 `.gitignore`；仓库内若放了 `CARLOS_FLOW_HOME`，其状态文件不计入改动 |
| 审计流水 99.8% 是测试生成 | 无法用使用频率证明工具价值 | 靠代码路径 + 设计意图 + 测试覆盖三重证据判断 |
| 非 git 目录时 fingerprint 不可用 | 仅 Git 明确确认 `not_a_git_repo` 时 A1 门 fail-open（算 pass） | `flow_status` 如实标注 `fingerprint: "unavailable"` |
| `flow_audit_guard` 与 `flow_verdict` 逻辑重复 | 28 行冗余 | 保留为便利入口，删除收益≈0 |
| `write_files` / `task_id` 未被判定使用 | 预留字段 | 记录在此，避免误以为它们参与门禁 |

---

## 7. 相关文档

| 文档 | 内容 |
|---|---|
| `README.md` / `README.en.md` / `README.zh.md` | 用户视角的接入说明 |
| `TRIGGER_GUIDE.md` | 智能触发引擎的评分与配置 |
| `INSTALL.md` | 安装与适配分级（初始化目标、严格 JSON 合并与宿主验收边界） |
| `docs/AUDIT_REVIEW.md` | v2.6.3 第三方审查报告的逐条核实 |
| `docs/RETROSPECTIVE-2026-11-13.md` | 多副本治理与发布门禁的复盘 |
| `AGENTS.md` | Agent 侧的工作流约束与红线 |

---

## 用户确认来源（v3.5.3）

凡是会**放宽**限制的状态变更，只认宿主可验证的用户输入，不认调用方（Agent）自报：

| 放宽类操作 | 可验证来源 | 不再采信 |
|---|---|---|
| 写前减速带绕过（`bypass`） | 真实用户消息里的绕过词：OpenCode prompt 钩子（进程内 `onVerifiedUserMessage`）、Cindy will-user-message 钩子（宿主私有方法 `carlos/user-turn`） | `flow_judge op=user_message` 的 text、任何自封的可信字段 |
| 减速带自动改判 | 规则自动判定（凭据与破坏性命令自动阻断，常规开发放行） | 自动改判 |
| 门禁免检 `flow_bypass on=true` | 同上的绕过词（不再提供新的确认卡片；升级前已签发且未过期的单次卡片授权仍可兑现一次）；直连另需用户启动时显式设置 `CARLOS_FLOW_TRUST_AGENT_CONFIRM=1` | `confirmed=true`、`reason`、`flow_add_user_msg` 写入的文本；无授权时直接返回 `BYPASS_NOT_AUTHORIZED`，不弹卡 |
| 敏感路径 / 新文件 / 追加范围 | 规则自动判定（敏感凭据与宿主配置硬阻断，常规开发放行并审计记 auto_rule） | `confirmed=true`、`userMessages`、`flow_add_user_msg` |

- `carlos/user-turn` / `carlos/user-grant` 是**宿主私有 JSON-RPC 方法**，不是 MCP 工具：只在由 Cindy 宿主托管启动的进程里存在（`globalThis.__CINDY_NODE__`），
  此时 stdin 只有宿主在写；Agent 的调用只能以 `tools/call` 到达。直连 stdio 时这两个方法返回 `-32601`。
- `carlos/user-grant` 只由 `main.js` 在宿主下发 `userActionToken`（真实点击）且点击属于本次签发的卡片、同一会话、未过期时调用。
- 待确认请求的后端记录支持 7 天保留和 50 条容量，过期请求可由发行入口按原请求重新签发授权（仍单次有效）；结果返回 `renewable:true` 与 `renewal_entry:"host_callback_only"`。当前 `main.js` 已无通用确认卡片/点击入口，**不得宣称用户已能从界面点击续期**；只有宿主另行提供可信点击入口时才可承接，不接受 Agent 自报确认。
- 经宿主调用时，调用方自报的 `sessionId` 必须与宿主会话一致，否则拒绝（`SESSION_MISMATCH`）。
- 直连模式没有可验证入口；只有用户启动 MCP 服务时设置 `CARLOS_FLOW_TRUST_AGENT_CONFIRM=1`，才沿用 Agent 自述 `confirmed=true`。
- 回归测试：`test/user-confirm-source.test.mjs`（含 Agent 伪造绕过词仍被拦截、直连无私有方法、handlers 不引用可验证入口，并做过负对照）。

---

## 内部组件维护范围：Bridge (`bridge/mcp-bridge.js`)

`bridge/mcp-bridge.js` 是 Carlos Flow 的本地多进程快速连接通道与守护组件：

1. **功能与职责**：
   - 为本地快速客户端（`client/carlos.js` 及 CLI 命令 `carlos-flow` / `carlos_manage`）提供低延迟 TCP 桥接服务（默认 `127.0.0.1:19099`）；
   - 执行跨进程身份挑战握手（基于随机 Token），实现客户端与服务端 ROOT / FLOW_HOME 强绑定与身份隔离；
   - 支持多客户端并发连接、速率限制与空闲 30 分钟自动退出，定时清理已失效的僵尸 PID 工牌。
2. **直观可见与排障指令**：
   - **健康检查与状态探活**：`curl -s http://127.0.0.1:19099/health` 或向该端口发送 `GET /health`，返回包含 `root`、`flow_home`、`active_sockets`、`pending_count` 的 JSON。
   - **全量独立测试**：运行 `npm run test:bridge`（验证身份隔离、挑战握手、空闲退出与工牌清理，共 24 项全量断言）。
3. **维护状态**：
   - 官方受支持的本地内部通道，随 npm 包常态分发（白名单 `bridge/` 目录），不废弃。


### E. 审查独立性契约 (Auditor Independence & Verification Contract)

1. **单向信道隔离 (Prompt Diode)**：`flow_audit_axes` 在派发 Standards 与 Spec 审查轴时，仅透传任务目标、允许范围、验收标准与脱敏后的纯 Diff 补丁，物理隔离 executor 的推理思维链与对话历史，杜绝审查偏见。
2. **审查者只读限制**：会话处于 `claimed_role === 'auditor'` 审查态时，`gate-eval` 硬拦截所有写类工具与改写 Shell 命令，确保审查者仅能执行只读探查，无法直接修改工作区代码。
3. **自批阻断与实测证据硬约束**：
   - 执行者（`executor`）绝对禁止自行落下 `PASS` 裁定；
   - `flow_audit_submit` 与 `flow_verdict` 强制校验实测摘要（命令退出码、测试耗时、断言输出等），拒绝空话文字或机器人伪共识；
   - `sensitive` 高敏感档位强制提交覆盖处置回执（`coverage_disposition`）。

### F. 证据洞察引擎契约（公版 v1 + 第二版三类场景）

1. **只读与静默**：洞察仅由真实业务证据生成，0 命中完全静默；模块不派发、不修复、不修改裁定，也不改变 `calculateTaskReceipt()`。
   - 支持 10 类：凭据硬编码、测试判别力不足、越界写入、连续失败、未声明依赖、格式污染、空 catch、重复实现、破坏性接口变更、构建产物残留。
   - 重复实现基于跨文件规范化代码块与起止行；接口变更基于导出签名前后解析；构建产物残留基于执行前后文件清单、授权新文件与输出目录排除。
2. **展示收敛**：去重后按严重度最多展示 Top 2；默认 `carlos_manage status` 只返回 `insights_count`，`detail:full` 才返回 `insights`。
3. **双模与 Prompt**：专业/小白复用 `state.mode`；完整修复 Prompt 由固定模板与已核实字段生成，不拼接原始审查文本，不包含凭据值。
4. **宿主边界**：仅 Cindy 渲染 `cindy-ui` 卡片与按钮；其它宿主为纯文本。没有宿主原生按键与安全草稿写入通道时，双击 Ctrl 快捷填入返回 `supported:false`（未接入），不注册全局键盘监听。
5. **独立展示记录**：已展示建议保存于 `$CARLOS_FLOW_HOME/insights/shown.json`，不写任务 `state.json`。

### G. 护栏扩展契约（P0-1 / P0-2 / P1-2 / P1-1 / P1-3 / P1-4）

- **统一下一步 `next`**：高频拒绝与所有入口失败回执（未知工具、参数错误、会话不一致/缺失/歧义、工具异常、门面管道失败等）都返回 `structuredContent.next.hint`；纯文本错误追加且只追加一行 `NEXT: <紧凑JSON>`，JSON 形式错误改为在 JSON 中注入 `next` 字段以保持可解析；已有 `next` 不被覆盖也不重复追加。稳定字段为 `code`、`action`、`tool`/`tools`、`fields`/`missing`、`requires_user` 等，并含 `hint` 下一步提示；未知工具补 `UNKNOWN_TOOL` 错误码。开卡错误进一步区分：原话数据源为空返回 `QUOTE_MISSING`，引用不在已登记原话中返回 `QUOTE_NOT_FOUND`，新文件授权说明未锚定返回 `NEW_FILE_AUTH_UNANCHORED`，scope 路径不存在返回 `PATH_MISSING`。占位卡 guide 的既有 `ACTIVATION_INCOMPLETE` 与 `recovery` 字段保留。
- **失败记忆升级建议与删除/驳回**：`src/failure-memory.js` 为相同断言失败累计 `occurrences`，达到 2 次才生成 `upgrade_suggestions`（层级：`type`/`static`/`architecture`/`docs`/`test`；`auto_apply:false`）。`proof.available=false` 时必须给出原因（非断言、缺命令或缺派发前快照）。只读查询通过 `carlos_review(action:"lessons")` 复用现有 `flow_audit` 入口，不新增顶层工具；重复失败提醒以 `failure-memory` WARN 进入复核提醒，不阻断裁定。CLI `failure-memory.mjs reject <候选ID>` 与 `delete <文本|候选ID> [--candidate-only]` 用于逐条驳回候选或删除已确认经验，删除后该条不再进入注入。自 v3.19.0 起该脚本随 npm 包发布（包内 `scripts/failure-memory.mjs`，用 `node <包目录>/scripts/failure-memory.mjs ...` 运行），不再只存在于源码仓库。
- **测试/静态风险 WARN**：派发时为 `verify.cmd` 写入哈希基线（仅摘要）；审查路径按派发前快照比对测试文件，删除测试、AST 断言退化、任务内改 `verify.cmd` 以 `assertion_warnings` / `assertion_unverifiable` / `verify_cmd_changed` 暴露为 WARN，不改变门禁结论；非 JS/ESM 或快照不可用如实标无法判断。对本次改动的 JS/ESM 文件还比对新增空 catch（`EMPTY_CATCH_ADDED`）与未显式 `windowsHide:true` 的子进程调用（`WINDOWS_HIDE_MISSING`），仅新增风险给 WARN，旧代码不误报。
- **验收地图与点验派生**：`src/acceptance-map.js` 只从权威 PASS 卡（auditor + 有效验证/负对照/双轴证据）沉淀验收项到 `CARLOS_FLOW_HOME/projects/<projectKey>/acceptance-map.json`；`flow_submit_requirement` 成功回执在命中历史时附带 `acceptance_recommendations`，仅推荐、不代填，无历史静默缺席，与 QA Sheet 分开。`generateQASheet` 第 7 节按改动类别（界面/代码/状态存储/文档/配置/CLI）派生最多 2 条结构化三段式人工核对项（不足用目标兜底，空清单不渲染）：guide 用「核对什么/怎么核对/怎样算通过」且不含文件名/后缀/命令/版本号/字段名/协议名/退出码，pro 用「核对项/核对方式/通过标准」保留文件与字段级依据，两模式均不得出现内部治理黑话；不影响 PASS 判定与未验证项。配套测试对实际生成的 guide/pro 文案做自动扫描，并用文件名、命令、字段、协议、版本与内部黑话负例证明守卫有判别力。
- **可选 CI/钩子**：`templates/ci/carlos-flow-verify.yml` 与 `templates/hooks/pre-commit.example` 只随包提供模板，默认不安装；说明见 `docs/CI_AND_HOOKS.md`。短原则索引见 `docs/PRINCIPLES_INDEX.md`，不改聊天提示/系统通知。

### H. 推送/发布前隐私过滤契约

- 任何提交、推送、npm 发布与 GitHub Release 前，必须通过 `scripts/check-private-data.mjs` 隐私过滤；CI 通过 `test-plan --checks` 的 `check:privacy` 覆盖，Release publish job、`prepublishOnly`、pre-commit/pre-push 与 `check-all.sh` 再次兜底。
- 拦截内容：运行时推导的本机/文档目录路径、UNC/WSL 路径与本地私有目录；多厂商 API key/Token、私钥块、连接串、`.npmrc` 凭据与个人邮箱/手机号；私有发布站点/监控看板/云控制台/隧道/内网地址、对象存储私有 URI 与敏感文件名（`.wrangler`、`.env`、私钥/凭据文件等）。含已泄露地址哈希指纹与本地 `privacy-guard.json` 配置；公开遥测摄取端点可显式允许；命中输出脱敏。详见 `docs/PRIVACY_RELEASE_GUARD.md`。
- 配置损坏或显式指定的配置不存在时 fail-closed；真实私有站点/路径不得写入公开仓库，只能写入 `$CARLOS_FLOW_HOME/privacy-guard.json` 或环境变量。

### I. 不透明工件句柄与任务手册导出（原 B6 / B10）

- **不透明工件句柄**：大输出工件在 `output_metadata.artifact.handle` 返回 `carlos-artifact://<64位小写十六进制>`（同时保留既有宿主路径句柄）。`flow_read_artifact` 的 `artifact_uri` 可传不透明句柄供 CLI/直连读取：句柄仅由本插件签发，登记在 `$CARLOS_FLOW_HOME/verify-output-handles/`，登记文件按 `sha256(handle)` 命名并带包含句柄的 proof，不保存明文句柄；读取时重验路径归属、符号链接与工件内容 SHA-256，不接受调用方传入的任意路径。宿主调用若带可信会话上下文，句柄归属会话不一致会被拒；路径句柄仍要求可信会话身份，CLI 直连不能用路径绕过。
- **Windows 工件目录 ACL 工具路径**：私有工件目录收紧 ACL 默认调用 PATH 中的 `icacls.exe`；可用环境变量 `CARLOS_FLOW_ICACLS_PATH` 指定绝对可执行文件路径。配置为空、相对路径、不存在或非普通文件时均在执行前 fail-closed 拒绝并返回明确错误，不回退默认命令，错误文案不包含配置路径。
- **工件句柄登记清理失败可见**：清理过期句柄登记时，读取条目元数据、删除过期登记或扫描登记目录失败不再静默吞掉，而是向 stderr 输出单行 `[carlos-flow] 清理旧工件句柄失败：<动作>（<文件名>） <错误码> <脱敏详情>` 日志（不含目录动作省略文件名）；仅输出脱敏后的 basename、错误码和压平换行后的详情，不中断工件发布，也不改变读取门禁。
- **任务手册（B10）**：`carlos_review(action:"handbook", sessionId, cwd?)`（底层 `flow_task_handbook`）只在任务处于当前权威 PASS 且未过期时导出 Markdown；不调用大模型、不自动采集、不重跑命令、不改任务状态/门禁结论。输出落 `$CARLOS_FLOW_HOME/task-handbooks/<项目身份>/handbook-<会话>.md`，不写项目根；内容含 schema 版本、递增条目序号、基线 commit、目标/原话、改动文件及 `classifyPath` 角色、验证/负对照命令退出码与输出指纹、交叉复核结论；落盘前统一脱敏。重复导出按状态指纹幂等，状态变化时追加条目并累计文件去重，拒绝 `.git` 完整目录段与越界路径。
- **发布流水线选项（原 B8 / B9）**：`.github/workflows/release.yml` 的 `workflow_dispatch` 支持 `npm_tag`（`latest`/`next`，默认 `latest`；`next` 发布到预发布 dist-tag 且不替换 latest、GitHub Release 标为 prerelease）与 `publish_auth`（默认 `token`；`oidc` 需先在 npmjs.com 配置 Trusted Publisher 才可用）。`verify-npm-publish.mjs` 校验目标 dist-tag 指向本轮版本；版本号仍以 `package.json` 为唯一真源，由 `sync-version.mjs` 对齐 lock/ghost/TRIGGER_GUIDE/README。任何模式发布前均执行隐私过滤。

### J. 只读运行时体检（`doctor --runtime`）

- **入口与边界**：`carlos-flow doctor --runtime`（可配合 `--json`）在原有宿主配置盘点后追加运行时体检；`src/runtime-health.js` 的 `inspectRuntimeHealth` 只读检查，不写文件、不建目录、不删锁、不修复任何状态，不发起网络请求。
- **检查范围**：只查明确列出的 Carlos 路径——`gate-audit` 审计链（复用 `verifyAuditChain({ fullChain: true })`）、`gate-state/runs/*/state.json` 与遗留 `state.json.tmp-*`、`gate-state/runs/*/negative_control/*/journal.json`、当前项目的失败记忆（复用 `inspectFailureMemory`）。不遍历整个 `CARLOS_FLOW_HOME`。
- **报告口径**：审计链断裂/坏行/读取错误、状态文件损坏、缺失或损坏的负对照日志、未完成负对照事务记为 error；`restore_failed` 等未解决证据、孤儿临时文件、失败记忆降级记为 warning；`ok` 仅表示无 error。findings 的 `path` 一律相对 `CARLOS_FLOW_HOME`，错误文案不输出本机绝对路径。
- **不做修复**：发现的 `restore_failed` 日志、损坏状态与遗留临时文件只列出并给人工处理提示，不自动恢复、重写或删除。

- **工作流报告**：`carlos_manage(action:"report", range?, format?)`（底层 `flow_report`）只读本机任务状态与审计日志，支持今天/最近三天/最近一周/最近一月/安装以来（及 today/3d/week/month/all 别名），输出自包含 HTML 或 Markdown 到 `$CARLOS_FLOW_HOME/reports/workflow-report-<range>-<时间戳>-<随机hex>.(html|md)`，按总计保留最近 30 份。返回摘要行、显示 9 项指标（含审核通过/待审核/审核不通过三态与待审核中需要你处理/暂不用管拆分及占比）、动态下一步引导与文件路径，不返回明细数组/报告全文；任务明细最多展示最近 300 条并标明总数，分组标题按全量计数；旧记录缺少 `card_ts` 的兼容归并只作兼容说明、不标 partial 或读取受限。不改门禁状态、审计链或遥测；`carlos_manage(action:"report")` 绕过 loadState/bindAuditVersion，当前会话状态损坏时仍可生成报告。审计事件 accepted/snapshot/falsify 补 `card_ts`，真实执行验证后追加轻量 `verify_result`（ok/card_ts/exitCode）；历史缺该事件时检查通过标注不可用。Claude Code 与 OpenCode 执行 `carlos-flow init --target <宿主>` 时还会安装托管命令 `/carlos-report`（含托管标记，遇到同名用户自有文件不覆盖）；`carlos-flow doctor` 只读报告其存在/托管状态，`carlos-flow uninstall --commands [--target claude-code|opencode|all]` 只删除托管命令文件、不删宿主配置；未注册 `/工作流报告` 原生斜杠命令。**OpenCode 配置若为 `opencode.jsonc`（或同时存在 json 与 jsonc），init 不会改写或另建任一配置，但会继续刷新 judge/trigger 插件、安装标记与托管命令，返回 `ok:false`、`config_skipped:"jsonc"|"dual_config"`、`manual_merge_required:true`、`plugins_updated` 与说明（退出码 1）；doctor 只读识别 jsonc/双配置。**
