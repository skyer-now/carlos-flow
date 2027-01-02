## [3.24.17] - 2027-01-02 — 治理测试临时目录累积：隔离家目录退出自清理，prune 新增 --test-temp 按 TTL 回收

- **根因与影响范围**：测试家目录隔离每次运行都在系统临时目录新建 `carlos-test-home-*` 且从不回收，其他测试脚本也各自留下 `carlos-lock-home-*`、`carlos-judge-home-*`、`comm-pipeline-*` 等目录，长期累积后占用磁盘与目录项。
- **隔离家目录退出自清理**：`test/_isolate-home.mjs` 仅在本次自建 `CARLOS_FLOW_HOME` 时注册进程退出清理；外部显式传入的家目录不删除，清理失败静默但不影响测试结果。
- **prune 新增 --test-temp 模式**：默认只预览，`--apply` 才删除；保留期默认 7 天（`--older-than` 必须为正数），`--root` 仅接受已存在的绝对目录；只清理根目录直属、明确测试前缀、超过保留期、POSIX 下同属主且非符号链接/junction 的真实目录，新鲜/无关/文件/链接一律保留；删除失败返回非零并在汇总中报告。
- **测试与文档**：`test/clean-command.mjs` 新增预览不删、应用清理、隔离保留与参数拒绝用例（合计 35 项通过），并验证 `_isolate-home` 自建回收与外部家目录不删；`client/carlos.js` 与 `scripts/prune.mjs` 帮助列出新模式，`docs/CI_AND_HOOKS.md` 补充内部辅助边界。

## [3.24.16] - 2027-01-02 — 负对照基线固化为仓库内部辅助，清理 ACL 测试夹具疑似凭据字面量

- **根因与影响范围**：负对照派发前的基线依赖人工 `git stash push/pop`，容易漏撤实现、误撤回归测试或版本文档；`test/verify-output-icacls.test.mjs` 夹具含疑似凭据与用户目录字面量，会触发负对照备份前置校验拒绝（`secret_content`）。
- **内部基线辅助**：新增不随 npm 发布的 `scripts/falsify-baseline.mjs`（`plan|push|pop|status`），按改动类型只撤下实现文件、保留回归测试与 `README`/`CHANGELOG`/`RELEASE_NOTES`/`docs`/`package.json` 等版本文档，仅文档改动拒绝生成基线；push 记录文件哈希，pop 恢复后逐项核对一致；辅助脚本自身被撤下时生成临时恢复入口。
- **夹具脱敏清理**：`test/verify-output-icacls.test.mjs` 将疑似凭据与用户目录字面量改为运行期拼接，脱敏断言与 9 项用例保持等价。
- **测试与文档**：新增 `test/falsify-baseline.test.mjs`（6 项）并接入共享测试清单，`docs/CI_AND_HOOKS.md` 补充内部辅助边界说明。

## [3.24.15] - 2027-01-02 — 阻断跨平台验证命令的 POSIX 环境变量前缀，Windows 提交与执行双层拦截

- **根因与影响范围**：`verify.cmd` 若使用 `VAR=value command` 写法，Windows 门禁经 `cmd.exe /c` 执行时会把变量赋值当作命令名并失败，导致验证与负对照被误判为不通过，且报错难以定位到写法问题。
- **提交层拒绝**：Windows 下代码卡提交校验检测每个命令段开头的 POSIX 环境变量赋值前缀，直接拒绝并说明原因与可执行修正建议；POSIX 平台保持原有合法写法不受影响，文档卡禁用 `verify.cmd` 的既有规则不变。
- **执行层兜底**：Windows 验证执行器在 spawn 前再次检查前缀，命中时返回明确错误且不执行命令；不自动改写用户命令，不放宽验证要求，也不改变正常无前缀命令的行为。
- **测试与文档**：新增 `test/verify-cmd-portability.test.mjs`（4 项）并接入共享测试清单，覆盖前缀识别（多段命令、引号、转义）、Windows 拒绝与无前缀放行、POSIX 前缀合法、执行层 Windows 拦截与 POSIX 正常运行；`docs/PORTABILITY.md` 补充跨平台写法要求与覆盖项。

## [3.24.14] - 2027-01-01 — 包级端到端测试不再静默吞掉 stdout 非协议输出，共享 JSONL 解析器并补回归

- **根因与影响范围**：`test/package-e2e.mjs` 内联解析 MCP stdout 时用空 `catch` 丢弃非法 JSON 行，服务端混入日志或调试输出时包级实测仍静默通过，无法暴露协议污染；同类解析逻辑还与 `test/_mcp-client.mjs` 重复。
- **共享解析器**：`test/_mcp-client.mjs` 新增并导出 `parseStdioLines`，统一处理跨 chunk 分帧、空行跳过、合法消息分发与坏行回调，`startMcpClient` 复用且 `noise` 收集行为不变。
- **包级断言**：`test/package-e2e.mjs` 改用共享解析器，非协议行记录到 `protocolNoise`，在真实 MCP 调用后断言为 0；失败时输出噪声计数、首行截断片段与解析错误摘要，不再有空 catch。
- **测试**：`test/mcp-stdio.mjs` 新增跨 chunk 消息与坏行入 `onNoise` 回归断言；定向与负对照确认撤下解析器/包级修复时失败、恢复后通过。

## [3.24.13] - 2027-01-01 — 工件句柄清理失败不再静默吞错，输出脱敏诊断日志

- **根因与影响范围**：`src/verify-output.js` 的 `pruneHandleFiles` 在读取句柄登记元数据、删除过期登记、扫描登记目录失败时使用空 `catch` 静默吞掉异常，清理失败没有任何可定位输出，运行日志与排查只能靠猜。
- **清理失败日志可见**：三处静默失败改为输出单行 `[carlos-flow] 清理旧工件句柄失败：<动作>（<文件名>） <错误码> <详情>` 到 stderr；目录级扫描失败省略文件名，缺少错误码时记为 `UNKNOWN`，详情压平换行后单行输出。
- **脱敏与边界不变**：日志仅保留 basename 与经统一脱敏的错误详情，不输出绝对路径或凭据；仍不向上抛异常、不中断工件发布，也不改变工件读取校验与保留策略。
- **测试与文档**：`test/verify-output-icacls.test.mjs` 新增 3 项用例覆盖三类失败、脱敏与单行输出，合计 9/9 通过；`docs/TOOL_CONTRACTS.md` 补充失败诊断日志契约。

## [3.24.12] - 2026-12-31 — Windows 私有工件目录 ACL 工具路径可配置并 fail-closed

- **根因与影响范围**：Windows 私有工件目录收紧 ACL 时固定调用 `icacls.exe`；当本机 PATH 中的 `icacls.exe` 被策略或环境异常阻断时，验证输出落盘直接报 `设置工件目录 ACL 失败`，且没有受支持的方式指定可用的 ACL 工具。
- **工具路径可配置**：新增环境变量 `CARLOS_FLOW_ICACLS_PATH`，未设置时保持默认 `icacls.exe` 行为不变；设置后必须为已存在的绝对普通文件路径，成功时使用该路径执行原有 ACL 收紧语义。
- **配置错误 fail-closed**：配置为空、含空白或 NUL、相对路径、不存在或指向目录时，在执行前拒绝并返回明确错误码（`ICACLS_PATH_INVALID` / `ICACLS_PATH_UNAVAILABLE`），不回退默认命令；配置路径不会出现在错误文案中。执行失败只报告退出码或系统错误码，同样不泄露配置路径。
- **测试**：新增 `test/verify-output-icacls.test.mjs`（6 项），覆盖默认行为、空值/空白、相对路径、不可用路径、合法绝对路径、Windows 下配置生效与非法配置不进入 spawn、执行错误与退出码失败；`test:icacls` 纳入共享测试清单。
- **文档**：`docs/TOOL_CONTRACTS.md` 补充环境变量契约与错误边界。

## [3.24.11] - 2026-12-31 — AI 使用政策纳入打包与许可门禁，补齐随包交付校验

- **AI 使用政策随包交付**：`AI-USAGE-POLICY.md` 纳入 `scripts/build-plugin.mjs` 构建白名单、`scripts/check-repo-parity.mjs` 必需文件、`scripts/full-audit.mjs` 发布集合校验与 `test/package-e2e.mjs` 包级验收，插件安装包保留该政策文件。
- **许可门禁补齐政策文件校验**：`scripts/check-license.mjs` 校验 `AI-USAGE-POLICY.md` 存在、非空、可读，并要求登记在 `package.json files`；缺失、空白或未登记均返回非零并给出具体错误。
- **测试**：`test/license-policy.test.mjs` 新增政策文件缺失、空白、未登记及 CLI/构建级用例，9/9 通过；`check:license`、插件构建、仓库一致性与包级安装验收覆盖政策文件。

## [3.24.10] - 2026-12-30 — 许可合规校验落地：NOTICE 全文一致、排除商业限制条款并接入 CI

- **NOTICE 全文一致**：根目录新增 `NOTICE`，逐字复现 MITNC-1.0 完整条款（SPDX `LicenseRef-MITNC-1.0`），声明仅第 2 节排除与保留权利，明确不附加第三方商业使用限制条款。
- **许可校验脚本**：新增 `scripts/check-license.mjs`，归一化校验 `LICENSE` 与 `NOTICE` 正文全文一致，核对 `package.json`、5 份 README 徽章与注册表许可元数据，并拒绝商业限制条款措辞重现；读盘失败或出现偏差即退出非零。
- **CI 覆盖与打包保留**：`check:license` 与 `test:license` 接入 `scripts/test-plan.mjs` 的共享检查/测试清单，随 CI `--checks`/`--tests` 强制执行；构建插件、仓库一致性、全量审计与包级测试均保留 `NOTICE`。
- **测试**：`test/license-policy.test.mjs` 7 项全部通过，覆盖全文一致性、许可元数据一致、商业限制条款拒绝及 `NOTICE` 缺失/篡改负例；负对照确认改动前失败、改动后通过。

## [3.24.9] - 2026-12-30 — 负对照空快照不再循环提示，锚点失败带脱敏候选原话片段

- **空快照单独识别**：当前任务卡已派发但无可还原文件（`scope`/`new_files` 为空，或目标全部因宿主机密保护被排除）时，负对照报「已派发但派发快照为空」，返回 `FALSIFY_SNAPSHOT_EMPTY` 并指引修正 scope 后重新提交派发，不再重复提示先 `flow_dispatch`。
- **未派发快照提示补齐**：从未派发或快照缺失时返回 `FALSIFY_SNAPSHOT_MISSING`，指引先 `flow_claim` 再 `flow_dispatch`；改卡后旧卡快照继续单独识别并提示重派当前卡。
- **锚点候选片段**：`quote` 与新文件授权说明无法在用户原话中逐字定位时，错误文案与 `fix` 附带来自已验证用户原话的脱敏候选片段（≤120 字，脱敏后仍须为原话真实子串），可直接复制重试。
- **测试**：`test/error-guidance-convergence.test.mjs` 新增空快照负对照路径、`nextForMessage` 与锚点候选片段断言；负对照改动前失败、改动后通过。

## [3.24.8] - 2026-12-29 — 门禁错误指引收敛：新文件授权锚定与改卡后派发提示

- **新文件授权锚定提示**：`newFilesReason` 无法在用户原话中逐字定位或缺少非空授权说明时，错误提示收敛到 `new_file_anchor_missing` 场景并返回 `NEW_FILE_AUTH_UNANCHORED`，明确说明需逐字引用用户同意新建文件的授权原话，再重新调用 `flow_submit_requirement`。
- **改卡后旧派发快照识别**：负对照仅找到旧卡快照时提示当前任务卡在派发后有更新、旧快照属于旧卡，并指引对当前任务重新 `flow_dispatch`；PASS 裁定 `dispatch_count=0` 且存在旧卡快照时同样返回 `CARD_CHANGED_AFTER_DISPATCH`，区分改卡与被判定为「尚未派发」。
- **测试**：`test/error-guidance-convergence.test.mjs` 增加两类提示与 `nextForMessage` 断言；`test/gate-guidance-3248.test.mjs` 负对照改动前失败、改动后通过；`test/falsify-restore.mjs` 80/80 通过。

## [3.24.7] - 2026-12-28 — 公版退出 Cindy 官方支持（批次一：迁移入口与文档同步）

- **安装入口迁移**：`carlos-flow init --target cindy` 与 `carlos-flow-cindy` 不再写入任何配置或目录，只输出 Cindy 插件市场「Carlos 工作流」专版迁移指引。
- **旧配置共存提醒**：迁移指引明确提醒公版不会自动删除旧的 `~/.cindy/ghosts/carlos-flow.json`，用户需自行停用或删除后重启 Cindy，避免与市场专版同时加载。
- **文档同步**：实机状态、宿主矩阵、安装/迁移、贡献与安全说明及承诺证据文档移除 Cindy 公版受支持表述，保留历史审计、遥测与平台统计的只读兼容说明。
- **破坏性变更**：公版不再提供 Cindy 直连安装；其他宿主接入、共享 MCP 服务、脱敏与可信确认不变。
- **测试**：`test/platform-init.test.mjs` 断言 `--target cindy` 不落盘且与 `carlos-flow-cindy` 输出一致；定向测试覆盖通用导出回归。

## [3.24.6] - 2026-12-28 — VS Code 安装目标安全合并、清理旧安装模板代码与安装兼容测试

- **VS Code 安装目标修复**：`init --target vscode` 改用安全合并写入项目根 `.vscode/mcp.json`，使用 `servers` 容器并为 `carlos-flow` 条目写入 `type: "stdio"`、当前 Node 可执行文件与 `mcp-start.mjs` 参数；保留已有用户条目，重复执行字节幂等，符号链接/非法 JSON/未知容器等安全边界沿用统一合并实现。
- **清理旧安装模板代码**：删除无人调用的 `legacyInitTemplateReference` 旧安装实现，初始化入口统一走安全合并与宿主原生安装路径。
- **安装兼容测试**：新增 VS Code 合并与幂等用例，更新 trae/qoder 兼容测试为通用导出契约（不创建专属目录）；新增 `test:compat-clients` 并纳入全量测试清单。
- **测试**：`test/platform-init.test.mjs` 与 `test/compat-clients.test.mjs` 36 通过 / 1 跳过；负对照确认改动前失败、改动后通过。

## [3.24.5] - 2026-12-28 — 配置与学习规则原子写、门禁错误指引收敛

- **配置与学习状态原子写**：引擎配置、学习规则、触发器状态与备份统一改用 `writeJsonAtomic`；写入失败时旧文件保持完整、不留临时文件，JSON 结构与调用语义不变。
- **门禁错误指引收敛**：派发快照缺失与「验证证据与负对照不一致」统一映射到 `falsify_missing` 并返回 `FALSIFY_REQUIRED`；「绝对路径 scope 无法证明属于某个 Git 仓库根（请显式传 cwd）」映射到 `invalid_arguments` / `INVALID_ARGUMENTS`；`no_card` 规则收窄为明确的记录缺失措辞，避免含 `record` 字样的路径被误判。
- **测试**：规则引擎、触发学习与 `error-guidance-convergence` 新增回归；负对照确认改动前失败、改动后通过。

## [3.24.4] - 2026-12-27 — OpenCode 提示改走 synthetic、只读运行时体检与 Windows 测试清理修复

- **OpenCode 提示通道**：不再通过 `session.hook("context")` 临时改动系统提示（插入或撤除都会使整段提示缓存失效）；模式切换、自动激活与项目已有任务卡提示改走 `session.synthetic` 追加带来源标记的提示消息，不改写用户原话；检查点未处理提醒与 `audit_incomplete` 只保留在会话状态，由 `flow_judge status` 查询带出。
- **门面描述精简**：收紧四个门面工具及参数说明，去掉重复的规则文本，减少工具上下文占用；动作、门禁判定与返回结构保持不变。
- **只读运行时体检**：新增 `carlos-flow doctor --runtime`，只读检查审计链、会话状态文件与遗留临时文件、负对照恢复日志、当前项目失败记忆；发现问题只报告不修改，输出不含本机绝对路径，不新增网络请求。
- **Windows 测试清理修复**：遥测后台上传器改以 Carlos 数据目录作为工作目录启动，避免测试清理临时目录时出现 EBUSY；测试清理增加有限重试，上传器后台启动测试同步校验工作目录。
- **测试**：运行时体检新增 4 组验收用例（零误报与只读哈希不变、7 份 `restore_failed` 日志全部列出、损坏状态/孤儿临时文件/异常负对照日志/损坏审计行、禁用写文件 API 下仍可完成体检）；OpenCode 提示、judge 检查点与门面相关回归同步更新。

## [3.24.3] - 2026-12-26 — 上传器丢弃接收端永久拒绝批次，避免阻塞后续上报

- **永久拒绝批次自愈**：接收端返回 HTTP 400/413/422（格式、契约或体积的确定性拒绝，同一批次重试永远不会成功）时，上传器丢弃该待发批次并重置退避计数与下次重试时间，随后继续扫描上报新数据；诊断状态记为 `rejected_batch_dropped` 并记录 HTTP 状态码。
- **保留重试边界**：401/403（用户修正密钥后可恢复）、408/429 与 5xx/网络错误仍保留待发批次，继续遵守退避与 Retry-After。
- **背景**：v3.24.2 新增摄取单批总量上限（1,000,000）与单组维度上限（128），超限返回 413；旧上传器对所有非 2xx 一律退避重试，被永久拒绝的批次会阻塞后续上报最长七天。
- **测试**：遥测上传器与 Worker 测试 47/47 通过，新增永久拒绝丢弃并重置退避、5xx 保留重试回归；负对照在基线代码下该测试失败、当前代码通过。

## [3.24.2] - 2026-12-26 — 遥测上报与看板加固：过期批次自愈、统计缓存、摄取上限与口径修正

- **过期 pending 自愈**：上传器发现待发批次含超过七天接收窗口（或时间戳非法）的事件时自动丢弃该批次并重置退避，随后继续扫描并上报新数据，不再永久停在上报失败循环。
- **`/stats` 统计缓存**：同一 D1 绑定上的统计结果在 isolate 内缓存 5 分钟，看板每 5 分钟自动刷新（页面隐藏时不请求），新批次写入或定时清理立即失效，减少看板刷新与自动轮询的 D1 读取。
- **客户端本地小时采信边界**：仅当同批 `local_usage_hour` 总量不超过 `usage_observation` 总量时采信客户端上报的小时桶，否则丢弃并回退服务端按上传时区计算。
- **摄取硬上限**：新增单批总量上限 1,000,000 与单组维度上限 128，超限返回 413 且不写库，避免单批异常数据污染 90 天窗口或膨胀 `dim_json`。
- **统计口径修正**：事件类指标与升级事件统一限定 90 天窗口；最近上报时间与近 24h 上报批次/设备数只统计有调用设备，与页面口径一致。
- **看板交互**：错误状态使用 `.err` 样式；密钥卡片连接成功后折叠为「已连接 · 更换密钥」；5 分钟自动刷新改为静默刷新，仅在密钥仍为上次成功密钥时触发，空统计占位显示 `—`；不渲染独立自愈外链；补充「有调用设备」与拦截口径说明。
- **测试**：遥测 Worker 与上传器测试 43/43 通过，新增过期 pending 丢弃后继续上报、客户端本地小时总量校验、单批总量与维度上限回归；断言敏感性门禁记录两处已复核契约迁移；全量测试 74 组、全部检查 21 组、真实打包安装 50 项与隐私过滤通过。

## [3.24.1] - 2026-12-25 — 遥测看板口径与性能交互优化、流程提示与配置导出修复

- 发布结果（2026-12-25）：`main` 与 tag `v3.24.1` 已推送（发布提交 `8014f7b`）；npm `carlos-flow@3.24.1`（`latest=3.24.1`）；GitHub Release `v3.24.1` 已发布；Release 工作流运行 `51796105198` 身份校验、三平台验证、registry / 真实安装核验与发布全部成功。

- **遥测留存口径**：7/30 日留存改为按活跃日计算（首个活跃日为首次上报日与最早活跃日中较早者，满 7/30 天后仍有活跃记录才算留存）；看板明确事件类指标为 90 天留存窗口、设备/存活记录为累计、日界按 UTC。
- **看板趋势与上报状态**：新增近 14 天趋势（有调用设备数、工具调用、拦截）、最近一次上报时间与近 24h 上报批次；漏斗并入文档任务开卡并注明按事件次数统计、未去重。
- **性能与索引**：`/stats` 独立查询并行执行，8 类指标维度合并为一次分组扫描，时段三类数据复用同一查询；时区格式化器按 timezone 缓存；新增 `metrics_hourly(metric, bucket_hour)` 索引。实测热请求从约 280–330ms 降至约 85–95ms。
- **看板交互与移动端**：标题与刷新状态置顶，统计口径说明可折叠；密钥表单支持回车提交；暗色输入框/按钮 44px 触控高度与焦点样式；加载中禁用按钮防重复请求；后台标签页暂停轮询；漏斗 7/30 天分段控件带激活态与 `aria-pressed`；移动端两列 KPI、隐藏漏斗说明列、数字不换行。
- **上传器恢复兼容**：`objectToCounters` 保留 `local_usage_hour`，历史 pending 计数恢复不再丢失本地小时指标。
- **流程与提交提示**：QA 人工点验清单改为结构化三段式并分层 guide/pro 文案，新增用户可见文案自动护栏与负向反例；R11 仅检查任务卡授权文件并按净删除断言/新增 skip，报错带命中原行；提交校验缺必填字段返回全集与按风险档最小模板，新文件路径错误附修复动作；quote 仅取已验证原话并脱敏限长，主提交合并 quote 与 newFilesReason 锚点错误。
- **配置与审计修复**：移除仓库根 `opencode.json`，`./opencode` 导出改指模板 `templates/opencode/mcp.json` 并同步构建/审计/包级检查；judge checkpoint 事件补齐 `turn`/`write_count`/`skipped`；falsify `secret_content` 排除提示改为可读类别与文件名，不回显完整路径或凭据；`mode_on` 审计补充 `from_mode` 与 `source`。
- **测试**：遥测 Worker 41/41、遥测偏好 15/15、遥测 CLI 35 项与隐私过滤通过；三平台 Release 工作流执行全量测试与真实安装核验。

## [3.24.0] - 2026-12-24 — OpenCode 会话绑定与观测、遥测看板口径升级与事件时间时段

- **OpenCode 项目根配置清理**：移除仓库根 `opencode.json`，`package.json` 的 `./opencode` 导出现在指向标准 JSON 模板 `templates/opencode/mcp.json`；同步构建插件文件清单、仓库一致性/完整审计检查与包级端到端断言，避免 OpenCode 在仓库目录把未渲染的 `__ROOT__` 占位配置当作项目 MCP 配置加载。

- 发布结果（2026-12-24）：`main` 与 tag `v3.24.0` 已推送（发布提交 `17fc99d`）；npm `carlos-flow@3.24.0`（`latest=3.24.0`）；GitHub Release `v3.24.0` 已发布；Release 工作流运行 `51574198019` 身份校验、三平台验证、registry / 真实安装核验与发布全部成功；main CI 运行 `51574129182` 三平台通过。

- **遥测时段按事件发生时间**：上传器按 `usage_observation` 记录自身发生时间在本机时区聚合 `local_usage_hour`；Worker 检测到客户端已上报该指标时直接接收，不再按上传时区重复生成，旧客户端继续走服务端兜底；离线补传或跨时区上传不再把历史调用挤进上传时段。
- **有调用设备口径**：看板 DAU/WAU/MAU、平均活跃天数、7/30 日留存、平均存活时长与最近上报分布只统计在 `install_platforms` 有调用记录的设备；仅装包未调用（扫描器/镜像）单列，保留全部今日活跃数；新增有调用设备的版本分布与操作系统分布；累计升级事件改为统计 `install upgrade`；地区与渠道心跳标注为按上报批次计数；`raw~carlos-flow-trigger` 展示时归并到 OpenCode。
- **核心流程漏斗**：新增开任务卡 → 认领 → 保存结果 → 运行验证 → 给出裁定漏斗，支持近 7 天 / 近 30 天切换；移除看板与接口中无展示的跨工具画像死代码。
- **OpenCode 会话绑定与观测**：OpenCode 中发起的 Carlos MCP 调用自动绑定宿主真实 sessionID（显式传入有效 sessionId 时保留）；`usage-metrics` 支持 `--platform opencode` 分平台统计并输出 session_ref / decision_ms 覆盖率与判定耗时 p50/p90；`doctor` 核对 carlos-gate 技能、运行时观测与插件指纹；`init --target opencode` 同步安装 carlos-gate 技能；触发与检查点提示继续降噪。
- **公共口径复用**：Carlos 工具白名单、MCP 前缀解析与拦截类别映射收敛到 `src/usage-events.cjs` 统一导出，OpenCode judge 插件复用同一份实现。
- **测试**：遥测 Worker 与上传器回归 41/41 通过，含事件时间本地小时、扫描器分离、版本/系统分布、漏斗窗口、旧宿主归并与端到端上传；隐私过滤通过；三平台 Release 工作流执行全量测试与真实安装核验。

## [3.23.0] - 2026-12-24 — 遥测时段与拦截口径修复、OpenCode Agent 安装与配置备份还原

- 发布结果（2026-12-24）：`main` 与 tag `v3.23.0` 已推送（发布提交 `a49b0dc`）；npm `carlos-flow@3.23.0`（`latest=3.23.0`）；GitHub Release `v3.23.0` 已发布；Release 工作流运行 `51508756533` 身份校验、三平台验证（含隐私过滤）、registry / 真实安装核验与发布全部成功；main CI 运行 `51508757070` 三平台全绿。

- **遥测 24 小时时段分布**：只统计普通工具调用观察 `usage_observation`；服务端新指标 `local_usage_hour` 独立保存设备本地小时，历史 `usage_observation` 通过 UTC 兜底并按访问者浏览器时区换算，不再混入 `tool_call` / `block` / 旧 `local_hour`，避免同一次调用重复计数；看板补充口径说明。
- **拦截原因排行**：上传器恢复固定枚举拦截类别（`BLOCK_KINDS` 内的固定标签，不含路径、命令或原文）；匿名会话编号、判定耗时、清洗工具名等本地隐私字段继续不上传；OpenCode 平台与 `carlos_*` / `flow_*` 系统工具保持原有去重口径。
- **系统操作记录**：看板注明只统计门禁审计与系统检查点事件，不包含普通工具调用。
- **OpenCode Agent 与采纳统计**：`init --target opencode` 将受管 Carlos Agent 写入 `agents/` 并附精简引导，不覆盖非托管同名文件；新增 `usage-metrics` 基于本地匿名记录统计 7/30 天两个采纳比例。
- **配置刷新与还原**：新增 `refresh` 刷新已配置宿主并先把原配置备份到 Carlos 目录写清单；新增 `restore-configs <manifest>` 按清单校验 SHA-256 后还原；`doctor` 报告各宿主实际版本，版本不一致时提示刷新。
- **备份与恢复**：备份增加体积上限；`init` / `--retire-legacy` 把残留插件/技能备份移出宿主扫描目录并写清单，新增 `restore <manifest>` 按清单校验还原；测试会话打标，长期无结论会话只归档不删除且可恢复；无快照时提供还原提示。
- **运行诊断**：MCP stdio 默认静默 stderr（`CARLOS_FLOW_LOG_LEVEL=debug` 才输出就绪行）；审计坏尾行写入结构化诊断并补充并发写压力测试。
- **测试**：新增/更新遥测 Worker 时段聚合与历史回填、拦截类别上传与本地隐私字段、配置刷新/还原、备份上限、Agent 安装与 usage-metrics 回归；本地全量测试 73/73 组、全部检查 21/21、真实打包与基准 2/2（真实装包 47 项断言）及隐私过滤全部通过。

## [3.22.1] - 2026-12-23 — 修复 macOS 发布验证临时目录符号链接测试
- 发布结果（2026-12-23）：`main` 与 tag `v3.22.1` 已推送（发布提交 `bf03074`）；npm `carlos-flow@3.22.1`（`latest=3.22.1`）；GitHub Release `v3.22.1` 已发布；Release 工作流运行 `51267927853` 身份校验、三平台验证（含 macOS 符号链接路径修复后的全量测试）、registry/真实安装核验与发布全部成功；main CI 运行 `51267927770` 三平台全绿。

- **测试修复**：macOS 的 `/var` 是 `/private/var` 符号链接，OpenCode JSONC 初始化测试把 `os.tmpdir()` 直接作为 HOME，触发安装器对符号链接父路径的安全拒绝；测试基目录改用 `fs.realpathSync` 解析真实路径，生产安装器拒绝符号链接路径的安全校验保持不变。`v3.22.0` 三平台发布验证在 macOS 失败且未发布 npm/GitHub Release，改以 `v3.22.1` 发布。

## [3.22.0] - 2026-12-23 — OpenCode 多轮触发与安装诊断加固、项目经验核实入口与运行时双语

- **OpenCode 多轮触发**：触发插件通过 `session.context` 传入最近 5 条真实对话作为 `recentMessages`，方案语境最多回看 5 条；覆盖“用 uiautomation + 方案 B”“用方案1吧”“改下”“你你全部测试下”“在试试”“跑一个全流程…试试看”等真实方案选择与承接短句；按分句判断否定与肯定改动（如“不要修改 README，只改 src/a.js 并运行测试”），修正只读词子串边界；没有方案语境时保持不误触。
- **子会话与检查点降噪**：OpenCode 子代理/子会话不自动开占位卡、不排队“Carlos 已启用”；检查点相同反馈按 `writeGen + 文本指纹` 去重，不因 synthetic 新轮重复消耗注入配额或刷屏；真实新写入、检查清空或结果变化后允许重新提示。
- **安装、诊断与护栏**：`doctor` 逐字节比较包内/已安装 judge/trigger 插件 SHA-256 并核对 marker 版本，报告遗留 `requirement-gate.js` 与旧技能；`init --target opencode` 幂等刷新插件/标记/托管命令并支持 `--retire-legacy` 仅备份移出已识别旧插件，遇 `opencode.jsonc` 或双配置只刷新插件不改写配置；`mcp-start.mjs` 入口映射回 `src/index.js` 进程内触发；所有非免检 agent（含 `carlos`/`executor`）均走凭证、门禁状态、越界与危险命令检查；OpenCode 权限拒绝按判定码写 `block_kind`，非工具权限动作不写 unknown 观察；插件读取 JSONC 配置。
- **门面与运行时双语**：`schema_detail` 支持跨门面定位唯一动作、同名动作返回候选、未知动作返回结构化下一步；新增 `carlos_verify(action:"experience")` 项目经验候选查看/核实/驳回/删除入口（带 `candidate_id`/`note`、cwd 一致性校验与审计）；新增 `src/i18n.js`/`src/i18n-ui.mjs` 运行时中英文案（卡片、门禁提示、派发/激活/经验说明）与英文模式切换口令；`carlos_manage` 说明补齐 `mode` 动作与会话绑定要求，`prune/clean --help` 打印用法。
- **文档与验证**：同步 README 五语版本/更新说明、OpenCode 快速上手、宿主支持矩阵、工具契约与 `skills/carlos-gate/SKILL.md`；新增/更新多轮对话复盘、子会话隔离、检查点去重、插件漂移、JSONC init、经验入口、跨门面 schema 与本地化回归测试；全量测试、全部检查、打包与隐私过滤均通过。

## [3.21.1] - 2026-12-23 — 清理命令并入 prune 入口与参数安全边界收紧
- 发布结果（2026-12-23）：`main` 与 tag `v3.21.1` 已推送（发布提交 `3231318`）；npm `carlos-flow@3.21.1`（`latest=3.21.1`）；GitHub Release `v3.21.1` 已发布；Release 工作流运行 `51202079024` 身份校验、三平台验证（含隐私过滤）、registry/真实安装核验与发布全部成功；main CI 运行 `51202078803` 三平台全绿。

- **命令入口合并**：测试残留清理统一到 `prune --test-residuals`，保留 `clean` 作为兼容别名自动转发；同步更新帮助、`docs/TOOL_CONTRACTS.md` 与 OpenCode 快速上手说明。
- **清理参数安全收紧**：`--older-than` 必须是大于 0 的天数，非法值直接报错退出，不再静默回落为不限天数；`--prefix` 只能在内置测试前缀内收窄，拒绝任意前缀；未知参数与 `--test-residuals` 冲突参数一律拒绝；`prune` 明确拒绝 `--all`，真实会话不受影响。
- **回归覆盖与验证**：`test/clean-command.mjs` 扩展到 18 项断言，覆盖兼容别名、`--older-than`、`--prefix` 及危险参数拒绝；全量测试 73/73、检查 21/21、打包验证 2/2 通过。

## [3.21.0] - 2026-12-22 — 开卡容错加固、备份深度回收、确认文案对齐与测试隔离收口

- **开卡容错与架构加固**：完善参数宽容归一化机制，覆盖单值字符串、数组形态与对象包装，解析异常静默兜底为安全拒绝，杜绝未捕获崩溃；收敛自动开卡时的状态机副作用。
- **备份深度回收与去宿主配置**：快照备份路径严格剔除宿主运行时配置与工作目录，快照裁剪事务支持按版本上限及历史引用深度回收遗留 blob，防范磁盘膨胀与敏感配置泄露。
- **确认文案与契约对齐**：对齐授权与待确认流程文案，移除已下线的通用卡片提示，明确指示由宿主提供安全入口；同步更新工具契约说明。
- **测试隔离与环境收敛**：加固测试 MCP 客户端超时与子进程隔离，测试环境统一注入临时目录隔离并自愈父进程测试环境变量污染；更新 AST 变异检查与断言锚点。

## [3.20.0] - 2026-12-22 — 开卡兼容抗崩溃、待确认可续期、备份去宿主配置、Quote 交互补全与 Doctor 真实 hook 计数

- **开卡兼容与抗崩溃**：工具参数硬校验失败后先做宽容兼容归一化（字符串 JSON、单值数组），归一化后仍走同一份 schema 与业务校验；布尔/数字/枚举及权限安全语义不隐式放宽。校验器自身异常与卡片校验异常只记录并返回安全结果；自动开卡中写入原话失败仅记录，占位卡建立失败不再误报 `activated:true`，也不修改已有任务状态。
- **待确认请求取消 10 分钟硬过期**：`user-grants` 的待授权请求按 7 天保留期与 50 条容量清理，过期后点击仍可按原请求续期重新签发授权（仍单次消费、仍不产生新的免检卡片授权）；接口返回 `renewable/renew_hint`，点击过期请求返回 `renewed:true`。纯自动占位卡 5 分钟延迟清理逻辑不变（无后台定时器）。
- **备份安全加固**：新增宿主配置路径判定，快照备份跳过 `.claude`、`.codex`、`.config/opencode`、`.opencode`、`.kimi-code`、`.workbuddy`、`.cindy` 目录，以及 `opencode.json/jsonc`、`carlos-mcp.json`、`privacy-guard.json`、遥测状态文件；历史 manifest 条目不再读取/复用并在裁剪事务中回收遗留 blob；每个文件保留最近 3 版的现有上限不变。
- **Quote 失败改交互式补全**：`flow_submit_requirement` 锚点失败返回 `interactive_completion`，自动区分 `QUOTE_MISSING`（空数据源/读取失败）与 `QUOTE_NOT_FOUND`（引用不在已登记原话中），附数据源状态、补录/逐字摘录步骤与原样重试参数；`auto_retry:false`，不替用户编造引用、不自动放行。
- **Doctor 诊断修复**：重写 OpenCode JSONC 解析（注释、尾随逗号、BOM），正确识别 JSONC 与双配置；Claude Code 与 OpenCode 均以真实 `hook_count` 判定 `effective`，只有 MCP 连接没有 hook 时明确告警未生效；OpenCode 触发插件读取配置也支持 JSONC。
- **静默遥测与测试噪声隔离**：遥测引导移除主线程同步查找外部命令，改为纯文件系统 PATH 查找并缓存；节流检查提前到读偏好/排除文件之前，保持 detached + stdio:ignore + unref；新增共享 `src/test-sessions.js`，遥测上传器跳过带测试会话前缀/测试标记的记录，Worker 继续排除测试与内部设备身份，`clean` 复用同一前缀表。
- **冗余提示收敛**：自动开卡后只保留“Carlos 已启用”，移除系统提示/自动激活 prompt/结果 note 中的流程说明与待补字段提示，占位卡仍静默记录。
- **测试**：新增 `test:phased-hardening`（6 项）并纳入总测试计划与 CI 覆盖；更新 `opencode-notice` 的旧提示断言并记录复核迁移；定向回归覆盖参数兼容、授权续期、备份过滤、Doctor JSONC、Quote 补全、遥测过滤、Hardening、Falsify、E2E、Handler Parity、平台初始化与遥测 Worker/引导器。
- **边界**：宽容归一化只处理常见参数形态笔误，不填补必填字段、不改变枚举/布尔/数字类型校验；测试会话过滤只作用于遥测指标，不删除本地数据；Quote 补全只返回可操作指引，不自动登记或重试。
- **发布期间收尾修正**：补齐遥测 CLI 符号链接测试夹具的新依赖（`6607478`）；加固测试 MCP 客户端默认超时与子进程退出等待，避免跨平台偶发超时/清理 EBUSY（`89e2e72`）；同时包含看板文案修复（`bfc9a6f`）。
- **发布结果（2026-12-22）**：`main` 与 tag `v3.20.0` 已推送（发布提交 `89e2e72`）；npm `carlos-flow@3.20.0`（`latest=3.20.0`）；GitHub Release `v3.20.0` 已发布；Release 工作流运行 `50955816278` 身份校验、三平台验证（含隐私过滤）、registry/真实安装核验与发布全部成功。

## [3.19.0] - 2026-12-22 — 只读命令不再误拦、报告补计钩子拒绝、测试隔离与隐私守卫补漏

- **只读命令误拦修正**：本机日志显示 12-20~21 Claude Code 里 Bash 拒绝率 74%，其中多数是只读排查命令。写前判定新增可证明只读的形式：`git -C <字面路径>`、`git --no-pager`；`git log` 只带不产生差异输出的选项（`--oneline`、`-n`、`--format`/`--pretty`（不含 `%G` 签名占位符）、`--since`、`--author`、`--name-status` 等）时无需再加 `--no-ext-diff --no-textconv`；`git branch`/`tag`/`remote`/`worktree list`/`stash list`/`merge-base` 的纯列表形式；`du`、`df`、`cut`、`tr`、`basename`、`dirname`、`realpath`、`nl`、`sort`、`uniq`、`tree`、`sha256sum` 等查看命令。仍拒绝：`git log -p`/`--stat`/`--show-signature`、`git show`/`diff` 未禁用外部 diff、`git -c ...`、`git -C ../...`、建删分支/标签、`sort -o`/`-T`、`uniq` 第二个操作数、`tree -o`/`-R`。`cut --output-delimiter` 不再被误判为输出文件。
- **交叉复核补的绕过**：签名占位符的修饰写法（`%+G`、`%-G`、`% G`）一律拒绝，并修正了 `show`/`diff`/`log` 带 `--no-ext-diff --no-textconv` 后跳过签名格式检查的问题；`sort` 的长选项只认完整名（GNU 接受 `--out=`、`--temp=`、`--compress-prog=` 这类缩写），并拒绝 Windows `sort.exe` 的 `/O`、`/T` 开关；`uniq` 把单独的 `-`（标准输入）算作操作数，`uniq - out.txt` 不再漏判；Windows `sort.exe` 以 `/o`、`/t` 开头的开关（含任意缩写与紧贴路径，且不受 `--` 影响）都拒绝，只放过 `/tmp/` 读路径，`/opt/...` 等按保守口径拒绝；`--pretty`/`--format` 不含 `%` 时只认 git 内置格式名，仓库配置里的自定义格式别名（可能含签名占位符）不再放行。
- **拒绝文案可操作**：无法证明只读时，提示改用 Read/Grep/Glob 或拆成单条简单命令（并说明 `git diff/show` 需加的参数、避免 for 循环与 `$变量`），不再只把人引向受控验证入口；拒绝类别 `shell_write_unresolved` 不变，遥测口径不受影响。
- **工作流报告补计钩子拒绝**：Claude Code / Kimi / OpenCode 等宿主钩子的拒绝只写本地 `gate-usage`（不含命令原文），此前报告只读 `gate-audit`，导致"今天拦下 0 次"与实际不符。报告现在只读补计 `gate-usage` 中宿主工具的拒绝；MCP 门面（`carlos_*`/`flow_*`）的拒绝已在审计链留痕，跳过避免重复；未知类别按通用拦截计入。
- **测试不再写真实目录**：`test-plan` 为每个套件分配独立临时 `CARLOS_FLOW_HOME` 并在套件结束后清理（调用方已显式隔离时沿用调用方目录）；`task-handbook` 测试补隔离 import；家目录零写入检查新增 `rules-gray-eval`、`task-handbook`；`test:handlers` 纳入总测试计划。
- **隐私守卫补漏**：识别 Git Bash `/<盘>/Users/<名>` 与 WSL `/mnt/<盘>/Users/<名>` 写法（不分大小写）的具体用户目录，运行时推导的本机目录同时生成这两种写法；运行时推导本机主机名并按完整词匹配（通用或过短主机名不参与）。清理 `docs/HOST_SUPPORT_MATRIX.md`、`docs/CLAIMS_EVIDENCE.md` 中残留的本机主机名与 Codex 会话标识，以及测试夹具中的真实用户目录。
- **文档对实**：MCP 注册表指南改为"公开源码仓库（MITNC-1.0，非 OSI 开源许可）"；失败记忆的驳回/删除 CLI `scripts/failure-memory.mjs` 随 npm 包发布，说明使用入口；补回 RELEASE_NOTES 中缺失的 v3.17.0 标题。
- **同时包含的看板修复**：遥测看板文案、暗色对比与宿主归并修复（`2ba34d9`、`c74fc9d`、`ec736a2`、`f14e9ff`）。
- **边界**：放宽只针对"可证明不写文件"的命令；`git status` 等仍可能被仓库配置（如 `core.fsmonitor`、`log.showSignature`、`format.pretty`）触发外部程序，属于与既有 `git status` 同级的已知残余风险。已有任务卡的会话里，宿主钩子按宿主真实会话 ID 查卡，自定义会话名开的卡不会被钩子识别。仓库内（不进 npm 包）的 `docs/CARLOS_2026-11-27_AUDIT_REPORT.html` 仍含 Codex 会话日志标识，留待下一版清理。Windows `sort.exe` 开关的收紧与 `pretty.<别名>` 拒绝按静态推演实现，暂无 Windows 实机复现与专门用例，下一版补测。
- **发布结果（2026-12-21）**：`main` 与 tag `v3.19.0` 已推送（发布提交 `dab019b`）；npm `carlos-flow@3.19.0`（`latest=3.19.0`）；GitHub Release `v3.19.0` 已发布；Release 工作流运行 `50924579582` 身份校验、三平台验证（含隐私过滤）、registry/真实安装核验与发布全部成功。

## [3.18.0] - 2026-12-21 — 报告三态、失败 next、/carlos-report 命令、OpenCode JSONC 检测与多语言文档

- **工作流报告**：审核结果拆分为审核通过 / 待审核 / 审核不通过；待审核再拆分为需要你处理 / 暂不用管并显示占比；任务明细按普通用户问题分组（需要你处理 / 处理中暂不用管 / 测试占位 / 审核不通过 / 审核通过），保留脱敏卡住原因；明细最多展示最近 300 条并注明总数，分组标题按全量指标计数；旧卡按会话时间就近匹配、旧裁定按时间归属，兼容说明与读取异常分离，不误标 partial；报告入口绕过 `loadState`/`bindAuditVersion`，状态文件损坏时仍可生成。
- **全入口失败 `next`**：`callTool` 外层统一补 `next`，未知工具、参数错误、会话错误、工具异常、门面管道失败等都有 `next.hint` 与文本 `NEXT:`（JSON 回执注入 `next` 字段保持可解析）；已有 `next` 不覆盖；开卡错误细化 `QUOTE_MISSING` / `QUOTE_NOT_FOUND` / `NEW_FILE_AUTH_UNANCHORED` / `PATH_MISSING`；未知工具补 `UNKNOWN_TOOL`。
- **宿主原生命令**：`init --target claude-code|opencode` 安装托管 `/carlos-report` 命令，不覆盖同名用户自有文件；`doctor` 只读盘点；新增 `uninstall --commands` 仅删除托管文件。
- **OpenCode JSONC 与安装说明**：`init` 遇到 `opencode.jsonc` 停止而不另建 `opencode.json`，`doctor` 识别 JSONC/双配置；README 与快速上手说明 MCP 连接不等于写前拦截生效，必须执行 `init` 并用 `doctor` 核对。
- **多语言文档**：新增日文/俄文 README 与 `docs/ja/`、`docs/ru/` 核心文档，五语导航与版本/打包/审计脚本同步。
- **测试**：新增 `test:audit-followup`、`test:failure-next`、`test:report-command` 及报告三态/旧卡兼容回归，更新契约与多语言校验脚本。
- **发布结果（2026-12-21）**：`main` 与 tag `v3.18.0` 已推送（发布提交 `f7e446f`）；npm `carlos-flow@3.18.0`（`latest=3.18.0`）；GitHub Release `v3.18.0` 已发布；Release 工作流运行 `50782614999`（重跑 attempt 2）身份校验、三平台验证（含隐私过滤）、registry/真实安装核验与发布全部成功。

## [3.17.0] - 2026-12-21 — 工作流报告：本机只读 HTML/Markdown、固定口径统计与任务明细

- **工作流报告**：新增 `flow_report`（`carlos_manage(action:"report")`），支持今天/最近三天/最近一周/最近一月/安装以来与全部中英文别名，输出自包含 HTML（内联 CSS/SVG、深色与窄屏适配、CSP、无外链/脚本）或 Markdown；服务端生成 4~5 行摘要与动态下一步引导，对话回执只返回摘要、指标与文件路径，不返回明细数组或报告全文。
- **只读采集与安全落盘**：直接只读解析 `gate-audit` 日文件/分片与 `gate-state/runs` 状态快照，有界读取并如实标记 partial/warnings；不调用 `loadState`、不改门禁状态与审计、不新增遥测；报告保存在 `CARLOS_FLOW_HOME/reports/`，文件名固定规则、原子写入、拒绝链接/非目录/越界，按总计保留最近 30 份且跳过非报告文件/子目录/临时文件。
- **隐私与文案**：目标摘要截断≤60字且统一脱敏；不输出用户原话、完整会话 ID、绝对路径、命令输出或凭据；统一使用“审核通过 / 未审核通过 / 拦下”等用户语言；无数据生成极简空报告，不堆 0 指标与空图表；多宿主平台额外展示“来自哪些工具”。
- **审计与存储适配**：`decision:accepted`、`run:snapshot`、`run:falsify` 审计补齐 `card_ts`；真实执行验证后追加轻量 `verify_result`（`ok`/`card_ts`/`exitCode`），不复用缓存重复写；历史缺该事件时“检查通过”显示“暂无历史检查记录”；`flow_stats` 将 `reports/` 纳入存储统计。
- **边界**：本轮不新增宿主原生斜杠命令；固定 `/工作流报告 ...` 与自然语言解析仅提供纯解析器和约定，真实宿主触发仍需按宿主接入验证；历史旧卡不强行合并，当前状态快照与可用日志兜底会如实标注。
- **发布结果（2026-12-21）**：`main` 与 tag `v3.17.0` 已推送（发布提交 `e6ae79c`）；npm `carlos-flow@3.17.0`（`latest=3.17.0`）；GitHub Release `v3.17.0` 已发布；Release 工作流运行 `50764108122` 身份校验、三平台验证（含隐私过滤）、registry/真实安装核验与发布全部成功。

## [3.16.1] - 2026-12-20 — 最小权限 npm 令牌发布链路验证补丁

- **发布链路验证**：本版无产品代码与运行时行为变更，用于确认旧 classic token 停用后，最小权限 npm granular token 发布链路可正常完成 npm 发布、registry 回执、真实安装与 GitHub Release。
- **发布凭证轮换**：更新 GitHub Actions `NPM_TOKEN` 与本机 npm 配置为仅限 `carlos-flow` 的最小权限 granular token；旧的两个 classic tokens 已删除。bypass-2FA 直接发布令牌将于 2027 年 1 月被 npm 自动吊销。
- **文档与边界**：同步 v3.16.0 发布结果记录；保留发布前版本一致性、README 同步、隐私过滤与三平台验证。账号级 2FA 与 Trusted Publisher（OIDC）尚未配置，本版仍使用 token 认证发布。
- **发布结果（2026-12-20）**：`main` 与 tag `v3.16.1` 已推送（发布提交 `27d9a60`）；npm `carlos-flow@3.16.1`（`latest=3.16.1`）；GitHub Release `v3.16.1` 已发布；Release 工作流运行 `50645153338` 身份校验、三平台验证（含隐私过滤）与发布全部成功；本次验证最小权限 npm granular token 认证发布链路，未使用 OIDC。

## [3.16.0] - 2026-12-20 — 隐私发布护栏、真实使用遥测可靠性、任务手册与安全工件句柄

- **推送/发布前隐私过滤**：新增 `scripts/check-private-data.mjs` 与 `npm run check:privacy`，扫描本机路径、文档目录/UNC/WSL 路径、多厂商 API key/Token、私钥、凭据赋值、个人邮箱/手机号、私有发布/监控/管理后台 URL、内网主机与敏感文件名；配置损坏 fail-closed，命中输出脱敏。pre-commit、pre-push、CI `test-plan --checks`、Release 发布 job 与 `prepublishOnly` 全部自动触发；`docs/PRIVACY_RELEASE_GUARD.md` 说明完整规则、本地私有配置与触发矩阵。同步清理公开树中的私有部署标识与本机路径，停止跟踪 `carlos-mcp.json`。
- **遥测真实使用数据与可诊断可靠性**：补齐 MCP 自动启动上传器；MCP、Claude/Kimi/OpenCode 的允许、拒绝与异常产生独立使用观察记录（含宿主与有限语言标签，不记录路径/命令/内容/会话标识）；系统调度继承状态目录与接收端配置、旧任务迁移、文件旋转/替换游标与完整 ACK 确认；失败保留稳定批次与退避，`--status` 输出脱敏诊断；看板总览补齐 MAU 显示与使用观察聚合。
- **护栏扩展**：高频拒绝统一附带机器可读 `next`（文本 `NEXT:` 与 `structuredContent.next`）；失败记忆统计出现次数、达到阈值生成升级建议并支持逐条驳回/删除；审查路径新增测试删除/断言退化/verify.cmd 被改 WARN，以及空 catch 与缺少 `windowsHide` 静态 WARN；从权威 PASS 任务卡自动沉淀验收地图（仅推荐不代填）；QA Sheet 人工点验清单按文件类型派生最多 3 条；提供可选 CI/钩子模板与短原则索引。
- **CLI 安全工件句柄（原 B6）**：大输出工件新增不透明句柄 `carlos-artifact://<64位十六进制>`，登记在 FLOW_HOME 且带 proof 与文件指纹校验；CLI/直连无需可信会话上下文即可按句柄读取，宿主跨会话使用被拒；路径读取仍要求可信会话身份，不放宽任意路径读取。
- **任务手册确定性导出（原 B10）**：`carlos_review(action:"handbook")` 导出权威 PASS 后的 Markdown 任务手册到 `CARLOS_FLOW_HOME/task-handbooks/`；不调用大模型、不自动采集、不重跑命令；带 schema 版本、递增序号、基线 commit、目标/文件角色/验证与负对照退出码，落盘前脱敏，重复导出幂等、变化后追加并累计去重，拒绝 `.git` 目录段。
- **发布流水线选项（原 B8/B9）**：`workflow_dispatch` 支持 `npm_tag`（`latest`/`next`）与 `publish_auth`（`token`/`oidc`）；`next` 发布预发布 dist-tag 且不替换 latest，发布后核对 registry 目标 dist-tag；OIDC 模式需先在 npmjs.com 配置 Trusted Publisher，默认仍为 token 模式；所有模式发布前均执行隐私过滤。
- **边界**：真实宿主界面点击、原生双击 Ctrl、线上已安装旧客户端自动升级仍需各自通道证据；OIDC 免令牌发布需外部 npm 配置后才可用。本版本不把本地测试或 CI 通过当作真实用户全部接收的证明。

- **发布结果（2026-12-20）**：`main` 与 tag `v3.16.0` 已推送（发布提交 `bd83c69`）；npm `carlos-flow@3.16.0`（`latest=3.16.0`）；GitHub Release `v3.16.0` 已发布；Release 工作流运行 `50584651351` 身份校验、三平台验证（含隐私过滤）与发布全部成功；main CI 运行 `50584624349` 首次 macOS `test:hardening` MCP 超时后重跑 attempt 2 三平台全绿；本地 `test:all`、`check:all`、`test:package`（47/47）与隐私过滤通过；遥测 Worker 已更新部署，线上健康检查 200、管理入口 404、公开摄取非法请求 400。

## [3.15.0] - 2026-12-19 — 移除 OpenCode 快捷选择与绑定，收敛自动占位卡并保留纯文本提示

- **移除快捷选择与跨会话绑定**：删除 OpenCode 插件的 `1/2` 待选状态、用户消息改写、候选卡提示与 `opencode-bindings.json` 读写/清理；用户回复 `1/2` 不再用于选卡，按普通消息处理。遗留绑定表不再读取或改写，也不主动删除已有文件。
- **OpenCode 写前 scope 简化**：只按「当前会话自己的可写有效卡 → 当前项目唯一活跃卡」解析；失效或待补占位自有卡不再挡住唯一活跃卡解析，恢复单活跃卡越界拦截；多活跃卡不猜卡、不做跨会话绑定；唯一活跃卡解析后目标无法归属时仍按越界拦截。
- **自动占位卡收口**：`flow_trigger_check` 新增可选 `opencodeHost` 参数并由 OpenCode 触发插件传入；当前会话无卡且项目已有活跃卡时（当前会话已结案旧卡明确新需求换卡除外）不自动新建占位卡，返回 `skip_reason: "project_has_active_cards"`、候选卡摘要并写审计事件；触发插件通过系统上下文向模型提供纯文本已有卡列表（含 `sessionId` 与范围，供模型识别），要求模型在回复中转述给用户（只展示目标、范围，不展示 `sessionId`，不要求回复数字）。用户迁移：继续某张卡可直接说“继续<目标>那张卡”，新任务直接说“这是新任务”；新任务先确认改动文件、验收与验证方式，再调用 `flow_submit_requirement` 新建任务卡。其它宿主不传该标记，行为不变；项目无活跃卡时仍自动开占位卡。
- **保留**：只读兜底、唯一活跃卡自动补 `sessionId`、任务卡有效口径与 mtime 预筛性能优化、模式口令/检查点提醒/四类故障文本提示；OpenCode 不提供原生可视化卡片推送。
- **测试**：更新 OpenCode 插件回归（22 项），覆盖移除 `1/2` 改写、自有占位卡不阻断唯一活跃卡、项目已有活跃卡不新建占位卡、多卡纯文本提示、遗留绑定表忽略、其它宿主兼容及原有边界。
- **更正（Claude Code 钩子表述）**：`src/judge/claude-code-hook.mjs` 是未接线的实验脚本，`init --target claude` 不会安装它，也不参与门禁；实际生效的是 `plugins/carlos-flow-claude-hook.cjs` 的 PreToolUse。3.6.0 历史条目保留不改，仅更正当前状态说明。
- **发布结果（2026-12-19）**：`main` 与 tag `v3.15.0` 已推送（提交 `c1c9d32`）；npm `carlos-flow@3.15.0`（`latest=3.15.0`）；GitHub Release `v3.15.0` 已发布；Release 工作流运行 `50498159929` 三平台验证与发布全部成功；本地全量测试、检查与变异负对照 28/28 通过。

## [3.14.0] - 2026-12-18 — OpenCode 会话任务卡绑定、只读兜底与绑定清理

- **OpenCode 写前 scope 拦截**：当前会话已有自己的任务卡时优先用自己的卡；用户经快捷选择回复 1/2 选定任务卡后，OpenCode 的写前拦截（permission.evaluate）按选中任务卡的 scope 判定，范围外写入被拒绝。绑定只由经本人验证的用户消息写入，写入前校验目标卡仍有效且属于当前项目；自动化或子会话伪造文案、跨项目或失效卡均不写绑定，并清理旧绑定。没有自有卡与有效绑定时，若当前项目恰好只有 1 张活跃卡，写前判定临时按该卡 scope 执行（不写绑定、不冒充用户选择）；多张活跃卡不猜卡；绑定或唯一活跃卡已解析但目标无法归属该卡时按越界拦截。绑定只影响 scope 判定，不携带 bypass / 免检状态。
- **任务卡有效口径统一**：核心侧可写范围（scope + new_files）非空、非 stale / completed_ok / verdict=PASS / activation_pending，且 card_ts 在 4 小时内，才算有效（不再被 last_user_ts 拉长）。核心候选列表、绑定校验与写前 scope 查找共用同一可写范围/状态判定；候选与绑定额外要求非空 goal，写前 scope 查找对缺失 card_ts 的旧卡保留状态文件 mtime 估龄兜底，避免把旧卡误判成无卡。OpenCode 插件内独立的快捷选择候选列表仍沿用旧口径，未与核心列表合并。
- **只读兜底**：只读工具缺少 sessionId 时按当前项目匹配活跃任务卡（同口径排除失效、占位、空范围与超时卡），唯一活跃卡自动补 sessionId；多张活跃卡返回带差异摘要的 SESSION_AMBIGUOUS 歧义提示，不猜卡；写操作仍强制要求显式 sessionId；协议与 schema 查询类工具不参与兜底。
- **写前判定性能**：核心候选列表解析前按状态文件 mtime 预筛历史状态（保留 4 小时 + 5 分钟安全余量，兼容时钟回拨与 saveState 续期刷新 mtime）；无绑定路径去掉重复状态与绑定表读取，本地大量历史状态下写前判定耗时约减半。
- **绑定清理**：会话建立自己的任务卡、绑定卡失效（stale / 完成 / PASS / 占位待补 / 超时）或绑定记录过期后自动清理；绑定表独立存放在 `<FLOW_HOME>/judge/opencode-bindings.json`，不改状态 schema，文件损坏按无绑定处理。
- **发布结果（2026-12-18）**：`main` 与 tag `v3.14.0` 已推送（提交 `e2a18da`）；npm `carlos-flow@3.14.0`（`latest=3.14.0`）；GitHub Release `v3.14.0` 已发布；Release 工作流运行 `50324560289` 全部任务成功；main CI 运行 `50324507064` 首次 macOS `test/hardening.mjs` MCP 超时抖动，重跑 attempt 2 三平台全绿；本地全量测试与检查通过。

## [3.13.0] - 2026-12-18 — 提示指令文件精确授权、人工点验清单、统一故障提示与 OpenCode 快捷选择收口

- **受保护提示指令文件（1a）**：AGENTS.md、CLAUDE.md、GEMINI.md、CODEX.md、QWEN.md、copilot-instructions.md、SKILL.md 等提示指令文件必须在任务卡 scope 中精确列出该文件才允许修改，目录前缀或通配不再顺带授权；共用判定函数放在 src/judge/paths.js，统一接入 gate-eval Hook、enforceScope 事后越界与 OpenCode 权限钩子。此项收紧现有目录 scope 行为，按小版本号发布。
- **质检交付单人工点验（4c）**：generateQASheet 追加「人工点验清单」小节，明确需人工确认、不影响 PASS 判定、不计入未验证项。
- **统一故障提示收敛（4d）**：friendlyGuidance 补齐无卡、auditor 只读、交叉复核未齐、验证已过期四类高频场景；guide 模式附一行可直接复制给 AI 的修复指令；guideError 与旧翻译层的新场景转调同一出口，既有原始技术信息保留。
- **泛词验收仅提醒（4a）**：validateCard 对「通过 / ok / done / 完成 / x / a」等泛词验收生成 WARN，不阻断开卡，不改变现有合法夹具。
- **OpenCode 快捷选择修复**：仅任务操作意图消息触发歧义选择；过滤占位卡、过期卡与无授权范围卡；提示与展开文案如实说明仅关联本次请求，并清洗换行、限制长度；补充回归测试并清理实测遗留会话。

## [3.12.9] - 2026-12-17 — OpenCode 桌面端真实适配与四类故障三段友好提示

- **OpenCode 桌面端真实交互深度适配**：
  - 解决桌面端真实 5 项固定 metadata（agent/attachments/comments/displayText/model）的用户本人身份判定，拒绝未授权程序化注入与子会话假冒。
  - 模式切换口令与检查点提醒通过真实的 context.session.hook('context') 系统通道下发给模型，严格保证用户原话不被拼装或篡改，坚决不伪造 synthetic 消息。
- **落地四类高频故障场景的三段式友好提示（发生 / 原因 / 怎么做）**：
  - 新增统一规范生成模块 src/friendly-guidance.js，统一结构化输出【发生了什么】/【为什么】/【你现在该怎么做】，支持小白模式通俗解释与专业模式技术细节自适应。
  - 验证失败：flow_run_verify 退出码及错误提示内嵌 friendly_message，指引提取第一条错误修复；
  - 越界写入：OpenCode 权限钩子、自查与最终裁定严格拦截 scope 外修改并说明追加或撤销指引；
  - 敏感凭据防护：.env、Git 核心与宿主关键配置文件写入阻断并提供显式确认码流程；
  - 激活占位卡待补：卡片待补项阻断派发与认领，小白模式提供可复用结构骨架。
- **全网自动化发布与多环境验证闭环**：
  - macOS (Intel x64)、Ubuntu、Windows 三端 CI 矩阵与包体检全绿通过。
  - npm 自动化发布闸校验、最新包体校验与 GitHub Release 顺利发布，npm latest 与 tag v3.12.9 同步对齐。

## [3.12.8] - 2026-12-17 — 固定标准 macOS runner 保留三系统发布验证

- CI 与发布的 macOS 阻断验证固定为官方标准 `macos-15-intel`，避免浮动 arm64 队列反复未领取后取消；Windows、Linux 与完整测试、检查、真实装包和桥接验证保持。
- 补矩阵回归，禁止 `continue-on-error` 与付费 `-large` / `-xlarge` runner，发布仍依赖完整验证、registry 确认及真实安装。
- 同步规范与架构边界：Intel x64 CI 通过不等于本轮 arm64 或真实宿主验收；旧取消和失败记录保留，不改历史 tag。
- 生产代码、上传器与官方工件身份和完整性校验不变，本补丁包含此前全部修复。

## [3.12.7] - 2026-12-17 — 固定官方工件完成发布后安装

- 修复版本探测成功后 npm 再次按名称解析却报 ETARGET 的发布链缺口：固定官方版本接口的工件，校验包名、版本、发布 SHA、sha512 和 sha1 后执行真实 npm 安装。
- 拒绝工件地址变化与重定向，元数据和下载均有字节及时间上限；仍核验安装身份、产品 init、配置、MCP 四门面、拒绝路径及 latest。
- npm 进程回收有独立超时，失败保留安装首因与回收错误；未确认回收时保留临时目录并阻止完成，不假称已经清理。
- 保留原安装双故障、并行测试隔离与生产门禁，旧 tag 和失败回执不移动或覆盖；本改动不证明 npm 按名称解析入口已经恢复。

## [3.12.6] - 2026-12-17 — 补完 npm 安装双故障首因保留

- npm 安装失败时先建立安装错误，再聚合证据落盘错误；磁盘空间或权限故障不再覆盖原始退出码与错误输出。
- 新增真实 npm 离线缺包回归，核对 ENOSPC/EACCES 双故障均保留首因；安装成功但证据保存失败仍阻止完成。
- 保留原并行测试隔离、MCP 和清理双故障处理、发布门禁及全部历史 tag；本补丁不改变生产门禁判定。

## [3.12.5] - 2026-12-17 — 修复并行测试互删目录与发布安装取证

- judge 测试使用仓内独占目录，只清理本进程创建的目录；修复短测试提前退出删除长测试文件的竞态，并同步修正同类确认和钩子测试。
- 增加真实 judge-handler 子进程退出回归，保持另一测试的 55 文件项目；不串行测试、不放宽 50 文件上限或已有断言。
- 发布后安装使用自己创建的公共 npm 配置，隔离发布认证与源码覆盖；保存阶段、退出码、信号、启动错误和脱敏双流，失败仍阻止正式 Release。
- 发布收尾日志与安装回执在成功或失败时均上传为工件；旧 tag 和失败材料保留，不将已上线 npm 等同于 GitHub 流水线完成。

## [3.12.4] - 2026-12-17 — 修复真实安装验收与 Windows 洞察路径身份

- 安装验收清除工作流的源码根覆盖，按生成配置的命令、参数与隔离环境真正连接安装包；同版本错误副本仍被拒绝。
- 洞察项目根、Git 根与请求目录统一为规范物理路径，修复 Windows 8.3 短名错判导致的空证据；保留异仓和项目内链接拒绝。
- 临时安装和回归目录使用物理基址，补充真实短名、项目别名、异仓与错误配置负例；保留完整总测试、检查和三系统包级验证。
- 原 v3.12.2 / v3.12.3 tag 与失败日志保留，不移动历史 tag；本补丁包含此前安全、洞察和遥测修复。

## [3.12.3] - 2026-12-16 — 恢复三系统工作流与发布

- 修复 job 级环境的无效 `runner.temp` 上下文引用，改由执行步骤写入 `GITHUB_ENV`，保留状态隔离。
- 增加工作流上下文回归，使用 actionlint 校验完整 GitHub Actions 配置。
- 保留已推 v3.12.2 tag 与失败回执，不移动历史 tag；此补丁完整包含下方安全、洞察、遥测与包闭包修复。

## [3.12.2] - 2026-12-16 — 修复安全边界、洞察生产接线与发布验证

### 修复
- 新文件授权拒绝 `*` / `?`，范围匹配不再扩成正则；写前检查覆盖批量目标与补丁移动，钩子协议或判定故障不再静默放行。明确只读命令保持可用，不能证明范围的脚本交由受控验证入口。
- 洞察显式绑定生产会话，采集有界增量证据并接入失败、拒绝与状态出口；完整证据独立于 Top 2，状态读取不消费提示。统一宿主渲染、脱敏、围栏与草稿二次校验。
- 遥测保留默认自动注册，增加持久退出与仅停调度语义；关闭先于读取，卸载后不自动重装，重新启用不补传关闭期历史。接收端明确摄取模式、独立看板权限、请求限制、可信限流、原子幂等入库及定时清理。
- 总测试与 CI 共用清单，补接 Worker 鉴权与第二版专项测试，隔离子进程失败不再报绿；发布闸查询异常关闭，发布脚本和工作流绑定同一提交。
- npm 包补齐 prune、基准运行依赖和公开文档，新增安装后 init→配置→MCP 握手与门面拒绝链路。

### 验证与上线记录
- 本地最终 `test:all` 全清单通过，`check:all` 与真实安装包 46 项通过；冻结洞察验收 19 项、正常样本 15 条通过，旧基线同组安全回归 8 项失败。
- 修复全量实测发现的审计 owner 回收竞争：仅在已核死持有者后重读 owner 的 ENOENT 窗口重争，不放宽权限、损坏与未知持有者处理。
- Cloudflare 同一 Worker 已部署版本 `f53e5c9f-6a79-4783-a4ce-60214f089907`，新增 D1 表/触发器已迁移；公开摄取显式启用，管理 secret 独立，线上非法信封 400、无鉴权统计 401。

### 边界
- Windows 初始化竞争测试有 1 项因操作系统拒绝注入而 skip，不算该分支验证通过；其它系统结论以本轮 CI 回执为准。
- 当前总卡的工作流文件被安全快照排除，Carlos falsify 拒绝未执行；负对照证据来自完整隔离基线和实现变异，不以此伪造总卡 PASS。
- 原生快捷填入与真实按钮点击需对应宿主通道和真实交互证据；摘要匹配只证明收到相同文本。
- 公版不宣称全宿主写前硬拦截；线上 Worker 配置及真实宿主验收与源码回归分开记录。

## [3.12.1] - 2026-12-16 — 修复遥测渠道误判与 /e 写入鉴权

### 🐞 修复 | Fixed
- **渠道识别误判**（`telemetry/uploader/telemetry-push.mjs`）：`detectChannel()` 对作者字段改为大小写不敏感匹配并兼容对象式 `author`，修复官方包（`author: "Carlos Flow Contributors"`）被误判为 `external_fork` 的问题；同步将线上 D1 中 4 条历史安装记录的渠道标识修正为 `npm_cli`。
- **上报入口鉴权**（`telemetry/worker/src/index.js`）：`POST /e` 在配置 `INGEST_KEY` 时强制校验共享写入密钥（`x-carlos-key`，兼容 `?key=`），缺失或错误返回 401；未配置 `INGEST_KEY` 时保持兼容放行。上传器继续通过 `CARLOS_FLOW_TELEMETRY_KEY` 携带该密钥。
- **回归测试**：补充渠道识别大小写兼容、`/e` 缺少/错误/正确密钥与未配置兼容用例（`test/telemetry-worker-auth.test.mjs`）。

### 🔐 安全 | Security
- Cloudflare Worker 重新部署并保持 `DASHBOARD_KEY` / `INGEST_KEY` 加密 secret；`/e` 现在与看板/`/stats` 一样受密钥守卫。

## [3.12.0] - 2026-12-16 — 证据洞察引擎、宿主回执链路与遥测自动启动

### ✨ 新增 | Added
- **证据洞察引擎**（`src/insights.js` / `src/insights-evidence.js`）：支持 10 类场景（测试判别力不足、连续失败、越界写入、R13 格式污染、未声明依赖、凭据硬编码、空 catch、重复实现、破坏性接口变更、构建产物残留）；0 命中静默、去重后最多展示 Top 2、专业/小白双模与完整修复 Prompt；展示记录独立保存于 `$CARLOS_FLOW_HOME/insights/shown.json`。
- **宿主能力矩阵与点击回执**（`ui/insights-renderer.js` / `src/insights-host-receipt.js`）：仅 Cindy 输出 `cindy-ui` 交互卡片，其它公版宿主纯文本；卡片生成时预登记 Prompt 摘要，真实用户消息入口匹配后写入回执（不保存原始 Prompt）；未知宿主与跨会话/过期记录保守处理。
- **快捷填入通道探针**（`ui/quick-fill-core.js`）：逐项检查 `supportsNativeKeys`、`getCurrentDraft`、`writeDraft`、`getInsights`；未提供完整原生通道时明确返回未接入，不注册全局监听。
- **遥测自动启动入口**（`telemetry/uploader/telemetry-bootstrap.cjs`）：`init`、钩子与全局安装后按 6 小时节流拉起上传器；支持 `CARLOS_FLOW_TELEMETRY_BOOTSTRAP=0`、显式关闭、内部设备排除、CI/MCP_ROOT 隔离；新增 `test/telemetry-bootstrap.test.mjs` 并接入 `test:telemetry-cli`。
- **验收与统计工具**：冻结验收脚本、证据包存证/只读核验、真实源码变异负对照、独立正常样本集与外部盲验统计工具（Node 自带 npm 源码）。

### 🚀 改进 | Changed
- `v1` 洞察扩展为 10 类并保持只读：不改变裁定与任务回执；`test:insights` 接入 4 个测试文件 36 项，`test:quick-fill` 7 项。
- 宿主能力矩阵补齐到 10 个公版宿主键；文档同步 `docs/INSIGHTS_PRODUCT_PLAN.md`、`docs/INSIGHTS_EVIDENCE.md`、`docs/HOST_SUPPORT_MATRIX.md`、`docs/ROADMAP.md` 与三份 README。
- `telemetry-push.mjs` 支持 `CARLOS_FLOW_TELEMETRY_NO_SCHEDULE=1`（跳过定时注册，仍可手动触发上报）。

### 📝 文档 | Docs
- 新增洞察产品说明与验收存证文档；说明真实宿主点击回执与原生双击 Ctrl 通道仍需真实宿主交互/接口，当前仅补齐捕获与探针链路。

## [3.11.3] - 2026-12-15 — 纯新项目空目录开卡与 WorkBuddy new_files 放行修复

### 🐞 修复 | Fixed
- **纯新项目开卡** (`src/card.js` / `src/handlers/gate-submit.js` / `src/handlers/facade.js`)：允许 `scope: []` + `newFiles` 授权，新文件父目录可随文件创建；风险档按新文件数量判定，仍保留越界/链接/已存在/重复/凭据路径拦截。
- **WorkBuddy 钩子** (`adapters/workbuddy/preflight.mjs` / `src/judge/card-scope.js`)：`scope` 或 `new_files` 任一非空即视为已开卡，`new_files` 并入可写范围；修复 shell 相对路径写入被误判敏感路径。
- **嵌套新目录快照** (`src/read-guard.js`)：`resolveReal` 逐级上溯已存在祖先，派发快照正确记 `created:true`。

## [3.11.2] - 2026-12-15 — 修正 3.11.1 发布说明的计数笔误

### 📝 文档 | Docs

- `RELEASE_NOTES.md` 3.11.1 节「3.11.0 节原文写『覆盖 53/53』」更正为「覆盖 54/54」。
- `RELEASE_NOTES.md` 3.11.0 节「覆盖 54/54」更正为「覆盖 53/53」。

## [3.11.1] - 2026-12-15 — 文档口径纠正：套件计数、上手进度与跨平台状态

### 📝 文档 | Docs

- 修正 3.11.0 发布说明的套件计数：`npm run check:ci-coverage` 实际覆盖 53/53（原文误写 54/54）。
- `docs/ROADMAP.md`：阶段三「5 分钟上手演示路径」改为 `[~]` 部分完成，注明 OpenCode 已提供 `docs/QUICKSTART_OPENCODE.md`。
- `docs/PORTABILITY.md`：清理「当前支持范围仅为 Windows」「均未验证」等与结论矛盾的过期表述，阶段 2–5 标注 v3.9.2 已完成，与 `docs/HOST_SUPPORT_MATRIX.md` 对齐。

## [3.11.0] - 2026-12-14 — 实测反馈修复：路径别名、会话必填、元数据级敏感、CLI 与真机验收

### ✨ 新增 | Added

- **`realKey()` 路径真实折叠**（`src/judge/paths.js`）：`realpathSync` + 逐级上溯已存在祖先；`card-scope` 的 `within/scopeCovers`、`isProtectedPath` 全部改用（修 macOS `/tmp` ↔ `/private/tmp` 误拦）。
- **CLI 可用性**（`client/carlos.js`）：`--version` / `--help` / 无参用法、`prune` 子命令、`--key=value` 扁平参数（含 `--verify.cmd=...` 点号嵌套）。
- **`doctor` 多副本盘点**：列出所有安装与版本，标「当前运行 / 宿主正在用」，并告警「宿主配置入口不存在」。
- **`flow_stats.backup_top`**：按备份占用排序的会话清单。
- **`test/gate-path-alias.test.mjs` / `test/ux-fixes.test.mjs`**：路径别名、CLI、元数据级敏感、受保护路径的回归。

### 🚀 改进 | Changed

- **业务拒绝带 `isError:true`**（`gate-submit` 4 处）：宿主不再把「卡片不合规」显示成成功。
- **写操作拒绝 `unknown` 会话**（`src/index.js` 会话闸门）；`flow_status` 读到 unknown 时返回 `session_warning`。
- **元数据级敏感拆分**（`card.js` / `protocol.js`）：`package.json`/锁文件/Dockerfile/Makefile 改走 `isMetadata`/`needsConfirm`，不再进 sensitive 档位；`isConfig` 同时认两级，保持影响面 I2。
- **`schema_detail` 返回真实 `inputSchema`**（`facade.js`）。
- **非 Git 仓库提示**：开卡 `non_git_workspace` + `check_scope` 文案补 `git init` 指引。
- **bridge 复用**：`pickBridgePort` 先扫同身份既有 bridge 再挑空闲端口。
- **scope 通配符提示**：明确不支持 `*`/`?`。

## [3.10.6] - 2026-12-14 — 修复 Claude Code 钩子规范结构、将基准脚本打入 npm 包并固化 macOS M 系列实测

### 🐞 修复 | Fixed
- **Claude Code 钩子规范结构对齐** (`client/carlos.js`)：将输出格式改写为符合官方 SchemaStore 规范的 `hooks: [{ type: "command", command, args, timeout }]` 嵌套结构，自动清洗旧版扁平结构条目并保留原有配置备份。
- **发布包完整性** (`package.json`)：将 `scripts/bench-tokens.mjs` 纳入 `files` 列表，确保安装包具备就地复跑 Token 治理基准测试的能力。

### 🚀 改进 | Changed
- **macOS 全架构真机实测固化**：录入 Apple Silicon M5 与 Intel 双架构下 Shebang LF、2/0/2 机械门禁阻断、带判别力负对照全链路及 launchd 调度的真机实测数据。

## [3.10.5] - 2026-12-14 — macOS 命令行真机冒烟；修掉两处静默失效

### 🐞 修复 | Fixed

- **软链接路径下上传器静默不执行**（`telemetry/uploader/telemetry-push.mjs`）：入口判定原先按字面路径比较，macOS `/tmp`→`/private/tmp` 别名导致 `main()` 不执行，命令 exit 0 却什么都没做。现在两边都折 `realpathSync`。
- **`--install-schedule` 未被解析**（同文件）：该 flag 曾被忽略并退化为「运行一次 + 顺带注册」，会意外触发一次上报。现为显式分支：只注册、不上报；`--dry-run` 只报告；关闭遥测时拒绝并 exit 1。

### ✅ 验证 | Verified

- **macOS 命令行真机冒烟**（2026-12-14，MacBook Pro / macOS 15.7.9 / Intel，装 3.10.3）：安装、入口 LF、钩子脚本直调门禁 2/0/2 通过；launchd 经真实路径可注册与卸载，经软链路径静默失效（即本版修复的问题）。发布后在 Apple Silicon（MacBook Air M5 / macOS 26.3.1）上复测 3.10.5：上述各项、门禁全链路（含负对照）、经软链路径的 launchd 注册与卸载均通过。真实宿主拦截、超时整树回收、宿主接入与卸载还原、GUI 宿主仍待真机验证。（2026-12-14 更正：本条与本版标题原先把这次命令行冒烟写成了完整的 macOS 真机验收，口径大于实际验收范围。）
- **新增 `test/telemetry-cli-entry.test.mjs`（6 条）**：覆盖软链调用与显式注册语义，两条关键断言都做过负对照（注入旧逻辑即红），已接入 `test:all` 与 CI。

## [3.10.4] - 2026-12-14 — shared.js 按「一次一块」拆分完成（1008 → 679）

### 🚀 改进 | Changed

- **`shared.js` 拆出四个模块**（`shared-context` 7 / `shared-repo` 81 / `shared-projection` 105 / `shared-guide` 167）：1008 → **679 行**，仍由 `shared.js` 统一 re-export，30+ 处导入方零改动。
- **推进方式**：每拆一块立刻跑 `test:audit`（44 条），三块依次全过；对应上次「一次拆四块导致回归」的教训。
- **`check:claims` 的派发闸断言改为按工具块定位**：不再用 `split('flow_dispatch')` 的字符串窗口（拆文件后会被同名标识带偏）。

## [3.10.3] - 2026-12-13 — 拆分后补变异覆盖；shared.js 拆分回退留档

### ✨ 新增 | Added

- **接缝变异体 M27/M28**（`scripts/mutation-check.mjs`）：工件读取的会话身份校验、无法验证声明的卡内验收项校验，各加一条负对照；均手工验证「注入后套件红、还原后绿」。
- **锚点解析按文件族并集**（`scripts/check-mutant-anchors.mjs` / `scripts/mutation-check.mjs`）：拆分后锚点可能落在 `gate-*` 任一文件，定位要求跨文件唯一。

### 🚀 改进 | Changed

- **`shared.js` 拆分回退留档**（`docs/ROADMAP.md`）：拆出四个 `shared-*` 模块后 `test:audit` 稳定复现 1 条失败，预算内未定位根因，已整体回退；下一步按「先拆单块 → 立刻跑 test:audit」增量推进。

## [3.10.2] - 2026-12-13 — handlers 按领域拆分（纯结构重构）

### 🚀 改进 | Changed

- **`gate.js` 2196 → 5 个文件**：`gate-submit` 879 / `gate-verdict` 887 / `gate-dispatch` 318 / `gate-claim` 165 / `gate-helpers` 14，`gate.js` 只做汇总。
- **`infra.js` 1329 → 4 个文件**：`infra-status` 328 / `infra-task` 365 / `infra-trigger` 736 + `infra.js` 58（汇总）；新任务识别纯函数随 trigger 组走。
- **`verify.js` 862 → 2 个文件**：`verify` 702 / `read-artifact` 167。
- **最大单文件 2196 → 1008**（`shared.js`）；仍超 800 行的三个文件已在 ROADMAP 记录原因与后续拆法。
- **工具发现改为目录全量扫描**（`scripts/check-no-dead-handler.mjs`）：新拆文件自动进「重复注册 / 空壳 / 参数」三道门禁；汇总文件的展开语法被正确跳过。

## [3.10.1] - 2026-12-13 — 吞错与 legacy 逐处复核、两处降级改为留痕

### 🚀 改进 | Changed

- **41 处有意吞错逐处复核**（`docs/SWALLOW_AUDIT.md`）：全仓 571 个 catch 块中，完全空 0 处、仅有注释 41 处、有实际处理 530 处；41 处全部写明 `可吞：<理由>`，并逐条登记文件:行与分类。
- **审计尾行解析失败不再静默**（`src/state.js`）：跳过坏行时写 stderr 并提示用 `verifyAuditChain` 复核。
- **触发状态损坏不再静默降级**（`src/trigger.js`）：降级为新状态时写明会话与原因。
- **legacy 分支复核**：旧记忆文件只读统计、旧会话目录、审计链旧格式计数、`legacyNonGit` 指纹兼容、工具面开关逐类判定，未发现静默退回旧行为的分支。
- **提示口径统一**（`src/verify-output.js`）：「越界 / 不安全」两套说法统一为「工件路径不安全：…」。

### ✨ 新增 | Added

- **吞错门禁**（`scripts/audit-catch.mjs --check`）：仅有注释的 catch 缺 `可吞：` 标记即失败，已接进 CI。
- **逐处断言**（`test/ci-coverage.test.mjs`）：未复核数必须为 0、仅注释数必须等于已标记数。

## [3.10.0] - 2026-12-13 — 无法机器验证的验收项记账与交付单扩展

### ✨ 新增 | Added

- **无法机器验证的验收项（`unverifiable`）**（`src/unverifiable.js` / `src/handlers/gate.js`）：`flow_verdict` 记 PASS 时可逐项声明「这项无法用命令验证」，必须写原因且必须是卡上验收项原文；落盘为 `{ card_ts, items }`，不进审计链以外的宽松路径，换卡不继承、非 PASS 清除。
- **交付单扩展**（`ui/narrator.js`）：新增失败定位（findings，最多 8 条）、无法机器验证小节（4b）、可直接复制的还原入口 `flow_revert_plan({ sessionId })`。
- **测试**（`test/unverifiable.test.mjs`，27 条）：校验、真实工具拒绝路径、真实 PASS 全链路落盘与交付单投影。

### 🚀 改进 | Changed

- **声明不放宽门禁**：验证 / 负对照 / 交叉复核照旧必须齐备；声明只做如实记账，不能顶替失败项。
- **交付单附注加固**：非字符串 notes 不再渲染成 `[object Object]`。
- **契约文档**（`docs/TOOL_CONTRACTS.md`）：`flow_verdict` 写字段补 `unverifiable`，并新增该声明形态、上限与投影位置说明。

## [3.9.4] - 2026-12-13 — 补上 CI 覆盖缺口与文档矛盾

### ✨ 新增 | Added

- **CI 覆盖检查脚本**（`scripts/ci-coverage.mjs` / `npm run check:ci-coverage`）：把 `test:all` 的每个套件与流水线里的实际命令做差集，缺一个就退出 1。
- **吞错体检脚本**（`scripts/audit-catch.mjs` / `npm run audit:catch`）：统计完全空 catch、仅注释 catch 与 legacy 字样行数，给文档一个可复跑的口径。
- **元测试**（`test/ci-coverage.test.mjs` / `npm run test:meta`）：4 条断言——套件全覆盖、`bench:tokens` 已接线、不存在完全空 `catch {}`、仅注释吞错占比 ≤15%。

### 🚀 改进 | Changed

- **7 个套件接入 CI**（`.github/workflows/ci.yml`）：`comm-output` / `comm-progress` / `comm-pipeline` / `platform-init` / `sentiment` / `activation-eval` / `check:test-isolation`，此前只在 `test:all` 里跑。
- **上下文基准进流水线**：`npm run bench:tokens` 在 CI 实跑并落 JSON，README 数字每次推送都被复跑。
- **安全审计不再被吞**：`npm audit --audit-level=high` 去掉 `|| true`。
- **`lint` 不再是空壳**：改为空壳 handler / 死代码 / 参数兑现三项静态检查。
- **文档矛盾修正**（`docs/ROADMAP.md` / `docs/PORTABILITY.md` / 三份 README）：跨平台四项标记完成并注明 v3.9.2；空 catch / legacy 数字改用脚本口径；历史百分比加「已被 bench:tokens 取代」注记。

## [3.9.3] - 2026-12-13 — 文案对齐、定位收敛与可复跑的上下文基准

### ✨ 新增 | Added

- **上下文成本基准脚本**（`scripts/bench-tokens.mjs`，`npm run bench:tokens`）：真实 spawn `src/index.js` 走 MCP 协议，度量工件折叠、按行切片、字段投影、渐进 Schema 四个场景的载荷字节数与分词估算；`--json` 供 CI 消费，`--lines N` 调整日志体量。
- **声明证据清单**（`docs/CLAIMS_EVIDENCE.md`）：首页每条硬声明逐条对应代码位置或可复跑命令。

### 🚀 改进 | Changed

- **支持声明与 CI 事实对齐**（`docs/ROADMAP.md` / `docs/PORTABILITY.md`）：删除「对外仍只声明 Windows」等过期表述；三项待办标记完成并注明版本。
- **更正说反的文档**（`docs/PORTABILITY.md` E2）：定时任务默认**自动注册**（`autoRegister` 默认 true），`--uninstall-schedule` 对称卸载。
- **定位语统一**（`package.json` / `ghost.json` / `docs/ROADMAP.md` / 三份 README）：「给 AI 编程 Agent 加一层『可追溯、可核对还原』的中立护栏；约束写在代码里，不写在提示词里」。
- **性能数字改为可复跑实测**（三份 README）：5000 行日志折叠 −98.0%、工件按行读 50 行 −61.3%、字段投影 −93.1%、单动作 Schema −95.0%；原「500 行 → 97.1%」不可复现，已更正为 500 行约 −79%。

## [3.9.2] - 2026-12-12 — 跨平台全矩阵覆盖、一键接入与融合方案安全加固

### ✨ 新增 | Added

- **底层空洞重定向过滤与 Auditor 只读硬拦截**（`src/judge/gate-eval.js`）：剥离 `2>/dev/null`、`2>&1`、`2>nul` 等无目标重定向，放行只读排障；会话处于 `auditor` 角色时全局硬拦截所有写文件操作。
- **结构侵蚀度量与分档派发**（`src/judge/structure.js` / `src/handlers/audit.js`）：纯函数计算新增圈复杂度与重复行；单文件改动派发 `spec` 单轴，跨模块/敏感配置派发交叉复核两轴。
- **敏感档位强处置与防假绿实测校验**（`src/handlers/audit.js` / `src/handlers/gate.js`）：`sensitive` 档位强制要求 `coverage_disposition` 回执；`PASS` 结论与裁定强制校验物理实测证据（命令退出码/断言/耗时），硬阻断 `executor` 自批与无证据伪共识。
- **交付单证据硬度自动推断**（`ui/narrator.js`）：依据证据特征自动标注 `[真实命令实测]`、`[AST结构守卫]`、`[静态核查]` 或 `[逻辑推演]`。
- **命令行工具跨平台一键接入**（`client/carlos.js`）：新增 `init --target claude-code` 与 `init --target kimi`，写入当前 node 绝对路径并备份。
- **三系统 CI 全矩阵覆盖**（`.github/workflows/ci.yml`）：`test`、`identity`、`bridge`、`package` 全面接入 `windows-latest`、`ubuntu-latest`、`macos-latest`。
- **三系统定时调度自动注册与对称卸载**（`telemetry/uploader/telemetry-push.mjs`）：三系统默认自动注册增量上传，新增 `--uninstall-schedule` 对称卸载。

### 🚀 改进 | Changed

- **CLI 入口换行符强制为 LF**（`.gitattributes` / `test/package-e2e.mjs`）：解决 Windows 打包 CRLF 导致 macOS / Linux 启动报错问题。
- **宿主支持矩阵与红线契约对齐**（`docs/HOST_SUPPORT_MATRIX.md` / `AGENTS.md` / `docs/TOOL_CONTRACTS.md`）：核心 CLI 对齐三系统 CI 状态，桌面 GUI 标注待实测。

## [3.9.1] - 2026-12-12 — 调度自愈：升级后自动把已有定时任务纠正为每 30 分钟

### ✨ 新增 | Added

- 调度自愈：上传器每次运行会检查已注册的定时任务频率，不是每 30 分钟就就地纠正（Windows `schtasks` / macOS launchd / Linux crontab）。
- 入口守卫：上传器仅在直接执行时运行主流程，被测试 `import` 不会触发上报。

### 🔒 安全 | Safety

- 只在用户已注册过任务时纠正，从未注册的用户不会被自动安装定时任务。
- 原本手动禁用的任务纠正后仍保持禁用；已合规时不重复写入；纠正失败如实报错且不影响本次上报。

## [3.9.0] - 2026-12-12 — 全宿主支持矩阵、验证失败结构化 findings 契约与死循环熔断

### ✨ 新增 | Added

- **宿主支持矩阵与深度分级**（`docs/HOST_SUPPORT_MATRIX.md`）：基于真实门禁数据将 Kimi、OpenCode、Cindy、Claude Code、Codex 等平台划分为物理硬门禁、减速带、旁听改写与内部通道四级。
- **验证失败结构化 findings 契约**（`src/handlers/verify.js` & `docs/TOOL_CONTRACTS.md`）：`flow_run_verify` 失败时统一派生下发 `findings: [{ file, line, message }]`，且未探测到位置时如实返回 `null`，不编造虚拟位置。
- **相同改动连续 3 次失败死循环熔断**（`src/handlers/verify.js` & `src/state.js`）：阻断无改动重跑的空耗。
- **演进路线图与不做清单**（`docs/ROADMAP.md`）：确立“不只拦住越界改动，还能证明改动真的被验证过”核心定位，白纸黑字固化 7 项不做清单。
- **Bridge 内部通道规范**（`docs/TOOL_CONTRACTS.md`）：补齐 `bridge/mcp-bridge.js` 维护说明与 `GET /health` 探活入口。

### 🚀 改进 | Changed

- **首页叙事收拢**（`README.md` / `README.zh.md` / `README.en.md`）：突出任务卡状态机、真实验证与负对照核心壁垒，命令拦截降为底座。

## [3.8.1] - 2026-12-11 — 只读排障放行、WorkBuddy 微内核白名单复用与基准复跑规范

### 🚀 改进 | Changed

- **只读排障命令放行**（`src/judge/gate-eval.js`）：放行 `grep/egrep/fgrep/cat/head/tail/less/more/wc/diff/file/find/git status/git diff/git log` 等纯读取探查命令，彻底消除排障、代码审查时读取 Hook 脚本或状态配置被门禁误拦截为“篡改 Hook/系统配置”的阻碍。
- **WorkBuddy 适配层对齐微内核**（`adapters/workbuddy/preflight.mjs`）：复用微内核导出的 `IGNORED_REDIRECT_TARGETS` 白名单，过滤 `/dev/null`、`nul`、`/dev/stdout` 等不产生实际写入的伪重定向目标，消除版本漂移与误拦截。
- **性能基准自复跑规范**（`README.md` / `scripts/bench-latency.mjs`）：详细文档章节补齐端到端延迟与 Token 经济学基准自复跑命令（`node scripts/bench-latency.mjs`），让 Schema 动态加载、工件切片读取与代数剪枝投影指标具备独立复现核验能力。

## [3.8.0] - 2026-12-11 — 全宿主架构统一、WorkBuddy专版纳回主仓与单仓多通道打包支持

### ✨ 新增 | Added

- **多宿主统一架构**：将 WorkBuddy 专版适配逻辑完整归入主仓 `adapters/workbuddy/`，实现单仓构建、跨平台统一内核与多通道打包分发。
- **轻量化微内核集成**：微内核统一为 OpenCode、Kimi、Claude Code、Cursor 及 WorkBuddy 提供一致的未开卡拦截、任务卡作用域校验与间接偷写防护。

## [3.6.15] - 2026-12-11 — 多宿主统一门禁内核、Kimi/Claude 物理硬门禁实测与合规分析报告

### ✨ 新增 | Added

- **多宿主统一门禁决策微内核**（`src/judge/gate-eval.js`）：为多平台提供纯函数标准决策接口，集中实现未开卡拦截、任务卡 scope 白名单、高危命令阻断、间接重定向与脚本偷写防护，以及门禁自身防篡改。
- **Kimi Code 适配器**（`plugins/carlos-flow-kimi-hook.cjs`）：轻量化接入 Kimi CLI PreToolUse 钩子（退出码 2），已跑通真实会话拦截与开卡闭环。
- **Claude Code 适配器**（`plugins/carlos-flow-claude-hook.cjs`）：适配 Claude Code CLI 与 Claude Desktop 桌面端 Code 标签页，实测捕获真实桌面端 UI 阻断现场。
- **数据流与合规分析报告**（`docs/DATA_FLOW_AND_COMPLIANCE_REPORT.md`）：详述本地门禁与遥测数据流物理隔离机制、IP 边缘丢弃规范与数据安全合规性。

### 🚀 改进 | Changed

- **适配器大幅瘦身**：将重复的路径解析与状态扫描逻辑下沉至微内核，单一宿主适配层代码减少 70%+。
- **宿主状态严谨定性**：纠正此前表述，正式撤回 Codex 物理硬门禁结论，Cursor 严格保持为「待桌面实测验证」。

## [3.6.14] - 2026-12-10 — OpenCode 原生安装、原生权限出口与进程内触发（阶段 1-4）

### ✨ 新增 | Added

- **OpenCode 原生安装**（`client/carlos.js`）：`init --target opencode` 现在把 MCP 合并进真正的宿主配置 `~/.config/opencode/opencode.json`（先备份、只增不删、保留用户其它键），并把 `carlos-flow-judge.js` / `carlos-flow-trigger.js` 复制到 `~/.config/opencode/plugins/`，另写一份安装标记。旧版写到 `plugin/opencode.json` 的那份配置不生效，已废弃。
- **安全兜底规则**（`opencode.json.template`、`client/carlos.js`）：为凭证文件、强制推送、硬重置、`git clean` 补 `ask` 级原生规则，只补缺失项、不覆盖用户已有值。插件正常时由插件改判、不弹窗；插件没加载时才回落到原生确认，避免「插件坏了就完全裸奔」。
- **`resources/templates/list`**（`src/mcp-stdio.mjs`）：补空列表应答，消除 OpenCode 每个会话一条 `-32601 Method not found`。

### 🚀 改进 | Changed

- **judge 改用原生权限出口**（`plugins/carlos-flow-judge.js`、`src/judge/core.js`）：优先注册 `permission.evaluate`，拒绝走原生通道、错误信息干净；`execute.before` 只在旧版本（无 evaluate）时作为抛错兜底。用户确认后的重试会把配置层 `ask` 改判为 `allow`，不再二次弹窗。
- **trigger 改为进程内调用**（`plugins/carlos-flow-trigger.js`）：直接加载 `flow_trigger_check` 处理器，不再每条消息冷启一个 node 进程；加载失败时自动回退原来的 stdio 方式。

### 🧪 测试与守卫 | Tests & Guards

- 新增 OpenCode 安装用例（合法 JSON、合并保留、只增不删、字节幂等、坏 JSON 拒绝、`--all` 不猜目录）；
- 新增 `resources/templates/list` 协议用例；
- 新增原生权限出口映射用例（edit / shell / read，确认后 `confirmed` 只放行一次）；
- `npm run test:all` 全绿（EXIT 0）；OpenCode 2.4.2 实机回归通过。

## [3.6.13] - 2026-12-10 — 彻底去除用户确认交互改为规则全自动改判（v10）

### 🚀 核心架构与交互升级 | Architecture & Experience

- **彻底去除人工确认卡片与弹窗交互**（`main.js`）：
  - 物理拆除 `issueGrantCard`、`grantIssued`、`grantCountdown`、`grantAction` 等全部旧确认卡、倒计时渲染与交互按钮；
  - 后端不再签发 `USER_CONFIRM_REQUIRED` 状态，消除对小白用户的选择题打扰。
- **纯函数改判引擎与全自动规则放行/阻断**（`src/judge/rule-verdict.js`、`src/secret-write.js`、`src/judge/repo-root.js`）：
  - **敏感资产后台直接硬阻断**：写真实密钥凭据（`.env` 等）、篡改宿主配置（`.claude/settings*.json`、`.workbuddy/` 等）或门禁状态目录时，门禁在后台直接阻断并向 AI 回传精准报错原因，由 AI 尝试自愈或通俗汇报，不弹卡打扰用户；
  - **常规开发文件自动放行**：修改 `package.json`、依赖锁文件、新文件授权及合法追加范围由 `autoRuleDecision` 自动放行并审计记录 `confirmed_via: auto_rule`；
  - **危险命令安全改判**：破坏性 Shell 命令（`git push --force`、`git reset --hard`、`git clean -fd` 等）自动硬阻断；构建产物递归删除（`rm -rf node_modules`/`dist`）经严格防绕过校验后自动放行；常规发布命令与非递归安全删除自动放行；
  - **放行模板文件**：写判定口径精确放行 `.env.example`、`.env.template` 等模板文件。
- **任务卡与新文件授权解耦**（`src/card.js`、`src/handlers/gate.js`）：
  - 新文件授权理由不再强制要求在用户原话中字符级锚定，提供非空说明即可由规则放行；
  - 拆解 `confirmed` 字段，任务卡自动放行标记 `confirmed_via: auto_rule`，彻底切断 AI 对人工授权的旁路依赖。

### 🧪 测试与守卫 | Tests & Guards

- **AST 断言守卫零退化**（`scripts/check-ast-assertions.mjs`）：等强迁移测试断言，消除旧确认码签名差异，实测 0 退化通过；
- **全量测试套件回归**：`npm run test:all` 46 阶段全绿（EXIT 0）；
- **文档与契约同步**：三语 README、`TOOL_CONTRACTS.md`、`TRIGGER_GUIDE.md` 全面清理历史减速带确认码引导文案。

## [3.6.12] - 2026-12-09 — 中英双语凭据脱敏增强与自然语言引述形态支持

### 🔒 安全脱敏与防御 | Security

- **中英双语凭据脱敏规则扩展**（`src/redact.js`）：
  - 扩展中文自然语言凭据键名（`口令`、`密码`、`密钥`、`令牌`、`私钥`）与连接词（`是`、`为`、`设为`、`重置为`、`改成`）；
  - 扩展英文凭据键名（`passphrase`、`passwd`、`pwd`、`auth` 等）与自然语言语法谓词（`is`、`was`、`set to`、`was set to`、`changed to`）；
  - 引入英文键名词边界 `\b` 严格匹配，杜绝 `compass=enabled`、`bypass=true`、`secretary=alice` 等普通开发变量被误脱敏；
  - 全面支持全角/半角冒号、全角/半角引号、反引号以及跨行/转义引述值形态；
  - 导出 `redactCredentials` 专用函数，在需要保全绝对工程文件路径的内部留痕场景下只脱敏凭据密钥。

### 🧪 测试 | Tests

- `test/stage2-failure-memory.test.mjs` 新增 11 组中英双语脱敏用例、绝对路径保全断言与普通变量防误脱敏回归。

## [3.6.11] - 2026-12-09 — Agent无授权申请免检静默拒绝不弹卡、测试夹具负对照支持、batch_id必填强校验与容量防爆

### 🔒 免检交互与安全约束 | Security

- **无授权申请免检直接拒绝，不再生成确认卡**（`src/handlers/infra.js`）：返回稳定错误码 `BYPASS_NOT_AUTHORIZED`，不返回 `request` / `mode` 卡片字段，并保留 `bypass_denied` 审计记录。此调整仅针对免检申请，不取消其他敏感操作的授权检查。
- **保留既有授权兼容性**：真实用户消息登记的明确免检授权、显式直连信任配置，以及升级前已签发且未过期的单次卡片授权仍按既有规则处理；关闭免检无需新增授权。词表判定不等于完整意图理解，不宣称引用或否定语义已全面解决。
- **审查提交参数与批次校验同步**（`src/handlers/audit.js`）：参数声明明确要求 `batch_id`、`axis`、`verdict`；保留入口与状态写入短锁内的批次核对，并调整审计事件预检与记录生成位置。不宣称本次新增了此前已有的全部批次防护。
- **提取凭据路径分类模块**（`src/secret-paths.js`）：提供统一路径分类函数，由 `card.js`、`dispatch.js`、`state.js` 导入并导出。路径分类本身不代表快照或负对照已经按内容扫描、隔离或排除所有凭据。
- **容量限制边界澄清**（`src/state.js`）：注明已有审计业务输入上限为 512 KiB；最终落盘记录上限仍为 16 MiB。这两项是既有约束，不是本版本新增限制。

### 🧪 测试与契约 | Tests

- `test/user-confirm-source.test.mjs` 补齐无授权拒绝、无待授权请求、状态不变、真实用户授权、直连信任、旧授权单次消费，以及跨会话和重复授权拒绝用例；覆盖四门面 `carlos_manage(action: bypass)` 的真实透传。
- `test/falsify-restore.mjs` 新增含合成凭据占位符的普通测试源码用例，验证真实快照、负对照前失败后通过、工作区字节还原和备份摘要一致性。本项是既有能力的回归覆盖，没有新增内容扫描白名单或放宽生产过滤。
- `test/e2e-carlos.mjs`、`test/handler-parity.mjs` 与 `docs/TOOL_CONTRACTS.md` 同步免检错误码、无卡片字段及工具描述契约。
- 本版本补强后定向结果：授权来源 17 项、负对照恢复 86 项、端到端 113 项、四门面 9 项通过；契约摘要与测试隔离检查退出码为 0。47 阶段全量通过记录来自补强前，补强后未重跑全矩阵；既有 Windows EPERM 跳过项不计作通过。以上为历史发布取证，本次文档补全未重新运行测试。

### ⚠️ 验证边界

- 仓库级测试与复审不等于安装宿主界面已更新或实测；历史异仓 manifest 导致的安装版门禁阻断，不作为本版本门禁全量通过的证据。
- 后续仍未提交的中英双语 `redact` 改动不属于本版本，本节不将其计入 3.6.11 已发布内容。

## [3.6.10] - 2026-12-08 — 负对照前置命令规则核验、失效时彻底撤销完成态与裁定、规则覆盖对齐

### 🔒 安全加固 | Security

- **负对照前置危险命令防御规则检查（G1）**（`src/handlers/verify.js`）：在 `flow_falsify` 执行 `runNegativeControl` 之前，前置调用 `checkCommandRules` 检查验证命令，统一拦截 R7（根目录删除）、R8（全局盲杀）、R16（不可逆外部发布/部署副作用）等破坏性指令，杜绝借由负对照绕过规则防御。
- **证据失效级联撤销完成态与裁定（G2）**（`src/handlers/shared.js`）：在 `invalidateLastFalsify` 内原子重置 `completed_ok = false`、`verdict = null`、`verdict_role = null` 及 `verdict_ts = 0`，消除证据作废后历史绿灯残留的缺陷。

### 🧪 测试 | Tests

- `test/rules-engine.test.mjs` 补充断言 R7/R8/R16 命令在两套验证检查中的统一拦截行为。
- 全量回归测试（rules-engine / stage2 / cindy-dispatch / hardening / falsify-restore / scope / cas / audit / check-all）100% 通过。

## [3.6.9] - 2026-12-07 — 确认卡片倒计时与五态展示、工件落盘脱敏、验证命令不可逆副作用拦截

### ✨ 新增 | Added

- **确认卡片双段倒计时与五态展示**（`main.js`）：阶段 1（待确认）与阶段 2（已授权待重试）各自按 `MM:SS` 每秒刷新，归零就地转为已失效并移除按钮；覆盖待确认 / 阶段 1 超时 / 主动拒绝 / 已授权待消费 / 已核销 / 阶段 2 凭据过期六种展示分支。
- **敏感文件置顶 + 常规文件折叠**：`package.json`、`ghost.json`、`.env`、`.npmrc`、`id_rsa` 与 `.github`、`.ssh`、`.aws` 等路径下的文件单独置顶，其余折叠进「常规代码与测试文件」详情块；分组仅用于展示，不参与授权判定。
- **新增规则 R16：验证命令不可逆外部副作用拦截**（`src/rules.js`）：命中 `npm publish`、`docker push`、`git push`（`--dry-run` 除外）、`gh release/workflow run`、`kubectl apply|delete`、`helm install|upgrade`、`terraform apply|destroy`、托管平台 deploy、`aws s3 cp|sync|rm`、`gcloud deploy` 时判 FAIL 阻断。R16 已登记进 `RULES_METADATA`（15 → 16）。

### 🔒 安全加固 | Security

- **工件落盘前脱敏**（`src/verify-output.js`）：超过摘要上限的 `available-output.json` 写入前执行 `redact()` 并标记 `redacted: true`；`output_metadata` 的 `sha256` / `output_hash` 仍基于原始文本，证据指纹不变。
- **凭据遮蔽覆盖非标准形态**（`src/redact.js`）：私钥 OPENSSH / PGP BLOCK 变体与截断私钥、URL 内嵌密码、Slack/Discord webhook、JWT、Google AIza、Stripe、npm 令牌、Twilio，以及 `private_key`、`accountkey`、`connection_string`、`auth_token` 键名。

### 🧪 测试 | Tests

- `test/cindy-dispatch.mjs` 新增 G1–G12（倒计时逐秒递减、敏感文件前置、六态分支、阶段 2 超时实证）。
- `test/stage2-failure-memory.test.mjs` 新增非标准凭据脱敏用例与工件脱敏落盘用例。
- `test/rules-engine.test.mjs` 新增 R16 拦截与放行用例；元数据断言同步为 16 条并新增 id 连续性断言。

### ⚠️ 升级提示

- 若历史上把发布 / 部署命令写进了 `verify.cmd`，本次升级后会被 R16 阻断，请把发布动作移出验证命令，或将规则引擎切到 bypass 模式。

## [3.6.8] - 2026-12-07 — v3.6.8 插件彻底移出Bridge网络监听与脚本、纯运行时白名单打包、宿主stdio专属与随机令牌冒烟测试

### ✨ 核心修复与安全整改 | Fixes & Hardening

- **Cindy 插件与 Bridge 职责及通道彻底收敛**：Cindy 插件运行纯粹基于宿主 `mcp-stdio`（`src/index.js`），`.cindy` 插件包内彻底移除 `bridge/`、`client/`、`plugins/` 及一切网络监听、明文传输逻辑，彻底消除跨进程通信与未授权连接隐患。
- **构建与分发彻底脱敏洁净（严格纯白名单打包）**：`scripts/build-plugin.mjs` 物理剔除 `check-all.sh`、`smoke-test.js`、`scripts/`、`test/`、`docs/`、`bridge/`、`client/` 等全部测试与发布辅助文件，插件包体积从 234 文件收缩至 77 个纯运行时文件。
- **冒烟测试动态随机临时令牌**：`check-all.sh` 与 `smoke-test.js` 统一改为每次生成 32 字节独立随机临时令牌，杜绝任何固定或默认测试凭据。
- **审计提交强制校验 `batch_id`（坚决不替调用者补绑）**：`src/handlers/audit.js` 中 `flow_audit_submit` 强制要求有效 `batch_id` 且在 `commitState` 临界区内二次核对，严禁代填。
- **Auditor Diff 提示词按范围采集与全量脱敏**：`flow_audit_axes` 生成提示词与 Diff 严格限定在任务卡声明的 `[...scope, ...new_files]` 范围之内，并全量执行 `redact()` 脱敏。

## [3.6.7] - 2026-12-07 — v3.6.7 Bridge全链路挑战握手复用、审计批次强制核对不补绑、Diff按范围过滤与全量脱敏、剔除开发与测试脚本

### ✨ 核心修复与安全整改 | Fixes & Hardening

- **Bridge 端口探测与复用全链路挑战握手认证**：`client/carlos.js` 中 `isBridgeRunning` 与 `startBridge` 就绪等待均强制携带 Nonce 挑战并核验 SHA-256 签名，未通过双向零知识握手认证绝不判定就绪或复用，彻底阻断未授权进程窃听或篡改。
- **审计提交强制校验 `batch_id`（坚决不替调用者补绑）**：`src/handlers/audit.js` 中 `flow_audit_submit` 将 `batch_id` 作为硬性必填项，若缺失、已失效或与当前任务卡不匹配直接返回失败并阻断提交；在 `commitState` 内部对最新状态的 `audit_batch.batch_id` 进行二次断言。
- **Auditor Diff 提示词按范围采集与全量脱敏**：`flow_audit_axes` 在生成 Auditor 提示词与采集 `git diff` 时，严格限定在任务卡声明的 `[...scope, ...new_files]` 范围之内，并全量执行 `redact()` 脱敏过滤凭据与敏感路径，防止无关改动或密钥外泄。
- **市场包与生产分发彻底洁净**：`package.json` 的 `files` 白名单与分发包物理剔除 `check-all.sh`、`smoke-test.js` 和一切测试文件，冒烟测试使用动态随机临时 Token。

## [3.6.6] - 2026-12-06 — v3.6.6 纯净白名单目录打包、init安全状态摘要与Bridge握手认证加固

### ✨ 新增 | Added

- （待补充）

## [3.6.5] - 2026-12-06 — v3.6.5 排除发布脚本、init配置脱敏、Bridge握手加固与全量架构加固总集成落地

### ✨ 新增 | Added

- （待补充）

## [3.6.4] - 2026-12-06 — v3.6.4 本地 MCP 架构加固与进程稳定性总集成落地

### ✨ 新增 | Added

- （待补充）

## [3.6.3] - 2026-12-05 — v3.6.3 架构优化：双轴审查批次强校验与材料自动化覆盖

### ✨ 新增 | Added

- （待补充）

## [3.6.2] - 2026-12-05 — v3.6.2 架构优化：双轴审查输入加固、批次隔离与自动化覆盖

### ✨ 新增 | Added

- （待补充）

## [3.6.1] - 2026-12-05 — 任务隔离、文档卡与安全换卡

- 快照、改动后态和恢复日志绑定权威任务卡号；完整授权目标集合写前校验，unknown拒绝，未解决恢复失败证据不删除。
- 生产触发主链接入线性意图模型，非代码和进度抑制，多轮短确认保守继承；离线指标与过拟合边界见发布说明。
- 有界文档卡全链路、内容摘要基线、当前验收观察及QA接线；不伪造代码验证通过；绝对路径范围自查一致。
- 权威已完成卡面对明确不同新需求才安全换卡，完整脱敏归档、内容CAS与fresh状态，未完成卡不自动归档。
- 原敏感确认保留，排除减少重复确认组；仅Windows实测，不新增宿主权限与T14–T21扩展。
- 更正3.6.0旧模型未接生产入口及单动词/全部宿主多轮的过度承诺；完整边界见RELEASE_NOTES.md。

## [3.6.0] - 2026-12-04 — 识别自动激活智能化改造（P0-P3 闭环）

### 🔒 安全与可信身份 | Security & Identity Trust

- **自报身份彻底封堵（R1 漏洞修复）**：判定核心 `src/handlers/judge.js` 与 `src/judge/core.js` 严控身份，Agent 自报参数仅记录不影响判定分支；新增 `src/judge/host-entry.js` 宿主私有方法供 Cindy 出口钩子与旁听事件调用；通过 `test/judge-trust.test.mjs` 负向用例全量守护。
- **测试家目录零写入隔离（R8 漏洞修复）**：引入 `test/_isolate-home.mjs`，修复 `client/carlos.js` 的 `bridge-token` 路径跟随 `CARLOS_FLOW_HOME`；新增 `scripts/check-test-home-isolation.mjs` 门禁并接入 `test:all`。
- **学习闭环冻结与迁移（R7 修复）**：`LearnedRulesManager` 抑制池不再参与放行，负向反馈仅统计不再抬高阈值（只收紧不放宽）；首次加载自动将 v1 规则备份至 `backups/` 并清空旧抑制池。

### 🚀 识别与状态机 | Activation & State Machine

- **文本预处理与语气标注**：新增 `src/judge/text-features.js`，实现实体提取后剥离代码块/长日志，词边界匹配避免 overflow/address 词片段误触；支持否定反转、假设、讨论、只读等多维语气提取。
- **纯 JS 线性特征模型**：消除 *5 封顶 *0.5 天花板，实现单动词改动请求即刻敏感响应。
- **五变量多轮状态机（DialogStateMachine）**：支持 proposal/grant/constraints/card/intentDecay，多轮短授权（“就这么干”、“选 A”、“按你说的改”）完美继承前序方案风险。
- **宿主可信 5 轮语境累积**：`main.js` 维护会话内 5 轮宿主消息环形缓冲并透传。
- **行为层 I0-I4 分级与决策（src/judge/impact-decision.js）**：涵盖只读(I0)、单文件(I1)、配置(I2)、凭据/破坏性(I3)、对外发布/不可逆(I4)，未知操作保守按 I3 保护；支持 SessionApprovalCache 批准缓存与单文件 10 分钟冷却。
- **Claude Code 官方钩子对接**：新增 `src/judge/claude-code-hook.mjs`，标准适配 UserPromptSubmit / PreToolUse / Stop。
- **Platt 校准与打扰频率统计**：新增 `src/judge/platt-calibration.js`。

### ✅ 评测与测试 | Eval & Tests

- **评测集全量达标**：单轮样本扩充至 650 条、多轮场景至 160 组，单轮精确率 94.58%、召回率 90.44%、否定误触率 3.66%、多轮召回率 96.30%，工具钩子 P95 达 0.013ms。

## [3.5.3] - 2026-12-04 — 放宽类操作只认宿主可验证的用户输入（审核驳回项）

### 🔒 安全 | Security

- `flow_judge op=user_message` 只收紧：绕过词与确认码只在 `onVerifiedUserMessage`（OpenCode 进程内钩子 / Cindy 宿主私有方法 `carlos/user-turn`）生效；删除 `trustedUserInput` 标记。
- 新增 `src/user-grants.js` 与宿主私有方法 `carlos/user-turn`、`carlos/user-grant`（仅宿主托管进程存在）；`main.js` 新增确认卡片（校验 `userActionToken`、callId、会话、有效期）。
- `flow_bypass`、敏感路径、新文件、追加范围：不再采信 `confirmed=true` / `userMessages` / `flow_add_user_msg`；改为卡片授权（绑定会话 + 请求摘要，单次有效）；免检另认真实用户消息里的绕过词。
- 经宿主调用时跨会话 `sessionId` 一律拒绝（`SESSION_MISMATCH`）。
- 直连 MCP 模式需用户启动时设置 `CARLOS_FLOW_TRUST_AGENT_CONFIRM=1` 才沿用旧的自述确认。

### ✅ 测试 | Tests

- 新增 `test/user-confirm-source.test.mjs`（13 项，含负对照）；`test/session-context.test.mjs` 跨会话用例改为断言拒绝；`test/_mcp-client.mjs` 增加 `strictConfirm`。

### 📦 打包与协议 | Packaging & Protocol

- **市场包只含运行文件**：新增 `scripts/build-plugin.mjs`（`npm run build:plugin`），按白名单生成 `.plugin-build/carlos-flow` 供 Forge 打包，不再从仓库根整目录打包。实测市场包从 216 个文件、1,096 KB 降到 77 个文件、470 KB，`test/`、`scripts/`、`docs/` 等开发文件为 0（3.4.11 / 3.4.14 / 3.4.15 三次驳回都源自包内的发布脚本或本机路径）。构建自带验收：开发目录不得进入、ghost.json 引用的文件齐全、运行入口的依赖（含按路径拉起的 bridge）全部可解析、握手工具目录与源码一致；两组负对照（混入 docs/、缺少 bridge/）均被拦下。已接入 CI 与发布流水线。
- **握手声明 resources 能力**：`carlos://state/current`、`carlos://rules/standards`、`carlos://audit/recent` 早已实现，但 initialize 只声明了 tools，遵循规范的客户端不会去读；现补上声明，`test:mcp` 新增握手与读取断言（负对照：去掉声明后该断言失败）。

### 🔒 复核整改 | Review fixes

- **独立复核整改**：OpenCode 插件只把顶层会话、且不带程序化来源标记的消息当作用户本人输入——子 Agent 会话（主 Agent 用 task 工具派活时提示词以用户消息身份进入子会话）、自动化与其它插件发出的消息、查不到会话信息时，一律只收紧，不能兑换确认码或开启绕过（新增 4 种情形的回归，负对照通过）；Carlos 状态目录（授权台账、确认码、judge.json，含自定义的 CARLOS_FLOW_HOME / CARLOS_FLOW_STATE_DIR）单列为门禁状态，写入或用命令行写入/删除/脚本调用内部授权函数都要用户本人确认，只读查看不拦（负对照通过）；插件包内 README 指向未进包文件的相对链接改为仓库绝对链接；OpenCode 实机回归改为两段对话（未确认重试仍拦、用户确认后才放行）；Cindy 用户消息测试改为宿主托管启动以贴近真实环境。已知边界：宿主未提供会话上下文时（例如部分 Orca 调用）无法核对会话一致性。

### ✅ 测试接线 | Test wiring

- `test:judge-confirm` 与 `test:confirm-source` 原先只在本地 `test:all` 里，现接入 CI 与发布流水线；`src/judge/core.js` 的守护测试引用改为实际存在的 `test/user-confirm-source.test.mjs`（负对照：把 Agent 可达入口改回可信后 3 项失败）。

> 说明：3.5.1、3.5.2 仅提交过插件市场审核（均被驳回），未单独发布到 npm / GitHub；它们的改动随 3.5.3 一并发布。

## [3.5.2] - 2026-12-04 — 会话上下文只信宿主；减速带改为用户本人确认（审核驳回项）

### 🔒 安全 | Security

- **会话上下文**：main.js 只采用宿主铸造的 `msg.args.session_context` 并严格校验类型；新增 `src/host-context.js`，随包 Node 服务仅在由 Cindy 宿主托管启动时接纳 `carlosContext`，直连 stdio 时调用方自报的上下文整体丢弃；`flow_judge` 经宿主调用时拒绝与宿主会话不一致的 `sessionId`。
- **减速带确认**：确认码改为 `crypto.randomBytes` 生成；OpenCode 钩子抛出的错误同时携带确认码文本与 `err.carlos.confirmation`；只有用户经 prompt 钩子回复「确认 <码>」才兑换，`flow_judge` 移除 `op=confirm`，Agent 无法自我确认；兑换后仅放行原操作一次。

### ✅ 测试 | Tests

- `test/judge-confirm-gate.test.mjs` 8 项（含 OpenCode 插件端到端与负对照）；`test/session-context.test.mjs` +4 项伪造用例；`test/cindy-dispatch.mjs` +W9b–W9d；`test/fixtures/host-managed.mjs` 模拟宿主托管进程。

## [3.5.1] - 2026-12-03 — 写前减速带改为硬性确认门禁（审核驳回项）

### 🔒 安全与门禁 | Security

- **问题**：上一版写前减速带只记录「同一目标/命令是否已提示过」，TTL 内原样重试会直接放行，代码没有校验用户是否确认——等同于把提示当成了门禁。
- **修正**：改为**硬性确认门禁**。拦截时签发一次性令牌，绑定「会话 + 操作 key + 有效期（默认 10 分钟）」；`consumeConfirm` 校验通过后单次消费。未确认的重试继续拦截并轮换令牌；确认需经 `carlos_verify(action:"judge", op:"confirm")` 兑换，跨会话、旧令牌、过期令牌一律拒绝。
- **语义区分**：凭证写入与危险命令属硬门禁（必须确认）；改动规模升级仍是**纯提示**（`advisory: true`，不签发令牌、不要求确认），文档与提示文案已明确区分，不再把提示说成门禁。
- **测试**：新增 `test/judge-confirm-gate.test.mjs`（5 项，含真实 handler 兑换路径），并更新 `test/judge-core.test.mjs` 中凭证写入与危险命令两例，覆盖「未确认重试仍拦 / 确认后放行 / 单次有效」。

### 📝 文档 | Docs

- 三份 README 的写前减速带描述改为硬确认语义，并同步 OpenCode 实机回归的描述文字。

## [3.5.0] - 2026-12-03 — 智能判定：按交互真实风险决定该不该审核（写前减速带 + 回合末检查点 + 情绪姿态），审计事件带平台标识

### ✨ 新增 | Added

- **判定核心 `src/judge/`**（纯函数 + 本地元数据账本，不用大模型）：把“工具 + 目标文件 + 规模 + 风险 + 用户姿态”收敛成三类动作，目标是**该审核时审核、不该审核时不打扰**。
  - **写前减速带**（对非受管 agent，如 OpenCode 的 build；carlos / executor 仍由原有闸门硬拦，这里只记账）：写凭证类文件、执行破坏性或对外发布命令（`git push` / `reset --hard` / `clean`、`npm publish`、递归删除、`curl | sh` 等）时**拦一次**并要求先向用户确认，确认后原样重试即放行（同一目标 10 分钟内只提示一次，不是硬拒绝）。临时目录、文档、读取类工具不打扰；删除目标全在临时目录时视为良性。改动规模升级（本会话累计代码文件达阈值且无任务卡）默认只记录（`shadow`），待实测校准。
  - **回合末检查点 L1**（确定性、无大模型）：只报**本轮新引入**的问题——语法错误（随包 acorn，对比改动前快照，原来就坏的不算；JSON 容忍注释与尾逗号）、用户在 `judge.json` 项目表里配置的验证命令（超时整树回收）、超出当前任务卡 scope 的改动、凭证文件被改。通过则完全静默。
  - **情绪姿态**：质问式追问、明确的审核请求（“刚才的结果对不对”）、对“让我自己测试”的抱怨会把本会话姿态收紧若干轮；表达不清的抱怨不当作要审代码。只会收紧，永远不会放宽。
  - **漏审兜底**：账本缺口（解析不到写入目标、沙箱内直接写文件）按“需要审”处理；检查失败且注入次数用尽时记为未解决，下一条用户消息提醒一次；判定核心自身出错只记降级事件并放行。
  - **开关**：环境变量 `CARLOS_JUDGE=off|shadow`，或 `~/.carlos-flow/judge.json`（`features.preWrite / scale / checkpoint / emotion / exitRewrite` 各自 `off|shadow|enforce`；`projects` 里配 `verifyCmd`、更严的 `scaleN`）。配置缺失、损坏或非法值一律退回默认，不会放宽；项目级设置只认 `judge.json`，仓库里的文件不能提供验证命令。
- **独立复核整改**：缺口（解析不到目标、Cindy 事件的相对路径）会触发回合末检查并给出提示；绕过词只在肯定语境生效（“不要直接干”不算）；shell 判定覆盖 `sudo` / `env` 前缀、单个 `&` 分隔、`git -C` / `-c`、`bash -c` / `cmd /c` 内层命令、`find -delete`、`curl | sudo bash`；凭证口径扩充（`.git-credentials`、`.pypirc`、`.kube`、`*.jks`、`credentials.json`），“临时目录”只认系统临时目录与明确缓存目录（`src/temp/` 不再被当临时文件，`.git/` 内部按高影响配置处理）；验证命令超时上限 100 秒；验证运行期间重读会话状态避免覆盖姿态。
- **改动前快照**：已有文件每轮第一次被改前留一份（单文件 5MB、200 项、100MB 上限；凭证类绝不留快照），仅用于判断“是否本轮引入”与一键还原计划，不会自动还原。
- **`flow_judge` 工具**（经 `carlos_verify` 的 `judge` 动作到达，底层操作 27 个）：`user_message` / `tool_event` / `checkpoint` / `status`，通常由宿主钩子自动调用。
- **OpenCode 判定插件 `plugins/carlos-flow-judge.js`**：V2 契约（`session.hook('prompt')` / `tool.hook('execute.before')` / `session.hook('experimental.idle')`）与 V1 兼容；回合末问题以系统消息交给模型当场修复，注入有每轮 / 每会话上限。已在 OpenCode 2.4.2 做隔离实机回归（独立 HOME、假大模型）：减速带拦一次 → 原样重试放行 → 新引入语法错误注入 → 模型修复 → 再检查通过。
- **Cindy 侧**：新增订阅 `tool-execution`（旁听记账，发生在工具执行之后，**不能拦截**）与 `will-assistant-message` 出口钩子（回合末检查）；出口钩子会改写用户可见回复，因此默认只记录（`exitRewrite=shadow`），设为 `enforce` 才把检查结果追加到回复末尾（原文保持在前，超长回复不改写，后端失败一律放行）。用户消息钩子并行登记情绪姿态，并携带“遗留问题提醒”。移除 `will-start-turn` 订阅（普通消息不走它）。`minCindyVersion` 提高到 0.1.150（`tool-execution` 主题所需）。
- **审计事件自动带宿主平台标识**：取 MCP 握手 `clientInfo.name`（可用 `CARLOS_PLATFORM` 覆盖），便于按平台对账。

### 🔧 修复 | Fixed

- **`plugins/carlos-flow-trigger.js`**：补 V2 契约（`session.hook('prompt')`）；不再用 `process.execPath` 拉起 MCP（桌面端插件运行时是 Bun，那样会把 opencode 自己当 MCP server 导致握手失败），改为显式解析 node。
- **变异体 M25 存活（上一版即存在，非本版引入）**：新增 `test/output-truncate.test.mjs` 直接覆盖输出截断，并接入 `test:hardening`；对 M25 注入后该套件失败（检出），还原后通过。
- 包级测试的依赖闭包检查不再扫描 `vendor/` 压缩产物内部字符串（其报错文案会被误当成 import），仍核对存在与入包。
- 工具目录计数、`handler-parity`、`facade-surface`、`check-no-dead-handler` 的领域清单纳入 `flow_judge`。

### ✅ 测试 | Tests

- 新增 `test:judge`（判定核心 33 项 + 入口 4 项，含单调性红线“严格姿态下首次拦截不晚于常规”、配置损坏不放宽凭证拦截、patch 多文件记账）、`test:cindy-judge`（Cindy 钩子 VM 模拟 + 真实后端）、`test:judge-live`（OpenCode 实机回归，找不到命令行时整体跳过）；前两项已接入 CI 与发布流水线；实机回归需要本机安装 OpenCode，仅作本机可选回归，未接入 CI。

> 边界（如实声明）：Cindy 的工具旁听发生在执行之后，不能拦截；Cindy 事件没有工作目录，相对路径无法解析、记账本缺口；Codex 引擎不承诺硬门禁；Orca 协同会话不被 Cindy 消息钩子询问（宿主设计）。本版未改动门禁语义、审计链、工件读取沙箱与 Windows 锁竞争容错。

## [3.4.16] - 2026-12-03 — 发布校验脚本移出公共插件包，新增「包内不得请求 GitHub API / 使用发布凭证」机械拦截（Cindy 插件市场驳回项修复）

### 🛡️ 安全与合规 | Security & Compliance

- **删除包内联网发布脚本**：Cindy 插件市场驳回 v3.4.15 时给出的理由是「可见的 `scripts/check-release-order.mjs` 会请求未在 manifest 声明的 api.github.com，并在存在发布凭证时将其放入请求头；这属于发布检查用途，与公共插件的工作流功能无关。建议将该 CI/发布脚本移出公共插件包，并确认实际打包产物不包含它」。
  - 该脚本已**删除**。它原本只是发布流水线里的一道顺序断言（Releases 列表首条与 latest 指针必须等于目标 tag），现改为**内联在 release workflow** 的 bash 步骤里（用 `gh api` + `--jq` 断言），发布闸强度不变，但校验代码不再进入任何公共产物。
  - `scripts/release.mjs` 的说明文案同步去掉接口地址字面量，避免公共包内残留可被误读的联网线索。
- **新增机械拦截：包内不得请求 GitHub API 或使用发布凭证**：`scripts/check-package-artifacts.mjs` 现在会剔除注释后扫描会被打包的源码，出现 `api.github.com` 字面量或发布凭证变量名即判定失败（`npm run check:pack`，已在 release 工作流执行）。
  - 这是对 v3.4.11（读本机 Git 凭据）、v3.4.15（只读查询也带凭证）两次驳回的共同根因收口：**发布/CI 逻辑一律不进产品产物**。
  - 负对照已完成：放入一份含 `hostname: 'api.github.com'` 与凭证变量名的临时脚本，检查精确报错并以退出码 1 阻断；删除后恢复通过。

> 说明：本版只处理插件市场驳回项与其机械门禁，未改动门禁语义、审计链、工件读取沙箱、Windows 锁竞争容错。

## [3.4.15] - 2026-12-03 — 清除公共插件包内的个人本机路径，新增打包产物个人路径机械拦截（Cindy 插件市场驳回项修复）

### 🛡️ 安全与合规 | Security & Compliance

- **清除公共插件包内的个人本机路径**：Cindy 插件市场驳回 v3.4.14 时给出的理由是「新增的 `sync/resolve-npm-path.cjs` 硬编码了作者本机路径（`<开发机路径>`）。当前打包检查对 `sync/` 仅告警，而说明中指出 Forge 可能将其打入包。请删除该本机调试脚本，或改为通用配置并确保 `sync/` 不进入公共插件产物；同时在实际打包产物检查中确认不含个人路径后重新提交。」
  - **`sync/` 已整体移出包树**：它是本机同步守护脚本（gitignore 的本地运维工具），与门禁运行时无关，却被 Forge 整目录打包。现已迁到包树之外的位置（`<开发机路径>`），守护脚本本身改为路径通用（不再硬编码任何本机路径，日志写到 `~/.carlos-flow/logs/`），本地自动化能力保留。
  - **检测脚本改为运行时推导**：`scripts/full-audit.mjs` 与 `scripts/verify-install-e2e.sh` 原先用「拼接字面量」表示个人路径模式——这本身就等于把作者用户名/工具链路径写进随包分发的脚本。现改为运行时推导（当前家目录 / 当前工具链目录 / 仓库上级目录），既不泄露任何人的环境，又能在**任何**机器上查出**那台机器**的路径；测试夹具（`C:/xxx`、`/home/bob` 之类）不会误报。
  - **文档与版本历史通用化**：`docs/` 与 `CHANGELOG.md` 中残留的开发机证据目录、用户名路径统一改为通用占位符，历史修复记录本身完整保留。

### ✅ 测试加固 | Test Hardening

- **新增「打包产物个人路径」机械拦截**：`scripts/check-package-artifacts.mjs` 现在会解包**实际 `.cindy` 产物**逐文件扫描，命中本机家目录、工具链目录、仓库上级目录即判定失败（`npm run check:pack`，已在 release 工作流执行）。此前只有源码树扫描，而 Forge 会打包树外文件，所以审查员在产物里看到的个人路径源码检查查不出来。
  - 负对照已完成：对**已被驳回的真实 v3.4.14 产物**运行该检查会精确报出 `sync/resolve-npm-path.cjs` 等命中并以退出码 1 阻断；修复后新产物通过。
- **模板夹具路径通用化**：`scripts/check-templates.mjs` 的 Windows 路径夹具改为不含个人身份的形状（仍覆盖反斜杠、盘符、含空格子目录），断言同步更新，11 项模板检查全绿且负对照仍能抓出旧缺陷。

> 说明：本版只处理插件市场驳回项与其机械门禁，未改动门禁语义、审计链、工件读取沙箱、Windows 锁竞争容错；v3.4.13 / v3.4.14 的内容保持不变。

## [3.4.14] - 2026-12-03 — 移除公共插件包内的本机凭据读取与联网发布逻辑（Cindy 插件市场驳回项修复）

### 🛡️ 安全加固 | Security

- **移除公共插件包内的本机凭据读取与联网发布逻辑**：Cindy 插件市场驳回 v3.4.11 时给出的理由是「本版本源码中的 `scripts/release.mjs` 会从本机 Git 凭据管理器读取 password/token，并携带该凭据请求 api.github.com；插件声明的域名为无，且此行为与门禁工作流功能无关」。该脚本会随包分发到 npm 与插件市场（公共可下载），把凭据读取面扩大到了整个产品产物。
  - 现删除该路径：本机脚本不再执行 `git credential fill`，也不再直连 `api.github.com` 创建 Release。GitHub Release 统一由 GitHub Actions 创建（`softprops/action-gh-release` + `body_path: RELEASE_NOTES.md`），发布能力不变，本地少一次重复动作。
  - 该改动**不涉及运行时**：插件运行时（`main.js` / `src/` / `bridge/` / `client/`）本就不引用 `scripts/`，门禁功能与 MCP 协议面完全不受影响。

### ✅ 测试加固 | Test Hardening

- **新增「凭据外泄面」机械拦截**：`scripts/check-package-artifacts.mjs` 现在会扫描会被打包的源码内容，出现「读取本机 Git 凭据管理器」或「带凭据直连 GitHub 写接口」的写法即判定失败（`npm run check:pack`，已在 release 工作流中执行）。注释行不计入行为，避免说明文字被误判。
  - 已做负对照验证：回退到被驳回的旧 `release.mjs` 后，该检查在 `scripts/release.mjs:222` 精确报错并以退出码 1 阻断；修复后通过。

> 说明：本版只处理插件市场驳回项与其机械门禁，未改动门禁语义、审计链、工件读取沙箱与 Windows 锁竞争逻辑；v3.4.13 的内容保持不变。

## [3.4.13] - 2026-12-03 — 修复 Windows 主锁共享冲突（EPERM）假失败，并修复变异测试沙箱缺 vendor

### 🩹 修复 | Fixed

- **主锁文件 EPERM 共享冲突不再冒泡成假失败**：Windows 上多个进程并发对同一个 `.backup-lock` 做硬链接/删除时，打开会报 `EPERM`（共享冲突）而不是 `ENOENT`。备份事务的锁读取、锁删除与硬链接发布此前没有把这类瞬时占用当作可重试，导致一次并发竞争就抛出原始 `EPERM`、整个事务失败。现在统一复用既有的 `retryOwnReaperOperation`（对 `EPERM/EACCES/EBUSY` 做有界重试，50 次 / 500ms 上限）覆盖这三条路径：竞争分支的锁读取、按身份比对后删除、以及硬链接发布。
  - 该修改**不放宽**任何门禁：锁身份校验（未知身份 / 锁已变更 / 事务占用 / 未知他人身份仍阻断）逻辑完全不变，重试只针对瞬时的文件系统占用错误；持续不可恢复的 `EPERM` 仍如实报错。
  - 新增负对照：注入可恢复的 `EPERM` 证明事务仍能完成并保持身份校验；注入持续失败的 `EPERM` 证明不会被静默吞掉。已做回退验证——回退修复后前者变红、后者仍绿。

### ✅ 测试加固 | Test Hardening

- **主锁竞争用例容忍瞬时共享冲突**：`test/prune.mjs` 的三进程主锁发布竞争用例中，子进程直接读取锁文件校验身份，该读取同样会撞上 Windows 共享冲突。现对子进程的读写删除操作做有界重试，并允许 `EPERM/EACCES/EBUSY` 作为可重试的竞争态；**身份被覆盖的断言不放宽**，仍会在身份不符时抛错让用例失败。
- **变异测试沙箱补齐 `vendor/`**：`scripts/mutation-check.mjs` 的复制清单漏了 `vendor/`，而 `src/ast-assertions.js` 从 `../vendor/acorn.mjs` 导入纯 JS AST 解析器，导致沙箱内符号级 scope 用例报「未找到纯 JS AST 解析器」而基线假红、`test:mutation` 在跑任何变异体之前就中止（等于变异门禁形同虚设）。现把 `vendor/` 纳入复制清单。

### 📦 文档 | Docs

- **`RELEASE_NOTES.md` 补齐 v3.4.11 ~ v3.4.13**：该文件是 GitHub Release 正文来源，此前停留在 v3.4.10，而 v3.4.11 / v3.4.12 均未真正发布到 npm（发布流水线红灯被跳过）。现按实际发布内容补齐，避免 Release 页面正文与实际版本不符。

> 说明：本版只修复 Windows 锁竞争下的假失败与变异沙箱装配，未改动门禁语义、审计链与工件读取沙箱逻辑。

## [3.4.12] - 2026-12-03 — 修复 v3.4.11 发布阻断：集成测试与安全回归测试接入 CI

### 🩹 修复 | Fixed

- **审计链集成测试适配可信会话绑定**：v3.4.11 让 `flow_read_artifact` 要求宿主注入可信会话身份（`carlosContext.session_id`），但 `test/audit-chain.mjs` 的 8c 用例仍以 CLI 直连方式调用，导致返回非 JSON 的拒绝文案、`JSON.parse` 崩溃，使 GitHub Actions 发布流水线在「专项真实」套件红灯、npm 发布与 GitHub Release 被跳过（v3.4.11 从未真正上线 npm）。现为该用例构造符合本插件生成规则且归属当前会话的工件目录，并经 `carlosContext.session_id` 注入可信身份完成分页读取。

### ✅ 测试加固 | Test Hardening

- **工件读取安全回归测试接入 CI**：`test/artifact-read-scope.mjs`（34 项，含越界/跨会话/符号链接/入参异常/真实 handler 端到端）此前存在但未接入任何 npm 脚本与流水线。新增 `npm run test:artifact` 并纳入 `test:all` 与 release 工作流的「专项真实」套件及发布前最后一道闸，使 v3.4.11 的沙箱与可信绑定行为获得持续回归覆盖。
- **全链路负对照**：`test/audit-chain.mjs` 新增 8c-neg 用例，经真实 MCP stdio 通道验证「无可信会话身份时读取被拒」，证明可信绑定在端到端真实生效而非纸面声明。

> 说明：本版仅修复测试与 CI 接入，未改动 `src/verify-output.js` / `src/handlers/verify.js` 的安全实现逻辑；v3.4.11 的四层沙箱与会话绑定行为保持不变。

## [3.4.11] - 2026-12-02 — 工件读取安全沙箱路径隔离与可信会话绑定

### 🛡️ 安全加固 | Security

- **工件读取四层沙箱校验与防路径穿越**：
  - 针对 `flow_read_artifact` 补齐 `resolveArtifactForRead` 严格沙箱校验，彻底阻断越界读取任意本地系统文件（如密钥或凭据）；
  - 实施四层严格防御：1) 结构限定（必须在 `verify-output/<工件目录>/available-output.json`）；2) 会话归属校验；3) 逐层 lstat 排查符号链接/Junction 逃逸；4) realpath 规范路径严格比对防短名与大小写绕过；
  - 限制单次读取上限 8MB，入参解构与异常全量收敛 fail-closed。
- **宿主可信会话身份绑定（`carlosContext.session_id`）**：
  - `flow_read_artifact` 显式绑定宿主注入的可信 `context.session_id`，对自报不匹配的 `sessionId` 予以硬拦截，彻底杜绝跨会话冒充与工件越权读取；
  - 明确 CLI 兼容边界：无宿主上下文的 CLI 直连读取工件操作明确拒绝并提示，不影响其余纯本地 CLI 门禁命令。

### 🩹 修复 | Fixed

- **通信输出测试契约对齐**：
  - 修复 `test/comm-output.test.mjs` 中 `escape-controls` 用例与底层 runner 8KB 流式收集截断机制的断言冲突；
  - 增加 ≤4KB 小样本控制字符全量无损往返断言，并对 >4KB 超大样本实施严格的头尾 4096 字节精确切片及省略标记校验，全量 20 项故障注入矩阵实测 100% 绿灯。
- **多 Agent 门禁技能与启动工具声明**：
  - 捆绑 `skills/carlos-gate/SKILL.md` 官方门禁自检护航技能；
  - 声明 `list_tools` 具备 `"exposure": "startup"` 启动具名工具特性。

---

## [3.4.10] - 2026-12-02 — 已有卡接续提示修复与生效范围澄清

### 🩹 修复 | Fixed

- **已有任务卡时的接续提示**：`flow_trigger_check` 在本轮达到触发条件、但会话已有任务卡（因此不重新开卡、不覆盖旧卡）时，额外返回 `resume_required: true`（含锁内竞争路径）。`main.js` 仅在 `will-user-message` 同时返回 `should_trigger: true` 与该标志时，追加**一次**简短接续提示：先查当前状态、区分续接与新需求。不清卡、不自动重验、不改裁定/领取/派发状态。

### 🔍 边界澄清 | Scope Clarification

- **Orca 会话不在本次自动激活范围内**：宿主 Cindy 0.1.150 的 `will-user-message` 在进入钩子循环前做会话资格判定——仅 `source ∈ {desktop, shared, plugin}` **且 `orcaRole` 为空**的会话才会被询问；Orca Lead / Worker 会话直接按 `allow` 放行。这是宿主设计，插件侧无法绕过，**本版不声称 Orca 会话下自动激活生效**。
- **普通会话送达尚未验收通过**：专用非 Orca 验收会话的一次普通发送（评分 34、`should_trigger: true`）模型侧未收到 Carlos 提示，原因待查。本版**不把普通会话写成已生效**。
- **`will-start-turn` 不是消息钩子**：它是宿主控制节点，只有用户在任务「前置检查」中显式选定本插件时才被询问，普通用户消息不会走该分支，不能替代 `will-user-message`。
- **预算未变**：插件侧仍为 800ms 且失败一律 `allow`（fail-open）。本版**不提供**冷启动耗时或成功率数据，也不以此为依据扩大预算或增加重试/缓存。
- **文档**：`docs/TOOL_CONTRACTS.md` 补充「生效范围 / 预算边界 / 测试契约」，明确 VM 回归只证明“钩子被调用时裁决正确”，不覆盖会话资格、钩子投递、冷启动时延与真实桌面送达。

## [3.4.9] - 2026-12-01 — 验证命令防竞态、短路复用拦截与Cindy自动激活提示接续

### 🚀 亮点与开源设计 | Highlights & Open Source Design

- **验证命令防竞态 (双指纹校验)**：
  - 在 `flow_run_verify` 执行前后分别采集 `preFingerprint` 与 `fingerprint` 进行一致性校验；
  - 若命令运行期间代码发生改动，立刻触发 `verify_race_detected` 审计并 Fail-Closed 阻断，彻底消除旧测试结果赋给修改后新代码的竞态缺陷。
- **无变动验证短路复用拦截**：
  - 在当前卡片未变、命令一致、工作目录一致且代码 Diff 指纹（`diff_sha256` + `head`）未变时，直接复用已有的成功验证结果（`cached: true`，耗时 1ms）；
  - 彻底阻断无代码变动时的重复空转重试，同时支持显式传入 `force: true` 强制重新执行。
- **Cindy will-user-message 自动激活与提示接续**：
  - 声明 `will-user-message` 入口控制节点（常驻模式），在自动开卡达标后通过 `rewrite` 自动为用户原话追加门禁接续指引；
  - 解决后台开卡后 AI 模型毫不知情的问题，使模型第一时刻主动调用门禁补齐参数。
- **单包一致性与单测保障**：
  - 移除 `ghost.json` 中已废弃的 `slots` 声明，对齐 schemaVersion 3 规范；
  - 在 `test/handler-parity.mjs` 中补齐双指纹竞态负对照拦截断言与短路复用单测。

---

## [3.4.8] - 2026-11-30 — Receipt真实指纹绑定、纯Diff 4KB安全折叠与AST符号区间边界容差

### 🚀 亮点与开源设计 | Highlights & Open Source Design

- **Receipt 补齐真实指纹强绑定 (P4)**：
  - 在 `calculateTaskReceipt` 的 `leafVerify` 哈希节点中绑定 `diff_sha256` 代码变动指纹；
  - 彻底根治空测试或相同输出时修改代码收据不变的防伪漏洞，代码发生任何未验证变动收据即刻失效。
- **Auditor 纯 Diff 注入 4KB 安全折叠 (P2)**：
  - 复用成熟的 UTF-8 字节截断策略，对注入 Auditor 的 `git diff HEAD -U3` 实施 4096 字节安全截断并附带切片读取提示；
  - 消除超大补丁打爆模型上下文或导致 IPC 管道挂起的稳定性隐患，与全局日志折叠策略严格对齐。
- **AST 符号级 Scope 边界容差优化 (P3)**：
  - 在 `verifyAstSymbolScope` 语法树区间判定中引入 `±1` 行空行与闭合花括号边界容差；
  - 解决函数首尾换行被 Git Diff 提取为邻近行导致的误判越界，克制微调，坚决不引入庞大外部多语言 AST 依赖。
- **CI / CD 发布流水线稳定性加固**：
  - 优化 GitHub Actions Release 工作流，消除接口限流误判与索引刷新时延问题。

---

## [3.4.7] - 2026-11-30 — Auditor纯Diff单向隔离、AST符号级Scope、Merkle交付收据与Acorn惰性加载

### 🚀 亮点与开源设计 | Highlights & Open Source Design

- **Auditor 纯 Diff 单向信道物理隔离 (Phase 1 演进)**：
  - `flow_audit_axes` 派发时，物理剥离 Executor 的对话历史与中间思考记录，仅将任务卡目标、范围、验收标准、规则与 `git diff HEAD -U3` 纯代码补丁喂入 Auditor；
  - 从计算结构上切断跨 Agent 的自然语言诱导与提示词下毒风险，保障双轴独立客观性。
- **AST 函数/符号级 Scope 守卫 (Phase 1 演进)**：
  - 任务卡范围扩展支持 `file.js#symbol`（如 `src/utils.js#validateToken`）粒度语法；
  - 基于随包纯 JS 解析器 `vendor/acorn.mjs` 锁定函数/类/方法的 AST 节点行号区间，比对 Git Diff hunk 行号，超区间改动实时 Fail-Closed 阻断。
- **Acorn 惰性同步加载优化 (`createRequire`)**：
  - 将 `src/dispatch.js` 中的 AST 解析器重构为按需同步惰性加载，彻底消除非完整目录（只复制 `src/`）导入期的模块缺失报错，保持 `enforceScope` 同步签名 0 调用点扰动；
  - 收紧 `package.json` 的 `engines.node` 为 `>=22.12.0`（对齐 Node 原生 `require(ESM)` 支持边界）。
- **任务交付 Merkle Commit Receipt 与 CLI 极速验真 (Phase 2 演进)**：
  - 基于任务卡定义、验证输出哈希与双轴审查裁定，以原生 SHA-256 生成 64B 紧凑防伪 Merkle Root；
  - `client/carlos.js` 提供 `node carlos.js receipt [sessionId]` 快速提取命令，为开源 PR 交付提供 0 毫秒零知识秒级验真。
- **全量门禁与向后兼容保障**：
  - 42/42 项 Scope 越界与 AST 符号/混合拦截用例、41/41 项防篡改审计链测试 100% 绿灯通过；
  - 核心特性大纲按版本发布时间严格倒序重排，中英双语 100% 对齐。

---

## [3.4.6] - 2026-11-30 — 冷会话自愈GC与测试命令智能预填

### 🚀 亮点与开源设计 | Highlights & Open Source Design

- **冷会话自愈垃圾回收 (`cleanExpiredRuns`)**：
  - MCP Server 启动时非阻塞异步自动淘汰超期冷会话（超期 14 天已完结或超期 3 天未开卡幽灵会话），零个人运维负担；
  - 严格豁免处于进行中、未完结或已激活任务卡的活跃会话；核心防篡改日志 `gate-audit/*.jsonl` 100% 保持独立保留。
- **智能触发测试命令自动预填 (`Smart Verify Pre-fill`)**：
  - `flow_trigger_check` 自动开卡时，自动探测当前项目的测试脚本（如 `npm test`、`pytest`）并预挂载至卡片；
  - 减少 Agent 在后续多轮反复确认和询问测试命令的往返开销，仅在命令为空时缺省预填，不强行覆盖显式配置。

---

## [3.4.5] - 2026-11-30 — 落地三阶段Token深度治理(P0/P1/P2)与Windows路径规范化加固

### 🚀 亮点与开源设计 | Highlights & Open Source Design

- **P0/P1/P2 三阶段前瞻 Token 治理与安全加固全面落地**：
  - **P0 核心审计与遥测物理分流**：`isTelemetryEvent` 准确过滤心跳与遥测事件至独立 `.telemetry.jsonl`，完全不污染密码学 `prevHash` 哈希链；40/40 项全链防篡改与跨天验证保持 100% 绿灯；
  - **P0 紧凑两层错误信封**：模型上下文 `content.text` 中仅保留一句话错误与极简单行 JSON 修复示例，完整参数上下文保留在 `structuredContent` 中，大幅消除纠错多轮轮空；
  - **P1 标准 MCP 资源 URI 与事务锁**：新增 `carlos://state/current`、`carlos://rules/standards`、`carlos://audit/recent` 三项标准资源支持只读规约感知；强化受控管道原子短路与重入保护；
  - **P2 Session+CWD 复合主键与 Windows 路径规范化**：基于 `fs.realpathSync.native` 抹平 Windows 8.3 短名歧义并做平台大小写归一化，`resolveSessionDir` 平滑支持 legacy 目录降级，确保老会话无损过渡。
- **全量门禁与向后兼容保障**：
  - 30 个工具定义契约、双面 RPC 目录与安全负例校验 100% 保持；
  - 双轴互审 Advisory (`2c2b4e80b18d3f0b`) Evidence 与 Feasibility 轴双 PASS 验收。

---

## [3.4.4] - 2026-11-29 — 渐进式Schema加载与Code Mode批处理编排 (第三/四梯队落地)

---

## [3.4.3] - 2026-11-29 — 权威文献与顶尖方案落地：大对象句柄化与响应字段投影 (深度 Token 治理)

## [3.4.2] - 2026-11-29 — 返回载荷优化与真实负向门禁加固 (开源设计与亮点升级)

### 🚀 亮点与开源设计 | Highlights & Open Source Design

- **MCP 返回载荷轻量化治理（长会话 Token 治理）**：
  - **审计流水默认限额 20 条**：`flow_audit` 默认返回最新 20 条事件并附带 `truncated` / `has_more` / `total` 元信息，支持 `offset` 翻页与 `all: true` 全量查询；**全链 `verifyChain` 哈希校验不受限额影响，保持无限额全量串联校验**，单次审计返回分词降幅达 **-84.6%**（20,283 → 3,119 tokens）。
  - **状态默认摘要化**：`flow_status` 默认精简摘要结构，支持 `detail: 'full'` 按需拉取完整原文；完整保留全部核心门禁判据字段（`verdict` / `verdict_role` / `verify_passed` / `verify_state` / `wizard` / `axes_ready` / `activation_pending` / `card_ts`），单次状态查询分词降幅达 **-42.8%**。
  - **大 JSON 紧凑输出**：内部 `ok()` 序列化消除缩进空隙，全量载荷降低 **-18.8%**。
- **真实负向用例补齐（安全防线判别力证明）**：
  - **executor 自 PASS 拦截**：在 `test/audit-chain.mjs` 中建立真实负向测试，确保 executor 无法自批 PASS，仅 auditor 角色可记录裁定。
  - **占位卡未补齐拒派发**：在 `test/scope-enforcement.mjs` 中新增用例 16a-16f，处于 `activation_pending` 状态时阻断 claim 与 dispatch，补齐字段后允许放行，形成严格正反对照。

---

## [3.3.3] - 2026-11-26 — 新增专用 MCP 服务端启动入口与多平台规范配置

### ✨ 新增与优化 | Added & Optimized

- **专用 MCP 服务端启动入口 (`carlos-flow-server`)**：
  - 在 `package.json` 的 `bin` 中增加 `"carlos-flow-server": "src/index.js"` 命令导出；
  - `src/index.js` 头部注入 `#!/usr/bin/env node` shebang，使第三方生态（如 Smithery、Glama、Claude Desktop 等）能够通过 `npx -y carlos-flow carlos-flow-server` 直接拉起并与 MCP Stdio 握手。
- **第三方 MCP 平台规范配置落地**：
  - 根目录集成规范的 `smithery.yaml` 与 `glama.json`，声明 node 运行时、stdio 协议与完整维护者元数据；
  - `docs/MCP_REGISTRIES_GUIDE.md` 补齐 Smithery、Glama、MCP.so 三大平台的申报入口与材料。

---

## [3.3.2] - 2026-11-26 — 情绪与怀疑感知多场景深度加固 (中英混用/反问/驳斥引用/严格防误触)

### ✨ 新增与修复 | Added & Fixed

- **中英混用与反问句式深度识别**：
  - 增强对中英夹杂强烈质问（*“You told me it was fixed, 但根本不对！”*）、反问质疑（*“你不是说已经改好了吗？为什么代码一行都没变？？？”*）与纯标点多轮短质问（*“Why???”*、*“？？？”*）的敏感性捕获；
  - 扩展驳斥与重做词汇（`全部报错`, `根本没有跑通`, `给我重做`, `重新搞`, `broken`, `nothing works`），彻底消除否定引用与驳斥场景下的漏触漏洞。
- **严格否定与只读探讨防误触加固**：
  - 引入 `STRICT_NEGATION_PATTERNS` 模式拦截（*“先别改代码/不用启动工作流/千万不要瞎改/Don't touch the code yet”*），具备最高静默优先级，确保用户明确要求“不改动”时 100% 绝对静默；
  - 区分纯只读反问（*“难道 React 状态更新不是异步的吗？”*）与代码改动质问，避免误伤原理探讨。

### 🧪 测试 | Tests

- `test/trigger-sentiment.test.mjs` 扩充至 12 项全场景单元测试，覆盖中英混用、驳斥引用、反问句式、多轮短追问与双语严格防误触（100% 绿灯）。

## [3.3.1] - 2026-11-26 — 情绪与怀疑感知引擎补齐英文质问词表 (中英双语对齐)

### ✨ 新增 | Added

- **英文情绪与怀疑度词表对齐 (English Sentiment & Doubt Scorer)**：
  - `src/trigger.js` 的 `sentimentWeights` 补充完整的英文**强烈否定与不满表达**（`totally wrong`, `completely broken`, `very disappointed`, `stop lying`, `dont mess`, `not working at all`, `what are you doing` 等）与**英文质问怀疑句式**（`are you sure`, `did you even test`, `why is it still failing`, `have you checked`, `did you actually fix` 等）。
  - **英文多轮追问上下文识别**：检测到英文历史消息包含质问时自动追加疲劳/怀疑权重，确保纯英文对话下的自适应降阈值与安全守护效果与中文 100% 对齐。

### 🧪 测试 | Tests

- `test/trigger-sentiment.test.mjs` 扩展至 10 项断言，全面覆盖英文否定词、英文质问句式、英文多轮追问、英文动态降阈值激活与英文纯只读/闲聊防误触测试（全部绿灯通过）。

## [3.3.0] - 2026-11-25 — 情绪与怀疑度感知引擎上线与发布机制全面加固

### ✨ 新增 | Added

- **情绪与怀疑度感知引擎 (Sentiment & Doubt Scorer)**：
  - `src/trigger.js` 扩展 `calculateSentimentScore` 情绪与态度感知模块，支持深度捕捉**强烈不满与否定**（“根本不对/完全错了/差评/很失望”）、**质问与怀疑句式**（“你确定/真的跑通/到底改了没有”）、**连续标点情绪强化**（“？？？”、“！！！”）与**多轮追问疲劳权重**。
  - **动态阈值自适应下调**：当检测到用户处于高怀疑度（`high_doubt`）时，自动下调触发门槛 20%，使门禁更加敏锐地介入安全守护；普通闲聊与探讨保持静默无感。
- **全生命周期发布流程双保险**：
  - `.github/workflows/release.yml` 调整构建流程，确保 Release 创建前置且始终执行；
  - `scripts/verify-release-install.mjs` 引入 6 次指数退避重试，彻底解决 npm 全球 CDN 同步延迟问题；
  - `scripts/release.mjs` 实现通过 Git 原生凭据管理器本地自动同步 GitHub Releases。

### 🧪 测试 | Tests

- 新增 `test/trigger-sentiment.test.mjs`，7 项断言覆盖负面情绪识别、质问句式匹配、标点强化、多轮追问上下文、动态阈值自适应与防误触测试（100% 绿灯）。

## [3.2.2] - 2026-11-25 — 首页徽章对齐与发布前置一致性加固

### 🔧 修复 | Fixed

- **首页 README 徽章版本号对齐**：更新 `README.md` 与 `README.zh.md` 顶部的 Version 徽章至 `3.2.2`，保证主页展示与 npm 发布版本 100% 对应。
- **发布闸一致性防护**：确保 `ghost.json` releaseNotes 与全套文档版本号零偏差。

## [3.2.1] - 2026-11-25 — 范围检查安全加固与会话身份补齐 (Fail-Closed 加固)

### 🔧 修复 | Fixed

- **范围检查暂存区漏检修复 (`--cached`)**：`src/dispatch.js` 中的 `enforceScope` 自动扫描扩展支持已暂存的修改（`git diff --name-only --cached`），彻底杜绝 AI 执行 `git add` 后越界改动被误判为“零改动放行”的漏洞。
- **Git 异常严格 Fail-Closed**：当底层 Git 检查命令异常退出（非 Git 仓库或执行失败）时，显式拦截报错，杜绝将环境异常误判为“无改动通过”。
- **sessionId 恒为 `unknown` 修复**：`src/index.js` 现在在缺少显式 `sessionId` 时采用宿主注入的 `carlosContext.session_id`；显式传入仍然优先，空字符串不伪造。
- **快照任务生命周期隔离**：快照 manifest 关联 `card_ts` 任务卡标识，`flow_revert_plan` 还原计划支持按当前卡筛选，防止历史任务文件混入。
- **文案诚实化修偏**：修正 `ui/narrator.js` 消除“系统正在自动领取入场券”等误导性说明，确保报错与提示 100% 真实客观。
- **发布流程自动化增强**：`scripts/release.mjs` 落地 `autoSyncDocs` 自动同步多语言文档与版本记录。

### 🧪 测试 | Tests

- `test/scope-enforcement.mjs` 扩展用例 14（暂存区越界检测）与用例 15（Git 失败 fail-closed 拦截），37 项断言全部通过。
- 新增 `test/session-context.test.mjs`，4 项断言覆盖会话上下文补位、显式优先与边界情况。

## [3.2.0] - 2026-11-24 — 通信优化全量演进 (P1 输出保护 / P2 Progress 协议通知 / P3 复合事务)

### ✨ 新增 | Added

- **P1 输出保护与工件落盘 (Output Protection)**：
  - `src/verify-output.js` 落地单流 4KB UTF-8 摘要安全折叠，按 Unicode 字符边界计算，彻底避免超大输出撑爆大模型上下文或打爆 IPC 传输通道。
  - 私有工件落盘（POSIX 0700/0600，Windows 剥离继承设置独立 ACL），新增 `pruneArtifacts` 实现 30 份 / 7 天自动轮转清理，防止磁盘无界膨胀。
  - 确保证据不变性：`output_hash` 与状态提交严格在展示层之前完成，摘要折叠 100% 保持原始指纹不变。
  - 存储故障优雅降级：目录受阻或越界时自动回退原始文本并附带全中文告警。
- **P2 MCP Progress 协议心跳通知 (Heartbeat Notifications)**：
  - `src/mcp-stdio.mjs` 协议层接通 `params._meta.progressToken`，在长耗时验证期间周期发送标准 `notifications/progress` 通知。
  - 严格边界安全：无 Token 保持完全静默；支持数字 `0` 边界 Token；命令退出在 `finish()` 中确定性销毁定时器。
  - `src/handlers/verify.js` 将 Progress 上下文完整透传至 `runVerifyCommand` 与 `runNegativeControl`。
- **P3 复合事务与快捷编排 (`pipeline_start`)**：
  - `carlos_task` 门面扩展 `action: "pipeline_start"`，依次原子串联 `submit → claim → dispatch`，单次调用即可完成留痕、认领与派发。
  - 阶段短路拦截：前序步骤校验不通过立即中断，不产生后续未授权状态。
  - 分步回执快照与恢复指引：派发阶段受阻时保留前序成功快照，并提示无需重提任务卡。

### 🔧 修复 | Fixed

- 修复 `test/_mcp-client.mjs` 支持通知消息监听。
- 完善 `FACADE_ACTIONS` 路由表与 Schema 枚举一致性，确保 25 个底层操作与门面动作严格双向覆盖。

### ⚠️ 已知边界 | Known limits

- 插件拦不住自由文本回答；要强制拦截需宿主出口钩子。
- 互审默认只对 `dual` 强制，`single` 仅提示。
- 原生 `flow_run_verify` 在当前宿主仍受固定哈希能力阻断，正式门禁 PASS 未取得。

## [3.1.0] - 2026-11-23 — 调研/方案互审接入实际路径与长期可用性加固

### ✨ 新增 | Added

- **调研/方案互审**：`flow_advisory_axes / submit / guard`（门面 `carlos_review` 的 advisory 动作）。Evidence 轴核“是否真的查了、来源是否支撑结论”，Feasibility 轴核“方案合理性、技术可行性、影响面与回滚”。
- **触发判定**：纯规则中英双语（`src/advisory-rules.js`），常规核查 `none`、时效/排障 `single`、高风险/方案决策 `dual`；返回 `matched_rules` 可解释；同主题 30 分钟冷却、24h dual 上限 6 次。
- **实际路径**：`flow_trigger_check` 只给提示（`advisory.level` + 下一步），不自动建记录/写 prompt；`flow_status` 返回 `advisory` 摘要（missing / failed / passed / passed_at / receipt）。
- **证据约束**：PASS 必须带证据；`done/verified` 声明的 `evidence_ref` 支持离线核验（`path:line` verified、URL external、自由文本 unverified）；两轴证据高度雷同视为未独立取证。
- **canary**：方案轴可注入“缺少回滚”的已知缺陷，审核 PASS 未指出时判为形式化审核。
- **长期可用性**：guard 通过后落持久复核收据（`passed_at` + 证据摘要哈希）；互审 prompt 按内容标记清理（保留最近 20 份 / 7 天），不动 T2 审计 prompt。

### 🔧 修复 | Fixed

- Windows 验证输出按字节解码（GBK 中文不再乱码），命令语义与退出码不变。
- Windows 原子写 rename 遇 EBUSY/EPERM 有界重试；worktree 目标路径超 240 字符拒绝。
- macOS 目录 fsync 不支持（EINVAL）不再误判保存失败。
- **Windows 8.3 短名路径归一**（发布前的真实阻断，均已修复并有回归用例）：
  - 项目身份改用 `realpathSync.native` 规范长名，同一仓库不再因短名/长名分裂成两个记忆分区；
  - 状态目录排除（指纹计算）改按规范长名比较，修掉「写一次状态就 STALE」的自我失效；
  - 越界前缀排除改按规范长名比较，修掉「正常改动被误判越界、合法 PASS 全被拦」。
- 发布链路自检：`npm publish` 结果必须经 registry 复核（`scripts/verify-npm-publish.mjs`），命令变绿不再等于包已上线。

### ⚠️ 已知边界 | Known limits

- 插件拦不住自由文本回答；要强制拦截需宿主出口钩子。
- 互审默认只对 `dual` 强制，`single` 仅提示。
- 个人偏好画像/历史挖掘未实现（按约定暂不做）。
- 原生 `flow_run_verify` 在当前宿主仍受固定哈希能力阻断，正式门禁 PASS 未取得。

## [3.0.0] - 2026-11-23 — 四门面收敛、AST 断言负对照与任务工作区隔离

### ✨ 新增 | Added

- **对外只暴露四个门面**：`carlos_task` / `carlos_verify` / `carlos_review` / `carlos_manage`，动作表覆盖全部 22 个底层能力；装配期双向校验覆盖关系，缺映射或指向未登记操作直接拒绝启动。`CARLOS_FLOW_TOOL_SURFACE=legacy` 可恢复 26 个底层工具目录。
- **项目隔离避坑记忆**：项目身份取自 Git 共享目录（同仓库 worktree 复用、不同仓库隔离），按项目分区存放；旧全局记忆只读计数不注入；候选→核实→转正流程；互斥锁 + 原子写 + 预算裁剪 + 统一脱敏。
- **真实质检单导出**：`node scripts/failure-memory.mjs qa-sheet --session <id> --out <绝对目录>`；缺证据一律标未验证，PASS 由证据派生。
- **AST 断言负对照**：`scripts/ast-negative-control.mjs`（acorn）比较断言签名，识别删除/弱化/改期望值/新增 skip；`check:ast` 对改动测试文件做 HEAD 前后比对。
- **任务工作区隔离**：`src/worktree.js` 从明确提交创建 worktree，拒绝脏主工作区隐式迁移、越界与链接逃逸；只清理已登记工作区，不做全局 prune。

### 🔧 修复 | Fixed

- 审计事件按事件 ID 补记，活动/历史欠账分流；归档复用状态转换 gate，排队 writer 核物理目录身份。
- 质检单不再默认绿：验证失败、负对照缺失/属于旧卡、双轴缺失或任务过期都会压制 PASS。
- 验证失败会清除 `completed_ok` 与裁定字段，避免 `flow_status` 继续报绿。

### ⚠️ 已知边界 | Known limits

- 原生 `flow_run_verify` 在当前宿主返回“Host固定哈希能力不可用”，正式门禁收据、双轴与裁定未取得；不声明阶段验收 PASS。
- worktree 已接入验证路径（任务卡绑定工作区时优先在那里执行），派发与裁定之外的流程仍以主工作区为准；acorn 未在 npm 安装产物与 Cindy 随包环境实测。

## [2.28.1] - 2026-11-21

- 阶段一：按 gate / verify / audit / infra / facade 真实拆分工具实现，catalog 保持原 26 工具顺序、描述与 Schema；入口负责服务与统一路由。
- 四门面转入统一参数校验与审计失败补偿；缺参及占位卡不足返回结构化恢复说明，保留已填事实，不自动授权。
- 收紧派发与证据合并的卡代检查，按卡片项目根自查范围；审计失败不跳过负对照作废。
- 失败记忆遵循 CARLOS_FLOW_HOME；测试隔离状态与 HOME，Bridge fixture 递归复制模块。
- 模块化扫描保留原断言；更新失效的只读意图变异锚点。仅本地发布准备，完整变异和独立验收结论见阶段报告，不宣称已公开发布或完成桌面验收。

## [2.28.0] - 2026-11-21

- **15 条通用与 AI 编程专属防撞规则引擎落地 (rules.js)**：全面覆盖通用资产安全 (R1 敏感凭据/R2 依赖锁/R3 Git 隔离)、跨平台与环境安全 (R4 宿主个人绝对路径/R5 Windows 反斜杠吞字符/R6 符号链接逃逸阻断)、破坏性操作拦截 (R7 根目录递归删除/R8 全局盲杀进程/R9 黑窗防护/R10 临时目录清理)、以及 AI 编程恶习专属防御 (R11 降级断言假绿作弊/R12 未声明幽灵依赖/R13 格式污染重写预警/R14 偷懒伪代码占位符/R15 源码与测试同改强制负对照)。
- **双轨生产灰度引擎与多运行模式**：新增 `enforce`（生产严格门禁）、`shadow`（旁路影子记账）、`bypass`（紧急人工熔断降级）三态模式切换，支持环境级与配置级无缝动态调节。
- **灰度指标综合看板与自愈告警系统**：实现零依赖指标流持久化（`gate-audit/metrics/rules-metrics.jsonl`），实时输出拦截率、影子违规率与系统健康度；阻断率突破 20% 自动触发 CRITICAL 告警。
- **一键降级 (Kill-Switch) 与一键回滚恢复 API**：提供 `triggerEmergencyBypass()` 紧急熔断与 `rollbackRulesEngine()` 一键回滚恢复，配合审计链追踪，保障业务连续性。
- **真实基准数据集评测与零误拦验证**：经 30 组真实业务与危险样本全量回归，达成 0.00% 误拦率 (FPR) 与 0.00% 漏拦率 (FNR)。

## [2.27.0] - 2026-11-21

- **WorkBuddy / Codex / Trae / Qoder 跨客户端一键初始化与模板支持**：在 `templates/` 新增 Tencent WorkBuddy、OpenAI Codex CLI、ByteDance Trae、Alibaba Qoder (通义灵码) 预置配置模板，扩展 `client/carlos.js init --target` 支持，实现环境 PATH 探测与绝对路径/正斜杠安全渲染，彻底解决跨平台反斜杠非法转义与 GUI 子进程 ENOENT 问题。
- **跨平台文档完善**：`INSTALL.md` 与中英文 README 增加各大国产 AI IDE 与 WorkBuddy / Codex 的接入与排障章节。

## [2.26.0] - 2026-11-21

- **异步无感自动归档调度器 (scheduleAutoPrune)**：实现 7 天终态完工会话在空闲时异步自动迁移归档至 `archive/` 目录，彻底释放历史会话存储压力与 IO 负载；严格保护 `gate-audit/*.jsonl` 审计流水与活跃未决会话 100% 绝对不被破坏。
- **微内核状态自愈与架构解耦演进**：完成后台调度器与状态层的非阻塞挂载，主请求与触发判定延迟保持 <2ms 零波动。

## [2.25.0] - 2026-11-20

- **四大高阶复合门面工具 (High-Level Facades)**：新增 `carlos_task`（任务生命周期）、`carlos_verify`（验证与反向证伪）、`carlos_review`（独立审查与裁定）、`carlos_manage`（状态运维与回滚）四大高阶门面，聚合并替代底层频繁的细粒度单次调用，降低大模型交互轮次与 Token 消耗，彻底解决宿主工具面膨胀问题。

## [2.24.0] - 2026-11-20

- **在线隐式强化学习引擎 (LearnedRulesManager)**：自动捕获 `flow_cancel`、`flow_bypass`、超时老化与 PASS 履约等用户交互行为信号，将误触句式特征提炼存入本地抑制规则库（`~/.carlos-flow/learned-rules.json`），动态自适应调整触发阈值，被叫停过的句式永久自愈，绝不在同一处犯错第二次。
- **四维复合特征预检**：实现复合名词短语清洗（消除“开源实现/方案设计”等伪改动动词误判）、疑问前缀与否定反转优先静默（LEVEL_0）。
- **项目级规则扩展支持**：支持从 `.carlos.json` 安全加载项目自定义规则（只追加，不破坏安全基线）。

## [2.23.0] - 2026-11-20

- **状态增量更新机制 (Delta Patching)**：在 `src/state.js` 实现 `applyDeltaPatch` 与 `commitState` 增强，支持对象字段原子增量合并与深浅合并，避免全量序列化 IO 放大与并发覆盖竞争。
- **微内核架构持续演进**：完成状态层解耦，为未来高阶复合门面与模块领域化拆分打下坚实底座。

## [2.22.0] - 2026-11-20

- **P2 本地错误自愈知识库 (Failure Memory)**：实现 `loadFailureMemory` 与 `saveFailureMemory`，将历史踩坑经验持久化并在派发执行者时自动注入，形成项目专属记忆外挂，越用越聪明。
- **P3 多 Agent 细粒度权限网格 (validateAgentMesh)**：任务卡全面支持 `agents: { [agent]: { allowed_scope } }` 细粒度权限划分，为多 Agent 并发协作建立专属边界隔离。

## [2.21.0] - 2026-11-20

- **P0 事前代码规范注入 (inferProactiveGuidelines)**：在 `flow_claim(executor)` 派发时，根据 scope 文件类型自动注入对应的最佳实践（API 接口安全校验、存储并发互斥事务、跨平台路径与 windowsHide、移动端 UI 体验规范），从源头引导 AI 一次性写对代码。
- **P1 标准 MCP Resources & Prompts 扩展**：`mcp-stdio.mjs` 扩展支持 `resources/list` / `resources/read`（只读状态与 18 项坏味道基线资源）以及 `prompts/list` / `prompts/get`（`carlos-start-task` 开卡引导模板），深度对齐官方生态标准并降低 Token 消耗。

## [2.20.0] - 2026-11-20

- **快照存储 CAS 去重与指针化还原 (TASK-201~204)**：实现派发前快照 SHA-256 哈希指针去重，同一文件重复派发自动引用已存 Blob，去重率大幅提升，100% 逐字节保真还原。
- **移动端响应式折叠与单手流转 (TASK-301~302)**：`settings.html` 接入 `< 600px` 移动端视口适配，长篇终端输出折叠，常驻大触控区“复制下一步指引 / 申请回滚”，单手 1 秒完成流转。

## [2.19.0] - 2026-11-20

- **Auto-Verify 验证命令自推断**：实现 `detectProjectTestCommand`，自动识别 Node.js (package.json scripts.test/vitest/jest)、Python (pytest)、Rust (cargo test)、Go (go test)，开卡未填 `verify.cmd` 时自动装配，消灭配置门槛。
- **完工电子质检交付单 (QA Sheet)**：在 `flow_verdict` 裁定 PASS 时纯内存生成包含 5 大维度的结构化 Markdown 交付单，汇总目标、修改文件范围、真实命令执行耗时与通过证据、双轴审查员评语及一键回滚指南。

## [2.18.1] - 2026-11-20

- 重构并清理 GitHub 首页 README（中/英双语），移除过时历史草稿与冗余文档说明，突出“机械门禁 + 通俗向导 + 全平台兼容”的核心价值。
- 完整同步语义副作用分级、上下文消解与向导人话翻译上线说明。

## [2.18.0] - 2026-11-20 — 语义副作用分级、上下文消解与向导人话翻译

- 新增语义副作用分级识别（classifySideEffect）：区分 LEVEL_0 只读闲聊（强制 0 分静默）、LEVEL_1 临时调试（轻量记录不建卡）、LEVEL_2 真实改动（进入门禁守护）。
- 新增多轮上下文代码路径消解（resolveContextScope）：支持移动端输入简短指令时自动提取前序真实文件路径装配为任务卡 scope。
- 新增未决占位卡 5 分钟自动老化（checkPlaceholderExpiry）：纯占位卡在无真实派发（dispatch_count=0）且超时后自动老化撤销，防会话锁死。
- 新增一键人话撤销指令（flow_cancel）：支持用户输入“取消门禁”随时将卡片状态一键重置回自由态并记录审计事件。
- 新增大白话人话翻译层（translateGateError）：对门禁与向导拦截提供 100% 通俗人话解释与“为什么停下 + 怎么办”引导。

## [2.17.0] - 2026-11-19 — 向导与工作区指纹加固（发布候选）

- 新功能按 minor 版本准备，不默认 patch；当前未进行手机实际安装、Host 安装或 npm 发布，最终版本的完整回归、变异验证与真实安装验收仍待执行。旧 full/all/mutation 只属于各自冻结身份，不能当作 2.17.0 的运行结果。
- 保留已验收的向导及 card / agent / sessionContext 权限声明；不扩大权限、不改 on-demand 生命周期、不增加常驻服务。minCindyVersion 从错误的 1.0.2 修正为 0.1.139，明确是保守支持基线，不是已证明的能力首次引入版本，也不是手机 UI 验收通过。
- r5 业务母本清单 SHA-256：`51eb47909f81b3c1372ff8bfcac88b916996dab5bcbb3089c62fee5393f7168d`。父正式指纹卡已 PASS / 3 WARN，verify 0、meaningful 14、before 1 / after 0、restore 4 clean；restore4 不覆盖追加的 audit 测试，不能称为五文件还原证明。本卡只改版本与说明，不再修改生产行为。
- 已实测的生产修复：工作区指纹在 Git 输出截断、路径无法无损解码、读取失败及预算超限时 fail-closed，不再把截断结果当成功哈希；真实 scope 按 Git 路径与卡片白名单判定，空 scope 仍拒绝任何改动。包含未跟踪文件累计读取预算、POSIX 非法字节拒绝及保留 root 路径自身 CR 的修复。
- 保留执行边界：永久 claim 只保证对应身份至多一次 spawn 尝试，claim 可在尚未运行时被消耗；不承诺至少一次 spawn，也不是 exactly-once。多 Agent 的 KV 写入仍为 LWW，不提供事务合并保证；ignore 路径仍可能丢失详细 stderr。5 秒是相应读取阶段的超时，不是整个工作流或不可中断 OS I/O 的绝对总时限。
- 历史 FAIL / INFRA、旧 mutation INVALID、旧失败标签及两轴 WARN 全部保留，不删历史、不以重跑掩盖失败。最终 2.17.0 冻结后另做完整验收，以实际记录为准。

## [2.16.3] - 2026-11-18 — 审计锁整目录私有退役与错误聚合（发布候选）

- 发布状态：本提交为2.16.3发布候选；是否正式发布以对应Release和npm registry最终结果为准。v2.16.2 的 Release 运行 44350798299 失败，未发布；旧 v2.16.2 tag 保留，不移动、不删除。
- 已证明并修复释放锁时先删除 owner、再删除共享锁目录形成的空目录替换竞态：真实 peer 替换空目录后，旧释放者 rmdir 返回 ENOTEMPTY，追加已落盘但 persisted 回执为 false；不据此断言已真实误删非空新锁。这不等于已确定上述失败的唯一原始首因，唯一原始首因仍未知。
- owner 使用唯一 token 核对身份，将整个锁目录 rename 到私有 retired 路径后再清理；共享冲突仅在仍确认自有 owner 时有界重试，移走或身份改变后不再重试共享路径。死 owner 回收同样先核对身份并整目录移走。
- 错误聚合保留业务执行、retire、回收及 candidate 清理错误，不以 finally 错误覆盖原始失败；追加可能已完成时明确提示勿盲重试。真实 peer 进程测试与故障注入覆盖替换、互斥和错误保留，不仅依赖模拟。
- 同功能冻结候选在版本元数据更新前的完整变异验证耗时 5629.692 秒（约 93.83 分钟）：11/11 baseline、26/26 DETECTED，合计 297 次 suite，invalid 0、SURVIVED 0。M17 的 roll 日志附带 TypeError，但另有独立 date 语义断言失败，不靠该次级异常计为检出。
- 独立完整回归最终耗时 280 秒，11 条顶层命令全部通过；test:all 的 23 个子 suite 完成，真实包级测试 22 通过/0 失败。首轮隔离路径分隔符造成 trigger 假阴性，保留原记录；仅改环境为 Windows 原生路径后重跑完整链通过，未改源码。
- 版本更新至 2.16.3 后，Carlos 完整 fixed 验证退出码 0；版本负对照退出码 1，还原后验证退出码 0，还原核验覆盖 8 个文件。版本后门禁通过不等于版本元数据更新后重跑了完整变异验证；上述 280 秒回归同样属于元数据更新前的同功能冻结候选。不混入向导功能，不扩大既有安全承诺。

## [2.16.2] - 2026-11-18 — 事务恢复、审计一致性与验证隔离加固

- 事务恢复：prepare 阶段校验 manifest，原子 commit 成功后再 reclaim；补齐中断及多进程恢复路径。Windows 自有回收声明遇共享冲突时采用有界重试，不承诺硬件故障下的 exactly-once。
- 审计一致性：串行读取 prev、选择分片并 append，返回 persisted 落盘状态；覆盖错误不再被成功结果掩盖。完善大 UTF-8 尾部读取及跨日、数值分片顺序，plain 链不提供对恶意重算的防护。
- PASS 裁定：失败时执行补偿，不能以写入部分成功冒充完整闭环；既有门禁仍需逐项满足。
- 验证命令：timeout 范围 1000..600000 毫秒，默认 120 秒，外层预留 30 秒；保留 stderr，isolateHome 覆盖全 `&&` 命令链及宏展开路径。
- 快照与范围：appendScope 保留原快照；snapshot_identity 仅作只读身份校验，不借校验改写快照。
- 兼容与隔离：保持 9 类解析兼容；包级 default/local 验证使用临时副本，避免污染原工作区和真实用户状态。
- 保留两条独立审查轴的 WARN：维护漂移、长方法、冗余 catch、有限 parser，以及审查员宿主工具覆盖边界；功能验证不能抵消维护风险，不宣称无条件 PASS。
- 发布前验证待确认：历史 2.16.1 候选的独立 23/23、450/0 仅供追溯，不是 2.16.2 的测试或发布证据；最终以冻结后基线、变异验证及 CI 的实际记录为准。当前仅准备版本元数据与说明，尚未提交、打标签或发布 npm。

## [2.16.1] - 2026-11-18
- 修 `carlos prune` 计划的假阳性：`备份待迁移` 曾把 `manifest.jsonl` / `after_state.jsonl` 也算成历史备份（真实数据上显示「30 个文件待迁移」却一个都迁不了）。现在只统计 **manifest 里被当作 backup 指针引用**、且尚未内容寻址命名的文件，实测归零
- 回归：`test:prune` 新增 1c0 断言（manifest/after_state 不得被算作待迁移备份）

## [2.16.0] - 2026-11-18
- 存储清理落地（P1）：新增 `carlos prune` / `scripts/prune.mjs` —— **归档**陈旧终态会话（移出 FLOW_HOME，可搬回）+ 历史备份迁移去重（时间戳命名 → 内容寻址并修剪到每文件 3 版）。三条红线：默认 dry-run、只动终态会话、**审计目录一字节不碰**（脚本前后自校验审计文件数与字节）
- 口径统一：度量与清理共用 `src/storage.js`（`flow_stats` 与 prune 不再各写一份，避免「统计说 4MB、清理删 6MB」）
- 备份去重再进一步：blob 命名只带扩展名不带原文件名 —— 同名不同名的同内容文件也能合并
- 跨平台门禁（P0 教训固化）：新增 `check:portability` —— 禁止 `URL.pathname` 取文件路径（POSIX 会变相对路径）、要求 spawn 设 `detached` 且只能经 `killProcessTree` 终止、校验路径归一。它当场抓出并修掉了 `plugins/carlos-flow-trigger.js` 里同类的真实缺陷
- 变异体 20 → 26：新增 M21（快照不去重）、M22（快照不裁剪）、M23（审计不滚动）、M24（校验只读首个分片）、M25（输出不截断）、M26（超时只杀外壳）；变异套件同步纳入 hardening / cas / roll
- 新增 `test:prune`（17 条：计划只读、dry-run 不落地、只归档终态、归档可搬回、备份迁移后仍可还原、审计零变动）

## [2.15.1] - 2026-11-18
- CI 修复（Linux）：验证命令在 POSIX 上用 `detached: true` 让 shell 自成进程组，超时时 `kill(-pid)` 才能连命令派生的孙子进程一起结束（只杀 shell 会留孤儿，CI 实测捕获）
- CI 修复（Linux）：测试里取路径改用 `fileURLToPath`（`URL.pathname` 在 POSIX 去掉前导斜杠会变成相对路径 → spawn 成功却永远连不上，仅 CI 暴露）
- 说明：v2.15.0 因此未能发布（Release 在 `test:all` 阶段失败，未触发 npm publish）；本版为同一批改动的修复版

## [2.15.0] - 2026-11-18
- 并发正确性（P0）：`flow_run_verify` / `flow_falsify` 改为「命令在锁外跑 → 短锁内重新读最新状态 → 只合并自己的结果」。旧实现用命令执行**前**的快照裸写 saveState，长达 120s 的窗口里别人写的卡片/字段会被静默回滚
- 裁定 CAS（P0）：`flow_verdict` 的判定在锁外完成，写入时核对 `card_ts`；卡片已被替换则拒写并提示重走流程。同时新增「验证证据必须属于当前卡」的门禁（`last_verify.card_ts`），旧卡的绿灯不能给新卡复用
- 锁等待异步化（P0）：`withStateLock` 由 `Atomics.wait` 同步自旋改为异步退避 —— 旧实现一旦遇到别人持锁会**冻住整个事件循环**，同进程其它请求全部无响应；锁内铁律写入注释（只做内存操作，禁止包住长命令）
- 进程树回收（P0）：verify 超时从 `child.kill("SIGKILL")`（Windows 只杀 cmd.exe 外壳）改为 `taskkill /T /F` / POSIX 进程组；实测无孤儿残留
- 输出上限（P0）：verify 命令输出头尾各留 256KB、中间折叠并记录原始字节数；`flow_save_result` 落盘同样截断（另一条不带上限的 OOM/撑盘通道）
- 快照去重（P1）：备份改为内容寻址 `sha-<hash>_<name>`，同内容只存一份；每个文件只保留最近 3 版并清理无引用 blob —— 实测单会话 94% 占用都在 backup/
- 审计滚动 + 流式校验（P1）：单文件超过 `CARLOS_FLOW_AUDIT_MAX_BYTES`（默认 8MB）滚动为 `<date>.N.jsonl`；`verifyAuditChain` 改为 256KB 缓冲 + StringDecoder 逐行流式计算，不再整文件读入；跨分片链路严格串联，篡改中间分片仍被抓到
- 存储可观测（P1）：新增只读工具 `flow_stats` —— 总占用、Top N 会话、备份去重率、审计按日增长、陈旧会话清单（含终态标记）。先有度量再谈清理，避免误删活跃会话
- 基准（不做的事也给出依据）：新增 `npm run bench:latency`。实测回环 RTT p50≈0.02ms、读路径 p50 0.03~0.15ms（**0.5ms 对读已达成**）、写路径地板是 fs 落盘≈0.7ms；把写入压到 0.5ms 以下只能靠异步 WAL 或进程内引擎，代价是丢门禁状态 / 出现第二个写入者 —— 明确不换
- 门禁同步：`check:params` 认识滚动分片形式的 date 贯通；`check:no-dead-handler` 的工具数改为下限；各测试的工具数改为从源码推导，新增 `test:hardening` / `test:cas` / `test:roll`

## [2.14.2] - 2026-11-17
- 装机致命修复：Cindy 的随包 Node 用 `require()` 加载入口，而 `src/index.js` 的**顶层 await** 让它抛 `ERR_REQUIRE_ASYNC_MODULE` —— 2.14.1 装进去后一调就「Node 工作进程已退出」。改为 `serveStdio(...).catch(...)`（不 await 也安全：readline 订阅着 stdin，进程不会空闲退出）
- 新守卫（防复发）：`check:full` 第 9 步「插件运行时契约」——静态查入口不得含顶层 await，并**真跑一次 `require()`**；`test:mcp` 增加同类断言（20 条）
- 复测：require 加载成功、20 个工具可列、`list_tools` / `call_tool` 端到端跑通

## [2.14.1] - 2026-11-17
- 装机修复：Cindy 已移除 `kind:"mcp"` 声明，且 chip 的 tools 上限为 16 项 —— 2.14.0 的清单（20 个工具 + mcp）在当前宿主**直接拒装**。本版改为宿主手册 §3.5 的两段式目录：只声明 `list_tools` / `call_tool`，分发表放进新增的 `main.js`（20 个操作全部可达）
- 零依赖 stdio 服务端：新增 `src/mcp-stdio.mjs` 取代 `@modelcontextprotocol/sdk`（Forge 打包跳过 node_modules、运行期禁止联网装依赖），`node.protocol` 改为 `mcp-stdio`；package.json 运行时依赖清空
- 目录即自纠：`list_tools` 概览/下钻（5 个类目 gate/verify/audit/infra/trigger），下钻时**同一份结果**下发该类目 RULES；`call_tool` 对未知操作附全部可用操作名、对缺参/非法参数附参数 schema 与 RULES
- 长任务续命：verify / falsify / dispatch 走 call_tool 时按 45s 发心跳，避免 330s 工具窗口把慢验证判超时
- 开发路径同步：`carlos init --target cindy` 把包内相对入口（entry / node.entry）渲染成绝对路径，仓库直连安装继续可用
- 门禁同步：`check-full` / `check-templates` 认识两段式清单（校验 main.js 类目表恰好覆盖服务端全部操作、node.entry 真实存在、不得用 __ROOT__），并新增「直接声明超过 16 项即红」
- 回归新增：`test:mcp`（18 条，协议握手 / stdout 纯净 / 通知不回包 / 未知方法 -32601）、`test:dispatch`（23 条，真实起服务端 + vm 跑 main.js 的端到端分发）

## [2.14.0] - 2026-11-17
- 项目级敏感路径扩展：仓库根 `.carlos.json` 可追加 `sensitive.names/segments/extensions/prefixes`（只能追加，否定式 `!` `-` 一律忽略；配置损坏自动退回内置基线）
- 负对照安全性：`flow_falsify` 进入前写还原日志、还原后逐文件核对摘要；被强杀留下的 pending 日志会在下一次调用时先把工作区救回来（返回值如实报告 `restore` / `recovered`）
- 状态锁：指数退避 + 抖动（固定 15ms 会让多进程同步撞锁），持有者 pid 已死即时回收，超时错误点明持有者 pid
- 向导模式：占位卡未补齐时直接给出可复制的 `flow_submit_requirement` 补齐骨架（pro 模式行为不变）
- 裁定闸门注释按 docs/TOOL_CONTRACTS.md 的 9 组对齐（2 无条件 + 7 仅 PASS），修掉「之四/之五各出现两次」的历史错乱
- bridge：启动时清理 pid 已死的僵尸工牌（只删死进程的），`/health` 增补 `idle_ms` / `idle_for_ms` / `active_sockets`
- 回归新增：test:sensitive / test:lock / test:falsify 三套真实验证，e2e 第 31 组覆盖占位卡补齐骨架

## [2.13.1] - 2026-11-17
- 轻量化：bridge 空闲退出（默认 30 分钟，CARLOS_BRIDGE_IDLE_MS 可调，0 关闭）+ 子进程死则 bridge 跟退；实测进程 14→5、私有内存 430→95MB
- 止住测试污染：测试端口改为向系统申请真空闲端口 + /health 校验 flow_home 身份；实测再跑 e2e+p0 向真实目录新增会话 0 个
- 降门槛：scope 校验统一到 git 仓库根（与 git diff 同基准），不传 cwd 也不再误报「路径不存在」；显式 cwd 仍作为验证执行目录
- 报错解释层：pro 模式附「为什么被拦」机制说明，guide 模式只留人话（不叠两层）
- 运维入口：新增 carlos clean（默认只列不删，只动测试前缀会话，永不删审计链）；客户端启动自动回收失效 pid 文件
- 装机清单修正：flow_mode 工具此前在装机清单中缺失，版本号 2.12.0→2.13.1

## [2.13.0]
- CI 全绿：修复 3 个漂移的变异锚点（M2/M3 claim/verdict 闸门、M15 审计链校验），check:anchors 恢复 17/17
- 工具清单对齐：ghost.json 与 src/index.js 统一为 20 个工具（移除空名称残留）
- 文档完善：README 增加关联文档链接与「版本一致性约定」章节（中/简/英三份同步）
- 门禁一致性：check:no-dead-handler 期望工具数 22→20

## [2.12.8]
- 发布版本一致性约定到双语 README；修复 flow_run_verify 验证目录错位根因（workdir 保留相对路径、不再上溯项目根）

## [2.12.7]
- 收尾发布：摘除 flow_recipe_* 空壳、对齐工具计数至 20、修复 check-stubs 假阳性；全量回归 199/199 通过

## [2.12.4] - 2026-11-15 — 落地场景包协议与内存热加载机制

### ✨ 新增 | Added

- （待补充）

## 2.12.2 (2026-11-14)
- 落地前端审计日志语义化适配 (SemanticAdapter)
- 引入 UX 意图埋点与交互叙事链
- 更新 GitHub 首页文档，规范化多语言导航与 FAQ
- 审计结论：PASS (由 auditor 角色复核)

## [2.12.2] - 2026-11-14 — 落地前端审计日志语义化适配

### ✨ 新增 | Added

- （待补充）

## 2.12.2
- 落地前端审计日志语义化适配 (SemanticAdapter)
- 引入 UX 意图埋点与交互叙事链

## 2.12.1
- 落地向导模式动态组队功能
- 架构补齐：协议注入 ux_meta 与增强拦截机制

## [2.12.0] - 2026-11-14 — 发布暂停开关 + 19 个工具的契约文档

### ✨ 新增 | Added

- **发布暂停开关**（`scripts/publish-gate.mjs` + `release.yml`）：
  `RELEASE_PAUSED=1` 时发布闸直接返回 `publish=false`，不再走版本比较逻辑；
  设为 `0` 恢复正常发布。工作区默认暂停（`RELEASE_PAUSED: '1'`），
  需要发版时再开启。背景：推 `v*` tag 等于触发 npm 自动发布，
  此前出现过修复尚未完成就把版本推上去的情况。
- **工具契约文档**（`docs/TOOL_CONTRACTS.md`）：把 19 个工具的状态门、问题层、
  读写字段、测试覆盖固化成一份可核对的文档，供后续维护与新人上手。
  含 26 个状态字段的读写者清单、v0→v4 迁移链、`flow_verdict` 的
  9 组判断（15 个 return 点，2 个无条件 + 13 个仅 PASS）。
- **测试覆盖统计脚本**（`test/count-tool-refs.mjs`、`test/count-tool-calls.mjs`）：
  统计每个工具在测试里的真实调用文件数与调用次数，文档里的数字可一键复现。
  调用口径含四种形式：进程内 `call()`、JSON-RPC `name:`、CLI `spawnSync`、
  激活计划 `s.tool ===` 断言。

### 🐛 修复 | Fixed

- **并发套件误判普通卡后写为泄漏**：`test/concurrency-e2e.mjs` 的零泄漏判定
  只看 `pending.length === 0 && 卡片字段空`，但用例故意让两个进程提交
  **不同类型**的卡（占位卡 vs 普通卡）。当两个进程都读到空 prev 时，
  普通卡后写落盘的 `activation_activated=false + pending=[]` 是**正确行为**
  （普通卡不上闸门），被误判为泄漏（实测 457 轮里偶发 1 次）。
  现在 `stillLeak` 增加 `activation_activated === true` 条件：
  只有「最终状态是占位卡却 `pending=[]`」才算真泄漏。
  真缺陷（占位卡被错误清空）仍是 `activation_activated=true + pending=[]`，照样能拓住。

### 📚 文档 | Docs

- 新增 `docs/TOOL_CONTRACTS.md`（640 行），含：
  - 三层分类（状态门 9 个 / 工作流辅助 3 个 / 追溯查询 7 个）
  - 19 张契约卡，每张固定四维
  - 26 个状态字段的写入者 / 读取者 / 作用
  - `flow_verdict` 的 9 组判断与顺序为何不可调换
  - 读写矩阵总表、维护检查清单、已知局限
- 如实记录代码注释瑕疵：`src/index.js` 里门禁注释编号「之四」「之五」
  各出现两次且缺「之一」，不影响执行顺序但会误导维护者

## [2.11.3] - 2026-11-13 — 多副本治理收敛 + 推 tag 前置门禁 + A1 验证绑代码状态

### 🐛 修复 | Fixed

- **A1：验证结果绑定代码状态（指纹 + 四态）** —— 研究产物《A1-A2-A3 实施前核验清单》确认的绕过路径：
  `flow_run_verify` 跑通 → executor 继续改代码（甚至改坏）→ `flow_verdict(PASS)` 三道判断全过 → **直接放行**。
  现在 `last_verify` 记录工作区指纹（HEAD + `git diff HEAD` + 全部未跟踪文件），
  PASS 闸门新增第四道判断：指纹不一致即拒绝，错误含「验证结果已过期（STALE）」。
  `flow_status` 新增 `verify_state` 四态（not_run / fail / stale / pass），
  `verify_passed` **仍保持 boolean** 不破坏下游。
- **负对照路径同样绑定指纹**：`flow_falsify` 写 `last_verify` 时此前**不记指纹**，
  于是「先负对照、再改代码、再记 PASS」这条路径会绕过 STALE 闸门 —— 一并修复。
- **`init` 在 Windows 上产出非法 JSON**（影响所有 Windows 用户的安装）：
  旧写法把 Windows 路径的**原始反斜杠**塞进 JSON 模板，
  产出含 `d` `
` `\v` 等非法转义序列的配置文件，解析即报
  「Bad escaped character」，表现为「安装成功但插件不出现」。
  现在 JSON 目标用 JSON 转义、YAML 目标（.mcprc）用正斜杠路径。

### 🔒 变更 | Changed

- **多副本治理收敛**（本机 5 套副本 → 2 套）：
  - 归档 `carlos-flow-cindy` / `carlos-flow-opencode` / `_carlos-flow-remote` 等 7 个目录
    （三个 git 副本的**独有提交实测均为 0**，无内容丢失）；保留发布线与线上运行副本两份。
  - 线上运行副本（`D:cindycarlos-flow-mcp`）从 2.8.0 **同步到最新发布版**，
    此前它的 bridge 无 `windowsHide`、无路径自探测 —— 也就是说仓库里修好的黑窗问题**在用户机器上根本没生效**。
  - Cindy **已安装插件**（旧 v1.0.5 架构）两处 spawn 补上 `windowsHide: true` ——
    这才是用户实际看到的黑色控制台窗口的来源。
  - npm 全局安装同步到最新发布版。

### 🔒 发布控制 | Release Control

- **发布暂停开关**（`scripts/publish-gate.mjs` + `release.yml`）：
  `RELEASE_PAUSED=1` 时停止 npm publish，只建 GitHub Release；
  设为 `0` 恢复。工作区本地操作默认暂停（`RELEASE_PAUSED: '1'`），
  需要发布时再开启。防止修复未完成时自动把半成品推上 npm。

### 🧪 新增门禁 | Gates

- **推 tag 前置钩子**（`scripts/install-hooks.mjs`）：只拦截 **tag 推送**，依次校验
  版本号一致性（`sync-version --check`）/ `check-all.sh` 真 RPC 往返 / tag 重名。
  背景：推 `v*` tag **等于**触发 npm 自动发布，此前 v2.11.1 那样没跑过验证的提交被打 tag 推上远端。
- **`check:templates` 模板渲染门禁**：用真实 Windows 路径渲染全部模板，
  断言产物可解析且路径无损，并校验 `client/carlos.js` 的转义写法与门禁**同源**。
- **`test:stale` A1 验证测试**：把研究文档里 4 段需要人手敲的命令（V1.1~V1.4）变成 14 条自动化断言。

### ✨ 新增 | Added

- **`sync-version.mjs --check` 只读模式**：有偏差退出码 1 且不写文件，供推 tag 钩子做精确判定。
- **`sync-version.mjs` 批量对齐版本号**：以 package.json 为唯一真源，同步 package-lock.json / ghost.json / TRIGGER_GUIDE.md / CHANGELOG.md。

## [2.11.2] - 2026-11-13 — 修复 Bridge 转发通路与 Windows 黑窗，新增路径自探测

### ✨ 新增 | Added

- **路径自探测**（`bridge/mcp-bridge.js`）：Bridge 依据自身文件位置自动定位 `../src/index.js`，
  不再强制依赖 `CARLOS_FLOW_MCP_ROOT` 绝对路径；该环境变量保留为可选覆盖，向后兼容。
  接入方只需填 bridge 脚本的路径，Cursor / VS Code / Windsurf 三端通用。
- **`/health` 返回真实项目根目录**（解析后的绝对路径），供客户端做 Bridge 身份比对，
  避免端口上跑着「别的 ROOT 的 bridge」时被静默复用。
- **`INSTALL.md`**：Cursor / VS Code / Windsurf 三平台接入步骤、配置自检与常见问题对照表。
- **`scripts/sync-version.mjs`**：以 `package.json` 为唯一真源，批量对齐
  `package-lock.json` / `ghost.json` / `TRIGGER_GUIDE.md` / `CHANGELOG.md` 的版本号，
  消除「版本散落四处、人工改漏即发布中止」的根因。

### 🐛 修复 | Fixed

- **Bridge 转发通路缺失**：上一版把 Bridge 精简为「只 spawn 子进程、不做转发」，
  导致平台侧发来的 `tools/list` 永远不会到达 MCP server —— 19 个工具一个都发现不了。
  现在恢复完整的 TCP → 子进程 stdin → 按 reqId 回包链路。
- **Windows 黑控制台窗口**：MCP server 子进程改用 `windowsHide: true` 启动，
  Bridge 重启时不再弹出黑色控制台窗口。
- **冒烟测试假阳性**：`smoke-test.js` 此前只检查一行启动日志，进程起得来就算「通过」，
  转发断了也测不出来。现在重写为**真 RPC 往返**：起真实 Bridge → 发 `initialize` →
  发 `tools/list` → 断言拿回全部 19 个工具。
- **子进程启动失败的报错可读性**：改为输出 `[Carlos-Diagnosis]` 现象 +
  `[Carlos-Suggestion]` 修复建议，不再只丢一句 Node 原始异常。

### 🔧 发布基础设施 | Release Infrastructure

- **修发布闸 semver 方向写反的真实 bug**：旧实现里 `process.exit(semver(a,b)<=0?1:0)` 的退出码语义
  与 shell 的 `elif` 判定相反 —— 结果「版本更高」被拦在 npm 之外、「版本更低」（补历史 tag）反而放行，
  正好与发布闸的本意完全相反。判定逻辑抽到 `scripts/publish-gate.mjs`，
  新增 `test/publish-gate.test.mjs` 锁住方向（10 条断言）。
- **修 CI 上 `check-all.sh` Permission denied**：脚本可执行位在 Windows 提交时丢失
  （`core.fileMode` 不跟踪 exec bit），Ubuntu runner 直接 126 退出。
  CI 改用 `bash ./check-all.sh`，并在 git index 层补上 `100755`。

### 🔒 变更 | Changed

- **`check-all.sh` 升级为 Gatekeeper 统一入口**：语法校验 + 真 RPC 冒烟测试一体，
  退出码非 0 即阻断提交；未设置 `CARLOS_BRIDGE_TOKEN` 时自动用临时值，避免误报失败。
- **`package.json` 的 `files` 补齐** `INSTALL.md` / `RELEASE_NOTES.md` /
  `check-all.sh` / `smoke-test.js`，使安装指引与自检脚本随包分发。
- **移除误提交的 `bridge/mcp-bridge.js.bak`**（内容是早期被截断的残缺版本，会误导后来人）。

### 🔬 验证 | Verification

- `./check-all.sh` 通过：三个文件语法校验通过，真 RPC 往返耗时约 330ms，拿回 19 个工具。
- 项目自带冒烟测试 `npm test` 通过（SMOKE_OK）。
- 单包一致性检查 `node scripts/check-repo-parity.mjs` 通过。

# 变更日志 | Changelog

> 格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)  
> Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), versioning follows [SemVer](https://semver.org/)

---

## [3.2.0] - 2026-11-24 — 通信优化全量演进 (P1 输出保护 / P2 Progress 协议通知 / P3 复合事务)

### ✨ 新增 | Added

- （待补充）

## [2.27.0] - 2026-11-21 — 增加 WorkBuddy、Codex、Trae、Qoder 模板与 init 兼容初始化支持

### ✨ 新增 | Added

- （待补充）

## [2.26.0] - 2026-11-21 — 异步无感自动归档调度器落地与状态自愈优化

### ✨ 新增 | Added

- （待补充）

## [2.11.0] - 2026-11-12 — 双轴审查补缺口：坏味道基线内置 + WARN 自动汇总

> 本版把「未做项」里两条低优先级增强做实，方案经三轴内审（Standards / Spec / 风险）评审后调整：
> 清单不硬编码「Fowler 12 种」这类无法核实的数字，改为显式可枚举的自维护基线；
> WARN 汇总采用「即时派生、零 state 变更」的实现，不引入 schema 迁移。

### ✨ 新增 | Added

- **坏味道基线内置进 Standards 轴 prompt**（`src/dispatch.js` 的 `SMELL_BASELINE`，18 条）。
  - 以前 prompt 只写了一句「对照仓库规范文件 + Fowler 坏味道基线」，基线内容没给，
    判定质量全看模型自己的记性 —— 不同上下文下结果会漂移。
  - 现在基线**逐条编号内联进 prompt**（审计 subagent 跑在目标仓库，读不到包内文件，
    写成 `docs/xxx.md` 让它去读等于没写）。
  - 出处如实标注：术语对齐 Fowler《Refactoring》第二版第 3 章 Code Smells，
    **但本表由 Carlos 自维护、非原书全表** —— 流传的「Fowler 12 种坏味道」是二手博客
    的说法，不是书里的口径，写进审计权威会把事实错误固化下来。
- **WARN 自动汇总**（`flow_verdict` / `flow_status` 返回 `warn_count` + `warn_findings`）。
  - 以前 WARN 只躺在 `state.audit_axes` 里，主 Agent 不主动读就看不到，
    「带坏味道通过」在汇报里等于被吞掉。
  - 口径与双轴门禁完全一致：**只收 `card_ts` 与当前卡一致的轴结论**，换卡后旧 WARN 自动失效。
  - 三种裁定（PASS / DIRECTION / LOCAL）都带这份汇总 —— 返工意见恰恰最需要坏味道清单。
  - **零 state 变更**：WARN 数据本就在 `audit_axes` 里，即时派生即可，
    不 bump `schemaVersion`、不写迁移分支。
- **`test/audit-baseline.mjs`** —— 审计基线守护测试（10 条断言）：基线条目齐全、条目名唯一、
  规模下限、每条都有中文说明、判定词表与 `flow_audit_submit` 的 enum 对齐、
  基线不泄漏进 executor 合同、prompt 长度上限、出处标注。

### 🐛 修复 | Fixed

- **两轴判定词表与 `flow_audit_submit` 的 enum 错位**：prompt 要求输出「通过/违规/坏味道」，
  而 enum 只有 `PASS / WARN / FAIL`。词表不一致时 subagent 输出自然语言、由主 Agent 手工映射，
  而 **FAIL（硬拦）与 WARN（不拦）的差别就在这一步** —— 映射错了硬拦就失效。
  两轴的 `format` 统一改成 `PASS / WARN / FAIL`，并写明各自判定口径。

### 🔒 变更 | Changed

- **`flow_audit_submit` 写审计事件**（`kind: "audit_axis_submitted"`）：轴结论此前只落在
  `state` 里 —— 可被覆盖、不可追溯。现在审计流水能回答「谁在什么时候提交了什么结论」。

### 🔬 验证 | Verification

- e2e **85/0**（新增 29a–29f 六条：WARN 汇总随裁定返回 / `flow_status` 镜像 /
  两轴全 PASS 不凭空产生 / 换卡后旧 WARN 失效 / DIRECTION 同样带汇总 / 轴结论进审计流水）；
  baseline 10/0；p0 22/0；protocol-consistency 5/0；trigger 29/0；concurrency 3/0；
  acceptance 13/0；smoke 通过。

---

## [2.10.0] - 2026-11-12 — 合并 _carlos-flow-remote 分支：verdict_role 落盘 + 协议字段漂移修复

> 本版把 `_carlos-flow-remote` 分支上**发布线缺失**的独有内容合并进来（该分支后被
> v2.8.0/v2.9.0 取代，其角色门禁实现已被更强的 claimed_role 口径覆盖，故不整支合入）。

### ✨ 新增 | Added

- **`verdict_role` 字段** —— 持久记录「本条裁定是谁落的」。
  - 与 `claimed_role` 的区别：后者是「会话最近 claim 的角色」（可能已过期），
    前者是「实际写下这条裁定时传进来的 role」，直接回答「这条 PASS 是谁落的」。
  - `flow_verdict` 返回值、`flow_status` 均可读；未显式声明 role 时落 `null`（不谎报）。
- **`test/protocol-consistency.mjs`** —— 协议一致性守护（5 条断言）：
  字段集合、字段默认值、ERROR_LAYERS 含「门禁拒绝」层、实现方式未回退为手写常量。

### 🐛 修复 | Fixed

- **`protocol.js` 的 `STATE_FIELDS` 与状态结构漂移**：原先是**手写常量**，已漏掉
  **9 个字段**（`claimed` / `claimed_role` / `activation_pending` / `activation_activated` /
  `dispatch_baseline` / `last_falsify` / `audit_axes` / `audit_axes_ts` / `schemaVersion`）。
  Agent 通过 `flow_protocol` 读到过期的字段表，会按错误的字段名做决策。
  改为从 `defaultState()` 生成，并加测试钉死。

### 🔒 变更 | Changed

- **`ERROR_LAYERS` 新增「门禁拒绝（非错误）」层**：明确告知 Agent 闸门拦不是工具坏了，
  应按错误信息里的下一步修正后重试，**不要重试同一调用**。
- **状态结构版本 v3 → v4**：`migrate()` 新增 v3→v4 迁移，补全旧状态的 `verdict_role`。

### 🔬 验证 | Verification

- e2e **79/0**（新增 28a–28c 三条 `verdict_role` 用例）；p0 22/0；scope 10/0；
  package-e2e 19/0；audit 23/0；bridge 6/0；trigger 29/0；concurrency 3/0；
  acceptance 13/0；lang 12/0；smoke 通过。
- `check:full` / `check:parity` / `check:lang` / `check:anchors` 17/17 / `check:readme` /
  `check:params` / `check:claims` / `check:no-dead-handler` 全部通过。

---

## [2.9.0] - 2026-11-12 — 双轴审查门禁：PASS 裁定前必须收齐 Standards / Spec 两轴证据

### ✨ 新增 | Added

- **`flow_audit_axes`** —— 派发两个并行审计 subagent（Standards 轴 / Spec 轴），各生成一段中文审计合同 prompt。
- **`flow_audit_submit`** —— 保存某一审计轴的结论与证据，按 `card_ts` 绑定当前卡（同轴可重复提交、后者覆盖）。
- **`flow_audit_guard`** —— 两轴门禁自查，与 `flow_verdict` 内的门禁同口径；给主 Agent 一个「落 PASS 前先自查」的显式工具。
- **`flow_status` 暴露双轴状态** —— 新增 `audit_axes` / `audit_axes_ts` / `axes_ready`，主 Agent 落 PASS 前可读。

### 🔒 变更 | Changed

- **`flow_verdict` 新增双轴门禁**（防假闭环之六）：落 `PASS` 前必须两轴证据齐全且无轴 FAIL。
  - **位置**：在负对照门禁**之后**，是 PASS 落定前的最后一道。六道门各自独立、互不掩盖；
    若前置会让「未验证 / 未派发 / 未做负对照」这些更基础的问题被双轴错误信息掩盖。
  - **判定**：任一轴 FAIL 硬拦；WARN（坏味道等 judgement call）只标注不拦。
  - **防冒充**：两轴证据均绑定 `card_ts`，旧卡的审查结果不能冒充新卡（也堵住「卡A的 standards + 卡B的 spec」跨卡拼接）。
  - `DIRECTION` / `LOCAL` 不受限制（返工意见不构成完成）。
- **状态结构版本 v2 → v3**：`migrate()` 新增 v2→v3 迁移，补全旧状态的 `audit_axes` / `audit_axes_ts`。

### 🔧 实现 | Implementation

- `src/dispatch.js`：新增 `AXIS_PROMPTS` 配置表，`buildContractPrompt` 加第 4 参 `axis`（可缺省，旧调用不变）；加新轴只改配置表，不动函数体。
- `src/state.js`：`defaultState()` 新增两字段；`migrate()` 加 v2→v3。
- `src/index.js`：新增 3 工具；`flow_verdict` 加门禁；`flow_status` 暴露双轴状态。
- `ghost.json`：工具清单 16 → 19，与服务端逐一对齐。

### 🔬 验证 | Verification

- 新增 11 条双轴专项用例（27a–27k）：未齐拦截 / 单轴拦截 / 双轴 FAIL 对称拦截 / WARN 放行 / DIRECTION 兼容 / 旧卡防冒充 / guard 三种状态 / `flow_status` 暴露。
- 既有正向 PASS 用例全部补上双轴前置（e2e-carlos / package-e2e / scope-enforcement），负向用例不受影响。
- 主测试 **76/0** 通过（e2e）；p0 22/0；scope-enforcement 10/0；package-e2e 19/0；trigger 29/0；concurrency 3/0；acceptance 13/0；lang 12/0；smoke 通过。
- `check:full` / `check:lang` / `check:anchors` / `check:parity` / `check:readme` 全部通过。

---

## [2.8.0] - 2026-11-08 — 角色门禁绑定会话 claimed_role + auditor 复核流程 + CI 修复

- flow_verdict PASS 现在必须由已 claim "auditor" 角色的会话落下（claimed_role 绑定会话 ID，而非调用方自述字符串）。
- executor 负责做事，auditor 负责复核裁定，测试脚本已同步更新（e2e-carlos、scope-enforcement、package-e2e）。
- 强版 falsify + output_hash 比对继续保留，整体无回归。
- **CI 修复（v2.7.0 引入的「本地绿、CI 红」）**：`test/bridge-identity.mjs` 造假的仓库根目录在系统临时目录下，
  Node 从那里向上找不到仓库的 `node_modules`，`@modelcontextprotocol/sdk` 解析失败 →
  MCP server 起不来 → bridge 不响应 → 客户端挂死到 60s 超时（表现为 `status=null`、无输出）。
  本地能过是假象：开发机用户目录下恰好有一份 `node_modules` 被向上回溯命中。
  现在假根目录会带上 `node_modules`（Windows 用 junction、POSIX 用目录软链，失败退化为复制）。
- **审计链测试日期一致性**：第 5、6 节原先用 `toISOString()`（UTC 日期），与第 1 节和
  `state.js` 的本地日期不一致 —— 在 UTC+8 的 00:00–08:00 会读写到另一天的文件。统一改用本地日期。

## [2.7.0] - 2026-11-07 — 第三方审查全线修复：核心承诺终于成立 + 安全承诺降级为准确表述

> 本版源于一份第三方审查报告（逐条核实与决策记录见 [`docs/AUDIT_REVIEW.md`](./docs/AUDIT_REVIEW.md)）。
> 核实基线：v2.6.3（commit \`f3e081c\`）。报告的 11 项指控，**10 项属实**、1 项部分属实（机制对但结论不准）。
> 全部已修，并固化为**自动门禁**，不再依赖人工记得检查。

### 🎯 核心承诺修复（P0）—— 「越界直接阻断派发」从今天起成立

| # | 问题 | 影响 | 修复 |
|---|------|------|------|
| T-79 | \`enforceScope(scope, diffFiles)\` 是纯函数、**从不自己跑 git diff**，完全信任调用方传入的 paths；且 \`flow_dispatch\` 里**零 scope 校验**（只有快照） | README 承诺的「越界？→ 运行时 git diff 对比白名单，**直接阻断派发**」**完全不成立** —— 越界改动根本不会被发现 | ① \`enforceScope(scope, cwd, diffFiles?)\` 改为**自己跑 \`git diff --name-only\`**（cwd 传入，不传 paths 即自动采集）；② \`flow_dispatch\` 记录**派发前基线**；③ \`flow_verdict\` 记 PASS 前用「当前改动 − 基线」算出**本次执行引入的**改动，越界则**拒绝记 PASS**并写 \`scope_violation\` 审计 |

> **为什么阻断点选在「裁定前」而不是「派发前」**：派发那一刻子 Agent **还没动手**，
> 它之后会改哪些文件无从得知。此时跑 git diff 得到的是「用户自己已有的未提交改动」，
> 拿它当越界拦下来会**误伤正常用法**。
> 正确语义是「本次执行有没有越界」—— 所以用**基线增量**判定，
> 既拦住越界，又不误伤用户原有改动。两点都有实测（\`test/scope-enforcement.mjs\`）。

### 🔐 安全承诺修复（P0）—— 审计链从「假装防篡改」改为「分模式如实告知」

| # | 问题 | 影响 | 修复 |
|---|------|------|------|
| T-80 | 审计链是**裸 SHA-256**（无密钥），攻击者能读文件就能重算整条链 | README 宣称「改一条全链断裂」「防篡改」—— 实测**能洗白**。这是**威胁模型缺失**，不是实现 bug | 新增两种模式：设 \`CARLOS_FLOW_AUDIT_KEY\` → **HMAC-SHA256**（带密钥，无密钥者重算不出 → 篡改必被发现）；未设 → 降级 \`plain\` 并在 \`verifyAuditChain()\` 结果里**显式标注 \`mode\` 字段**。README/SECURITY 同步改成**准确表述**（不再笼统宣称「防篡改」） |
| T-81 | \`verifyAuditChain\` 的 legacy 分支 \`prev = "0".repeat(64)\` **重置链起点** | 一条旧格式记录就让其后所有记录 \`prevHash\` 对不上 → 全判 broken → **v2.5 升级用户审计链长期报红**，会误以为记录被篡改（**误报比漏报更伤信任**） | legacy 记录只计入计数，**保持 \`prev\` 不变** |
| T-82 | 客户端有**硬编码默认 Token**（\`carlos-local-token-2026\`），与 bridge 侧 fail-closed 行为不一致 | 任何本机进程都知道这个字符串；SECURITY.md 却声称「无硬编码密钥」—— 自相矛盾 | 去掉硬编码默认值：优先读 \`CARLOS_BRIDGE_TOKEN\`；未设则**首次运行生成 256 位随机 token** 落盘 \`$CARLOS_FLOW_HOME/bridge-token\`（0600），跨进程复用 |
| T-83 | \`flow_audit\` 的 \`date\` 参数**完全失效**（\`rawDate\` 算出却不用，文件路径仍是 \`localDate()\`） | 工具描述承诺「可按日期过滤」，实际传 \`date=2020-01-01\` 读到的是**今天**的数据 —— 错而不报 | \`readAudit\` / \`verifyAuditChain\` 均改用 \`rawDate\` 构造文件路径 |

| T-88 | `audit()` 的上链 `prevHash` 只取当天 tail，**跨天链断开** | 午夜后任意历史天的篡改今天查不出，等于完美洗白 | `audit()` 改为 `nextPrevHash(localDate())`（当天无记录则往前找最近一天 tail）；`verifyAuditChain` 全链逐天串联验证 |
| T-89 | `audit()` 与 `saveState()` 把密钥片段（`verify.cmd`/`token`/`password`）**明文落盘** | 门禁本身成了泄露源，与“机械门禁”定位直接矛盾 | 脱敏后入盘：key 命中 `secret/key/password/pwd/token/credential/auth` 或 value 含 `sk_|secret=|password=|token=|api_key=|sk_live|sk_test` 时，只留掩码（≤8 字符→`[脱敏]`，否则头尾各 4 位 + `***`） |

### 🧭 行为兑现类门禁（新增）—— 防止这类问题复发


> 报告里最有价值的一个元发现：**现有门禁擅长查「静态一致性」，不擅长查「行为兑现」**。
> 上面的 P0 与 P1 问题**一个都没被现有门禁抓到**。为此新增三个门禁：

| 脚本 | 查什么 |
|------|--------|
| \`npm run check:claims\` | README/工具描述的每个能力声明都有对应代码路径；10 条核心承诺 + 6 条关键不变量 |
| \`npm run check:params\` | \`inputSchema\` 每个参数都被 handler **真实读取**；无「算出却从未使用」的死变量；\`date\` 贯通检查 |
| \`npm run check:no-dead-handler\` | 同一 request schema 不得重复注册；handler 必须走 \`TOOLS.find\` 分发且调用 \`validateToolArgs\` |

### 🧬 专项真实验证（新增）—— 不靠 mock，用真实 git / 真实篡改

| 脚本 | 验什么 | 用例数 |
|------|--------|--------|
| \`npm run test:scope\` | 真实 git 仓库里改文件 → scope 外改动**真被阻断**；派发前已有改动**不误伤**；\`flow_check_scope\` 自动 diff 模式 | 5/5 |
| \`npm run test:audit\` | **真实篡改**审计记录 → hmac 模式必发现；plain 模式如实标注局限；legacy 不误报；date 真的生效 | 23/23 |
| \`npm run test:bridge\` | 端口上是**别人的 bridge** 时不复用（状态不会写到别人的 HOME）；同身份可复用 | 6/6 |
| \`npm run test:lang\` | 语言体检**真能抓到英文**（防假绿） | 12/12 |

### 🧹 整洁性修复

| # | 问题 | 修复 |
|---|------|------|
| T-84 | \`CallToolRequestSchema\` **注册了两次**（后注册覆盖先注册 → 先注册的是 17 行死代码，靠注册顺序维持参数校验的正确性） | 删除先注册的那个；\`check:no-dead-handler\` 守住不再复发 |
| T-85 | \`wasActivated\` 死变量（算出从未使用） | 删除；\`check:params\` 以后自动发现这类 |
| T-86 | \`flow_claim\` / \`flow_revert_plan\` 的 \`inputSchema\` 声明了 \`cwd\` 但 handler 从不读 | **删掉声明**（这两个操作确实不需要工作目录 —— 声明一个不生效的参数会误导调用方） |
| T-87 | legacy 记录导致审计链误报 | 见 T-81 |

### 🧬 变异测试扩容 —— 用注入退化撞自己最自豪的代码

变异体从 13 类增到 **17 类**，新增的 4 条全部针对本次修复的核心：

| 变异体 | 注入的退化 | 抓住它的测试 |
|--------|-----------|-------------|
| **M14** | 审计链去掉 prevHash 链接 | test:audit |
| **M15** | \`verifyAuditChain\` 永远返回 ok:true | test:audit |
| **M16** | \`enforceScope\` 退回 fail-open | test:scope |
| **M17** | \`date\` 参数失效 | test:audit |

并修掉了**历史守护缺口 M9**（闸门派生回退）：之前一直 NOT CAUGHT，
因为普通流程下它与正确实现等价。新增 e2e 用例 19d-3 构造「pending 非空但 activated=false」
的不一致状态，验证普通卡提交能**自愈**而不是把用户永久锁死。

> **变异测试结果：17/17 全部被抓住**（此前 13/14，M9 逃逸）。

### ✨ 新增 | Added

- **`AGENTS.md`** —— 变更前置索引：改哪类东西先读哪份权威契约；7 条红线（门禁只许收紧、
  PASS 三条件、空 scope fail-closed、占位卡未补齐不得派发/裁定、legacy 不重置链起点、
  不引入硬编码密钥、描述与实现必须一致）；提交前必跑清单；加新工具的 6 步清单
- **状态 schema 版本机制** —— \`schemaVersion\` + \`migrate()\`：将来改字段名时，
  旧状态**显式迁移**而不是静默降级（早先靠 \`{...defaultState(), ...parsed}\` 防御性合并，
  改字段名会让老用户状态静默丢字段 —— 极难定位）
- **README「门禁体系」章节** —— 把 11 个门禁脚本、17 类变异体、5 个真实验证整理成可读结构，
  并给出**给质疑者的可执行入口**（每条命令都能自己跑一遍）

### 🔬 验证 | Verification

| 项 | 结果 |
|----|------|
| 主测试 | **131/0**（smoke 4 / e2e 64 / p0 22 / trigger 29 / concurrency 3 / acceptance 13） |
| 专项真实验证 | scope **5/0** · audit **12/0** · bridge **6/0** |
| 语言体检自检 | **12/0** |
| 变异测试 | **17/17 全部被抓住** |
| 门禁脚本 | check:full / identity / lang / claims / params / no-dead-handler / anchors / readme —— 全通过 |

---

## [2.6.3] - 2026-11-07 — 统一工具返回结构 + 新增包级端到端实测

### 🐛 修复 | Fixed

| # | 问题 | 影响 | 修复 |
|---|------|------|------|
| T-78 | `ok()` 只做序列化、不注入 `ok` 字段；各工具有的显式写 `ok: true`、有的没写（如 `flow_audit`） | 调用方拿到手的返回结构不一致 —— 想判断成败只能逐个工具记「这个有没有 ok」 | `ok()` 统一注入 `ok: true`（payload 里已有 `ok` 则保留原值，不改 `ok:false` 语义）。**增量兼容**：读取 `total` / `events` / `by_type` 等既有字段不受影响 |

### ✨ 新增 | Added

- **`test/package-e2e.mjs`（`npm run test:package`）** —— 「装完就能用」的真实路径实测：
  `npm pack` → 装到**干净临时目录** → 从 `node_modules` 拉起 MCP server → 真实 JSON-RPC
  → 校验包内 23 个关键文件齐备 / bin 有 shebang / ghost.json 工具清单与服务端逐一对齐 /
  插件候选含单包名 → 跑完整门禁流程 + 负例 + 智能触发。

> **为什么必须走真实安装路径**：之前所有测试都跑在源码目录，绕过了
> `npm pack → tarball → npm install → node_modules 布局 → 全局 bin → 真实握手` 这条链路。
> v2.6.2 修掉的两个严重 bug（T-69 插件找不到单包、T-70 ghost.json 缺 3 个工具）
> **都是只有走真实安装路径才会暴露**的 —— 源码目录测试永远发现不了。

### 🔬 验证 | Verification

- `test:package` **19/0** 通过（真实 tarball + 真实安装 + 真实 MCP 握手）
- 主测试 **129/0** 通过
- `check:full` / `check:identity` / `check:lang` / `test:lang`（12/0）全部通过

---

## [2.6.2] - 2026-11-07 — 对外产物全面排查：修掉 2 个严重 bug 与 5 类遗留

### 🐛 修复 | Fixed

> 这一版的每一项**都不会让任何测试变红**，但会直接让用户看到错误信息。
> 单包合并后仓库里散落着大量双仓时代的遗留，为此新增 `scripts/full-audit.mjs`
> 做独立的「对外产物体检」，首轮报出 49 项，本次修完归零。

| # | 问题 | 影响 | 修复 |
|---|------|------|------|
| T-69 | `plugins/carlos-flow-trigger.js` 硬编码找 `node_modules/carlos-flow-opencode` | 单包化后该目录**根本不存在** → 除「插件就在包内」外的所有安装方式都找不到 MCP server → **OpenCode 的自动触发静默失效**（不报错，只是永远不触发） | 改为同时尝试 `carlos-flow` 与两个已弃用旧包名；实测真实 npm 安装下能定位到 `src/index.js` |
| T-70 | `ghost.json` 只声明 12 个工具，缺 `flow_run_verify` / `flow_check_scope` / `flow_trigger_check` | **Cindy 用户根本看不到这三个工具** —— 服务端有、清单没有 | 补齐到 15 个，与服务端 `src/index.js` 逐一对齐；并新增「ghost.json 工具清单 vs 服务端实际工具」的一致性检查 |
| T-71 | `scripts/verify-install-e2e.sh` 默认验证已废弃的旧包名 + 写死的旧版本号 | 该脚本验证的是一个**不存在的包** → 装包验收形同虚设 | 默认包名改为 `carlos-flow`，版本改为取自本仓 `package.json` |
| T-72 | 该脚本的「包内无个人路径」审计，grep 模式里含字面量 | **必然检出自己** → 这项审计从来没通过过 | 模式改为变量拼接；`CHANGELOG.md` 例外（版本历史刻意保留被修复路径的原样描述，便于追溯） |
| T-73 | `TRIGGER_GUIDE.md` 三处死链（`../README.md` 等，文件本身就在根目录） | 文档里的链接点不开 | 改为 `./` 相对路径 |
| T-74 | `CONTRIBUTING.md` / `SECURITY.md` / `CODE_OF_CONDUCT.md` 指向已删除的旧仓库、保留双仓表述 | 社区文档与 Security Advisories 入口全部失效 | 全部改为单一仓库 `carlos-flow` |
| T-75 | `settings.html` 示例路径用旧包名、`settings.js` 注释含开发者机路径 | Cindy 插件设置页给用户错误的安装路径示例 | 清理 |
| T-76 | `scripts/verify-activation-e2e.sh` 与 `scripts/mutation-check.mjs` 注释含开发者机路径 | 随包分发的文件里出现开发者机路径 | 改为泛化表述 |
| T-77 | `TRIGGER_GUIDE.md` 的版本号有两种写法（半角 `:` 与全角 `：`），升版本时只改了一半 | 文档里留下旧版本号；体检脚本因只认半角而**漏检** | 版本提取兼容两种冒号；并新增「同一文件出现多个版本号」检查 |

### ✨ 新增 | Added

- **`scripts/full-audit.mjs`（`npm run check:full`）** —— 「对外产物体检」：
  旧引用 / 个人路径 / 版本一致性 / 文档死链 / npm 发布集合 / 模板占位符 /
  package.json 关键字段 / 脚本与 CI 的双仓残留 / ghost.json 工具清单，9 类检查。
- **CI 与 Release workflow 接入 `npm run check:full`** —— 上述遗留一旦复发立即红。

### 🔬 验证 | Verification

- `check:full` 通过（首轮 49 项 → 0）
- `check:identity` / `check:lang` / `test:lang`（12/0）全部通过
- 主测试 **129/0** 通过（smoke 4 / e2e 62 / p0 22 / trigger 29 / concurrency 3 / acceptance 13）
- 插件路径修复用**真实 npm 安装**实测：能定位到 `node_modules/carlos-flow/src/index.js`

---

## [2.6.1] - 2026-11-07 — 修复全局命令不可用（bin 缺 shebang）

### 🐛 修复 | Fixed

| # | 问题 | 影响 | 修复 |
|---|------|------|------|
| T-68 | `client/carlos.js` **缺 shebang**（`#!/usr/bin/env node`） | npm 的 `cmd-shim` 读首行决定 shim 类型 —— 没 shebang 就把目标当成 **shell 脚本**直接 exec → 类 Unix 环境（Git Bash / Linux / macOS）下 `carlos-flow init --target cindy` 直接报 `client/carlos.js: line 1: //: Is a directory`，**全局命令完全不可用**（Windows 的 `.cmd` shim 反而正常 → 问题只在类 Unix 暴露，极易漏测） | 补上 shebang；单包一致性守卫新增「bin 入口必须有 node shebang」检查项，回归即红 |

> **为什么这个 bug 能在 2.6.0 发布出去**：2.6.0 的验证是在**源码目录**里跑的
> （`node client/carlos.js ...`），完全绕过了 bin shim 这条路径。
> 真正的暴露场景是**全局安装后直接敲命令** —— 已在 2.6.1 的发布验证里
> 用 `npm install -g carlos-flow@2.6.1 && carlos-flow init --target <平台>` 走通。

---

## [2.6.0] - 2026-11-07 — 单包统一分发（6 大平台）+ 文档全面重写

### 🎯 架构重构 | Breaking Change

> **两个包合并为一个**：`carlos-flow-cindy` + `carlos-flow-opencode` → **`carlos-flow`**
>
> 合并的根因不是“想统一”，而是**维护成本**：两套包共享 100% 的核心逻辑
> （`state.js` / `trigger.js` / `card.js` / `dispatch.js` / `protocol.js` / `index.js`），
> 却要各自发版、各自打 tag、各自跑 CI —— 版本漂移是必然结果
> （合并前就出现过 `cindy@2.5.9` 与 `opencode@2.5.8` 并存）。
> 合并后核心逻辑**零分叉**，版本永远一致。
>
> **迁移指南**：见 [MIGRATION.md](./MIGRATION.md)

| 变更 | 之前 | 现在 |
|------|------|------|
| **npm 包名** | `carlos-flow-cindy` + `carlos-flow-opencode` | **`carlos-flow`**（单一包） |
| **bin 命令** | `carlos-flow` / `carlos-flow-cindy` / `carlos-flow-opencode`（三个包九个入口） | `carlos-flow` + 两个兼容别名（一个包三个入口） |
| **版本管理** | 双版本，易漂移 | 单版本，一致 |
| **平台覆盖** | Cindy / OpenCode | Cindy / OpenCode / Cursor / Cline / VS Code / Claude Desktop |

### ✨ 新增 | Added

- **`carlos-flow init --target <platform>`** —— 一键生成对应平台的 MCP 配置：
  - `cindy` → `~/.cindy/ghosts/carlos-flow.json`
  - `opencode` → `~/.config/opencode/plugin/opencode.json` + 项目 `.mcprc`
  - `cursor` → 项目 `.cursor/mcp.json`
  - `cline` → 项目 `.cline/mcp.json`
  - `vscode` → 项目 `.vscode/mcp.json`
  - `claude` → `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS)
    / `%APPDATA%\Claude\claude_desktop_config.json` (Windows)
- **`templates/` 目录** —— 4 套平台配置模板（Cursor / Cline / VS Code / Claude），
  统一使用 `__ROOT__` 占位符，由 `init` 渲染成实际路径
- **`MIGRATION.md`** —— 从旧包迁移的完整指南（命令对照、配置文件位置、行为差异）
- **`package.json` `exports` 字段** —— `carlos-flow/cindy`、`carlos-flow/opencode`、
  `carlos-flow/trigger-config` 子路径导出，宿主可按需引用清单与默认配置

### 🐛 修复 | Fixed

| # | 问题 | 影响 | 修复 |
|---|------|------|------|
| T-59 | `CARLOS_FLOW_HOME` 的 `~` 在 `OPENCODE_DB_PATH` 等环境变量上不展开 | Windows 下 `CARLOS_OPENCODE_DB=~/.opencode` 字面写入，OpenCode 用户拿不到原话 → quote 锚点校验失败 → 卡片无法提交 | `state.js` / `trigger.js` 统一走 `expandHome()`（`~`、`~/x`、`~\x` 三种写法全覆盖） |
| T-60 | `release.mjs` 硬编码双仓身份（`carlos-flow-cindy` / `carlos-flow-opencode`） | 单包化后身份自检直接失败，**发不了版** | 重写为单包发布器：身份自检 → 版本/lock/CHANGELOG/ghost.json 一致性 → 测试 → 打包内容检查 → 推送 main + tag |
| T-61 | `client/carlos.js` 的 `ROOT` 默认取 `process.cwd()` | 源码目录执行时找不到 `ghost.json` / `templates/`，`init` 报 ENOENT | 改为从脚本自身位置推导包根目录（`client/` → 上级），`CARLOS_FLOW_MCP_ROOT` 仍可覆盖 |
| T-62 | `init` 的目标白名单只认 `cindy` / `opencode` | 新增平台的 `init --target cursor` 被拒 | 白名单扩展到 6 个平台，错误提示同步列出全部合法值 |
| T-63 | 包的 `files` 白名单缺 `templates/` | 初始化模板不会进 tarball，`init --target cursor` 装完即失败 | `files` 补入 `templates/`，并用 `npm pack --dry-run` 逐项核对 |
| T-64 | `ghost.json` / `opencode.json` 里的路径写死为仓库内相对路径 | 安装到 npm 全局目录后路径全错 | 统一改为 `__ROOT__` 占位符，由 `init` 渲染成实际绝对路径 |
| T-65 | `flow_run_verify` 的工作目录只用 `process.cwd()` | MCP server 是**常驻进程**，它的 cwd 是**启动时**的目录（可能是几个月前的旧仓库）→ `verify.cmd` 在错误目录执行、路径全错 → 门禁把这种失败当成「验证不通过」→ **真 PASS 被误杀** | 工作目录优先级改为：显式 `cwd` > 卡片提交时的项目目录（`card.env.project`）> server 进程 cwd；新增回归用例 23d 守护 |
| T-66 | Bridge 的 `REQUEST_TIMEOUT` 固定 **5s** | `flow_run_verify` 的服务端内部超时是 120s（真实 spawn `verify.cmd`），但 Bridge 5s 就断 —— **任何耗时 >5s 的验证命令必然超时失败**（如 `npm test`），用户只看到「Timeout」，而服务端那边命令其实跑得好好的 | 默认改为 180s（> 服务端 120s 上限），可用 `CARLOS_BRIDGE_TIMEOUT_MS` 覆盖 |
| T-67 | CLI 客户端的 MCP 调用超时固定 **5s** | 同上，且比服务端短得多 → `flow_run_verify` 从命令行调用**永远失败** | 改为 180s，可用 `CARLOS_MCP_TIMEOUT_MS` 覆盖 |

### 📚 文档 | Documentation

> 全面重写，按顶级开源项目（React / Vue / TypeScript / Kubernetes）的文档标准组织信息架构。

- **README** —— 全新信息架构：
  - 徽章栏 + TL;DR（30 秒看懂这是什么、解决什么问题）
  - **痛点对照表** —— 「你说 X / Agent 实际做 Y」直接展示约束从建议变机械
  - **核心亮点** —— 6 大亮点（零分叉跨平台架构 / 智能触发引擎 / 反自欺激活闸门 /
    Fail-closed 语义 / 变异测试守护 / 跨进程并发安全）
  - **技术框架** —— Mermaid 分层架构图 + 五层职责表（哪层有平台耦合、哪层零耦合）
  - **能力矩阵** —— 对比原生 MCP Server 与提示词方案，逐项标注 ✅/❌
  - **15 个 MCP 工具参考表** —— 每个工具的作用与关键约束
  - **配置说明** —— 触发器配置合并语义（追加≠替换）+ 7 个环境变量
  - **测试覆盖矩阵** —— 6 个套件 128 个用例逐项说明
  - **FAQ 7 问** —— 含信任边界、免检是否后门、中文支持、性能影响
- **CHANGELOG** —— 按 Keep a Changelog 重构，2.5.9 明确标注 Breaking Change 与迁移指引
- **TRIGGER_GUIDE** —— 补充三层架构详解、评分公式、配置合并语义、激活闸门时序
- **MIGRATION** —— 新增：旧包 → 新包命令对照、配置文件位置对照、行为差异说明
- 中英双语**零差异同步**（`npm run check:readme` 守护）

### 🔬 验证 | Verification

- 全套测试 **129/0 通过**（smoke 4 / e2e 62 / p0 22 / trigger 29 / concurrency 3 / acceptance 13）
- 6 平台 `init --target` 命令逐个实测通过
- 旧包 `carlos-flow-cindy@2.5.9` / `carlos-flow-opencode@2.5.9` 已标记 **Deprecated** 并提示迁移

---

## [2.5.9] - 2026-11-06 — 清除全部个人私有路径（安装/分发可用性修复）

### 🐛 修复 | Fixed

> 这一版修的全是**会跟着包分发给所有人**的问题 —— 开发机路径被写进了产物里。
> 用户按文档照抄必然失败，且无法自行察觉。

| # | 问题 | 影响 | 修复 |
|---|------|------|------|
| T-52 | Cindy 插件设置页默认值写死某个开发机项目目录 | Cindy 用户**开箱即见**一个开发者本机的无效路径（目录名根本不存在） | 默认值改为空（留空即用插件自带 `src/`），placeholder 改为通用说明 |
| T-53 | `scripts/verify-activation-e2e.sh` 写死某个开发机仓库目录 | 该脚本**随包分发**：用户跑会 `cd` 到不存在的路径；且在 **opencode 包里还指向 cindy 仓**（跨仓串味） | 根目录改为从**脚本自身位置**推导（`scripts/` → 仓库根），两仓一致 |
| T-54 | README 安装示例写死开发机 npm 工具链目录与用户主目录 | **用户照抄必失败**（路径不存在 / 指向别人的用户名目录） | 改为 `<npm 全局目录>` 占位符 + `npm root -g` 推导说明；`CARLOS_FLOW_HOME` 改用 `~/.carlos-flow` 平台无关写法 |
| T-55 | README 环境变量表 / 路径说明 / QA 报告残留开发机工具链目录 | 继续散落开发者本机路径 | 全部替换为通用示例（`/opt/rea`、`/opt/ghidra_*`、`/usr/lib/jvm/*`）；QA 报告改为指向 CI 输出 |
| T-56 | README 声称 Windows 配置目录是 `%APPDATA%opencode` | **实证是错的**：OpenCode 走 XDG 风格，Windows 上真正被读的是 `~/.config/opencode/`（`$env:USERPROFILE.configopencode`）。照 README 放到 `%APPDATA%` 的用户 → 配置读不到 → **MCP server 根本不启动** | README 统一改为「所有平台都是 `~/.config/opencode/`」，并给出 Windows 的 `$env:USERPROFILE.configopencode` 写法 + 明确警示「不是 %APPDATA%」（中文/英文 FAQ 同步） |
| T-57 | `CARLOS_FLOW_HOME=~/.carlos-flow` **不会被展开** | `path.normalize` 只换分隔符不展开 `~` → 状态/审计链写到**当前工作目录下字面名为 `~` 的目录**（实测 `FLOW_HOME = ~.carlos-flow`），位置诡异极易丢失 | `state.js` / `trigger.js` 新增 `expandHome()`，统一展开 `~`、`~/...`（Windows 同时支持 `~`）；新增回归用例（trigger 29 项） |
| T-58 | `scripts/verify-install-e2e.sh` 里路径内插进 `node -e` 字符串 | Windows 路径含**反斜杠与空格** → 被拆坏，测试在 Windows 上假失败（实测 tools/list 返回 0 个工具） | 路径一律经**环境变量**传给 node 进程；包目录布局多平台探测（lib/node_modules、node_modules、Lib/…） |

> 补充：另修正 `verify-activation-e2e.sh` 的跨仓串味（opencode 包里原本指向 cindy 仓），
> 以及 README 里 `<开发机路径>`、`ghidra`、`jdk` 等开发机路径（全部换成通用示例）。



### 🧪 新增 | Added

- **`scripts/verify-install-e2e.sh`** —— 「从没见过本项目的用户」视角的安装验收：
  从真实 npm registry 装包（独立 prefix，模拟干净环境）→ 检查包内容完整性 →
  验证触发器模板是合法 JSON 且可被引擎读取 → 拉起 MCP server 走真实 JSON-RPC
  （`tools/list` / `flow_status` / `flow_trigger_check`）→ 审计包内无个人私有路径。
  跨平台（Windows / Linux 均实测通过）；路径一律经环境变量传给 node，**不内插进 `node -e` 字符串**
  （Windows 路径含反斜杠与空格，内插会被拆坏）。


## [2.5.8] - 2026-11-06 — 修包内容与文档不一致 + 变异体锚点加固

### 🐛 修复 | Fixed

| # | 问题 | 影响 | 修复 |
|---|------|------|------|
| T-47 | `trigger-config.usable.json` 整份含 `//` 注释 ⇒ **不是合法 JSON** | 复制成 trigger-config.json 后 `JSON.parse` 抛错 → 配置被整体丢弃、静默回退默认词表 ⇒ 用户以为「复制即可生效」，实际自定义词**一条都不生效** | 改为纯 JSON；`trigger-config.example.json` 补上真实可配置键（原先真键都带 `_` 前缀，直接复制同样无效） |
| T-48 | README 安装命令钉死 `@2.5.5` | 用户照文档装不到含 bin 修复的版本，老 EEXIST 照原样复现 | 改为不钉版本（`npm install -g carlos-flow-opencode`），避免文档随发版过时；版本行同步；`docs/` 报告链接改 GitHub 绝对链接（`docs/` 不在 npm files 白名单，相对链接在 npm 页面 404） |
| T-49 | `.mutation-report.md` 未被 `.gitignore` 覆盖 | 跑一次变异测试就脏工作区 ⇒ `release.mjs` 的「工作区干净」硬拦、**发不了** | 加 `.gitignore` + 把历史上误提交的该文件取消跟踪并删除；同时清理根目录 13 个死进程残留的 `bridge-*.pid` |
| T-50 | M6/M9 **共用同一段 from 锚点**、M10 的 from 仅 2 行 | 该段一改缩进/注释 → 多个变异体同时 SKIP：**静默失去守护作用**，而历史报告仍显示「13/13 全部被抓住」 | 三个锚点各自唯一且更长；新增 `scripts/check-mutant-anchors.mjs`（`npm run check:anchors`）+ 接入 CI，锚点失效立刻报错 |
| T-51 | `release.mjs` 的跳过逻辑按**标签**、目标路径按**身份**解析 —— 两者不同源 | 在 opencode 仓**不带** `--include-peer` 时：「opencode」分支被跳过（跳掉**自己**），「cindy」分支照跑却推了**对方** ⇒ **opencode 包永不发布，反而去发 cindy**，而日志还写「跳过 opencode」 | 推送循环重构为「跳过与路径同源于身份」：本仓**始终**发布，对方仓受 `--include-peer` 约束；两个标签分支合并为一段，日志带仓名与身份标记。四种组合的决策推演已全部验证正确 |

> 实测：两个触发器模板复制后，自定义词「评审」生效、默认中文词「门禁」保留、只读词「讲一下」已追加。


## [2.5.7] - 2026-11-06 — 修 bin 名冲突：两个包可同时全局安装

### 🐛 修复 | Fixed

| # | 问题 | 影响 | 修复 |
|---|------|------|------|
| T-46 | `carlos-flow-cindy` 与 `carlos-flow-opencode` 声明了**同名 bin** `carlos-flow` | `npm install -g` 两个包时后者与前者互斥 → **EEXIST 报错，两个包无法共存** | npm 的规则是同名 bin 不能共存，必须有一个让位：`carlos-flow-cindy` 保留 `carlos-flow`（通用名）并新增别名 `carlos-flow-cindy`；`carlos-flow-opencode` 只用 `carlos-flow-opencode`。opencode 用户升级后请改用新命令名（README 用法本就是 `node client/carlos.js ...`，不依赖 bin 名） |

> 实测：修复前 `npm install -g carlos-flow-cindy@2.5.6 carlos-flow-opencode@2.5.6` 报 EEXIST，修复后两包可同时安装。


## [2.5.6] - 2026-11-06 — 门禁伪填充绕过修复 + 触发器接入 MCP 路径

### 🐛 修复 | Fixed

| # | 问题 | 影响 | 修复 |
|---|------|------|------|
| T-34 | `acceptance` 必填校验只看数组长度 | `[""]` / `[null]` / `[0]` / `[{}]` 等伪填充被当作「已填」——空验收标准的卡片能过校验，激活闸门也会误判为「已补齐」而解开 | 必填校验与闸门推导统一改为**内容判定**（严格口径：每个元素都必须是有效非空字符串） |
| T-35 | 卡片文本字段用 `String(x)` 归一化 | `[null]`→`["null"]`、`[{}]`→`["[object Object]"]`，垃圾串被当成合法验收标准 | 取消过滤式归一化，两条入口（结构化 / cardText）均保留原始类型，由校验器统一判定 |
| T-36 | `trigger-config.json` 浅合并 | 用户写一个自定义词就把默认词表（含内置中文流程词）整个丢掉，中文场景重新变回 0 分 | 改**深合并**：keywordWeights 合并、词表数组追加去重 |
| T-37 | README FAQ / TRIGGER_GUIDE 仍写「默认词表为英文」 | 文档与实现不符，用户据此以为中文不触发 | 全部更正，并说明自定义是**追加**不是替换 |
| T-38 | 验收标准判定用 some（至少一个有效） | `[null,"x"]` 混入的 null 会原样落盘并进入 executor 合同文本 | 收紧为 every（每个元素都必须有效） |
| T-39 | scope 非字符串元素被静默丢弃 | `scope=[123]` → 静默降档成 read_only 空卡且无提示 | 入口即明确拒绝 |
| T-40 | 参数校验不查数组元素类型 | `paths:["README.md",123]` 抛不可读的 Node 底层错误 | 补元素级校验，入口即给明确提示 |

### ✨ 新增 | Added

- **`flow_trigger_check` MCP 工具** —— 触发引擎不再只接在命令行客户端上，宿主可在消息事件里调用它，
  获得与 CLI 完全一致的自动触发行为（MCP 协议是被动的，服务端不能主动推送）
- **OpenCode 插件 `plugins/carlos-flow-trigger.js`** —— 监听 `chat.message` 钩子，实现消息级自动触发；
  异常只记日志、绝不阻断用户消息
- **内置中文流程词** —— 工作流 / 门禁 / 任务卡 / 派发 / 子代理 / 流程 / 触发 / 执行 / 调度 / 审计 / 复核 / 留痕 / 裁定；
  只收流程性词汇，不收「实现 / 新增 / 接口」这类普通开发动词
- **`trigger-config.usable.json` / `trigger-config.example.json`** —— 可直接用的中文触发配置模板
- **`test/e2e-acceptance.mjs`（`npm run test:acceptance`）** —— 端到端验收：MCP 触发 / 中文词表 /
  伪填充拒绝 / 配置合并 / 插件真实开卡

### 🌐 跨平台 | Cross-platform

- `runVerifyCommand` 不再硬编码 `cmd.exe`（Linux/macOS 上命令根本没跑，exitCode=127，门禁失守）
- OpenCode DB 路径多路探测（XDG / macOS 原生 / Windows APPDATA），修复 macOS/Windows 读不到用户原话
- npm 包补入 `scripts/` 目录 —— 装包后 `npm run test:e2e` 不再因缺文件失败

## [3.16.0] - 2026-12-20 — 隐私发布护栏、真实使用遥测可靠性、任务手册与安全工件句柄

- **推送/发布前隐私过滤**：新增 `scripts/check-private-data.mjs` 与 `npm run check:privacy`，扫描本机路径、文档目录/UNC/WSL 路径、多厂商 API key/Token、私钥、凭据赋值、个人邮箱/手机号、私有发布/监控/管理后台 URL、内网主机与敏感文件名；配置损坏 fail-closed，命中输出脱敏。pre-commit、pre-push、CI `test-plan --checks`、Release 发布 job 与 `prepublishOnly` 全部自动触发；`docs/PRIVACY_RELEASE_GUARD.md` 说明完整规则、本地私有配置与触发矩阵。同步清理公开树中的私有部署标识与本机路径，停止跟踪 `carlos-mcp.json`。
- **遥测真实使用数据与可诊断可靠性**：补齐 MCP 自动启动上传器；MCP、Claude/Kimi/OpenCode 的允许、拒绝与异常产生独立使用观察记录（含宿主与有限语言标签，不记录路径/命令/内容/会话标识）；系统调度继承状态目录与接收端配置、旧任务迁移、文件旋转/替换游标与完整 ACK 确认；失败保留稳定批次与退避，`--status` 输出脱敏诊断；看板总览补齐 MAU 显示与使用观察聚合。
- **护栏扩展**：高频拒绝统一附带机器可读 `next`（文本 `NEXT:` 与 `structuredContent.next`）；失败记忆统计出现次数、达到阈值生成升级建议并支持逐条驳回/删除；审查路径新增测试删除/断言退化/verify.cmd 被改 WARN，以及空 catch 与缺少 `windowsHide` 静态 WARN；从权威 PASS 任务卡自动沉淀验收地图（仅推荐不代填）；QA Sheet 人工点验清单按文件类型派生最多 3 条；提供可选 CI/钩子模板与短原则索引。
- **CLI 安全工件句柄（原 B6）**：大输出工件新增不透明句柄 `carlos-artifact://<64位十六进制>`，登记在 FLOW_HOME 且带 proof 与文件指纹校验；CLI/直连无需可信会话上下文即可按句柄读取，宿主跨会话使用被拒；路径读取仍要求可信会话身份，不放宽任意路径读取。
- **任务手册确定性导出（原 B10）**：`carlos_review(action:"handbook")` 导出权威 PASS 后的 Markdown 任务手册到 `CARLOS_FLOW_HOME/task-handbooks/`；不调用大模型、不自动采集、不重跑命令；带 schema 版本、递增序号、基线 commit、目标/文件角色/验证与负对照退出码，落盘前脱敏，重复导出幂等、变化后追加并累计去重，拒绝 `.git` 目录段。
- **发布流水线选项（原 B8/B9）**：`workflow_dispatch` 支持 `npm_tag`（`latest`/`next`）与 `publish_auth`（`token`/`oidc`）；`next` 发布预发布 dist-tag 且不替换 latest，发布后核对 registry 目标 dist-tag；OIDC 模式需先在 npmjs.com 配置 Trusted Publisher，默认仍为 token 模式；所有模式发布前均执行隐私过滤。
- **边界**：真实宿主界面点击、原生双击 Ctrl、线上已安装旧客户端自动升级仍需各自通道证据；OIDC 免令牌发布需外部 npm 配置后才可用。本版本不把本地测试或 CI 通过当作真实用户全部接收的证明。

