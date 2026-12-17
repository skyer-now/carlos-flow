import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import {
  QUICK_FILL_ACTION_ID,
  QUICK_FILL_DECLARATION,
  QUICK_FILL_UNSUPPORTED_REASON,
  createQuickFillController,
  createQuickFillHostHandler,
  createDoubleCtrlDetector,
  getInsightSuggestion,
  buildDraftCommand,
  canApplySuggestion,
  resolveQuickFillStatus,
  quickFillStatusLabel,
} from '../ui/quick-fill-core.js'
import { detectModeSwitchCommand } from '../src/user-grants.js'
import { startMcpClient, HOST_MANAGED_NODE_ARGS } from './_mcp-client.mjs'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const QUICK_FILL_SESSION = 'sid-qf'
function quickFillPayload(overrides = {}) {
  return {
    action: QUICK_FILL_ACTION_ID,
    sessionId: QUICK_FILL_SESSION,
    capabilities: { nativeKeys: true, atomicDraftCas: true },
    draft: { sessionId: QUICK_FILL_SESSION, focused: true, draftText: '', draftRevision: 3 },
    insights: sampleInsights,
    ...overrides,
  }
}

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

test('组合输入、自动重复和其它修饰键会清除之前的 Ctrl 点击', () => {
  for (const interrupt of [
    { key: 'Process', isComposing: true },
    { ...ctrlDown, isComposing: true },
    { ...ctrlDown, repeat: true },
    { ...ctrlDown, altKey: true },
    { ...ctrlDown, metaKey: true },
    { ...ctrlDown, shiftKey: true },
  ]) {
    let t = 1000
    let triggers = 0
    const d = createDoubleCtrlDetector({ now: () => t, onTrigger: () => triggers++ })
    d.handleKeyDown(ctrlDown); d.handleKeyUp(ctrlUp)
    t += 50
    d.handleKeyDown(interrupt); d.handleKeyUp(ctrlUp)
    t += 50
    assert.equal(d.handleKeyDown(ctrlDown), false, JSON.stringify(interrupt))
    assert.equal(triggers, 0)
    d.handleKeyUp(ctrlUp)
    t += 50
    assert.equal(d.handleKeyDown(ctrlDown), true)
    assert.equal(triggers, 1)
  }
})

test('时钟回退、无效时刻和超时不能复用之前的 Ctrl 点击', () => {
  for (const nextTime of [999, -1, NaN, Infinity, 1401]) {
    let t = 1000
    let triggers = 0
    const d = createDoubleCtrlDetector({ now: () => t, onTrigger: () => triggers++ })
    d.handleKeyDown(ctrlDown); d.handleKeyUp(ctrlUp)
    t = nextTime
    assert.equal(d.handleKeyDown(ctrlDown), false, String(nextTime))
    d.handleKeyUp(ctrlUp)
    t = 2000
    assert.equal(d.handleKeyDown(ctrlDown), false)
    d.handleKeyUp(ctrlUp)
    t = 2100
    assert.equal(d.handleKeyDown(ctrlDown), true)
    assert.equal(triggers, 1)
  }
})

test('零起点时钟和间隔边界仍支持两次独立 Ctrl 点击', () => {
  let t = 0
  let triggers = 0
  const d = createDoubleCtrlDetector({ now: () => t, intervalMs: 400, onTrigger: () => triggers++ })
  assert.equal(d.handleKeyDown(ctrlDown), false)
  d.handleKeyUp(ctrlUp)
  t = 400
  assert.equal(d.handleKeyDown(ctrlDown), true)
  assert.equal(triggers, 1)
})

test('左右 Ctrl 交叠与错误抬起不算两次点击，完全释放后才重新计数', () => {
  for (const first of ['ControlLeft', 'ControlRight']) {
    const second = first === 'ControlLeft' ? 'ControlRight' : 'ControlLeft'
    let t = 1000
    let triggers = 0
    const d = createDoubleCtrlDetector({ now: () => t, onTrigger: () => triggers++ })
    d.handleKeyDown({ key: 'Control', code: first })
    d.handleKeyUp({ key: 'Control', code: second })
    t += 50
    assert.equal(d.handleKeyDown({ key: 'Control', code: second }), false)
    d.handleKeyUp({ key: 'Control', code: second })
    t += 50
    assert.equal(d.handleKeyDown({ key: 'Control', code: first }), false)
    assert.equal(triggers, 0)
    d.handleKeyUp({ key: 'Control', code: first })
    t += 50
    assert.equal(d.handleKeyDown({ key: 'Control', code: first }), false)
    d.handleKeyUp({ key: 'Control', code: first })
    t += 50
    assert.equal(d.handleKeyDown({ key: 'Control', code: second }), true)
    assert.equal(triggers, 1)
  }
})

test('缺少左右键身份时保守阻断，位置字段可明确恢复键身份', () => {
  for (const ambiguous of [{ key: 'Control' }, { key: 'Control', code: 'KeyA' }]) {
    let t = 1000
    const d = createDoubleCtrlDetector({ now: () => t })
    assert.equal(d.handleKeyDown(ambiguous), false)
    d.handleKeyUp(ambiguous)
    t += 50
    assert.equal(d.handleKeyDown(ctrlDown), false)
    d.handleKeyUp(ctrlUp)
    t += 50
    assert.equal(d.handleKeyDown(ctrlDown), false)
    d.handleKeyUp(ctrlUp)
    d.handleBlur()
    t += 50
    assert.equal(d.handleKeyDown(ctrlDown), false)
    d.handleKeyUp(ctrlUp)
    t += 50
    assert.equal(d.handleKeyDown(ctrlDown), true)
  }
  for (const location of [1, 2]) {
    let t = 0
    const d = createDoubleCtrlDetector({ now: () => t })
    const event = { key: 'Control', location }
    assert.equal(d.handleKeyDown(event), false)
    d.handleKeyUp(event)
    t = 100
    assert.equal(d.handleKeyDown(event), true)
  }
})

test('其它键抬起与无对应按下的 Ctrl 抬起打断半段序列', () => {
  for (const release of [{ key: 'a', code: 'KeyA' }, { key: 'Control', code: 'ControlRight' }]) {
    let t = 1000
    const d = createDoubleCtrlDetector({ now: () => t })
    d.handleKeyDown(ctrlDown); d.handleKeyUp(ctrlUp)
    d.handleKeyUp(release)
    t += 50
    assert.equal(d.handleKeyDown(ctrlDown), false)
    d.handleKeyUp(ctrlUp)
    t += 50
    assert.equal(d.handleKeyDown(ctrlDown), true)
  }
})

test('Ctrl 未释放时的重复按下不会留下可触发的半段序列', () => {
  let t = 1000
  let triggers = 0
  const d = createDoubleCtrlDetector({ now: () => t, onTrigger: () => triggers++ })
  d.handleKeyDown(ctrlDown)
  t += 50
  assert.equal(d.handleKeyDown(ctrlDown), false)
  d.handleKeyUp(ctrlUp)
  t += 50
  assert.equal(d.handleKeyDown(ctrlDown), false)
  d.handleKeyUp(ctrlUp)
  t += 50
  assert.equal(d.handleKeyDown(ctrlDown), true)
  assert.equal(triggers, 1)
  d.dispose()
  d.handleKeyUp(ctrlUp)
  t += 50
  assert.equal(d.handleKeyDown(ctrlDown), false)
})

test('只收到 compositionstart 也会取消半段快捷序列与在途填入', async () => {
  let t = 1000
  let triggers = 0
  const d = createDoubleCtrlDetector({ now: () => t, onTrigger: () => triggers++ })
  assert.equal(typeof d.handleCompositionStart, 'function')
  d.handleKeyDown(ctrlDown); d.handleKeyUp(ctrlUp)
  d.handleCompositionStart()
  t += 100
  assert.equal(d.handleKeyDown(ctrlDown), false)
  assert.equal(triggers, 0)
  let release
  let writes = 0
  const waiting = new Promise(resolve => { release = resolve })
  const c = createQuickFillController({ host: {
    supportsNativeKeys: true, supportsAtomicDraftCas: true,
    async getCurrentDraft() { return { sessionId: 's', focused: true, draftText: '', draftRevision: 1 } },
    async getInsights() { await waiting; return sampleInsights },
    async writeDraft() { writes++; return { ok: true } },
  } })
  assert.equal(typeof c.handleCompositionStart, 'function')
  const pending = c.requestFill()
  await Promise.resolve()
  c.handleCompositionStart()
  release()
  assert.equal((await pending).ok, false)
  assert.equal(writes, 0)
})

test('真正提交前的会话、焦点、空值与版本竞争由宿主原子拒绝', async () => {
  for (const race of ['sessionId', 'focused', 'draftText', 'draftRevision']) {
    let draft = { sessionId: 's', focused: true, draftText: '', draftRevision: 1 }
    let writes = 0
    let sends = 0
    const c = createQuickFillController({ host: {
      supportsNativeKeys: true, supportsAtomicDraftCas: true,
      async getCurrentDraft() { return { ...draft } },
      async getInsights() { return sampleInsights },
      async writeDraft(payload) {
        draft = { ...draft, [race]: { sessionId: 'other', focused: false, draftText: '已有文字', draftRevision: 2 }[race] }
        assert.deepEqual(payload.expected, { sessionId: 's', focused: true, draftText: '', draftRevision: 1 })
        if (payload.signal.aborted || Object.keys(payload.expected).some(key => draft[key] !== payload.expected[key])) {
          return { ok: false, reason: '原子提交条件不匹配' }
        }
        writes++
        return { ok: true }
      },
      async sendMessage() { sends++ },
    } })
    assert.equal((await c.requestFill()).ok, false, race)
    assert.equal(writes, 0)
    assert.equal(sends, 0)
  }
})

test('等待提交时失焦或释放取消写入，进行中的请求不重复派发', async () => {
  for (const abort of ['handleBlur', 'dispose']) {
    let release
    let entered
    let writes = 0
    let requests = 0
    const waiting = new Promise(resolve => { release = resolve })
    const atWrite = new Promise(resolve => { entered = resolve })
    const c = createQuickFillController({ host: {
      supportsNativeKeys: true, supportsAtomicDraftCas: true,
      async getCurrentDraft() { return { sessionId: 's', focused: true, draftText: '', draftRevision: 1 } },
      async getInsights() { return sampleInsights },
      async writeDraft(payload) {
        requests++
        entered()
        await waiting
        if (payload.signal.aborted) return { ok: false, reason: '取消后不得提交' }
        writes++
        return { ok: true }
      },
    } })
    const pending = c.requestFill()
    await atWrite
    assert.equal((await c.requestFill()).ok, false)
    c[abort]()
    release()
    const result = await pending
    assert.equal(result.ok, false)
    assert.match(result.reason, /取消/)
    assert.equal(requests, 1)
    assert.equal(writes, 0)
  }
})

test('宿主读取与写入异常均失败关闭，不自动发送', async () => {
  for (const method of ['getCurrentDraft', 'getInsights', 'writeDraft']) {
    let sends = 0
    const host = {
      supportsNativeKeys: true, supportsAtomicDraftCas: true,
      async getCurrentDraft() { return { sessionId: 's', focused: true, draftText: '', draftRevision: 1 } },
      async getInsights() { return sampleInsights },
      async writeDraft() { return { ok: true } },
      async sendMessage() { sends++ },
    }
    host[method] = async () => { throw new Error('宿主接口故障') }
    const result = await createQuickFillController({ host }).requestFill()
    assert.equal(result.ok, false)
    assert.equal(result.reason, '宿主接口故障')
    assert.equal(sends, 0)
  }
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

test('C1：ghost.json 的 quickFill 声明与核心常量一致，不声明 mcpApps 也不改最低版本', () => {
  const ghost = JSON.parse(fs.readFileSync(path.join(ROOT, 'ghost.json'), 'utf8'))
  assert.deepEqual(ghost.quickFill, JSON.parse(JSON.stringify(QUICK_FILL_DECLARATION)))
  assert.equal(ghost.quickFill.gesture, 'DoubleControl')
  assert.equal(ghost.quickFill.action, QUICK_FILL_ACTION_ID)
  assert.equal(ghost.mcpApps, undefined)
  assert.equal(ghost.minCindyVersion, '0.1.150')
  // 旧宿主忽略该字段：控制器在无通道时仍明确返回未接入
  assert.equal(createQuickFillController({ host: {} }).supported, false)
})

test('C4：探针接口形状满足只到待实测，永不因探针通过返回已验证', () => {
  assert.equal(resolveQuickFillStatus(undefined), 'unsupported')
  assert.equal(resolveQuickFillStatus({ supported: false }), 'unsupported')
  assert.equal(resolveQuickFillStatus({ supported: true }), 'unverified')
  assert.notEqual(resolveQuickFillStatus({ supported: true }), 'verified')
  assert.equal(quickFillStatusLabel('unsupported'), '未接入')
  assert.equal(quickFillStatusLabel('unverified'), '待实测')
  assert.equal(quickFillStatusLabel('verified'), '已验证')
})

test('C2/C3：宿主动作处理器返回带 expected 的写入指令并单点消费，不提供发送接口', async () => {
  const handler = createQuickFillHostHandler()
  const first = await handler(quickFillPayload())
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.supported, true)
  assert.equal(first.autoSend, false)
  assert.equal(first.quickFilled, true)
  assert.equal(first.status, 'unverified')
  assert.deepEqual(first.expected, {
    sessionId: QUICK_FILL_SESSION, focused: true, draftText: '', draftRevision: 3,
  })
  assert.deepEqual(first.command, { mode: 'replace', text: '完整修复指令', revision: 3 })
  assert.equal(typeof first.sendMessage, 'undefined')
  assert.equal(first.send, undefined)
  const second = await handler(quickFillPayload())
  assert.equal(second.ok, false)
  assert.equal(second.alreadyFilled, true)
  assert.match(second.reason, /已填入过/)
  assert.equal(second.command, undefined)
})

test('C2：宿主未声明原子草稿 CAS 时拒绝生成写入指令，不降级普通 setter', async () => {
  for (const capabilities of [
    undefined,
    {},
    { nativeKeys: true },
    { atomicDraftCas: true },
    { nativeKeys: true, atomicDraftCas: false },
  ]) {
    const handler = createQuickFillHostHandler()
    const r = await handler(quickFillPayload({ capabilities }))
    assert.equal(r.ok, false, JSON.stringify(capabilities))
    assert.equal(r.supported, false)
    assert.equal(r.status, 'unsupported')
    assert.equal(r.command, undefined)
    assert.equal(r.expected, undefined)
  }
})

test('C2：失焦、非空、缺版本、跨会话与错误动作均零写入', async () => {
  const cases = [
    { draft: { sessionId: QUICK_FILL_SESSION, focused: false, draftText: '', draftRevision: 3 } },
    { draft: { sessionId: QUICK_FILL_SESSION, focused: true, draftText: '已有草稿', draftRevision: 3 } },
    { draft: { sessionId: QUICK_FILL_SESSION, focused: true, draftText: '', draftRevision: undefined } },
    { draft: { sessionId: 'other-session', focused: true, draftText: '', draftRevision: 3 } },
    { sessionId: 'other-session' },
    { action: 'other:action' },
    { insights: [] },
  ]
  for (const overrides of cases) {
    const handler = createQuickFillHostHandler()
    const r = await handler(quickFillPayload(overrides))
    assert.equal(r.ok, false, JSON.stringify(overrides))
    assert.equal(r.command, undefined, JSON.stringify(overrides))
    assert.equal(r.quickFilled === true, false, JSON.stringify(overrides))
  }
})

test('C2/C3：控制器会话绑定、回调标记 quick_filled，重复触发不重复写入且不发送', async () => {
  const writes = []
  const markers = []
  let sends = 0
  const host = {
    supportsNativeKeys: true,
    supportsAtomicDraftCas: true,
    async getCurrentDraft() {
      return { sessionId: 'sid-bound', focused: true, draftText: '', draftRevision: 9 }
    },
    async getInsights(query) {
      assert.equal(query.sessionId, 'sid-bound')
      return sampleInsights
    },
    async writeDraft(payload) { writes.push(payload); return { ok: true } },
    async sendMessage() { sends++ },
  }
  const controller = createQuickFillController({
    host,
    sessionId: 'sid-bound',
    onQuickFilled: (payload) => markers.push(payload),
  })
  assert.equal((await controller.requestFill({ sessionId: 'sid-other' })).ok, false)
  assert.equal(writes.length, 0)
  const ok = await controller.requestFill({ sessionId: 'sid-bound' })
  assert.equal(ok.ok, true)
  assert.equal(ok.quickFilled, true)
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].expected, {
    sessionId: 'sid-bound', focused: true, draftText: '', draftRevision: 9,
  })
  assert.equal(markers.length, 1)
  assert.equal(markers[0].quickFilled, true)
  assert.equal(markers[0].suggestion.id, 'k1')
  const repeat = await controller.requestFill({ sessionId: 'sid-bound' })
  assert.equal(repeat.ok, false)
  assert.equal(repeat.alreadyFilled, true)
  assert.equal(writes.length, 1)
  assert.equal(sends, 0)
})

test('C2：写入返回失败或取消时不标记 quick_filled，后续仍可尝试', async () => {
  for (const outcome of [{ ok: false, reason: '原子提交条件不匹配' }, null]) {
    let writes = 0
    let markers = 0
    const controller = createQuickFillController({
      host: {
        supportsNativeKeys: true,
        supportsAtomicDraftCas: true,
        async getCurrentDraft() { return { sessionId: 's', focused: true, draftText: '', draftRevision: 1 } },
        async getInsights() { return sampleInsights },
        async writeDraft() { writes++; return outcome },
      },
      onQuickFilled: () => { markers++ },
    })
    const first = await controller.requestFill()
    assert.equal(first.ok, false)
    assert.equal(first.quickFilled, false)
    assert.equal(markers, 0)
    assert.equal(writes, 1)
  }
  let writes = 0
  const controller = createQuickFillController({
    host: {
      supportsNativeKeys: true,
      supportsAtomicDraftCas: true,
      async getCurrentDraft() { return { sessionId: 's', focused: true, draftText: '', draftRevision: 1 } },
      async getInsights() { return sampleInsights },
      async writeDraft(payload) { if (!payload.signal.aborted) writes++; return { ok: !payload.signal.aborted, reason: '填入已取消' } },
    },
  })
  const pending = controller.requestFill()
  controller.handleBlur()
  return pending.then((r) => {
    assert.equal(r.ok, false)
    assert.match(r.reason, /取消/)
    assert.equal(writes, 0)
  })
})

test('C2：main.js 把宿主 quick-fill-action 转给私有方法并回传结果，不自行写入', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  let handler = null
  const sent = []
  const requests = []
  let failNext = false
  const cindy = {
    onHostMessage(fn) { handler = fn },
    send(msg) { sent.push(msg) },
    node: {
      async request(req) {
        requests.push(req)
        if (failNext) throw new Error('bridge down')
        return { ok: true, result: { ok: true, supported: false, status: 'unsupported', reason: '未接入：桩' } }
      },
    },
  }
  vm.runInNewContext(source, { cindy, console, setInterval, clearInterval })
  await handler({ type: 'quick-fill-action', callId: 'qf-1', data: quickFillPayload() })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'carlos/quick-fill')
  assert.equal(requests[0].params.sessionId, QUICK_FILL_SESSION)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'quick-fill-result')
  assert.equal(sent[0].callId, 'qf-1')
  assert.equal(sent[0].result.reason, '未接入：桩')
  failNext = true
  await handler({ type: 'quick-fill-action', callId: 'qf-2', data: quickFillPayload() })
  assert.equal(sent.length, 2)
  assert.equal(sent[1].result.ok, false)
  assert.equal(sent[1].result.autoSend, false)
})

test('C2：carlos/quick-fill 私有方法只在宿主托管进程可用，真实返回 expected 与 command', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-quick-fill-'))
  const env = { CARLOS_FLOW_HOME: home, CARLOS_JUDGE: '' }
  const hosted = startMcpClient({ entry: path.join(ROOT, 'src', 'index.js'), cwd: ROOT, env, surface: 'default', nodeArgs: HOST_MANAGED_NODE_ARGS })
  const direct = startMcpClient({ entry: path.join(ROOT, 'src', 'index.js'), cwd: ROOT, env, surface: 'default' })
  try {
    await hosted.initialize()
    await direct.initialize()
    const okRes = await hosted.request('carlos/quick-fill', quickFillPayload())
    assert.equal(okRes.error, undefined, JSON.stringify(okRes))
    assert.equal(okRes.result.ok, true)
    assert.deepEqual(okRes.result.expected, {
      sessionId: QUICK_FILL_SESSION, focused: true, draftText: '', draftRevision: 3,
    })
    assert.deepEqual(okRes.result.command, { mode: 'replace', text: '完整修复指令', revision: 3 })
    assert.equal(okRes.result.autoSend, false)
    const refused = await hosted.request('carlos/quick-fill', quickFillPayload({
      capabilities: { nativeKeys: true, atomicDraftCas: false },
      draft: { sessionId: QUICK_FILL_SESSION, focused: true, draftText: '', draftRevision: 3 },
    }))
    assert.equal(refused.result.ok, false)
    assert.equal(refused.result.supported, false)
    const blocked = await direct.request('carlos/quick-fill', quickFillPayload())
    assert.equal(blocked.error && blocked.error.code, -32601)
  } finally {
    try { await hosted.close() } catch {}
    try { await direct.close() } catch {}
    try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
  }
})
