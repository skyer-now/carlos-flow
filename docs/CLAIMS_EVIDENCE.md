# 对外声明的证据清单（CLAIMS_EVIDENCE）

本文件只做一件事：把 README 首页里的**硬声明**逐条对到「代码位置」或「可复跑命令」。
读者不必相信我们，可以自己跑一遍。

- 复核基线：v3.9.3（2026-12-13）
- 复核方式：只读代码 + 本地执行命令；CI 结果取自 GitHub Actions 运行记录
- 约定：**有证据** = 能给出代码位置或可复跑命令；**未复跑** = 只有历史记录，本版未重跑，明确标注

---

## 一、首页「三个差异化能力」

| 声明 | 证据 | 状态 |
|---|---|---|
| 审计写入 SHA-256 哈希链，可离线校验 | `src/dispatch.js` 审计追加与 `verifyAuditChain`；`npm run test:audit-chain` | 有证据 |
| 默认裸 SHA-256，设 `CARLOS_FLOW_AUDIT_KEY` 升级 HMAC，且校验结果如实标注模式 | `src/` 审计哈希模式（`auditHashMode`）；`npm run test:audit-chain` | 有证据 |
| 还原是「生成计划、人工执行」，不自动回滚 | `flow_revert_plan` 只产出计划与摘要核对，无自动执行路径 | 有证据 |
| 工件句柄化 + 按行切片 + 字段投影 + 渐进 Schema | `src/verify-output.js`、`flow_read_artifact`（offset/limit）、`fields` 投影、`schema_detail` | 有证据 |

## 二、首页「省上下文」的数字（可复跑）

命令：`npm run bench:tokens`（可选 `--json`、`--lines N`）

| 场景 | 整段 | 治理后 | 字节降幅 | 分词估算降幅 |
|---|---|---|---|---|
| A1 5000 行日志（约 274KB）→ 折叠回执 | 273,890 B | 5,572 B | 98.0% | 97.9% |
| A2 工件内文本 → 按行读 50 行 | 8,248 B | 3,188 B | 61.3% | 61.4% |
| B 状态接口全字段 → 7 字段投影 | 1,807 B | 124 B | 93.1% | 93.3% |
| C 完整协议 → 单动作 schema_detail | 5,954 B | 300 B | 95.0% | 95.5% |

补充：500 行日志（约 27KB）的 A1 只有 **79.3%**——降幅随输出体量上升，不能当作通用承诺。
分词口径：CJK 1 token/字、其余 4 字符 1 token，是近似估算，仅用于同一脚本内的相对比较；**字节数是确定的**。

> 历史说明：README 早期版本写过「500 行 → 97.1%」，本版按同一脚本复跑发现 500 行约 −79%，
> 该数字实际对应的是几千行量级的大输出。已按实测更正，不再沿用旧数字。

## 三、首页「实机状态」表

| 宿主 | 声明 | 证据 | 状态 |
|---|---|---|---|
| OpenCode | 原生安装，实机回归通过 | `client/carlos.js` `init --target opencode` + 本机实跑 | 有证据 |
| Claude Code (CLI) | `init --target claude-code` 已实现，测试通过 | 同上 + 相关测试套件；macOS 真实宿主已实测（退出码 2 阻断 + `permission_denials=[Write]`，2026-12-14） | 有证据（Windows + macOS 实测） |
| Kimi CLI | `init --target kimi`，退出码 2 物理阻断 | 同上 | 有证据（同上） |
| Cindy | 公版已退出 Cindy 官方支持，迁移至 Cindy 插件市场「Carlos 工作流」专版；旧直连配置不自动删除 | `init --target cindy` 与 `carlos-flow-cindy` 只输出迁移提示、不写配置；旧 `~/.cindy/ghosts/carlos-flow.json` 由用户自行停用或删除后重启 Cindy | 有证据（迁移入口与定向测试） |
| GitHub Copilot (VS Code) | 实机使用验证，MCP 门面工具调用（非物理硬拦截） | 2026-12-14 本机真实使用反馈 + v3.11.0 修复；回归测试 `test:ux-fixes` / `test:facade-surface` / `test:platform-init` + 三系统 CI | 有证据（实机使用反馈 + 回归测试；无自动化真实宿主 harness） |
| Kilo Code (VS Code 扩展) | 实机使用验证，MCP 门面工具调用（非物理硬拦截） | 同上 | 有证据（同上） |
| Cursor / Cline | 配置已对接，桌面端未逐一实机验收 | 仅 MCP 配置导出 | **未逐一验收** |
| Codex | 不承诺硬门禁 | 无硬拦截实现 | 明确不承诺 |

## 四、首页「系统支持」

| 声明 | 证据 | 状态 |
|---|---|---|
| Windows / Linux / macOS 三系统 CI 矩阵全绿 | GitHub Actions `CI` 工作流，`test` / `identity` / `bridge` / `package` 四个任务三系统均 success，不使用 `continue-on-error` | 有证据（可查运行记录） |
| Windows 另有本机长期实跑 | 本机日常开发与发布链路 | 有证据 |
| macOS 全架构（Apple Silicon M5 + Intel i7）真机已充分验收 | 2026-12-14 物理机实测：Apple Silicon M5 (arm64, Darwin 25.3.0) 与 Intel i7 (macOS 15.7.9) 跑通安装、LF、2/0/2门禁阻断、带判别力负对照及 launchd 守护注册与对称卸载 | 有证据（详见 docs/PORTABILITY.md） |
| GUI 桌面宿主（Claude Desktop / Cursor 等）待实机充分验收 | 无对应 GUI 宿主实机记录；VS Code 内 Copilot / Kilo Code 为 MCP 客户端、已按第三节记录 | 明确未验收 |

## 五、对比表（第三方两列）

第三方能力**未安装、未运行**，只读其公开文档整理，来源列在 README 文末「第三方资料来源」。
表中 ❌ 表示**对方公开文档未声明该能力**，不代表一定没有。这一列不构成任何实测结论。

---

## 六、宿主安装升级与门禁修复交接收据（Merkle Receipt）

- **交接日期**：2026-12-14
- **交接目标**：门禁误判修复、会话与命令安全链漏洞封堵、宿主纯只读盘点命令（`doctor`）落地、安装器备份回滚加固。
- **Merkle 交付根哈希 (Merkle Root)**：`9471b3cd69c9f047ac74d086d9c08f0672527823e4e7d535e58cdc1ab3f968d6`
  - `leaf_card`（卡片叶哈希）：`c64cd7404184485b0781934a38beb5fa5642f042fbe07016614483a151e404fe`
  - `leaf_verify`（验证叶哈希）：`4fae0e0baf382a2b5d151c62131d7b2103f1fb655c0cea11fde5607d0dd6588f`
  - `leaf_audit`（交叉复核审查叶哈希）：`8b4fbab0c1643f8e1cc76a5cf8d2acea88c7e57f2aef581591cf25341ec23514`
  - 裁定状态：`LOCAL`

### 1. 核心修复与安全增强明细
1. **消除只读组合命令误拦**：
   - 修复 `src/judge/shell.js` 与 `src/judge/gate-eval.js`，严格识别 `2>&1`、`2>/dev/null` 与箭头 `=>`；
   - 拆分组合管道子命令（如 `cd ... && git show ...`）逐段做只读判断，不再因路径字符串包含 `.carlos-flow` 等直接误判为改写状态。
2. **封堵跨会话借用漏洞**：
   - `plugins/carlos-flow-claude-hook.cjs` 与 `plugins/carlos-flow-kimi-hook.cjs` 正式向核心判定透传 `sessionId`；
   - `src/judge/gate-eval.js` 中的 `getSessionClaimedRole` 严格绑定目标会话，不再借用其他会话的 `auditor` 角色；
   - `src/judge/card-scope.js` 中的 `findCardScope` 增加 `sessionId` 可选参数，指定时仅限本会话状态，杜绝跨会话借卡。
3. **修复 WorkBuddy 破坏性命令绕过漏洞**：
   - `adapters/workbuddy/preflight.mjs` 中，修复重定向合法目标验证通过后提前 `return` 导致跳过后续危险命令安全检查的漏洞，命令继续流入完整安全规则判定。
4. **免检意图识别强化**：
   - `adapters/workbuddy/session.mjs` 扩展支持“开始免检”，并严格排除否定句式（如“不要免检”）与疑问句式，杜绝意图误判。
5. **新增纯只读盘点命令**：
   - `client/carlos.js` 新增 `carlos-flow doctor` 子命令（支持 `--json`），纯只读探测 Claude Code、OpenCode、Kimi、WorkBuddy 与 Codex 配置，不发网络请求、不写任何状态文件。
6. **升级器备份与回滚机制落地**：
   - `scripts/build-workbuddy.mjs` 中 `deployWorkbuddy` 实现同目录 staging 临时目录原子替换，出现异常自动从 backup 目录完整回滚；
   - `client/carlos.js` 在 `init --target opencode` 时，识别并保留用户原有的 Python 隐藏启动器（`hidden-mcp-launcher.pyw`）与自定义参数，仅安全对齐 `index.js` 内核入口；
   - `client/carlos.js` 新增 `init --target codex` 原生安装器，自动配置 `~/.codex/config.toml` 与 `~/.codex/hooks.json`，带备份且保证幂等。
7. **历史版本文档规范**：
   - 清理 `CHANGELOG.md` 中 3.6.12 遗留的重复段落。

### 2. 实测证据与验收记录
- **专项测试套件**：
  - `node test/gate-eval.test.mjs`：7 项测试全部 PASS（覆盖只读排障组合、引号重定向、跨会话审计隔离、命令安全检查）；
  - `node test/platform-init.test.mjs`：26 项测试全部 PASS（覆盖 doctor 纯只读盘点、opencode 隐藏启动器保留、codex 原生安装及幂等合并、配置原子合并）；
- **打包卫生扫描**：
  - `node scripts/check-package-artifacts.mjs`：待打包源码树 394 个文件 100% 绿灯，0 个人路径泄漏，0 运行时工牌文件泄漏。

### 3. 历史日志交叉核对与改动属实审核
对照会话历史报告、本机实际配置文件以及真实执行日志进行逐条核验，结论如下：
- **只读排障误拦核实属实**：历史日志中 `cd ... && git show ...` 曾因包含 `.carlos-flow` 路径被当成改写门禁状态阻断，现已通过子命令拆分与精确单词边界匹配彻底解决，7 项用例实测通过；
- **跨会话借用漏洞核实属实**：历史 Hook 调用未携带 `sessionId`，导致 `getSessionClaimedRole` 遍历所有会话状态借用 `auditor` 角色造成误判。现已在 Hook 中透传并由 `gate-eval` 强校验绑定，跨会话隔离断言全通过；
- **WorkBuddy 重定向提前放行漏洞核实属实**：审查 `preflight.mjs:199-206` 发现重定向通过直接 `return` 导致后续命令安全性检查被跳过，现已移除提前返回并接入后续命令判定；
- **免检识别强化核实属实**：`session.mjs` 扩充了“开始免检”并加入了否定句和疑问句过滤，意图收敛通过；
- **doctor 盘点属实**：`client/carlos.js` 新增 `doctor` 命令，无文件修改和网络请求，本机运行 `node client/carlos.js doctor` 正确检测到 Claude Code / OpenCode / Kimi / WorkBuddy / Codex 五大宿主；
- **Python 隐藏启动器保留属实**：`opencode.json` 中的 `hidden-mcp-launcher.pyw` 在 `init --target opencode` 时被完整保留，仅更新了末尾 `index.js` 路径，测试已通过；
- **WorkBuddy 同目录原子替换属实**：`build-workbuddy.mjs` 改为同目录下 staging 临时目录原子重命名与异常回滚，杜绝跨卷与覆盖损坏；
- **Codex CLI 日志卡点复原与适配属实**：依据维护者本机 Codex 会话目录中的多段真实历史日志（会话标识不公开），排查并修复了 `2>$null` 伪重定向被误拦截的问题，在 `carlos-flow-claude-hook.cjs` 中增强了 Codex 环境识别与 exit(0) 结构化阻断协议，并补齐了 `init --target codex` 原生安装器与单元测试。

---

## 七、只读运行时体检（v3.24.4）

| 声明 | 证据 | 状态 |
|---|---|---|
| `carlos-flow doctor --runtime` 只读检查本地运行数据，发现问题只报告不修改 | `src/runtime-health.js` 的 `inspectRuntimeHealth` 仅使用读取 API；`test/doctor-runtime.test.mjs` 验证正常环境零误报、输出不含私有绝对路径、数据目录前后文件清单与哈希一致、禁用写文件 API 时仍可完成体检 | 有证据 |
| 运行时体检覆盖审计链、会话状态文件、负对照恢复日志与失败记忆 | 复用 `verifyAuditChain` 与 `inspectFailureMemory`；`test/doctor-runtime.test.mjs` 覆盖 7 份 `restore_failed` 日志全部列出，以及损坏状态、孤儿临时文件、未完成/损坏/缺失负对照日志与损坏审计行 | 有证据 |

---

## 八、配置原子写与门禁错误指引收敛（v3.24.5）

| 声明 | 证据 | 状态 |
|---|---|---|
| 引擎配置、学习规则、触发器状态与备份采用原子写，写入失败时旧文件完整且不留临时文件 | `src/rules.js` 与 `src/trigger.js` 调用 `writeJsonAtomic`；`test/rules-engine.test.mjs` 与 `test/trigger-learning.test.mjs` 通过故障注入验证保存失败时旧文件字节不变且无临时文件残留 | 有证据 |
| 派发快照缺失与负对照证据不一致返回 `falsify_missing` / `FALSIFY_REQUIRED`，含 `record` 的仓库根报错返回 `invalid_arguments` / `INVALID_ARGUMENTS` | `src/friendly-guidance.js` 场景规则与 `nextForMessage` 同步更新；`test/error-guidance-convergence.test.mjs` 新增 P1 摩擦回归并验证 `no_card` 不误匹配路径文本 | 有证据 |

---

## 九、VS Code 安装目标与安装兼容测试（v3.24.6）

| 声明 | 证据 | 状态 |
|---|---|---|
| `carlos-flow init --target vscode` 安全合并写入 `.vscode/mcp.json`（`servers` 容器、`type: stdio`、当前 Node 与 `mcp-start.mjs`），保留已有条目并字节幂等 | `client/carlos.js` 的 `vscode` 分支复用 `merge(resolve('.vscode','mcp.json'), 'servers', { type:'stdio' })`；`test/platform-init.test.mjs` 新增用例验证已有条目保留、无 `mcpServers` 容器、无 `carlos-mcp.json`、二次执行字节幂等 | 有证据 |
| trae/qoder 等旧目标名保持通用导出，不创建专属目录 | `test/compat-clients.test.mjs` 用例 2 验证 `carlos-mcp.json` 条目命令与参数，并断言不生成 `.trae` / `.qoder` 目录 | 有证据 |
| 旧安装模板实现已移除，安装兼容测试纳入全量清单 | `client/carlos.js` 不再引用 `legacyInitTemplateReference`；`package.json` 新增 `test:compat-clients`，`scripts/test-plan.mjs` 的 `TEST_SUITES` 纳入该套件 | 有证据 |

---

## 维护约定

1. 新增首页硬声明时，必须同时在本文件加一行证据，或加一个可复跑命令。
2. 性能数字只能来自 `npm run bench:tokens` 的实际输出；换机器重跑后如与 README 不一致，以新结果为准并更新 README。
3. 未复跑的声明一律标注「未复跑」，不写「已验证」。
