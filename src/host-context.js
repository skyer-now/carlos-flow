// 宿主可信会话上下文（carlosContext）的唯一入口。
//
// 信任链：Cindy 主机在 tool-call 时把**宿主铸造**的 session_context 注入 main.js 的
// msg.args.session_context（上游自报的同名字段会被主机剥除重铸）；main.js 校验形状后
// 作为 JSON-RPC params.carlosContext 经宿主托管的 stdio 交给本进程。
//
// 本进程只在「由 Cindy 宿主托管启动」时才可能收到可信上下文：此时 stdin 只有宿主在写，
// 宿主会注入 globalThis.__CINDY_NODE__。直接以 stdio MCP 方式被其它客户端（OpenCode、
// Claude Code、任意脚本）启动时，params.carlosContext 完全由调用方自报，一律丢弃——
// 会话、工作目录、只读/本地等授权相关信息只能来自宿主，不能来自调用方。
//
// 另外做严格的形状校验，缺字段或类型不对就按最保守语义处理：
//   · session_id 必须是非空字符串（≤256），否则整份上下文作废；
//   · workdir_is_local 只有严格 true 才算本地；
//   · workdir_is_read_only 只有严格 false 才算可写（缺省视为只读）。

const MAX_SID = 256
const MAX_PATH = 4096

/** 当前进程是否由 Cindy 宿主托管启动（宿主注入的全局；直连 stdio 客户端无法设置它）。 */
export function isHostManagedWorker(g = globalThis) {
  const h = g.__CINDY_NODE__
  return h !== undefined && h !== null && typeof h === 'object'
}

/**
 * 把 params.carlosContext 归一为可信上下文；不可信或形状不合法时返回 undefined。
 * @param {unknown} raw
 * @param {{ hosted?: boolean }} [opts] hosted 缺省取 isHostManagedWorker()；仅测试会显式传入。
 */
export function trustedHostContext(raw, opts = {}) {
  const hosted = opts.hosted === undefined ? isHostManagedWorker() : opts.hosted === true
  if (!hosted) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const sid = raw.session_id
  if (typeof sid !== 'string' || !sid.trim() || sid.length > MAX_SID) return undefined
  const workdir = typeof raw.workdir === 'string' && raw.workdir && raw.workdir.length <= MAX_PATH ? raw.workdir : undefined
  return {
    session_id: sid,
    workdir,
    workdir_is_local: raw.workdir_is_local === true && workdir !== undefined,
    workdir_is_read_only: raw.workdir_is_read_only !== false,
  }
}
