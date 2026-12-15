# Carlos Flow 演进路线图与定位规范

## 一、产品核心定位

> **给 AI 编程 Agent 加一层「可追溯、可核对还原」的中立护栏；约束写在代码里，不写在提示词里。**
>
> 一句话说清差异：不只拦住越界改动，还能证明改动真的被验证过。

Carlos Flow 是一个跑在本地、以 MCP stdio 服务端为核心的「AI 编码工作流门禁层」，挂在 Cindy、Kimi Code、OpenCode、Claude Code 等宿主之上，为 AI 的写操作、真实验证、交叉复核、交付全过程加一层确定性规则护栏。

- **目标群体**：使用 AI 进行严肃工程开发的个人开发者；
- **核心壁垒**：带 `card_ts` 隔离的任务卡状态机、真实验证证据、负对照证伪（证明测试本身有判别力）、大工件句柄化治理；
- **底层基座**：命令拦截、凭证保护与通信优化作为基础能力，不作为过度营销卖点。

---

## 二、明确不做的清单 (Non-Goals)

为了保持个人开发者工具的轻量、纯净与高安全性，以下方向当前**明确不做、不投入**：

1. **不做托管控制台或 SaaS 控制面**：坚持本地优先，随包零联网代码，保证开发者代码与凭证绝对安全；
2. **不做容器级全层系统沙箱**：明确界定为任务级工作流与文件作用域门禁，不接管宿主 OS 的网络与进程隔离；
3. **不做模型网关与动态模型路由**：专注流程守卫，不介入或篡改上游大语言模型调用；
4. **不用 LLM 做门禁核心判定**：内核必须是纯函数 fail-closed 规则引擎，确保决策 100% 确定性与可审计性；
5. **不盲目扩充本地重型数据库或看板**：依赖现有审计流水与日志治理，不引入 SQLite 等重型依赖；
6. **不引入外部 PR / CI 触发机制**：等待本地核心链路高度稳固后再评估；
7. **未实机验收的平台不提前宣称完全支持**：坚持实事求是，通用导出与实测严格区分。

---

## 三、演进路线规划

### 阶段一：内核还债与口径一致（v3.8.x - v3.9.0）
- [x] 落地验证失败结构化 `findings[]` 契约（文件、行号、错误描述）；
- [x] 落地相同改动连续 3 次失败死循环熔断拦截；
- [x] 清理编造位置，无精确位置时如实返回 null；
- [x] 建立《宿主支持矩阵与深度分级》（`docs/HOST_SUPPORT_MATRIX.md`）；
- [x] 明确 Bridge 通道与快速客户端的维护范围；
- [x] 统一物料版本口径与 README 叙事主次。

### 跨平台修复（v3.9.2，2026-12-12 已确定）
> 详见 [`docs/PORTABILITY.md`](./PORTABILITY.md) 第二部分。**v3.9.2 已发布，三系统 CI（windows / ubuntu / macos）全绿**，对外支持声明已按事实更新为三系统矩阵全绿；后续版本不再重复这一阶段。
- [x] 修复发布包入口首行换行符（npm 上 3.9.0 的入口仍为 CRLF，macOS / Linux 上命令无法启动；3.9.1 未发布到 npm），CI 三系统（含 Windows）新增装包测试（此前 `test:package` 未被任何 workflow 执行）——v3.9.2 已落地并三系统实跑通过；
- [x] 三系统遥测定时上传自动注册（现状三系统都不自动新建任务，只纠正已有任务或打印手动步骤），使统计能按系统区分真实用户——v3.9.2 起默认自动注册，并提供 `--uninstall-schedule` 对称卸载；
- [x] 门禁安全判定补齐：受保护路径大小写绕过、POSIX 写入命令识别、`2>/dev/null` 误拦、`pkill -f` / `chmod -R 777` / `chown -R`——v3.9.2 已落地，三系统 CI 覆盖。

### 阶段二：信任度与可见性加固（v3.10.0）
- [x] 扩展质检交付单（`ui/narrator.js`）：已呈现 findings 失败定位、未验证清单与可直接复制的还原入口——v3.10.0 落地；
- [x] 增加判定基准可复跑套件（`test/activation-eval/`：≥650 样本，输出精确率/召回率/误触率/漏报数）——已实现并于 v3.9.4 接进 CI；
- [x] 判定结果补齐无法验证（unverifiable）显式原因标记与单独记账——v3.10.0 落地，v3.11.x 加固：只能随 PASS 逐项声明、必须写原因且必须是卡上验收项、且开卡时经 `unverifiableAcceptance` 显式标记过，记入状态与审计链，并出现在交付单第 4b 节；
- [x] 梳理全仓吞错与 legacy 兼容分支，补充注释与安全记账（v3.10.1 已完成：42 处仅注释 catch 全部带 `可吞：理由`，台账 `docs/SWALLOW_AUDIT.md`，`audit:catch --check` 接进 CI）——**口径已脚本化**（`npm run audit:catch`：570 个 catch 块、完全空 0、仅注释 41、legacy 字样 67 行），逐处人工复核尚未完成。

### 跨平台支持（完成于 v3.9.2，原计划 v3.11.0）
> 一个仓库、一个主线、一个 npm 包，不为任何系统开分支；详见 [`docs/PORTABILITY.md`](./PORTABILITY.md)。
- [x] CI 增加 Linux、macOS（test / identity / bridge / package），按失败测试逐项适配——v3.9.2 三系统全绿，未使用 `continue-on-error`；
- [x] 新增 `init --target claude-code` / `init --target kimi` 一键接入，接入配置写入 node 绝对路径——v3.9.2 已实现且测试幂等；
- [x] 第一批目标：Linux / macOS 上的 Claude Code 命令行、OpenCode、Kimi 命令行；Cindy 插件与桌面软件标"待实测"——已按此口径写入支持矩阵；
- [x] 支持矩阵按系统分列，CI 未跑通、真机未验证的部分不宣称支持——`docs/HOST_SUPPORT_MATRIX.md` 已分列并标注边界。

### 阶段三：生态做深（远期规划）
- [~] 集中保障已充分实测的核心渠道（Cindy、Kimi CLI、OpenCode、Claude Code）端到端 5 分钟上手演示路径（**部分完成**：OpenCode 已提供 `docs/QUICKSTART_OPENCODE.md`；Cindy / Kimi CLI / Claude Code 待补）；
- [x] macOS 命令行真机冒烟（2026-12-14）：Intel（3.10.3）上入口 LF、钩子直调门禁 2/0/2 通过；Apple Silicon M5（3.10.5）上另跑通门禁全链路（含负对照）与经软链路径的 launchd 注册与卸载；
  冒烟抓到两个真 bug（`telemetry-push.mjs` 软链路径下入口判定失配导致静默空转、`--install-schedule` 未被解析会顺带上报），
  已在 v3.10.5 修复并加负对照测试（`test/telemetry-cli-entry.test.mjs`）。
- [ ] macOS 命令行宿主真机完整验收：真实宿主加载钩子后的拦截、超时整树回收、宿主接入与卸载还原、launchd plist 中的 node 路径；Intel 复测 3.10.5。

- [ ] GUI 桌面宿主（Cindy 桌面端 / Claude Desktop 窗口）的 macOS 实机验收：本次只对命令行与钩子脚本做了冒烟，桌面 GUI 未逐一实机走查；
- [~] 渐进式拆分 handlers 超长文件（v3.10.2 第一轮，**部分完成**）：
  · `gate.js` 2196 → `gate-submit` 879 / `gate-verdict` 887 / `gate-dispatch` 318 / `gate-claim` 165 / `gate-helpers` 14
  · `infra.js` 1329 → `infra` 58（汇总）/ `infra-status` 328 / `infra-task` 365 / `infra-trigger` 736
  · `verify.js` 862 → `verify` 702 / `read-artifact` 167
  · 最大单文件从 2196 降到 **1008（`shared.js`）**
  · 仍超 800 行：`shared.js` 1008（模块枢纽，30+ 处导入方共用同一导出面）、`gate-verdict` 887 与 `gate-submit` 879（各是单一工具的处理器本体，继续拆需重构函数体内聚块）
  · 后续：`shared.js` 可按「审计身份/恢复」「投影与归一」「路径基准」三块外出并 re-export；两个 gate 工具按「交叉复核门禁组」「越界判定组」做函数级抽取。
  · **v3.10.3 记录**：`shared.js` 首次拆分**尝试后回退**——一次性拆四个模块时 `test:audit` 稳定复现 1 条失败（多进程 161 条场景），预算内未定位根因。
  · **v3.10.4 完成**：改按「一次一块 + 拆完立刻跑 `test:audit`」推进，三块全部通过——
    `shared.js` **1008 → 679**，拆出 `shared-context`(7) / `shared-repo`(81) / `shared-projection`(105) / `shared-guide`(167)；
    每块拆完都单独跑过 44 条审计链用例。
  · 仍超 800 行：`gate-verdict` 887、`gate-submit` 879（各是单一工具的处理器本体，需重构函数体内聚块）。

### 质量与架构洞察（公版 v1，进行中）
- [x] 七类真实证据洞察、0/1/Top 2 展示规则、专业/小白双模与完整修复 Prompt 模块；
- [x] 独立「已展示」记录、Cindy 卡片/其它宿主纯文本渲染、宿主无关双击 Ctrl 控制器（无原生通道时标未接入）；
- [x] 验收证据存证器、冻结样例验收脚本与只读核验器，已接入 `test:all`；
- [ ] 真实 Cindy 界面点击一次并保存宿主消息回执；
- [ ] 真实宿主双击 Ctrl 原生通道验证；
- [ ] 盲验正常样本统计与实现变异负对照；
- [ ] 第二版三类场景：重复实现、破坏性接口变更、构建产物残留（v1 保持静默）。
