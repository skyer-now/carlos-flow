# Carlos Flow v3.6.10 发布说明

本版重点闭合普通验证与负对照的命令规则执行一致性，并强化验证/负对照失效时对完成态与历史裁定的级联撤销保障。

## 普通验证与负对照规则一致性闭合（G1）

- 在 `src/handlers/verify.js` 的负对照执行入口（`falsify`），严格在获取任务卡身份后、正式执行 `runNegativeControl` 之前，前置调用 `checkCommandRules` 危险命令防御规则链。
- 全量覆盖 R7（递归删除项目根目录）、R8（全局盲杀进程）、R16（不可逆外部发布/部署副作用）等规则拦截，杜绝通过切换为负对照入口绕过命令规则审查。
- 规则拒绝时作为「本次无法执行」返回并安全作废旧负对照证据，绝不将其误记为「改动前测试失败」的负对照有效证据。

## 证据失效级联撤销完成态（G2）

- 在 `src/handlers/shared.js` 的 `invalidateLastFalsify` 辅助函数中，除清空 `last_falsify` 外，显式重置 `completed_ok = false`、`verdict = null`、`verdict_role = null` 及 `verdict_ts = 0`。
- 彻底消除负对照失效或异常后持久化字段中仍残留 `completed_ok: true` 与 `verdict: PASS` 绿灯的风险，保障状态视图与真实有效证据的强一致性。

## 回归测试与规则集对齐

- `test/rules-engine.test.mjs` 补充覆盖 R7/R8/R16 命令在验证与负对照检查中的一致性拦截断言。
- 完整跑通 `hardening`、`falsify-restore`、`scope-enforcement`、`verify-cas`、`audit-chain`、`cindy-dispatch` 与全量冒烟测试。
