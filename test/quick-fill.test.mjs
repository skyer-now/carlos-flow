import test from 'node:test'
import assert from 'node:assert/strict'
import {
  QUICK_FILL_UNSUPPORTED_REASON,
  createQuickFillController,
  createDoubleCtrlDetector,
  getInsightSuggestion,
  buildDraftCommand,
  canApplySuggestion,
} from '../ui/quick-fill-core.js'
import { detectModeSwitchCommand } from '../src/user-grants.js'

const ctrlDown = { key: 'Control', code: 'ControlLeft' }
const ctrlUp = { key: 'Control', code: 'ControlLeft' }
const sampleInsights = [
  { id: 'k1', tag: '标签', mode: 'pro', prompt: '完整修复指令', send: '旧字段' },
]

test('宿主没有原生通道时明确返回未接入，不伪造可用', async () => {
  const c = createQuickFillController({})
  assert.equal(c.supported, false)
  assert.equal(c.reason, QUICK_FILL_UNSUPPORTED_REASON)
  const r = await c.requestFill()
  assert.equal(r.ok, false)
  assert.match(r.reason, /未接入/)
})

test('双击 Ctrl 仅通过宿主转交事件触发，空草稿填入后不自动发送', async () => {
  const writes = []
  let sent = 0
  const host = {
    supportsNativeKeys: true,
    supportsAtomicDraftCas: true,
    async getCurrentDraft() {
      return { sessionId: 'sid-1', draftText: '', draftRevision: 7, focused: true }
    },
    async getInsights() { return sampleInsights },
    async writeDraft(payload) { writes.push(payload); return { ok: true } },
    async sendMessage() { sent++ },
  }
  const c = createQuickFillController({ host, now: () => 1000, intervalMs: 400 })
  assert.equal(c.supported, true)
  assert.equal(c.handleKeyDown(ctrlDown), false)
  c.handleKeyUp(ctrlUp)
  assert.equal(c.handleKeyDown(ctrlDown), true)
  c.handleKeyUp(ctrlUp)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(writes.length, 1)
  assert.equal(writes[0].sessionId, 'sid-1')
  assert.equal(writes[0].command.mode, 'replace')
  assert.equal(writes[0].command.revision, 7)
  assert.equal(writes[0].text, '完整修复指令')
  assert.equal(sent, 0)
})

test('已有文字、未聚焦、缺少版本号时不覆盖草稿', async () => {
  for (const draft of [
    { sessionId: 's', draftText: '已有内容', draftRevision: 1, focused: true },
    { sessionId: 's', draftText: '', draftRevision: 1, focused: false },
    { sessionId: 's', draftText: '', focused: true },
    { sessionId: '', draftText: '', draftRevision: 1, focused: true },
  ]) {
    let writes = 0
    const c = createQuickFillController({
      host: {
        supportsNativeKeys: true,
        supportsAtomicDraftCas: true,
        async getCurrentDraft() { return draft },
        async getInsights() { return sampleInsights },
        async writeDraft() { writes++; return { ok: true } },
      },
    })
    const r = await c.requestFill()
    assert.equal(r.ok, false)
    assert.equal(writes, 0)
  }
})

test('其它按键、输入法组合态、自动重复、失焦都会打断双击 Ctrl', () => {
  let triggers = 0
  let t = 1000
  const d = createDoubleCtrlDetector({ now: () => t, intervalMs: 400, onTrigger: () => triggers++ })
  d.handleKeyDown(ctrlDown); d.handleKeyUp(ctrlUp)
  t += 100
  d.handleKeyDown({ key: 'a' })
  t += 100
  d.handleKeyDown(ctrlDown)
  assert.equal(triggers, 0)
  d.handleKeyUp(ctrlUp)
  t += 500
  d.handleKeyDown({ ...ctrlDown, isComposing: true })
  assert.equal(triggers, 0)
  d.handleKeyDown({ ...ctrlDown, repeat: true })
  assert.equal(triggers, 0)
  d.handleKeyDown(ctrlDown); d.handleKeyUp(ctrlUp)
  d.handleBlur()
  t += 50
  d.handleKeyDown(ctrlDown)
  assert.equal(triggers, 0)
  d.handleKeyUp(ctrlUp)
  t += 100
  d.handleKeyDown(ctrlDown)
  assert.equal(triggers, 1)
})

test('没有洞察时保持静默，不写入空内容', async () => {
  let writes = 0
  const c = createQuickFillController({
    host: {
      supportsNativeKeys: true,
      supportsAtomicDraftCas: true,
      async getCurrentDraft() { return { sessionId: 's', draftText: '', draftRevision: 1, focused: true } },
      async getInsights() { return [] },
      async writeDraft() { writes++; return { ok: true } },
    },
  })
  const r = await c.requestFill()
  assert.equal(r.ok, false)
  assert.equal(writes, 0)
})

test('工具函数校验草稿与版本', () => {
  assert.deepEqual(getInsightSuggestion(sampleInsights), { id: 'k1', text: '完整修复指令', tag: '标签', mode: 'pro' })
  assert.equal(getInsightSuggestion([]), null)
  assert.throws(() => buildDraftCommand('   ', 1))
  assert.throws(() => buildDraftCommand('文本', undefined))
  assert.deepEqual(buildDraftCommand('文本', 2), { mode: 'replace', text: '文本', revision: 2 })
  assert.equal(canApplySuggestion({ sessionId: 's', draftText: '', draftRevision: 1, focused: true }).ok, true)
  assert.equal(canApplySuggestion({ sessionId: 's', draftText: 'x', draftRevision: 1, focused: true }).ok, false)
})

test('模式切换只响应明确指令，忽略引用、否定、疑问与代码块', () => {
  assert.equal(detectModeSwitchCommand('切回专业模式'), 'pro')
  assert.equal(detectModeSwitchCommand('请帮我开启小白模式。'), 'guide')
  assert.equal(detectModeSwitchCommand('关闭小白模式'), 'pro')
  assert.equal(detectModeSwitchCommand('开启专业模式'), 'pro')
  assert.equal(detectModeSwitchCommand('切换新手模式'), 'guide')
  for (const text of [
    '不要把模式切回专业模式',
    '怎么开启小白模式？',
    '他说「切回专业模式」',
    '`切回专业模式`',
    '```\n开启小白模式\n```',
    '方案里提到开启专业模式',
    '请讨论一下切换专业模式的方案',
    '',
  ]) {
    assert.equal(detectModeSwitchCommand(text), null, text)
  }
})
