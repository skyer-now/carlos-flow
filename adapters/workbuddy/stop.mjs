// adapters/workbuddy/stop.mjs — Stop 钩子收尾与未验证拦截
//
// 职责（v3.7.25-wb.1 加固）：
// 1. 在模型结束回合（Stop 事件）时检查「改了代码但没跑通过验证」的草率收尾
// 2. 利用 WorkBuddy 内核契约：allowed:false + blocking:true + message 才能阻止结束
// 3. **防死循环**：宿主在因本钩子拦截而重新进入 Stop 时会带 stop_hook_active=true，
//    此时必须放行，否则会无限拦截同一个回合
// 4. **新鲜度**：证据必须属于当前卡（last_verify.card_ts === card_ts），且验证时间不得早于
//    任务卡范围内文件的最后一次修改时间 —— 验完又改代码，旧证据不能当结案依据
// 5. 免检只认 state.js 的 isBypassed（严格 === true）：以前用 state.bypass 真值判断，
//    而状态落盘脱敏会把 bypass 写成字符串 "[脱敏]"，truthy 于是永久放行 —— 等于门禁失效

import fs from 'node:fs'
import path from 'node:path'
import { loadState, isBypassed } from '../../src/state.js'

/**
 * 任务卡范围内现存文件的最新修改时间（毫秒）。
 * 只看 scope + 已存在的 new_files：不存在的新文件（尚未创建）没有可比的时间。
 */
export function newestCardChangeMs(card) {
  const root = card && card.env && card.env.project
  if (!root) return null
  const rels = [
    ...(Array.isArray(card.scope) ? card.scope : []),
    ...(Array.isArray(card.new_files) ? card.new_files : []),
  ]
  let newest = 0
  let seen = 0
  for (const raw of rels) {
    const clean = String(raw || '').split('#')[0].trim()
    if (!clean) continue
    const abs = path.isAbsolute(clean) ? clean : path.join(root, clean)
    try {
      const st = fs.statSync(abs)
      if (!st.isFile()) continue
      seen++
      newest = Math.max(newest, st.mtimeMs)
    } catch {
      /* 文件不存在（如未创建的新文件）：跳过 */
    }
  }
  return seen > 0 ? newest : null
}

export async function evaluateStop(ctx) {
  const { sessionId } = ctx || {}

  // 0. 宿主已标记「本次 Stop 由本钩子触发」：必须放行，避免无限拦截
  if (ctx && ctx.stopHookActive === true) {
    return { allowed: true, reason: 'stop_hook_active=true：防止反复拦截死循环，放行' }
  }

  if (!sessionId || sessionId === 'unknown') {
    return { allowed: true }
  }

  let state
  try {
    state = loadState(sessionId)
  } catch {
    // 读不到状态：不假装“已完成”，但也不能把宿主卡死（没有证据说明改过文件）
    return { allowed: true }
  }

  const card = state && state.card
  if (!card) return { allowed: true }

  if (state.completed_ok || state.verdict === 'PASS') return { allowed: true }
  // 免检只认严格布尔（见文件头说明）
  if (isBypassed(state)) return { allowed: true }

  const hasWrites =
    (Number(state.write_files) || 0) > 0 || (Number(state.dispatch_count) || 0) > 0
  if (!hasWrites) return { allowed: true }

  const verify = state.last_verify
  if (!verify || verify.ok !== true) {
    return {
      allowed: false,
      blocking: true,
      reason: 'not_verified',
      message:
        '[Carlos 门禁收尾提示] 检测到本轮任务已对文件进行修改，但尚未通过验证 (verify.cmd)。请先调用 carlos_verify 运行验证并确保通过后再结案。',
    }
  }

  // 证据必须属于当前卡（旧卡的 last_verify 不能冒充）
  if (verify.card_ts !== state.card_ts) {
    return {
      allowed: false,
      blocking: true,
      reason: 'stale_evidence_card_mismatch',
      message:
        '[Carlos 门禁收尾提示] 当前验证证据属于旧任务卡（card_ts 不一致），不能作为本次结案依据。请对当前卡重新运行验证。',
    }
  }

  // 新鲜度：验完之后又改过范围内文件 → 旧证据失效
  const verifyTs = Date.parse(verify.ts || '')
  const changedMs = newestCardChangeMs(card)
  if (Number.isFinite(verifyTs) && changedMs !== null && changedMs > verifyTs) {
    return {
      allowed: false,
      blocking: true,
      reason: 'stale_evidence_after_change',
      message:
        '[Carlos 门禁收尾提示] 验证通过之后任务范围内的文件又被修改过，旧验证证据已失效。请重新运行 carlos_verify 再结案。',
    }
  }

  // WorkBuddy 渠道适配：负对照 (falsify) 属于 MCP 工具，当前渠道不可达。
  // 若 state 中记录了 last_falsify 且显式标记为 falsify_unavailable，视为已记录降级事实，放行收尾。
  if (state.last_falsify && state.last_falsify.status === 'falsify_unavailable') {
    return { allowed: true, reason: 'falsify_unavailable_recorded' }
  }

  return { allowed: true }
}