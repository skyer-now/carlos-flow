// ui/quick-fill-core.js — 宿主无关的双击 Ctrl 快捷填入控制器
//
// 边界：
// 1. 不注册全局键盘监听、不创建常驻进程、不打开独立面板；
// 2. 只接收宿主转交的原生按键事件，写入也只走宿主提供的当前输入框接口；
// 3. 宿主没有可验证的原生按键/草稿通道时，明确返回 supported:false（未接入）；
// 4. 只在当前输入框为空草稿时填入，不覆盖已有文字，不自动发送。

export const DEFAULT_DOUBLE_CTRL_INTERVAL_MS = 400
export const QUICK_FILL_UNSUPPORTED_REASON = '未接入：宿主未提供原生按键与当前输入框安全写入通道'
export const QUICK_FILL_ACTION_ID = 'carlos-flow:quick-fill'
export const QUICK_FILL_HOST_EVENT = 'quick-fill-action'
// 与 ghost.json.quickFill 保持一致；宿主在旧版本中忽略未知顶层字段，不触发清单拒绝。
export const QUICK_FILL_DECLARATION = Object.freeze({
  schemaVersion: 1,
  action: QUICK_FILL_ACTION_ID,
  hostEvent: QUICK_FILL_HOST_EVENT,
  gesture: 'DoubleControl',
  placement: 'composer.input',
  composerAction: 'inline',
  requires: ['nativeKeys', 'atomicDraftCas'],
  writesDraftOnly: true,
  autoSend: false,
})
export const QUICK_FILL_HOST_CONTRACT = Object.freeze({
  nativeKeys: 'supportsNativeKeys === true',
  currentDraft: 'getCurrentDraft()',
  writeDraft: 'supportsAtomicDraftCas === true；writeDraft({sessionId, expected:{sessionId, focused:true, draftText:"", draftRevision}, signal}) 必须原子比较并拒绝取消',
  insights: 'getInsights({sessionId})',
})

/**
 * 探针结果到能力矩阵状态的映射：接口形状满足只到「待实测」(unverified)，
 * 永不因探针通过就返回 verified；真实宿主验收后由人工/证据链路另行升级。
 */
export function resolveQuickFillStatus(probe) {
  return probe && probe.supported === true ? 'unverified' : 'unsupported'
}

export function quickFillStatusLabel(status) {
  if (status === 'verified') return '已验证'
  if (status === 'unverified') return '待实测'
  return '未接入'
}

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
  let lastDownAt = null
  const heldControls = new Set()
  let uncertainControlState = false
  let disposed = false

  const controlIdentity = (event) => {
    if (event.code === 'ControlLeft' || event.code === 'ControlRight') return event.code
    if (event.key === 'Control' && (event.code == null || event.code === '')) {
      if (event.location === 1) return 'ControlLeft'
      if (event.location === 2) return 'ControlRight'
    }
    return null
  }
  const interrupted = (event) => event.repeat === true || event.isComposing === true ||
    event.altKey === true || event.metaKey === true || event.shiftKey === true
  const reset = () => {
    lastDownAt = null
    heldControls.clear()
    uncertainControlState = false
  }

  return {
    handleKeyDown(event) {
      if (disposed || !event) return false
      if (!isControlKeyEvent(event)) { lastDownAt = null; return false }
      const key = controlIdentity(event)
      // 不能判定左右键时无法证明全部释放；等明确失焦后才重新计数。
      if (!key) { uncertainControlState = true; lastDownAt = null; return false }
      const alreadyHeld = heldControls.size > 0
      heldControls.add(key)
      if (interrupted(event) || alreadyHeld || uncertainControlState) {
        lastDownAt = null
        return false
      }
      const t = now()
      if (!Number.isFinite(t) || t < 0 || (lastDownAt !== null && t < lastDownAt)) {
        lastDownAt = null
        return false
      }
      if (lastDownAt !== null && t - lastDownAt <= intervalMs) {
        lastDownAt = null
        onTrigger()
        return true
      }
      lastDownAt = t
      return false
    },
    handleKeyUp(event) {
      if (disposed || !event) return
      if (!isControlKeyEvent(event)) { lastDownAt = null; return }
      const key = controlIdentity(event)
      if (!key) { uncertainControlState = true; lastDownAt = null; return }
      if (!heldControls.has(key) || interrupted(event)) lastDownAt = null
      heldControls.delete(key)
    },
    handleCompositionStart() {
      lastDownAt = null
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
 * host 必须提供原生事件、即时草稿与同会话建议；writeDraft 必须履行
 * QUICK_FILL_HOST_CONTRACT 中的原子 CAS/取消合同，不得用普通 setter 或延迟快照冒充。
 * 宿主还需转交按下、抬起、compositionstart、失焦与释放；不在这里注册监听。
 * 任一能力缺失都返回 supported:false，探针只检查声明形状，不代替真实宿主验收。
 */
function suggestionConsumeKey(sessionId, suggestion) {
  return `${sessionId || ''}\u0000${suggestion.id || ''}\u0000${suggestion.text || ''}`
}

export function createQuickFillController(options = {}) {
  const host = options.host
  const probe = probeHostQuickFillCapability(host)
  const supported = probe.supported
  const boundSessionId = typeof options.sessionId === 'string' && options.sessionId.trim() ? options.sessionId.trim() : ''
  const consumedKeys = options.consumedKeys &&
    typeof options.consumedKeys.has === 'function' && typeof options.consumedKeys.add === 'function'
    ? options.consumedKeys
    : new Set()
  const onQuickFilled = typeof options.onQuickFilled === 'function' ? options.onQuickFilled : null
  if (!supported) {
    return {
      supported: false,
      reason: probe.reason,
      probe,
      sessionId: boundSessionId,
      handleKeyDown() { return false },
      handleKeyUp() {},
      handleCompositionStart() {},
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
  const sessionMismatch = (draft, requestedSessionId) => {
    if (requestedSessionId && draft.sessionId !== requestedSessionId) return '会话不匹配，不填入'
    if (boundSessionId && draft.sessionId !== boundSessionId) return '会话不匹配，不填入'
    return ''
  }

  const requestFill = async (requestOptions) => {
    if (disposed) return { ok: false, reason: '控制器已释放' }
    if (filling) return { ok: false, reason: '上一次填入尚未完成' }
    const explicitIndex = typeof requestOptions === 'number'
      ? requestOptions
      : (requestOptions && typeof requestOptions === 'object' && Number.isInteger(requestOptions.index) ? requestOptions.index : undefined)
    const requestedSessionId = requestOptions && typeof requestOptions === 'object' && !Array.isArray(requestOptions) &&
      typeof requestOptions.sessionId === 'string' && requestOptions.sessionId.trim()
      ? requestOptions.sessionId.trim()
      : ''
    filling = true
    const token = generation
    const controller = new AbortController()
    inflight = controller
    const cancelled = () => disposed || generation !== token || controller.signal.aborted
    try {
      const draft = await host.getCurrentDraft()
      if (cancelled()) return { ok: false, reason: '填入已取消' }
      const mismatch = sessionMismatch(draft, requestedSessionId)
      if (mismatch) return { ok: false, reason: mismatch }
      const check = canApplySuggestion(draft)
      if (!check.ok) return { ok: false, reason: check.reason }
      const insightQuery = { sessionId: draft.sessionId, signal: controller.signal }
      if (Number.isFinite(options.cardTs)) insightQuery.cardTs = options.cardTs
      const insights = await host.getInsights(insightQuery)
      if (cancelled()) return { ok: false, reason: '填入已取消' }
      const suggestion = getInsightSuggestion(insights, Number.isInteger(explicitIndex) ? explicitIndex : 0)
      if (!suggestion) return { ok: false, reason: '当前没有可填入的建议' }
      // await 后必须重读；检查与真正写入之间仍由宿主原子 CAS 承担，不能用普通 setter 冒充。
      const latest = await host.getCurrentDraft()
      if (cancelled()) return { ok: false, reason: '填入已取消' }
      const latestMismatch = sessionMismatch(latest, requestedSessionId)
      if (latestMismatch) return { ok: false, reason: latestMismatch }
      const latestCheck = canApplySuggestion(latest)
      if (!latestCheck.ok) return { ok: false, reason: latestCheck.reason }
      if (latest.sessionId !== draft.sessionId || latest.draftRevision !== draft.draftRevision) return { ok: false, reason: '会话或草稿版本已变化' }
      const consumeKey = suggestionConsumeKey(latest.sessionId, suggestion)
      if (consumedKeys.has(consumeKey)) return { ok: false, reason: '该建议已填入过，不重复填入', alreadyFilled: true }
      const command = buildDraftCommand(suggestion.text, latest.draftRevision, 'replace')
      const result = await host.writeDraft({
        sessionId: latest.sessionId,
        expected: { sessionId: latest.sessionId, focused: true, draftText: '', draftRevision: latest.draftRevision },
        signal: controller.signal,
        command,
        text: suggestion.text,
        insightId: suggestion.id,
      })
      const written = result?.ok === true
      if (written) {
        consumedKeys.add(consumeKey)
        if (onQuickFilled) {
          try {
            onQuickFilled({
              sessionId: latest.sessionId,
              suggestion: { ...suggestion },
              quickFilled: true,
              ...(Number.isFinite(options.cardTs) ? { cardTs: options.cardTs } : {}),
            })
          } catch (_) { /* 回调失败不影响已确认的写入结果 */ }
        }
      }
      if (cancelled()) return { ok: false, reason: '填入已取消', result, quickFilled: written }
      if (!written) {
        const reason = result && typeof result.reason === 'string' && result.reason ? result.reason : '宿主拒绝写入'
        return { ok: false, reason, suggestion, result, quickFilled: false }
      }
      return { ok: true, suggestion, result, quickFilled: true }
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
    onTrigger: () => { void requestFill(boundSessionId ? { sessionId: boundSessionId } : undefined) },
  })

  return {
    supported: true,
    reason: '',
    probe,
    sessionId: boundSessionId,
    handleKeyDown(event) { return detector.handleKeyDown(event) },
    handleKeyUp(event) { detector.handleKeyUp(event) },
    handleCompositionStart() { cancel(); detector.handleCompositionStart() },
    handleBlur() { cancel(); detector.handleBlur() },
    requestFill,
    dispose() { disposed = true; cancel(); detector.dispose() },
  }
}

const MAX_QUICK_FILL_SESSIONS = 64
const MAX_QUICK_FILL_INSIGHTS = 8
const MAX_QUICK_FILL_TEXT = 128000

function isPlainRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function getSessionConsumed(map, sessionId) {
  let keys = map.get(sessionId)
  if (!keys) {
    if (map.size >= MAX_QUICK_FILL_SESSIONS) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
    keys = new Set()
    map.set(sessionId, keys)
  }
  return keys
}

/**
 * 宿主转交动作处理器（Node 侧与纯测试共用；不访问文件/网络、不发送消息）。
 * 输入是宿主转交的本次快照与能力声明；输出是写入指令（expected + command）或拒绝原因。
 * 真实写入与 expected 原子核对必须由宿主执行，本处理器只负责判定，不冒充宿主写入。
 */
export function createQuickFillHostHandler() {
  const consumedBySession = new Map()
  return async function handle(payload) {
    const reply = (ok, extra = {}) => ({
      ok,
      action: QUICK_FILL_ACTION_ID,
      supported: false,
      autoSend: false,
      ...extra,
    })
    try {
      if (!isPlainRecord(payload)) return reply(false, { reason: '请求格式无效' })
      if (payload.action !== QUICK_FILL_ACTION_ID) return reply(false, { reason: '未知快捷填入动作' })
      const sessionId = typeof payload.sessionId === 'string' && payload.sessionId.trim() && payload.sessionId.length <= 256
        ? payload.sessionId.trim()
        : ''
      if (!sessionId) return reply(false, { reason: '缺少当前会话身份' })
      const snapshot = isPlainRecord(payload.draft) ? payload.draft : null
      if (!snapshot) return reply(false, { reason: '缺少当前输入框状态' })
      const draftText = typeof snapshot.draftText === 'string' ? snapshot.draftText.slice(0, MAX_QUICK_FILL_TEXT) : snapshot.draftText
      const insights = Array.isArray(payload.insights) ? payload.insights.slice(0, MAX_QUICK_FILL_INSIGHTS) : []
      const capabilities = isPlainRecord(payload.capabilities) ? payload.capabilities : {}
      const consumedKeys = getSessionConsumed(consumedBySession, sessionId)
      let writeOutcome = null
      const host = {
        // 只有宿主显式声明 true 才算具备；缺失或伪造字段一律按不支持处理。
        supportsNativeKeys: capabilities.nativeKeys === true,
        supportsAtomicDraftCas: capabilities.atomicDraftCas === true,
        async getCurrentDraft() {
          return {
            sessionId: snapshot.sessionId,
            focused: snapshot.focused,
            draftText: typeof draftText === 'string' ? draftText : '',
            draftRevision: snapshot.draftRevision,
          }
        },
        async getInsights(query) {
          if (!query || query.sessionId !== sessionId) return []
          return insights
        },
        async writeDraft(request) {
          if (!isPlainRecord(request) || !request.signal || request.signal.aborted) {
            return { ok: false, reason: '填入已取消' }
          }
          const expected = request.expected
          if (!isPlainRecord(expected) ||
              expected.sessionId !== sessionId ||
              expected.focused !== true ||
              expected.draftText !== '' ||
              !Number.isFinite(expected.draftRevision)) {
            return { ok: false, reason: '宿主未声明 expected 原子校验，拒绝写入' }
          }
          if (snapshot.sessionId !== expected.sessionId ||
              snapshot.focused !== true ||
              snapshot.draftText !== '' ||
              snapshot.draftRevision !== expected.draftRevision) {
            return { ok: false, reason: '草稿原子条件不满足' }
          }
          if (!isPlainRecord(request.command) || request.command.mode !== 'replace' ||
              request.command.revision !== expected.draftRevision ||
              typeof request.command.text !== 'string' || !request.command.text.trim()) {
            return { ok: false, reason: '写入命令无效' }
          }
          writeOutcome = {
            expected: {
              sessionId: expected.sessionId,
              focused: expected.focused,
              draftText: expected.draftText,
              draftRevision: expected.draftRevision,
            },
            command: { mode: request.command.mode, text: request.command.text, revision: request.command.revision },
          }
          return { ok: true }
        },
      }
      const controller = createQuickFillController({
        host,
        sessionId,
        consumedKeys,
        ...(Number.isFinite(payload.cardTs) ? { cardTs: payload.cardTs } : {}),
      })
      const status = resolveQuickFillStatus(controller.probe || probeHostQuickFillCapability(host))
      if (!controller.supported) {
        return reply(false, { supported: false, status, reason: controller.reason })
      }
      const result = await controller.requestFill({ sessionId })
      if (!result.ok) {
        return reply(false, {
          supported: true,
          status,
          reason: result.reason || '未写入',
          ...(result.alreadyFilled === true ? { alreadyFilled: true } : {}),
          ...(result.quickFilled === true ? { quickFilled: true } : {}),
        })
      }
      if (!writeOutcome) return reply(false, { supported: true, status, reason: '未产生写入指令' })
      return reply(true, {
        supported: true,
        status,
        sessionId,
        expected: writeOutcome.expected,
        command: writeOutcome.command,
        suggestion: {
          id: result.suggestion.id,
          tag: result.suggestion.tag,
          mode: result.suggestion.mode,
        },
        quickFilled: true,
      })
    } catch (_e) {
      return reply(false, { reason: '快捷填入处理异常' })
    }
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
