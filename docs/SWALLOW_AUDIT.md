# 吞错与 legacy 复核台账（v3.10.1）

> 本文件与 `npm run audit:catch` 的口径一致，**逐处**记录每一处「有意吞错」的理由。
> 新增或修改吞错时：在代码注释里写 `可吞：<具体原因>`，然后重跑 `npm run audit:catch -- --check`。

## 一、复核方法

1. `node scripts/audit-catch.mjs` 扫描全部运行期文件（src / ui / client / telemetry / scripts），按大括号边界切出每个 catch 块；
2. 分类：完全空（当前 0 处）／仅有注释（当前 41 处）／有实际处理（当前 530 处）；
3. 仅有注释的 41 处**逐处**判定：能证明「失败后不影响安全判定」才允许保留，并写 `可吞：原因`；
4. 任何一处缺标记，`npm run audit:catch -- --check` 与 `npm run test:meta` 都会红。

**结论**：41 处全部属于清理 / 遥测 / 可选能力 / 只读降级，未发现「吞掉门禁失败」的站点；其中 2 处（审计尾行、触发状态）由静默改为**留痕降级**。

## 二、逐处清单

| # | 文件:行 | 允许吞错的理由 |
|---|---|---|
| 1 | `client/carlos.js:71` | 落盘失败（只读 HOME 等）退化为进程级临时 token， |
| 2 | `scripts/bench-tokens.mjs:265` | 已退出 |
| 3 | `scripts/check-package-artifacts.mjs:202` | 读不出来的文件不判定为泄露，但也不因此放过路径规则。 |
| 4 | `scripts/check-package-artifacts.mjs:211` | 读不出来的文件（编码/权限）不判定为泄露，但也不因此放过路径规则。 |
| 5 | `scripts/ci-annotate-logs.mjs:66` | 摘要写不进去不影响主流程 |
| 6 | `scripts/verify-release-install.mjs:119` | 仅作一致性提醒，网络探测异常不阻塞安装验证主流程 |
| 7 | `src/advisory-evidence.js:47` | 清理失败不影响主流程 |
| 8 | `src/dispatch.js:1314` | 已经退出 |
| 9 | `src/dispatch.js:1701` | 记账失败不覆盖原始动作结果 |
| 10 | `src/dispatch.js:1820` | 读不到卡片就用 cwd |
| 11 | `src/dispatch.js:1835` | git 不可用：退回项目目录本身 |
| 12 | `src/dispatch.js:2231` | 清理失败不影响恢复主流程 |
| 13 | `src/dispatch.js:2790` | stderr 不可写时无第二条上报通道，原始错误已在返回值里 |
| 14 | `src/dispatch.js:2828` | stderr 不可写时无第二条上报通道，还原报告已随返回值返回 |
| 15 | `src/dispatch.js:2841` | stderr 不可写时无第二条上报通道，还原报告已随返回值返回 |
| 16 | `src/dispatch.js:3114` | git 不可用 |
| 17 | `src/handlers/shared.js:236` | stderr 不可写时静默 |
| 18 | `src/handlers/shared.js:539` | git 不可用：退回原目录 |
| 19 | `src/index.js:9` | GC 失败不影响 MCP 服务端主线程启动 |
| 20 | `src/index.js:20` | 归档调度失败不影响启动 |
| 21 | `src/index.js:311` | 配置不可读：保持内置基线 |
| 22 | `src/index.js:420` | stderr 不可写时静默 |
| 23 | `src/judge/repo-root.js:30` | git 不可用：退回原目录 |
| 24 | `src/rules.js:104` | 忽略配置文件读取故障，退回默认值 |
| 25 | `src/rules.js:133` | 写入异常仍返回内存合并态 |
| 26 | `src/rules.js:179` | 避免指标写入故障阻断核心业务 |
| 27 | `src/state.js:77` | 单个目录异常不阻断全局 GC |
| 28 | `src/state.js:229` | 候选路径探测失败按「不存在」处理，不阻断启动 |
| 29 | `src/state.js:421` | SharedArrayBuffer 不可用时退化为自旋 |
| 30 | `src/state.js:1380` | stderr 不可写时无第二条通道，链校验仍可事后复核 |
| 31 | `src/storage.js:47` | 并发删除导致的 ENOENT 忽略，仅影响统计口径 |
| 32 | `src/storage.js:118` | 状态不可读时按「未知」返回，不做任何断言 |
| 33 | `src/storage.js:155` | 没有 backup 目录即视为零备份 |
| 34 | `src/storage.js:175` | 坏行跳过，统计明确不宣称完整 |
| 35 | `src/storage.js:392` | 备份指针悬空时不计字节，避免把错误当容量 |
| 36 | `src/storage.js:396` | 没有 manifest 视为没有可迁移的备份指针 |
| 37 | `src/storage.js:528` | 归档异常绝不影响主流程 |
| 38 | `src/trigger.js:777` | stderr 不可写时无第二条通道 |
| 39 | `telemetry/client/telemetry-client.mjs:164` | 遥测失败永远不影响业务 |
| 40 | `telemetry/uploader/telemetry-push.mjs:229` | 没有 judge 目录就不读 |
| 41 | `telemetry/worker/src/index.js:308` | 容错处理 |

## 三、legacy 兼容分支复核

按 `grep -rn legacy` 统计 67 行，分类如下：

| 类别 | 位置 | 判定 |
|---|---|---|
| 旧全局记忆文件只读统计 | `src/failure-memory.js`、`src/dispatch.js` | **保留**：只读统计且 `ignored: true`，不迁入任何项目、不参与判定 |
| 旧会话目录路径兼容 | `src/state.js` resolveSessionDir | **保留**：仅用于定位历史会话，找不到就走新路径 |
| 审计链「旧格式记录」计数 | `src/state.js` | **保留**：旧记录无 hash → 计入 legacy 且**不重置链起点**，verify 输出会显示该计数 |
| 指纹兼容（legacyNonGit） | `src/handlers/gate.js`、`src/handlers/shared.js` | **保留**：仅当「旧指纹缺失」且「当前明确非 git」时放行，其余一律按失败拒绝 |
| 工具面兼容开关 | `src/index.js`（`CARLOS_FLOW_TOOL_SURFACE=legacy`） | **保留**：默认面收 4 个门面，legacy 面供测试与旧调用方，两者共用同一实现 |
| 本文件与统计脚本自身 | `scripts/audit-catch.mjs` | 仅统计用，不参与运行 |

**结论**：未发现「静默退回旧行为」的 legacy 分支；所有兼容路径要么只读、要么在输出里显式计数、要么受开关控制。

## 四、本次修正

1. `src/state.js`：审计尾行解析失败原先完全静默。现在跳过时写 stderr 提示，并指明用 `verifyAuditChain` 复核（链起点退回 ZERO 可被发现，但不该无声）。
2. `src/trigger.js`：触发状态文件损坏原先静默降级为新状态。现在降级时写 stderr 说明会话与原因，避免「待办凭空消失」。
3. `scripts/audit-catch.mjs`：新增 `--check`（缺标记即失败）与「已复核 / 未复核」分列。
4. `test/ci-coverage.test.mjs`：从「看比例」改为「逐处必须有标记」，并随 `test:meta` 进 CI。
