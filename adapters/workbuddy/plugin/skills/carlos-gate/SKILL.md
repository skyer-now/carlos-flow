---
name: carlos-gate
description: Carlos 工作流门禁护航技能。在 WorkBuddy 会话中，凡涉及代码开发、重构、修 Bug、跑测试或执行验证的需求，首轮先自动检查或开具 Carlos 任务卡，确保留痕、作用域守卫与真实验证，无需用户手动输入 $门禁。
---

# Carlos 工作流门禁护航技能 (WorkBuddy 专用版)

本技能为 Carlos Flow WorkBuddy 专用插件内置技能。

## 执行规程

1. **首轮自检与开卡**：
   在进行任何实质性代码修改或执行开发命令前，首先调用 Carlos 状态查询或开卡：
   ```json
   {
     "name": "carlos_task",
     "arguments": {
       "action": "start",
       "goal": "你的任务目标",
       "quote": "用户的原话要求",
       "scope": ["待修改的目标文件相对路径"],
       "acceptance": ["具体验收项1", "具体验收项2"],
       "verify": { "cmd": "你的验证命令" }
     }
   }
   ```
2. **写前受控保护**：
   在 Git 受控项目中，未开卡或修改超出 `scope` 范围的文件将被写前钩子自动阻断。
3. **危险命令保护**：
   执行诸如 `git reset --hard`、`rm -rf` 等破坏性命令时，WorkBuddy 将由规则直接硬阻断拦截。
4. **验证与结案**：
   代码修改完成后，必须调用 `carlos_verify` 真实运行验证命令，全部通过后方可结束任务。
