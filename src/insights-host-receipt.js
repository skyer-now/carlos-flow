// src/insights-host-receipt.js — 宿主点击回执：预登记 Prompt 摘要、匹配真实用户消息、落盘与核验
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
  const host = String(options.host || 'cindy')
  const home = homeOf(options)
  const store = loadPendingFile(home)
  prunePending(store, now)
  let count = 0
  for (const item of insights) {
    const prompt = typeof item?.prompt === 'string' ? item.prompt : (typeof item?.send === 'string' ? item.send : '')
    if (!prompt.trim()) continue
    const sha = promptSha256(prompt)
    const key = `${sessionId}:${sha}`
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
 * 真实宿主用户消息入口调用：当消息文本与待展示洞察 Prompt 的 SHA-256 匹配时生成点击回执。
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
  const sha = promptSha256(content)
  const key = `${sid}:${sha}`
  const entry = store.entries[key]
  if (!entry || entry.sessionId !== sid || entry.promptSha256 !== sha || entry.consumedAt) return null
  const receipt = {
    version: CLICK_RECEIPT_VERSION,
    host: String(options.host || entry.host || 'cindy'),
    sessionId: sid,
    cardTs: entry.cardTs,
    insightId: entry.insightId || '',
    promptSha256: sha,
    messageId: options.messageId == null ? null : String(options.messageId).slice(0, 200),
    clickedAt: new Date(now).toISOString(),
    source: 'host-user-message',
    rawPromptStored: false,
    matchedBy: 'pending-prompt-sha256',
  }
  try {
    appendReceipt(home, receipt)
  } catch (e) {
    return null
  }
  entry.consumedAt = now
  try {
    savePendingFile(home, store)
  } catch {
    /* 可吞：回执已落盘；待办标记保存失败最多导致同摘要再次匹配，不丢回执 */
  }
  return receipt
}

/** 可选：宿主直接下发 card-action（含 insightId 与 promptSha256）时记录回执。 */
export function recordHostCardActionReceipt(event = {}, options = {}) {
  if (!event || typeof event !== 'object') return null
  if (event.actionId !== 'insight-send' && event.name !== 'insight-send') return null
  const sid = String(event.sessionId || '')
  const sha = String(event.promptSha256 || '')
  if (!sid || sid === 'unknown' || !/^[a-f0-9]{64}$/.test(sha)) return null
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const receipt = {
    version: CLICK_RECEIPT_VERSION,
    host: String(options.host || event.host || 'cindy'),
    sessionId: sid,
    cardTs: Number.isFinite(event.cardTs) ? event.cardTs : null,
    insightId: String(event.insightId || ''),
    promptSha256: sha,
    messageId: event.messageId == null ? (event.callId == null ? null : String(event.callId).slice(0, 200)) : String(event.messageId).slice(0, 200),
    clickedAt: new Date(now).toISOString(),
    source: 'host-card-action',
    rawPromptStored: false,
    matchedBy: 'host-action-payload',
  }
  try {
    appendReceipt(homeOf(options), receipt)
  } catch {
    return null
  }
  return receipt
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
  if (!receipt.clickedAt || Number.isNaN(Date.parse(receipt.clickedAt))) errors.push('点击时间无效')
  if (receipt.rawPromptStored !== false) errors.push('回执不得保存原始 Prompt')
  if (!['host-user-message', 'host-card-action'].includes(receipt.source)) errors.push('来源类型无效')
  return { ok: errors.length === 0, errors }
}
