// 面向用户的四类故障提示：发生了什么 / 为什么 / 你现在该怎么做。
//
// 小白模式（state.mode === 'guide'）使用通俗说法，专业模式使用规范术语。
// 提示放在拦截返回或工具结果本身里，保证模型读到的就是可以转述给用户的话。
// 默认按专业模式输出，避免未读取到模式时丢失技术细节。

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

/**
 * 生成四类故障的统一提示。
 * @param {'verify_failed'|'scope_violation'|'sensitive_file'|'activation_pending'} scene
 * @param {object} [options]
 * @returns {string}
 */
export function friendlyGuidance(scene, options = {}) {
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
        '把失败输出里的第一条错误发给我，或直接说“按失败信息修一下”；修好后重新运行验证，通过后再记录完成。不要通过修改测试或伪造结果来绕过验证。' +
          (technical ? '' : ''),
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
  } else {
    text = technical || '遇到一个问题，请先查看原始提示并确认下一步。'
  }

  if (!guide && technical && !text.includes(technical)) {
    text += `\n技术信息：${technical}`
  }
  return text
}
