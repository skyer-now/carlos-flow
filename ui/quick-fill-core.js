// ui/quick-fill-core.js — 宿主无关的双击 Ctrl 快捷填入控制器
//
// 边界：
// 1. 不注册全局键盘监听、不创建常驻进程、不打开独立面板；
// 2. 只接收宿主转交的原生按键事件，写入也只走宿主提供的当前输入框接口；
// 3. 宿主没有可验证的原生按键/草稿通道时，明确返回 supported:false（未接入）；
// 4. 只在当前输入框为空草稿时填入，不覆盖已有文字，不自动发送。

export const DEFAULT_DOUBLE_CTRL_INTERVAL_MS = 400
export const QUICK_FILL_UNSUPPORTED_REASON = '未接入：宿主未提供原生按键与当前输入框安全写入通道'
export const QUICK_FILL_HOST_CONTRACT = Object.freeze({
  nativeKeys: 'supportsNativeKeys === true',
  currentDraft: 'getCurrentDraft()',
  writeDraft: 'supportsAtomicDraftCas === true；writeDraft({sessionId, expected:{sessionId, focused:true, draftText:"", draftRevision}, signal}) 必须原子比较并拒绝取消',
  insights: 'getInsights({sessionId})',
})

/**
 * 宿主原生快捷填入通道探针：逐项检查必须由宿主显式提供的接口。
 * 只读检查，不注册监听、不创建面板、不自动发送。
 */
export function probeHostQuickFillCapability(host) {
  const checks = {
    nativeKeys: Boolean(host && host.supportsNativeKeys === true),
    currentDraft: Boolean(host && typeof host.getCurrentDraft === 'function'),
    writeDraft: Boolean(host && typeof host.writeDraft === 'function' && host.supportsAtomicDraftCas === true),
    insights: Boolean(host && typeof host.getInsights === 'function'),
  }
  const missing = Object.keys(checks).filter((key) => !checks[key])
  const supported = missing.length === 0
  const reason = supported
    ? ''
    : (host ? `${QUICK_FILL_UNSUPPORTED_REASON}（缺少：${missing.join('、')}）` : QUICK_FILL_UNSUPPORTED_REASON)
  return { supported, checks, missing, reason, contract: QUICK_FILL_HOST_CONTRACT }
}

export function isControlKeyEvent(event) {
  if (!event || typeof event !== 'object') return false
  return event.key === 'Control' || event.code === 'ControlLeft' || event.code === 'ControlRight'
}

/** 纯检测器：由宿主把按键事件传进来，不自行绑定任何全局监听。 */
export function createDoubleCtrlDetector(options = {}) {
  const onTrigger = typeof options.onTrigger === 'function' ? options.onTrigger : () => {}
  const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0
    ? options.intervalMs
    : DEFAULT_DOUBLE_CTRL_INTERVAL_MS
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  let lastDownAt = 0
  let controlDown = false
  let otherKeySince = false
  let disposed = false

  const reset = () => {
    lastDownAt = 0
    controlDown = false
    otherKeySince = false
  }

  return {
    handleKeyDown(event) {
      if (disposed || !event) return false
      if (event.repeat === true || event.isComposing === true) return false
      if (isControlKeyEvent(event)) {
        if (controlDown) return false
        controlDown = true
        const t = now()
        if (!otherKeySince && lastDownAt > 0 && t - lastDownAt <= intervalMs) {
          lastDownAt = 0
          otherKeySince = false
          onTrigger()
          return true
        }
        lastDownAt = t
        otherKeySince = false
        return false
      }
      otherKeySince = true
      lastDownAt = 0
      return false
    },
    handleKeyUp(event) {
      if (disposed || !event) return
      if (isControlKeyEvent(event)) controlDown = false
    },
    handleBlur() {
      reset()
    },
    dispose() {
      disposed = true
      reset()
    },
  }
}

export function getInsightSuggestion(insights, index = 0) {
  if (!Array.isArray(insights) || insights.length === 0) return null
  const safeIndex = Number.isInteger(index) && index >= 0 && index < insights.length ? index : 0
  const item = insights[safeIndex]
  if (!item || typeof item !== 'object') return null
  const text = typeof item.prompt === 'string' && item.prompt.trim()
    ? item.prompt.trim()
    : (typeof item.send === 'string' && item.send.trim() ? item.send.trim() : '')
  if (!text) return null
  return {
    id: item.id || '',
    text,
    tag: typeof item.tag === 'string' ? item.tag : '',
    mode: item.mode === 'guide' ? 'guide' : 'pro',
  }
}

export function buildDraftCommand(text, revision, mode = 'replace') {
  const content = String(text == null ? '' : text)
  if (!content.trim()) throw new Error('建议内容不能为空')
  if (mode === 'append') return { mode: 'append', text: content }
  if (!Number.isFinite(revision)) throw new Error('替换草稿必须提供有效 revision')
  return { mode: 'replace', text: content, revision }
}

export function canApplySuggestion(draft) {
  if (!draft || typeof draft !== 'object') return { ok: false, reason: '缺少当前输入框状态' }
  if (draft.focused !== true) return { ok: false, reason: '当前输入框未明确聚焦' }
  if (typeof draft.draftText !== 'string' || draft.draftText !== '') {
    return { ok: false, reason: '当前输入框已有文字，不覆盖' }
  }
  if (!Number.isFinite(draft.draftRevision)) return { ok: false, reason: '缺少草稿版本号，无法安全写入' }
  if (!draft.sessionId) return { ok: false, reason: '缺少当前会话身份' }
  return { ok: true }
}

/**
 * 创建快捷填入控制器。
 * host 需要提供：supportsNativeKeys:true、getCurrentDraft()、writeDraft({sessionId, command, text})、getInsights()
 * 任一缺失都返回 supported:false，不伪造可用能力。
 */
export function createQuickFillController(options = {}) {
  const host = options.host
  const probe = probeHostQuickFillCapability(host)
  const supported = probe.supported
  if (!supported) {
    return {
      supported: false,
      reason: probe.reason,
      probe,
      handleKeyDown() { return false },
      handleKeyUp() {},
      handleBlur() {},
      requestFill() { return Promise.resolve({ ok: false, reason: QUICK_FILL_UNSUPPORTED_REASON }) },
      dispose() {},
    }
  }

  const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0
    ? options.intervalMs
    : DEFAULT_DOUBLE_CTRL_INTERVAL_MS
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  let filling = false
  let disposed = false
  let generation = 0
  let inflight = null
  const cancel = () => { generation++; inflight?.abort() }

  const requestFill = async (explicitIndex) => {
    if (disposed) return { ok: false, reason: '控制器已释放' }
    if (filling) return { ok: false, reason: '上一次填入尚未完成' }
    filling = true
    const token = generation
    const controller = new AbortController()
    inflight = controller
    const cancelled = () => disposed || generation !== token || controller.signal.aborted
    try {
      const draft = await host.getCurrentDraft()
      if (cancelled()) return { ok: false, reason: '填入已取消' }
      const check = canApplySuggestion(draft)
      if (!check.ok) return { ok: false, reason: check.reason }
      const insights = await host.getInsights({ sessionId: draft.sessionId, signal: controller.signal })
      if (cancelled()) return { ok: false, reason: '填入已取消' }
      const suggestion = getInsightSuggestion(insights, Number.isInteger(explicitIndex) ? explicitIndex : 0)
      if (!suggestion) return { ok: false, reason: '当前没有可填入的建议' }
      // await 后必须重读；检查与真正写入之间仍由宿主原子 CAS 承担，不能用普通 setter 冒充。
      const latest = await host.getCurrentDraft()
      if (cancelled()) return { ok: false, reason: '填入已取消' }
      const latestCheck = canApplySuggestion(latest)
      if (!latestCheck.ok) return { ok: false, reason: latestCheck.reason }
      if (latest.sessionId !== draft.sessionId || latest.draftRevision !== draft.draftRevision) return { ok: false, reason: '会话或草稿版本已变化' }
      const command = buildDraftCommand(suggestion.text, latest.draftRevision, 'replace')
      const result = await host.writeDraft({
        sessionId: latest.sessionId,
        expected: { sessionId: latest.sessionId, focused: true, draftText: '', draftRevision: latest.draftRevision },
        signal: controller.signal,
        command,
        text: suggestion.text,
        insightId: suggestion.id,
      })
      if (cancelled()) return { ok: false, reason: '填入已取消', result }
      return { ok: result?.ok === true, suggestion, result }
    } catch (e) {
      return { ok: false, reason: e && e.message ? e.message : String(e) }
    } finally {
      filling = false
      if (inflight === controller) inflight = null
    }
  }

  const detector = createDoubleCtrlDetector({
    intervalMs,
    now,
    onTrigger: () => { void requestFill() },
  })

  return {
    supported: true,
    reason: '',
    handleKeyDown(event) { return detector.handleKeyDown(event) },
    handleKeyUp(event) { detector.handleKeyUp(event) },
    handleBlur() { cancel(); detector.handleBlur() },
    requestFill,
    dispose() { disposed = true; cancel(); detector.dispose() },
  }
}

export function applySuggestionToInput(input, text) {
  if (!input || typeof input !== 'object') return false
  if (typeof input.value !== 'string' && typeof input.value !== 'number') return false
  input.value = String(text == null ? '' : text)
  if (typeof input.dispatchEvent === 'function') {
    const EventCtor = typeof globalThis !== 'undefined' && typeof globalThis.Event === 'function'
      ? globalThis.Event
      : null
    if (EventCtor) input.dispatchEvent(new EventCtor('input', { bubbles: true }))
  }
  return true
}
