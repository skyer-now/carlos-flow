// 用户授权的可验证来源（放宽类操作的唯一依据）。
//
// 背景（市场审核）：凡是会放宽限制的状态变更——开启免检、敏感路径/新文件/追加范围的确认、
// 写前减速带的绕过——都不能凭调用方（Agent）自报的 confirmed=true、userMessages、绕过词
// 或任何「我是可信的」标记来决定。这里只接受两类**宿主可验证**的输入：
//
//   1. 卡片点击授权（recordGrant）：Cindy 只在用户真实点击插件卡片按钮时才下发
//      userActionToken；main.js 校验该点击属于本次签发的那张卡、同一会话后，经宿主托管的
//      stdio 私有方法 `carlos/user-grant` 送达。直连 stdio（非宿主托管）时该方法不存在。
//   2. 真实用户消息（recordVerifiedTurn）：Cindy will-user-message 钩子（宿主事件）经私有方法
//      `carlos/user-turn` 送达；OpenCode 插件在进程内由 prompt 钩子直接调用。
//      两者都不是 MCP 工具，Agent 的 tools/call 无法到达。
//
// 授权与「请求摘要」绑定：kind + 会话 + 请求要素的 SHA-256（例如排序后的路径列表），
// 单次消费、默认 10 分钟有效。直连 stdio 模式没有可验证入口，只有在启动时由用户显式设置
// CARLOS_FLOW_TRUST_AGENT_CONFIRM=1 才退回「Agent 自述 confirmed」的旧语义（宿主托管时忽略该变量）。
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { flowHome, safeId } from './judge/home.js'
import { isHostManagedWorker } from './host-context.js'
import { recordUserMessageClickReceipt, loadPendingInsightPrompts, promptSha256 } from './insights-host-receipt.js'

// 待确认请求的后端记录按保留期与容量清理，过期请求仍可按原请求重新签发授权；
// 授权兑现本身仍是单次有效。是否存在可点击的宿主确认入口由宿主单独决定，
// 当前没有通用确认卡片时不得宣称用户可从界面续期。
export const GRANT_TTL_MS = 10 * 60 * 1000
export const GRANT_SOFT_RENEW_WINDOW_MS = 10 * 60 * 1000
export const REQUEST_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const TURN_TTL_MS = 30 * 60 * 1000
const MAX_TURNS = 20
const MAX_TEXT = 4000
const CAP_ENTRIES = 50

const BYPASS_WORDS = ['直接干', '跳过门禁', '免检']
const NEGATION_BEFORE = /(不要|不用|别|不|勿|禁止|没说|并非|不是)\s*$/

function file(sid, env) {
  return path.join(flowHome(env), 'user-grants', safeId(sid) + '.json')
}

function load(sid, env) {
  try {
    const d = JSON.parse(fs.readFileSync(file(sid, env), 'utf8'))
    if (d && d.v === 1 && d.grants && d.requests && Array.isArray(d.turns)) return d
  } catch { /* 缺失或损坏：空状态（只会更严格） */ }
  return { v: 1, grants: {}, requests: {}, turns: [] }
}

function save(sid, d, env) {
  const f = file(sid, env)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  const tmp = f + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(d), 'utf8')
  fs.renameSync(tmp, f)
}

function prune(d, now) {
  for (const k of Object.keys(d.grants)) if (!(d.grants[k] && d.grants[k].exp > now)) delete d.grants[k]
  // 请求不再按 10 分钟硬过期删除；过期只作为续期提示，点击时重新签发授权。
  for (const k of Object.keys(d.requests)) {
    const r = d.requests[k]
    const createdAt = r && Number.isFinite(Number(r.createdAt)) ? Number(r.createdAt) : Number(r && r.exp) - GRANT_TTL_MS
    if (!r || !Number.isFinite(createdAt) || now - createdAt > REQUEST_RETENTION_MS) delete d.requests[k]
  }
  d.turns = d.turns.filter((t) => t && now - t.ts < TURN_TTL_MS).slice(-MAX_TURNS)
  for (const obj of [d.grants, d.requests]) {
    const keys = Object.keys(obj)
    if (keys.length > CAP_ENTRIES) {
      keys.sort((a, b) => obj[a].exp - obj[b].exp)
      for (const k of keys.slice(0, keys.length - CAP_ENTRIES)) delete obj[k]
    }
  }
}

/** 请求摘要：kind + 会话 + 规范化要素。要素里的数组会排序，保证同一请求重试得到同一摘要。 */
export function requestDigest(kind, sid, parts = {}) {
  const norm = {}
  for (const k of Object.keys(parts).sort()) {
    const v = parts[k]
    norm[k] = Array.isArray(v) ? v.map((x) => String(x).replace(/\\/g, '/')).sort() : v
  }
  return createHash('sha256').update(JSON.stringify([String(kind), String(sid), norm])).digest('hex')
}

/**
 * 登记「需要用户授权」的请求（供卡片展示），返回 { requestId, kind, digest, summary, expires_at }。
 * requestId 是随机值，只用于把卡片点击对应回这条请求，本身不授予任何权限。
 */
export function requestGrant(sid, kind, digest, summary, env = process.env, now = Date.now()) {
  const d = load(sid, env)
  prune(d, now)
  const requestId = randomBytes(12).toString('hex')
  d.requests[requestId] = {
    kind, digest, summary: String(summary || '').slice(0, 600),
    createdAt: now, exp: now + GRANT_TTL_MS,
  }
  save(sid, d, env)
  return {
    requestId, kind, digest, summary: d.requests[requestId].summary,
    expires_at: new Date(now + GRANT_TTL_MS).toISOString(),
    renewable: true,
    renewal_entry: 'host_callback_only',
    renew_hint: '后端支持过期请求按原请求重新签发授权（单次有效）；当前宿主若未提供可点击确认入口，不能从界面续期，也不会自动替你确认。',
  }
}

/**
 * 记录一次卡片点击授权。**只能**由宿主托管的私有方法调用（见 mcp-stdio.mjs 的 carlos/user-grant），
 * 不暴露为 MCP 工具。requestId 必须对应本会话一条未过期的待授权请求。
 */
export function recordGrant(sid, requestId, env = process.env, now = Date.now()) {
  const d = load(sid, env)
  prune(d, now)
  const id = String(requestId || '')
  const req = d.requests[id]
  if (!req) return { ok: false, reason: 'unknown_or_expired_request' }
  const expired = !(Number(req.exp) > now)
  delete d.requests[id]
  d.grants[req.kind + ':' + req.digest] = { exp: now + GRANT_TTL_MS }
  save(sid, d, env)
  return { ok: true, kind: req.kind, ...(expired ? { renewed: true, renewed_from: new Date(Number(req.exp) || now).toISOString() } : {}) }
}

/** 记录一条可验证的真实用户消息（宿主钩子 / OpenCode 进程内钩子）。 */
export function recordVerifiedTurn(sid, text, env = process.env, now = Date.now(), options = {}) {
  const d = load(sid, env)
  prune(d, now)
  let insightPrompt = false
  try {
    const sha = promptSha256(text)
    insightPrompt = Object.values(loadPendingInsightPrompts({ env, now }).entries).some((e) => e.sessionId === sid && e.promptSha256 === sha)
    recordUserMessageClickReceipt(sid, text, { ...options, host: options.host || (isHostManagedWorker() ? 'cindy' : 'unknown'), env, now })
  } catch {
    /* 可吞：消息摘要回执失败不影响其它用户授权；不把它宣称为点击 */
  }
  // 洞察指令仅存摘要，不在授权历史中重复保存原始 Prompt。
  if (insightPrompt) d.turns.push({ ts: now, text: '', insightPromptSha256: promptSha256(text) })
  else d.turns.push({ ts: now, text: String(text || '').slice(0, MAX_TEXT) })
  prune(d, now)
  save(sid, d, env)
}

/** 本会话近期的可验证用户原话（供「授权说明须能在用户原话中定位」使用）。 */
export function verifiedTurnTexts(sid, env = process.env, now = Date.now()) {
  const d = load(sid, env)
  prune(d, now)
  return d.turns.map((t) => t.text)
}

export function hasAffirmative(text, word) {
  let i = text.indexOf(word)
  while (i >= 0) {
    if (!NEGATION_BEFORE.test(text.slice(Math.max(0, i - 4), i))) return true
    i = text.indexOf(word, i + word.length)
  }
  return false
}

/** 近期可验证用户消息里是否有人明确说了绕过词（直接干 / 跳过门禁 / 免检），否定式不算。 */
export function verifiedBypassIntent(sid, env = process.env, now = Date.now()) {
  return verifiedTurnTexts(sid, env, now).some((t) => BYPASS_WORDS.some((w) => hasAffirmative(t, w)))
}

/** 是否存在并消费一条与该请求摘要绑定的卡片授权（单次有效）。peek=true 时只检查不消费。 */
/**
 * 识别用户是否发出了明确的专业/小白模式切换指令。
 * 只接受完整、肯定的短指令；引用、否定、疑问、代码块与方案讨论一律不切换。
 * 返回 'pro' | 'guide' | null。
 */
export function detectModeSwitchCommand(t) {
  const raw = String(t == null ? '' : t).trim()
  if (!raw) return null
  if (/```|`[^`]+`/.test(raw)) return null
  if (/(不要|别|无需|不需要|禁止|不能|先别|暂时别|怎么|如何|为什么|是否|能不能|可不可以|要不要)/.test(raw)) return null
  if (/\b(?:do not|don't|dont|never|why|how|should|could|can|would|whether)\b/i.test(raw)) return null
  if (/^[「『“"'].*[」』”"']$/.test(raw)) return null
  const normalized = raw.replace(/[。！!，,；;：:\s]+$/g, '').trim()
  const proRe = /^(?:请|请帮我|帮我|麻烦)?(?:关闭|退出|切回|切换|开启|启用|进入|恢复)(?:到)?(?:小白|新手|专业)模式$/
  const guideRe = /^(?:请|请帮我|帮我|麻烦)?(?:开启|启用|切换|进入)(?:到)?(?:小白|新手)模式$/
  const proText = normalized
  if (proRe.test(proText)) {
    if (/(?:关闭|退出)(?:小白|新手)模式$/.test(proText)) return 'pro'
    if (/专业模式$/.test(proText)) return 'pro'
  }
  if (guideRe.test(proText)) {
    if (/(?:小白|新手)模式$/.test(proText)) return 'guide'
  }
  const lower = normalized.toLowerCase().replace(/\s+/g, ' ')
  if (/^(?:please\s+)?(?:enable|turn on|switch to|enter)\s+(?:beginner|guide)(?:\s+mode)?$/.test(lower)) return 'guide'
  if (/^(?:please\s+)?(?:disable|exit|turn off|return to|switch to|switch back to)\s+(?:beginner|guide|professional|pro)(?:\s+mode)?$/.test(lower)) return 'pro'
  return null
}

export function takeGrant(sid, kind, digest, env = process.env, { peek = false, now = Date.now() } = {}) {
  const d = load(sid, env)
  prune(d, now)
  const key = kind + ':' + digest
  if (!d.grants[key]) return false
  if (!peek) {
    delete d.grants[key]
    save(sid, d, env)
  }
  return true
}

/** 直连 stdio 模式下，是否由用户在启动时显式允许沿用「Agent 自述 confirmed」。宿主托管时恒为 false。 */
export function directModeTrustsAgent(env = process.env) {
  return !isHostManagedWorker() && env.CARLOS_FLOW_TRUST_AGENT_CONFIRM === '1'
}

/**
 * 统一判定：某个放宽类请求是否已获用户授权。
 *   · 宿主托管：只认卡片授权（与摘要绑定）；kind==='bypass' 另认近期可验证用户消息里的绕过词；
 *   · 直连：只有启动时显式设置 CARLOS_FLOW_TRUST_AGENT_CONFIRM=1 才认 agentConfirmed。
 * 返回 { ok, via }；via ∈ 'card' | 'user_message' | 'direct_trust'。
 */
export function userAuthorized(sid, kind, digest, { agentConfirmed = false, peek = false, env = process.env } = {}) {
  if (takeGrant(sid, kind, digest, env, { peek })) return { ok: true, via: 'card' }
  if (kind === 'bypass' && verifiedBypassIntent(sid, env)) return { ok: true, via: 'user_message' }
  if (agentConfirmed === true && directModeTrustsAgent(env)) return { ok: true, via: 'direct_trust' }
  return { ok: false }
}
