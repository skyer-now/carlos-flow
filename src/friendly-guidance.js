// 面向用户的统一故障提示：发生了什么 / 为什么 / 你现在该怎么做。
//
// 小白模式（state.mode === 'guide'）使用通俗说法并附可直接复制给 AI 的修复指令；
// 专业模式使用规范术语。提示放在拦截返回或工具结果本身里，保证模型读到的就是
// 可以转述给用户的话；默认按专业模式输出，避免未读取到模式时丢失技术细节。

export function guidanceMode(mode) {
  return mode === 'guide' ? 'guide' : 'pro'
}

function shortList(items) {
  const list = (Array.isArray(items) ? items : items ? [items] : [])
    .filter((x) => x !== undefined && x !== null && String(x).trim())
    .map((x) => String(x).trim())
  if (!list.length) return ''
  const shown = list.slice(0, 5).join('、')
  return list.length > 5 ? `${shown} 等 ${list.length} 项` : shown
}

function confirmHint(confirmCode, ttlMs) {
  if (!confirmCode) return ''
  const minutes = Math.max(1, Math.round((Number(ttlMs) || 600000) / 60000))
  return `如果确定要放行这一次操作，请用户本人在对话里回复「确认 ${confirmCode}」（${minutes} 分钟内有效，只放行原操作一次）；收到确认后再原样重试。Agent 不能代替用户确认。`
}

function section(what, why, how) {
  return `【发生了什么】${what}\n【为什么】${why}\n【你现在该怎么做】${how}`
}

const SCENE_ALIASES = Object.freeze({
  no_record: 'no_card',
  missing_card: 'no_card',
  no_card: 'no_card',
  auditor_read_only: 'auditor_readonly',
  auditor_readonly: 'auditor_readonly',
  auditor_write_blocked: 'auditor_readonly',
  cross_review: 'cross_review_pending',
  cross_review_incomplete: 'cross_review_pending',
  cross_review_pending: 'cross_review_pending',
  stale_verify: 'verify_stale',
  verify_expired: 'verify_stale',
  verify_stale: 'verify_stale',
  verify_failed: 'verify_failed',
  scope_violation: 'scope_violation',
  sensitive_file: 'sensitive_file',
  activation_pending: 'activation_pending',
})

function normalizeScene(scene) {
  return SCENE_ALIASES[String(scene || '').trim()] || String(scene || '').trim()
}

function aiFixPrompt(scene, options = {}) {
  const missing = shortList(options.missing)
  if (scene === 'verify_failed') {
    return '请按失败信息修复代码，然后重新调用 flow_run_verify 验证；不要修改测试或伪造通过结果。'
  }
  if (scene === 'scope_violation') {
    return '请先说明为什么需要修改这些范围外的文件；等我明确同意把文件加入任务卡 scope/new_files 后再修改，否则先撤销越界改动。'
  }
  if (scene === 'sensitive_file') {
    return '请停止直接修改敏感文件，改由用户在本机手动编辑；如果你认为确实需要改，请先征求用户明确确认。'
  }
  if (scene === 'activation_pending') {
    return `请先补齐任务卡缺失字段${missing ? `（${missing}）` : ''}，重新调用 flow_submit_requirement 提交后继续；不要先改代码。`
  }
  if (scene === 'no_card') {
    return '请先调用 flow_submit_requirement 提交任务卡，写清目标、授权范围、验收标准与 verify.cmd；开卡前不要修改代码。'
  }
  if (scene === 'auditor_readonly') {
    return '当前是 auditor 只读审查角色：请只做只读审查并提交审查结论；如需修改代码，请切换/重新领取 executor 角色后再改。'
  }
  if (scene === 'cross_review_pending') {
    return '请先完成 Standards 与 Spec 两项独立交叉复核并提交当前任务卡的审查结论，补齐后再记录 PASS。'
  }
  if (scene === 'verify_stale') {
    return '请重新调用 flow_run_verify(force:true) 取得当前代码的新验证证据，再记录裁定。'
  }
  return '请按上面的说明处理后再继续。'
}

/**
 * 生成统一三段式故障提示。
 * @param {'verify_failed'|'scope_violation'|'sensitive_file'|'activation_pending'|'no_card'|'auditor_readonly'|'cross_review_pending'|'verify_stale'} scene
 * @param {object} [options]
 * @returns {string}
 */
export function friendlyGuidance(sceneInput, options = {}) {
  const scene = normalizeScene(sceneInput)
  const mode = guidanceMode(options.mode)
  const guide = mode === 'guide'
  const file = String(options.file || '').trim()
  const files = shortList(options.files && options.files.length ? options.files : options.file)
  const missing = shortList(options.missing)
  const command = String(options.command || '').trim()
  const exitCode = options.exitCode
  const technical = String(options.technicalMessage || '').trim()
  const confirm = confirmHint(options.confirmCode, options.ttlMs)
  let text

  if (scene === 'verify_failed') {
    const cmdPart = command ? `验证命令 ${command}` : '验证命令'
    const codePart = Number.isInteger(exitCode) ? `（退出码 ${exitCode}）` : ''
    if (guide) {
      text = section(
        '这次验证没有通过，Carlos 暂时不能把任务算作完成。',
        `${cmdPart} 返回了失败${codePart}，说明当前改动还有错误，或者没有达到任务卡上写的要求。`,
        '把失败输出里的第一条错误发给我，或直接说“按失败信息修一下”；修好后重新运行验证，通过后再记录完成。不要通过修改测试或伪造结果来绕过验证。',
      )
    } else {
      text = section(
        `验证命令执行失败${codePart}，PASS 裁定被阻断。`,
        `${cmdPart} 返回非零退出码，当前改动未满足验收标准或测试未通过。`,
        '依据 stderr 的首个错误（文件:行）修复实现，再调用 flow_run_verify 重新取证；禁止修改测试或伪造通过证据。',
      )
    }
  } else if (scene === 'scope_violation') {
    const target = files || (guide ? '任务卡授权范围之外的文件' : 'scope/new_files 之外的目标')
    const scopePart = files ? `：${target}` : ''
    if (guide) {
      text = section(
        `这次改动碰到了任务卡没有授权的文件${scopePart}，Carlos 已经拦下。`,
        '任务卡只允许修改卡上列出的范围（scope 和 new_files），白名单外的文件属于越界改动。',
        '如果这些文件确实需要修改，请告诉我把它们加入任务卡范围后再继续；如果不需要，请撤销这些文件的改动，只保留授权范围内的修改。' +
          (confirm ? `\n${confirm}` : ''),
      )
    } else {
      text = section(
        `写入目标不在当前任务卡授权范围（scope/new_files）内${scopePart}，门禁已阻断。`,
        'scope_violation：白名单未覆盖该路径，越界写入会破坏任务卡的变更边界。',
        '追加任务卡 scope/new_files 并取得用户确认（flow_submit_requirement），或撤销越界文件后仅在授权范围内修改。' +
          (confirm ? `\n${confirm}` : ''),
      )
    }
  } else if (scene === 'sensitive_file') {
    const target = file || files
    const targetPart = target ? `：${target}` : ''
    if (guide) {
      text = section(
        `Carlos 拦下了对敏感文件的修改${targetPart}。`,
        '这类文件可能保存账号密钥、凭据或受保护的宿主配置，随便写入可能泄露密钥或弄坏关键设置。',
        '不要复制或粘贴密钥内容；告诉我你要改哪项配置，由你在本机手动修改。' +
          (confirm ? `\n${confirm}` : '如果确实需要修改这个文件，请先自己确认后再操作。'),
      )
    } else {
      text = section(
        `目标命中凭据/敏感文件保护规则${targetPart}，写入已被门禁阻断。`,
        '这是受保护的密钥、宿主配置、Git 核心目录或项目声明的敏感路径，门禁禁止 Agent 直接修改。',
        '移除对该文件的写入，改由用户在本机手动修改；如获用户明确授权，按门禁确认流程放行一次。' +
          (confirm ? `\n${confirm}` : ''),
      )
    }
  } else if (scene === 'activation_pending') {
    const missingPart = missing || 'scope / acceptance / verify.cmd'
    if (guide) {
      text = section(
        `这张任务卡还差几项没填完（${missingPart}），所以 Carlos 还不能让你开始改代码。`,
        '任务卡没有写清楚要改哪些文件、做到什么程度、怎么验证，后面的改动就无法核对，也容易超出范围。',
        '告诉我任务目标、要改的文件和验收方式，或者让我继续帮你补齐这些项；补齐并重新提交任务卡后，再领取派发或修改代码。',
      )
    } else {
      text = section(
        `任务卡的激活占位项尚未补齐（待补：${missingPart}），claim / dispatch 已被门禁拒绝。`,
        'activation_pending 未清空，任务卡缺少 scope / acceptance / verify.cmd 等必要字段，无法建立可验证的变更契约。',
        '调用 flow_submit_requirement 补齐缺失字段并重新提交任务卡，然后重新执行 flow_claim / flow_dispatch。',
      )
    }
  } else if (scene === 'no_card') {
    if (guide) {
      text = section(
        '还没有提交任务卡哦。当前会话没有可用于这次操作的任务卡。',
        '没有任务卡就不知道要改哪些文件、怎么算做完、用什么命令验证，后面的改动也无法核对。',
        '先调用 flow_submit_requirement 提交任务卡，写清目标、授权范围和验收标准；提交后再领取或派发。',
      )
    } else {
      text = section(
        '当前会话没有有效任务卡（没有留痕），操作已被门禁拒绝。',
        '缺少任务卡会导致目标、scope、验收标准与验证证据无绑定，不能继续执行受门禁保护的操作。',
        '先调用 flow_submit_requirement 提交任务卡（含 goal、quote、scope、acceptance、verify.cmd），再重新执行当前操作。',
      )
    }
  } else if (scene === 'auditor_readonly') {
    if (guide) {
      text = section(
        '审查者（auditor）当前是只读角色，Carlos 拦住了这次修改操作。',
        '交叉复核必须由独立审查角色完成，审查角色不能一边写代码一边给自己的改动做验收。',
        '如果只是审查，请保持只读并提交审查结论；如果需要修改代码，请切换或重新领取 executor（执行者）角色后再操作。' +
          (confirm ? `\n${confirm}` : ''),
      )
    } else {
      text = section(
        '审查者（auditor）处于只读审查模式，严禁写入或修改工作区文件。',
        'auditor 角色只允许读取与提交审查结论，防止执行者自批自验。',
        '只读审查并提交审查结论；如需修改文件，切换到 executor 角色或重新领取执行角色后再写入。' +
          (confirm ? `\n${confirm}` : ''),
      )
    }
  } else if (scene === 'cross_review_pending') {
    if (guide) {
      text = section(
        '交叉复核还没有完成，Carlos 不能记录 PASS 裁定。',
        'PASS 前需要 Standards（规范）与 Spec（验收）两项独立审查都提交当前任务卡的结论，并且不能有 FAIL。',
        '先调用 flow_audit_axes 派发交叉复核，再让审查员提交 flow_audit_submit；补齐后再重新调用 flow_verdict 记录 PASS。',
      )
    } else {
      text = section(
        '交叉复核审查结论未齐或证据失效，PASS 裁定被阻断。',
        'PASS 要求当前任务卡的两轴（Standards / Spec）均有绑定 card_ts 的通过结论且无 FAIL。',
        '先调用 flow_audit_axes 派发审查，再由审查员逐轴提交 flow_audit_submit；证据齐全后重新 flow_verdict。',
      )
    }
  } else if (scene === 'verify_stale') {
    if (guide) {
      text = section(
        '这次验证结果已经过期，Carlos 不能拿旧验证记录来记 PASS。',
        '验证通过后代码或仓库状态又发生了变化，旧验证证据不再代表当前改动。',
        '重新运行 flow_run_verify(force:true) 验证当前代码，取得新证据后再记录裁定。',
      )
    } else {
      text = section(
        '验证证据已过期（STALE），不能记录 PASS 裁定。',
        '验证通过后的代码或仓库指纹发生变化，旧验证 evidence 与当前状态不再绑定。',
        '重新调用 flow_run_verify(force:true) 取得当前代码的验证证据后再 flow_verdict。',
      )
    }
  } else {
    text = technical || '遇到一个问题，请先查看原始提示并确认下一步。'
  }

  if (guide) {
    text += `\n【可直接复制给 AI】${aiFixPrompt(scene, options)}`
  } else if (technical && !text.includes(technical)) {
    text += `\n技术信息：${technical}`
  }
  return text
}


/**
 * 统一、跨宿主可读的下一步结构（P0-1）。
 *
 * 设计约束：
 * - 只描述「下一步动作」，不重写原有三段式提示；
 * - 字段保持稳定、紧凑，不携带本机路径、凭据或长文本；
 * - 同一对象的文本回执追加 `NEXT: {...}`，structuredContent 同时保留同一份，
 *   兼容只读 text 的宿主与读 structuredContent 的宿主。
 */
export function guidanceSceneFor(msg) {
  const s = String(msg || '')
  if (/验证结果已过期|验证.*?(?:过期|STALE)|STALE.*验证|验证通过后代码又有改动/i.test(s)) return 'verify_stale'
  if (/占位卡尚未补齐|激活占位卡/.test(s)) return 'activation_pending'
  if (/审查者（auditor）处于只读审查模式|auditor.*只读/i.test(s)) return 'auditor_readonly'
  if (/两轴审查未齐|双轴|交叉复核未齐|审查轴未齐|两轴审计未齐|两轴.*未齐/.test(s)) return 'cross_review_pending'
  if (/没有留痕|record/i.test(s)) return 'no_card'
  if (/越界改动|超出.*scope|scope 授权范围|越界写入/.test(s)) return 'scope_violation'
  if (/敏感密钥凭据|受保护的宿主配置|项目自声明敏感名单|凭据类文件|敏感文件|密钥文件/.test(s)) return 'sensitive_file'
  if (/验证未通过|验证.*失败|验证.*不能记录\s*PASS/.test(s)) return 'verify_failed'
  return null
}

function nextSceneForMessage(msg) {
  const s = String(msg || '')
  if (/未指定验证命令|未指定\s*verify\.cmd|卡片未指定\s*verify|卡片未指定验证命令/i.test(s)) return 'verify_missing'
  if (/尚未做负对照|负对照未执行/.test(s)) return 'falsify_missing'
  if (/负对照未通过|负对照.*不成立/.test(s)) return 'falsify_failed'
  if (/PASS 裁定必须由已领取 auditor|必须由已领取 auditor 角色/.test(s)) return 'role_required'
  if (/未\s*claim|尚未领取.*(?:角色|名额)|请先\s*flow_claim/.test(s)) return 'claim_required'
  if (/尚未执行验证|还没有运行验证/.test(s)) return 'verify_required'
  if (/尚未派发任何执行|dispatch_count=0/.test(s)) return 'dispatch_required'
  if (/连续.*次.*验证失败|验证.*熔断/.test(s)) return 'verify_loop'
  return guidanceSceneFor(s)
}

const SCENE_NEXT = Object.freeze({
  no_card: { code: 'NO_CARD', action: 'submit_card', tool: 'flow_submit_requirement', fields: ['goal', 'quote', 'scope', 'acceptance', 'verify.cmd'] },
  activation_pending: { code: 'ACTIVATION_PENDING', action: 'complete_card', tool: 'flow_submit_requirement', requires_user: true },
  scope_violation: { code: 'SCOPE_VIOLATION', action: 'request_scope_append_or_revert', tool: 'flow_submit_requirement', requires_user: true },
  sensitive_file: { code: 'SENSITIVE_FILE', action: 'ask_user_to_edit_manually', requires_user: true },
  auditor_readonly: { code: 'AUDITOR_READONLY', action: 'claim_executor_or_review_only', tool: 'flow_claim', fields: ['role'] },
  role_required: { code: 'VERDICT_ROLE_REQUIRED', action: 'claim_auditor_then_verdict', tool: 'flow_claim', fields: ['role'] },
  claim_required: { code: 'CLAIM_REQUIRED', action: 'claim_role', tool: 'flow_claim', fields: ['role'] },
  cross_review_pending: { code: 'CROSS_REVIEW_PENDING', action: 'complete_cross_review', tools: ['flow_audit_axes', 'flow_audit_submit'] },
  verify_stale: { code: 'VERIFY_STALE', action: 'rerun_verify', tool: 'flow_run_verify', args: { force: true } },
  verify_failed: { code: 'VERIFY_FAILED', action: 'fix_and_verify', tool: 'flow_run_verify' },
  verify_required: { code: 'VERIFY_REQUIRED', action: 'run_verify', tool: 'flow_run_verify' },
  dispatch_required: { code: 'DISPATCH_REQUIRED', action: 'claim_and_dispatch', tools: ['flow_claim', 'flow_dispatch'], fields: ['role'] },
  verify_loop: { code: 'VERIFY_LOOP', action: 'change_code_then_verify', tool: 'flow_run_verify', args: { force: true } },
  verify_missing: { code: 'VERIFY_CMD_MISSING', action: 'resubmit_card', tool: 'flow_submit_requirement', fields: ['verify.cmd'], requires_user: true },
  falsify_missing: { code: 'FALSIFY_REQUIRED', action: 'run_falsify', tool: 'flow_falsify' },
  falsify_failed: { code: 'FALSIFY_FAILED', action: 'fix_verify_command_or_code_then_falsify', tool: 'flow_falsify' },
})

function sceneMissing(options = {}) {
  const src = options && options.missing
  if (Array.isArray(src)) {
    const list = src.map((x) => String(x || '').trim()).filter(Boolean)
    if (list.length) return list.slice(0, 12)
  }
  return undefined
}

/** 由场景生成统一的 next 对象；未知场景返回 null（不猜测）。 */
export function nextForScene(sceneInput, options = {}) {
  const scene = SCENE_ALIASES[String(sceneInput || '').trim()] || String(sceneInput || '').trim()
  const base = SCENE_NEXT[scene]
  if (!base) return null
  const out = { ...base }
  if (Array.isArray(base.tools)) out.tools = [...base.tools]
  if (base.fields) out.fields = [...base.fields]
  if (base.args) out.args = { ...base.args }
  if (scene === 'activation_pending') {
    const missing = sceneMissing(options)
    if (missing) out.missing = missing
  }
  if (options.command && (scene === 'verify_failed' || scene === 'falsify_failed')) {
    out.args = { ...(out.args || {}), command: String(options.command).slice(0, 200) }
  }
  return out
}

/** 从既有错误文案推导场景与 next；无法识别时返回 null。 */
export function nextForMessage(message, options = {}) {
  const scene = nextSceneForMessage(message)
  if (!scene) return null
  const merged = { ...options }
  if (scene === 'activation_pending' && !merged.missing) {
    const m = String(message || '').match(/待补[:：]\s*([^）)。\n]+)/)
    if (m) merged.missing = m[1].split(/[、,，]/).map((x) => x.trim()).filter(Boolean)
  }
  return nextForScene(scene, merged)
}

/** 给任意失败回执补 next：不覆盖已有 structuredContent，文本头保留原提示。 */
export function attachNext(result, nextSpec, options = {}) {
  if (!result || typeof result !== 'object') return result
  const next = typeof nextSpec === 'string' ? nextForScene(nextSpec, options) : nextSpec
  if (!next) return result
  const existing = result.structuredContent && typeof result.structuredContent === 'object'
    ? result.structuredContent
    : null
  result.structuredContent = { ...(existing || { ok: false }), next }
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (!part || part.type !== 'text' || typeof part.text !== 'string') continue
      if (!part.text.includes('\nNEXT: ')) part.text += '\nNEXT: ' + JSON.stringify(next)
    }
  }
  return result
}
