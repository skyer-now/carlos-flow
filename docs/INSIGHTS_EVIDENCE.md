# 洞察功能验收与证据存证

> 存证用于回答「为什么报、位置对不对、正常改动是否误报、操作落在哪里、修复是否消除问题」。SHA-256 只证明材料一致性，不单独证明材料真实；还需要冻结断言与独立复核。

## 3.12.8 三系统调度与真实回执

- 完整三系统验证保持，macOS 固定标准 Intel x64 runner；未领取 arm64 队列的取消不是代码断言失败，也不修改或省略失败关闭步骤。
- 新提交的三系统、官方工件、真实安装和 Release 正文分别存证；Intel CI 不代表本轮 arm64 或真实点击/快捷通道验收，旧 tag 和失败材料保持。

## 3.12.7 官方工件与安装验收

- 发布后安装来源固定为官方版本接口对应工件，包名、版本、发布 SHA、sha512 和 sha1 分别核对；下载正文有界，不接受地址变化或重定向。
- 真实 npm 安装 registry 工件后仍核验产品 init、配置、四门面及拒绝路径；合成 Response 流只能验证错误边界，不冒充真实安装包。
- 回收失败或无 close 事件有界返回失败，保留安装首因和回收错误；不以旧三系统通过或版本可查代替本轮正式发布。

## 3.12.6 安装双故障回归

- 真实 npm 离线缺包安装返回非零退出码与 ENOENT，再注入 ENOSPC/EACCES，必须同时保留安装首因与落盘错误。Windows 的实际退出码如实保留，不假定各系统都为 1。
- 安装成功但证据保存失败仍阻止完成；旧失败记录、MCP/清理双故障证据和历史 tag 不覆盖或删除。

## 3.12.5 并行验证与收尾取证

- 修复判定测试在并行进程退出时互删共享目录；原 50 文件上限与未完成证据规则保持，真实子进程退出反例验证修前失败、修后保留 55 文件项目。
- 发布后公共安装隔离认证配置，阶段、退出码和脱敏双流持久保存；成功与失败均上传收尾工件，不再仅靠命令标绿。
- 原 3.12.4 三系统通过与再次失败分别存证，不相互覆盖；旧 npm 上线、当前发布流程和真实宿主点击依然独立记账。

## 3.12.4 路径与安装回归

- 三系统真实验收发现 Windows 8.3 路径身份错判及安装验收继承源码根覆盖；本版统一物理根身份、清除验收覆盖，并按生成配置连接安装包。
- 精确事实断言和所有异仓/链接拒绝保持，补真实短名和错误同版本配置反例。不把更早的全量日志替代新提交的三系统验证。
- 旧 tag、失败日志与 Carlos LOCAL 记录保留；真实按钮点击、原生快捷填入及线上定时清理仍以各自真实通道证据为准。

## 3.12.2 本轮证据与边界

- 新增生产运行时回归从真实 Git 与 loadState 开始，不向状态手工注入 sessionId，已覆盖状态读不消费、拒 PASS 带洞察、完整记录与Top2、跨卡重放、超限与草稿竞态。
- 完整证据与响应签发记录独立保存；响应已签发、实际展示、用户消息匹配和真实按钮点击分别记账。摘要匹配仍不能证明按钮点击，原生快捷填入仍受宿主接口限制。
- 本轮开发日志与包级安装回执保存在独立任务证据目录；旧基线的同组安全测试失败，修复后的真实安装包与门面链路通过。数字以最后成功运行日志为准。
- 外部 npm 源码统计已复跑：109 文件、425950 字节、重复候选10、空catch和未声明依赖0；CJS不覆盖ESM签名。该数据是外部语料扫描，不是有独立真值标签的盲验准确率，不能拿0命中当零误报保证。

以下旧版批次为历史记录，不替代本轮生产接线和真实宿主证据。

## 1. 两套存储

### 产品运行记录

- 位置：`$CARLOS_FLOW_HOME/insights/shown.json`
- 内容：按会话与卡片保存已展示建议、操作归属与去重信息。
- 不写任务 `state.json`，不参与任务 Merkle 回执。

### 开发验收证据包

- 默认由 `test/insights-acceptance.mjs` 输出到 `CARLOS_INSIGHTS_EVIDENCE_DIR`；未设置时写入系统临时目录。
- 本机交付批次示例：`<证据根目录>/carlos-flow-insights/<批次>/`（默认由 `CARLOS_INSIGHTS_EVIDENCE_DIR` 或系统临时目录指定；验收结果仅存本机，不入仓库、不随 npm 包发布）。
- 不进入现有 `verify-output`（30 份 / 7 天）清理池，也不随 npm 包发布。

## 2. 证据包结构

```text
<验收批次>/
├─ run.json                 代码、测试包、宿主、执行位置
├─ frozen-plan.json         运行前冻结的预期与范围
├─ events.jsonl             本批次事件流水
├─ cases/<用例>/<尝试>/
│  ├─ request.json          实际请求
│  ├─ business-result.json  实际返回
│  ├─ facts.json            检测依据
│  ├─ stdout.txt / stderr.txt
│  └─ assertions.json       逐条 expected/actual/判定
├─ file-manifest.json       全部文件大小与 SHA-256
├─ receipt.json             本批次证据回执
```

## 3. 可靠写入与核验

- 写入使用同目录临时文件、同步写入、原子提交。
- `file-manifest.json` 排除自身与 `receipt.json`，避免循环哈希。
- `receipt.json` 保存 `manifest_sha256`。
- 只读核验器检查缺文件、大小变化、摘要变化、必需文件缺失。
- 材料保存失败时业务结果与存证结果分别报告，不能假称已取得完整证明。

## 4. 断言与负对照

- 每个用例保存 `expected`、`actual`、`status` 与证据引用；失败保留。
- 验收脚本包含断言自检负对照：故意写错预期时断言必须失败，证明断言不是空转。
- 真实源码变异负对照已执行：`negative-controls/broken-detector.json` 记录 `applied:true`、`caught:true`；变异仅在临时副本执行，未修改工作区源码。
- 独立正常样本集结果在 `normal-samples.json`；该集合由本轮构造，不是外部盲验。

## 5. 当前已取得与未取得

已取得（本机批次 `acceptance-v2-20261216`）：

- 19 个冻结用例通过并生成证据包，只读核验通过。
- `test/insights-integration.test.mjs` 3 项生产出口集成测试通过：裁定响应返回洞察/卡片、0 命中静默、R13 透传不改变原裁定；`test/insights-v2.test.mjs` 9 项第二版场景测试通过。
- 覆盖 10 类场景（含重复实现、破坏性接口变更、构建产物残留）、正常对照（内置/已声明依赖、兼容扩展、授权产物、普通新增源码、跨卡证据）、0 命中静默、去重 Top 2、小白模式、宿主渲染、快捷填入边界、回执不变。
- 负对照包含断言自检与真实源码变异（复制 `src/insights.js` 后把顶层返回改为 `[]`，不改变验收断言，验收失败被抓住）。
- 独立正常样本集 15 条：误报 0，未分析 0；标注为非外部盲验。

## 6. 外部盲验统计（2026-12-16）

工具：`node test/insights-blind-eval.mjs [--corpus <目录> --out <stats.json>]`；只读扫描，不执行语料代码。

### 外部门户语料（Node 发行版自带 npm 源码）

- 结果文件：`<证据根目录>/carlos-flow-insights/blind-eval-20261216/stats.json`
- 语料：`external-node-npm-source`（`.../node_modules/npm/lib`），`externalBlind:true`
- 文件数 109，扫描字节 425950，package.json 已找到
- 重复实现候选 10（需人工逐条复核；已抽查 `commands/adduser.js` 与 `commands/login.js` 为真实近似重复实现）
- 空 catch 命中 0（带说明注释的 catch 已按容错排除）
- 未声明依赖命中 0
- ESM 导出签名解析数 0；全部 109 个文件为 CommonJS，说明当前签名解析器不覆盖 CJS `module.exports`，这是已知边界、不计作零误报
- 接口自比较误报 0；构建产物基线误报 0

### 本仓公开源码诊断（非外部盲验）

- 结果文件：`<证据根目录>/carlos-flow-insights/blind-eval-20261216/repo-src-stats.json`
- 文件数 76，扫描字节 1232482，`externalBlind:false`
- 重复实现候选 10；空 catch 候选 38（未带注释说明的空 catch，属于诊断候选而非人工确认的缺陷）
- 未声明依赖命中 0；ESM 导出签名 312（52 个文件有导出）；接口自比较误报 0；构建产物基线误报 0
- 修复：`node:sqlite` 已识别为内置模块；带说明注释的 catch 不再按空 catch 误报

## 7. 点击回执与宿主通道补齐（2026-12-15）

已实现：

- `src/insights-host-receipt.js`：预登记 Prompt SHA-256、匹配真实用户消息、写入与核验回执；不保存原始 Prompt 正文，跨会话/过期/已消费消息不生成回执。
- 接线：`src/handlers/gate-verdict-tail.js` 生成洞察卡片时预登记；`src/user-grants.js` 的 `recordVerifiedTurn`（真实宿主用户消息入口）匹配后记录回执。
- 回执存储：`$CARLOS_FLOW_HOME/insights/host-click-receipts.jsonl`；待登记：`$CARLOS_FLOW_HOME/insights/pending-prompts.json`。
- `ui/quick-fill-core.js` 新增 `probeHostQuickFillCapability` 逐项检查宿主原生通道。
- 测试：`test/insights-host-receipt.test.mjs` 5 项通过；`test:insights` 36 项通过。

尚未取得：

- 真实宿主界面点击一次产生的真实回执：捕获链路与测试已就位，但本轮没有用户在真实界面点击，暂无真实点击回执文件。
- 原生双击 Ctrl 快捷填入：公版纯控制器已实现检测器、草稿条件检查与提交流程，并加固了组合输入、自动重复、其它修饰键、左右键交叠与时钟回退等边界；公版侧已完成 C1～C4：`ghost.json.quickFill` 动作声明、`main.js` 接收 `quick-fill-action` 并经 `carlos/quick-fill` 私有方法转交 `createQuickFillHostHandler`（校验 `sessionId`、`capabilities`、`expected`，宿主未声明原子草稿 CAS 即拒绝）、本地 `quickFilled` 单点消费与 `resolveQuickFillStatus` 状态映射（探针只到 `unverified` 待实测，不返回 `verified`）。但当前 Cindy 0.1.188 宿主未提供原生裸 Ctrl 连击转交，其任务页面草稿接口亦未提供提交点原子焦点与空草稿校验，因此真实宿主接入保持“未接入/待实测”；本地模拟适配测试不替代真实宿主回执，不注册全局键盘监听、不伪造独立面板。
- 外部盲验正常样本统计（当前只有本轮独立正常样本集）。
