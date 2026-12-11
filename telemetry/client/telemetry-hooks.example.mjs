// Carlos Flow 遥测接入点示例（形态 B 备用；形态 A 不需要这些改动）
//
// 原则：
//   · 只在**已有的单一收口点**挂计数，不新开旁路，不改门禁语义；
//   · 计数函数是纯内存自增，不 await、不抛错、不碰网络；
//   · 拦截类型直接复用仓库既有口径（不新增分类），便于与审计流水对齐；
//   · 任何一处挂错都只是「少一个计数」，绝不改变放行/拦截结果（红线 1：门禁只许收紧）。
//
// 形态 A（当前采用）**不需要本文件**：遥测在独立进程里只读门禁产物，插件零改动。
// 本文件保留给「将来愿意接受插件内嵌默认关闭的联网上报」时使用。

/*
// ---------------------------------------------------------------------------
// 0) 进程级单例（新建 src/telemetry.js）
// ---------------------------------------------------------------------------
import { createTelemetry } from './telemetry-client.mjs'

export const telemetry = createTelemetry({
  env: process.env,
  version: pkgVersion,        // src/index.js 里已算好
  role: 'mcp',
})

// 启动即探测安装身份：新装 / 覆盖安装各记一次
try {
  if (telemetry.enabled) {
    const id = resolveInstallIdentity({ env: process.env, version: pkgVersion })
    if (id.isNew) telemetry.markInstall('new')
    else if (id.isUpgrade) telemetry.markInstall('upgrade')
    telemetry.schedule()      // 定时上报；定时器 unref，不会吊住进程
  }
} catch { /* 遥测初始化失败不影响 MCP 服务启动 */ }
*/

/*
// ---------------------------------------------------------------------------
// 1) 工具调用计数 —— 收口在传输层 src/mcp-stdio.mjs 的 "tools/call" 分支
//    传输层看到的是**宿主真正发起的那个**工具名，
//    因此不会出现「门面 → 内层工具」被记两次的问题。
// ---------------------------------------------------------------------------
case "tools/call": {
  const params = message.params || {};
  const name = params.name;
  const args = params.arguments ?? {};
  // 计数维度：carlos_task.start / carlos_verify.run / flow_run_verify ...
  telemetry.count('tool_call', `${name}.${args && args.action ? args.action : 'call'}`)
  ...
}

维度取值（对外工具面）：
  carlos_task.start / submit / claim / dispatch / pipeline_start / pipeline_execute
  carlos_task.add_user_msg / save_result / protocol / schema_detail
  carlos_verify.run / falsify / check_scope / trigger_check / diff_hunks
  carlos_verify.read_artifact / judge
  carlos_review.axes / submit / guard / verdict / audit
  carlos_review.advisory_axes / advisory_submit / advisory_guard
  carlos_manage.status / cancel / revert / stats / bypass / mode
legacy 面（CARLOS_FLOW_TOOL_SURFACE=legacy）：
  flow_submit_requirement / flow_claim / flow_dispatch / flow_run_verify / flow_falsify ...
*/

/*
// ---------------------------------------------------------------------------
// 2) 拦截计数 —— 收口在 src/handlers/shared.js 的 audit(...) 包装层
//    shared.js 的 audit() 是所有 handler 侧审计事件的唯一入口，
//    在这里按 kind 分类即可拿到「卡片/门禁侧」的拦截分布。
// ---------------------------------------------------------------------------

// 仓库既有口径（来自 src/judge/gate-eval.js 与 src/handlers/gate.js 的 kind）
const BLOCK_KINDS = new Set([
  // 机械门禁（判定层）
  'no_card', 'scope_violation', 'dangerous_shell', 'system_protected', 'system_tamper',
  'shell_tool_no_card', 'shell_tool_out_of_scope',
  'shell_redirect_no_card', 'shell_redirect_out_of_scope',
  'inline_script_write_no_card', 'no_path', 'invalid_path',
  // 卡片与流程侧
  'blocked', 'verdict_denied', 'claim_denied', 'new_files_boundary_violation',
  'doc_baseline_failed', 'dispatch_project_root_missing', 'dispatch_project_root_mismatch',
  'activation_gate_held', 'falsify_denied', 'verdict_overwrite', 'command_denied',
])

function audit(...args) {
  const type = args[0]
  const fields = args[2] || {}
  if (type === 'decision' && fields.kind && BLOCK_KINDS.has(fields.kind)) {
    telemetry.count('block', fields.kind)
  }
  ...
}
*/

/*
// ---------------------------------------------------------------------------
// 3) 宿主 hook 侧的拦截（另一个进程：plugins/carlos-flow-judge.js → src/judge/core.js）
//    core.js 的 nag code 与 gate-eval 的 kind 是两套口径，建议**分开统计**，
//    不要强行合并（合并会掩盖「判定层拦」与「卡片层拦」的差别）。
// ---------------------------------------------------------------------------

// src/judge/core.js 的 onToolBefore 里，nag 成立时：
telemetry.count('block', 'nag_' + nag.code)   /* 凭据写入 / 门禁状态改写 / 规模升级 / 危险命令 */

// 判定层（gate-eval.js 的 evaluateToolCall）返回 allow:false 时：
telemetry.count('block', result.kind)        // 无卡 / 越界 / 危险命令 …

// 这个进程用同一个 install.json（同一个 install_id），所以日活口径一致；
// 只需在 createTelemetry 时传 role: 'hook'，避免和 MCP 进程互相顶掉频率闸门。
*/

/*
// ---------------------------------------------------------------------------
// 4) 隐私边界（务必守住）
//    允许上报：工具名 + action、拦截 kind、版本号、宿主名、操作系统、安装 ID（随机本地生成）。
//    禁止上报：文件路径、目标内容、用户原话、verify 命令、命令输出、sessionId、用户名、仓库名。
//    原因：这些一旦进库就等于把用户代码内容送到外部服务；
//    本仓库的 sanitizeFields/redact 只保证**落盘**脱敏，不等于允许外发。
//    遥测维度必须是**枚举型短标签**（客户端只接受 [a-z0-9_~:-]{1,64}），不是自由文本。
*/
