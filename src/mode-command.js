// 模式口令的实际落地：只在已核实的用户消息入口调用。
//
// 边界：只识别完整、肯定的短口令（见 user-grants.detectModeSwitchCommand）；
// 只改当前会话 state.mode / mode_ts 并记审计，不清卡、不改证据、不发送消息。
import { detectModeSwitchCommand } from './user-grants.js'
import { commitState, audit } from './state.js'

export async function applyVerifiedModeSwitch(sid, text) {
  const requested = detectModeSwitchCommand(text)
  if (!requested) return { matched: false, switched: false, mode: null }
  if (typeof sid !== 'string' || !sid.trim() || sid === 'unknown') {
    return { matched: true, switched: false, mode: null }
  }
  let previous = null
  let nextMode = requested
  try {
    await commitState(sid, (latest) => {
      previous = latest.mode === 'guide' ? 'guide' : 'pro'
      latest.mode = requested
      latest.mode_ts = Date.now()
      nextMode = requested
    })
  } catch {
    return { matched: true, switched: false, mode: null, error: 'state_unavailable' }
  }
  const switched = previous !== nextMode
  if (switched) {
    try {
      audit('decision', sid, {
        kind: 'mode_on',
        mode: nextMode,
        from_mode: previous,
        reason: '用户模式口令（已核实用户消息）',
        source: 'verified_user_message',
      })
    } catch { /* 审计失败不影响已切换的模式 */ }
  }
  return { matched: true, switched, from: previous, mode: nextMode }
}
