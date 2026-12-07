# Carlos Flow v3.6.9 发布说明

本版聚焦三件事：把「用户确认卡片」从一句话 + 两个按钮，补成真正可用的确认界面；把大输出工件里可能残留的明文凭据在落盘前清掉；把验证命令里不可逆的外部发布动作拦在门外。

## 确认卡片：倒计时、敏感文件置顶与五态展示

- `main.js` 的授权确认卡片新增 **双段 10 分钟实时倒计时**：阶段 1（待用户确认）与阶段 2（已授权、等待工具重试）各自按 `MM:SS` 每秒刷新，归零就地切换为「已失效」并移除按钮，不会留下可点击的过期入口。
- 卡片按 **敏感资产优先** 排版：`package.json`、`ghost.json`、`.env`、`.npmrc`、`id_rsa` 以及 `.github`、`.ssh`、`.aws` 等路径下的文件单独置顶列出，其余常规代码与测试文件折叠进「常规代码与测试文件」详情块，长清单不再淹没关键文件。
- 完整覆盖五类可见状态：待确认 / 阶段 1 超时失效 / 用户主动拒绝 / 已授权待消费 / 已核销完成，另有阶段 2 凭据过期态。
- **安全语义零改动**：授权判定仍然只认「宿主真实点击 + 请求摘要绑定」，`GRANT_TTL_MS`、`takeGrant` 消费即删、`requestDigest` 绑定全部保持原样。

## 工件落盘脱敏：大输出不再原样留在磁盘

- 验证输出超过摘要上限后落盘的 `available-output.json`，现在**写入前先脱敏**，并标记 `redacted: true`；`output_metadata` 里的 `sha256` 与 `output_hash` 仍基于原始文本，证据指纹不受影响。
- `redact` 新增对非标准凭据的识别：私钥块的 OPENSSH / PGP BLOCK 变体与**截断私钥**、URL 内嵌密码（`postgres://u:p@host`、`https://user:pass@host`）、Slack 与 Discord webhook、JWT、Google `AIza`、Stripe `sk_live_`/`rk_live_`、npm 令牌、Twilio 密钥，键名表补 `private_key`、`accountkey`、`connection_string`、`auth_token`。

## 验证命令：拦截不可逆外部副作用（R16）

- `checkCommandRules` 新增 **R16**：验证命令中出现 `npm/pnpm/yarn publish`、`docker push`、`git push`（`--dry-run` 除外）、`gh release / workflow run / repo delete`、`kubectl apply|delete|rollout`、`helm install|upgrade`、`terraform apply|destroy`、`fly/vercel/netlify/railway/heroku deploy`、`aws s3 cp|sync|rm`、`gcloud deploy` 时直接判定失败并阻断。
- 理由很直接：负对照只回滚文件，回滚不了已经发出去的包、镜像、远端提交或云端资源。发布与部署请放在发布流程里，不要塞进 `verify.cmd`。
- R16 已登记进 `RULES_METADATA`（规则表 15 → 16），并新增 id 连续性断言，保证「只加实现不加登记」这类不一致能被测试抓到。

## 升级提示

- 无需迁移动作，`schemaVersion` 不变。
- 如果历史上有把发布命令写进 `verify.cmd` 的用法，本次升级后会被 R16 阻断，请把发布动作移出验证命令，或把规则引擎切到 bypass 模式。
