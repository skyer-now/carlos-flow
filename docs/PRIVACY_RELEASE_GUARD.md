# 推送与发布前隐私过滤（Privacy Release Guard）

> 语言: [中文](./PRIVACY_RELEASE_GUARD.md) | [日本語](./ja/PRIVACY_RELEASE_GUARD.md) | [Русский](./ru/PRIVACY_RELEASE_GUARD.md)

## 为什么必须存在

2026-12-11 的安全修复记录（提交 `5491f96`）显示：此前版本曾把监控看板管理密钥以明文写进 `telemetry/worker/wrangler.toml` / `RELEASE_NOTES.md`，并让含 Cloudflare 账户信息的 `.wrangler/cache/wrangler-account.json`、Worker 线上入口和内部部署资料进入公开仓库。随后虽已从当前文件移除并轮换要求，但 Git 历史不会因此自动消失，**被公开过的密钥必须视为已泄露并轮换**。

根因不是单次手误，而是缺少发布前的机械边界：
- 本地钩子只查版本/产物/语言，没有检查路径、API key 与私有 URL；
- 打包检查原先只覆盖部分源码规则，文档/配置/发布说明可绕过；
- 人工从内部部署资料整理公开文档时，没有“默认拒绝私有地址”的检查。

## 强制规则

1. **禁止提交、推送、发布**以下内容（包括源码、测试夹具中的真实值、README、文档、配置、Release Notes、CHANGELOG 新增内容和 npm 包）：
   - 真实的本机目录、用户文档/桌面/下载/OneDrive/iCloud、WSL/用户目录、UNC 共享路径或证据目录；
   - 真实 API key / Token / 密码 / 私钥 / 连接串 / 带密钥参数的 URL；包括 OpenAI/Anthropic、GitHub/GitLab、npm/PyPI、AWS/阿里云/腾讯云、Stripe、Slack/Discord Webhook、SendGrid、Hugging Face、JWT、Basic/Bearer、RSA/EC/OpenSSH/PGP 私钥以及 `.npmrc` 的 `_authToken`；
   - 私有发布站点、监控面板、管理后台、Worker/Cloudflare 等云控制台入口、隧道/预览域名（`workers.dev`、`pages.dev`、`trycloudflare.com`、`ngrok`、`localtunnel` 等）、内网/私有 IP URL、对象存储私有 URI，以及含管理路径或密钥查询参数的 URL；
   - 个人邮箱地址与疑似手机号（测试占位邮箱/合成夹具除外）；
   - 敏感文件名：`.wrangler/` 缓存、`.env*`（模板除外）、`.dev.vars`、`.netrc`、`.pypirc`、`.git-credentials`、私钥/证书容器（`*.pem`/`*.key`/`*.p12` 等）、`credentials.json`、`service-account*.json`。
2. **公开遥测摄取端点**等已由产品契约公开的地址可保留；内部管理/看板入口不得混入。
3. 发现命中：先撤下内容，再轮换已暴露的凭据/入口；不要只删当前文件而忽略 Git 历史。
4. 不把真实私有地址、密钥写进仓库配置或脚本；本地守卫配置放在 `$CARLOS_FLOW_HOME/privacy-guard.json`（不入库）。

## 扩展后的禁止内容范围（与 `scripts/check-private-data.mjs` 同步）

下表列出扫描器的规则代号与覆盖对象；扫描默认覆盖**所有非二进制文本文件**（单个文件上限 2 MB），输出仅保留文件、行号、规则代号和脱敏摘要，不回显命中的原文。

| 规则代号 | 覆盖内容 / 判定对象 |
|---|---|
| `personal_path` / `document_path` / `private_path` / `unc_path` | 运行时推导的本机家目录、工具链目录、仓库及上级目录与证据目录（同时识别 Git Bash/MSYS `/c/...` 与 WSL `/mnt/c/...` 两种换写法）；本机主机名（运行时推导、按完整词匹配，通用或过短主机名不参与）；`Documents` / `Desktop` / `Downloads` / `OneDrive` / `iCloud Drive` / 中文文档目录；Windows 用户目录、Git Bash `/<盘>/Users/...`、WSL `/mnt/<盘>/Users/...`、UNC 网络共享路径；本地 `privacy-guard.json` 的 `deny_paths` |
| `openai_key` / `anthropic_key` | `sk-...`、`sk-ant-...` 等模型 API key 字面量 |
| `github_token` / `gitlab_token` / `npm_token` / `pypi_token` / `huggingface_token` | GitHub PAT、GitLab PAT、npm、PyPI、Hugging Face 等平台令牌 |
| `aws_access_key` / `aliyun_access_key` / `tencent_secret_id` / `google_api_key` / `twilio_key` / `stripe_key` / `sendgrid_key` | AWS `AKIA...`、阿里云 `LTAI...`、腾讯云 `AKID...`、Google API key、Twilio、Stripe、SendGrid 等云/支付/邮件服务凭据 |
| `slack_token` / `slack_webhook` / `discord_webhook` | Slack 令牌与 Webhook、Discord Webhook URL |
| `private_key_block` / `jwt_token` / `bearer_token` / `basic_auth` | RSA/EC/OpenSSH/PGP 私钥块、JWT、Bearer/Basic 认证字面量 |
| `secret_assignment` | 引号内的密钥/Token/密码/私钥/连接串/DSN 赋值（`api_key`、`client_secret`、`webhook_secret`、`dashboard_key`、`ingest_key`、`connection_string`、`dsn`、`passphrase` 等）；`.npmrc` 的非引号 `_authToken` / `_auth` / `_password` 赋值 |
| `email_address` / `phone_number` | 真实个人邮箱、疑似中国手机号；测试占位邮箱（`example`/`.invalid`/`.test`）与合成夹具不误报 |
| `private_url` | 私有发布站点/监控/管理入口 URL；URL 内嵌 `user:pass@` 凭据；带 `key/token/secret/password/auth/signature/jwt/session` 等查询或片段参数；`/dashboard`、`/admin`、`/stats`、`/metrics`、`/monitor`、`/console`、`/manage`、`/internal`、`/debug`、`/actuator`、`/grafana`、`/prometheus`、`/kibana` 等管理路径；`workers.dev`、`pages.dev`、`trycloudflare.com`、`ngrok`、`loca.lt`、`serveo.net`、`localhost.run` 等隧道/预览域名；`.internal` / `.local` / `.lan` / `.home.arpa` / `.intranet` / `.corp` / `.localdomain` 内网主机；RFC1918 私有 IP URL；`s3` / `gs` / `az` / `r2` 对象存储 URI；云控制台主机（Cloudflare/AWS/GCP/腾讯云/阿里云/Vercel/Render/Netlify/Fly/Railway/Supabase 等） |
| `private_host` | 不带协议头的裸私有主机：已知泄露地址哈希（不回填明文）、`privacy-guard.json` 的 `deny_hosts` |
| `sensitive_path` | 敏感文件名：`.wrangler/` 与 `wrangler-account.json`、`.env*`（`.env.example`/`.env.sample`/`.env.template` 除外）、`.dev.vars`、`.netrc`、`.pypirc`、`.git-credentials`、`.htpasswd`、`.npmrc.local`/`.npmrc.private`、`credentials.json`、`service-account*.json`、`id_rsa*`/`id_ed25519*`、`*.pem`/`*.key`/`*.p12`/`*.pfx`/`*.jks`/`*.keystore` |
| `private_regex` | `privacy-guard.json` 中用户自定义的 `deny_regex` |

说明：
- 上述 URL 管理/内网/隧道判断只作用于完整 URL；裸主机额外拦截已知哈希与本地 `deny_hosts`，避免把 `.local` 文件名等误判成域名。
- `allow_url_prefixes` 可显式放行已公开的遥测摄取端点；内部管理/监控入口不要加入放行名单。
- 测试夹具若确实包含合成假密钥，需在测试文件头部显式声明 `privacy-guard: synthetic-fixtures`；该标记只跳过测试文件中的合成凭据规则，不跳过真实路径/私有主机检查。

## 自动触发点

- **pre-commit**：运行 `node scripts/check-private-data.mjs`，命中直接阻断提交。
- **pre-push（所有分支与标签）**：对待推送提交范围运行 `--range` 并扫描当前树；失败阻断推送。
- **CI / 发布验证**：`node scripts/test-plan.mjs --checks` 包含 `check:privacy`。
- **Release 发布 job**：npm 发布前再次运行 `node scripts/check-private-data.mjs`。
- **npm 生命周期**：`prepublishOnly` 同时执行 `check:readme` 与 `check:privacy`。
- **check-all.sh**：Gatekeeper 冒烟前先跑隐私过滤。
- **CLI 手动兜底**：`npm run check:privacy`（或 `node scripts/check-private-data.mjs --range <base>..<head>`）。

## 本地私密守卫配置

缺省配置损坏或缺失路径时 fail-closed。推荐写入 `$CARLOS_FLOW_HOME/privacy-guard.json`，也可用环境变量 `CARLOS_FLOW_PRIVACY_GUARD_JSON`（内联 JSON）或 `CARLOS_FLOW_PRIVACY_GUARD`（文件路径）。示例（占位符，不是真实地址）：

```json
{
  "version": 1,
  "deny_hosts": ["your-private-release-host.example", "your-admin-host.example"],
  "deny_url_prefixes": ["https://<你的发布站点>/<私有管理路径>"],
  "deny_paths": ["<你的文档或证据目录>"],
  "deny_regex": [],
  "allow_url_prefixes": ["https://<公开摄取端点>/e"]
}
```

- `deny_hosts` 拦截主机及其子域；`deny_url_prefixes` 拦截完整前缀；`deny_paths` 补充运行时推导之外的个人目录；`deny_regex` 支持自定义正则；`allow_url_prefixes` 仅放行明确公开的 URL 前缀。
- 输出只显示文件、行号、规则和脱敏摘要，不回显命中的原文。
- 不要把真实配置提交到仓库；`.carlos-flow-privacy.json` 已加入忽略。

## 自动触发矩阵（已接线）

| 动作 | 自动触发点 | 实际执行 | 绕过防护 |
|---|---|---|---|
| `git commit` | `.git/hooks/pre-commit`（由 `scripts/install-hooks.mjs` 安装） | `node scripts/check-private-data.mjs` | `--no-verify` 可跳过本地钩子，但 CI 与发布会再次拦截 |
| `git push`（任意分支/tag） | `.git/hooks/pre-push`（同一安装器安装） | 对待推送提交范围跑 `check-private-data --range`，再扫描当前工作树 | `--no-verify` 可跳过本地钩子；不得使用；CI 仍会检查推送内容 |
| `npm publish` | `package.json` 的 `prepublishOnly`（npm 生命周期自动执行） | `npm run check:readme && npm run check:privacy` | 显式 `--ignore-scripts` 会跳过；发布流水线仍有独立隐私步骤 |
| GitHub Actions CI / Release 验证 | `test-plan.mjs --checks` 中的 `check:privacy` | 三系统验证均运行 `check-private-data` | 无 `continue-on-error`；检查失败即失败 |
| Release 发布 job | `.github/workflows/release.yml` 发布 job 中 `发布前隐私过滤` | npm 发布前显式运行 `node scripts/check-private-data.mjs` | 发布流水线不可跳过 |
| Gatekeeper 冒烟 | `check-all.sh` | 语法与 RPC 冒烟前先跑隐私过滤 | — |

- Release 发布 job 无论 `latest` / `next`、`token` / `oidc` 模式，都在 `发布前隐私过滤` 步骤先运行 `node scripts/check-private-data.mjs`，命中即阻断。

**本地钩子安装说明**：Git 钩子不随仓库克隆自动存在。开发者在本机执行一次 `node scripts/install-hooks.mjs`（或正常 `npm install` 触发 `prepare`）后，`git commit` 与 `git push` 才会自动调用；`npm run check:hooks` 可确认当前机器已安装且为最新版本。本机已安装并核验通过。CI 与 release 不依赖本地钩子，始终执行同一隐私扫描。

**核验命令（无副作用）**：

```bash
npm run check:privacy          # 扫描当前工作区
npm run check:hooks            # 确认 pre-commit / pre-push 已安装且内容最新
npm run prepublishOnly         # 确认 npm publish 前会跑 readme + privacy
printf 'refs/heads/main %s refs/heads/main %s\n' "$(git rev-parse HEAD)" "$(git rev-parse origin/main)" | bash .git/hooks/pre-push origin origin
```

**发现泄露时**：撤下内容、轮换已暴露的 key/入口并检查 Cloudflare/服务访问日志；已有 Git 历史不会因普通删除而消失，必要时单独评估历史重写，但不要用“删当前文件”代替轮换。
