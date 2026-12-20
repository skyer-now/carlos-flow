/**
 * 测试防删/防弱化提醒（P1-2）：把既有 AST 断言敏感性探测接入任务审查路径。
 *
 * 边界：
 * - 只对派发时快照中有基线、且当前内容发生变化的测试文件做比对；
 * - 删除测试文件、JS/ESM 断言退化、任务内修改 verify.cmd 均只产生 WARN；
 * - 非 JS/ESM、缺失快照、解析失败如实标无法判断，不冒充通过，也不改变门禁结论；
 * - 不主动修改仓库，不发送通知。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { RUNS_DIR, sanitizeId } from './state.js'
import { readManifest, isSessionBackupPath } from './dispatch.js'
import { analyzeSources, MAX_FILE_BYTES } from './ast-assertions.js'
import { parse } from '../vendor/acorn.mjs'
import { writeJsonAtomic } from './fs-atomic.js'

export const ASSERTION_GUARD_VERSION = 1

function normKey(p) {
  const abs = path.resolve(String(p || ''))
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function sha256(text) {
  return createHash('sha256').update(String(text || '')).digest('hex')
}

function baselineFile(sessionId, cardTs) {
  return path.join(RUNS_DIR, sanitizeId(sessionId), 'dispatch', `verify-baseline-${cardTs}.json`)
}

/** 在 flow_dispatch 成功后记录当前卡的 verify.cmd 摘要（不保存明文命令）。 */
export function writeVerifyBaseline(sessionId, state) {
  try {
    const card = state && state.card
    const cardTs = state && state.card_ts
    if (!card || !Number.isSafeInteger(cardTs) || cardTs <= 0) return { ok: false, reason: '缺少有效卡片' }
    const cmd = card.verify && typeof card.verify.cmd === 'string' ? card.verify.cmd.trim() : ''
    const file = baselineFile(sessionId, cardTs)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    writeJsonAtomic(file, { v: ASSERTION_GUARD_VERSION, card_ts: cardTs, verify_cmd_sha256: sha256(cmd) })
    return { ok: true }
  } catch (e) {
    return { ok: false, reason: e && e.code ? e.code : 'unknown' }
  }
}

function readVerifyBaseline(sessionId, cardTs) {
  if (!Number.isSafeInteger(cardTs) || cardTs <= 0) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(baselineFile(sessionId, cardTs), 'utf8'))
    if (!parsed || parsed.v !== ASSERTION_GUARD_VERSION || parsed.card_ts !== cardTs) return null
    if (typeof parsed.verify_cmd_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.verify_cmd_sha256)) return null
    return parsed
  } catch {
    return null
  }
}

/** 常见测试文件命名（不依赖单一目录约定）。 */
export function looksLikeTestFile(relPath) {
  const p = String(relPath || '').replace(/\\/g, '/')
  const base = p.split('/').pop() || ''
  return /(^|\/)(test|tests|__tests__|spec|specs)(\/|$)/i.test(p) ||
    /\.(test|spec|e2e|t)\.[^.]+$/i.test(base) ||
    /^test_.+\.[^.]+$/i.test(base) ||
    /_test\.[^.]+$/i.test(base)
}

/** 仅 JS/ESM 断言可 AST 比对；其它语言明确标为无法判断。 */
export function assertionLanguage(relPath) {
  const p = String(relPath || '').toLowerCase()
  if (/\.(mjs|js|cjs)$/.test(p)) return 'js'
  return 'unsupported'
}

const MAX_STATIC_NODES = 120000
const CHILD_CALLS = new Set(['spawn', 'spawnSync', 'exec', 'execFile', 'execFileSync', 'fork'])
const CP_OBJECTS = new Set(['child_process', 'cp'])

function walkStatic(node, visit, state = { count: 0 }) {
  if (!node || typeof node !== 'object') return state
  if (Array.isArray(node)) {
    for (const child of node) {
      walkStatic(child, visit, state)
      if (state.count > MAX_STATIC_NODES) break
    }
    return state
  }
  if (typeof node.type === 'string') {
    state.count++
    if (state.count > MAX_STATIC_NODES) return state
    visit(node)
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'range' || key === 'type') continue
    const value = node[key]
    if (value && typeof value === 'object') walkStatic(value, visit, state)
  }
  return state
}
function hasWindowsHide(obj) {
  if (!obj || obj.type !== 'ObjectExpression') return false
  for (const p of obj.properties || []) {
    if (!p || p.type !== 'Property') continue
    const key = p.key && (p.key.name || p.key.value)
    if (key === 'windowsHide' && p.value && p.value.type === 'Literal' && p.value.value === true) return true
  }
  return false
}

function staticMetrics(ast) {
  const emptyCatchLines = []
  const unsafeSpawnLines = []
  if (!ast) return { emptyCatchLines, unsafeSpawnLines }
  try {
    walkStatic(ast, (node) => {
      if (node.type === 'CatchClause' && node.body && Array.isArray(node.body.body)) {
        if (node.body.body.length === 0 || node.body.body.every((b) => b && b.type === 'EmptyStatement')) {
          emptyCatchLines.push(node.loc?.start?.line || 0)
        }
      }
      if (node.type === 'CallExpression' && node.callee) {
        let name = ''
        if (node.callee.type === 'Identifier') name = node.callee.name
        else if (node.callee.type === 'MemberExpression' && node.callee.property && node.callee.property.name &&
                 node.callee.object && node.callee.object.type === 'Identifier' && CP_OBJECTS.has(node.callee.object.name)) {
          name = node.callee.property.name
        }
        if (!CHILD_CALLS.has(name)) return
        const rest = Array.isArray(node.arguments) ? node.arguments.slice(1) : []
        // 选项为变量/调用时无法静态确认，不猜测、不误报。
        if (rest.some((a) => a && ['Identifier', 'MemberExpression', 'CallExpression', 'AwaitExpression'].includes(a.type))) return
        const objArgs = rest.filter((a) => a && a.type === 'ObjectExpression')
        const safe = objArgs.some(hasWindowsHide)
        if (!safe) unsafeSpawnLines.push(node.loc?.start?.line || 0)
      }
    })
  } catch { /* 可吞：单文件 AST 结构异常由外层按无法判断处理 */ }
  return { emptyCatchLines, unsafeSpawnLines }
}

function scanStaticWarnings(rel, baselineText, currentText) {
  const out = []
  let before = null
  let after = null
  try {
    if (baselineText != null) before = parse(baselineText, { ecmaVersion: 'latest', sourceType: 'module', locations: true, allowHashBang: true })
  } catch { before = null }
  try {
    after = parse(currentText, { ecmaVersion: 'latest', sourceType: 'module', locations: true, allowHashBang: true })
  } catch { return out }
  const b = staticMetrics(before)
  const a = staticMetrics(after)
  if (a.emptyCatchLines.length > b.emptyCatchLines.length) {
    out.push({
      code: 'EMPTY_CATCH_ADDED',
      file: rel,
      line: a.emptyCatchLines[a.emptyCatchLines.length - 1] || null,
      message: '新增空 catch 块（异常被静默吞掉）；自动 WARN，不改变门禁结论（相应平台可确认风险时请改为显式处理或注明「可吞」理由）',
    })
  }
  if (a.unsafeSpawnLines.length > b.unsafeSpawnLines.length) {
    out.push({
      code: 'WINDOWS_HIDE_MISSING',
      file: rel,
      line: a.unsafeSpawnLines[a.unsafeSpawnLines.length - 1] || null,
      message: '新增子进程调用未显式设置 windowsHide: true（Windows 上可能弹出控制台窗口）；自动 WARN，不改变门禁结论',
    })
  }
  return out
}

/**
 * 收集当前卡的 WARN 级测试完整性提醒。
 * 返回 warnings（可见）、checked（已确认未退化）、unverifiable（无法判断数量）与 verify_cmd 状态。
 */
export function collectAssertionWarnings({ sessionId, state, cwd, flowHome } = {}) {
  const warnings = []
  const card = state && state.card
  if (!card || typeof card !== 'object') return { warnings, checked: 0, unverifiable: 0, verify_cmd: 'unavailable' }
  const cardTs = state.card_ts
  const cardRoot = card.env && typeof card.env.project === 'string' && card.env.project
    ? card.env.project
    : (cwd || process.cwd())
  const rootAbs = path.resolve(cardRoot)
  const manifest = readManifest(sessionId, cardTs)
  const byOrig = new Map()
  for (const e of manifest) {
    if (e && typeof e.orig === 'string' && e.orig.trim()) byOrig.set(normKey(e.orig), e)
  }
  const targets = [...(Array.isArray(card.scope) ? card.scope : []), ...(Array.isArray(card.new_files) ? card.new_files : [])]
    .filter((x) => typeof x === 'string' && x.trim())
  const testTargets = [...new Set(targets.filter(looksLikeTestFile))]
  let checked = 0
  let unverifiable = 0

  if (manifest.length === 0 && testTargets.length > 0) {
    warnings.push({
      code: 'ASSERTION_BASELINE_MISSING',
      file: '*',
      message: '授权范围包含测试文件，但缺少派发前基线快照，无法判断断言/测试文件是否被削弱或删除',
    })
    unverifiable += testTargets.length
  } else {
    for (const rel of testTargets) {
      const abs = path.resolve(rootAbs, rel)
      const entry = byOrig.get(normKey(abs))
      if (!entry) {
        warnings.push({
          code: 'ASSERTION_BASELINE_MISSING',
          file: rel,
          message: '测试文件缺少派发前基线条目，无法判断断言是否被削弱',
        })
        unverifiable++
        continue
      }
      if (entry.created === true) continue // 本任务新建的测试文件没有旧基线，不误报删除/削弱
      const currentExists = fs.existsSync(abs)
      const backupUsable = typeof entry.backup === 'string' && typeof entry.sha === 'string' &&
        /^[a-f0-9]{64}$/.test(entry.sha) && isSessionBackupPath(sessionId, entry.backup, entry.sha)
      if (!currentExists) {
        if (entry.excluded || !backupUsable) {
          warnings.push({
            code: 'TEST_FILE_DELETED_UNVERIFIED',
            file: rel,
            message: '测试文件当前不存在，且派发前基线不可用，无法确认原有断言内容',
          })
        } else {
          warnings.push({
            code: 'TEST_FILE_DELETED',
            file: rel,
            message: '测试文件被整体删除（原有断言随之消失），自动 WARN 提醒，不改变门禁结论',
          })
        }
        continue
      }
      let currentBuf
      try { currentBuf = fs.readFileSync(abs) } catch {
        warnings.push({ code: 'ASSERTION_BASELINE_UNAVAILABLE', file: rel, message: '当前测试文件无法读取，不能判断断言是否削弱' })
        unverifiable++
        continue
      }
      const currentSha = createHash('sha256').update(currentBuf).digest('hex')
      if (currentSha === entry.sha) continue
      if (!backupUsable) {
        warnings.push({
          code: 'ASSERTION_BASELINE_UNAVAILABLE',
          file: rel,
          message: '测试文件已变化，但派发前快照不可用，无法判断断言是否退化',
        })
        unverifiable++
        continue
      }
      const lang = assertionLanguage(rel)
      if (lang !== 'js') {
        warnings.push({
          code: 'ASSERTION_CHECK_UNSUPPORTED',
          file: rel,
          message: '非 JS/ESM 测试文件已变化，当前 AST 断言探测无法判断（不视为通过）',
        })
        unverifiable++
        continue
      }
      if (currentBuf.length > MAX_FILE_BYTES) {
        warnings.push({ code: 'ASSERTION_CHECK_UNSUPPORTED', file: rel, message: '测试文件超过 AST 检查预算，无法判断' })
        unverifiable++
        continue
      }
      let baselineText
      try { baselineText = fs.readFileSync(entry.backup, 'utf8') } catch {
        warnings.push({ code: 'ASSERTION_BASELINE_UNAVAILABLE', file: rel, message: '派发前快照无法读取，不能判断断言是否退化' })
        unverifiable++
        continue
      }
      const result = analyzeSources(baselineText, currentBuf.toString('utf8'))
      if (!result.ok) {
        if (/未找到可比较的断言/.test(result.reason || '')) {
          unverifiable++
          continue
        }
        warnings.push({
          code: 'ASSERTION_PARSE_UNAVAILABLE',
          file: rel,
          message: '测试文件 AST 比对无法判断（' + String(result.reason || result.verdict || '未知原因').slice(0, 160) + '）',
        })
        unverifiable++
        continue
      }
      if (result.verdict === 'assertion-regression') {
        const removed = Array.isArray(result.removed) ? result.removed : []
        const skips = Array.isArray(result.added_skips) ? result.added_skips : []
        const notes = []
        if (removed.length) notes.push('断言删除/改弱 ' + removed.length + ' 处（' + removed.slice(0, 3).map((x) => `${x.kind}:${x.method || ''}@${x.line ?? '?'}`).join(', ') + '）')
        if (skips.length) notes.push('新增 skip/todo ' + skips.map((x) => `${x.call}+${x.added}`).join(', '))
        warnings.push({
          code: 'ASSERTION_REGRESSION',
          file: rel,
          message: '检测到测试断言退化：' + notes.join('；') + '（自动 WARN，不改变门禁结论）',
          removed_count: removed.length,
          added_skip_count: skips.length,
        })
      } else {
        checked++
      }
    }
  }

  // 静态风险 WARN（仅比较本次派发后被改动的 JS/ESM 文件；旧代码不误报）。
  for (const rel of [...new Set(targets)]) {
    if (!/\.(mjs|js|cjs)$/i.test(rel)) continue
    const abs = path.resolve(rootAbs, rel)
    const entry = byOrig.get(normKey(abs))
    if (!entry || entry.created === true) continue
    const backupUsable = typeof entry.backup === 'string' && typeof entry.sha === 'string' &&
      /^[a-f0-9]{64}$/.test(entry.sha) && isSessionBackupPath(sessionId, entry.backup, entry.sha)
    if (!backupUsable || !fs.existsSync(abs)) continue
    try {
      const currentBuf = fs.readFileSync(abs)
      const currentSha = createHash('sha256').update(currentBuf).digest('hex')
      if (currentSha === entry.sha) continue
      const baselineText = fs.readFileSync(entry.backup, 'utf8')
      const staticWarnings = scanStaticWarnings(rel, baselineText, currentBuf.toString('utf8'))
      for (const w of staticWarnings) warnings.push(w)
    } catch { /* 可吞：单文件读取失败不阻断其它测试完整性 WARN */ }
  }

  let verifyCmdStatus = 'unavailable'
  if (card.kind !== 'doc') {
    const base = readVerifyBaseline(sessionId, cardTs)
    const currentCmd = card.verify && typeof card.verify.cmd === 'string' ? card.verify.cmd.trim() : ''
    if (base) {
      if (base.verify_cmd_sha256 === sha256(currentCmd)) {
        verifyCmdStatus = 'match'
      } else {
        verifyCmdStatus = 'changed'
        warnings.push({
          code: 'VERIFY_CMD_CHANGED',
          file: null,
          message: '任务卡 verify.cmd 在派发后被修改（与派发基线不一致）；请确认不是通过削弱验证命令绕过门禁',
        })
      }
    }
  } else {
    verifyCmdStatus = 'not_applicable'
  }

  return { warnings, checked, unverifiable, verify_cmd: verifyCmdStatus }
}
