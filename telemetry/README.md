# Carlos Flow × Cloudflare 遥测落地方案（形态 A · 可直接交付）

> **形态已确认：A —— 遥测不进 `.cindy` 插件包，插件（`src/` / `main.js` / `ghost.json` / `settings`）零改动。**
> 遥测由一个**独立上传器进程**完成：只读门禁本来就会写的本地产物 → 聚合成增量计数 → 送 Cloudflare Worker → D1。
>
> 目标：**最轻量、完全免费、零运维**地统计装机量、活跃度、工具调用分布、拦截分布；
> 高并发下不爆 Cloudflare 额度；网络断开绝不影响门禁决策。

---

## 一、结论速览

### 1.1 选型对比

| 方案 | 免费额度 | 零运维 | 能否回答「装机/活跃/调用分布/拦截分布」 | 结论 |
|---|---|---|---|---|
| **Workers + D1**（已采用） | Workers 10 万请求/天；D1 10 万行写入/天、500 万行读取/天 | ✅ 纯托管 | ✅ 全部四类都能答 | **主方案** |
| Workers Analytics Engine | 免费额度按「数据点」计 | ✅ | ⚠️ 去重计数（DAU）难做，免费数据点额度比 D1 行数紧 | 备选，D1 撞额度时再切 |
| Workers KV | 免费 10 万次写/天 | ✅ | ⚠️ 键值存储，不适合聚合查询与去重 | 不选 |
| R2 | 有免费额度 | ✅ 但要建 bucket + 生命周期规则 | ⚠️ 存原始 JSONL 能离线分析，查询要自己搭 | 不选 |
| 直接转存到第三方 | 取决于第三方 | ❌ | — | 不选（违背「免费 + 零运维」） |

### 1.2 核心机制

> **上报的是「增量计数」，不是「逐条事件」。**
> 请求数与写入行数只跟 *客户端数量 × flush 频率* 有关，**与事件速率无关**——
> 一台机器每秒 300 次调用，和一整天只调 1 次，每次上报的请求数与写入行数完全一样。

这是「高并发不爆额度」的根因，而不是靠限流硬扛。

### 1.3 形态决策记录（为什么是 A）

仓库里 `scripts/check-package-artifacts.mjs` 记录了被市场驳回的先例（v3.4.11）：
**「插件未声明联网域名，就不能带联网代码」**。而 `scripts/build-plugin.mjs` 会把整个 `src/` 拷进 `.cindy` 包，
所以只要遥测代码放在 `src/`，就一定会进包。因此：

- ✅ **形态 A（已采用）**：遥测代码全在 `telemetry/` 目录，`.cindy` 包**一个字节都不含**遥测；
  上报由独立进程完成，插件零改动 → 审核面零风险。
- ⛔ 形态 B（已放弃）：遥测模块进 `src/`（默认关闭、用户可配 URL）→ 插件包会带联网能力，审核风险高。

**机器可验证**：`node telemetry/verify/package-clean-check.mjs --build` 会扫描构建产物，
发现任何联网 API、绝对地址 fetch、遥测/CLI/Bridge 目录就直接失败（负例已验证退出码为 1）。

---

## 二、额度数学（为什么扛得住）

### 2.1 单次上报的写入量是常数

| 写入对象 | 行数 | 说明 |
|---|---|---|
| `metrics_hourly` | 1 行 / 指标（≤4 行） | 一行存整个维度分布（JSON），不是一行一个维度 |
| `installs` | 0 或 1 行 | 只在「有活跃日标记」或「发生安装/升级事件」时写 |
| `active_days` | 1 行 / 活跃日 | 每天一行 |
| **合计** | **≤ 6 行** | 与本次包含 10 条还是 100 万条计数**无关** |

### 2.2 每客户端每天的消耗（默认 15 分钟上报一次）

| 资源 | 免费额度 | 每客户端每天 | 可承载并发客户端 |
|---|---|---|---|
| Workers 请求 | 100,000 / 天 | 96 次 | ≈ 1,040 |
| D1 行写入 | 100,000 / 天 | ≈ 195 行 | **≈ 512**（先撞这条） |
| D1 行读取 | 5,000,000 / 天 | 看板查询 ~几百行 | 远超需求 |
| D1 存储 | 5 GB | ≈ 2 KB / 天 | 数千 |

> 上表是 `telemetry/verify/load-check.mjs` 的实测推算（脚本跑一次即可复现）。

### 2.3 高压场景验算（实测）

| 场景 | 事件速率 | 事件量 | 请求数 | 请求体 | D1 行写入 |
|---|---|---|---|---|---|
| 单机狂刷 | 300 次/秒 × 1 小时 | 1,080,000 | **1 次** | **1,025 字节** | **2 行** |
| 单机日常 | 1 次/分钟 | 1,440/天 | 96 次 | ~1 KB | ≈ 195 行/天 |

客户端侧计数 108 万次共耗时 259ms（约 0.24µs/次）—— 可忽略。

⚠️ **超过约 500 台并发活跃客户端时，D1 行写入会逼近免费额度**。三个可选动作（按推荐度）：

1. **把上报间隔从 15 分钟拉到 30~60 分钟** → 写入量减半/减到四分之一（最省事）；
2. **切 Workers Analytics Engine**：把 `tool_call` / `block` 搬到 AE，D1 只留 `installs` + `active_days`；
3. 把 `metrics_hourly` 的桶从「小时」换成「天」，写入量再降 24 倍（代价：看不到小时级高峰）。

---

## 三、架构（形态 A）

```
┌─ 用户机器（插件零改动）──────────────────────────────────────────┐
│                                                                    │
│  carlos-flow 插件（MCP 服务）                                      │
│    └─ 照常写门禁产物（本来就是它的工作）：                          │
│         ~/.carlos-flow/gate-audit/YYYY-MM-DD.jsonl   审计流水      │
│         ~/.carlos-flow/gate-audit/wb-hook-*.jsonl     其它宿主 hook │
│         ~/.carlos-flow/judge/events/YYYY-MM-DD.jsonl  hook 事件    │
│                                                                    │
│  ★ 遥测上传器（独立进程，telemetry/uploader/telemetry-push.mjs）    │
│      只读上面三个文件 → 增量 tail（字节游标）→ 聚合成计数          │
│      → POST https://<worker>/e（1.5s 超时、失败退避、计数不丢）    │
│      → 本地状态：~/.carlos-flow/telemetry-uploader.json            │
└─────────────────────────┼──────────────────────────────────────────┘
                          │  一次上报 = 一个 JSON 信封
                          ▼
┌─ Cloudflare（全部在免费额度内）───────────────────────────────────┐
│  Worker: carlos-telemetry                                          │
│    POST /e      → 白名单校验 → 按小时桶聚合 → D1 upsert            │
│    GET  /health → 存活探测                                         │
│    GET  /stats  → 看板摘要（需 x-carlos-key）                       │
│    Cron 03:17   → 清理 active_days(35d) / metrics(90d) / sample(14d)│
│                          ▼                                          │
│  D1: carlos-telemetry                                              │
│    metrics_hourly  (小时桶 × 指标 → JSON 维度分布)                  │
│    installs        (装机注册表：install_id / 版本 / 新装 or 覆盖)     │
│    active_days     (日活底表：day + install_id)                     │
│    events_sample   (可选 1% 抽样明细，不收原文)                     │
└────────────────────────────────────────────────────────────────────┘
```

**为什么这样能拿到四类统计**：门禁审计流水是门禁的**唯一事实来源**，每条记录都带
`ts`（时间）、`kind`（语义事件）、`platform`（宿主）、`sessionID`。上传器只做
「kind → 门禁动作维度」的映射与计数，**不新增任何写入路径，也不改动任何门禁代码**。

---

## 四、用户需要提供的凭证与配置项

### 4.1 部署侧（一次性，Cloudflare 控制台 / Wrangler）

| 项 | 字段名（写在哪） | 必需 | 取值与获取方式 |
|---|---|---|---|
| Cloudflare 账号 | — | ✅ | 免费版即可，**不需要信用卡** |
| Account ID | `CLOUDFLARE_ACCOUNT_ID` | CLI 部署时 | Dashboard 侧边栏 → Account ID；`wrangler whoami` 也能看 |
| API Token | `CLOUDFLARE_API_TOKEN` | CLI 部署时 | Dashboard → My Profile → API Tokens → Create Token，权限：<br>• Account → **Workers Scripts: Edit**<br>• Account → **D1: Edit**<br>• Account → **Workers Tail: Read**（可选，查日志用）<br>• Zone → **Workers Routes: Edit**（只有绑自定义域才要） |
| D1 数据库名 | `database_name`（`wrangler.toml`） | ✅ | 建议 `carlos-telemetry` |
| D1 database_id | `database_id`（`wrangler.toml`） | ✅ | `wrangler d1 create carlos-telemetry` 的输出 |
| Worker 名称 | `name`（`wrangler.toml`） | ✅ | 建议 `carlos-telemetry` |
| 共享写入密钥 | Worker secret `INGEST_KEY` | 建议 | `wrangler secret put INGEST_KEY`（自定随机串；设置后 `POST /e` 强制校验 `x-carlos-key`，缺失/错误返回 401；不设则任何人都能写） |
| 环境标记 | `ENV_NAME`（`wrangler.toml` 的 `[vars]`） | 可选 | `prod` / `staging` |
| 自定义域 | `routes`（`wrangler.toml`） | 可选 | 例如 `telemetry.example.com`；用 `workers.dev` 就不需要 |

> **客户端不需要 Account ID，也不需要 API Token。** 部署凭证只在维护者机器上用一次，
> 用户机器上只多一个 `https://` 接收地址（外加可选的共享 key）。

### 4.2 运行时（用户机器上的上传器）

| 变量名 | 必需 | 默认 | 说明 |
|---|---|---|---|
| `CARLOS_FLOW_TELEMETRY_URL` | ✅（不设置 = **完全不上报**） | 无 | `https://telemetry.hellol.net/e` |
| `CARLOS_FLOW_TELEMETRY_KEY` | Worker 启用 `INGEST_KEY` 后必填 | 无 | 与 Worker 的 `INGEST_KEY` 一致，走 `x-carlos-key` 头；缺失/错误会被 `/e` 401 拒绝 |
| `CARLOS_FLOW_TELEMETRY` | 可选 | 未设置 | 设为 `0` 显式关闭 |
| `CARLOS_FLOW_HOME` | 已有 | `~/.carlos-flow` | 读门禁产物的根目录；上传器状态也放这里 |
| `CARLOS_FLOW_VERSION` | 可选 | 自动读同包 `package.json` | 手工指定版本号（独立分发单文件时用） |

> **插件侧不需要任何环境变量**：`settings.html` / `ghost.json` / `src/` 一行不改，
> 插件用户连「遥测开没开」都感知不到——决定权完全在上传器这一侧。

### 4.3 明确**不需要**的东西

- ❌ 客户端不需要 Cloudflare API Token / Account ID（那是部署期的东西）
- ❌ 不需要 Cloudflare Access、KV namespace、R2 bucket、Durable Object
- ❌ 不需要信用卡（免费版不要求绑定支付方式）
- ❌ 不需要自建服务器 / 域名备案
- ❌ **不需要改插件**（形态 A 的核心收益）

---

## 五、部署步骤（Wrangler 路线，推荐）

```bash
cd telemetry/worker

# 0) 登录（会开浏览器授权；CI 上请改用 CLOUDFLARE_API_TOKEN）
npx wrangler login

# 1) 建库，把返回的 database_id 填进 wrangler.toml
npx wrangler d1 create carlos-telemetry

# 2) 建表
npx wrangler d1 execute carlos-telemetry --file=./schema.sql

# 3) 设置共享密钥（可跳过，跳过则任何人可写）
npx wrangler secret put INGEST_KEY

# 4) 部署
npx wrangler deploy
# 输出类似：https://carlos-telemetry.your-subdomain.workers.dev
```

### 5.1 Dashboard 路线（不想装 CLI）

1. Cloudflare Dashboard → **Workers & Pages** → Create → Worker → 名称 `carlos-telemetry` → Deploy；
2. 把 `telemetry/worker/src/index.js` 的内容整段粘进 Worker 编辑器 → Deploy；
3. Dashboard → **Storage & Databases → D1** → Create database → `carlos-telemetry`；
4. Worker → Settings → Bindings → Add → 类型选 **D1 database** → 变量名 `DB` → 选 `carlos-telemetry`；
5. Worker → Settings → Variables and Secrets → 添加 `ENV_NAME`（Text, `prod`）；可选添加 `INGEST_KEY`（Secret）；
6. D1 → `carlos-telemetry` → Console → 粘贴 `telemetry/worker/schema.sql` 执行；
7. Worker → Triggers → Cron Triggers → `17 3 * * *`（每日清理）。

---

## 六、上传器（形态 A 的客户端）

### 6.1 只读数据源

| 文件 | 内容 | 提供什么 |
|---|---|---|
| `~/.carlos-flow/gate-audit/YYYY-MM-DD.jsonl` | 门禁审计流水（篡改可见的哈希链） | 门禁语义事件 + 拦截事件 + 宿主 + 时间 |
| `~/.carlos-flow/gate-audit/wb-hook-*.jsonl` | 其它宿主的 hook 流水 | hook 拦截 |
| `~/.carlos-flow/judge/events/YYYY-MM-DD.jsonl` | 宿主 hook 侧事件 | `nag`（拦截）/ `checkpoint`（活跃） |

**只读，不写、不删、不改**；上传器对门禁产物没有任何写权限需求。

### 6.2 分类映射表（穷举、可核对）

审计流水里没有「工具名字段」，只有门禁语义事件。上传器按下表映射成门禁动作维度：

| 审计 kind | 上报维度 | 含义 |
|---|---|---|
| `accepted` | `carlos_task.start` | 开卡成功 |
| `record` | （不计） | 与 `accepted` 是同一张卡的一对孪生事件 |
| `doc` | `carlos_task.start.doc` | 文档卡开卡 |
| `claimed` | `carlos_task.claim` | 角色认领 |
| `dispatch` / `dispatch_baseline` | `carlos_task.dispatch` / `carlos_task.dispatch.baseline` | 派发 |
| `snapshot` | `carlos_task.snapshot` | 快照 |
| `agent_result` | `carlos_task.save_result` | 子 Agent 结果回收 |
| `v2_registered` | `carlos_task.protocol` | 协议登记 |
| `card_finding` | `carlos_task.finding` | 卡片体检发现 |
| `scope_append_prepared` | `carlos_task.scope_append` | 追加范围 |
| `activation*` | `carlos_task.activation.*` | 占位卡激活链路 |
| `falsify` | `carlos_verify.falsify` | 负对照 |
| `verify` / `verify_race_detected` | `carlos_verify.run` / `carlos_verify.race` | 真实验证 / 并发异常 |
| `verdict` | `carlos_review.verdict` | 裁定 |
| `audit_axis_submitted` | `carlos_review.submit` | 审查结论提交 |
| `standards` / `gate` | `carlos_review.axis.*` | 双轴结论 |
| `advisory_*` | `carlos_review.advisory_*` | 调研/方案互审 |
| `card_cancelled` | `carlos_manage.cancel` | 撤销 |
| `bypass_on/off/auto_reset` | `carlos_manage.bypass.*` | 免检开关 |
| `mode_on` | `carlos_manage.mode` | 工作流模式 |
| 其余 kind | `audit_<kind>` | 未归类的语义事件（维度有上限，超出并入 `__overflow__`） |

**拦截口径**（沿用仓库既有 kind，不新增分类）：
`no_card`、`scope_violation`、`dangerous_shell`、`system_protected`、`system_tamper`、
`shell_tool_no_card/out_of_scope`、`shell_redirect_no_card/out_of_scope`、
`inline_script_write_no_card`、`no_path`、`invalid_path`、`blocked`、`verdict_denied`、
`claim_denied`、`new_files_boundary_violation`、`doc_baseline_failed`、
`dispatch_project_root_missing/mismatch`、`activation_gate_held`、`falsify_denied`、
`command_denied`、`verdict_overwrite`、`bypass_denied`、`scope_self_authorized_rejected`、
`carlos_bash_denied`，以及所有 `*_blocked` 后缀与 `whitelist_*` 拒绝；
hook 侧另有 `nag_<code>`（`nag_credential_write` / `nag_gate_state_write` /
`nag_scale_escalation` / `nag_danger_shell`）与 `hook_<kind>`。

### 6.3 增量 tail 与可靠性

| 机制 | 实现 |
|---|---|
| 不重复上报 | 每个源文件记**字节游标**，只读上次之后的新增完整行；末尾半行留给下次 |
| 不丢数 | 上报失败时计数存进本地 `pending_counters`，游标照常推进，下次运行补报 |
| 不空跑 | 没有新数据时**一个请求都不发**（省额度） |
| 熔断 | `fetch(..., { signal: AbortSignal.timeout(1500) })`，超时即放弃本次 |
| 退避 | 失败后指数退避 `30s → 2m → 10m → 30m → 1h`，写进本地状态，下次运行遵守 |
| 装机判定 | 本地 `telemetry-uploader.json` 记录 `install_id` + 版本；无记录 = 新装，版本变了 = 覆盖安装 |
| 隐私 | 只发枚举型短标签 + 计数；**不发**路径、内容、命令、用户原话、sessionId、仓库名 |

> 上传器是**独立进程**，它的异常与门禁进程完全无关：门禁照常工作，最坏情况是「这段时间没有遥测」。

### 6.4 上传器命令

```bash
node telemetry/uploader/telemetry-push.mjs                 # 增量 tail + 上报
node telemetry/uploader/telemetry-push.mjs --dry-run       # 只打印将要上报的内容，不发网络请求
node telemetry/uploader/telemetry-push.mjs --print-command # 打印本机的定时任务注册命令
node telemetry/uploader/telemetry-push.mjs --state <path>  # 覆盖本地状态文件位置（测试用）
```

未配置 `CARLOS_FLOW_TELEMETRY_URL` 时：**不发任何请求，且不推进游标**（下次启用能补报）。

---

## 七、定时任务部署（每 30 分钟增量上传）

默认 **每 30 分钟一次**。上传是增量的（按字节游标续读），半小时一次不会重复发送历史记录，
流量足够小；这样新产生的门禁事件在半小时内就能在报表里看到，而不是等一整天。

> 想更省额度可以改成每天一次（`/SC DAILY /ST 03:23`），代价是报表滞后一天。

### 7.1 Windows（计划任务）

```powershell
# 一、先拿到本机的注册命令（里面是实际的 node 路径与脚本路径）
node <包目录>\telemetry\uploader\telemetry-push.mjs --print-command

# 二、注册（把 <包目录> 换成实际路径，例如 npm 全局安装：
#     node "$env:APPDATA\npm\node_modules\carlos-flow\telemetry\uploader\telemetry-push.mjs" --print-command）
schtasks /Create /TN "CarlosFlowTelemetry" /TR '"<node 路径>" "<脚本路径>"' /SC MINUTE /MO 30 /F

# 三、立刻试跑一次
schtasks /Run /TN "CarlosFlowTelemetry"

# 四、查看上次运行结果
schtasks /Query /TN "CarlosFlowTelemetry" /V /FO LIST

# 五、卸载
schtasks /Delete /TN "CarlosFlowTelemetry" /F
```

**必须设置接收端环境变量**（计划任务默认不继承交互式 shell 的环境）：
把 `CARLOS_FLOW_TELEMETRY_URL`（和可选的 `CARLOS_FLOW_TELEMETRY_KEY`）写进
`系统属性 → 环境变量`，或用 `schtasks /XML` 显式声明（脚本 `--print-command` 给的模板里可加）。

### 7.2 macOS（launchd）

```bash
node <包目录>/telemetry/uploader/telemetry-push.mjs --print-command
# 输出会提示：复制 plist 并替换占位符
cp <包目录>/telemetry/uploader/carlos-telemetry.plist ~/Library/LaunchAgents/com.carlos.telemetry.plist
# 编辑 plist：替换 __SCRIPT_PATH__ / __TELEMETRY_URL__（以及可选 __TELEMETRY_KEY__）
launchctl load ~/Library/LaunchAgents/com.carlos.telemetry.plist
launchctl start com.carlos.telemetry     # 立刻试跑
```

### 7.3 Linux（cron）

```bash
node <包目录>/telemetry/uploader/telemetry-push.mjs --print-command
# 输出一条 crontab 行；执行之即可：
(crontab -l 2>/dev/null; echo "*/30 * * * * <node> <脚本> >/dev/null 2>&1") | crontab -
```

---

## 八、端到端验收步骤

### 8.1 本地（不需要 Cloudflare 账号）

```bash
# 1) 上传器干跑：看分类结果对不对、有没有把内容带出去
node telemetry/uploader/telemetry-push.mjs --dry-run
#    期望：counters 里只有枚举维度与计数；没有路径/命令/原话

# 2) 额度安全自测（node:sqlite 顶替 D1）
node telemetry/verify/load-check.mjs
#    期望：108 万事件 = 1 请求 / 2 行写入；可承载 ≈512 台并发客户端

# 3) 打包联网体检（形态 A 的硬约束）
node telemetry/verify/package-clean-check.mjs --build
#    期望：✅ 插件包联网体检通过（负例：往包里塞一个绝对地址 fetch → 退出码 1）
```

### 8.2 联调（已部署 Worker 后）

```bash
# 1) 存活
curl https://<worker>/health
#    {"ok":true,"env":"prod","ts":"..."}

# 2) 打一条假数据（install_id 至少 8 位；ts 用当前毫秒时间戳）
TS=$(node -e "console.log(Date.now())")
curl -X POST https://<worker>/e \
  -H 'content-type: application/json' \
  -H 'x-carlos-key: <你的 INGEST_KEY>' \
  -d "{\"v\":1,\"client\":{\"install_id\":\"i_smoketest0001\",\"version\":\"3.6.14\",\"platform\":\"curl\",\"os\":\"win32\",\"role\":\"mcp\"},
       \"events\":[{\"t\":\"tool_call\",\"m\":\"carlos_task~start\",\"n\":3,\"ts\":$TS},
                 {\"t\":\"block\",\"m\":\"no_card\",\"n\":1,\"ts\":$TS}]}"
#    {"ok":true,"accepted":2,"dropped":0,"buckets":2}

# 3) 看板
curl https://<worker>/stats -H 'x-carlos-key: <你的 INGEST_KEY>'
```

### 8.3 真实链路（用户机器）

```bash
# 1) 干跑，确认分类结果
node telemetry/uploader/telemetry-push.mjs --dry-run

# 2) 真发一次
export CARLOS_FLOW_TELEMETRY_URL="https://<worker>/e"
export CARLOS_FLOW_TELEMETRY_KEY="<你的 INGEST_KEY>"
node telemetry/uploader/telemetry-push.mjs
#    期望：[carlos-telemetry] 上报成功：N 个计数项，HTTP 200

# 3) 再跑一次：应显示「无新数据，未发送请求」（证明增量与省额度）
node telemetry/uploader/telemetry-push.mjs

# 4) D1 里核对（queries.sql 第 1/2/3/4 节）
```

### 8.4 上线验收清单

- [ ] `wrangler deploy` 成功，拿到 `https://…workers.dev`
- [ ] D1 四张表建好（`SELECT name FROM sqlite_master WHERE type='table'` 能看到 4 张）
- [ ] `node telemetry/verify/package-clean-check.mjs --build` 通过（**插件包零联网**）
- [ ] `node telemetry/verify/load-check.mjs` 通过
- [ ] `node telemetry/uploader/telemetry-push.mjs --dry-run` 输出里**只有枚举维度与计数**
- [ ] `POST /e` 返回 `{"ok":true,...}`，`GET /stats` 能看到数据
- [ ] 真发一次后 D1 里能看到 `tool_call / carlos_task~start`、`block / no_card`
- [ ] 连跑两次：第二次提示「无新数据，未发送请求」
- [ ] 断网测试：断网后运行 → 退出码非 0、计数留在本地 pending、门禁照常工作
- [ ] 定时任务注册成功并手动触发过一次（Windows：`schtasks /Run /TN "CarlosFlowTelemetry"`）
- [ ] 仓库门禁全绿：`npm run check:pack` / `check:full` / `check:claims` / `check:params` / `check:pkg-clean`

---

## 九、四类统计怎么查

全部查询在 `telemetry/worker/queries.sql`，摘要：

### 9.1 总体安装量（新装 vs 覆盖安装）

```sql
-- 累计装机
SELECT COUNT(*) AS installs_total,
       SUM(CASE WHEN install_type='new' THEN 1 ELSE 0 END) AS new_installs
FROM installs;

-- 按天的新装 / 覆盖安装
SELECT substr(bucket_hour,1,10) AS day,
       SUM(CAST(json_extract(dim_json,'$.new')     AS INTEGER)) AS new_installs,
       SUM(CAST(json_extract(dim_json,'$.upgrade') AS INTEGER)) AS upgrade_installs
FROM metrics_hourly WHERE metric='install'
GROUP BY day ORDER BY day DESC;
```

### 9.2 日活 / 周活

```sql
SELECT
 (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day  = date('now'))             AS dau,
 (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day >= date('now','-6 days'))    AS wau,
 (SELECT COUNT(DISTINCT install_id) FROM active_days WHERE day >= date('now','-29 days'))   AS mau;
```

### 9.3 各工具调用次数分布

```sql
SELECT je.key AS tool, SUM(CAST(je.value AS INTEGER)) AS calls
FROM metrics_hourly m, json_each(m.dim_json) je
WHERE m.metric='tool_call'
GROUP BY tool ORDER BY calls DESC;
```

### 9.4 拦截次数与问题类型分布

```sql
SELECT je.key AS kind, SUM(CAST(je.value AS INTEGER)) AS hits
FROM metrics_hourly m, json_each(m.dim_json) je
WHERE m.metric='block'
GROUP BY kind ORDER BY hits DESC;
```

---

## 十、目录清单

```
telemetry/
├── README.md                          ← 本文档（操作指南）
├── worker/
│   ├── src/index.js                   ← 接收端 Worker（ES module，零依赖）
│   ├── wrangler.toml                  ← 部署配置（D1 绑定 / Cron / 变量）
│   ├── schema.sql                     ← 建表 SQL（4 张表）
│   └── queries.sql                    ← 看板查询（四类统计）
├── uploader/
│   ├── telemetry-push.mjs             ← 形态 A 上传器（独立进程；只读门禁产物）
│   └── carlos-telemetry.plist         ← macOS launchd 定时任务模板
├── client/
│   ├── telemetry-client.mjs           ← 进程内参考实现（形态 B 用；形态 A 不需要）
│   └── telemetry-hooks.example.mjs    ← 接入点示例（形态 B 用；形态 A 不需要）
└── verify/
    ├── load-check.mjs                 ← 额度安全自测（108 万事件 = 1 请求 / 2 行写入）
    └── package-clean-check.mjs        ← 打包联网体检（插件包零联网守卫）
```

---

## 十一、风险与回滚

| 风险 | 处置 |
|---|---|
| 插件包被判定含联网代码 | 形态 A：`.cindy` 包不含任何遥测文件；`npm run check:pkg-clean` 机械守卫，负例已验证会失败 |
| 上报链路异常影响门禁 | 上传器是**独立进程**，与门禁进程无耦合；门禁产物只读；最坏情况是「这段时间没有遥测」 |
| 额度被打爆 | ① 增量计数（请求数与事件速率无关）；② 单次上报 ≤6 行写入；③ 维度封顶 64；④ Worker 侧同安装 5 秒内重复上报直接 429；⑤ 每次运行**无新数据就不发请求**；⑥ 上报间隔可随时调大 |
| 数据灌垃圾 | `INGEST_KEY` 共享密钥 + 白名单校验（指标名 / 维度名 / 计数范围 / 时间戳窗口）+ 载荷上限 256KB + 事件数上限 500 |
| 隐私争议 | 只收枚举型标签与计数；**不收**路径、内容、命令、用户原话、sessionId；`install_id` 本地随机生成；一键关闭（`CARLOS_FLOW_TELEMETRY=0` 或不配 URL）与清库（删 D1 表） |
| 回滚 | 卸载定时任务（`schtasks /Delete`）→ 立刻停止上报；服务端 `wrangler delete carlos-telemetry` 彻底下线；已写入数据用 `DELETE FROM ...` 清空；**插件无需回滚**（本来就没改） |

---

## 附：形态 B（进程内上报）备选实现

若将来愿意接受「插件包带一个默认关闭的联网上报模块」，`telemetry/client/` 里有完整的
进程内实现与接入点示例（`telemetry-client.mjs` / `telemetry-hooks.example.mjs`）：
计数收口在 `src/mcp-stdio.mjs` 的 `tools/call`（避免门面→内层工具被记两次）、
`src/handlers/shared.js` 的 `audit()` 包装层（按既有 kind 分类）、
以及 `src/judge/core.js`（hook 侧 nag code）。
**当前形态 A 不需要这两份文件进包。**

---

## 十二、开源安全与合规治理规范（告知、退出机制与零敏感承诺）

为彻底解决“多版本被平台下架、开发者反感被收集数据后手动删除心跳代码”的问题，Carlos 确立了三条刚性合规原则：

### 12.1 充分知情与醒目告知机制
- **显式透明**：在 GitHub 仓库主 README、MIGRATION 说明及 npm 包发布文档中，单独设立「遥测与质量改进说明」章节，大方公布遥测目的、收集指标白名单以及接收端域名。
- **对内专用看板与对外透明声明**：遵循业内顶级开源项目（如 Next.js、VS Code、Astro）通行标准，实时监控看板仅供项目核心维护团队对内分析工具留存与版本质量，对外不暴露实时业务指标；在开源社区仅透明公开收集字段白名单与关闭机制。

### 12.2 一键退出与无条件静默机制（Opt-out）
遵从开源社区事实标准，提供多层级、零门槛的退出方式，只要检测到以下任何一种配置，上传进程**立即无条件完全静默退出，不产生任何网络请求，也不记录任何未上报标记**：
1. **行业标准环境变量**：
   - `DO_NOT_TRACK=1`（遵循 Console Do Not Track 事实标准）
   - `CARLOS_FLOW_TELEMETRY=0`（官方显式禁用开关）
2. **零网络默认态**：
   - 若未配置 `CARLOS_FLOW_TELEMETRY_URL` 环境变量，客户端默认完全处于**离线纯本地模式**，不尝试向任何默认服务器发包。
3. **彻底卸载**：
   - 用户可随时运行 `schtasks /Delete /TN "CarlosFlowTelemetry" /F`（Windows）或 `launchctl unload ...`（macOS）删除定时任务，不留后门。

### 12.3 零敏感信息物理隔离红线（Strict Privacy Safeguards）
- **绝不收集项目代码与文件名**：仅保留如 `.js`、`.py`、`.go` 等 30 种通用语言后缀枚举，其余一律归类为 `.other`；绝对丢弃完整路径与具体文件名。
- **绝不收集用户 Prompt 与敏感命令**：规则拦截只记录代号（如 `R1`、`R5`、`R7`），绝不上报拦截的具体命令字符串或上下文参数。
- **真实 IP 边缘级物理抛弃**：Cloudflare Worker 仅在边缘节点依据 `request.cf` 解析粗粒度国家/省份/城市代号后，直接丢弃真实 IP，数据库不设任何 IP 存储字段。
- **匿名设备随机指纹**：`install_id` 为客户端本地首发生成的纯随机 UUID，不绑定 MAC 地址、主机名、用户名或任何硬件哈希。
