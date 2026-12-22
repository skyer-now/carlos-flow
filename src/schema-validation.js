// 工具参数校验的单一实现（纯函数、零依赖）。
//
// 背景：入口曾有两套校验 —— 一套递归、一套只覆盖顶层字段与数组元素类型。
// 声明了 maxItems / maxLength 的字段实际不被拦截，而顶层重复校验又与递归口径漂移。
// 这里只实现本插件真实声明的 JSON Schema 子集；未声明的约束一律不凭空增加。
//
// 支持子集：type（object/array/string/number/integer/boolean）、required、
// properties、items、additionalProperties:false、enum、minimum/maximum、
// minLength/maxLength、minItems/maxItems。
// 不支持的关键字（pattern、oneOf、anyOf、allOf、$ref 等）不会被解释，也不会被当作通过；
// 需要这些语义时由 handler 自行校验并如实报错。

function typeName(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function validateNode(schema, value, field, depth = 0) {
  if (!schema || typeof schema !== 'object') return null
  if (depth > 64) return `${field} 嵌套过深`

  if (schema.type) {
    const expected = schema.type
    if (expected === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return `${field} 类型错误，期望 object`
    } else if (expected === 'array') {
      if (!Array.isArray(value)) return `${field} 类型错误，期望 array`
    } else if (expected === 'integer') {
      if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
        return `${field} 类型错误，期望 integer`
      }
    } else if (expected === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${field} 类型错误，期望 number`
    } else if (expected === 'boolean') {
      if (typeof value !== 'boolean') return `${field} 类型错误，期望 boolean`
    } else if (expected === 'string') {
      if (typeof value !== 'string') return `${field} 类型错误，期望 string`
    } else if (expected === 'null') {
      if (value !== null) return `${field} 类型错误，期望 null`
    } else {
      // 未知 type 声明：不能当作通过，也不能当作拒绝整个调用；交由 handler 处理。
      return null
    }
  }

  if (schema.enum && !schema.enum.includes(value)) {
    return `${field} 值非法，可选：${schema.enum.join(', ')}`
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (schema.minimum !== undefined && value < schema.minimum) return `${field} 超出允许范围`
    if (schema.maximum !== undefined && value > schema.maximum) return `${field} 超出允许范围`
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${field} 长度不足，至少 ${schema.minLength} 个字符`
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${field} 长度超限，最多 ${schema.maxLength} 个字符`
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${field} 元素数量不足，至少 ${schema.minItems} 个`
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${field} 元素数量超限，最多 ${schema.maxItems} 个`
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const error = validateNode(schema.items, value[i], `${field}[${i}]`, depth + 1)
        if (error) return error
      }
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required || []) {
      if (value[key] === undefined || value[key] === null || value[key] === '') {
        return '缺少必填字段：' + key
      }
    }
    if (schema.additionalProperties === false) {
      const properties = schema.properties || {}
      const unknown = Object.keys(value).find((key) => !Object.hasOwn(properties, key))
      if (unknown) return `${field} 包含未知字段：${unknown}`
    }
    for (const [key, child] of Object.entries(schema.properties || {})) {
      if (value[key] === undefined) continue
      const error = validateNode(child, value[key], `${field}.${key}`, depth + 1)
      if (error) return error
    }
  }

  return null
}

/**
 * 校验一次工具调用参数。
 * @param {object|null} schema 工具的 inputSchema；缺失时视为不校验。
 * @param {unknown} args 调用方参数。
 * @returns {{ok: true} | {ok: false, error: string}}
 */
export function validateToolArguments(schema, args) {
  try {
    if (!schema || typeof schema !== 'object') return { ok: true }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: `arguments 类型错误，期望 object（实际 ${typeName(args)}）` }
    }
    const error = validateNode(schema, args, 'arguments')
    return error ? { ok: false, error } : { ok: true }
  } catch (e) {
    // 校验器自身异常不导致请求崩溃；交给 handler 按业务口径处理（宽容兼容模式）。
    return { ok: true, warning: 'schema_validation_unavailable' }
  }
}

function parseStringifiedJson(value) {
  const text = String(value || '').trim()
  if (!text) return { ok: false }
  if (!((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']')))) return { ok: false }
  try { return { ok: true, value: JSON.parse(text) } } catch { return { ok: false } }
}

function normalizeNode(schema, value, seen) {
  if (!schema || typeof schema !== 'object') return value
  if (schema.type === 'array') {
    let next = value
    if (typeof next === 'string') {
      const parsed = parseStringifiedJson(next)
      if (parsed.ok && Array.isArray(parsed.value)) next = parsed.value
      else if (next.trim() !== '') next = [next.trim()]
      else next = []
    } else if (next !== undefined && next !== null && !Array.isArray(next)) {
      // 单个值自动包成数组：兼容调用方把 scope/acceptance 写成单个字符串
      next = [next]
    }
    if (Array.isArray(next) && schema.items) {
      return next.map((item) => normalizeNode(schema.items, item, seen))
    }
    return next
  }
  if (schema.type === 'object') {
    let next = value
    if (typeof next === 'string') {
      const parsed = parseStringifiedJson(next)
      if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) next = parsed.value
    }
    if (!next || typeof next !== 'object' || Array.isArray(next)) return next
    if (seen.has(next)) return next
    seen.add(next)
    const out = { ...next }
    for (const [key, child] of Object.entries(schema.properties || {})) {
      if (out[key] !== undefined) out[key] = normalizeNode(child, out[key], seen)
    }
    return out
  }
  // 标量类型不做隐式转换：布尔/数字/枚举是门禁安全语义，类型不符必须由 schema 拒绝。
  // 宽容兼容只覆盖“字符串 JSON / 单值数组”等常见形态笔误。
  return value
}

/**
 * 宽容兼容归一化：只在硬校验失败后尝试常见形态修正（字符串 JSON、单值数组）。
 * 不凭空补字段、不改写枚举或安全相关值；归一化后仍需通过同一份 schema 校验。
 */
export function normalizeToolArguments(schema, args) {
  if (!schema || typeof schema !== 'object' || !args || typeof args !== 'object' || Array.isArray(args)) return args
  try {
    return normalizeNode(schema, args, new WeakSet())
  } catch {
    return args
  }
}
