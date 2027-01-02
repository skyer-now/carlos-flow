# 可选 CI 与本地钩子（P1-3）

本页说明如何为**用户项目**增加提交前/CI 兜底。Carlos Flow **不会自动安装**这些文件；仓库里的 `scripts/install-hooks.mjs` 只服务于 Carlos 自己这个仓库，不在 npm 发布文件清单中。

## 首选：CI 模板

1. 按需复制 `templates/ci/carlos-flow-verify.yml` 到目标项目 `.github/workflows/`；
2. 把 `__VERIFY_CMD__` 替换为任务卡 `verify.cmd` 对应的真实验证命令（不要写 `echo ok`、`|| true` 等伪验证）；
3. 在分支保护里把该工作流设为必需检查。

CI 只做确定性命令兜底，不替代任务卡、负对照和交叉复核；也不会自动改写仓库或任务状态。

## 可选：本地 Git 钩子（必须显式开启）

- 模板在 `templates/hooks/pre-commit.example`，默认不会安装；
- 如确实需要本地钩子：先备份现有 `.git/hooks/pre-commit`，再由用户自行复制模板并 `chmod +x`，同时替换 `__VERIFY_CMD__`；
- 不要擅自执行安装脚本或覆盖别人已有的钩子；不想使用本地钩子时只用 CI 模板即可。

## 发布流水线：预发布 dist-tag 与 OIDC 选项（B8/B9）

`.github/workflows/release.yml` 推 `v*` 标签时默认发布 npm `latest`；也支持 `workflow_dispatch` 手动输入：

- `npm_tag`：`latest`（默认）或 `next`。`next` 执行 `npm publish --tag next`，保留 `latest` 指向原稳定版，GitHub Release 标记为 prerelease；发布后仍从 registry 核对本轮版本及目标 dist-tag 的一致性。
- `publish_auth`：`token`（默认，仍使用仓库 `NPM_TOKEN`）或 `oidc`。OIDC 免长期令牌路径要求先在 npmjs.com 为本包配置 Trusted Publisher；未配置时保持默认 token 模式。无论哪种模式，发布 job 都先执行 `node scripts/check-private-data.mjs` 隐私过滤。
- 版本号唯一真源是 `package.json`：`node scripts/sync-version.mjs --check` 校验 lock/ghost/TRIGGER_GUIDE/README；发布身份 job 还要求 tag 与远端 main 同一提交且与 `package.json` 版本一致。

## 维护者内部辅助：负对照基线（不随 npm 发布）

`scripts/falsify-baseline.mjs` 只服务于本仓库维护者的负对照流程，不在 `package.json files` 中，也不作为公共 CLI 暴露。它把“派发前撤下被修实现文件、保留新增回归测试、恢复后核对”固化为可复用步骤：

- `plan`：只读取改动清单，输出拟撤下的实现文件、保留的回归测试与版本文档；仅文档改动返回非零，不制造空负对照。
- `push --label <标签>`：默认只撤下 `src/`、`bridge/`、`plugins/`、`client/`、`ui/`、`telemetry/`、`templates/`、`scripts/` 等实现文件，回归测试始终保留；`README`、`CHANGELOG`、`RELEASE_NOTES`、`docs/`、`package.json` 等版本文档永不撤下。辅助脚本自身被撤下时会在 gitdir 生成临时恢复入口并在 `runnerPath` 返回，恢复后清理。
- `pop`：恢复 stash 并逐文件校验恢复前后哈希；发现不一致即返回非零，不自动覆盖。
- `status`：查看当前活动基线记录。

辅助脚本只替代人工 `git stash push/pop`，不替使用者判断验证命令是否真实；门禁与负对照仍须在任务卡作用域内执行。

## 维护者内部辅助：测试临时目录清理（不随 npm 发布）

测试隔离会在系统临时目录创建一次性家目录；`test/_isolate-home.mjs` 仅在**自建** `CARLOS_FLOW_HOME` 时注册进程退出清理，外部显式传入的路径不会被删除。被强制终止的测试或未接入自动清理的脚本仍可能留下残余，可用 `scripts/prune.mjs --test-temp` 按保留期回收：

- 默认只预览，加 `--apply` 才真正删除；默认保留期为 7 天（`--older-than N` 可调，必须为正数）。
- 默认扫描系统临时目录，`--root <目录>` 可显式指定已存在的根目录（必须是绝对路径）。
- 只处理根目录直属、名称匹配明确测试前缀（如 `carlos-test-home-`、`carlos-lock-home-`、`comm-pipeline-`）、超过保留期、POSIX 下同属主且非符号链接/junction 的真实目录；新鲜条目、无关目录、文件与链接及其目标一律保留。
- 删除失败会返回非零并在汇总中报告失败条目；本辅助脚本不触碰仓库状态与 `gate-audit` 哈希链。
