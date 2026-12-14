// unverifiable.js —— 「验收项无法机器验证」的显式记账。
//
// 背景：任务卡上的 acceptance 是文字验收项，有些天然无法用一条命令证明
// （例如「文案语气符合品牌调性」「交互在真机上不卡顿」）。过去这类项要么被
// 悄悄忽略、要么被含糊的「看起来没问题」蒙过去 —— 两种都不如实。
//
// 现在的规则：
//   · 只允许审查角色在记 PASS 时**逐项**声明，且必须写明原因；
//   · 声明的项必须是卡上真实存在的验收项（不能凭空造，也不能拿它替换失败的项）；
//   · 只有**开卡时通过 unverifiableAcceptance 明确标记为无法机器验证**的验收项才允许声明
//     （不能事后把普通可验证项标成无法验证来记账）；
//   · 声明**不放宽任何门禁**：验证、负对照、双轴审查照旧必须齐备；
//   · 声明会被记进状态与审计，并出现在交付单的独立小节里，明确标注「未机器验证」。
//
// 这样「无法验证」就变成一个可追溯的记录，而不是一句口头保证。

export const UNVERIFIABLE_MAX_ITEMS = 20
export const UNVERIFIABLE_ITEM_MAX = 200
export const UNVERIFIABLE_REASON_MAX = 300
export const UNVERIFIABLE_TOTAL_BYTES = 4096

const asText = (v) => (typeof v === 'string' ? v.trim() : '')

/**
 * 归一化并校验声明列表。
 * @param {unknown} raw 调用方传入的 unverifiable
 * @param {string[]} acceptance 卡上的验收项
 * @param {string[]} allowedUnverifiable 开卡时显式标记为「无法机器验证」的验收项白名单
 * @returns {null | Array<{item: string, reason: string}>} null 表示未声明
 * @throws {Error} 任何不合规都抛错（fail-closed，不做静默丢弃）
 */
export function normalizeUnverifiable(raw, acceptance, allowedUnverifiable = []) {
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw)) throw new Error('unverifiable 必须是数组：[{ item, reason }]')
  if (raw.length === 0) return null
  if (raw.length > UNVERIFIABLE_MAX_ITEMS) {
    throw new Error(`unverifiable 最多 ${UNVERIFIABLE_MAX_ITEMS} 项，收到 ${raw.length} 项`)
  }

  const items = Array.isArray(acceptance) ? acceptance.map(asText).filter(Boolean) : []
  const allowedItems = Array.isArray(allowedUnverifiable)
    ? allowedUnverifiable.map(asText).filter(Boolean)
    : []
  const seen = new Set()
  const out = []
  let bytes = 0

  for (const [index, entry] of raw.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`unverifiable[${index}] 必须是对象 { item, reason }`)
    }
    const item = asText(entry.item)
    const reason = asText(entry.reason)
    if (!item) throw new Error(`unverifiable[${index}] 缺少 item（必须是卡上的验收项原文）`)
    if (!reason) throw new Error(`unverifiable[${index}] 缺少 reason（必须说明为什么无法机器验证）`)
    if (item.length > UNVERIFIABLE_ITEM_MAX) {
      throw new Error(`unverifiable[${index}] 的 item 超过 ${UNVERIFIABLE_ITEM_MAX} 字`)
    }
    if (reason.length > UNVERIFIABLE_REASON_MAX) {
      throw new Error(`unverifiable[${index}] 的 reason 超过 ${UNVERIFIABLE_REASON_MAX} 字`)
    }
    // 必须是卡上真实存在的验收项：既防止凭空造项，也防止拿它顶替失败项。
    if (!items.includes(item)) {
      const hint = items.length ? `卡上的验收项：${items.map((s) => `「${s}」`).join('、')}` : '当前卡没有验收项'
      throw new Error(`unverifiable[${index}] 的 item 不是卡上的验收项：${item}；${hint}`)
    }
    if (!allowedItems.includes(item)) {
      throw new Error(
        `unverifiable[${index}] 的 item 未在开卡时标记为无法机器验证：${item}；` +
          '请在提交任务卡时通过 unverifiableAcceptance 显式声明该验收项（不能把普通可验证项事后标成无法验证）',
      )
    }
    if (seen.has(item)) throw new Error(`unverifiable 重复声明了同一验收项：${item}`)
    seen.add(item)

    bytes += Buffer.byteLength(item, 'utf8') + Buffer.byteLength(reason, 'utf8')
    if (bytes > UNVERIFIABLE_TOTAL_BYTES) {
      throw new Error(`unverifiable 总长度超过 ${UNVERIFIABLE_TOTAL_BYTES} 字节`)
    }
    out.push({ item, reason })
  }
  return out
}

/** 读取已落盘的声明（卡绑定不一致时视为无效，返回空数组）。 */
export function readUnverifiable(state) {
  const rec = state && typeof state === 'object' ? state.unverifiable : null
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return []
  if (!Array.isArray(rec.items) || rec.card_ts !== state.card_ts) return []
  return rec.items
    .filter((e) => e && typeof e.item === 'string' && typeof e.reason === 'string')
    .map((e) => ({ item: e.item, reason: e.reason }))
}
