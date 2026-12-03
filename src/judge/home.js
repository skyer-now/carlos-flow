// 判定核心的目录解析（零依赖、与 state.js 的 FLOW_HOME 口径一致）。
//
// 为什么不直接 import state.js：state.js 在加载时会初始化目录、读取多项环境，
// OpenCode 插件进程需要的是一个轻量、无副作用的判定核心；
// 两边口径一致由 test/judge-core.test.mjs 的"家目录一致性"用例守着。
import os from 'node:os'
import path from 'node:path'

/** 展开路径里的 `~`（与 state.js 的 expandHome 同口径）。 */
export function expandHome(p) {
  if (typeof p !== 'string' || p === '') return p
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return p
}

/** Carlos 家目录：CARLOS_FLOW_HOME（可含 ~），默认 ~/.carlos-flow。 */
export function flowHome(env = process.env) {
  return path.normalize(expandHome(env.CARLOS_FLOW_HOME) || path.join(os.homedir(), '.carlos-flow'))
}

/** 判定核心的专属目录：<家目录>/judge。 */
export function judgeHome(env = process.env) {
  return path.join(flowHome(env), 'judge')
}

/** 把任意会话 ID 清洗成可安全用作文件名的短串。 */
export function safeId(id) {
  const s = String(id == null ? '' : id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96)
  return s || 'unknown'
}

/** 本地日期（YYYY-MM-DD），用于事件文件分片。 */
export function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
