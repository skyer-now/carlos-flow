# 平台支持与通用安全说明

## 3.12.8 当前阻断验证

- CI 与发布保留 Windows、Linux、macOS 三系统完整测试、检查、真实装包与桥接验证；macOS 固定官方标准 `macos-15-intel`（Intel x64），不使用付费大规格，不用 `continue-on-error` 放行。
- 该调整针对已取得注解的浮动 arm64 队列未领取 runner 反复取消，不是源码测试失败的豁免，也不保证容量。结果以本轮提交真实回执为准。
- Intel x64 CI 不能替代本轮 arm64 或真实宿主/桌面验收。以下各版本的真机记录与历史计划保留，不自动迁移为本轮已验收。

## 结论

当前 CI 核心流水线（test、identity、bridge、package）**已实现 Windows、Linux (Ubuntu) 与 macOS 三系统全矩阵自动化覆盖**，矩阵不使用 `continue-on-error` 掩盖失败。核心命令行宿主（Claude Code、OpenCode、Kimi CLI）具备一键接入与 CI 自动化保护；桌面 GUI 宿主待真机充分验收。

本文件分四部分：

1. **跨平台覆盖清单**：逐项记录与操作系统相关的能力，标明已有 / 待修 / 待实测。这是 macOS / Linux 支持状态的验收依据，新发现的问题一律补进这里。
2. **开发计划**：分阶段的实施顺序、每阶段验收标准，以及 2026-12-12 已确定的四项决策。
3. **macOS 差异记录**：保留原有记录。
4. **真机参考清单**：将来恢复验证时使用。

以下通用路径与进程安全代码仍保留，避免因收窄验证范围而删除安全分支；代码存在或静态门禁通过不等于其它操作系统已经验证：

- 验证命令按平台选 shell：Windows 用 `cmd.exe /c`，POSIX 用 `/bin/sh -c`（`src/dispatch.js`）。
- 验证命令的跨平台写法：`verify.cmd` 不要使用 POSIX 环境变量前缀（`VAR=value command`）。Windows 提交层直接拒绝并提示修正，执行层再做兜底拦截；环境变量应放进测试脚本内设置，或直接写 `npm test` / `node test/xxx.mjs`。POSIX 合法前缀写法不受影响。
- 超时回收整棵进程树：Windows 用 `taskkill /T /F`，POSIX 用 `detached` 进程组 + `kill(-pid)`（`src/dispatch.js`）。
- 路径比较用平台感知的 `pathKey`：Windows 折叠大小写，其它平台保留大小写（`src/card.js`、`src/judge/paths.js`）。
- 项目身份、锁、快照、审计链都基于 Node 标准 API，没有盘符或注册表依赖；`src/` 内没有硬编码 `C:\`。
- Claude Desktop 配置目录已按 Windows / macOS / 其它三路区分（`client/carlos.js`）。
- `scripts/check-portability.mjs` 仍在 Windows CI 中检查路径与进程树安全写法，不代表执行了 macOS / Linux 验证。

---

## 一、跨平台覆盖清单（2026-12-15 复核，基线 v3.11.2）

**macOS 真机冒烟（命令行，2026-12-14）**：冒烟通过不等于完整验收。

- **Intel**（MacBook Pro / macOS 15.7.9 / x86_64，装 3.10.3）：入口首行为 LF；直接调用钩子脚本时门禁拦截为 2/0/2（无卡拦 / 卡内放 / 卡外拦）；launchd 经真实路径可注册与卸载。同时抓到两个真问题（软链路径下上传器静默不执行、`--install-schedule` 未被解析），已在 v3.10.5 修复并配负对照测试；3.10.5 尚未回到 Intel 复测。
- **Apple Silicon**（MacBook Air M5 / macOS 26.3.1 / arm64，装 3.10.5）：入口 LF、钩子直调 2/0/2、门禁全链路（空验证命令被负对照拦下，换成有判别力的验证命令后 PASS）、经 `/tmp` 软链路径注册与卸载 launchd 均通过，沙箱与 `~/Library/LaunchAgents` 无残留。
- **MacBook Air M5 真实宿主端到端（2026-12-14）**：
  - **Claude Code 真机物理硬拦截**：真实 `claude -p` 发起写文件工具调用被钩子以退出码 2 阻断，宿主回执 `permission_denials=[Write]`，审计记账 `no_card`；去掉 hooks 的负对照下文件正常写入；开卡后写文件与 Bash 重定向放行；
  - **OpenCode 桌面插件加载**：`--log-level debug` 下 judge / trigger 两个插件正常挂载，无报错；
  - 抓到并修复 2 个真缺陷：macOS `/tmp` → `/private/tmp` 软链别名路径未归一化导致误拦（`realKey` 折叠，v3.11.0）；缺省 `sessionId` 落在共享 `unknown` 槽位（写操作现在直接拒绝）。
- **VS Code 系客户端实测反馈（2026-12-14，v3.11.0 修复）**：在 VS Code 内运行 GitHub Copilot 与 Kilo Code 作为 MCP stdio 客户端，暴露并修复了业务拒绝缺 `isError`、写操作缺省或 `unknown` 的 `sessionId`、元数据级敏感误判、`schema_detail` 返回静态文本、非 Git 仓库缺指引等问题；两者没有原生 PreToolUse 钩子，门禁深度为 MCP 门面工具调用（非物理硬拦截），Linux / macOS 未实测。
- **尚未真机验证**：超时整树回收（C2）在真实宿主下的表现、launchd plist 中的 node 路径、GUI 桌面宿主。

**Linux 仍只有 CI 证据**，本机未实机验收。

状态说明：

- ✅ **已有**：代码已实现，并在 Windows / Linux / macOS 三系统 CI 上实跑通过（2026-12-12 起）。
- 🔧 **待修**：已确认存在问题，需要改代码。
- 🧪 **待实测**：读代码判断不了，必须在 CI 或真机上跑过才能定论。
- ⛔ **不在范围**：明确不做或不碰。

核实方式：三系统 CI（`test` / `identity` / `bridge` / `package`）实跑 + 只读代码与 `git ls-files` + 下载 npm 已发布包检查。CI 通过不等于每个宿主组合都在真机上验收过，桌面 GUI 宿主仍待实机验收。

### A. 发布与安装

| # | 项目 | 状态 | 事实 / 依据 | 处理方式 |
|---|---|---|---|---|
| A1 | CLI 入口首行换行符 | ✅（v3.9.2 三系统 CI 已跑过） | 2026-12-12 实测 `npm view carlos-flow dist-tags.latest` = `3.9.0`；`npm pack carlos-flow@3.9.0` 后 `head -1 client/carlos.js \| od -c` 得到 `#!/usr/bin/env node\r\n`，在 macOS / Linux 上会报 `env: node\r: No such file or directory`，命令无法启动。根因：仓库无 `.gitattributes`（`git ls-files --eol client/carlos.js` 为 `i/lf w/crlf attr/`，即索引 LF、工作区 CRLF、无属性规则），发布在 `windows-latest` 上打包，CRLF 被原样装进 tarball。3.9.0 与已提交的 3.9.1 都未改动这一设置 | 已加 `.gitattributes`（`* text=auto eol=lf`），本地 `npm pack` 后入口首行为 LF；断言已进 `test/package-e2e.mjs` |
| A2 | CLI 可执行位 | ✅ | `client/carlos.js` 在 git 中为 `100755`；npm 安装时会给 `bin` 入口设置可执行位 | 无需处理 |
| A3 | 装包后实际运行 | ✅（v3.9.2 三系统 CI 已实跑通过） | `test:package`（真实 tarball + 干净安装 + MCP 握手）已存在，但**CI 与 release 都没有执行它**（`.github/` 内 `grep -rn "test:package"` 零匹配），所以 A1 从未被任何自动化发现，也不是“只在 Windows 上跑过” | 已新增 `package` 任务：`windows-latest` / `ubuntu-latest` / `macos-latest` 三系统跑 `test:package`，不用 `continue-on-error` |
| A4 | 发布打包环境 | ✅（保持 Windows 打包） | `release.yml` 仍在 `windows-latest` 上执行 `npm publish` | 保留 Windows 打包，由新增的三系统 `test:package` 兜底验证入口换行符 |

### B. 门禁安全判定

| # | 项目 | 状态 | 事实 / 依据 | 处理方式 |
|---|---|---|---|---|
| B1 | 受保护路径的大小写 | ✅（v3.9.2 已修） | 放行区分大小写，拦截判断一律不区分大小写（`gate-eval.js` 中的 `isProtectedPath` 统一折叠小写比较）；macOS APFS 大小写不敏感卷无法通过 `.Carlos-Flow` 等大小写变体绕过保护 | 已修复并由 `test/gate-security-stage1.test.mjs` 验证 |
| B2 | 授权范围的大小写 | ✅ | macOS / Linux 上区分大小写，大小写不一致时会多拦，不会放宽 | 保持现状 |
| B3 | 修改受保护文件的命令识别 | ✅（v3.9.2 已修） | 补充工具识别：`chmod`、`ln`、`truncate`、`touch`、`dd`、`perl -i`、`rsync` 均纳入改写工具拦截匹配范围 | 已修复并由 `test/gate-security-stage1.test.mjs` 验证 |
| B4 | 只读命令误拦 | ✅（v3.9.2 已修） | `gate-eval.js` 2.2 分支放行输出重定向到 `/dev/null` 与 `nul`，`=>` 箭头符号不再作为重定向处理；配齐负对照：真实文件重定向及无法解析的重定向依然 100% fail-closed 拦截 | 已修复并由 `test/gate-security-stage1.test.mjs` 验证 |
| B5 | POSIX 危险命令 | ✅（v3.9.2 已修） | 机械阻断清单已补充 `pkill -f`、`chmod -R 777`（含各种组合写法）、`chown -R` | 已修复并由 `test/gate-security-stage1.test.mjs` 验证 |
| B6 | 反斜杠路径 | ✅（v3.9.2 已修） | `normalizePath` 区分平台语义：Windows 平台用 win32 规整并折叠反斜杠，POSIX（Linux/macOS）平台使用 posix 规整且保留反斜杠文件名 | 已修复并由 `test/gate-security-stage1.test.mjs` 验证 |

### C. 运行时行为

| # | 项目 | 状态 | 事实 / 依据 | 处理方式 |
|---|---|---|---|---|
| C1 | 验证命令的 shell | ✅ | Windows `cmd.exe /c`，POSIX `/bin/sh -c` | CI 实跑确认 |
| C2 | 超时整树回收 | ✅ / 🧪 | POSIX 用 `detached` + `kill(-pid)`；宿主特殊包裹子进程时可能退回 `child.kill()` | macOS 真机确认无残留进程 |
| C3 | 私有目录权限 | ✅ / 🧪 | POSIX 用 `chmod 0o700/0o600` 并回读校验（`src/verify-output.js`） | 注意：WSL 中在 `/mnt/<盘符>` 下运行时 chmod 不生效，会报"私有目录权限设置未生效"，属假失败；WSL 测试须在 Linux 自身目录下进行 |
| C4 | 目录 fsync | ✅ | `EINVAL`/`ENOTSUP`/`ENOSYS` 视为不支持并继续（见第三部分差异记录 3） | 无 |
| C5 | 临时目录真实路径 | ✅（部分） | worktree 已按 `fs.realpathSync` 修正；其它比较点未逐一核实 | 由 CI 失败暴露后逐个修 |
| C6 | 改名重试（EPERM/EBUSY） | 🧪 | `src/` 内有 18 处针对 Windows 错误码的处理；POSIX 上走另一条路径 | CI 实跑确认 |
| C7 | 关闭终端时服务退出 | 🧪 | 未见 `SIGHUP` 处理；是否随标准输入结束正常退出未验证 | CI / 真机确认无残留 |
| C8 | 命令输出编码 | ✅ | Windows 代码页处理只在 Windows 生效，不影响 POSIX | 无 |
| C9 | 目录链接 | ✅ | Windows 用 `junction`，POSIX 用普通符号链接 | 无 |
| C10 | 临时文件独占创建、按行切分 | ✅ | `'wx'` 三系统可用；按行切分兼容 `\r\n` | 无 |
| C11 | `verify.cmd` 跨平台写法（POSIX 环境变量前缀） | ✅（v3.24.15 已修） | Windows 门禁用 `cmd.exe /c` 执行验证命令，`VAR=value command` 会被当成命令名而失败，并可能让负对照误判 `not_passing`；提交层在 Windows 拒绝并给出可执行修正建议（POSIX 平台不收紧），执行层再做兜底拦截，不自动改写命令 | 已由 `test/verify-cmd-portability.test.mjs` 覆盖（Windows 拒绝/无前缀通过，POSIX 前缀合法） |

### D. 编程工具接入

| # | 项目 | 状态 | 事实 / 依据 | 处理方式 |
|---|---|---|---|---|
| D1 | Claude Code 命令行、Kimi 命令行接入 | ✅（v3.9.2 已实现一键接入） | `init --target` 支持 cindy、opencode、cursor、cline、vscode、claude、workbuddy、codex、trae、qoder；其中 `claude` 写的是 **Claude Desktop** 配置。两个钩子脚本（`plugins/carlos-flow-claude-hook.cjs`、`plugins/carlos-flow-kimi-hook.cjs`）没有安装入口，需用户手动配置；macOS 上 npm 全局目录因安装方式不同而不同，手动配置更难写对 | 新增 `init --target claude-code` 与 `init --target kimi`：照 OpenCode 接入做法，先备份原配置、只增不删，写入 node 与钩子脚本的绝对路径；不改门禁规则、不新增工具 |
| D2 | macOS 桌面软件找不到 `node` | 🔧 | 所有接入模板写的是 `"command": "node"`；从程序坞 / 启动台打开的 Claude Desktop、Cursor 等不继承终端环境变量，nvm / Homebrew 装的 node 找不到，门禁服务无法启动 | `init` 渲染模板时把 `node` 替换为当前 node 的绝对路径（`process.execPath`） |
| D3 | Claude Desktop 配置目录 | ✅ | Windows `%APPDATA%\Claude`、macOS `~/Library/Application Support/Claude`、其它 `~/.config/Claude` | Linux 没有官方 Claude Desktop，支持矩阵标"不适用" |
| D4 | OpenCode 配置目录 | ✅ | 三系统统一 `~/.config/opencode/opencode.json`（2026-12-10 Windows 实测） | macOS / Linux 实测 |
| D5 | 其它模板（cursor、cline、trae、qoder、codex） | 🧪 | 路径用 `__ROOT__` 占位渲染，本身不分系统；各工具在 macOS / Linux 上的实际加载未验证 | 按需实测，未实测前标"待实测" |
| D5b | VS Code 系 MCP 客户端（GitHub Copilot / Kilo Code） | ✅（Windows 实机使用反馈） | `init --target vscode` 生成 `.vscode/mcp.json`（VS Code 原生 MCP，供 GitHub Copilot 使用）；Kilo Code 在自身 MCP 配置填同一 stdio 命令；2026-12-14 反馈问题已在 v3.11.0 修复（isError、sessionId 必填、元数据级敏感、schema_detail、非 Git 指引等）；无原生 PreToolUse 钩子（MCP 门面工具调用，非物理硬拦截） | Linux / macOS 未实测；不宣称物理硬拦截；回归测试 `test:ux-fixes` / `test:facade-surface` / `test:platform-init` |
| D6 | WorkBuddy 适配 | ⛔ | `adapters/workbuddy/` 含 Windows 专用逻辑；按维护约定不碰 | CI 中 macOS / Linux 跳过其测试 |

### E. 遥测（了解用户都用哪些系统和工具）

| # | 项目 | 状态 | 事实 / 依据 | 处理方式 |
|---|---|---|---|---|
| E1 | 系统字段上报 | ✅ | 上传器已带 `os: process.platform`，服务端已入库 | 无 |
| E2 | 三系统定时上传 | ✅（v3.9.2：显式一条命令注册） | 现状（3.9.1 及以前）：三系统**都不会自动新建**定时任务——`ensureSchedule` 只纠正已存在任务的频率，Windows 查询不到 `CarlosFlowTelemetry` 就返回 `absent`，macOS 找不到 plist 也返回 `absent`，Linux crontab 没有遥测行同样 `absent`；注册命令只出现在 `--print-command` 打印的手动步骤里，且 macOS plist 写死 `/usr/local/bin/node`（Apple 芯片上不跑）。v3.9.2 起：新增 `--install-schedule`，三系统一条命令装上（`schtasks /Create`、生成 launchd plist、写 crontab），一律用 `process.execPath`；**默认自动注册**（`ensureSchedule` 的 `autoRegister` 默认 true，上传器每次运行按当前开关纠正或补齐），关闭遥测或内部设备不注册；`--uninstall-schedule` 可一键对称清除（`test/telemetry-schedule.test.mjs` / `test/telemetry-schedule-heal.test.mjs`）。| 已按代码事实更正：默认自动注册 + 对称卸载；如需改回"仅显式注册"，属于产品决策，需同时改默认值与这两条测试 |
| E3 | 现有统计的代表性 | — | 2026-12 宿主调用统计（见 `HOST_SUPPORT_MATRIX.md` 第三节）几乎全部来自 Windows，因为 macOS / Linux 一方面 CLI 无法启动（A1），一方面不会自动上传（E2） | 现有数据不能用来判断 macOS / Linux 需求；以阶段 0 上线后的分系统数据为准 |

### F. CI 与测试

| # | 项目 | 状态 | 事实 / 依据 | 处理方式 |
|---|---|---|---|---|
| F1 | CI 系统矩阵 | ✅（v3.9.2 test/bridge/identity/package 已全矩阵接通） | `ci.yml` 已有矩阵结构但只保留 Windows；共 test、identity、bridge、mutation 四个任务 | test、identity、bridge 加 Linux / macOS；mutation 留 Windows，节省时长 |
| F2 | Windows 专用测试 | 🔧 | `test/` 下 84 个条目中有 21 个文件写到 `win32`、`icacls`、`taskkill`、`cmd` 等 | 逐个加系统判断：Windows 专属的跳过，通用的改成三系统可跑 |
| F3 | CI 费用 | — | 公开仓库的 macOS 运行免费；私有仓库 macOS 按 10 倍分钟计费 | 保持仓库公开即可 |

### G. 文档与对外声明

| # | 项目 | 状态 | 处理方式 |
|---|---|---|---|
| G1 | 宿主支持矩阵 | 🔧 | 增加"系统"维度：同一工具在不同系统上分别写状态 |
| G2 | 安装说明 | 🔧 | `INSTALL.md`、`README.md` 中 macOS / Linux 各仅 1 处提及；补安装步骤 |
| G3 | 支持声明分级 | 🔧 | 核心与命令行：CI 跑通后写"CI 自动验证"；各工具在 macOS / Linux 上的实际拦截：真机验证前一律写"待实测" |
| G4 | 红线同步 | 🔧 | 声明支持时同步修改 `AGENTS.md` 红线 6.2 与本文件"结论" |

### H. 代码整理

| # | 项目 | 状态 | 处理方式 |
|---|---|---|---|
| H1 | 系统判断分散 | 🔧（延后） | `process.platform` 分散在 `src/`、`client/`、`bridge/` 约 20 处；收拢到 `src/platform.js`，与 handlers 大文件拆分一起做，不放在前面，避免一次改动面过大 |

### 不在本次范围

- macOS 钥匙串、LaunchAgents、crontab、shell 启动文件（`.bashrc` / `.zshrc`）等位置的保护：Windows 上对应位置同样未保护，属于新功能，不随跨平台一并加入。
- 为任何系统单独开分支、单独发包：始终只有一个仓库、一个 npm 包。

---

## 二、开发计划（2026-12-12 已确定）

原则：一个仓库、一个主线、一个 npm 包；只在底层按系统分流，业务逻辑不动；每阶段测试通过后才进入下一阶段；CI 未跑通的部分不对外声明支持；全程不碰 WorkBuddy。

### 已确定的四项决策

| # | 决策 | 内容 | 理由 |
|---|---|---|---|
| 1 | 启动时间 | **阶段 0 现在就可以开始**（前置条件"遥测改动先提交"已于 `035e05a` 满足）；阶段 1 紧随其后；阶段 2–5 等 v3.9.x 收尾后排期 | A1 是已发布版本的缺陷，macOS / Linux 用户装上即无法运行；主线同一时间只推进一件大事 |
| 2 | Claude Code 命令行、Kimi 命令行一键接入（D1） | **纳入，最小范围**：只新增 `init --target claude-code` / `init --target kimi` | 两者本身跨三系统、钩子机制一致，是第一批最合适的工具；Windows 用户同样受益；不改门禁规则、不加新工具，不属于功能扩张 |
| 3 | 第一批支持组合 | 见下表 | 优先能真正拦截、能由 CI 覆盖的命令行工具 |
| 4 | 版本节奏 | **v3.9.2** 已完成：阶段 0 + 阶段 1，三系统 CI 全绿后发布，对外按事实声明三系统矩阵全绿；**v3.9.3** 只做文案对齐与可复跑基准脚本；v3.10.0 回到"信任度与可见性加固" | 跨平台阶段已随 v3.9.2 收口，不再顺延到 v3.11.0。v3.9.3 不新增平台能力，仅把文档口径、定位语与 README 基准数字对齐到可复跑证据 |

### 明确不做 / 维持现状（与上表对照）

| 项目 | 现状 | 不做 / 维持的理由 |
|---|---|---|
| 单独开分支或单独发跨平台包 | 一个仓库、一个主线、一个 npm 包 | 分包会分裂状态目录、审计链与身份，成本远高于收益 |
| 引入跨系统 shell / 路径抽象层 | 只在底层按 `process.platform` 分流 | 抽象层本身没经过真机验证，反而把"已修"与"未验证"混在一起 |
| 为迁就系统差异修改门禁语义 | 拦截规则不改，只补缺失类别 | 放宽规则会降低所有平台的安全性 |
| 支持声明与证据脱节 | v3.9.2 起按三系统 CI 实际结果声明 | 声明只跟着 CI 与真机记录走：CI 全绿才写"三系统矩阵全绿"，真机未验收的组合仍单独标注 |
| WorkBuddy 适配 | 不动，`adapters/workbuddy/` 保持原样 | 已归档，除明确要求外不触碰 |
| WSL 专属适配 | 不做，按已知限制记录（chmod 不生效属假失败） | WSL 不是目标环境，只保证不误报为代码缺陷 |
| 桌面软件在 macOS 上的真机验收 | 延后，看 v3.9.2 上线后的分系统统计 | 无真机、无数据，先投入等于盲赌 |
| 系统判断收拢（H1） | 维持分散，延后 | 与 handlers 拆分一起做，避免一次改动面过大 |

第一批支持组合（原计划 v3.11.0，实际已随 v3.9.2 三系统 CI 全绿落地；状态以 [HOST_SUPPORT_MATRIX.md](./HOST_SUPPORT_MATRIX.md) 为准）：

| 编程工具 | Linux | macOS | 说明 |
|---|---|---|---|
| Claude Code 命令行 | CI 自动验证（一键接入） | 已验证（M系列+Intel 真机实测） | 硬门禁；`init --target claude-code` 一键接入 |
| OpenCode | CI 自动验证（一键接入） | 已验证（M5 插件加载实测 + CI 自动验证） | 配置路径三系统统一，已有一键接入 |
| Kimi 命令行 | CI 自动验证（一键接入） | 已验证（M系列+Intel 真机实测） | 硬门禁；`init --target kimi` 一键接入 |
| Cindy 插件 | 待实测 | 待实测 | 插件本身不分系统；只能执行后旁听记账，不能事前拦截 |
| VS Code 系客户端（GitHub Copilot / Kilo Code） | 待实测 | 待实测 | Windows 已由实机使用反馈验证（v3.11.0 修复）；MCP 门面工具调用，非物理硬拦截；`init --target vscode` 生成 `.vscode/mcp.json`（Copilot），Kilo Code 用自身 MCP 配置 |
| Cursor、Claude Desktop 等桌面软件 | 待实测 | 待实测 | 需真机；按阶段 0 上线后的分系统数据决定是否投入 |

"支持"的口径：该系统 CI 全量测试通过，且该工具有一键接入入口。真机未验证的部分不写"已验证"。

### 阶段 0：修发布链路 + 接通分系统统计（对应 A1、A3、A4、E2）→ v3.9.2

> 实施状态（2026-12-14 复核）：代码已落地并随 v3.9.2 三系统 CI 全绿——`.gitattributes`、`test/package-e2e.mjs` 入口首行断言、`ci.yml` 三系统 `package` 任务、`--install-schedule` / `--uninstall-schedule` 三系统注册与卸载 + `test/telemetry-schedule.test.mjs`（54 项）。E2「默认自动注册」口径在 v3.9.3 已按代码更正（`autoRegister` 默认 true，`--uninstall-schedule` 对称卸载）。

- **改动**：
  - 新增 `.gitattributes`（`* text=auto eol=lf`），对全仓库执行一次 renormalize；打包检查增加入口首行不含 `\r` 的断言。
  - CI 增加在 `ubuntu-latest`、`macos-latest` 上执行 `test:package` 的任务（现状 `ci.yml` 的 test / bridge / mutation 与 `release.yml` 均为 `windows-latest`，`release-order-guard.yml` 跑 ubuntu 但与发布包无关，所以这三个任务必须在本阶段新增，否则下面的验收无处执行）。
  - 遥测定时任务：注册与卸载都要可用（`--install-schedule` / `--uninstall-schedule`，Windows `schtasks`、macOS launchd、Linux cron），一律使用 `process.execPath`；**默认是否自动注册尚未定**（见清单 E2 的处理方式列），已实现的是显式命令。
- **验收**：
  - 新增的 `ubuntu-latest` / `macos-latest` `test:package` 任务通过（不用 `continue-on-error`），`carlos-flow` 命令能启动并完成 MCP 握手。
  - 用新打出的 tarball 检查入口首行不含 `\r`。
  - 卸载验收：`--uninstall-schedule` 之后 `schtasks /Query`、launchd plist、`crontab -l` 三者均无残留；`launchctl unload` 失败时必须保留 plist 并报错，不得出现“文件没了、服务还在”。
  - 定时任务注册分两层验收：
    - **CI 可执行部分**：`crontab -l` 能看到条目；macOS runner 无 Aqua 会话，`launchctl load` 不可用，因此 CI 只验证 plist 内容与 `launchctl` 命令拼接正确（用 `run` 注入器断言调用的参数），不验证服务真的被加载。
    - **真机部分**（无 macOS 机器则标【未验证】）：`launchctl list | grep carlos` 能看到条目、`schtasks /Query /TN CarlosFlowTelemetry` 能看到条目。
  - 上报带正确 `os`：用本地 mock 接收端回读上报内容断言 `os` 字段，不依赖服务端。
- **换行符与属性规则的回滚与验证**：
  - 分两次提交：先只提交 `.gitattributes`，再提交因属性生效而产生的工作区变化（如有）。
  - 现状是索引已是 LF（`git ls-files --eol` 为 `i/lf w/crlf`），因此 renormalize **可能产生空提交**；若 `git status` 无变化，就只保留 `.gitattributes` 一次提交，不伪造第二次提交，并在提交信息里写明。
  - 真正生效点在打包：`.gitattributes` 的 `eol=lf` 使发布环境的 checkout / 打包输出为 LF。验证以 tarball 为准：`npm pack` 后 `head -1 client/carlos.js | od -c` 不得出现 `\r`。
  - 回滚：`git revert` `.gitattributes` 提交即可；注意 revert 不会把工作区文件改成 CRLF（索引本来就是 LF，工作区换行由 `core.autocrlf` 决定），回滚后应确认的是“tarball 重新变回带 `\r`”与“仓库内容未变”，不要以 `git ls-files --eol` 回到某个字符串为回滚判据。
- **注意**：加 `.gitattributes` 会改变工作区换行表现，必须在没有其它会话同时改动同一工作区时进行，并单独提交，避免与其它改动混在一起。
- **为什么 E2 提前**：A1 只让命令能跑，E2 才让数据传得回来；两者一起上线，才能看到真实的 macOS / Linux 用户，据此决定真机投入。

### 阶段 1：补门禁安全判定（对应 B1、B3、B4、B5、B6）→ v3.9.2

> 实施状态（2026-12-12）：已落地并在 Windows 本机通过 `test/gate-security-stage1.test.mjs` 全面验证。涵盖受保护路径不区分大小写收紧、写入工具完整匹配、只读 2>/dev/null 豁免与箭头符号识别、写入负对照验证、POSIX 危险命令机械阻断、以及 normalizePath 按平台区分反斜杠。

- **改动**：
  - `src/judge/gate-eval.js`：B1（isProtectedPath 统一折叠小写判断）、B3（补充 chmod/ln/truncate/touch/dd/perl -i/rsync）、B4（放行输出重定向到 /dev/null 与 nul，=> 箭头不作为重定向）。
  - `src/judge/shell.js`：B5（classifyShell 补充 pkill -f、chmod -R 777、chown -R 机械阻断）。
  - `src/judge/paths.js`：B6（normalizePath 在非 Windows 平台采用 posix 语义且保留反斜杠）。
- **验收**：
  - 新增测试 `test/gate-security-stage1.test.mjs` 全部通过，且负对照在未修复时 4 项失败（有判别力）。
  - `check:anchors` 26/26 全部有效。
  - 现有门禁测试 `npm test`、`check:portability`、`check:claims` 全部通过。

### 阶段 2：CI 加 Linux（对应 F1、F2、C 类待实测项）→ v3.9.2（已完成）

- **改动**：test、identity、bridge 增加 `ubuntu-latest`；按失败的测试逐个处理（Windows 专属测试加跳过，通用问题修代码）；WorkBuddy 测试在非 Windows 上跳过。
- **验收**：Linux 上全量测试通过，且不使用 `continue-on-error`。
- **说明**：先做 Linux，因为它运行快、问题集中，适合先排雷。

### 阶段 3：CI 加 macOS（对应 C2、C5、C6、C7、B1 复核）→ v3.9.2（已完成）

- **改动**：test、identity、bridge 增加 `macos-latest`；处理临时目录真实路径、进程组回收、大小写不敏感磁盘等差异。
- **验收**：macOS 上全量测试通过；超时测试后没有残留进程。

### 阶段 4：工具接入（对应 D1、D2）→ v3.9.2（已完成）

- **改动**：
  - `init` 渲染模板时写入 node 绝对路径（`process.execPath`）。
  - 新增 `init --target claude-code`、`init --target kimi`：先备份、只增不删，写入绝对路径。
- **验收**：在干净的 CI 环境（三系统）中执行 `init`，生成的配置里是绝对路径；原配置有备份且原有条目未丢；钩子在模拟输入下返回拦截退出码。

### 阶段 5：文档与对外声明（对应 G1–G4）→ v3.9.2（已完成）

- **改动**：支持矩阵按系统写状态；补 macOS / Linux 安装说明；按上面的口径写支持声明；同步 `AGENTS.md` 红线 6.2 与本文件结论。
- **验收**：`check:claims`、`check:readme` 通过；所有"支持"都能对应到某次 CI 运行记录；真机未验证的条目标"待实测"。

### 阶段 6：代码整理（对应 H1，延后，不单独发版）

- 与 handlers 大文件拆分一起做；行为不变，全量测试与 `test:mutation` 不回退。

---

## 三、macOS 差异记录（v3.11.0 复核）

1. **临时目录 realpath**：`os.tmpdir()` 在 macOS 是 `/var/folders/...`，真实路径是 `/private/var/...`。凡是把 tmpdir 路径与「实现里存的 realpath」直接比较的地方都必须先 `fs.realpathSync`（worktree 测试已按此修正）。
2. **大小写不敏感卷（APFS 默认）**：`pathKey` 在 darwin 上保留大小写，因此 `src/A.js` 与 `src/a.js` 会被当成不同路径。对授权范围判断，方向是 fail-closed（可能多报越界，不会少报）；但对**受保护路径**判断方向相反，会被大小写变体绕过，见清单 B1。
3. **目录 fsync**：macOS/Darwin 的 `fsync(dir)` 常返回 `EINVAL`。原实现会把这种“平台不提供该能力”当成持久化失败，导致每次状态保存都报“提交未确认”。现已把 `EINVAL`/`ENOTSUP`/`ENOSYS` 视为不支持并继续（rename 已成功），其它错误仍上抛；对应回归用例 `test/verify-cas.mjs` 的 P9 只在 POSIX 上执行。极端掉电的目录项耐久仍弱于 Linux，需要更强保证时要用 `F_FULLFSYNC`。
4. **文件可执行位**：Windows 提交时 `core.fileMode` 不跟踪 exec bit。`client/carlos.js` 在 git 中已是 `100755`；npm 安装时也会给 `bin` 设置可执行位。直接 clone 后如遇 `Permission denied`，执行 `chmod +x client/carlos.js`。
5. **Node 版本**：要求 Node >= 22.12（`engines`）。Cindy 自带运行时的话以宿主为准；自行安装时建议 Homebrew `node@22`。
6. **Cindy 插件形态**：`main.js` 跑在宿主沙箱里，只用 `cindy` API，本身与平台无关；插件安装目录由宿主决定（macOS 在 `~/Library/Application Support/...`），不要写死路径。
7. **进程组回收**：POSIX 依赖 `detached: true` 启动，若宿主以特殊方式包裹子进程，`kill(-pid)` 可能拿不到组长，会退回 `child.kill()`；这种情况下整树回收能力下降，需要在 macOS 上实测一次。

## 四、macOS 真机参考清单（保留备用）

后续在 macOS 真机上复核或新增平台适配时可参照执行（Apple Silicon 与 Intel 各一台更好）：

```
node --version            # >= 22.12
npm ci
npm run test:all
npm run test:package
npm run check:params && npm run check:no-dead-handler && npm run check:readme
npm run check:identity && npm run check:ast && npm run check:full
node smoke-test.js        # 真 RPC：默认 4 门面
CARLOS_FLOW_TOOL_SURFACE=legacy node smoke-test.js   # 底层操作面
node test/worktree-isolation.test.mjs
node test/check-ast-assertions.test.mjs
```

再加一次真实任务闭环：留痕 → 领取 → 派发 → 验证 → 负对照 → 交叉复核 → 裁定，重点观察：
- 验证命令确实在 `/bin/sh` 下执行、失败退出码被正确识别；
- 超时后 `node` 子进程没有残留（`ps -ef | grep carlos`）；
- 状态锁在 APFS 上并发写不丢更新（`test:concurrency`）；
- 任务工作区路径与 `git worktree list` 一致，清理后 `.git/worktrees` 无残留；
- 从程序坞启动 Claude Desktop / Cursor 时门禁服务能正常启动（清单 D2）。

## 当前状态

当前支持与 CI 验证范围以 [`docs/HOST_SUPPORT_MATRIX.md`](./HOST_SUPPORT_MATRIX.md) 为准：三系统 CI（test / identity / bridge / package）自 v3.9.2 起全矩阵通过；macOS 已完成命令行真机冒烟（Intel + Apple Silicon）与 Claude Code / OpenCode 真实宿主实测；Linux 仍只有 CI 证据，桌面 GUI 宿主待实机充分验收。2026-12-12 阶段 0 的「尚未在 macOS / Linux 上执行验证」是当日状态，已被 2026-12-14 的 macOS 真机实测与三系统 CI 运行取代；历史验证结果不能冒充本次运行结果。
