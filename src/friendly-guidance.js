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
  claim_required: 'claim_required',
  claim: 'claim_required',
  role_required: 'role_required',
  verdict_role_required: 'role_required',
  verify_missing: 'verify_missing',
  verify_required: 'verify_required',
  dispatch_required: 'dispatch_required',
  card_changed_after_dispatch: 'card_changed_after_dispatch',
  verify_loop: 'verify_loop',
  falsify_missing: 'falsify_missing',
  falsify_snapshot_missing: 'falsify_snapshot_missing',
  falsify_snapshot_empty: 'falsify_snapshot_empty',
  falsify_failed: 'falsify_failed',
  dispatch_limit: 'dispatch_limit',
  stale_card: 'stale_card',
  dangerous_command: 'dangerous_command',
  invalid_arguments: 'invalid_arguments',
  quote_missing: 'quote_missing',
  quote_not_found: 'quote_not_found',
  new_file_anchor_missing: 'new_file_anchor_missing',
  path_missing: 'path_missing',
  lock_timeout: 'lock_timeout',
  git_missing: 'git_missing',
  general_error: 'general_error',
})

// 报错层收敛（B11）：所有人类文案集中在这里，各层只负责识别场景。
const EXTRA_SCENE_TEXT = Object.freeze({
  claim_required: {
    ai: '请先调用 flow_claim(role:"executor") 或 flow_claim(role:"auditor") 领取角色名额，再继续操作。',
    guide: [
      '你还没有领取这次工作的「入场券」。',
      '派发前需要先调用 flow_claim 领取 executor 或 auditor 角色名额，让门禁知道是谁在执行。',
      '请先调用 flow_claim 领取角色，领取成功后再继续派发或执行。',
    ],
    pro: [
      '未 claim：当前会话尚未领取派发名额，不能执行受门禁保护的操作。',
      '派发前需先领取 executor 或 auditor 角色名额，确保审计能追溯执行者与审查者。',
      '先调用 flow_claim 领取角色名额，再重新执行当前操作。',
    ],
  },
  role_required: {
    ai: '请由已领取 auditor 角色的独立会话完成交叉复核并调用 flow_verdict(PASS)；executor 不得自批。',
    guide: [
      '写代码的角色不能自己给自己批作业。',
      'PASS 必须由已领取 auditor 角色的独立审查会话给出，executor 不能自批。',
      '请让已领取 auditor 角色的会话完成交叉复核并记录裁定；executor 只提交改动与证据。',
    ],
    pro: [
      'PASS 裁定必须由已领取 auditor 角色的会话落下，当前角色无权记录 PASS。',
      'executor 自批会绕过独立交叉复核，门禁要求审查与执行角色分离。',
      '切换或重新领取 auditor 角色并完成交叉复核后再调用 flow_verdict。',
    ],
  },
  verify_missing: {
    ai: '请重新调用 flow_submit_requirement 补齐 verify.cmd（例如 npm test），然后再继续验证与裁定。',
    guide: [
      '任务卡里还没有写验证命令，Carlos 没法确认改动是否真的正确。',
      '没有 verify.cmd 就没有可核验的证据，无法判断测试是否通过。',
      '请告诉我用什么命令验证（例如 npm test），补齐任务卡后再继续；不要先改代码。',
    ],
    pro: [
      '任务卡未指定 verify.cmd，缺少可执行验证命令。',
      '没有验证命令就没有可核验证据，PASS 无法成立。',
      '调用 flow_submit_requirement 补齐 verify.cmd 后重新提交任务卡。',
    ],
  },
  verify_required: {
    ai: '请先调用 flow_run_verify 真实执行任务卡里的 verify.cmd，通过后再继续。',
    guide: [
      '还没有运行验证命令来确认改动是否正确。',
      '没有真实验证结果，Carlos 不能把任务算作完成或记录 PASS。',
      '请先调用 flow_run_verify 跑通任务卡里的验证命令，通过后再记录裁定。',
    ],
    pro: [
      '尚未执行验证：当前任务卡没有可用的真实验证证据。',
      '未执行 verify.cmd 就没有可核验的通过凭据，PASS 不能成立。',
      '调用 flow_run_verify 真实执行 verify.cmd 并取得通过证据。',
    ],
  },
  dispatch_required: {
    ai: '请先调用 flow_dispatch 派发任务并取得快照，再继续验证或记录裁定。',
    guide: [
      '这个任务还没有安排执行，不能直接进入验证或审核通过。',
      '门禁要求改动经过派发窗口并留下快照与基线，跳过派发无法核对改动。',
      '请先领取名额并调用 flow_dispatch 派发执行，完成后再跑验证。',
    ],
    pro: [
      '尚未派发任何执行（dispatch_count=0），不能继续受门禁保护的后续操作。',
      '派发窗口负责记录执行角色、快照和基线；跳过派发会丢失可核验证据。',
      '先调用 flow_claim 领取名额，再调用 flow_dispatch 派发执行。',
    ],
  },
  card_changed_after_dispatch: {
    ai: '当前任务卡在派发后已更新，旧派发快照属于旧卡不能复用；请对当前任务卡重新调用 flow_dispatch，再执行验证与负对照后再 flow_verdict。',
    guide: [
      '任务卡在派发之后又改过，之前的执行和快照属于旧卡，不能拿来给新卡作证。',
      '门禁要求派发快照与当前 card_ts 严格一致；拿旧卡快照做负对照或裁定会丢失当前卡的可核验证据。',
      '请对当前任务卡重新派发（flow_dispatch），完成验证和负对照后再记录裁定。',
    ],
    pro: [
      '当前任务卡在派发后有更新（card_ts 已变化），已有派发快照属于旧卡，无法复用。',
      '派发快照与负对照严格绑定当前 card_ts，旧卡快照不能证明当前卡已执行或已验证。',
      '对当前任务卡重新调用 flow_dispatch 生成新快照，再完成验证与 flow_falsify 后重新裁定。',
    ],
  },
  new_file_anchor_missing: {
    ai: '请逐字引用用户明确同意新建该文件的授权原话作为 newFilesReason，再重新调用 flow_submit_requirement；不要改写或编造授权说明。',
    guide: [
      '新文件授权说明没法在你的原话里找到对应内容，Carlos 不能确认这是你同意新建的。',
      '新建文件必须引用用户明确同意新建该文件的逐字原话；改写、概括或自述说明都不算授权凭据。',
      '请明确说出同意新建哪些文件，或从已登记原话里逐字摘录授权片段作为 newFilesReason 后重新提交任务卡。',
    ],
    pro: [
      '新文件授权说明无法在已登记的用户原话中逐字定位，new_files_reason 锚定校验失败。',
      'new_files_reason 必须逐字引用用户明确同意新建该文件的授权原话，改写或自述说明不能替代用户授权。',
      '请让用户明确说出新建文件授权，或从已登记原话中逐字摘录授权片段作为 newFilesReason 后重新调用 flow_submit_requirement。',
    ],
  },
  verify_loop: {
    ai: '请先修改代码或调整实现，再用 force:true 重新调用 flow_run_verify；不要重复空跑同一失败命令。',
    guide: [
      '同一验证命令已经连续失败多次，Carlos 先帮你停止空转。',
      '工作区代码没有变化却反复跑同一条失败命令，通常需要先改代码或检查失败原因。',
      '请先根据第一条错误修改代码（或告诉我需要人工排查），改完后再重新运行验证。',
    ],
    pro: [
      '验证命令连续失败达到熔断阈值，已被拦截。',
      '工作区与验证命令未变化，重复执行同一失败命令不会产生新证据。',
      '修改实现或排查失败原因后，再调用 flow_run_verify（必要时 force:true）。',
    ],
  },
  falsify_missing: {
    ai: '请先调用 flow_falsify 做反向验证，证明测试有判别力后再记录 PASS。',
    guide: [
      '还没有做反向验证，Carlos 暂时不能确认测试真的能发现问题。',
      '反向验证（负对照）通过故意还原改动前状态，确认测试在改动前会失败、改动后会通过。',
      '请先调用 flow_falsify 做一次反向验证，通过后再记录裁定。',
    ],
    pro: [
      '尚未做负对照：缺少证明测试判别力的证据。',
      'PASS 需要负对照证明改动前失败、改动后通过，避免空测试或恒真测试。',
      '先调用 flow_falsify 完成负对照并取得 meaningful 结论。',
    ],
  },
  falsify_snapshot_missing: {
    ai: '请先调用 flow_claim 领取名额，再调用 flow_dispatch 对当前任务卡派发并生成快照，然后重新调用 flow_falsify。',
    guide: [
      '当前任务卡还没有可用于负对照的派发快照。',
      '负对照必须还原「派发时」的改动前状态；没有派发快照就无法证明测试在改动前会失败。',
      '请先领取名额并派发当前任务卡（flow_dispatch），生成快照后再做负对照。',
    ],
    pro: [
      '未找到当前任务卡（当前 card_ts）的派发快照，无法执行负对照。',
      '负对照依赖派发窗口留下的改动前快照；未派发或快照不属于当前卡都不能还原。',
      '先 flow_claim 领取名额并 flow_dispatch 当前任务卡生成快照，再调用 flow_falsify。',
    ],
  },
  falsify_snapshot_empty: {
    ai: '不要重复 flow_dispatch。请调用 flow_submit_requirement 调整当前任务卡 scope（补充实际修改文件或移除无法安全备份的文件），重新派发后再做负对照。',
    guide: [
      '当前任务卡已经派发过，但派发快照是空的：没有可还原的文件。',
      'scope 与 new_files 为空，或文件全部因凭据/宿主配置保护被排除时，快照无法记录改动前状态；再派发一次结果也一样。',
      '请重新提交任务卡，把实际要改的文件加入 scope（并移出无法安全备份的文件），重新派发后再做负对照。',
    ],
    pro: [
      '当前任务卡已派发，但匹配当前 card_ts 的派发快照为空，无法执行负对照。',
      'scope 与 new_files 为空，或目标全部被安全策略排除时，没有可还原的改动前基线；重复 flow_dispatch 不会产生可还原快照。',
      '调用 flow_submit_requirement 修正 scope（加入实际修改文件、移除无法安全备份的文件）后重新派发，再调用 flow_falsify。',
    ],
  },
  falsify_failed: {
    ai: '请检查 verify.cmd 与实现，确认改动前测试会失败、改动后通过，再重新调用 flow_falsify。',
    guide: [
      '反向验证没有通过，测试可能无法区分改坏前和改好后的代码。',
      '如果改动前测试也通过，说明这条测试没有真正检验到这次修改。',
      '请检查验证命令或实现（确保改动前失败、改动后通过），再重新做反向验证。',
    ],
    pro: [
      '负对照未通过：验证命令缺少判别力或工作区还原异常。',
      '测试在改动前没有失败，不能证明它检验了本次修改。',
      '修正 verify.cmd 或实现后，重新调用 flow_falsify 取证。',
    ],
  },
  dispatch_limit: {
    ai: '请向用户汇报当前进度，由用户决定是否重新提交新任务卡；不要继续循环派发。',
    guide: [
      '这张任务卡的派发次数已经用完，不能再继续派发了。',
      '同一张任务卡有派发次数上限，防止无限重试把同一张卡磨到通过。',
      '请向用户汇报当前进度和失败原因，由用户决定下一步；不要绕过上限继续派发。',
    ],
    pro: [
      '派发次数已达上限，拒绝继续派发。',
      '同一张任务卡的 dispatch_count 有上限，避免无界重试消耗资源。',
      '向用户汇报进度与阻塞原因，由用户确认是否开启新任务卡。',
    ],
  },
  stale_card: {
    ai: '请重新调用 flow_submit_requirement 提交新的任务卡（写清目标、范围和验收标准）后再继续。',
    guide: [
      '这张任务卡已经过期或失效了。',
      '任务卡有有效期限，太久没有操作、被新卡替换或已过期后就不能继续沿用。',
      '请重新说明目标并开一张新的任务卡（或告诉我新需求），办理完成后再继续操作。',
    ],
    pro: [
      '当前任务卡已过期（STALE），不能继续沿用。',
      '任务卡超过有效期限或状态已失效，旧卡范围与证据不再适用。',
      '重新调用 flow_submit_requirement 提交新卡并补齐范围与验收标准。',
    ],
  },
  dangerous_command: {
    ai: '请移除命令中的不可逆或高危操作（如删除系统路径、管道执行脚本等）后再重试。',
    guide: [
      '这条命令包含不可逆或高风险操作，Carlos 已拦下。',
      '删除系统路径、管道执行脚本、写块设备等操作可能造成无法恢复的损失。',
      '请改成安全、可回退的命令；如确有需要，先说明目的并取得用户确认。',
    ],
    pro: [
      '命令包含高危模式，已被中断或拒绝执行。',
      '不可逆删除、管道执行脚本、写块设备等模式触发安全规则。',
      '移除高危片段后重试；不要绕过命令规则。',
    ],
  },
  invalid_arguments: {
    ai: '请对照工具 schema 修正参数类型、必填字段与枚举值后重试。',
    guide: [
      '这次传给工具的格式不太对，Carlos 没有执行。',
      '参数缺少必填项、类型不符或使用了不允许的枚举值。',
      '请按照提示修正参数后重试；不确定字段时先查询对应 schema。',
    ],
    pro: [
      '参数校验未通过（缺少必填字段、类型错误或值非法）。',
      '参数与工具 inputSchema 不一致，不能进入业务执行。',
      '按校验提示修正参数后重试，不要传未知字段或错误枚举值。',
    ],
  },
  quote_missing: {
    ai: '请先调用 flow_add_user_msg 登记用户原话，再调用 flow_submit_requirement 提交任务卡。',
    guide: [
      '任务卡里的用户原话没有对上记录，Carlos 没法确认这是你的真实需求。',
      'quote 必须能在真实用户消息里定位到，避免 AI 替你编需求。',
      '请先登记你的原话（flow_add_user_msg），再用原话提交任务卡。',
    ],
    pro: [
      'quote 锚点无法匹配真实用户消息。',
      '任务卡 quote 必须来自已登记的原话，防止伪造用户授权。',
      '先调用 flow_add_user_msg 登记原话，再用可匹配的 quote 提交任务卡。',
    ],
  },
  path_missing: {
    ai: '请核对 scope 路径并传入正确 cwd 后重新提交任务卡。',
    guide: [
      '任务卡里写的文件路径找不到。',
      '常见原因是文件路径写错、没有传工作目录，或文件已经不存在。',
      '请检查文件路径和工作目录后重新提交任务卡；只填写仓库里真实存在的文件。',
    ],
    pro: [
      'scope 中的路径在磁盘上不存在。',
      '常见原因是未传 cwd（按进程目录解析）或路径写错。',
      '核对路径与 cwd 后重新提交任务卡。',
    ],
  },
  lock_timeout: {
    ai: '请稍等片刻后重试同一操作；不要绕过锁直接改状态文件。',
    guide: [
      '同一会话正有另一个操作在保存状态，Carlos 暂时没拿到锁。',
      '多个进程同时写同一个任务状态时需要排队，超时就会被拒绝。',
      '请稍等几秒后重试当前操作；不要手动删除或改写锁文件。',
    ],
    pro: [
      '获取状态锁超时，未执行写入。',
      '同一会话有并发写入正在占用状态锁，等待超时后拒绝。',
      '等待其他操作结束后重试；不要绕过锁直接写状态。',
    ],
  },
  git_missing: {
    ai: '请安装 Git 并确保 git 可执行文件在 PATH 中，然后重新运行验证；不要绕过门禁。',
    guide: [
      '当前电脑没有找到 Git，Carlos 无法核对工作区改动。',
      '工作区指纹需要 Git 来记录代码状态；缺少 Git 时门禁会保持保守拦截，不会跳过验证。',
      '请先安装 Git 并加入 PATH，然后重新运行验证或当前操作。',
    ],
    pro: [
      '工作区指纹读取失败：未找到 Git 可执行文件（GIT_NOT_FOUND）。',
      '当前 PATH 中没有 git，无法计算工作区指纹；本门禁保留 fail-closed，不会跳过验证或范围核验。',
      '安装 Git 并加入 PATH 后重新验证。',
    ],
  },
  general_error: {
    ai: '请根据上面的原始提示处理；信息不足时先向用户确认，不要猜测或绕过门禁。',
    guide: [
      'Carlos 拦截或中断了这次操作。',
      '当前操作没有通过门禁检查，需要先处理提示中的问题。',
      '把原始提示发给我或告诉我你正在做什么，我会按提示帮你继续。',
    ],
    pro: [
      '操作被门禁拦截或未通过检查。',
      '当前请求未满足门禁前置条件或安全约束。',
      '依据原始提示修正后再重试；不要绕过门禁。',
    ],
  },
})

function normalizeScene(scene) {
  return SCENE_ALIASES[String(scene || '').trim()] || String(scene || '').trim()
}

function aiFixPrompt(scene, options = {}) {
  const missing = shortList(options.missing)
  if (EXTRA_SCENE_TEXT[scene]?.ai) return EXTRA_SCENE_TEXT[scene].ai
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
  } else if (EXTRA_SCENE_TEXT[scene]) {
    const spec = EXTRA_SCENE_TEXT[scene][guide ? 'guide' : 'pro']
    text = section(spec[0], spec[1], spec[2])
  } else {
    text = section(
      '操作被门禁拦截或未通过检查。',
      '当前请求未满足门禁前置条件或安全约束。',
      '依据原始提示修正后再重试；不要绕过门禁。',
    )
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
  if (/验证结果已过期|验证.*?(?:过期|STALE)|STALE.*验证|验证通过后代码又有改动|验证命令与当前卡片不一致/i.test(s)) return 'verify_stale'
  if (/占位卡尚未补齐|激活占位卡/.test(s)) return 'activation_pending'
  if (/审查者（auditor）处于只读审查模式|auditor.*只读/i.test(s)) return 'auditor_readonly'
  if (/两轴审查未齐|双轴|交叉复核未齐|审查轴未齐|两轴审计未齐|两轴.*未齐|至少一轴/i.test(s)) return 'cross_review_pending'
  if (/未\s*claim|领取派发名额|领取.*入场券|入场券/i.test(s)) return 'claim_required'
  if (/executor.*无权.*PASS|无权记录\s*PASS|写代码的角色不能自己|自己.*批.*作业|PASS.*auditor|auditor.*PASS/i.test(s)) return 'role_required'
  if (/卡片未指定\s*verify|未指定验证|验证命令为空|没有可核验的验证/i.test(s)) return 'verify_missing'
  if (/尚未执行验证|还没有运行验证|验证结果尚未生成/.test(s)) return 'verify_required'
  if (/当前任务卡.*(?:已更新|有更新|变更).*旧卡.*派发快照|旧派发快照.*属于旧卡|旧卡.*派发快照.*当前任务卡/i.test(s)) return 'card_changed_after_dispatch'
  if (/尚未派发任何执行|dispatch_count\s*=\s*0|dispatch_count=0/i.test(s)) return 'dispatch_required'
  if (/连续.*次.*验证失败|验证.*熔断|verify_loop/i.test(s)) return 'verify_loop'
  if (/负对照未通过|负对照.*不成立|无判别力/.test(s)) return 'falsify_failed'
  if (/已派发但.*派发快照为空|派发快照为空.*无法.*负对照|没有可还原.*派发快照/.test(s)) return 'falsify_snapshot_empty'
  if (/未找到[^。\n]*派发快照|没有派发快照|派发快照[^。\n]*无法做负对照/.test(s)) return 'falsify_snapshot_missing'
  if (/负对照未执行|尚未做负对照|验证(?:结果|证据)与负对照.*不一致/.test(s)) return 'falsify_missing'
  if (/派发次数已达上限/.test(s)) return 'dispatch_limit'
  if (/包含高危模式|危险命令|高危模式/.test(s)) return 'dangerous_command'
  if (/缺少必填字段|类型错误|值非法|参数类型|无法证明属于某个 Git 仓库根|请显式传\s*cwd/.test(s)) return 'invalid_arguments'
  if (/新文件授权说明.*(?:无法|未).*用户原话.*定位|new_files_reason.*无法.*定位|需引用用户明确同意新建该文件|新文件授权必须提供非空.*newFilesReason/i.test(s)) return 'new_file_anchor_missing'
  if (/quote\s*锚点|引用锚点/.test(s)) return 'quote_missing'
  if (/路径在磁盘上不存在/.test(s)) return 'path_missing'
  if (/获取状态锁超时|状态锁超时/.test(s)) return 'lock_timeout'
  if (/GIT_NOT_FOUND|git_not_found|未找到 Git 可执行文件/.test(s)) return 'git_missing'
  if (/留痕已过期|卡片.*过期|stale/i.test(s)) return 'stale_card'
  if (/没有留痕|record\s*(?:missing|not\s+found)|missing\s+record|no\s+record/i.test(s)) return 'no_card'
  if (/越界改动|超出.*scope|scope.*越界|越界.*scope|scope 授权范围|越界写入|路径越界|卡片\s*scope\s*为空/.test(s)) return 'scope_violation'
  if (/敏感密钥凭据|受保护的宿主配置|项目自声明敏感名单|凭据类文件|敏感文件|密钥文件|敏感路径/.test(s)) return 'sensitive_file'
  if (/验证未通过|验证.*失败|验证.*不能记录\s*PASS/.test(s)) return 'verify_failed'
  return null
}

function nextSceneForMessage(msg) {
  const s = String(msg || '')
  if (/未指定验证命令|未指定\s*verify\.cmd|卡片未指定\s*verify|卡片未指定验证命令/i.test(s)) return 'verify_missing'
  if (/用户原话数据源为空|未登记.*(?:用户原话|用户消息)|没有任何用户原话/.test(s)) return 'quote_missing'
  if (/quote.*未出现在已登记|quote.*无法在用户原话中定位|quote.*均不包含|引用.*不是.*原话|quote.*定位不到/.test(s)) return 'quote_not_found'
  if (/当前任务卡.*(?:已更新|有更新|变更).*旧卡.*派发快照|旧派发快照.*属于旧卡|旧卡.*派发快照.*当前任务卡/i.test(s)) return 'card_changed_after_dispatch'
  if (/新文件授权说明.*(?:无法|未).*用户原话.*定位|new_files_reason.*无法.*定位|需引用用户明确同意新建该文件|新文件授权必须提供非空.*newFilesReason/.test(s)) return 'new_file_anchor_missing'
  if (/已派发但.*派发快照为空|派发快照为空.*无法.*负对照|没有可还原.*派发快照/.test(s)) return 'falsify_snapshot_empty'
  if (/未找到[^。\n]*派发快照|没有派发快照|派发快照[^。\n]*无法做负对照/.test(s)) return 'falsify_snapshot_missing'
  if (/尚未做负对照|负对照未执行|验证(?:结果|证据)与负对照.*不一致/.test(s)) return 'falsify_missing'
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
  card_changed_after_dispatch: { code: 'CARD_CHANGED_AFTER_DISPATCH', action: 'redispatch_current_card', tool: 'flow_dispatch' },
  verify_loop: { code: 'VERIFY_LOOP', action: 'change_code_then_verify', tool: 'flow_run_verify', args: { force: true } },
  verify_missing: { code: 'VERIFY_CMD_MISSING', action: 'resubmit_card', tool: 'flow_submit_requirement', fields: ['verify.cmd'], requires_user: true },
  falsify_missing: { code: 'FALSIFY_REQUIRED', action: 'run_falsify', tool: 'flow_falsify' },
  falsify_snapshot_missing: { code: 'FALSIFY_SNAPSHOT_MISSING', action: 'claim_and_dispatch', tools: ['flow_claim', 'flow_dispatch'], fields: ['role'] },
  falsify_snapshot_empty: { code: 'FALSIFY_SNAPSHOT_EMPTY', action: 'fix_scope_resubmit_and_dispatch', tool: 'flow_submit_requirement', fields: ['scope'], requires_user: false },
  falsify_failed: { code: 'FALSIFY_FAILED', action: 'fix_verify_command_or_code_then_falsify', tool: 'flow_falsify' },
  dispatch_limit: { code: 'DISPATCH_LIMIT', action: 'ask_user_new_card', requires_user: true },
  stale_card: { code: 'STALE_CARD', action: 'resubmit_card', tool: 'flow_submit_requirement', requires_user: true },
  dangerous_command: { code: 'DANGEROUS_COMMAND', action: 'remove_dangerous_command' },
  invalid_arguments: { code: 'INVALID_ARGUMENTS', action: 'fix_arguments' },
  quote_missing: { code: 'QUOTE_MISSING', action: 'register_user_message_then_resubmit', tools: ['flow_add_user_msg', 'flow_submit_requirement'] },
  quote_not_found: { code: 'QUOTE_NOT_FOUND', action: 'copy_verbatim_quote_from_registered_messages', tools: ['flow_add_user_msg', 'flow_submit_requirement'] },
  new_file_anchor_missing: { code: 'NEW_FILE_AUTH_UNANCHORED', action: 'register_verbatim_new_files_authorization', tools: ['flow_add_user_msg', 'flow_submit_requirement'] },
  path_missing: { code: 'PATH_MISSING', action: 'fix_scope_paths', tool: 'flow_submit_requirement' },
  lock_timeout: { code: 'LOCK_TIMEOUT', action: 'retry_later' },
  unknown_tool: { code: 'UNKNOWN_TOOL', action: 'check_tool_name' },
  session_mismatch: { code: 'SESSION_MISMATCH', action: 'use_current_session_id', requires_user: false },
  session_required: { code: 'SESSION_REQUIRED', action: 'provide_session_id', fields: ['sessionId'], requires_user: true },
  session_ambiguous: { code: 'SESSION_AMBIGUOUS', action: 'specify_session_id', fields: ['sessionId'], requires_user: true },
  tool_execution_failed: { code: 'TOOL_EXECUTION_FAILED', action: 'fix_error_and_retry' },
  report_failed: { code: 'REPORT_FAILED', action: 'fix_report_request_and_retry' },
  general_error: { code: 'GENERAL_ERROR', action: 'follow_error_guidance' },
})

const EXPLICIT_NEXT_HINTS = Object.freeze({
  unknown_tool: '工具名不存在；请检查工具名，或改用 carlos_task / carlos_verify / carlos_review / carlos_manage 四门面。',
  session_mismatch: '只能操作当前宿主会话；请去掉或改正与宿主不一致的 sessionId 后重试。',
  session_required: '请传入当前对话的 sessionId 后重试；不要让写操作落到 unknown 共享会话。',
  session_ambiguous: '当前项目有多张活跃任务卡，请显式传入目标 sessionId 后重试。',
  tool_execution_failed: '工具执行发生异常，操作未完成；请依据原始错误修正后重试，不要绕过门禁。',
  report_failed: '请按报告错误的提示修正范围、格式或本地存储问题后重试。',
  quote_missing: '用户原话数据源为空：请先调用 flow_add_user_msg 登记用户原话，再重新提交任务卡。',
  quote_not_found: '已登记的用户原话中没有这段 quote：请逐字摘录用户原话片段后重新提交任务卡，不要改写或编造引用。',
  new_file_anchor_missing: '新文件授权说明必须能在已登记的用户原话中逐字定位（需引用用户明确同意新建该文件的原话）；请让用户明确说出并登记授权原话后，再重新提交或追加授权。',
  falsify_snapshot_missing: '当前任务卡还没有派发快照：请先 flow_claim 领取名额并 flow_dispatch 当前任务卡，再调用 flow_falsify。',
  falsify_snapshot_empty: '当前任务卡已派发但快照为空：不要重复 flow_dispatch；请用 flow_submit_requirement 修正 scope（加入实际修改文件或移除无法安全备份的文件）后重新派发，再做负对照。',
})

function sceneHint(scene) {
  if (EXPLICIT_NEXT_HINTS[scene]) return EXPLICIT_NEXT_HINTS[scene]
  try {
    const text = friendlyGuidance(scene, { mode: 'pro' })
    const match = /【你现在该怎么做】([\s\S]*)$/.exec(text)
    const how = match ? match[1].split('\n技术信息：')[0].trim() : ''
    return (how || '请按原始错误提示修正后重试；不要绕过门禁。').slice(0, 320)
  } catch {
    return '请按原始错误提示修正后重试；不要绕过门禁。'
  }
}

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
  if (typeof out.hint !== 'string' || !out.hint.trim()) out.hint = sceneHint(scene)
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

/** 给任意失败回执补 next：不覆盖已有 next；纯文本追加一行 NEXT，JSON 文本则注入 next 字段。 */
export function attachNext(result, nextSpec, options = {}) {
  if (!result || typeof result !== 'object') return result
  const existing = result.structuredContent && typeof result.structuredContent === 'object'
    ? result.structuredContent
    : null
  const existingNext = existing ? existing.next : undefined
  let next = existingNext
  if (typeof next === 'string' && next.trim()) next = { hint: next.trim() }
  if (!next || (typeof next === 'object' && Object.keys(next).length === 0)) {
    next = typeof nextSpec === 'string' ? nextForScene(nextSpec, options) : nextSpec
    if (!next) return result
    result.structuredContent = { ...(existing || { ok: false }), next }
  }
  if (next && typeof next === 'object' && (typeof next.hint !== 'string' || !next.hint.trim())) {
    const derived = typeof nextSpec === 'string' ? nextForScene(nextSpec, options) : nextSpec
    if (derived && typeof derived.hint === 'string' && derived.hint.trim()) {
      next = { ...next, hint: derived.hint }
      result.structuredContent = { ...(existing || { ok: false }), next }
    }
  } else if (existing && existing.next !== next) {
    result.structuredContent = { ...existing, next }
  }
  if (Array.isArray(result.content)) {
    result.content = result.content.map((part) => {
      if (!part || part.type !== 'text' || typeof part.text !== 'string') return part
      const trimmed = part.text.trim()
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmed)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            if (parsed.next) return part
            return { ...part, text: JSON.stringify({ ...parsed, next }) }
          }
        } catch { /* 非 JSON 文本按普通错误行处理 */ }
      }
      if (part.text.includes('\nNEXT: ')) return part
      return { ...part, text: part.text + '\nNEXT: ' + JSON.stringify(next) }
    })
  }
  return result
}
