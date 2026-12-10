# Carlos Flow v3.6.14 发布说明

本版本面向 OpenCode 用户，修好安装入口、补上原生安全兜底，并把门禁判定与自动触发挪到更稳的宿主通道上。功能行为与 v3.6.13 一致，不引入新的确认卡片或弹窗。

## 一、OpenCode 安装入口修好了

- `carlos-flow init --target opencode` 现在写的是 OpenCode 真正读取的 `~/.config/opencode/opencode.json`，不再往 `plugin/` 子目录写一份不生效的配置。
- 安装时会先备份原文件，只做增量合并：你已有的 provider、permission、其它 MCP 服务都原样保留。
- 同时把门禁插件 `carlos-flow-judge.js` 与自动触发插件 `carlos-flow-trigger.js` 复制到 `~/.config/opencode/plugins/`，并写一份 `carlos-flow.installed.json` 版本标记，升级时可直接核对。
- `init --all` 只在本来就存在 `~/.config/opencode` 目录时才动 OpenCode，不替没安装的宿主创建目录。

## 二、插件失效时不再完全裸奔

- 新增一组原生 `ask` 兜底规则：凭证文件（`.env` 等）、`git push --force` / `-f`、`git reset --hard`、`git clean`。
- 插件正常工作时，由门禁插件直接改判，不弹窗；只有当插件没加载或被升级弄坏时，才会回落到 OpenCode 自己的确认提示。
- 只补缺失的规则，不覆盖你已有的 permission 设置，也不放宽任何现有规则。

## 三、门禁判定走原生权限通道

- 门禁插件优先注册 OpenCode 的 `permission.evaluate`，拒绝通过原生通道返回，错误信息更干净，模型能直接读懂并自行修正。
- 旧版本没有这个通道时，自动回退到原来的抛错拦截，行为不变。
- 你回复确认码之后的原样重试，会被判定为「已确认放行」，不会再触发第二次原生确认。

## 四、自动触发不再每条消息冷启进程

- 触发插件改为在 OpenCode 进程内直接调用 `flow_trigger_check`，不再为每条用户消息启动一个 node 进程。
- 进程内加载失败时自动回退到原来的 stdio 调用，触发行为与之前一致。

## 五、其它

- 补上 MCP 的 `resources/templates/list` 空应答，OpenCode 日志里不再每个会话刷一条 `Method not found`。
- 新增安装、协议、权限出口三组回归用例；`npm run test:all` 全绿，OpenCode 2.4.2 实机回归通过。