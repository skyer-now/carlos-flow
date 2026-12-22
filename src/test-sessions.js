// 测试会话识别：测试残留不应进入真实存储统计或遥测全局指标。
//
// 与 client/carlos.js 的 clean 默认前缀保持同一口径；只在读取/上报统计时跳过，
// 不删除任何本地文件，也不影响按会话 ID 精确操作的任务功能。
export const TEST_SESSION_PREFIXES = Object.freeze([
  'e2e-', 'p0-', 'probe-', 'guide-', 'test-', 'smoke-', 'unknown',
])

export function isTestSessionId(sid) {
  const name = String(sid == null ? '' : sid).trim()
  if (!name) return false
  const lower = name.toLowerCase()
  return TEST_SESSION_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(prefix))
}

export function isTestRecord(rec) {
  if (!rec || typeof rec !== 'object') return false
  if (rec.test === true || rec.internal === true || rec.test_session === true) return true
  const sid = rec.sessionID ?? rec.sessionId ?? rec.sid
  return sid !== undefined && isTestSessionId(sid)
}
