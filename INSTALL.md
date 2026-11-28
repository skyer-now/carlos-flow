# Carlos Flow 安装与适配分级

## 准备条件

- 需要 **Node.js >=22**，与 `package.json` 的运行时要求保持一致。
- 当前仅声明 Windows 支持；macOS/Linux 验证暂停。通用路径实现不等于这些系统已经验收，参见 `docs/PORTABILITY.md`。
- 使用完整安装包，确保 `client/carlos.js` 与 `src/index.js` 存在。不把只复制某个脚本称为完整安装。

## 三种状态不要混淆

| 状态 | 能说明什么 | 不能说明什么 |
| --- | --- | --- |
| 通用导出 | 生成标准 MCP stdio 配置 | 不代表宿主已经加载、连接或执行成功 |
| 配置合并 | 在明确的严格 JSON 容器中加入条目 | 不代表任意平台原生 schema 都适用 |
| 真实宿主验收 | 在指定版本宿主中完成加载、握手、工具调用并保留回执 | 不能推导其他客户端、版本或操作系统也已验证 |

未完成逐一验收的平台，不宣称完全支持。初始化隔离测试与文档静态检查也不能替代宿主验收。

## 通用 stdio 配置

安装包后，初始化入口如下：

```text
carlos-flow init --target generic
```

在当前项目输出 `carlos-mcp.json`。配置中的 `command` 是执行初始化所用的 Node 绝对路径，即 `process.execPath`；`args` 直接指向安装包内 `src/index.js` 的绝对路径。不要把 CLI 工具调用参数附加到这个服务入口。

**标准 MCP stdio 不经过 Bridge，不需要准备 Bridge Token，也不要求客户端在 MCP 请求中附带 `_token`。** Bridge 是快速客户端的另一条内部连接路线，不是宿主通用 stdio 服务入口。`init` 不启动 Bridge、不生成令牌、不写全局宿主配置。

将导出的条目按照宿主当前官方文档导入；不要把本文的通用容器当成宿主原生 schema 的保证。尤其不能把 JSON 配置原样写入 TOML、YAML 或 JSONC。

## 显式文件合并与别名

```text
carlos-flow init --target custom-file --file ./host.json --container mcpServers
carlos-flow init --target custom-path --path ./host.json --container servers
```

- `custom-file` / `custom-path` 与 `--file` / `--path` 为等价别名。
- 必须显式指定已知容器 `mcpServers` 或 `servers`；保留其他配置键，不互相转换容器。
- 已有 `carlos-flow` 条目不覆盖；幂等调用保留原字节。
- 仅接受 `.json` 与严格 JSON 对象。坏 JSON、JSONC、注释、尾逗号、非对象根或容器、未知容器都拒绝并报告“初始化拒绝”，原文件字节保持不变。
- 校验目标及整条父目录链，拒绝符号链接和 Windows junction；原始路径中的“链接/..”也不能绕过校验。
- 写入采用同目录独占锁、随机临时文件、刷盘、文件与父目录身份重检及原子 rename；本工具的并发写入发生冲突时拒绝。目录身份改变后停止沿新路径清理，可能保留旧目录中的现场临时文件。
- **安全边界**：Node 的跨平台路径 API 不能提供目录句柄绑定的原子条件 rename；同权限恶意进程在最后检查与 rename 之间抢换目录的窗口不能被声称彻底消除。只在本人控制的目录执行，不用于不可信共享目录。

## 自动识别和规则文件

`init --all` 只尝试已有可靠标记，目前仅已有 `.cursor` 普通目录；无标记只做通用导出。不会凭空创建其他宿主目录。遇到链接标记或不安全配置拒绝操作。

`AGENTS.md` 与 `AI-DEV-CONSTRAINTS.md` 只在不存在时生成，不覆盖用户已有文件。它们只是提示，不保证所有宿主自动读取，更不能替代真实门禁。

## 平台支持边界声明

- **已确认支持并经实测验收的平台**：**Cindy** 与 **OpenCode**。
- **其余客户端与编辑器**（如 Cursor、VS Code、Claude Desktop、Claude Code、Kimi Code、WorkBuddy、Codex CLI、Trae、Qoder 等）：
  - **当前未做逐一原生适配与生命周期实测**；
  - **坚决不下发任何假定原生支持的定制插件或侵入式脚本**；
  - 如需接入，请使用标准 MCP 通用导出（`init --target generic`）或显式合并（`init --target custom-file`），由宿主原生作为标准 Stdio MCP Server 加载运行；
  - 在未完成真实端到端测试并保留可信回执前，一律不宣称原生兼容。

官方参考（规范/产品说明，不是本项目实测凭据）：

- [MCP stdio](https://modelcontextprotocol.io/specification/latest/basic/transports)
- [Claude Desktop](https://modelcontextprotocol.io/quickstart/user)
- [Claude Code](https://code.claude.com/docs/en/mcp)
- [OpenCode](https://opencode.ai/docs/mcp-servers/)
- [Qoder](https://docs.qoder.com/)
- [通义灵码](https://help.aliyun.com/zh/lingma/)

## 验证与故障回执

交付验收应分别保存初始化隔离测试、静态检查和真实宿主加载/握手/工具调用回执。配置生成或 JSON 解析成功不能代替服务就绪。本文不预置耗时、工具数或“兼容性通过”样例，避免把示例冒充执行结果。

出现“初始化拒绝”时先保留原配置和错误回执；检查是否缺少显式容器、容器类型错误、JSONC 或链接路径。确认修改目标后再操作，不能靠去注释、改扩展名或覆盖旧配置绕过拒绝。测试未执行或链接创建受宿主限制而跳过时，均应标为“未验证”。
