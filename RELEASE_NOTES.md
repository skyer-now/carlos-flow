# Carlos Flow v3.5.3 发布说明

> 本版同时包含 3.5.1、3.5.2 的改动（这两个版本只提交过插件市场审核、均被驳回，未单独发布到 npm / GitHub），各自说明见下文。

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

---

# Carlos Flow v3.5.2 发布说明

### 🔒 安全 | Security

- **会话上下文**：main.js 只采用宿主铸造的 `msg.args.session_context` 并严格校验类型；新增 `src/host-context.js`，随包 Node 服务仅在由 Cindy 宿主托管启动时接纳 `carlosContext`，直连 stdio 时调用方自报的上下文整体丢弃；`flow_judge` 经宿主调用时拒绝与宿主会话不一致的 `sessionId`。
- **减速带确认**：确认码改为 `crypto.randomBytes` 生成；OpenCode 钩子抛出的错误同时携带确认码文本与 `err.carlos.confirmation`；只有用户经 prompt 钩子回复「确认 <码>」才兑换，`flow_judge` 移除 `op=confirm`，Agent 无法自我确认；兑换后仅放行原操作一次。

### ✅ 测试 | Tests

- `test/judge-confirm-gate.test.mjs` 8 项（含 OpenCode 插件端到端与负对照）；`test/session-context.test.mjs` +4 项伪造用例；`test/cindy-dispatch.mjs` +W9b–W9d；`test/fixtures/host-managed.mjs` 模拟宿主托管进程。

---

# Carlos Flow v3.5.1 发布说明

## 本版只做一件事：把写前减速带从「提示」改成真正的确认门禁

### 1. 被驳回的问题
- 旧实现用「同一目标/命令在 TTL 内是否提示过」来决定放行：首次拦下后，TTL 内原样重试直接通过，**代码从未校验用户是否确认**。这不是门禁，是提示。

### 2. 现在的行为
- 拦截时签发**一次性确认令牌**，绑定「会话 + 操作 key + 有效期（默认 10 分钟）」。
- **未确认的重试仍被拦截**，并轮换令牌（旧令牌立即失效）。
- 确认路径唯一：用户在对话中明确同意 → Agent 带令牌调用 `carlos_verify(action:"judge", op:"confirm")` → 兑换出确认记录 → **原样重试才放行一次**。
- 确认单次有效；令牌过期、换会话、用旧令牌都无法兑换。
- 改动规模升级仍是**纯提示**（`advisory: true`），不签发令牌、不要求确认；README 与提示文案已把两类行为分开写清楚。

### 3. 测试
- 新增 `test/judge-confirm-gate.test.mjs`（5 项）：未确认重试仍拦、确认后放行、单次有效、跨会话令牌不可用、过期失效，另含规模升级仍只是提示。
- `test/judge-core.test.mjs` 中凭证写入与危险命令两例改为按新语义断言（原来断言的「重试放行」正是被驳回的行为）。

---

# Carlos Flow v3.5.0 发布说明

## 本版范围（只说已做的事）

### 1. 智能判定：该审核时审核，不该审核时不打扰
- 新增判定核心（`src/judge/`，纯函数 + 本地元数据账本，不用大模型）：写前减速带（凭证类文件、破坏性或对外发布命令：拦一次并要求先向用户确认，原样重试即放行）、回合末检查点（只报本轮新引入的语法错误、你配置的验证命令、超出任务卡 scope 的改动；通过则静默）、情绪姿态（只收紧不放宽）、漏审兜底（账本缺口按需要审处理，遗留问题下一条消息提醒一次，自身出错只降级放行）。
- 改动规模升级默认只记录（shadow）；开关与项目验证命令放在 `~/.carlos-flow/judge.json`，总开关 `CARLOS_JUDGE=off|shadow`；配置缺失、损坏或非法一律退回默认，不会放宽。

### 2. 平台接入
- OpenCode：新增 `plugins/carlos-flow-judge.js`（V2 契约，兼容 V1），已在 2.4.2 做隔离实机回归；触发插件补 V2 契约并修正 node 解析。
- Cindy：新增订阅 `tool-execution`（旁听记账，不能拦截）与 `will-assistant-message` 出口钩子（默认只记录，`exitRewrite=enforce` 才改写回复）；移除 `will-start-turn`；`minCindyVersion` 提到 0.1.150。
- 新增 `flow_judge`（经 `carlos_verify` 的 `judge` 动作到达）；审计事件自动带宿主平台标识。

### 3. 质量
- 新增 `test:judge`（42 项）、`test:cindy-judge`、`test:judge-live`（本机可选，未接入 CI）；发布前做过独立只读复核并按结论整改。

## 未变更项与已知边界（如实声明）
- 门禁语义、审计链、工件读取沙箱、Windows 锁竞争容错在本版均未改动。
- Cindy 的工具旁听发生在执行之后，不能拦截；Cindy 事件没有工作目录，相对路径记缺口；Codex 引擎不承诺硬门禁；Orca 协同会话不被 Cindy 消息钩子询问（宿主设计）。
- Cindy 侧只做了 VM 模拟加真实后端测试，不是桌面真机验收。

---

# Carlos Flow v3.4.16 发布说明

## 本版范围（只说已做的事）

### 1. 发布校验脚本移出公共插件包
- 本次修复直接回应 Cindy 插件市场对 v3.4.15 的驳回意见：`scripts/check-release-order.mjs` 会请求未在 manifest 声明的 api.github.com，并在存在发布凭证时将其放入请求头；审查认定这属于发布检查用途，与公共插件的工作流功能无关。
- 该脚本已**删除**。它原本只是发布流水线里的一道顺序断言（Releases 列表首条与 latest 指针必须等于目标 tag），现改为**内联在 release workflow** 的 bash 步骤（`gh api` + `--jq`），**发布闸强度不变**，但校验代码不再进入任何公共产物。
- `scripts/release.mjs` 的说明文案同步去掉接口地址字面量。

### 2. 新增机械拦截：包内不得请求 GitHub API 或使用发布凭证
- `scripts/check-package-artifacts.mjs` 现在会剔除注释后扫描会被打包的源码：出现 `api.github.com` 字面量或发布凭证变量名即判定失败（`npm run check:pack`，已在 release 工作流执行）。
- 这是对 v3.4.11（读本机 Git 凭据）与 v3.4.15（只读查询也带凭证）两次驳回的共同根因收口：**发布/CI 逻辑一律不进产品产物**。
- 负对照已完成：放入一份含 `hostname: 'api.github.com'` 与凭证变量名的临时脚本，检查精确报错并以退出码 1 阻断；删除后恢复通过。

## 未变更项与已知边界（如实声明）

- 门禁语义、审计链、工件读取沙箱、Windows 锁竞争容错在本版均未改动。
- 插件运行时（`main.js` / `src/` / `bridge/` / `client/`）本就不引用 `scripts/`，功能与 MCP 工具面完全未变。
- 该机械拦截按字面量判定：刻意用字符串拼接绕过检测的写法不在覆盖范围内（它拦的是「会被审查员看到并驳回」的真实写法）。

---

# Carlos Flow v3.4.15 发布说明

## 本版范围（只说已做的事）

### 1. 清除公共插件包内的个人本机路径
- 本次修复直接回应 Cindy 插件市场对 v3.4.14 的驳回意见：`sync/resolve-npm-path.cjs` 硬编码了作者本机工具链路径，而 Forge 会把整个目录打包进公共产物。
- `sync/` 是本机同步守护脚本（gitignore 的本地运维工具），与门禁运行时无关，但被 Forge 整目录打包。现**已整体移出包树**（改放 `carlos-local-ops/sync`），守护脚本本身改为路径通用、日志写到 `~/.carlos-flow/logs/`，**本地自动化能力保留**。
- `scripts/full-audit.mjs` 与 `scripts/verify-install-e2e.sh` 原先用「拼接字面量」表达个人路径检测模式——这本身就是把作者身份写进随包分发的脚本。现改为**运行时推导**（当前家目录 / 工具链目录 / 仓库上级目录）：既不泄露任何人的环境，又能在任何机器上查出那台机器的路径；测试夹具不会误报。
- `docs/` 与 `CHANGELOG.md` 中残留的开发机证据目录、用户名路径改为通用占位符，**历史修复记录完整保留**。

### 2. 新增「打包产物个人路径」机械拦截
- `scripts/check-package-artifacts.mjs` 现在会**解包实际 `.cindy` 产物**逐文件扫描，命中本机家目录、工具链目录、仓库上级目录即判定失败（`npm run check:pack`，已在 release 工作流执行）。
- 此前只有源码树扫描，而 Forge 会打包树外文件，所以审查员在产物里看到的个人路径源码检查查不出来。
- 负对照已完成：对**已被驳回的真实 v3.4.14 产物**运行该检查会精确报出命中并以退出码 1 阻断；修复后新产物通过。

### 3. 模板夹具路径通用化
- `scripts/check-templates.mjs` 的 Windows 路径夹具改为不含个人身份的形状（仍覆盖反斜杠、盘符、含空格子目录），断言同步更新，11 项模板检查全绿且负对照仍能抓出旧缺陷。

## 未变更项与已知边界（如实声明）

- 门禁语义、审计链、工件读取沙箱、Windows 锁竞争容错在本版均未改动。
- v3.4.13 / v3.4.14 的内容保持不变。
- `CHANGELOG.md` 作为版本历史仍保留对已修复路径的通用化描述；包内不再含任何真实本机路径。

---

# Carlos Flow v3.4.14 发布说明

## 本版范围（只说已做的事）

### 1. 移除公共插件包内的本机凭据读取与联网发布逻辑
- 本次修复直接回应 Cindy 插件市场对 v3.4.11 的驳回意见：原 `scripts/release.mjs` 会执行 `git credential fill` 从本机 Git 凭据管理器读取 password/token，并携带该凭据直连 `api.github.com` 创建 Release。
- 该脚本随包分发到 npm 与插件市场（公共可下载），把凭据读取面扩大到了整个产品产物；而插件未声明任何联网域名，且该行为与门禁工作流功能无关。
- 现已删除该路径：本机脚本不再读取本机凭据、不再直连 `api.github.com`。GitHub Release 统一由 GitHub Actions 创建（`softprops/action-gh-release` + `body_path: RELEASE_NOTES.md`），**发布能力不变**，本地只是少一次重复动作。
- **不影响运行时**：插件运行时（`main.js` / `src/` / `bridge/` / `client/`）本就不引用 `scripts/`，门禁功能、MCP 协议面与工具清单完全未变。

### 2. 新增「凭据外泄面」机械拦截
- `scripts/check-package-artifacts.mjs` 现在会扫描会被打包的源码内容：出现「读取本机 Git 凭据管理器」或「带凭据直连 GitHub 写接口」的写法即判定失败（`npm run check:pack`，已在 release 工作流中执行）。
- 注释行不计入行为判定，避免说明文字被误判。
- 已做负对照验证：回退到被驳回的旧 `release.mjs` 后，该检查在 `scripts/release.mjs:222` 精确报错并以退出码 1 阻断；修复后通过。

## 未变更项与已知边界（如实声明）

- 门禁语义、审计链、工件读取沙箱与 Windows 锁竞争逻辑在本版均未改动。
- v3.4.13 的内容保持不变（Windows 主锁 EPERM 容错、变异测试沙箱补齐 `vendor/`）。

---

# Carlos Flow v3.4.13 发布说明

> 本次发布从已发布的 **v3.4.10** 直接升级到 **v3.4.13**。v3.4.11 / v3.4.12 的代码已包含在本包内，但因发布流水线红灯未真正发布到 npm，因此在此一并说明。

## 本版范围（只说已做的事）

### 1. 工件读取安全沙箱与可信会话绑定（v3.4.11）
- `flow_read_artifact` 新增 `resolveArtifactForRead` 严格路径校验，阻断越界读取任意本地文件（如密钥、凭据）。四层防御：结构限定（必须在 `verify-output/<工件目录>/available-output.json`）、会话归属校验、逐层 `lstat` 排查符号链接 / Junction 逃逸、`realpath` 规范路径严格比对；单次读取上限 8MB，入参异常收敛 fail-closed。
- 显式绑定宿主注入的可信 `context.session_id`，对自报不一致的 `sessionId` 予以硬拦截，杜绝跨会话冒充与工件越权读取。
- **CLI 兼容边界**：无宿主上下文的 CLI 直连读取工件会被明确拒绝并提示，不影响其余纯本地 CLI 门禁命令。

### 2. 修复 v3.4.11 的发布阻断（v3.4.12）
- v3.4.11 让 `flow_read_artifact` 要求宿主注入可信会话身份，而 `test/audit-chain.mjs` 的集成用例仍以 CLI 直连调用，返回非 JSON 拒绝文案导致 `JSON.parse` 崩溃，使 GitHub Actions 发布流水线红灯、npm 发布与 GitHub Release 被跳过。现为该用例构造符合生成规则且归属当前会话的工件目录并注入可信身份完成读取。
- 工件读取安全回归测试（34 项）此前**未接入任何脚本与流水线**；现新增 `npm run test:artifact` 并纳入 `test:all` 与 release 工作流的专项真实套件及发布前最后一道闸，使上述沙箱与可信绑定获得持续回归覆盖。
- 新增全链路负对照：经真实 MCP stdio 通道验证「无可信会话身份时读取被拒」，证明可信绑定端到端真实生效而非纸面声明。

### 3. 修复 Windows 主锁共享冲突导致的假失败（v3.4.13）
- Windows 上多个进程并发对同一个 `.backup-lock` 做硬链接 / 删除时，打开会报 `EPERM`（共享冲突）而不是 `ENOENT`。备份事务的锁读取、锁删除与硬链接发布此前未把这类瞬时占用当作可重试，一次并发竞争就抛出原始 `EPERM` 使整个事务失败。现统一复用既有的 `retryOwnReaperOperation`（对 `EPERM/EACCES/EBUSY` 做有界重试，50 次 / 500ms 上限）覆盖这三条路径。
- **不放宽任何门禁**：锁身份校验（未知身份 / 锁已变更 / 事务占用 / 未知他人身份仍阻断）逻辑完全不变；持续不可恢复的 `EPERM` 仍如实报错，不被静默吞掉。
- 新增负对照：注入可恢复的 `EPERM` 证明事务仍能完成并保持身份校验，注入持续失败的 `EPERM` 证明不会静默放行；已做回退验证——回退修复后前者变红。

### 4. 变异测试沙箱装配修复
- `scripts/mutation-check.mjs` 的复制清单漏了 `vendor/`，而 `src/ast-assertions.js` 从 `../vendor/acorn.mjs` 导入纯 JS AST 解析器，导致沙箱内符号级 scope 用例报「未找到纯 JS AST 解析器」而基线假红、`test:mutation` 在跑任何变异体之前就中止（变异门禁形同虚设）。现把 `vendor/` 纳入复制清单。

### 5. 多 Agent 门禁技能与启动工具声明（v3.4.11 起）
- 捆绑 `skills/carlos-gate` 官方门禁自检护航技能；声明 `list_tools` 具备 `exposure: startup` 具名启动特性。

## 未变更项与已知边界（如实声明）

- 门禁语义、审计链、工件读取沙箱逻辑在本版均未放宽；上述改动只涉及 Windows 瞬时文件系统占用的容错与测试装配。
- `will-user-message` 自动激活的宿主资格限制不变：Cindy 0.1.150 只询问 `source ∈ {desktop, shared, plugin}` 且 `orcaRole` 为空的会话，Orca Lead / Worker 会话不会被询问。
- 插件侧 800ms 钩子预算保持不变（fail-open），本版不提供冷启动性能承诺。

---

# Carlos Flow v3.4.10 发布说明

## 本版范围（只说已做的事）

### 1. 已有卡时的接续提示
- `flow_trigger_check` 在本轮达到触发条件、但会话**已有任务卡**（因此不重新开卡、不覆盖旧卡）时，额外返回 `resume_required: true`，包括锁内发现卡片已出现的竞争路径。
- 插件只在 `will-user-message` 同时返回 `should_trigger: true` 时，通过 `rewrite` 追加**一次**简短接续提示：先查 `carlos_manage(action:"status")` 核对当前任务与证据，再判断本轮是续接还是新需求。
- 不清卡、不自动重验、不改领取/派发/裁定状态，也不把已有卡当作本轮授权。

### 2. 生效范围澄清（重要）
- 宿主 Cindy 0.1.150 的 `will-user-message` 在进入钩子循环前做会话资格判定：仅 `source ∈ {desktop, shared, plugin}` **且 `orcaRole` 为空**的会话才会被询问；**Orca Lead / Worker 会话直接按 `allow` 放行**。这是宿主设计，插件侧无法绕过。
- **普通非 Orca 会话是否真实送达，尚未验收通过**：专用验收会话的一次普通发送（评分 34、`should_trigger: true`）模型侧未收到任何 Carlos 提示，原因仍在排查。本版**不把普通会话写成已生效**，也不声称 Orca 会话下可用。
- `will-start-turn` 不是消息钩子，而是控制节点：仅当用户在任务「前置检查」中显式选定本插件时才会被询问，不能替代 `will-user-message`。

### 3. 预算与未变更项
- 插件侧 800ms 预算保持不变，失败一律 `allow`（fail-open）。本版**不提供**冷启动耗时、成功率或任何性能提升数据。
- 不改门禁规则、不改验证/负对照/审计链、不清旧卡、不改旧卡状态。

### 4. 验证边界
- `docs/TOOL_CONTRACTS.md` 已补充「生效范围 / 预算边界 / 测试契约」。
- 现有 VM 回归只证明“钩子被调用时能产出正确裁决”，**不覆盖**会话资格判定、钩子投递、冷启动时延与真实桌面送达；真实桌面验收需在普通（非 Orca）会话按契约中的三条判据执行。

---

# Carlos Flow v3.4.9 发布说明

## 核心新特性与开源亮点

### 1. 验证命令防竞态 (双指纹强一致校验)
- **封死运行期改动竞态**：在 `flow_run_verify` 执行命令前后分别采集 `preFingerprint` 与 `fingerprint` 进行一致性比对；
- **Fail-Closed 自动作废**：若测试命令运行期间代码发生变动（如测试读取了内存旧文件退出0，而磁盘已变），即刻触发 `verify_race_detected` 审计并拒绝通过，杜绝将绿灯绑定到未经测试的新代码。

### 2. 无变动验证短路复用拦截
- **彻底杜绝空转重测**：当卡片、验证命令、工作目录及 Git Diff 指纹完全一致且无变动时，直接复用已有的成功验证结果（`cached: true`，耗时降至 1ms）；
- **完备逃逸通道**：支持显式传入 `force: true` 强制重新执行验证，不影响正常复验诉求。

### 3. Cindy will-user-message 自动激活与提示接续
- **真正打通端到端自动接续**：接入 Cindy `will-user-message` 常驻控制节点，自动开卡达标后通过 `rewrite` 自动为用户原话追加门禁接续指引；
- **消灭模型信息孤岛**：使 AI 模型在第一时刻明确知道已被门禁接管，主动调用门禁补齐参数而不是自作主张直接写代码。

---

# Carlos Flow v3.4.8 发布说明

## 核心新特性与开源亮点

### 1. Receipt 补齐真实指纹强绑定 (P4)
- **不可伪造凭证**：在 Merkle 任务交付收据的 `leafVerify` 哈希叶子节点中纳入代码 `diff_sha256` 变动指纹；
- **真实防伪闭环**：代码发生任何未通过测试验证的细微变动，Merkle 收据即刻失效，彻底根治空测试伪造凭证漏洞。

### 2. Auditor 纯 Diff 注入 4KB 安全折叠 (P2)
- **Prompt 上下文防爆仓**：对注入 Auditor 隔离信道的 `git diff HEAD -U3` 实施 4096 字节安全截断，超出部分提供折叠与切片读取提示；
- **日志策略对齐**：与验证命令输出 4KB 策略严格一致，零冗余设计，杜绝大补丁打爆模型上下文。

### 3. AST 符号级 Scope 边界容差优化 (P3)
- **消除换行误拦**：在 AST 符号区间行号比对时允许前后 1 行空行与闭合花括号边界容差；
- **轻量克制演进**：精准解决 Git Diff 分块切割边界导致的误判越界，坚决不引入庞大外部编译依赖。

---

# Carlos Flow v3.4.7 发布说明

## 核心新特性与开源亮点

### 1. Auditor 纯 Diff 单向信道物理隔离 (Phase 1 演进)
- **Prompt 物理净化**：`flow_audit_axes` 派发时，物理剥离 Executor 的对话历史与中间思考记录，仅将任务卡目标、范围、验收标准、规则与 `git diff HEAD -U3` 纯代码补丁喂入 Auditor；
- **防自然语言污染**：从计算边界上彻底杜绝跨 Agent 的自然语言诱导与提示词下毒风险。

### 2. AST 函数/符号级 Scope 守卫 (Phase 1 演进)
- **符号级粒度锁定**：任务卡支持 `file.js#symbol`（如 `src/utils.js#validateToken`）语法声明；
- **免编译纯 JS 语法树比对**：基于随包纯 JS 解析器 `vendor/acorn.mjs` 锁定函数/类/方法的 AST 节点行号区间，比对 Git Diff hunk 行号，超区间改动实时 Fail-Closed 阻断。

### 3. Acorn 惰性同步加载优化 (`createRequire`)
- **根治目录结构脆性**：将 AST 解析器重构为按需同步惰性加载，彻底消除非完整目录（只复制 `src/`）导入期的模块缺失崩溃，保持 `enforceScope` 同步签名 0 调用点扰动；
- **Node 环境边界明确**：收紧 `package.json` 的 `engines.node` 为 `>=22.12.0`（对齐 Node 原生 `require(ESM)` 支持边界）。

### 4. 任务交付 Merkle Commit Receipt 与 CLI 极速验真 (Phase 2 演进)
- **64B 紧凑防伪交付凭证**：基于任务卡定义、验证输出哈希与双轴审查裁定，以原生 SHA-256 生成 Merkle Root；
- **命令行 0 毫秒零知识验真**：`client/carlos.js` 提供 `node carlos.js receipt [sessionId]` 快速提取命令，开源 PR 交付可在本地秒级验真且 100% 隔离私密路径。

---

# Carlos Flow v3.4.6 发布说明

## 核心新特性与开源亮点

### 1. 冷会话自愈垃圾回收 (`cleanExpiredRuns`)
- **零运维负担**：MCP Server 启动时自动触发非阻塞微型清理，异步淘汰超期 14 天已完结或超期 3 天未开卡幽灵会话，活跃会话与 `gate-audit/*.jsonl` 100% 豁免保留；
- **自动挂载单测脚本**：`flow_trigger_check` 自动开卡时，自动探测当前项目的测试脚本并预挂载至卡片。

---

# Carlos Flow v3.4.5 发布说明

## 核心新特性与开源亮点

### 1. P0/P1/P2 三阶段前瞻 Token 治理与安全加固全面落地
- **P0 核心审计与遥测物理分流**：`isTelemetryEvent` 准确过滤心跳与遥测事件至独立 `.telemetry.jsonl`，完全不污染密码学 `prevHash` 哈希链；40/40 项全链防篡改与跨天验证保持 100% 绿灯；
- **P0 紧凑两层错误信封**：模型上下文 `content.text` 中仅保留一句话错误与极简单行 JSON 修复示例，完整参数上下文保留在 `structuredContent` 中，大幅消除纠错多轮轮空；
- **P1 标准 MCP 资源 URI 与事务锁**：新增 `carlos://state/current`、`carlos://rules/standards`、`carlos://audit/recent` 三项标准资源支持只读规约感知；强化受控管道原子短路与重入保护；
- **P2 Session+CWD 复合主键与 Windows 路径规范化**：基于 `fs.realpathSync.native` 抹平 Windows 8.3 短名歧义并做平台大小写归一化，`resolveSessionDir` 平滑支持 legacy 目录降级，确保老会话无损过渡。

---

# Carlos Flow v3.4.4 发布说明

# Carlos Flow v3.4.3 发布说明

## 核心新特性与开源亮点

### 1. 权威文献与顶尖方案落地：大对象句柄化与按需切片 (`flow_read_artifact`)
- **根治累积成本二次方爆炸**：针对 ACM 2026 论文指出的多轮 Agent 循环中工具响应导致 $(o_1-o_2)n^2/2$ 累积 Token 消耗二次方爆炸问题，彻底分离控制流与数据流；
- **私有工件句柄化与 Range Fetch**：测试与构建超大输出落盘为本地私有工件，上下文仅返回摘要与 URI 句柄；`carlos_verify(action:"read_artifact")` 支持按行分页切片读取，500 行日志场景下单次分词降幅达 **-97.1%**（7,507 → 220 tokens）。

### 2. 响应字段投影与树状代数剪枝 (`fields`)
- **GraphQL / JMESPath 式按需裁剪**：`carlos_manage(status)` 与 `carlos_review(audit)` 原生支持 `fields` 字段投影参数，Server 侧自动代数剪枝未请求属性；
- **极限 Token 压缩**：状态接口投影降幅达 **-89.9%**（317 → 32 tokens），审计接口投影降幅达 **-97.5%**（729 → 18 tokens）。

---

# Carlos Flow v3.4.2 发布说明

## 核心新特性与开源亮点

### 1. 返回载荷轻量化治理（长会话 Token 优化）
- **审计流水默认限额 20 条**：`flow_audit` 默认返回最新 20 条事件并附带 `truncated` / `has_more` / `total` 元信息，支持 `offset` 翻页与 `all: true` 全量查询；**全链 `verifyChain` 哈希校验不受限额影响，保持无限额全量串联校验**，单次审计返回分词降幅达 **-84.6%**（20,283 → 3,119 tokens）。
- **状态默认摘要化**：`flow_status` 默认精简摘要结构，支持 `detail: 'full'` 按需拉取完整原文；完整保留全部核心门禁判据字段（`verdict` / `verdict_role` / `verify_passed` / `verify_state` / `wizard` / `axes_ready` / `activation_pending` / `card_ts`），单次状态查询分词降幅达 **-42.8%**。
- **大 JSON 紧凑序列化**：内部 `ok()` 序列化去除缩进与多余空隙，全量载荷降低 **-18.8%**。

### 2. 真实负向用例补齐（安全防线判别力证明）
- **executor 自 PASS 拦截**：在 `test/audit-chain.mjs` 中建立真实负向测试，确保 executor 无法自批 PASS，仅 auditor 角色可记录裁定。
- **占位卡未补齐拒派发**：在 `test/scope-enforcement.mjs` 中新增用例 16a-16f，处于 `activation_pending` 状态时阻断 claim 与 dispatch，补齐字段后允许放行，形成严格正反对照。

---

# Carlos Flow v3.3.3 发布说明

## 核心新特性与优化

### 1. 专用 MCP 服务端启动入口 (`carlos-flow-server`)
- 在 `package.json` 的 `bin` 中增加 `"carlos-flow-server": "src/index.js"` 命令，并在 `src/index.js` 添加 `#!/usr/bin/env node`。
- 允许通过 `npx -y carlos-flow carlos-flow-server` 一键以标准 Stdio 方式启动 MCP 服务端，完美适配 Smithery、Glama 等第三方生态平台的一键配装与握手探测。

### 2. 第三方生态平台配置集成
- 根目录内置 `smithery.yaml` 与 `glama.json`；
- 补充 `docs/MCP_REGISTRIES_GUIDE.md` 注册表申报物料指南。

---

# Carlos Flow v3.3.2 发布说明

## 核心新特性与加固

### 1. 情绪与怀疑感知多场景深度加固 (中英混用/反问/驳斥引用/严格防误触)
- **中英混合与反问句式深度覆盖**：
  - 增强对中英夹杂质问（*“You told me it was fixed, 但根本不对！”*）、反问质疑（*“你不是说已经改好了吗？为什么代码一行都没变？？？”*）与多轮短质问（*“Why???”*、*“？？？”*）的敏感性捕获；
  - 扩展驳斥与重做词汇（`全部报错`, `根本没有跑通`, `给我重做`, `重新搞`, `broken`, `nothing works`），彻底消除否定引用与驳斥场景下的漏触漏洞。
- **严格否定与只读探讨防误触加固**：
  - 引入 `STRICT_NEGATION_PATTERNS` 模式拦截（*“先别改代码/不用启动工作流/千万不要瞎改/Don't touch the code yet”*），具备最高静默优先级，确保用户明确要求“不改动”时 100% 绝对静默；
  - 区分纯只读反问（*“难道 React 状态更新不是异步的吗？”*）与代码改动质问，避免误伤原理探讨。
- **专项测试全覆盖**：`test/trigger-sentiment.test.mjs` 扩充至 12 项全场景单元测试（100% 绿灯）。

---

# Carlos Flow v3.3.1 发布说明

## 核心新特性

### 1. 情绪与怀疑感知引擎补齐英文质问词表 (中英双语对齐)
- **多语言情绪对齐**：`src/trigger.js` 扩展支持对等英文表达：
  - **强烈不满与否定**（`totally wrong`, `completely broken`, `very disappointed`, `stop lying`, `dont mess`, `not working at all`, `what are you doing` 等）；
  - **质问与怀疑句式**（`are you sure`, `did you even test`, `why is it still failing`, `have you checked`, `did you actually fix` 等）；
  - **英文追问上下文感知**：多轮英文质问自动追加疲劳怀疑权重，实现降阈值敏锐激活与纯技术/闲聊防误触。

---

# Carlos Flow v3.3.0 发布说明

## 核心新特性

### 1. 情绪与怀疑度感知引擎 (Sentiment & Doubt Perception)
- **多维态度识别**：`src/trigger.js` 扩展 `calculateSentimentScore` 情绪与怀疑度感知算法，深度捕捉：
  - **强烈不满与否定**（“根本不对/完全错了/差评/很失望/不要瞎改/全搞崩了”）；
  - **质问与怀疑句式**（“你确定/真的跑通/到底改了没有/为什么还在报错”）；
  - **连续标点情绪强化**（连续“？？？”、“！！！”或标点刷屏）；
  - **多轮追问疲劳权重**（检测到上一轮仍在质问时自动追加怀疑加分）。
- **动态阈值自适应**：当检测到用户处于高怀疑状态（`high_doubt`）时，自动下调触发阈值 20%，使 Carlos 更加敏锐地介入安全守护；常规讨论与只读探讨保持 100% 静默无感。
- **专项测试护航**：新增 `test/trigger-sentiment.test.mjs`，7 项断言覆盖负面情绪识别、质问句式匹配、标点强化、多轮追问上下文、动态阈值自适应与防误触测试（100% 绿灯）。

### 2. 发布流程与 GitHub Release 自动同步根治
- **CI 流程前置加固**：`.github/workflows/release.yml` 调整构建流程，确保 Release 创建前置且在测试通过后必定执行。
- **CDN 传播退避重试**：`scripts/verify-release-install.mjs` 引入 6 次指数退避重试机制，彻底消除 npm 全球节点同步延迟导致的误杀。
- **本地发布双保险自动同步**：`scripts/release.mjs` 实现调用 Git 原生凭据管理器本地自动同步 GitHub Releases。

---

# Carlos Flow v3.2.2 发布说明

## 核心修复与加固

- **首页 README 徽章版本号对齐**：更新 `README.md` 与 `README.zh.md` 顶部的 Version 徽章至 `3.2.2`，保证主页展示与 npm 发布版本 100% 对应。
- **发布闸一致性防护**：确保 `ghost.json` releaseNotes 与全套文档版本号零偏差。

---

# Carlos Flow v3.2.1 发布说明

## 核心修复与加固

### 1. 范围检查安全漏洞修复与 Fail-Closed 加固
- **暂存区越界扫描 (`--cached`)**：`src/dispatch.js` 中的 `enforceScope` 扩展支持 `git diff --name-only --cached`，彻底堵住 AI 执行 `git add` 后门禁因未扫描暂存区而误判“无改动放行”的漏洞。
- **Git 执行异常严格 Fail-Closed**：当底层 Git 检查命令异常退出（非 Git 仓库或命令超时）时，显式拦截报错，杜绝将环境异常误判为“无改动通过”。
- **测试用例先行固化**：在 `test/scope-enforcement.mjs` 中新增用例 14 与 15，覆盖暂存区改动与 Git 异常退化，37 项断言全部通过。

### 2. 会话身份自动继承 (session_context)
- **无缝会话追踪**：`src/index.js` 在调用方未显式传入 `sessionId` 时，自动采用宿主注入的 `carlosContext.session_id`，消除卡片与审计记录因落入 `unknown` 账户而互不可见的问题。
- **显式优先与空串保护**：显式传入参数仍然保持最高优先级，空字符串不伪造。

### 3. 快照任务生命周期隔离与文案诚实化修偏
- **快照任务绑定**：快照 manifest 自动绑定 `card_ts` 任务卡标识，`flow_revert_plan` 支持按当前任务卡过滤，防止历史任务文件混入恢复计划。
- **提示文案修偏**：修正 `ui/narrator.js` 中关于“自动领券”、“一键退出”等误导性说明，确保人话解释 100% 真实。
- **发布文档自动同步**：`scripts/release.mjs` 落地 `autoSyncDocs` 自动同步多语言文档。

---

# Carlos Flow v3.2.0 发布说明

## 核心新特性

### 1. 通信优化与传输防护 (全量实测与落地)
- **P1 输出保护与工件落盘 (Output Protection)**：
  - **4KB 单流 UTF-8 摘要折叠**：自动拦截超大 stdout/stderr 文本，按 Unicode 字符边界安全计算并累加 UTF-8 字节（`VERIFY_SUMMARY_BYTES = 4096`），注入 `\n…[输出已折叠；完整内容请查阅落盘工件]…\n` 折叠标记，彻底杜绝大文本打爆通道与大模型上下文；
  - **私有权限与自动清理**：完整输出安全写入本地私有目录（POSIX 设置 `0700/0600`，Windows 显式剥离继承并配置专属 ACL），新增 `pruneArtifacts` 实现 **30 份 / 7 天** 生命周期轮换清理，杜绝磁盘无界膨胀；
  - **证据与指纹零污染**：`output_hash` 计算与 `last_verify` 状态提交严格在展示层之前完成，摘要折叠 100% 保持原始指纹不变；
  - **存储故障优雅降级**：当磁盘或目录出现异常时自动 catch 并回退返回原始完整文本与全中文 `output_warning`，不向上层抛出硬崩。
- **P2 MCP Progress 协议心跳通知 (Heartbeat Notifications)**：
  - **标准 Progress 通道接通**：自 `params._meta.progressToken` 提取令牌，在耗时命令运行期间周期推送 `notifications/progress`，告知客户端执行进度与已运行秒数；
  - **无 Token 静默与 Token 0 边界安全**：未携带 Token 时保持 100% 完全静默；采用 `Number.isFinite` 确保数字 `0` 作为 Token 时不被当成 falsy 丢弃；
  - **确定性生命周期销毁**：命令退出（涵盖 close、error、timeout、abort 全部分支）在 `finish()` 中确定性调用 `clearInterval(heartbeatProgress)`，严防定时器泄漏。
- **P3 复合事务与快捷编排 (`pipeline_start`)**：
  - **一站式开卡与派发**：`carlos_task(action: "pipeline_start")` 依次原子串联 `submit → claim → dispatch`，单次调用即可完成留痕、认领与派发；
  - **严格阶段短路拦截**：前序步骤校验不通过立即中断，不产生后续未授权状态（如 submit 失败不 claim，claim 失败不 dispatch）；
  - **分步回执快照与恢复指引**：派发阶段受阻时结构化保留前序成功快照，并提示 *“任务卡与认领已生效，请修复派发条件后重试 dispatch，无需重新提交任务卡”*；
  - **门禁逻辑零削弱**：底层 9 重机械门禁、CAS 锁与敏感路径审查 100% 保持原生严格执行。

---

# Carlos Flow v3.1.0 发布说明

## 核心新特性

### 1. 调研与方案轻量互审体系 (Advisory Review)
- **双轴复核机制**：`flow_advisory_axes` / `submit` / `guard`（支持高阶门面 `carlos_review`）。
  - **Evidence 调研轴**：复核是否真的执行了查询、引用来源是否真实支撑结论、声明与证据是否一一对应。
  - **Feasibility 方案轴**：复核方案合理性、技术可行性、影响面评估以及可执行的回滚方案。
- **纯规则轻量触发决策引擎**：支持中英双语语义识别，常规查询（`none`）静默不打扰，时效/排障问题单轴（`single`），高风险架构/发布方案决策双轴（`dual`）。提供 30 分钟同主题冷却与 24 小时预算上限保护。
- **真实证据绑定与离线核验**：声明项 `evidence_ref` 支持 `path:line` 离线校验与 URL 外部溯源；两轴证据高度雷同自动拦截防敷衍；支持 canary 已知缺陷注入核验。
- **持久复核收据与状态清理**：复核通过后落盘摘要哈希收据；互审 prompt 自动生命周期轮换清理，不影响 T2 审计记录。

### 2. 平台支持收口与 Windows 运行时加固
- **Windows-Only 官方支持**：CI 与发布工作流矩阵全量收敛至 `windows-latest`，移除实验性平台的非阻塞容错。
- **Windows 进程树与长路径保护**：实测超时整树 `taskkill /T /F` 回收衍生子进程；深度路径与快照持久化容错。
- **互审核心逻辑变异测试**：新增针对证据解绑、过期拦截、轴缺失与预算超限的 4 类专项变异测试（100% 捕获）。

### 3. 关键修复：Windows 8.3 短名路径归一（发布前真实阻断）
Windows 上 `RUNNER~1`（短名）与 `runneradmin`（长名）指向同一目录，但字符串比较会失效。本次修掉三处：
- **项目身份**改用规范长名，同一仓库不再分裂成两个记忆分区；
- **状态目录排除**（指纹计算）改按规范长名比较，修掉「写一次状态就 STALE」；
- **越界前缀排除**改按规范长名比较，修掉「正常改动被误判越界、合法 PASS 全被拦」。

### 4. 发布链路自检
- `npm publish` 结果改为以 registry 可查为准（`scripts/verify-npm-publish.mjs`）：命令变绿不再等于包已上线。
- 发布流水线把 20 组测试拆成具名步骤，失败可直接定位；失败输出转成公开运行注解，无 admin 权限也能看到具体断言。
