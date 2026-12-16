// src/insights-host-receipt.js — 宿主用户消息回执：摘要匹配不是按钮点击证明
//
// 边界：
// - 不存原始 Prompt 正文，只存 SHA-256 与卡片/会话元数据；
// - 预登记发生在洞察卡片生成时，回执只在宿主真实用户消息到达并匹配摘要时产生；
// - 未匹配、过期或跨会话的消息不生成回执，不改变门禁裁定与任务回执。

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { flowHome as resolveFlowHome } from './judge/home.js'
import { writeFileAtomic } from './fs-atomic.js'
import { FLOW_HOME, loadState, sanitizeId } from './state.js'

export const PENDING_TTL_MS = 24 * 60 * 60 * 1000
export const PENDING_MAX_ENTRIES = 200
export const CLICK_RECEIPT_VERSION = 'carlos-insight-click-receipt-v1'

export function promptSha256(text) {
  return createHash('sha256').update(String(text == null ? '' : text), 'utf8').digest('hex')
}

function homeOf(options = {}) {
  if (options && typeof options.flowHome === 'string' && options.flowHome) return path.resolve(options.flowHome)
  return resolveFlowHome(options && options.env ? options.env : process.env)
}

function pendingPath(home) {
  return path.join(home, 'insights', 'pending-prompts.json')
}

function consumedPath(home, key) {
  return path.join(home, 'insights', 'consumed-prompts', promptSha256(key) + '.json')
}

function receiptsPath(home) {
  return path.join(home, 'insights', 'host-click-receipts.jsonl')
}

function loadPendingFile(home) {
  try {
    const parsed = JSON.parse(fs.readFileSync(pendingPath(home), 'utf8'))
    if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') return parsed
  } catch {
    /* 可吞：未创建或损坏时按空登记处理 */
  }
  return { version: 1, entries: {} }
}

function prunePending(store, now) {
  for (const [key, entry] of Object.entries(store.entries)) {
    if (!entry || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) delete store.entries[key]
  }
  const keys = Object.keys(store.entries)
  if (keys.length > PENDING_MAX_ENTRIES) {
    keys.sort((a, b) => (store.entries[a].createdAt || 0) - (store.entries[b].createdAt || 0))
    for (const key of keys.slice(0, keys.length - PENDING_MAX_ENTRIES)) delete store.entries[key]
  }
}

function savePendingFile(home, store) {
  const file = pendingPath(home)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  writeFileAtomic(file, JSON.stringify(store, null, 2) + '\n')
}

export function loadPendingInsightPrompts(options = {}) {
  const home = homeOf(options)
  const store = loadPendingFile(home)
  prunePending(store, Number.isFinite(options.now) ? options.now : Date.now())
  return store
}

/**
 * 登记即将展示的洞察 Prompt 摘要（只存 hash，不存正文）。
 * 返回登记数量；缺少会话/卡片身份时拒绝登记。
 */
export function registerPendingInsightPrompts(insights = [], options = {}) {
  const sessionId = String(options.sessionId || '')
  const cardTs = Number.isFinite(options.cardTs) ? options.cardTs : null
  if (!sessionId || sessionId === 'unknown' || cardTs === null || !Array.isArray(insights) || !insights.length) {
    return { ok: false, count: 0, reason: '缺少会话或卡片身份' }
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : PENDING_TTL_MS
  const host = String(options.host || 'unknown')
  const home = homeOf(options)
  const store = loadPendingFile(home)
  prunePending(store, now)
  let count = 0
  for (const item of insights) {
    const prompt = typeof item?.prompt === 'string' ? item.prompt : (typeof item?.send === 'string' ? item.send : '')
    if (!prompt.trim()) continue
    const sha = promptSha256(prompt)
    const key = JSON.stringify([sessionId, cardTs, sha])
    // 重发同卡同摘要不能续期或重置已消费标记。
    if (store.entries[key] || fs.existsSync(consumedPath(home, key))) continue
    store.entries[key] = {
      version: 1,
      host,
      sessionId,
      cardTs,
      insightId: String(item?.id || ''),
      promptSha256: sha,
      createdAt: now,
      expiresAt: now + ttlMs,
      consumedAt: null,
    }
    count++
  }
  if (count > 0) {
    prunePending(store, now)
    try {
      savePendingFile(home, store)
    } catch (e) {
      return { ok: false, count: 0, reason: e && e.message ? e.message : String(e) }
    }
  }
  return { ok: true, count }
}

function appendReceipt(home, receipt) {
  const file = receiptsPath(home)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const fd = fs.openSync(file, 'a')
  try {
    fs.writeSync(fd, JSON.stringify(receipt) + '\n')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * 真实宿主用户消息入口调用：SHA-256 匹配仅生成用户消息回执，绝不宣称点击。
 * 未匹配（普通用户消息、跨会话、过期、已消费）返回 null，不写文件。
 */
export function recordUserMessageClickReceipt(sessionId, text, options = {}) {
  const sid = String(sessionId || '')
  const content = String(text == null ? '' : text)
  if (!sid || sid === 'unknown' || !content) return null
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const home = homeOf(options)
  const store = loadPendingFile(home)
  prunePending(store, now)
  let current
  try {
    // options 仅限可信进程内调用，不是工具参数；默认适配真实服务端 loadState。
    if (typeof options.loadCurrentState === 'function') current = options.loadCurrentState(sid)
    else if (Number.isFinite(options.currentCardTs)) current = { card: true, card_ts: options.currentCardTs }
    else if (path.resolve(home) === path.resolve(FLOW_HOME)) current = loadState(sid)
    else current = JSON.parse(fs.readFileSync(path.join(home, 'gate-state', 'runs', sanitizeId(sid), 'state.json'), 'utf8'))
  } catch { return null }
  if (!current?.card || !Number.isFinite(current.card_ts)) return null
  const sha = promptSha256(content)
  const key = JSON.stringify([sid, current.card_ts, sha])
  const entry = store.entries[key]
  if (!entry || entry.sessionId !== sid || entry.cardTs !== current.card_ts || entry.promptSha256 !== sha || entry.consumedAt !== null) return null
  if (options.host && entry.host !== 'unknown' && entry.host !== options.host) return null
  const receipt = {
    version: CLICK_RECEIPT_VERSION,
    host: String(options.host || entry.host || 'unknown'),
    sessionId: sid,
    cardTs: entry.cardTs,
    insightId: entry.insightId || '',
    promptSha256: sha,
    messageId: options.messageId == null ? null : String(options.messageId).slice(0, 200),
    receivedAt: new Date(now).toISOString(),
    clickVerified: false,
    displayVerified: false,
    source: 'host-user-message',
    rawPromptStored: false,
    matchedBy: 'pending-prompt-sha256',
  }
  // wx 消费令牌保证跨进程同卡同摘要最多一次；失败保留令牌，宁可缺回执也不重放。
  try {
    const file = consumedPath(home, key)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const fd = fs.openSync(file, 'wx')
    try { fs.writeSync(fd, JSON.stringify({ sessionId: sid, cardTs: entry.cardTs, promptSha256: sha, consumedAt: now })); fs.fsyncSync(fd) }
    finally { fs.closeSync(fd) }
    entry.consumedAt = now
    savePendingFile(home, store)
    appendReceipt(home, receipt)
  } catch { return null }
  return receipt
}

/** 兼容旧 export：当前没有可信 card-action 宿主入口，任何载荷均不得铸造点击回执。 */
export function recordHostCardActionReceipt() {
  return null
}

export function readClickReceipts(options = {}) {
  const file = receiptsPath(homeOf(options))
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line) } catch { return null }
    }).filter(Boolean)
  } catch {
    /* 可吞：无回执文件时返回空列表 */
    return []
  }
}

export function verifyClickReceipt(receipt) {
  const errors = []
  if (!receipt || typeof receipt !== 'object') return { ok: false, errors: ['回执不是对象'] }
  if (receipt.version !== CLICK_RECEIPT_VERSION) errors.push('回执版本不符')
  if (!receipt.host || typeof receipt.host !== 'string') errors.push('缺少宿主标识')
  if (!receipt.sessionId || receipt.sessionId === 'unknown') errors.push('缺少有效会话')
  if (!Number.isFinite(receipt.cardTs)) errors.push('缺少卡片时间戳')
  if (typeof receipt.insightId !== 'string') errors.push('缺少洞察标识')
  if (!/^[a-f0-9]{64}$/.test(String(receipt.promptSha256 || ''))) errors.push('Prompt 摘要无效')
  if (!receipt.receivedAt || Number.isNaN(Date.parse(receipt.receivedAt))) errors.push('消息接收时间无效')
  if (receipt.rawPromptStored !== false) errors.push('回执不得保存原始 Prompt')
  if (receipt.source !== 'host-user-message') errors.push('来源类型无效')
  const integrityOk = errors.length === 0
  errors.push('当前仅有宿主用户消息摘要匹配，实际按钮点击未验证')
  return { ok: false, integrityOk, clickVerified: false, errors }
}
