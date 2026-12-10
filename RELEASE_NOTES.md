# Carlos Flow v3.6.13 发布说明

本版本彻底去除人工确认卡片与弹窗交互（v10 架构升级），改为规则在后台全自动改判与静默护航；消除对编程小白用户的选择题打扰。

## 核心交互升级：彻底拆除确认卡片与弹窗

- 物理拆除 `main.js` 中的 `issueGrantCard`、`grantIssued`、`grantCountdown`、`grantAction` 等全部旧确认卡、倒计时渲染与交互按钮；
- 后端不再向宿主签发 `USER_CONFIRM_REQUIRED` 状态，Agent 不再被选择题打断，消除了在手机端或电脑端频繁弹出「允许本次 / 不允许」的打扰。

## 纯函数改判引擎与全自动规则放行/阻断

- **高危操作后台直接硬阻断**：写真实密钥凭据（`.env` 等）、篡改宿主配置（`.claude/settings*.json`、`.workbuddy/` 等）或门禁状态目录时，门禁在后台直接硬阻断并向 AI 回传精准报错原因，由 AI 在后台自愈修复或通俗汇报，不弹卡打扰用户；
- **常规开发操作自动放行**：修改 `package.json`、依赖锁文件、新文件授权及合法追加范围由 `autoRuleDecision` 自动放行并审计记录 `confirmed_via: auto_rule`；
- **危险命令安全改判**：破坏性 Shell 命令（`git push --force`、`git reset --hard`、`git clean -fd` 等）自动硬阻断；构建产物递归删除（`rm -rf node_modules`/`dist`）经严格防绕过校验后自动放行；常规发布命令与非递归安全删除自动放行；
- **放行模板文件**：写判定口径精确放行 `.env.example`、`.env.template` 等模板文件。

## 任务卡与新文件授权解耦

- 新文件授权理由不再强制要求在用户原话中字符级锚定，提供非空说明即可由规则自动放行；
- 拆解 `confirmed` 字段，任务卡自动放行标记 `confirmed_via: auto_rule`，彻底切断 AI 对人工授权的旁路依赖。

## 测试与守卫

- **AST 断言守卫零退化**（`scripts/check-ast-assertions.mjs`）：等强迁移测试断言，消除旧确认码签名差异，实测 0 退化通过；
- **全量测试套件回归**：`npm run test:all` 46 阶段 100% 绿灯全部通过（EXIT 0）；
- **文档与契约同步**：三语 README、`TOOL_CONTRACTS.md`、`TRIGGER_GUIDE.md` 全面清理历史减速带确认码引导文案。
