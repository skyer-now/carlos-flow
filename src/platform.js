// 宿主平台标记（审计可度量的前置）。
//
// 背景：此前审计事件基本没有平台字段（近 14 天 3790 条里 3778 条缺失），
// 于是无法回答"哪个平台拦了多少、漏了多少"，任何收益都无从核实。
// 做法：记录 MCP initialize 握手里的 clientInfo.name，审计写入时自动带上。
//
// 传递方式：写入进程级 Symbol 槽（Symbol.for('carlos-flow.platform')），
// state.js 只读该槽、不 import 本文件——state.js 必须保持自包含
// （多个测试会把它单独复制到临时目录运行）。
//
// 边界：
//   · 只保留一个清洗后的短标识（小写字母/数字/点/下划线/连字符，≤40 字符），不存其它握手内容；
//   · 环境变量 CARLOS_PLATFORM 可显式指定（优先于握手），便于测试与无握手场景；
//   · 没有任何来源时返回 null，审计不写该字段（不伪造）。

const SLOT = Symbol.for('carlos-flow.platform')

function clean(name) {
  if (typeof name !== 'string') return null
  const out = name.toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 40)
  return out || null
}

/** 记录握手里的客户端名（无有效值时不改动）。 */
export function setPlatform(name) {
  const value = clean(name)
  if (value) globalThis[SLOT] = value
}

/** 当前平台标识；未知返回 null。 */
export function getPlatform() {
  return clean(process.env.CARLOS_PLATFORM) || clean(globalThis[SLOT])
}

/** 仅供测试：清空握手记录。 */
export function resetPlatformForTest() {
  delete globalThis[SLOT]
}
