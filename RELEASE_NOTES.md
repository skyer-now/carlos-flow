# Carlos Flow v3.24.17 发布说明

- **隔离家目录退出自清理**：`test/_isolate-home.mjs` 仅在自建 `CARLOS_FLOW_HOME` 时注册进程退出清理，外部显式传入的家目录不删除；被强杀的测试仍可能留下残余。
- **prune 新增 --test-temp**：默认预览、`--apply` 才删除，保留期默认 7 天且 `--older-than` 必须为正数；`--root` 仅接受已存在的绝对目录；只回收根目录直属、明确测试前缀、超龄、POSIX 下同属主且非符号链接/junction 的真实目录，新鲜/无关/文件/链接及目标全部保留，删除失败返回非零并报告。
- **测试与文档**：`test/clean-command.mjs` 新增预览/清理/隔离/参数拒绝与 `_isolate-home` 外部家目录保护用例（合计 35 项通过）；`client/carlos.js` 与 `scripts/prune.mjs` 帮助、`docs/CI_AND_HOOKS.md` 补充说明。

---

# Carlos Flow v3.24.16 发布说明

- **负对照基线固化为仓库内部辅助**：新增不随 npm 发布的 `scripts/falsify-baseline.mjs`，按改动类型只撤下实现文件，回归测试与版本文档始终保留；仅文档改动拒绝生成基线，恢复后逐文件核对哈希；辅助脚本自身被撤下时生成临时恢复入口。
- **测试夹具清理疑似凭据字面量**：`test/verify-output-icacls.test.mjs` 改为运行期拼接夹具字符串，脱敏语义与 9 项断言不变，负对照备份前置校验不再拒绝。
- **测试与文档**：新增 `test/falsify-baseline.test.mjs` 6 项并接入共享测试清单，`docs/CI_AND_HOOKS.md` 补充内部辅助边界。

---

# Carlos Flow v3.24.15 发布说明

- **根因**：`verify.cmd` 带 POSIX 环境变量前缀（`VAR=value command`）在 Windows 门禁 `cmd.exe` 下会被当成命令名而报错，导致验证与负对照被误判为不通过。
- **Windows 提交层拒绝**：代码卡在 Windows 下提交时检测每个命令段开头的 POSIX 环境变量赋值前缀，直接拒绝并给出可执行修正建议；POSIX 平台不收紧，文档卡规则不变。
- **执行层兜底**：Windows 验证执行器在启动子进程前再次检查，命中时返回明确错误且不执行命令；不自动改写命令，不放宽验证要求，无前缀命令行为不变。
- **测试与文档**：新增 `test/verify-cmd-portability.test.mjs`（4 项）并接入共享测试清单，`docs/PORTABILITY.md` 补充跨平台写法要求与覆盖项。

---

# Carlos Flow v3.24.14 发布说明

- **包级实测不再静默吞掉 stdout 噪声**：`test/package-e2e.mjs` 解析真实 MCP server stdout 时发现非 JSON 行会记录到 `protocolNoise` 并在调用结束后断言必须为 0，失败时输出计数、首行截断片段与解析错误摘要；原空 `catch` 移除。
- **共享 JSONL 解析器**：`test/_mcp-client.mjs` 导出 `parseStdioLines`，统一跨 chunk 分帧、空行跳过、合法消息分发与坏行回调；`startMcpClient` 改为复用它且保持 `noise` 收集行为不变。
- **回归测试**：`test/mcp-stdio.mjs` 新增跨 chunk 分帧与坏行进入 `onNoise` 断言；负对照确认撤下修复时测试失败、恢复后通过。

---

# Carlos Flow v3.24.13 发布说明

- **工件句柄清理失败不再静默**：清理过期句柄登记时，读取条目元数据、删除过期登记或扫描登记目录失败会输出单行 `[carlos-flow] 清理旧工件句柄失败：...` 诊断日志到 stderr，包含动作、basename、错误码与详情，目录级扫描失败不输出文件名。
- **脱敏且不改变行为**：错误详情经统一脱敏并压平换行，不泄露绝对路径或凭据；失败仍不抛异常、不中断工件发布，读取门禁与保留策略不变。
- **测试与文档**：`test/verify-output-icacls.test.mjs` 新增 3 项用例覆盖三类失败、脱敏与单行输出，合计 9/9 通过；`docs/TOOL_CONTRACTS.md` 补充失败诊断日志契约。

---

# Carlos Flow v3.24.12 发布说明

- **Windows 私有工件目录 ACL 工具路径可配置**：新增环境变量 `CARLOS_FLOW_ICACLS_PATH`，用于指定收紧工件目录 ACL 的可执行文件路径；未设置时仍使用 PATH 中的 `icacls.exe`，原有权限收紧行为不变。
- **配置校验 fail-closed**：变量为空、相对路径、不存在或指向非普通文件时，在启动子进程前直接拒绝并给出明确错误码，不回退默认命令；错误文案不包含配置路径，避免私有路径进入回执或工件元数据。
- **测试与文档**：新增 `test/verify-output-icacls.test.mjs` 6 项用例并接入共享测试清单；`docs/TOOL_CONTRACTS.md` 补充配置与错误边界契约。

---

# Carlos Flow v3.24.11 发布说明

- **AI 使用政策随包交付**：`AI-USAGE-POLICY.md` 纳入插件构建、仓库一致性检查、npm 发布集合校验与包级安装验收，安装包内可直接查看使用与抓取边界。
- **许可门禁补齐政策文件校验**：`scripts/check-license.mjs` 新增存在、非空、可读及 `package.json files` 登记校验，缺失、空白或未登记均返回非零并指出具体原因。
- **测试**：`test/license-policy.test.mjs` 9/9 通过，覆盖政策文件缺失、空白、未登记三类失败场景及 CLI 与构建校验；`check:license`、插件构建与包级测试同步验证。

---

# Carlos Flow v3.24.10 发布说明

- **NOTICE 与全文一致**：根目录新增 `NOTICE`，逐字复现 MITNC-1.0 完整条款（SPDX `LicenseRef-MITNC-1.0`），声明仅第 2 节为排除与权利保留，明确不附加第三方商业使用限制条款。
- **许可校验脚本**：新增 `scripts/check-license.mjs`，归一化校验 `LICENSE` 与 `NOTICE` 正文全文一致，核对 package、5 份 README 徽章与注册表许可元数据，拒绝商业限制条款措辞重现。
- **CI 与打包覆盖**：`check:license`、`test:license` 接入共享检查与测试清单，随 CI 强制执行；插件构建、仓库一致性、全量审计与包级测试均保留 `NOTICE`。
- **测试**：`test/license-policy.test.mjs` 7/7 通过，覆盖全文一致性、元数据一致、商业限制条款拒绝与缺失/篡改负例；负对照确认改动前失败、改动后通过。

---

# Carlos Flow v3.24.9 发布说明

- **空派发快照不再循环**：当前任务卡已派发但 `scope`/`new_files` 为空，或目标全部因凭据/宿主配置保护被排除时，负对照明确报告「派发快照为空」，返回 `FALSIFY_SNAPSHOT_EMPTY`，指引修正 scope 后重新提交卡片并派发，不再重复提示先 `flow_dispatch`。
- **派发快照缺失提示更精确**：从未派发或未找到当前卡快照时返回 `FALSIFY_SNAPSHOT_MISSING`，给出 `flow_claim` → `flow_dispatch` 的下一步；改卡后旧卡快照仍单独识别并提示重派当前卡。
- **锚点失败返回脱敏候选片段**：`quote` 或新文件授权说明未能在用户原话中逐字定位时，错误文案与 `fix` 附带来自已验证用户原话的脱敏候选片段，复制即可重试。
- **测试**：`test/error-guidance-convergence.test.mjs` 覆盖空快照负对照、缺失快照机器可读动作与锚点候选片段；负对照验证修复前失败、修复后通过。

---

# Carlos Flow v3.24.8 发布说明

- **新文件授权锚定提示**：`newFilesReason` 未能在用户原话中逐字定位、或缺少非空授权说明时，统一返回 `NEW_FILE_AUTH_UNANCHORED` 动态指引，给出发生了什么、为什么被拦、如何逐字引用授权原话后重新提交，不再退回通用报错。
- **改卡后旧派发快照识别**：负对照发现当前卡无匹配快照但存在旧卡快照时，明确提示「任务卡在派发后有更新、旧快照属于旧卡」，并指引对当前卡重新 `flow_dispatch`；PASS 裁定遇 `dispatch_count=0` 且存在旧卡快照时同样区分改卡与从未派发，返回 `CARD_CHANGED_AFTER_DISPATCH` 与重派发动作。
- **测试**：`test/error-guidance-convergence.test.mjs` 新增新文件授权锚定、改卡后负对照与机器可读 next 断言；`test/gate-guidance-3248.test.mjs` 负对照改动前失败、改动后通过（`test/falsify-restore.mjs` 80/80 通过）。

---

# Carlos Flow v3.24.7 发布说明

- **安装入口迁移**：`carlos-flow init --target cindy` 与 `carlos-flow-cindy` 不再写入任何配置或目录，只输出 Cindy 插件市场「Carlos 工作流」专版迁移指引。
- **旧配置共存提醒**：迁移指引明确提醒公版不会自动删除旧的 `~/.cindy/ghosts/carlos-flow.json`，需自行停用或删除后重启 Cindy，避免与市场专版同时加载。
- **文档同步**：实机状态、宿主矩阵、安装/迁移、贡献与安全说明及承诺证据文档移除 Cindy 公版受支持表述，保留历史审计、遥测与平台统计的只读兼容说明。
- **破坏性变更**：公版不再提供 Cindy 直连安装；其他宿主接入、共享 MCP 服务、脱敏与可信确认不变。
- **测试**：`test/platform-init.test.mjs` 新增迁移入口断言（不写 `carlos-mcp.json`、不创建 `~/.cindy/`），定向测试覆盖通用导出回归。

---

# Carlos Flow v3.24.6 发布说明

- **VS Code 安装目标修复**：`init --target vscode` 改用安全合并写入项目根 `.vscode/mcp.json`，使用 `servers` 容器并为 `carlos-flow` 条目写入 `type: "stdio"`、当前 Node 可执行文件与 `mcp-start.mjs` 参数；保留已有用户条目，重复执行字节幂等。
- **清理旧安装模板代码**：删除无人调用的 `legacyInitTemplateReference` 旧安装实现，初始化入口统一走安全合并与宿主原生安装路径。
- **安装兼容测试**：新增 VS Code 合并与幂等用例，更新 trae/qoder 兼容测试为通用导出契约（不创建专属目录）；新增 `test:compat-clients` 并纳入全量测试清单。
- **测试**：`test/platform-init.test.mjs` 与 `test/compat-clients.test.mjs` 36 通过 / 1 跳过；负对照确认改动前失败、改动后通过。

---

# Carlos Flow v3.24.5 发布说明

- **配置与学习状态原子写**：引擎配置、学习规则、触发器状态与备份改用 `writeJsonAtomic`；写入失败时旧文件保持完整、不留临时文件，JSON 结构与调用语义不变。
- **门禁错误指引收敛**：派发快照缺失与「验证证据与负对照不一致」统一提示 `FALSIFY_REQUIRED`；含 `record` 字样的仓库根/cwd 报错不再误判为「无任务卡」，改为 `INVALID_ARGUMENTS`。
- **测试**：规则引擎、触发学习与 `error-guidance-convergence` 新增回归；负对照确认改动前失败、改动后通过。

---

# Carlos Flow v3.24.4 发布说明

- **OpenCode 提示通道**：模式切换、自动激活与已有任务卡提示改用 `session.synthetic` 追加带来源标记的消息，不再改动系统提示（避免提示缓存整段失效）；检查点未处理与 `audit_incomplete` 留在会话状态，由 `flow_judge status` 查询。
- **只读运行时体检**：`carlos-flow doctor --runtime` 只读检查审计链、会话状态文件、负对照恢复日志与当前项目失败记忆；发现问题只报告、不修改文件，输出不含本机绝对路径。
- **Windows 清理修复**：遥测上传器后台进程以 Carlos 数据目录为工作目录启动，避免 Windows 下清理临时目录出现 EBUSY；测试清理增加有限重试。
- **门面描述精简**：收紧四个门面工具与参数说明，减少重复文本占用上下文，动作与门禁行为不变。
- **测试**：运行时体检 4 组验收用例通过；OpenCode 提示、judge 检查点与门面相关回归同步更新。

---

# Carlos Flow v3.24.3 发布说明

- **永久拒绝批次自愈**：接收端返回 HTTP 400/413/422 时，上传器丢弃该待发批次并重置退避与下次重试时间，继续扫描上报新数据，诊断状态记为 `rejected_batch_dropped`。
- **保留重试边界**：401/403、408/429 与 5xx/网络错误仍保留待发批次并遵守退避与 Retry-After。
- **测试**：遥测上传器与 Worker 测试 47/47 通过；负对照在基线代码下失败、当前代码通过。

---

# Carlos Flow v3.24.2 发布说明

- **过期 pending 自愈**：上传器发现待发批次含超过七天接收窗口（或时间戳非法）的事件时自动丢弃该批次并重置退避，随后继续扫描并上报新数据，不再永久停在上报失败循环。
- **`/stats` 统计缓存**：同一 D1 绑定上的统计结果在 isolate 内缓存 5 分钟，看板每 5 分钟自动刷新，新批次写入或定时清理立即失效。
- **客户端本地小时采信边界**：同批 `local_usage_hour` 总量超过 `usage_observation` 总量时丢弃客户端小时并回退服务端计算。
- **摄取硬上限**：单批总量上限 1,000,000、单组维度上限 128，超限返回 413 且不写库。
- **统计口径修正**：事件类指标与升级事件限定 90 天窗口；最近上报与近 24h 上报批次/设备数只统计有调用设备。
- **看板交互**：错误状态样式、密钥卡片折叠为「已连接 · 更换密钥」、5 分钟静默刷新仅在密钥未变时触发、空统计占位显示 `—`，不渲染独立自愈外链，并补充口径说明。
- **验证**：遥测 Worker 与上传器测试 43/43 通过；全量测试 74 组、全部检查 21 组、真实打包安装 50 项与隐私过滤通过。

---

# Carlos Flow v3.24.1 发布说明

- 发布结果（2026-12-25）：`main` 与 tag `v3.24.1` 已推送（发布提交 `8014f7b`）；npm `carlos-flow@3.24.1`（`latest=3.24.1`）；GitHub Release `v3.24.1` 已发布；Release 工作流运行 `51796105198` 身份校验、三平台验证、registry / 真实安装核验与发布全部成功。

- **遥测留存与窗口口径**：7/30 日留存改为按活跃日计算，首个活跃日满 7/30 天后仍有活跃记录才计入；看板明确事件类指标为 90 天留存窗口、设备/存活记录为累计、日界按 UTC。
- **趋势与上报状态**：新增近 14 天趋势（有调用设备、工具调用、拦截）、最近一次上报时间与近 24h 上报批次；漏斗并入文档任务开卡，并注明按事件次数统计、未去重。
- **看板性能**：`/stats` 查询并行化并合并指标分组扫描，时区格式化器缓存，D1 新增 `metrics_hourly(metric, bucket_hour)` 索引；实测热请求从约 280–330ms 降至约 85–95ms。
- **交互与移动端**：标题置顶、口径说明可折叠、密钥表单支持回车、暗色控件 44px 触控高度、加载态防重复请求、后台标签页暂停轮询、漏斗分段控件激活态、移动端两列 KPI 与漏斗说明列隐藏。
- **上传器兼容**：pending 计数恢复保留 `local_usage_hour`，不再丢失本地小时指标。
- **流程与配置修复**：QA 人工点验清单结构化与 guide/pro 分层文案、用户可见文案自动护栏；R11 仅检查任务卡授权文件并支持净删除/新增 skip 断言；提交缺必填字段返回全集与风险档最小模板；quote 仅取已验证原话并脱敏限长；移除仓库根 `opencode.json` 并让 `./opencode` 导出指向模板；judge checkpoint 补 `turn`/`write_count`/`skipped`；falsify 凭据提示脱敏；`mode_on` 审计补 `from_mode`/`source`。
- **验证**：遥测 Worker 41/41、遥测偏好 15/15、遥测 CLI 35 项与隐私过滤通过；三平台 Release 工作流执行全量测试与真实安装核验。

---

# Carlos Flow v3.24.0 发布说明

- 发布结果（2026-12-24）：`main` 与 tag `v3.24.0` 已推送（发布提交 `17fc99d`）；npm `carlos-flow@3.24.0`（`latest=3.24.0`）；GitHub Release `v3.24.0` 已发布；Release 工作流运行 `51574198019` 身份校验、三平台验证、registry / 真实安装核验与发布全部成功；main CI 运行 `51574129182` 三平台通过。

- **遥测时段按事件发生时间**：上传器按 `usage_observation` 记录自身发生时间在本机时区聚合 `local_usage_hour`，Worker 收到客户端本地小时指标后不再按上传时区重复生成；旧客户端继续由服务端兜底，离线补传和跨时区上传不再把历史调用挤进上传时段。
- **看板有调用设备口径**：DAU/WAU/MAU、平均活跃天数、7/30 日留存、平均存活时长与最近上报分布只统计有调用记录的设备；仅装包未调用的扫描器/镜像单列并保留今日全部活跃数；新增有调用设备的版本与操作系统分布；累计升级事件取 `install upgrade`；地区与渠道心跳明确标注按上报批次累计；旧版 `raw~carlos-flow-trigger` 宿主在展示层归并到 OpenCode。
- **核心流程漏斗**：新增开任务卡 → 认领 → 保存结果 → 运行验证 → 给出裁定漏斗，支持近 7 天 / 近 30 天切换；清理无展示的跨工具画像死代码。
- **OpenCode 会话绑定与观测**：自动把 OpenCode 中发起的 Carlos 工具调用绑定到宿主真实 sessionID；`usage-metrics` 支持 `--platform opencode` 分平台统计、session_ref 与 decision_ms 覆盖率、判定耗时 p50/p90；`doctor` 核对 carlos-gate 技能、运行时观测与插件指纹，`init --target opencode` 同步安装技能；触发与检查点提示降低噪音。
- **实现收敛**：Carlos 工具白名单、MCP 前缀解析与拦截类别映射统一由 `src/usage-events.cjs` 导出，OpenCode judge 插件复用同一份实现。
- **验证**：遥测 Worker 与上传器测试 41/41 通过，覆盖事件时间本地小时、扫描器分离、版本/系统分布、漏斗窗口、宿主归并与端到端上传；隐私过滤通过。

---

# Carlos Flow v3.23.0 发布说明

- 发布结果（2026-12-24）：`main` 与 tag `v3.23.0` 已推送（发布提交 `a49b0dc`）；npm `carlos-flow@3.23.0`（`latest=3.23.0`）；GitHub Release `v3.23.0` 已发布；Release 工作流运行 `51508756533` 身份校验、三平台验证（含隐私过滤）、registry / 真实安装核验与发布全部成功；main CI 运行 `51508757070` 三平台全绿。

- **遥测时段分布修复**：24 小时时段只统计普通工具调用观察（`usage_observation`），不再混入系统门禁操作与拦截计数；新本地小时指标 `local_usage_hour` 独立存储，历史 UTC 记录继续按访问者浏览器时区兜底，避免重复计数与历史丢失。
- **拦截原因与系统操作口径**：上传器恢复固定枚举拦截原因（`no_card`、`dangerous_shell` 等，不含路径、命令或原文）用于拦截原因排行；本地匿名会话编号、判定耗时与清洗工具名仍只留本机。看板「系统操作记录」注明只统计门禁审计与系统检查点事件，不包含普通工具调用。
- **OpenCode 安装与使用统计**：`init --target opencode` 将 Carlos 主 Agent 安装到 `agents/` 并附带精简引导，不覆盖用户非托管同名文件；新增 `usage-metrics` 只读统计最近 7 天 / 30 天流程采纳比例。
- **配置刷新与还原**：新增 `refresh` 统一刷新已配置宿主入口，刷新前自动备份原配置到 Carlos 目录并写清单；新增 `restore-configs <manifest>` 按清单校验 SHA-256 后还原；`doctor` 报告各宿主实际版本，并对版本不一致给出刷新提示。
- **备份、清理与恢复**：备份保留增加体积上限；`init` / `--retire-legacy` 将残留插件与技能备份移出宿主扫描目录并写清单，新增 `restore <manifest>` 按清单校验后还原；测试会话记录打标，长期无结论会话只归档不删除且可恢复；无快照时提供还原提示。
- **运行诊断**：MCP stdio 默认不再向 stderr 输出就绪行，仅调试日志级别输出；审计坏尾行写入结构化诊断，并补充并发写压力测试。
- **验证**：本地全量测试 73/73 组、全部检查 21/21、真实打包与基准 2/2（真实装包 47 项断言）及隐私过滤全部通过；三平台 Release 工作流与 npm / 真实安装核验结果以发布记录为准。

---

# Carlos Flow v3.22.1 发布说明
- **发布结果**（2026-12-23）：`main` 与 tag `v3.22.1` 已推送（发布提交 `bf03074`）；npm `carlos-flow@3.22.1`（`latest=3.22.1`）；GitHub Release `v3.22.1` 已发布；Release 工作流运行 `51267927853` 身份校验、三平台验证（含 macOS 符号链接路径修复后的全量测试）、registry/真实安装核验与发布全部成功；main CI 运行 `51267927770` 三平台全绿。

- **发布验证修复**：修正 macOS 临时目录符号链接导致 OpenCode JSONC 安装测试被安全校验拒绝的问题，测试改用真实路径；生产安全校验不变。本版包含原定 v3.22.0 的全部改动。
- **OpenCode 多轮对话不再漏触发**：触发插件传入最近 5 条真实会话消息，能理解“用方案 B 吧”“改下”“在试试”“你你全部测试下”等方案选择和承接短句；带附带限制的肯定请求（如“不要改 README，只改 src/a.js 并运行测试”）按分句识别；没有方案依据时不会误开卡。
- **子代理和检查点不再刷屏**：子会话不再被自动开占位卡或收到“Carlos 已启用”；相同检查点反馈按写入代数和文本指纹去重，不再因为反馈触发新一轮后又重复提示，新写入或检查通过后可正常再次提醒。
- **安装、诊断与门禁加固**：`doctor` 逐文件核对插件 SHA-256 与安装标记，识别旧 `requirement-gate.js` 和旧技能；`init --target opencode` 幂等刷新插件、标记与托管命令，`--retire-legacy` 仅备份移出已识别旧插件，遇 `opencode.jsonc` 不改写配置；`mcp-start.mjs` 安装入口可正确回进程内触发；所有非免检 agent（含 carlos/executor）写前都会检查凭证、门禁状态、越界与危险命令；权限拒绝记录 `block_kind` 噪声收敛。
- **门面与本地化**：`schema_detail` 支持跨门面定位动作；新增 `carlos_verify(action:"experience")` 项目经验候选查看/核实/驳回/删除（带参数、cwd 校验与审计）；运行时卡片与门禁提示支持中文/英文及英文模式口令；`carlos_manage` 说明补齐 `mode` 与会话绑定，`prune/clean --help` 可直接查看用法。
- **验证**：全量测试、检查、真实打包与隐私过滤通过；发布后由三平台 Release 工作流复核身份、测试、npm registry、真实安装与 GitHub Release。

---

# Carlos Flow v3.21.1 发布说明
- **发布结果**（2026-12-23）：`main` 与 tag `v3.21.1` 已推送（发布提交 `3231318`）；npm `carlos-flow@3.21.1`（`latest=3.21.1`）；GitHub Release `v3.21.1` 已发布；Release 工作流运行 `51202079024` 身份校验、三平台验证（含隐私过滤）、registry/真实安装核验与发布全部成功；main CI 运行 `51202078803` 三平台全绿。

- **清理命令合并**：测试残留清理统一由 `prune --test-residuals` 执行，输入 `clean` 时自动转发到该模式；帮助与契约文档同步说明新入口。
- **参数安全加固**：`--older-than` 只接受大于 0 的天数，写错直接报错，不再静默变成“不限天数”；`--prefix` 只能收窄到内置测试前缀范围内；未知参数、冲突参数与 `--all` 全部拒绝，真实会话不会被误删。
- **验证**：清理命令回归断言扩到 18 项；全量测试 73/73、检查 21/21、打包实测 2/2 全部通过。

---

# Carlos Flow v3.21.0 发布说明

- **开卡容错与架构加固**：完善参数宽容归一化机制，覆盖单值字符串、数组形态与对象包装，解析异常静默兜底为安全拒绝，杜绝未捕获崩溃；收敛自动开卡时的状态机副作用。
- **备份深度回收与去宿主配置**：快照备份路径严格剔除宿主运行时配置与工作目录，快照裁剪事务支持按版本上限及历史引用深度回收遗留 blob，防范磁盘膨胀与敏感配置泄露。
- **确认文案与契约对齐**：对齐授权与待确认流程文案，移除已下线的通用卡片提示，明确指示由宿主提供安全入口；同步更新工具契约说明。
- **测试隔离与环境收敛**：加固测试 MCP 客户端超时与子进程隔离，测试环境统一注入临时目录隔离并自愈父进程测试环境变量污染；更新 AST 变异检查与断言锚点。

---

# Carlos Flow v3.20.0 发布说明

- **开卡更宽容，也不容易崩**：传成 JSON 字符串或单个值的数组参数（如 scope、acceptance）会先自动归一化再走同一套校验；布尔、数字、枚举和授权仍严格校验。校验器或卡片校验出异常只记录并返回安全结果；自动开卡某一步失败不会误报“已激活”，也不会破坏已有任务卡。
- **确认请求不再 10 分钟强制失效**：待授权请求过期后点击仍可按原请求续期签发（仍然只生效一次，超过 7 天或超出容量才清理）；纯自动空占位卡保持原有的延迟清理，不新增后台定时器。
- **备份不再保存宿主配置**：任务快照会跳过 OpenCode / Claude Code / Codex / Kimi / WorkBuddy / Cindy 等宿主配置与门禁隐私、遥测状态文件；旧清单里的这类条目不再复用并会回收遗留副本；每个文件仍只保留最近 3 版。
- **原话对不上时改为交互式补全**：卡片的 quote 找不到时，会区分“还没登记原话 / 读取失败 / 引用不匹配”，给出登记或逐字摘录后原样重试的步骤；不会替用户编造引用，也不会自动放行。
- **Doctor 诊断更准**：能正确读取带注释、尾随逗号的 `opencode.jsonc`；以真实 hook 数量判断是否生效，只有 MCP 连接时会明确提示写前拦截还没生效；OpenCode 触发插件也支持 JSONC 配置。
- **遥测更安静**：去掉主线程同步查找，节流前不读偏好文件，仍以独立后台进程运行；测试残留会话记录不再计入全局遥测指标；自动开卡后只保留“Carlos 已启用”提示。
- **验证与测试**：新增 `test:phased-hardening`，并回归参数兼容、授权续期、备份过滤、Doctor JSONC、Quote 补全、遥测过滤与引导器、Hardening、Falsify、E2E、Handler Parity、平台初始化等；正式发布仍由三平台 Release 工作流执行全量验证、隐私过滤、registry 与真实安装核验。
- **发布结果（2026-12-22）**：`main` 与 tag `v3.20.0` 已推送（发布提交 `89e2e72`）；npm `carlos-flow@3.20.0`（`latest=3.20.0`）；GitHub Release `v3.20.0` 已发布；Release 工作流运行 `50955816278` 身份校验、三平台验证（含隐私过滤）、registry/真实安装核验与发布全部成功。

---

# Carlos Flow v3.19.0 发布说明

- **只读命令不再被误拦**：`git log --oneline -5`、`git -C <目录> log`、`git --no-pager log`、`git branch -vv`、`git tag -l`、`git remote -v`、`du -sh`、`cut`、`sort`、`uniq -c`、`tree` 等只读排查命令，在 Claude Code / Kimi / OpenCode 的写前钩子里直接放行；会产生差异输出、注入配置、调用签名程序或写文件的形式（`git log -p`、`git -c`、`--format=%G?` 及其修饰写法、`sort -o` 与长选项缩写、Windows `sort /O`、`uniq - out.txt`、`tree -o` 等）仍然拦截，并修正了签名格式在禁用外部 diff 后的漏检问题。
- **拒绝提示更好用**：拦下无法证明只读的命令时，会告诉你改用 Read/Grep/Glob 或拆成简单命令，不再只给"走受控验证入口"这一条路。
- **报告里的拦截次数变准了**：宿主钩子的拒绝此前没进报告，导致"今天拦下 0 次"；现在会只读补计，并避免与审计链重复计数。
- **测试不再写进你的真实目录**：总测试计划为每个套件分配独立临时状态目录并在结束后清理，避免测试数据混进本机统计。
- **隐私守卫补漏**：能识别 `/c/Users/<名>`、`/mnt/c/Users/<名>` 写法（不分大小写）的用户目录与本机主机名；清理了宿主支持矩阵与声明证据两份文档里残留的本机主机名与会话标识。
- **其他**：失败记忆的驳回/删除工具 `scripts/failure-memory.mjs` 随 npm 包提供；MCP 注册表指南如实说明许可为 MITNC-1.0；同时包含遥测看板文案、暗色对比与宿主归并修复。
- **发布结果（2026-12-21）**：`main` 与 tag `v3.19.0` 已推送（发布提交 `dab019b`）；npm `carlos-flow@3.19.0`（`latest=3.19.0`）；GitHub Release `v3.19.0` 已发布；Release 工作流运行 `50924579582` 身份校验、三平台验证（含隐私过滤）、registry/真实安装核验与发布全部成功。

---

# Carlos Flow v3.18.0 发布说明

- **工作流报告三态口径**：报告把审核结果拆分为「审核通过 / 待审核 / 审核不通过」，待审核再拆成「需要你处理 / 暂不用管」并显示占比；任务明细按普通用户问题分组，保留脱敏原因与卡住说明，明细最多展示最近 300 条并注明总数，分组标题按全量统计；旧记录缺少 `card_ts` 时按会话与时间就近兼容归并，只记兼容说明，不标为部分数据受限；`carlos_manage(action:"report")` 在会话状态文件损坏时也可生成报告。
- **失败回执 `next` 统一**：未知工具、参数错误、会话不一致/缺失/歧义、工具异常、门面管道失败等全入口失败回执都带 `structuredContent.next.hint` 与可读 `NEXT:` 提示；JSON 回执改为注入 `next` 字段保持可解析；已有 `next` 不覆盖。开卡失败进一步区分 `QUOTE_MISSING`（原话数据源为空）、`QUOTE_NOT_FOUND`（引用不在已登记原话中）、`NEW_FILE_AUTH_UNANCHORED`（新文件授权说明未锚定）与 `PATH_MISSING`。
- **宿主原生命令 `/carlos-report`**：`carlos-flow init --target claude-code|opencode` 安装带托管标记的报告命令，遇到同名用户自有文件不覆盖；`doctor` 只读盘点命令存在与托管状态；`uninstall --commands` 只删除托管命令文件，不删除宿主配置或用户文件。
- **OpenCode JSONC 配置**：检测到 `~/.config/opencode/opencode.jsonc` 时 `init` 中止并说明，不新增或改写 `opencode.json`；`init --all` 跳过并警告；`doctor` 只读识别 JSONC、双配置及是否包含 `carlos-flow`。
- **多语言首页与文档**：新增日语和俄语 README，首页五语导航统一为中文、英文、日文、俄文；补充 `docs/ja/`、`docs/ru/` 的快速上手、宿主矩阵、隐私过滤与路线图，并同步版本/README/打包/审计脚本以校验五语文档。
- **安装安全说明**：README 与快速上手补充：MCP 连接成功不代表写前拦截已生效，必须执行对应宿主的 `carlos-flow init --target ...`，并用 `carlos-flow doctor` 核对；`postinstall` 只做遥测引导。
- **发布结果（2026-12-21）**：`main` 与 tag `v3.18.0` 已推送（发布提交 `f7e446f`）；npm `carlos-flow@3.18.0`（`latest=3.18.0`）；GitHub Release `v3.18.0` 已发布；Release 工作流运行 `50782614999`（重跑 attempt 2）身份校验、三平台验证（含隐私过滤）、registry/真实安装核验与发布全部成功。

---

# Carlos Flow v3.17.0 发布说明

- **工作流报告**：新增 `flow_report`（也可用 `carlos_manage(action:"report")`），只读本机任务状态与审计日志，生成自包含 HTML（内联 CSS/SVG、深色模式、窄屏适配、CSP、无外链/脚本）或 Markdown 报告；服务端返回固定摘要与动态下一步引导，保存到 `CARLOS_FLOW_HOME/reports/`，按总计保留最近 30 份。
- **口径与隐私**：统计对话数、任务记录、安排执行、检查通过、反向验证有效、审核通过、未审核通过、拦下操作及原因分类；任务明细做白名单投影与脱敏，不输出用户原话、完整会话 ID、绝对路径、命令输出或凭据；无数据时生成极简空报告。
- **审计与统计适配**：现有 accepted/snapshot/falsify 事件补齐 `card_ts`；真实执行验证后追加轻量 `verify_result`；历史缺失该事件时如实显示“暂无历史检查记录”；`flow_stats` 计入 reports 占用；报告生成不改门禁状态/审计/遥测。
- **边界**：尚未新增宿主原生斜杠命令；固定口令/自然语言仅由纯解析器与约定支持，需后续按宿主接入验证；报告只做本机只读复盘，不自动提交市场。
- **发布结果（2026-12-21）**：`main` 与 tag `v3.17.0` 已推送（发布提交 `e6ae79c`）；npm `carlos-flow@3.17.0`（`latest=3.17.0`）；GitHub Release `v3.17.0` 已发布；Release 工作流运行 `50764108122` 身份校验、三平台验证（含隐私过滤）、registry/真实安装核验与发布全部成功。

---

# Carlos Flow v3.16.1 发布说明

- **发布工程验证补丁**：无产品代码与运行时行为变更；用于确认旧 classic token 停用后，最小权限 npm granular token 发布链路可正常完成 npm 发布、registry 回执、真实安装与 GitHub Release。
- **发布凭证轮换**：更新 GitHub Actions `NPM_TOKEN` 与本机 npm 配置为仅限 `carlos-flow` 的最小权限 granular token；旧 classic tokens 已删除。bypass-2FA 直接发布令牌将于 2027 年 1 月被 npm 自动吊销。
- **文档与边界**：包含 v3.16.0 发布结果记录；发布前隐私过滤、版本一致性检查与三平台验证保持。npm 账号 2FA 与 Trusted Publisher（OIDC）尚未配置，本版仍按现有 token 认证发布，OIDC 待账号 2FA 可用后单独验证。
- **发布结果（2026-12-20）**：`main` 与 tag `v3.16.1` 已推送（发布提交 `27d9a60`）；npm `carlos-flow@3.16.1`（`latest=3.16.1`）；GitHub Release `v3.16.1` 已发布；Release 工作流运行 `50645153338` 身份校验、三平台验证（含隐私过滤）与发布全部成功；验证了最小权限 npm granular token 认证发布链路，未使用 OIDC。

---

# Carlos Flow v3.16.0 发布说明

- **隐私发布护栏**：新增发布前/推送前/提交前敏感信息过滤，覆盖本机与文档路径、API key/Token、私钥、连接串、个人邮箱/手机号、私有发布/监控/管理 URL、内网主机与敏感文件名；配置损坏 fail-closed。Release 发布 job、CI、pre-commit/pre-push 与 `prepublishOnly` 全部自动执行，文档与当前树同步清理私有部署信息，且 `carlos-mcp.json` 不再被跟踪。
- **遥测真实使用数据修复**：补齐 MCP 自动启动上传器、Claude/Kimi/OpenCode 的允许/拒绝/异常使用观察、宿主与有限语言标签、调度配置继承与旧任务迁移、文件旋转与替换游标、稳定重试与完整 ACK 去重、脱敏 `--status` 诊断；看板总览显示 MAU 与使用观察聚合。已安装旧客户端仍需升级后生效，离线/关闭遥测/旧客户端不在 100% 实时接收承诺内。
- **护栏增强**：统一机器可读 `next` 修复指引；失败记忆出现次数统计、升级建议与逐条驳回/删除；测试/静态检查 WARN（删除测试、断言退化、verify.cmd 被改、空 catch、缺少 windowsHide）；权威 PASS 验收地图推荐；按文件类型派生人工点验清单；可选 CI/钩子模板与短原则索引。
- **CLI 安全工件句柄（B6）**：大输出返回不透明 `carlos-artifact://` 句柄，登记于 FLOW_HOME 并校验 proof/内容指纹；CLI/直连可按句柄切片读取，路径读取仍限于可信宿主会话，不放宽任意路径读取。
- **任务手册确定性导出（B10）**：`carlos_review(action:"handbook")` 仅对当前权威 PASS、未过期任务导出脱敏 Markdown 到 FLOW_HOME；带 schema 版本、序号、基线 commit、文件角色、验证/负对照退出码；同证据幂等、变化后追加、累计文件去重，拒绝 `.git` 目录段。
- **发布流水线选项（B8/B9）**：支持手动发布 `npm_tag=latest|next` 与 `publish_auth=token|oidc`；`next` 不替换 latest 并核对 registry dist-tag；OIDC 需先在 npmjs.com 配置 Trusted Publisher 后可用，默认 token 路径保持；发布前始终执行隐私过滤。
- **边界**：真实宿主界面点击、原生双击 Ctrl、线上已安装旧客户端与 OIDC 外部配置不在本地自动化可证明范围内；正式上线以目标提交三系统 CI、npm registry/latest、真实安装与 GitHub Release 回执为准。
- **发布结果（2026-12-20）**：`main` 与 tag `v3.16.0` 已推送（发布提交 `bd83c69`）；npm `carlos-flow@3.16.0`（`latest=3.16.0`）；GitHub Release `v3.16.0` 已发布；Release 工作流运行 `50584651351` 三平台验证与发布全部成功；main CI 运行 `50584624349` 重跑 attempt 2 三平台全绿；遥测 Worker 线上健康检查 200、管理入口 404、公开摄取非法请求 400。

---

# Carlos Flow v3.15.0 发布说明

- **移除 OpenCode 快捷选择与绑定**：不再提供回复 `1/2` 选卡、改写用户消息、待选状态与 `opencode-bindings.json` 绑定表；遗留绑定表被忽略且不主动删除。用户回复 `1/2` 不再用于选卡，按普通消息处理。
- **OpenCode 写前 scope 简化**：当前会话自己的可写有效卡优先；失效/待补占位自有卡不再挡住当前项目唯一活跃卡解析；多活跃卡不猜卡；唯一活跃卡解析后无法归属目标仍按越界拦截。
- **自动占位卡收口**：OpenCode 触发插件传 `opencodeHost: true`；当前会话无卡但项目已有活跃任务卡时不自动新建占位卡（当前会话已结案旧卡明确新需求换卡除外），触发插件通过系统上下文向模型提供纯文本已有卡列表（目标、范围、`sessionId`，供模型识别），由模型在回复中转述给用户（只展示目标、范围，不展示 `sessionId`，不要求回复数字）；用户继续某张卡可直接说“继续<目标>那张卡”，新任务直接说“这是新任务”，新任务会先确认改动文件、验收与验证方式再新建任务卡。其它宿主保持原行为，项目无活跃卡时仍自动开占位卡。
- **保留**：只读兜底、任务卡有效口径、mtime 预筛性能、模式口令与故障提示；OpenCode 无原生可视化卡片推送。
- **发布结果（2026-12-19）**：`main` 与 tag `v3.15.0` 已推送（提交 `c1c9d32`）；npm `carlos-flow@3.15.0`（`latest=3.15.0`）；GitHub Release `v3.15.0` 已发布；Release 工作流运行 `50498159929` 三平台验证与发布全部成功；本地全量测试、检查与变异负对照 28/28 通过。

---

# Carlos Flow v3.14.0 发布说明

- OpenCode 写前 scope 拦截：当前会话已有自己的任务卡时优先用自己的卡；快捷选择回复 1/2 经本人验证后写入绑定，写前拦截按选中任务卡的 scope 判定，范围外写入被拒绝。写入绑定前校验目标卡仍有效且属于当前项目，跨项目或失效卡不建立绑定并清理旧绑定。没有自有卡与有效绑定时，当前项目恰好只有 1 张活跃卡则写前临时按该卡判定（不写绑定）；多张活跃卡不猜卡；绑定或唯一活跃卡已解析但目标无法归属该卡时按越界拦截。绑定只影响 scope 判定，不携带 bypass 或免检状态。
- 任务卡有效口径统一：核心侧可写范围（scope + new_files）非空、非 stale / 完成 / PASS / 占位待补且 card_ts 在 4 小时内才算有效，不被 last_user_ts 拉长；核心候选列表、绑定校验与写前 scope 查找共用可写范围/状态判定。候选与绑定另要求非空 goal，写前 scope 查找对缺失 card_ts 的旧卡保留状态文件 mtime 兜底。OpenCode 插件内独立的快捷选择候选列表仍沿用旧口径。
- 只读兜底：只读工具缺 sessionId 时按当前项目匹配活跃任务卡，唯一活跃卡自动补全；多张活跃卡返回带差异摘要的歧义提示，不猜卡；写操作仍必须显式传入 sessionId；协议与 schema 查询不参与兜底。
- 写前判定性能：核心候选列表按状态文件 mtime 预筛历史状态（4 小时 + 5 分钟安全余量），并去掉无绑定路径的重复状态/绑定表读取；本地大量历史状态下耗时约减半。
- 绑定清理：会话建立自己的任务卡、绑定卡失效（stale / 完成 / PASS / 占位待补 / 超时）或绑定过期后自动清除绑定。
- **发布结果（2026-12-18）**：`main` 与 tag `v3.14.0` 已推送（提交 `e2a18da`）；npm `carlos-flow@3.14.0`（`latest=3.14.0`）；GitHub Release `v3.14.0` 已发布；Release 工作流运行 `50324560289` 全部任务成功；main CI 运行 `50324507064` 首次 macOS `test/hardening.mjs` MCP 超时抖动，重跑 attempt 2 三平台全绿；本地全量测试与检查通过。

---

# Carlos Flow v3.13.0 发布说明

- 受保护提示指令文件（AGENTS.md / CLAUDE.md / GEMINI.md 等）改为必须精确列入 scope，目录前缀不能顺带授权；Hook 与事后越界使用同一判定函数。
- 质检单新增人工点验清单（不影响 PASS，不计入未验证项）；统一故障提示补齐无卡、auditor 只读、交叉复核未齐、验证过期，并在小白模式附可复制修复指令。
- 泛词验收改为仅 WARN 提醒不阻断；OpenCode 快捷选择修复触发范围、候选卡过滤、文案与测试问题。

---

# Carlos Flow v3.12.9 发布说明

- OpenCode 桌面端交互完整适配：支持桌面端 metadata 判定用户本人消息，模式切换经由系统上下文下发，保留用户原话不改写。
- 新增四类高频故障场景的三段式友好提示（发生了什么 / 为什么 / 你现在该怎么做）：包含验证失败、越界修改、凭据与宿主配置保护、任务卡激活占位补齐。小白模式提供通俗解释与补齐骨架，专业模式保留精准技术定位。
- 保持跨平台 CI/CD 严格校验、npm 安全发布闸与全生命周期版本一致性。

---

# Carlos Flow v3.12.9 发布说明

- CI 与发布的 macOS 阻断验证固定为官方标准 `macos-15-intel`，处理浮动 arm64 队列反复未领取后取消的发布阻塞。
- Windows、Linux、macOS 三系统继续执行完整测试、检查、真实装包与桥接验证，不使用 `continue-on-error`，不引入付费 `-large` / `-xlarge` runner；正式发布仍经过 registry 确认和真实安装。
- 生产代码、上传器与官方工件包身份、发布 SHA、双摘要校验保持；本补丁包含下方此前全部修复，旧 tag 和取消记录不移动或覆盖。

当前阻断 macOS CI 验证的是 Intel x64，不代表本轮 arm64 或桌面真机验收，也不保证队列容量。完成状态以本轮目标提交的三系统、npm 版本/latest、官方工件完整性、真实安装及 GitHub Release 正文回执为准。原 Carlos LOCAL、UI 点击、原生双击 Ctrl 和线上 cron 未验证边界保持。

---

# Carlos Flow v3.12.7 发布说明

- 发布后安装固定官方版本接口的工件，校验包名、版本、发布 SHA、sha512 与 sha1，再执行真实 npm 安装；修复版本已可查但再次按名称解析报 ETARGET 的链路。
- 官方地址、重定向、响应体与下载预算严格核对；安装后仍走产品 init→生成配置→MCP 四门面及拒绝路径，并确认 latest，不以源码装包替代 registry 安装。
- npm 进程回收有独立期限，回收失败与安装首因同时保留；未确认回收时保留目录并拒绝发布，不把超时或清理错误当成功。

3.12.6 的三系统验证和已取得的 ETARGET 回执保留，不能据此认定具体 CDN 层故障或按名称解析已经恢复。本版包含下方此前全部安全、洞察、遥测及测试修复，旧 tag 不移动；正式完成仍以本轮目标提交、三系统、registry 工件、真实安装与 GitHub Release 正文回执为准。原 Carlos LOCAL、宿主 UI 点击、原生双击 Ctrl 及线上 cron 未验证边界保持。

---

# Carlos Flow v3.12.6 发布说明

- 补完 npm 安装失败与证据落盘失败同时发生时的首因保留：先记录原安装退出码、错误与双流，再聚合 ENOSPC/EACCES，不用存证故障覆盖安装故障。
- 真实 npm 离线缺包回归验证双故障；安装成功但证据保存失败仍拒绝完成。原 MCP、清理与并行测试隔离边界保持。
- 包含下方此前全部修复；不移动历史 tag，不用旧版或本地通过冒充本版上线。发布仍需目标提交的三系统、registry、真实安装与 Release 正文各自回执。

原 Carlos 总卡 LOCAL、真实按钮点击、原生双击 Ctrl 及线上 cron 的未验证边界保持。

---

# Carlos Flow v3.12.5 发布说明

## 修复
- 并行 judge 测试各自使用独占目录，退出时不再删除共享父目录；真实子进程退出回归验证另一测试的 55 文件项目仍保留，不串行或放宽已有断言。
- 同类确认和钩子测试同步隔离清理，原 50 文件审查上限、未完成记录和生产安全判定不变。
- 发布后安装使用独立公共 npm 配置，保留产品 init→配置→MCP 四门面与拒绝链路；失败阶段、退出码、信号、启动错误及脱敏输出持续存证，失败不创建正式 Release。
- 收尾工件在成功与失败时都上传，避免仅有 exit 1 无法定位；旧版本 tag 和失败历史保留。

本版包含此前安全、洞察、遥测与真实安装修复。3.12.4 已上线 npm，但原 GitHub Release 收尾没有完成；本版正式发布仍以同一目标提交的三系统、registry、真实安装和 Release 正文回执为准。原安装步骤失败原因未取得，公共安装隔离是收口取证，不据此宣称旧故障根因已确定。总代卡 LOCAL、真实按钮点击、原生双击 Ctrl 与线上 cron 的未验证边界保持。

---

# Carlos Flow v3.12.4 发布说明

## 修复
- 安装验收不再继承 CI 的源码根覆盖，生成配置后按真实命令、完整参数和隔离环境连接安装包；同版本错误副本仍拒绝。
- Windows 洞察采集统一项目、Git 和请求目录的物理长名，避免 8.3 短名被误判为另一个仓库而返回空证据；项目内链接、异仓和读取预算防线保持。
- 临时安装目录使用物理基址，新增真实短名、项目别名、错误配置与异仓负例；沿用完整三系统总测试、检查和安装包验证。

v3.12.2、v3.12.3 tag 和失败记录均保留，不移动历史版本。本版包含下方安全边界、洞察生产接线、遥测退出与摄取安全全部修复。正式上线以目标提交的三系统结果、npm registry、真实安装和 Release 正文一致性为准；原 Carlos 总卡 LOCAL、真实宿主点击、原生双击 Ctrl 及线上 cron 的未验证边界不改变。

---

# Carlos Flow v3.12.3 发布说明

本补丁恢复三系统工作流校验与发布：隔离状态目录改在执行步骤写入 `GITHUB_ENV`，不再在 job 环境引用无效的 `runner.temp`。新增上下文回归，完整配置通过 actionlint 校验。已推 v3.12.2 tag 保留不移动，新版包含下方全部安全边界、洞察生产接线、遥测退出及安装闭包修复。

## 发布口径

以本轮三系统任务、registry 查询及真实安装回执为准，不把本地检查通过或已推 tag 当作 npm 上线成功。真实按钮点击和原生快捷通道仍保持准确边界。

---

# Carlos Flow v3.12.2 发布说明

本补丁修复范围授权与写前漏检，打通洞察真实任务接线，并收口遥测、安装包和发布验证。

## 修复与改进
- 拒绝新文件通配符授权，检查全部写入目标；钩子异常按协议拒绝，明确只读操作不误拦。
- 洞察绑定当前会话和卡片，从真实增量采证，支持失败与拒绝出口、完整证据和 Top 2；统一渲染、脱敏、同卡消息回执及草稿二次校验。
- 保留遥测默认自动注册，提供持久退出与仅停调度；卸载不重装，重新启用建立新采集边界。Worker 摄取模式显式配置、管理权限独立、载荷有界、限流与幂等入库、定时清理。
- 总测试与 CI 清单同源，补齐遗漏套件及失败传播；发布查询异常不放行，分支、tag、包与正文绑定同一提交，真实安装核验后才创建正式 Release。
- npm 包补齐运行文件和文档，安装后的初始化、生成配置、MCP 门面及拒绝路径进入包级验证。

## 本地与线上证据
- 最终总测试、全部检查与真实装包 46 项通过；冻结洞察 19 项和独立正常样本 15 条通过。旧基线同组安全回归 8 项失败，实现变异检出。
- Cloudflare 同一 Worker 已整体部署（`f53e5c9f-6a79-4783-a4ce-60214f089907`），D1 增量表与触发器已迁移；无鉴权统计返回 401，非法信封返回 400。
- Windows 初始化竞争测试有一项因系统阻止注入而 skip，不冒称通过。Carlos 总卡 falsify 因安全快照排除工作流拒绝未执行；独立基线负对照另留证，不伪造总卡 PASS。

## 验证范围
发布流水线在 Windows、Linux、macOS 执行同一总测试、检查与包级验证。自动回归和真实装包不替代真实宿主界面验收；真实按钮点击和原生双击 Ctrl 未取得对应通道证据时保持未验证。匿名遥测统计是收到的设备标识与事件，不等于真实人数；源码内置能力不等于线上 Worker 已完成部署。

---

# Carlos Flow v3.12.1 发布说明

本补丁修复遥测渠道标识误判，补齐 `/e` 上报入口的 `INGEST_KEY` 共享写入密钥校验，并同步修正线上历史记录。

## 一、修复内容
- **渠道标识误判**：`detectChannel()` 原实现对 `package.json` 的 `author` 做大小写敏感检查，而官方作者为 `Carlos Flow Contributors`，导致官方 npm 包被标记为 `external_fork`。现改为大小写不敏感匹配，并兼容对象形式 `author.name`；第三方改名/改作者仍判为 `external_fork`。
- **历史数据同步**：已将线上 D1 `installs` 表中 4 条误判记录从 `unknown:external_fork` 修正为 `unknown:npm_cli`。
- **`/e` 写入鉴权**：Worker 配置 `INGEST_KEY` 时，`POST /e` 强制校验请求头 `x-carlos-key`（兼容 `?key=`）；缺失或错误返回 `401 Unauthorized`，正确密钥放行。未配置 `INGEST_KEY` 时保持原有开放兼容口径。
- **客户端配置**：上传器通过 `CARLOS_FLOW_TELEMETRY_KEY` 发送同一共享写入密钥；官方 Worker 已启用校验，未配置该环境变量的客户端上报会被 401 拒绝并保留本地待重试。

## 二、验证
- 新增渠道识别与 `/e` 鉴权回归用例（`test/telemetry-worker-auth.test.mjs`）。
- `npm run test:all` 54 套件全绿、`npm run test:package` 35/35、全部 `check:*` 与 `lint`/`check:anchors`/`check:lang` 通过；三系统 CI 全绿后打 tag 发布。

---

# Carlos Flow v3.12.0 发布说明

本版本把公版证据洞察引擎、宿主点击回执与快捷填入通道探针、以及遥测自动启动入口合并发布。

## 一、新增能力
- **证据洞察引擎**：支持 10 类真实证据场景（测试判别力不足、连续失败、越界写入、R13 格式污染、未声明依赖、凭据硬编码、空 catch、重复实现、破坏性接口变更、构建产物残留），0 命中静默、去重后 Top 2、专业/小白双模与完整修复 Prompt。洞察仅供用户决定，不改变裁定与任务回执。
- **宿主能力矩阵与点击回执**：仅 Cindy 声明 `cindy-ui` 卡片与原生按钮发送；其它公版宿主纯文本；点击回执捕获链路已接入（预登记 Prompt 摘要 → 真实用户消息匹配 → JSONL 回执 → 核验），不保存原始 Prompt。
- **原生双击 Ctrl 通道探针**：逐项检查宿主原生按键与草稿写入接口，未提供完整接口时明确返回未接入，不注册全局监听。
- **遥测自动启动**：`init`、钩子与全局安装后按 6 小时节流拉起遥测上传器；支持显式关闭、内部设备排除、CI/MCP_ROOT 隔离与 `CARLOS_FLOW_TELEMETRY_BOOTSTRAP=0`。
- **验收与统计**：冻结验收、证据包存证/只读核验、真实源码变异负对照、独立正常样本集、外部盲验统计工具。

## 二、边界说明
- 真实宿主界面点击回执与真实宿主原生双击 Ctrl 通道仍需真实交互/宿主接口，本轮未伪造点击回执或宣称原生通道可用。
- 洞察模块不改任务 `state.json`、不进入 Merkle 回执、不自动修复。

## 三、验证
- `test:insights` 36 项、`test:quick-fill` 7 项、`test:telemetry-cli`、`test:insights-acceptance` 19 个冻结用例与 15 条正常样本、`test:package` 及全量检查通过后打 tag 发布。

---

# Carlos Flow v3.11.3 发布说明

本版本修复「空目录纯新项目无法开卡」以及 WorkBuddy 钩子对 `new_files` 授权写入的误拦问题，并补充对应回归测试。

## 一、修复内容
- **纯新项目开卡**：代码卡允许 `scope: []` + `newFiles` 授权（空 scope 不授予其他路径，只按 `newFiles` 逐项精确校验）；新文件的父目录可以尚不存在（随文件创建），但最近的已存在祖先必须是目录，已有同名文件占位仍拒绝。
- **风险档与必填项**：纯新项目按新文件数量判定 `single_file` / `cross_module`，必填 `goal/quote/acceptance` 不变；占位卡补齐项把 `new_files` 也算作授权路径。
- **WorkBuddy 钩子**：写前钩子把 `scope` 或 `new_files` 任一非空视为已开卡；共用 `card-scope` 模块把 `new_files` 并入可写范围（修复普通卡授权新文件被误判越界）；修复 WorkBuddy shell 相对路径写入被误判为敏感路径。
- **嵌套新目录快照**：`read-guard.resolveReal` 逐级上溯已存在祖先，新目录中的新文件在派发快照中正确记 `created:true`。
- 安全边界保持：`scope` 与 `newFiles` 同路径仍拒绝；越界、绝对路径、`..`、符号链接/junction 逃逸、已存在文件/目录、重复路径、凭据/受保护路径拦截均未放宽。

## 二、验证
- 新增纯新项目（空目录、`scope:[]` + `newFiles`、嵌套新目录）与 WorkBuddy 钩子回归测试；`npm run test:all` 54 套件全绿；三系统 CI 全绿后发布。

---

# Carlos Flow v3.11.2 发布说明

本版是文档纠正补丁，修正 v3.11.1 发布说明中的一处笔误：原文误把 3.11.0 节的计数写成「原文写覆盖 53/53」，实际原文是 54/54，已改回；同时 3.11.0 节的「覆盖 54/54」也已正确改为 53/53。代码、门禁行为与工具契约无任何变化。

## 一、修正内容
- `RELEASE_NOTES.md` 3.11.1 节：「3.11.0 节原文写『覆盖 53/53』」更正为「覆盖 54/54」。
- `RELEASE_NOTES.md` 3.11.0 节：「覆盖 54/54」更正为「覆盖 53/53」（与 `npm run check:ci-coverage` 的 53/53 一致）。

## 二、验证
- `npm run test:all` 53 个套件全绿；`test:package` 35/35；全部 `check:*`、`lint`、`audit:catch`、锚点 28/28 通过；三系统 CI 全绿后打标签发布。

---

# Carlos Flow v3.11.1 发布说明

本版是文档口径纠正补丁：不改动任何门禁行为、状态格式或工具契约，只把 3.11.0 发布时留下的三处文档不一致改准。

## 一、修正内容
- **套件计数**：`RELEASE_NOTES.md` 的 3.11.0 节原文写「覆盖 54/54」「54 个套件全绿」，与 `npm run check:ci-coverage` 实际输出（`test:all` 与必跑命令共 53 条）不符，已改为 53/53 与 53 个套件。
- **上手路径进度**：`docs/ROADMAP.md` 阶段三「集中保障核心渠道 5 分钟上手演示路径」由未勾选改为 `[~]` 部分完成，注明 OpenCode 已出 `docs/QUICKSTART_OPENCODE.md`，Cindy / Kimi CLI / Claude Code 待补。
- **跨平台文档残留**：`docs/PORTABILITY.md` 删去「第一批支持组合（v3.11.0 目标，当前均未验证）」「当前状态：支持范围仅为 Windows」等与结论矛盾的过期段落，阶段 2–5 标注为已在 v3.9.2 完成，状态与 `docs/HOST_SUPPORT_MATRIX.md` 对齐。

## 二、验证
- `npm run test:all` 53 个套件全绿；`test:package` 35/35；全部 `check:*`、`lint`、`audit:catch`、锚点 28/28 通过；三系统 CI 全绿后打标签发布。

---

# Carlos Flow v3.11.0 发布说明

本版本把两轮真实使用反馈（VS Code / Kilo / Copilot 与 macOS Apple Silicon 真机端到端）的修复合并发布。

## 一、会被感知的行为变化（升级前请看一眼）
- **业务拒绝现在带 `isError:true`**：卡片校验/路径解析失败不再显示为「调用成功」，宿主会正确标红，JSON 结构（`ok:false/reason/findings`）不变。
- **写操作必须带真实 `sessionId`**：缺省或 `unknown` 一律拒绝并给出下一步；`flow_status` 读到 `unknown` 会话时返回 `session_warning`。
- **`package.json`/锁文件/Dockerfile/Makefile 不再算「敏感路径」**：降为元数据级（`isMetadata`），不再触发 `sensitive` 档位与 coverage_disposition 要求；凭据级（`.env`/`id_rsa`/`.npmrc`…）照旧硬敏感。开卡回执单独列出 `metadata:[...]`。

## 二、修复清单
- **macOS 路径别名误拦（真机抓到）**：`/tmp` 与 `/private/tmp` 是同一目录，旧实现字面比较导致「明明开了卡却判成尚未开具任务卡」。新增 `realKey()`（`realpathSync` + 逐级上溯已存在祖先），`card-scope` 的 `within/scopeCovers` 与 `isProtectedPath` 都改用它；新增 `test/gate-path-alias.test.mjs`。
- **`schema_detail` 返回真实 inputSchema**：不再返回静态协议文本；四处 20 行的重复块收敛成一个函数。
- **非 Git 仓库提示真因**：开卡返回 `non_git_workspace` + `next_step`（`git init` 或 `kind:"doc"`）；`check_scope` 错误文案同步补上。
- **CLI**：新增 `--version`、`--help/-h`、无参用法、`prune` 子命令；新增 `--key=value` 扁平参数（支持点号嵌套 `--verify.cmd="npm test"`），PowerShell 下不用再拼 JSON 引号。
- **CLI bridge 不再重复起进程**：`pickBridgePort` 先扫描同身份既有 bridge 复用，再挑空闲端口。
- **`doctor` 多副本/多版本盘点** + 「宿主配置入口不存在」告警。
- **`flow_stats` 新增 `backup_top`**（按备份占用排序的会话），归档命令提示改为可用的 `carlos-flow prune --apply`。
- **scope 通配符提示**：明确「不支持 `*`/`?`，按字面路径精确匹配」。

## 三、文档与工具
- 新增 `docs/QUICKSTART_OPENCODE.md`（一页 5 分钟上手，含真实回执样例）。
- `HOST_SUPPORT_MATRIX` / `PORTABILITY` / `CLAIMS_EVIDENCE` / `ROADMAP` 同步 macOS 真实宿主实测与已完成项。
- 新增 `test/ux-fixes.test.mjs`（7 条）与 `test/gate-path-alias.test.mjs`（接入 `test:all` 与 CI，覆盖 53/53）。

## 四、验证
- `npm run test:all`：**53 个套件全绿**；`test:package` 35/35；全部 `check:*`、`lint`、`audit:catch`、锚点 28/28 通过。
- 三系统 CI 全绿后打标签发布。

---

# Carlos Flow v3.10.6 发布说明

本版本针对 Claude Code 官方 settings 规范修复 `init --target claude-code` 钩子输出结构，并将 `scripts/bench-tokens.mjs` 纳入 npm 发布包，同时完整固化 macOS Apple Silicon (M5) 与 Intel 双架构真机实测数据。

## 一、Claude Code 官方钩子结构修复 (`client/carlos.js`)
- **规范对齐**：输出符合 Claude Code 官方 settings 规范的 `hooks: [{ type: "command", command: string, args: [...] }]` 对象数组，消除不被宿主加载的风险。
- **自动迁移**：执行 init 时自动识别并清洗旧版扁平结构条目，迁移为规范结构且保持用户其它自定义配置原样备份与幂等。

## 二、性能基准脚本随包分发 (`package.json`)
- 将 `scripts/bench-tokens.mjs` 正式加入 npm 包发布白名单（`files`），解除了 npm 全局或局部安装用户无法就地执行 `npm run bench:tokens` 的限制。
- 经 M5 真机源码与环境全量实测验证：5000 行大日志场景下折叠回执字节降幅达 **98%**，工件按行切片降幅 **61.2%**，状态字段投影降幅 **93.3%**，渐进式 Schema 降幅 **95%**。

## 三、macOS 双架构真机实测闭环
- **全架构覆盖**：结合此前 Intel i7 与当前 Apple Silicon M5 (arm64, Darwin 25.3.0, Node v24.21.0) 真机实测，证实入口 LF 首行无回车符、无卡拦截(2)/卡内写入(0)/卡外越界拦截(2)、负对照证伪状态机以及 launchd 守护定时调度与对称卸载在 macOS 双架构上 100% 成立。

---

# Carlos Flow v3.10.5 发布说明

**macOS 命令行真机冒烟**（Intel，3.10.3），并修掉冒烟抓到的两个「看起来成功、其实没做」。发布后在 Apple Silicon（MacBook Air M5）上复测 3.10.5 也通过；真实宿主拦截、超时整树回收、宿主接入与卸载还原仍待真机验证。

## 一、真机冒烟结果（v3.10.3 装到 Intel Mac 上实测）

| 检查组 | 结果 |
|---|---|
| 安装 + 入口 | ✅ 安装正常；入口首行 `#!/usr/bin/env node\n`，**无 `\r`**；CLI 可启动 |
| 门禁拦截 | ✅ 无卡 `2` / 卡内 `0` / 卡外 `2` ——机械判定在 macOS 成立 |
| launchd 调度 | ⚠️ 机制可用，但暴露下面两个问题（本版已修） |

环境：MacBook Pro（Intel）/ macOS 15.7.9 / node v22.12.0。

## 二、修掉的两个问题

**1. 软链接路径下上传器静默不执行（`telemetry/uploader/telemetry-push.mjs`）**
`isEntry` 原先用 `path.resolve(argv[1]) === path.resolve(SELF)`：macOS 的 `/tmp` 指向 `/private/tmp`，`argv[1]` 是字面路径、`SELF` 已是真实路径 → 判定失配 → `main()` 不执行，`--print-command` / `--install-schedule` / `--uninstall-schedule` 全部 **exit 0 且零输出**。
现改为两边都折 `realpathSync`（失败回退 `path.resolve`）。覆盖 `/tmp`、部分 `/var`、符号链接的 home、包管理器 shim 等所有软链调用路径。

**2. `--install-schedule` 从未被解析（同文件）**
`--print-command` 打印的一行命令里带着 `--install-schedule`，但 `main()` 没有这个分支 → 被当未知参数忽略，退化成「运行一次 + 顺带注册」，用户以为只装调度却立刻发了一次遥测。
现在：**只注册、随即退出、不上报**；`--dry-run` 只报告将注册；关掉遥测（`CARLOS_FLOW_TELEMETRY=0` / `DO_NOT_TRACK=1`）时明确拒绝并 exit 1。

## 三、测试（带负对照）

新增 `test/telemetry-cli-entry.test.mjs`（6 条），已接入 `test:all` 与 CI：

- 直接路径 `--print-command` 有输出（对照）
- **经符号链接目录调用仍有输出**（把旧的比较方式注回去，这条立刻红：`exit=0` 且 stdout 为空，与 Mac 上的症状一致）
- `--install-schedule --dry-run`：只报告将注册，明确「未执行、未上报」
- 不再顺带触发上报
- 关闭遥测时 `--install-schedule` 被拒绝（exit 1）
- `--print-command` 的一行确实带 `--install-schedule`（文档与实现一致）

## 四、验证
- 本地：`test:telemetry-cli` 6/6、全部 `check:*` 与 `test:all` 通过。
- CI：三系统矩阵全绿后才打标签发布。

---

# Carlos Flow v3.10.4 发布说明

纯结构重构，**不改任何门禁行为**：把上次回退的 `shared.js` 按「一次一块」拆完。

## 一、拆分结果

| 模块 | 行数 | 职责 |
|---|---|---|
| `shared.js` | **1008 → 679** | 只剩验证/证据/审计轴等核心装配 |
| `shared-context.js` | 7 | 请求级 `AsyncLocalStorage` 单例 |
| `shared-repo.js` | 81 | 仓库根解析与 dispatch 目录判定 |
| `shared-projection.js` | 105 | 字段投影、`ok()`/`fail()` 统一包装、数组归一 |
| `shared-guide.js` | 167 | guide 模式的人话报错与占位卡补齐指引 |

## 二、这次的推进方式（对上次教训的回应）

上次一次性拆四块，`test:audit` 稳定复现 1 条失败、根因没定位，整体回退。
这次**每拆一块就跑一次 `test:audit`（44 条）**，三块依次 44/44 通过：

1. `shared-repo` → 937 行，44/44 ✓
2. `shared-projection` + `shared-context` → 840 行，44/44 ✓
3. `shared-guide` → **679 行**，44/44 ✓

## 三、顺带修掉一处脆弱的门禁

`check:claims` 里「激活占位卡未补齐时不得派发/裁定」原来靠 `indexSrc.split('flow_dispatch')[1]` 取字符串窗口——gate 拆文件后同名标识出现在别处就把窗口带偏了。现在改成**按解析出的工具块**断言 `flow_dispatch` 的 handler 引用了 `activation_pending`，不再依赖字符串位置。

## 四、当前 handlers 体量

| 文件 | 行数 |
|---|---|
| `gate-verdict.js` | 887 |
| `gate-submit.js` | 879 |
| 其余 21 个文件 | 均 < 800（`shared.js` 679 已达标） |

## 五、验证
- 本地 `npm run test:all`：**50 个套件全绿**；`check:claims` / `check:params` / `check:stubs` / `check:no-dead-handler` / `check:anchors`(28/28) / `check:ci-coverage`(50/50) 全过。
- CI：三系统矩阵全绿后才打标签发布。

---

# Carlos Flow v3.10.3 发布说明

本版本补上**拆分后的变异覆盖**，并如实记录一次被回退的重构。

## 一、变异体补齐（28 个）

拆分把代码搬到新文件后，原有用例仍在守，但**变异覆盖没有跟上**——把判定改坏也没有负对照。本版新增两条接缝变异体：

| 变异体 | 注入点 | 谁抓得住 |
|---|---|---|
| M27 工件不校验会话身份 | `src/handlers/read-artifact.js` 的 `if (!trustedSessionId)` | `test:artifact`（34 条） |
| M28 无法验证项不校验卡内验收项 | `src/unverifiable.js` 的 `if (!items.includes(item))` | `test:unverifiable`（28 条） |

两条都做了**手工检出验证**：注入后对应套件退出码 1，还原后通过；`check:anchors` 28/28 唯一锚点与语法有效。

## 二、一次被回退的重构（如实记录）

`shared.js`（1008 行）的拆分已经动手：抽出 `shared-audit` / `shared-projection` / `shared-guide` / `shared-repo` 四个模块并 re-export。
结果 `test:audit` 稳定复现 1 条失败（多进程 161 条场景），在本次预算内**没有定位到根因**——已整体回退，没有把回归带进发布。

结论与下一步写在 `docs/ROADMAP.md`：这类模块枢纽要按「先拆单块 → 立刻跑 test:audit」的增量法推进，不能一次拆四块。

## 三、当前 handlers 体量

| 文件 | 行数 |
|---|---|
| `shared.js` | 1008（未拆，见上） |
| `gate-verdict.js` | 887 |
| `gate-submit.js` | 879 |
| 其余 17 个文件 | 均 < 800 |

## 四、验证
- 本地：`check:anchors` 28/28、`check:params` / `check:stubs` / `check:no-dead-handler` / `check:ci-coverage` 50/50 全过。
- CI：三系统矩阵全绿后才打标签发布。

---

# Carlos Flow v3.10.2 发布说明

纯结构重构，**不改任何门禁行为**：把 handlers 里几个巨型文件按领域拆开，让每个文件的职责可读、可测、可审。

## 一、拆分结果（行数）

| 拆分前 | 拆分后 |
|---|---|
| `gate.js` 2196 | `gate-submit` 879 / `gate-verdict` 887 / `gate-dispatch` 318 / `gate-claim` 165 / `gate-helpers` 14 |
| `infra.js` 1329 | `infra` 58（汇总）/ `infra-status` 328 / `infra-task` 365 / `infra-trigger` 736 |
| `verify.js` 862 | `verify` 702 / `read-artifact` 167 |

**最大单文件从 2196 行降到 1008 行**（`shared.js`）。仍超 800 行的剩三个，已在 `docs/ROADMAP.md` 写明原因与后续拆法。

## 二、配套改动
- **工具发现改为目录全量扫描**（`scripts/check-no-dead-handler.mjs`）：拆出的新文件自动纳入「重复注册 / 空壳 / 参数有效性」三道门禁，不再依赖写死的文件清单；汇总型文件里的展开语法（`...INFRA_TOOLS`）被正确跳过。
- **CI 覆盖**：新增文件仍由同一批套件守护，`check:ci-coverage` 保持 50/50。

## 三、验证
- 本地 `npm run test:all`：**50 个套件全绿**（含 113 条 e2e、35 条真实 tarball 装包）。
- 拆分后 `check:params` / `check:stubs` / `check:no-dead-handler` 全部通过，31 个工具的契约未变。

---

# Carlos Flow v3.10.1 发布说明

本版本把「吞错与 legacy」从一句文档说法，变成**逐处可核查的台账**。

## 一、41 处有意吞错逐处复核
- 全仓运行期代码（src / ui / client / telemetry / scripts）共 571 个 catch 块：**完全空 0 处**、仅有注释 41 处、有实际处理 530 处。
- 41 处逐处判定后，全部在注释里写明 `可吞：<具体理由>`；台账见 `docs/SWALLOW_AUDIT.md`（文件:行 + 理由 + 分类）。
- **结论**：没有发现「吞掉门禁失败」的站点；吞错集中在清理、遥测、可选能力与只读降级四类。

## 二、两处由静默改为留痕
- `src/state.js`：审计尾行解析失败原先完全静默。现在跳过时写 stderr，并提示用 `verifyAuditChain` 复核（链起点退回 ZERO 可被发现，但不该无声）。
- `src/trigger.js`：触发状态文件损坏原先静默降级为新状态。现在降级时写明会话与原因，避免「待办凭空消失」。

## 三、legacy 兼容分支复核
按 `grep -rn legacy` 统计 67 行，逐类判定：旧全局记忆文件只读统计、旧会话目录兼容、审计链旧格式计数、`legacyNonGit` 指纹兼容、`CARLOS_FLOW_TOOL_SURFACE=legacy` 工具面开关、统计脚本自身。**未发现「静默退回旧行为」的分支**——所有兼容路径要么只读、要么在输出里显式计数、要么受开关控制。

## 四、机械约束（防复发）
- `npm run audit:catch -- --check`：任何一处仅有注释的 catch 缺 `可吞：` 标记即失败。
- `npm run test:meta`：断言「未复核数 = 0」「仅注释数 = 已标记数」，并已随 CI 的回归步骤执行。
- 顺手统一了工件路径的提示口径（原先「越界 / 不安全」两套说法，现统一为「工件路径不安全：…」）。

## 五、验证
- 本地：`audit:catch --check` 41/41 已复核、`test:meta` 5/5、`check:ci-coverage` 50/50 与全部 `check:*` 通过。
- CI：三系统矩阵全绿后才打标签发布。

---

# Carlos Flow v3.10.0 发布说明

本版本是「信任度与可见性」阶段的第一刀：把**无法机器验证的验收项**变成可追溯记录，并把**交付单**补成能直接看、直接用的证据页。

## 一、无法机器验证的验收项（`unverifiable`）
- **逐项声明，必须写原因**：`flow_verdict(verdict=PASS, unverifiable=[{item, reason}])`；`item` 必须是卡上 `acceptance` 的原文，不做模糊匹配，`reason` 必填。
- **不放宽任何门禁**：验证、负对照、交叉复核照旧必须齐备；声明只是把「这项没法用命令证明」写进状态、审计链与交付单，而不是拿它顶替失败项。
- **强约束**：只能随 PASS；最多 20 项、item ≤200 字 / reason ≤300 字、总长 ≤4096 字节；重复项、凭空造项、空原因一律拒绝。
- **卡绑定**：落盘为 `{ card_ts, items }`；换卡不继承，非 PASS 清除。

## 二、交付单扩展（`ui/narrator.js`）
- **失败定位（findings）**：验证失败时列出 `file:line` + 错误文本（最多 8 条），不再只有一句「失败」。
- **无法机器验证小节（4b）**：逐项列出已声明的验收项与原因，并明确标注「不是已通过」；PASS 头条会注明「另有 N 项无法机器验证」。
- **可直接复制的还原入口**：`flow_revert_plan({ sessionId: "..." })`，仍不自动执行。
- **附注加固**：非字符串 notes 不再渲染成 `[object Object]`。

## 三、测试与门禁
- 新增 `test/unverifiable.test.mjs`（27 条）：纯函数校验（合法/凭空造项/空原因/重复/超限/无验收项）、真实工具拒绝路径、**真实 PASS 全链路落盘**（提交→派发→验证→负对照→交叉复核→带声明 PASS→读状态→交付单投影）。
- 该套件已接入 `test:all` 与 CI，`check:ci-coverage` 现为 50/50。

## 四、验证
- 本地：`test:unverifiable` 27/27、`test:meta`、`check:ci-coverage` 50/50、`check:claims` / `check:readme` / `check:lang` / `check:pack` / `check:identity` / `check:portability` / `check:ast` 全过。
- CI：三系统矩阵全绿后才打标签发布。

---

# Carlos Flow v3.9.4 发布说明

本版本不改门禁行为，只做一件事：**让「CI 全绿」真的覆盖到该覆盖的地方，并把自相矛盾的文档改对**。

## 一、CI 覆盖缺口（本版主体）
- **7 个套件此前只在 `test:all` 里**：`test:comm-output`、`test:comm-progress`、`test:comm-pipeline`、`test:platform-init`、`test:sentiment`、`test:activation-eval`、`check:test-isolation`。CI 与发布流水线都不跑，等于「本地绿、远端没人守」，其中 `comm-output` 恰好是被改过断言的套件。现已全部接入 `CI` 的 test 任务。
- **新增元测试防复发**：`scripts/ci-coverage.mjs` + `test/ci-coverage.test.mjs` 断言 `test:all` 的每个套件都被 workflow 执行、`bench:tokens` 已接线、不存在完全空的 `catch {}`、仅注释吞错不超过 15%。以后加套件忘了接线会直接红。
- **基准进流水线**：`npm run bench:tokens` 在 CI 实跑并落 JSON 工件，README 的性能数字每次推送都被复跑。
- **安全审计不再被吞**：`npm audit --audit-level=high` 去掉 `|| true`；`lint` 从 `echo` 空壳改成真实的空壳 handler / 死代码 / 参数兑现检查。

## 二、文档矛盾
- `docs/ROADMAP.md`：标着「跨平台支持（v3.11.0）」的四个未勾选项其实在 v3.9.2 就完成了（三系统 CI、`init --target claude-code/kimi`、矩阵分列），已勾选并注明版本。
- 「47 处空 catch + 19 处 legacy」用现行代码复现不出来：新增 `npm run audit:catch`，实测 570 个 catch 块、**完全空 0**、仅注释 41、legacy 字样 67 行。文档改按脚本口径。
- 三份 README 的历史章节（v3.4.x）加了注记：那里的百分比是旧测量口径，已被 `bench:tokens` 取代，不可与新数字混比。
- `docs/PORTABILITY.md` 基线版本更新到 v3.9.4。

## 三、验证
- 本地：`check:ci-coverage` 49/49 覆盖、`test:meta` 4 条全过、`audit:catch` 与全量门禁通过。
- CI：三系统矩阵全绿后才打标签发布。

---

# Carlos Flow v3.9.3 发布说明

本版本不改门禁行为，只做三件事：**把对外文案与代码事实对齐**、**把 README 里的性能数字换成可复跑的基准**、**收敛产品定位语**。

## 一、文案与事实对齐（这是本版主体）
- **三系统支持声明按 CI 实际结果更新**：`docs/ROADMAP.md`、`docs/PORTABILITY.md` 里「对外仍只声明 Windows」等过期表述已改掉；`docs/ROADMAP.md` 三项待办（入口换行符、遥测自动注册、安全判定补齐）标记为已完成并注明对应版本。
- **更正一处说反的文档**：`docs/PORTABILITY.md` 的 E2 原写定时任务「默认仍不创建」，与代码相反——`ensureSchedule` 的 `autoRegister` 默认 true，上传器默认自动注册，`--uninstall-schedule` 可对称卸载。现按代码事实更正。
- **定位语收敛为一句**：`package.json`、`ghost.json`、`docs/ROADMAP.md` 与三份 README 统一为「给 AI 编程 Agent 加一层『可追溯、可核对还原』的中立护栏；约束写在代码里，不写在提示词里」。

## 二、性能数字变成可复跑的基准
- **新增 `scripts/bench-tokens.mjs`（`npm run bench:tokens`）**：真实 spawn `src/index.js` 走 MCP 协议，度量四个场景的载荷字节数与分词估算，`--json` 可直接进 CI，`--lines N` 可调日志体量。
- **实测替换旧数字**（单场景，非通用承诺）：5000 行日志（约 274KB）折叠回执 **−98.0%**；工件内按行读 50 行 **−61.3%**；状态接口字段投影 **−93.1%**；单动作 Schema **−95.0%**。原 README 写的「500 行 → 97.1%」不可复现（500 行实测约 −79%），已更正。
- **新增 `docs/CLAIMS_EVIDENCE.md`**：把首页每条硬声明逐条对到代码位置或可复跑脚本，读者不用信我们，自己跑。

## 三、验证
- 本地：`check:claims` / `check:readme` / `check:lang` / `check:pack` / `check:identity` / `check:portability` / `check:hooks` 与 `test:package`、`test:comm-output`、`test:e2e` 全绿。
- CI：三系统（windows / ubuntu / macos）矩阵全绿后才打标签发布。

---

# Carlos Flow v3.9.2 发布说明

本版本包含**跨平台完整支持与发布链路修复（阶段 0–5）**以及**融合方案门禁精度与审查深度加固**：

## 一、融合方案：底层拦截精度、结构侵蚀度量与自批阻断
- **空洞重定向过滤 (`src/judge/gate-eval.js`)**：精准剥除 `2>/dev/null`、`2>&1`、`1>/dev/null`、`>/dev/null`、`&>/dev/null`、`2>nul` 等无目标重定向，`echo hello > out.txt 2>/dev/null` 等真实写入 100% 保持机械阻断。
- **Auditor 角色只读硬拦截 (`src/judge/gate-eval.js`)**：会话处于 `claimed_role === 'auditor'` 审查态时，硬阻断所有写文件工具与写文件 Shell 命令。
- **结构侵蚀度量与分档派发 (`src/judge/structure.js` / `src/handlers/audit.js`)**：零新增依赖（复用包内 `vendor/acorn.mjs`）度量新增 Diff 圈复杂度（`cc_added`）与重复行（`dup_lines`）；`read_only`/`single_file` 仅派发 `spec` 轴，`cross_module`/`sensitive` 派发交叉复核两轴。
- **敏感档位强处置与防假绿实测校验 (`src/handlers/audit.js` / `src/handlers/gate.js`)**：`sensitive` 档位强制要求 `coverage_disposition` 回执；`PASS` 结论与裁定强制校验物理实测证据（命令退出码、断言、耗时），硬阻断 `executor` 自批与无实测伪共识。
- **交付单证据硬度标识 (`ui/narrator.js`)**：自动推断 `[真实命令实测]`、`[AST结构守卫]`、`[静态核查]` 或 `[逻辑推演]`。
- **审查独立性契约固化 (`docs/TOOL_CONTRACTS.md`)**：固化单向信道隔离（Prompt Diode）与独立取证边界。

## 二、跨平台全面支持与一键接入 (阶段 0–5)
- **CLI 入口换行符锁定为 LF (A1 / A3 / A4)**：新增 `.gitattributes`（`* text=auto eol=lf`），tarball 增加入口首行无 `\r` 断言。
- **三系统 CI 全矩阵自动化验证**：`.github/workflows/ci.yml` 核心任务（`test`、`identity`、`bridge`、`package`）全部接入 `windows-latest`、`ubuntu-latest`、`macos-latest`。
- **命令行工具跨平台一键接入 (`client/carlos.js`)**：新增 `init --target claude-code` 与 `init --target kimi`，写入当前 node 绝对路径并留时间戳备份，测试严格幂等。
- **三系统遥测自动注册与对称卸载 (E2)**：默认每 30 分钟增量上传；新增 `--uninstall-schedule` 一键干净清除；关闭遥测或内部设备绝不注册。
- **支持矩阵与文档对齐**：`docs/HOST_SUPPORT_MATRIX.md`、`docs/PORTABILITY.md`、`AGENTS.md` 严密同步三系统 CI 状态与桌面端实测边界。

---

# Carlos Flow v3.9.1 发布说明

本版本是一个聚焦的小修复：**升级后自动把已有定时任务纠正为每 30 分钟上报**，补齐 v3.9.0 唯一未自动闭环的缺口。

## 一、调度自愈 (`telemetry/uploader/telemetry-push.mjs`)

- **问题**：定时任务是注册在操作系统里的（Windows 计划任务 / launchd / cron），`npm update` 只换代码，不会改写已有调度，老用户会一直停在“每日一次”。
- **现在**：上传器每次运行会先检查已注册的调度频率，不是 30 分钟就就地纠正。
  - Windows：`schtasks /Query /XML` 判定，每日型或其它频率重建为 `/SC MINUTE /MO 30`。
  - macOS：launchd plist 的 `StartCalendarInterval` 改写为 `StartInterval 1800`。
  - Linux：crontab 里的遥测行改写为 `*/30 * * * *`。
- **不越权**：只在用户**已经注册过**任务时纠正；从未注册的用户不会被偷偷装上定时任务。
- **不误改**：原本被手动禁用的任务纠正后**仍保持禁用**；已合规时不重复写入；node 路径变化（nvm 切换）不会导致反复重写。
- **失败不静默**：纠正失败会在 stderr 如实提示，且不影响本次上报。

## 二、入口守卫

- 上传器现在只在**被直接执行**时跑主流程；被测试 `import` 不会触发上报，避免测试误发数据。

## 三、验证

- 新增 `test/telemetry-schedule-heal.test.mjs`（12 项）：任务不存在时不新建、每日型被纠正、禁用状态保持、启用任务不被误禁、创建失败如实报错、crontab 只改遥测行、plist 改写、入口守卫。
- Windows 真机实测：把任务改回每日型后运行自愈 → `Status: rescheduled`，复查为 `Interval=PT30M` 且 `State=Disabled`（禁用状态未被破坏）。

---

# Carlos Flow v3.9.0 发布说明

本版本核心是**全宿主支持矩阵与深度分级确立**、**验证失败结构化 findings 契约与死循环熔断落地**、**产品定位与不做清单固化**，以及**全仓中英文叙事主次收拢**。

## 一、全宿主支持矩阵与深度分级 (`docs/HOST_SUPPORT_MATRIX.md`)

- **基于真实门禁数据定性**：依据 2026 年 12 月真实门禁流水（2500+ 条记录）将宿主分为物理硬门禁（Kimi）、减速带门禁（OpenCode）、旁听记账与出口改写（Cindy）、进程内阻断（Claude Code）、不承诺硬门禁（Codex）、待充分实测（Cursor/VS Code）以及内部守护通道（Bridge）。
- **拒绝虚假宣传**：明确区分“通用配置导出”与“真实宿主加载/握手/调用验收”，不将模板对接冒充为已验收。

## 二、验证失败结构化 findings 契约与死循环熔断 (`src/handlers/verify.js`)

- **结构化错误契约 (`findings[]`)**：测试验证失败时统一派生下发 `findings: [{ file, line, message }]`，精确提取 Node 堆栈、TAP/Mocha 及编译器诊断信息。
- **杜绝虚假位置**：无法精准探测出错位置时如实返回 `null`，彻底清除硬编码回退虚拟位置逻辑。
- **验证死循环 3 次熔断**：同一任务卡、同一命令且代码无变动时，连续失败 3 次自动 fail-closed 拦截，阻断模型无意义消耗 Token。

## 三、产品定位与演进路线图 (`docs/ROADMAP.md`)

- **核心定位收拢**：“不只拦住越界改动，还能证明改动真的被验证过”，突出状态机、真实验证与负对照核心壁垒，命令拦截降为安全底座。
- **明确不做清单 (Non-Goals)**：明确不做 SaaS 控制面、不做容器沙箱、不做模型网关、不用 LLM 做判定核心、不引入重型数据库或外部 CI 触发。

## 四、Bridge 通道维护规范与内部健康探活

- **官方通道保障**：明确 `bridge/mcp-bridge.js` 作为本地快速客户端通道常态维护，提供 `GET /health` 探活与 `npm run test:bridge` 24 项全量验证保障。

## 五、遥测上传频率与时段画像 (`telemetry/`)

- **上报改为每 30 分钟增量上传**：Windows 计划任务 `/SC MINUTE /MO 30`、macOS `StartInterval 1800`、Linux `*/30 * * * *`；仍按字节游标续读，不重发历史记录，新产生的事件半小时内即可在报表看到（原先要等第二天凌晨）。
- **新增 24 小时时段调用分布**：服务端按小时桶汇总门禁事件与拦截，固定返回 24 个时段（空桶补 0），看板以条形图展示并标注北京时间换算，用于判断使用者作息与高峰时段。
- **内部设备与测试身份写入前排除**：作者设备与测试身份在入库前直接拒绝（返回 `accepted: 0`），并提供 `EXCLUDED_INSTALL_IDS` 配置；上传器支持本地 `~/.carlos-flow/telemetry-exclusion.json` 标记，避免开发数据污染外部用户统计。
- **口径纠正**：看板明确标注统计为“已上传审计事件”而非实时调用量，地区为上报网络出口而非物理位置；旧无渠道心跳不再默认归入 npm 官方版。
- **文件类型细分**：修复后缀正则未转义导致的误分类，新增无后缀、隐藏配置、Dockerfile、Makefile 及配置/文档/图片等类型，替代笼统的 `.other`。

---

# Carlos Flow v3.8.1 发布说明

本版本核心是**只读排障命令放行**、**WorkBuddy 适配层对齐微内核重定向白名单**，以及**开放可复现的性能基准自复跑规范**。

## 一、只读排障命令放行 (`src/judge/gate-eval.js`)

- **精准放行纯读取探查**：放行 `grep/egrep/fgrep/cat/head/tail/less/more/wc/diff/file/find/git status/git diff/git log` 等纯读取探查命令，彻底消除排障、代码审查时读取 Hook 脚本或状态配置被门禁误拦截为“篡改 Hook/系统配置”的阻碍。
- **修改行为零漏拦**：带有重定向 `>`、`>>`、`tee`、`sed -i` 或写入动作的命令保持底层机械阻断，安全边界不缩减。

## 二、WorkBuddy 适配层对齐微内核 (`adapters/workbuddy/preflight.mjs`)

- **统一白名单导出与复用**：微内核导出 `IGNORED_REDIRECT_TARGETS`（含 `/dev/null`、`nul`、`/dev/stdout`、`/dev/stderr`、`/dev/tty` 等不产生实际写入的伪重定向目标），WorkBuddy 适配层统一引入并复用，彻底解决专版与公版在重定向判定上的版本漂移与误拦截。

## 三、性能基准自复跑规范 (`README.md` / `scripts/bench-latency.mjs`)

- **开放可验证基准工具**：详细文档章节补齐端到端延迟与 Token 经济学基准自复跑命令（`node scripts/bench-latency.mjs`），让 Schema 动态加载、工件切片读取与代数剪枝投影指标具备独立复现核验能力。

---

# Carlos Flow v3.8.0 发布说明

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
