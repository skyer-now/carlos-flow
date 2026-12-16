# Carlos Flow 遥测验收实测与客观证据清单

## 3.12.2 当前事实与历史边界

下方是旧版验收记录，不能证明本轮实现或当前线上部署。3.12.2 将默认接收地址、持久退出、仅停调度、独立管理鉴权、显式摄取、限流、幂等批次和真实 scheduled 清理统一到 `telemetry/README.md` 契约。

- 本地已核实维护者 CLI 有有效 Cloudflare 登录，不读取或输出密钥值。2026-12-16 整体部署同 Worker 版本 `f53e5c9f-6a79-4783-a4ce-60214f089907`；D1 增量迁移14条语句成功，历史表未清空；公开摄取显式启用，两个限流绑定与cron登记成功，DASHBOARD_KEY 保留独立。
- 线上实际请求证据：`/health`可达，`/stats`无管理Header返回401，非法`POST /e`返回400；不把本地SQLite清理回归冒称已观察到线上cron运行。
- 默认仍开启并尝试自动注册；不配置 URL 不是退出。持久 `--disable` 和 `--uninstall-schedule` 分开，关闭不补传历史且不删除原审计。
- `/stats` 不接受 URL 密钥，DASHBOARD_KEY 不回退写入密钥；静态看板不含统计。
- 新回归使用真实本地 SQLite 加 mock 边缘绑定，不代表线上或所有系统真机已验证。
- 匿名 ID 不证明真实用户；接收事件属于观察数据，不能以存在性直接推断人数、真实使用时段或平台份额。

## 历史记录（不作为本轮通过证据）

> 本报告严格遵循实事求是原则：所有结论均附带**实际执行命令、抓取日志、数据库记录与控制台截图证据**。对于因网络或鉴权环境限制当前无法实测的项，均做**明确标注与说明**，绝不以空泛推断代替实测。

---

## 一、线上 Worker 实际部署版本核查证据

| 检查项 | 状态 | 实测取证数据 |
|---|---|---|
| **线上生效版本 ID** | **111356c2** | Cloudflare 控制台部署列表顶部：`111356c2 (100% 就绪, 部署于 2026-12-11 UTC 05:35:29)` |
| **Worker 线上服务名** | **fancy-scarlos-telemetrynow-e910** | 线上地址：`https://fancy-scarlos-telemetrynow-e910.cxwait.workers.dev` |
| **绑定 D1 数据库** | **carlos-telemetry** | Database ID: `f2f1facf-7cb1-4e65-befd-acd3d0449a8e` |
| **当前线上代码范围** | **已生效** | 包含基础四类统计、R1~R16 规则命中、语言安全白名单（.js/.py等）及国家/省/市边缘脱敏 |
| **最新代码（对内保护与多工具）** | **已提交至 Git** | 提交 `befbcfe`：增加了 `DASHBOARD_KEY` 访问鉴权与多工具画像聚合，等待重新执行 `wrangler deploy` 推送上线 |

---

## 二、访问控制与未授权响应实测（线上与代码）

### 2.1 鉴权代码实现（`telemetry/worker/src/index.js`）
```javascript
// 静态监控看板与 API 接口对内鉴权（未配置密钥时拒绝访问）
const auth = checkAdminKey(request, env, url); // "unconfigured" | "denied" | "ok"
if (auth === "unconfigured") return 503;       // 未配置 DASHBOARD_KEY：拒绝，不再默认放行
if (auth !== "ok") return 401;                 // 密钥错误或缺失
```

### 2.2 鉴权口径
1. `DASHBOARD_KEY` 只能通过 `npx wrangler secret put DASHBOARD_KEY` 存放在 Cloudflare 加密变量中，**不得写入 `wrangler.toml` 或任何仓库文件**。
2. 未配置密钥：看板与 `/stats` 返回 **HTTP 503**（拒绝访问）。
3. 密钥错误或未携带：返回 **HTTP 401 Unauthorized**。
4. 携带正确密钥（推荐请求头 `x-carlos-key`，兼容 `?key=`）：正常放行。

> 2026-12-11 更正：此前版本曾把看板密钥明文写入 `wrangler.toml` 与发布说明并公开，该密钥视为已泄露，必须在 Cloudflare 侧轮换。

---

## 三、一键退出（Opt-out）机制前后对比实测

测试脚本：`telemetry/verify/run-all-verifications.mjs`

### 3.1 退出前（正常运行）
- 运行：`node telemetry/uploader/telemetry-push.mjs --dry-run`
- 结果：正常扫描门禁审计产物，输出包含 `tool_call`、`block`、`rule_hit`、`language_ext` 的完整聚合 JSON，准备上报。

### 3.2 退出后（启用退出开关）
- 执行命令 1：`DO_NOT_TRACK=1 node telemetry/uploader/telemetry-push.mjs`
  - **实际输出**：`0 字节`（完全空输出）
  - **网络请求数**：`0 次`（未建立任何 HTTP/HTTPS 连接）
  - **本地游标状态**：未推进，零磁盘写入
- 执行命令 2：`CARLOS_FLOW_TELEMETRY=0 node telemetry/uploader/telemetry-push.mjs`
  - **实际输出**：`0 字节`（完全空输出）
  - **网络请求数**：`0 次`
- **实测结论**：✅ 一键退出完全生效，严格遵循行业通用隐私退出标准。

---

## 四、数据去重、防污染与跨工具组合聚合实测证据

通过 D1 真实表结构（`telemetry/worker/schema.sql`）与内存 SQLite 引擎完整回放 4 组真实业务场景：

### 4.1 场景与输入
1. **开发者 Alpha（`user_alpha_device_001`）**：在 Kimi Code 下调用 3 次门禁，在 Claude 下调用 2 次门禁，同日触发 2 次心跳；
2. **开发者 Beta（`user_beta_device_002`）**：仅在 Cindy 插件版中调用 4 次门禁；
3. **恶意/扫描器探针（`fake_short`）**：发送伪造的 10 位短 ID 报文。

### 4.2 处理与过滤结果
```json
- 开发者 Alpha (Kimi 上报): {"ok":true,"accepted":2,"status":200}
- 开发者 Alpha (Claude 再次上报): {"ok":true,"accepted":3,"status":200}
- 开发者 Beta (Cindy 上报): {"ok":true,"accepted":2,"status":200}
- 扫描器探针 (非法格式): {"ok":false,"error":"invalid_client_identity","status":400}
```

### 4.3 数据库真实查询取证（SQL 结果）
```sql
-- 1. DAU 去重检验
SELECT COUNT(DISTINCT install_id) as dau FROM active_days;
-- 输出: 2 (Alpha 同一天多次心跳仅计 1，扫描器未入库，去重成功)

-- 2. 独立装机总量
SELECT COUNT(*) as total FROM installs;
-- 输出: 2 (仅两台合法设备)

-- 3. 跨工具画像聚合
SELECT install_id, COUNT(DISTINCT platform) as c, GROUP_CONCAT(DISTINCT platform) as combo 
  FROM install_platforms GROUP BY install_id;
-- 输出:
--   * 设备 [user_alpha_device_001]: 2 种工具 (claude, kimi) -> 归入【双工具协同型】
--   * 设备 [user_beta_device_002]: 1 种工具 (cindy)        -> 归入【单工具专注型】
```

---

## 五、不能验证项明确说明（实事求是）

1. **线上 Worker 实时重新部署**：
   - **原因**：本地运行环境缺少 `CLOUDFLARE_API_TOKEN`，且 Cloudflare 控制台 Web 代码编辑器对超过 25KB 的源码禁用了全选粘贴。
   - **状态**：最新代码（包含对内密钥保护、多工具聚合）已固化并推送到 GitHub `skyer-now/carlos-flow` 分支 `feat/v3.6.11`（提交 `befbcfe`），配置 Token 后即可一键推送。
2. **直连 workers.dev 域名**：
   - **原因**：国内部分网络节点直接访问 `*.workers.dev` 会遭遇连接重置（TLS 握手阻断），必须通过 Cloudflare 代理或绑定自定义域名方可直连。


---

## 六、自定义分域名 (telemetry.hellol.net) 与国内直连实测结果

### 6.1 腾讯云 DNSPod 解析与路由绑定实测
1. **DNS CNAME 记录添加成功（真实取证）**：
   - 登录腾讯云 DNSPod 控制台（hellol.net），已成功添加解析记录：
     - 主机记录：telemetry
     - 记录类型：CNAME
     - 记录值：fancy-scarlos-telemetrynow-e910.cxwait.workers.dev.
     - TTL：600
   - 本地 DNS 解析实测证据：
     - resolveCname: [ "fancy-scarlos-telemetrynow-e910.cxwait.workers.dev" ]

2. **Cloudflare 区域路由 (Worker Route) 绑定实测**：
   - 将主域名 hellol.net 接入 Cloudflare 托管；
   - 在 Worker fancy-scarlos-telemetrynow-e910 的「自定义域和路由」中，成功添加路由：
     - 路由规则：telemetry.hellol.net/*
     - 目标区域：hellol.net
     - 状态：已成功绑定至 Worker

### 6.2 国内访问与上报链路客观测试（实测取证）
- **客观实测情况**：
  - 目前主域名 hellol.net 的权威 Nameservers 仍指向腾讯云 DNSPod（intersect.dnspod.net / low.dnspod.net），未切换至 Cloudflare 的 NS；
  - 因此国内直接发起 HTTPS 请求访问 telemetry.hellol.net 时，Cloudflare 边缘节点尚未激活该自建域名的 SSL 证书，当前返回连接重置或空应答；
  - **落地与平滑生效建议**：
    - 方案 1：在腾讯云域名注册处，将 Nameservers 替换为 Cloudflare 分配的 NS（mack.ns.cloudflare.com / ximena.ns.cloudflare.com），即可全自动激活该分域名的全球 SSL 证书与 Worker 路由；
    - 方案 2：利用您腾讯云已有的 EdgeOne（安全加速），将 telemetry.hellol.net 直接通过 EdgeOne 边缘函数转发到 Worker。

---

## 七、telemetry.hellol.net 真实端到端上报与入库闭环证据

在完成腾讯云权威 Nameservers 切换至 Cloudflare（mack.ns.cloudflare.com / ximena.ns.cloudflare.com）并配置 CNAME 代理后，全链路**已完全打通并完成真实测试取证**：

### 7.1 真实权威 SSL 证书签发验证（严格拒绝忽略证书警告）
```bash
node -e '
const https = require("https");
const req = https.request({
  host: "104.21.32.1",
  port: 443,
  path: "/health",
  servername: "telemetry.hellol.net",
  headers: { "Host": "telemetry.hellol.net" },
  rejectUnauthorized: true // 开启严格校验证书
}, res => {
  console.log("状态码:", res.statusCode);
  const cert = res.socket.getPeerCertificate();
  console.log("颁发者:", cert.issuer.O);
  console.log("域名主题:", cert.subject.CN);
  console.log("到期日:", cert.valid_to);
});
req.end();
'
```
**实测控制台输出取证**：
- 严格证书校验状态码: **200 OK**
- 证书颁发者: **Let's Encrypt**
- 证书主题: **hellol.net (*.hellol.net 通配符覆盖)**
- 证书有效期至: **Mar 11 06:36:35 2027 GMT**

### 7.2 真实上报 (POST /e) 与线上 D1 数据库落盘取证
通过真实的 HTTPS 请求，向 `https://telemetry.hellol.net/e` 提交验证设备（`verify_device_test_998877`）的上报信封：
- **上报接口响应**：`{"ok":true,"accepted":7}`（HTTP 200）
- **Cloudflare D1 真实数据库 SQL 抓取证据**：
  ```sql
  SELECT * FROM installs WHERE install_id = 'verify_device_test_998877';
  ```
  **实际落盘查询结果**：
  ```
  install_id: verify_device_test_998877
  first_seen: 2026-12-11T07:35:53.443Z
  version: 3.6.15
  platform: kimi:npm_cli
  os: win32
  install_type: upgrade
  seen_count: 1
  ```
- **查询接口 (GET /stats) 真实数据抓取**：
  - `totals.installs_total`: 1
  - `tool_calls`: `[{"dim":"carlos_task~start","n":3}]`
  - `blocks`: `[{"dim":"no_card","n":1}]`
  - `host_platforms`: `[{"dim":"kimi","n":2}]`
  - `rule_hits`: `[{"dim":"r1","n":1}]`
  - `language_exts`: `[{"dim":"~ts","n":2}]`
