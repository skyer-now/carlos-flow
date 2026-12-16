import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  registerPendingInsightPrompts,
  recordUserMessageClickReceipt,
  recordHostCardActionReceipt,
  readClickReceipts,
  verifyClickReceipt,
  promptSha256,
  loadPendingInsightPrompts,
} from '../src/insights-host-receipt.js'
import { recordVerifiedTurn } from '../src/user-grants.js'
import { probeHostQuickFillCapability, createQuickFillController } from '../ui/quick-fill-core.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-host-receipt-'))
}

test('预登记只写 Prompt 哈希与会话元数据，不保存原始 Prompt', () => {
  const home = tempHome()
  try {
    const prompt = '请检查 src/a.js 并修复空 catch。'
    const reg = registerPendingInsightPrompts([{ id: 'silent_catch:src/a.js:3', prompt }], {
      sessionId: 'sid-r1', cardTs: 123456, flowHome: home, now: 1000,
    })
    assert.equal(reg.ok, true)
    assert.equal(reg.count, 1)
    const raw = fs.readFileSync(path.join(home, 'insights', 'pending-prompts.json'), 'utf8')
    assert.ok(!raw.includes(prompt))
    const store = loadPendingInsightPrompts({ flowHome: home, now: 1000 })
    const entry = Object.values(store.entries)[0]
    assert.equal(entry.promptSha256, promptSha256(prompt))
    assert.equal(entry.sessionId, 'sid-r1')
    assert.equal(entry.cardTs, 123456)
    assert.equal(registerPendingInsightPrompts([{ prompt }], { sessionId: 'unknown', cardTs: 1, flowHome: home }).ok, false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('真实宿主用户消息入口匹配 Prompt 后记录回执，不匹配不落盘', () => {
  const home = tempHome()
  try {
    const env = { ...process.env, CARLOS_FLOW_HOME: home }
    const prompt = '请检查 src/a.js 第 3 行的空 catch。'
    registerPendingInsightPrompts([{ id: 'silent_catch:src/a.js:3', prompt }], {
      sessionId: 'sid-r2', cardTs: 222, flowHome: home, now: 5000,
    })
    assert.equal(recordUserMessageClickReceipt('sid-r2', '普通聊天消息', { flowHome: home, now: 5100 }), null)
    const receipt = recordUserMessageClickReceipt('sid-r2', prompt, { flowHome: home, currentCardTs: 222, now: 5200, messageId: 'm1' })
    assert.ok(receipt)
    assert.equal(receipt.insightId, 'silent_catch:src/a.js:3')
    assert.equal(receipt.promptSha256, promptSha256(prompt))
    assert.equal(receipt.rawPromptStored, false)
    assert.equal(receipt.source, 'host-user-message')
    assert.equal(receipt.messageId, 'm1')
    assert.equal(receipt.displayVerified, false)
    assert.equal(verifyClickReceipt(receipt).ok, false)
    assert.equal(verifyClickReceipt(receipt).integrityOk, true)
    assert.equal(receipt.clickVerified, false)
    for (const change of [{ version: 'wrong' }, { sessionId: 'unknown' }, { promptSha256: 'bad' }, { rawPromptStored: true }]) {
      const corrupted = verifyClickReceipt({ ...receipt, ...change })
      assert.equal(corrupted.integrityOk, false)
      assert.ok(corrupted.errors.length > 0)
    }
    const all = readClickReceipts({ flowHome: home })
    assert.equal(all.length, 1)
    assert.ok(!fs.readFileSync(path.join(home, 'insights', 'host-click-receipts.jsonl'), 'utf8').includes(prompt))
    assert.equal(recordUserMessageClickReceipt('sid-r2', prompt, { flowHome: home, currentCardTs: 222, now: 5300 }), null)
    // 走 recordVerifiedTurn 真实宿主入口同样能命中
    registerPendingInsightPrompts([{ id: 'id-2', prompt: '修复 b.js' }], { sessionId: 'sid-r2', cardTs: 333, flowHome: home, now: 6000 })
    recordVerifiedTurn('sid-r2', '修复 b.js', env, 6100, { currentCardTs: 333, host: 'opencode' })
    const receipts = readClickReceipts({ flowHome: home })
    assert.equal(receipts.length, 2)
    assert.equal(receipts[1].insightId, 'id-2')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('跨会话、过期与篡改回执不会生成或通过核验', () => {
  const home = tempHome()
  try {
    const prompt = '请检查过期测试。'
    registerPendingInsightPrompts([{ id: 'expired', prompt }], { sessionId: 'sid-a', cardTs: 1, flowHome: home, now: 1000, ttlMs: 100 })
    assert.equal(recordUserMessageClickReceipt('sid-b', prompt, { flowHome: home, currentCardTs: 1, now: 1050 }), null)
    assert.equal(recordUserMessageClickReceipt('sid-a', prompt, { flowHome: home, currentCardTs: 1, now: 2000 }), null)
    const bad = { version: 'wrong', sessionId: 'unknown', rawPromptStored: true, promptSha256: 'bad' }
    const verified = verifyClickReceipt(bad)
    assert.equal(verified.ok, false)
    assert.ok(verified.errors.length >= 3)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('没有可信 card-action 入口：合法形状也不能铸造按钮点击回执', () => {
  const home = tempHome()
  try {
    const sha = promptSha256('修复指令')
    assert.equal(recordHostCardActionReceipt({ actionId: 'insight-send', sessionId: 'sid-c' }, { flowHome: home }), null)
    const receipt = recordHostCardActionReceipt({
      type: 'event', name: 'card-action', actionId: 'insight-send', sessionId: 'sid-c',
      cardTs: 99, insightId: 'k1', promptSha256: sha, callId: 'call-1',
    }, { flowHome: home, now: 10000 })
    assert.equal(receipt, null)
    assert.equal(readClickReceipts({ flowHome: home }).length, 0)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('原生快捷填入宿主通道探针：逐项检查接口，不注册全局监听', () => {
  const none = probeHostQuickFillCapability(undefined)
  assert.equal(none.supported, false)
  assert.deepEqual(none.missing.sort(), ['currentDraft', 'insights', 'nativeKeys', 'writeDraft'])
  const partial = probeHostQuickFillCapability({ supportsNativeKeys: true })
  assert.equal(partial.supported, false)
  assert.ok(partial.reason.includes('缺少'))
  const host = {
    supportsNativeKeys: true,
    supportsAtomicDraftCas: true,
    async getCurrentDraft() { return { sessionId: 's', draftText: '', draftRevision: 1, focused: true } },
    async writeDraft() { return { ok: true } },
    async getInsights() { return [] },
  }
  const full = probeHostQuickFillCapability(host)
  assert.equal(full.supported, true)
  assert.deepEqual(full.missing, [])
  assert.equal(full.reason, '')
  assert.equal(createQuickFillController({ host }).supported, true)
  const src = fs.readFileSync(new URL('../ui/quick-fill-core.js', import.meta.url), 'utf8')
  assert.ok(!src.includes('addEventListener('), '不得注册全局/目标监听')
})
