// 字段投影与统一响应包装（从 shared.js 拆出，行为不变）。
import { auditRequests } from './shared-context.js'
import { formatError } from '../dispatch.js'
import { nextForScene, attachNext } from '../friendly-guidance.js'

// ---- 通用工具函数 ----------------------------------------------------------

// 成功响应：统一注入 ok:true。
//
// 之前各工具的 payload 有的显式写 \`ok: true\`、有的没写（如 flow_audit），
// 于是调用方拿到手的心智模型不一致 —— 想判断成败只能逐个工具记「这个有没有 ok」。
// 现在由 ok() 统一注入：
//   · payload 里没有 ok 字段 → 补上 ok:true
//   · payload 里已有 ok 字段 → 保留原值（不改 ok:false 的语义）
// 这是**增量兼容**：现有调用方读取 total / events / by_type 等字段不受影响。
// 通用字段投影与树状剪枝（Tree Pruning）：
// 根据调用方指定的 fields（如 ["ok", "sessionId", "verdict"] 或嵌套 "card.goal"）裁剪对象，
// 默认过滤 undefined/null/空字符串，将返回载荷降至模型决策所需的最小集。
function applyProjection(obj, fields) {
  if (!obj || typeof obj !== 'object') return obj
  if (!Array.isArray(fields) || fields.length === 0) return obj

  const getPath = (target, pathSegments) => {
    let curr = target
    for (const seg of pathSegments) {
      if (curr == null || typeof curr !== 'object') return undefined
      curr = curr[seg]
    }
    return curr
  }

  const setPath = (target, pathSegments, val) => {
    let curr = target
    for (let i = 0; i < pathSegments.length - 1; i++) {
      const seg = pathSegments[i]
      if (!(seg in curr) || typeof curr[seg] !== 'object' || curr[seg] === null) {
        curr[seg] = {}
      }
      curr = curr[seg]
    }
    curr[pathSegments[pathSegments.length - 1]] = val
  }

  const projected = {}
  let hasMatch = false
  for (const f of fields) {
    if (typeof f !== 'string' || !f.trim()) continue
    const segs = f.trim().split('.')
    const val = getPath(obj, segs)
    if (val !== undefined) {
      setPath(projected, segs, val)
      hasMatch = true
    }
  }

  if (!hasMatch) return obj
  if ('ok' in obj && !('ok' in projected)) {
    projected.ok = obj.ok
  }
  return projected
}

// 序列化口径：**紧凑 JSON + 可选投影**。
// 之前用 `JSON.stringify(x, null, 2)` 美化缩进，同等内容会多出 25%~40% 的字符（空白与换行），
// 而这些字符会原样进模型上下文。结构化信息不变，只去掉缩进；调试时自行格式化即可。
const ok = (obj, options = {}) => {
  let payload =
    obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : { value: obj }
  if (options && Array.isArray(options.fields) && options.fields.length > 0) {
    payload = applyProjection(payload, options.fields)
  }
  const withOk = 'ok' in payload ? payload : { ok: true, ...payload }
  return { content: [{ type: 'text', text: JSON.stringify(withOk) }] }
}
// 报错解释层的「模式闸门」。
//
// 背景：guide 模式已经由 guideError() 把技术报错翻译成中文人话，
// 如果 fail() 再追加一层「为什么被拦」的机制说明，用户会看到两段解释（重复且啰嗝）。
// 因此这里用一次性闼门：guideError 真的翻译了 → fail 原样输出；
// 否则（pro 模式 / 未翻译的错误）→ 追加机制说明。
// 翻译标记跟随请求，避免异步请求串扰。

const fail = (message) => {
  // 一次性消费：读完之后立即复位，避免影响下一条错误。
  const request = auditRequests.getStore()
  const alreadyHuman = request?.guideTranslated === true
  if (request) request.guideTranslated = false
  const recovery = message?.recovery
  if (recovery) message = message.message
  const explained = alreadyHuman
    ? String(message)
    : formatError(String(message))
  let result = {
    content: [{ type: 'text', text: 'ERROR: ' + explained }],
    isError: true,
    ...(recovery ? { structuredContent: { ok: false, code: 'ACTIVATION_INCOMPLETE', recovery } } : {}),
  }
  // 占位卡补齐是最高频的阻断之一：保留既有 recovery 结构，同时补统一的 next。
  if (recovery) {
    const missing = Array.isArray(recovery.missing) ? recovery.missing : []
    result = attachNext(result, nextForScene('activation_pending', { missing }))
  }
  return result
}


const asStringArray = (v) => (Array.isArray(v) ? v.map((x) => String(x)) : [])
const asRawArray = (v) => (Array.isArray(v) ? v : [])
const asObject = (v) =>
  v && typeof v === 'object' && !Array.isArray(v) ? v : {}

export { applyProjection, ok, fail, attachNext, asStringArray, asRawArray, asObject }
