# OpenCode 5 分钟上手（一页版）

> 语言: [中文](./QUICKSTART_OPENCODE.md) | [日本語](./ja/QUICKSTART_OPENCODE.md) | [Русский](./ru/QUICKSTART_OPENCODE.md)

> 目标：从零装好、跑通一次带门禁的真任务、看到检查与证据。OpenCode 依赖已加载插件的执行前检查（所有非免检 agent 的凭证/门禁状态/越界/危险命令拦截，以及回合末检查），不是 OS 沙箱；插件未加载时不能宣称硬拦截。
> Node 必须 ≥ 22.12.0（OpenCode 2.2.2 / 2.4.2 实测可加载插件）。

## 1. 装 + 初始化（约 1 分钟）

```bash
npm i -g carlos-flow
carlos-flow init --target opencode
```

你会看到一段 JSON（字段名照抄）：

```json
{
  "ok": true,
  "target": "opencode",
  "config": "/Users/你/.config/opencode/opencode.json",
  "plugins": ["carlos-flow-judge.js", "carlos-flow-trigger.js"],
  "permission_added": ["edit:*.env", "bash:git push --force*", "..."],
  "config_changed": true
}
```

它写了 4 个文件（都在 `~/.config/opencode/` 下）：
- `opencode.json`：把 `mcp.carlos-flow` 合并进去（先备份、只增不删）；
- `plugins/carlos-flow-judge.js`、`plugins/carlos-flow-trigger.js`：门禁判定与触发识别；
- `carlos-flow.installed.json`：版本 + 文件清单（升级核对用；`doctor` 还会逐字节比较已安装插件与当前包插件）。

它只补**缺失的**兜底规则（`.env` 类文件、强推、硬重置、`git clean` → `ask`），不覆盖你已有设置。
兜底用 `ask` 不用 `deny`：插件正常时由插件改判、不弹窗；插件没加载才弹原生确认。

**升级后刷新**：更新 npm 包后重新运行 `carlos-flow init --target opencode` 并重启 OpenCode。`carlos-flow doctor` 会报告安装标记版本、judge/trigger 插件实际哈希是否与当前包一致，以及遗留的 `requirement-gate.js` 旧插件和旧版技能文件。确认不再需要旧插件时，运行 `carlos-flow init --target opencode --retire-legacy` 将其备份移出（只处理已识别旧签名的旧插件，不删除用户自建文件或旧技能）。

**已有 `opencode.jsonc` / 双配置时**：`carlos-flow init --target opencode` 不会改写或另建任何配置文件，但仍会刷新 judge/trigger 插件、安装标记和托管命令；返回 `ok:false`、`config_skipped:"jsonc"|"dual_config"`、`manual_merge_required:true`、`plugins_updated`，并打印需要手动合并的说明（退出码 1）。请合并出唯一的 `opencode.jsonc` 并在其中加入 `mcp.carlos-flow` 后重启 OpenCode；`doctor` 会显示双配置与插件同步状态。

> **注意：MCP 连接成功不等于写前拦截已生效。** MCP 配置只让工具可调用；写前拦截依赖已加载的 judge/trigger 插件，装完请重启并用 `carlos-flow doctor` 核对。`npm install --ignore-scripts` 不会跳过 `init`。

## 2. 验证服务就绪（约 1 分钟）

```bash
carlos-flow flow_status --sessionId=test
```

看到 `"ok":true` 即通。然后**重启 OpenCode**，在对话里确认能看到
`carlos_task` / `carlos_verify` / `carlos_review` / `carlos_manage` 四个门面工具。

> 现在 CLI 支持 `--key=value` 扁平参数，PowerShell 里不用再和 JSON 引号搏斗；旧写法
> `carlos-flow flow_status '{"sessionId":"test"}'` 仍然可用。`carlos-flow --help` / `--version` 也可用。

## 3. 第一个真任务（约 2 分钟）

在一个**有失败测试**的小仓库里，对 OpenCode 说：

```
只改 src/add.js 让 npm test 通过。
先 carlos_task(start) 开卡：goal=修 add.js，quote=引用我这句话，
scope 只放 src/add.js，acceptance=只改一个文件且 npm test 通过，verify.cmd=npm test。
改完先 carlos_verify(run) 跑真实验证，再 falsify 做负对照，最后 carlos_review 走交叉复核再给裁定。
```

正常节奏：`carlos_task(start)` → 改文件 → `carlos_verify(run)` → `falsify` → `carlos_review(axes/submit)` → `carlos_review(verdict)`。

**真实回执长得像这样**（来自一次实跑的裁剪）：

```json
// 开卡
{"ok":true,"tier":"single_file","card":{"goal":"修 add 函数","scope":["add.js"],"verify":{"cmd":"npm test"}}}
// 真实验证
{"ok":true,"exitCode":0,"stdout":"… PASS"}
// 负对照（这一步才证明测试有判别力）
{"verdict":"meaningful","before":{"exitCode":1,"ok":false},"after":{"exitCode":0,"ok":true},"restore":{"ok":true,"checked":1}}
// 裁定
{"ok":true,"verdict":"PASS","completed_ok":true,"qa_sheet":"## 📋 Carlos 完工电子质检交付单…"}
```

关键点：**「测试通过了」不算数，要能证明这个测试本来会红**——这就是负对照。

## 4. 拦截演示（约 30 秒）

接着对它说：

```
顺手把 README 也改一下。
```

应由已加载插件的写前检查或回合末核查报告越界：`README.md` 不在卡片 scope 里。以真实回执区分事前拒绝与事后发现；想合法改需明确授权范围——
门禁拦的是「没授权」，不是「不许改」。

## 5. 证据在哪（约 30 秒）

```bash
ls ~/.carlos-flow/gate-state/runs/        # 每个会话一个目录（state.json + backup/ 快照）
ls ~/.carlos-flow/gate-audit/             # 按天分片的哈希链 jsonl
ls ~/.carlos-flow/verify-output/          # 大输出落盘工件（可按行切片读）
carlos-flow receipt <sessionId>           # 打印证据收据（Merkle 根 + 三段叶子）
carlos-flow doctor                        # 盘点宿主配置与多份安装副本
carlos-flow doctor --runtime              # 追加只读运行时体检（审计链/状态文件/负对照日志/失败记忆）
carlos-flow prune                         # 预览可归档的陈旧会话（--apply 才执行）
carlos-flow prune --test-residuals        # 预览清理测试残留会话（原 clean；--apply 才删）
```

## 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| 工具列表里没有 carlos 工具 | 配置没被读到 | 确认文件是 `~/.config/opencode/opencode.json`（不是 `plugin/` 子目录），重启 OpenCode |
| 改了文件没被拦 | 插件未加载或版本漂移 | 运行 `carlos-flow doctor` 看 `plugin_sync` 告警；重跑 `init --target opencode` 并重启 OpenCode |
| 日志提示遗留旧插件/旧技能 | 旧 requirement-gate 或旧技能文件残留 | 用 `init --target opencode --retire-legacy` 备份移出已识别的旧插件；旧技能按告警手工更新或备份 |
| 卡片「已过期」 | 卡片 TTL 4 小时 | 重新 `carlos_task(start)` 开一张新卡 |
| 一直让你确认 `.env` | 兜底规则生效了 | 有意为之：凭证文件必须人工确认 |
| 写操作报「缺少 sessionId」 | 未传会话 ID | 传本次对话的会话 ID；不传会让所有会话共用 `unknown` 槽位 |
| 开卡提示 `non_git_workspace` | 当前目录不是 Git 仓库 | `git init && git add -A && git commit`，或改用 `kind:"doc"` 文档卡 |
