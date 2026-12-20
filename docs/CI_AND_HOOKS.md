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
