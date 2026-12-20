import { redact } from '../src/redact.js'
import { writeFileAtomic } from '../src/fs-atomic.js'
import { readUnverifiable } from '../src/unverifiable.js'
import { formatInsightsText } from '../src/insights.js'
import { friendlyGuidance } from '../src/friendly-guidance.js'

/**
 * 完工电子质检交付单生成器 (QA Sheet Generator)
 *
 * 阶段二重写：交付单只能投影**已有证据**，不得默认绿。
 * 旧实现缺字段时直接写 PASS / exitCode=0 / 「已校验」，会把未验证的任务
 * 伪造成已验收；现在任何缺失证据都显示为「未验证」，并列入未验证清单。
 *
 * 独立审查后补强：PASS 头条由证据派生（不是只看四个标志位）；负对照与交叉复核
 * 必须绑定当前卡与当前命令；过期由调用方传入真实 isStale 结果。
 */
function clipText(text, max = 800) {
  const s = String(text == null ? '' : text).trim()
  return s.length <= max ? s : s.slice(0, max - 1) + '…'
}

/** 导出内容脱敏：与失败记忆共用同一份实现，避免两套正则各漏一半。 */
function redactSheet(text) {
  return redact(text)
}

function inferEvidenceStrength(evidenceText) {
  const ev = String(evidenceText || '').toLowerCase()
  if (/exit\s*code|退出码|exitcode|\$\?|stdout|stderr|passed|failed|assert|✓|✗/.test(ev)) {
    return '[真实命令实测]'
  }
  if (/ast|cc_added|dup_lines|圈复杂度|坏味道/.test(ev)) {
    return '[AST结构守卫]'
  }
  if (/[a-f0-9]{32,64}|sha-?256|sha-?1|md5|git\s+diff/.test(ev)) {
    return '[静态核查]'
  }
  return '[逻辑推演]'
}

function axisLine(name, axis, cardTs) {
  if (!axis || typeof axis !== 'object') return `- **${name}**：未提交（未验证）`
  const verdict = typeof axis.verdict === 'string' ? axis.verdict : '未给出'
  const bound = axis.card_ts === cardTs ? '与当前卡一致' : '不属于当前卡（证据失效）'
  const strength = axis.evidence ? inferEvidenceStrength(axis.evidence) : '[未验证]'
  const evidence = typeof axis.evidence === 'string' && axis.evidence.trim() ? clipText(axis.evidence, 200) : '无证据文本'
  return `- **${name}**：${strength} ${verdict}（${bound}）；证据：${evidence}`
}

// 按改动文件类型派生 2~3 条纯模板人工点验步骤（P1-1/B7）：只提示，不影响 PASS。
function deriveManualChecklist(card = {}) {
  const files = [
    ...(Array.isArray(card.scope) ? card.scope : []),
    ...(Array.isArray(card.new_files) ? card.new_files : []),
  ].map((x) => String(x || '').replace(/\\/g, '/').toLowerCase()).filter(Boolean)
  if (!files.length) return []
  const out = []
  const has = (re) => files.some((f) => re.test(f))
  if (has(/\.(html?|css|scss|less|jsx|tsx|vue|svelte)$/)) {
    out.push('- [ ] （待人工确认）检查界面布局、样式与交互在真实环境中符合预期，且无可见回归')
  }
  if (has(/\.(m?js|cjs|ts|tsx?|jsx|vue)$/)) {
    out.push('- [ ] （待人工确认）抽查改动代码的关键分支与回归行为，确认错误路径和边界场景符合验收')
  }
  if (has(/\.(md|markdown|txt|rst|adoc)$/)) {
    out.push('- [ ] （待人工确认）核对文档内容、命令示例与链接是否和当前实现一致')
  }
  if (has(/(^|\/)(package\.json|package-lock\.json|dockerfile|makefile|.*\.(ya?ml|toml|json|ini|conf))$/)) {
    out.push('- [ ] （待人工确认）核对配置、依赖与构建脚本变更不会破坏安装、启动或已有环境')
  }
  if (has(/(^|\/)(client|scripts|bin|cli)(\/|$)/) || has(/\.(sh|ps1|cmd|bat)$/)) {
    out.push('- [ ] （待人工确认）手工运行 CLI/脚本入口，核对 --help、错误提示与退出码符合预期')
  }
  return out.slice(0, 3)
}

export function generateQASheet(state = {}, notes = '', options = {}) {
  const card = state.card || {}
  const lv = state.last_verify || null
  const lf = state.last_falsify || null
  const axes = state.audit_axes || {}
  const cardTs = state.card_ts
  const goal = card.goal || '未指定目标'
  const quote = card.quote || '无'
  const scope = Array.isArray(card.scope) ? card.scope : []
  const newFiles = Array.isArray(card.new_files) ? card.new_files : []
  const unverified = []
  const declared = readUnverifiable(state)
  const verifyFindings = Array.isArray(lv && lv.findings) ? lv.findings : []
  const staleNow = options.stale === true || state.stale === true
  const cardCmd = typeof card.verify?.cmd === 'string' ? card.verify.cmd.trim() : ''
  // 文档卡（kind:'doc'）免的是**代码检查**（verify / 负对照不适用），不是内容验收：
  // 下面对文档卡单独核对「文档内容验收记录 + 两轴证据绑定内容摘要」，缺了照样列入未验证，绝不仅凭 kind 放行。
  const isDoc = card.kind === 'doc'
  const docRec = options.docAcceptance !== undefined ? options.docAcceptance : state.doc_acceptance
  const docObs = options.doc && typeof options.doc === 'object' ? options.doc : null

  if (staleNow) unverified.push('任务卡已过期（stale），证据不属于当前有效任务')

  let verifyLines
  if (isDoc) {
    verifyLines = ['- **代码检查**：不适用（文档卡未运行 verify 命令；这不代表验证通过，也不是未验证项）']
  } else if (!lv || typeof lv !== 'object') {
    unverified.push('验证命令未执行')
    verifyLines = ['- **执行命令**：未执行（未验证）', '- **退出状态**：未验证']
  } else {
    const cmd = lv.cmd || (card.verify && card.verify.cmd) || '未记录'
    const exit = Number.isInteger(lv.exitCode) ? `exitCode = ${lv.exitCode}（${lv.exitCode === 0 ? '通过' : '失败'}）` : '未记录（未验证）'
    if (!Number.isInteger(lv.exitCode)) unverified.push('验证退出码缺失')
    if (lv.ok !== true) unverified.push('当前验证未通过')
    const hash = typeof lv.output_hash === 'string' && /^[a-f0-9]{64}$/i.test(lv.output_hash) ? lv.output_hash : '未提供'
    if (hash === '未提供') unverified.push('验证输出指纹缺失')
    const bound = lv.card_ts === cardTs ? '与当前卡一致' : '不属于当前卡（证据失效）'
    if (lv.card_ts !== cardTs) unverified.push('验证证据未绑定当前卡')
    if (cardCmd && String(lv.cmd || '').trim() !== cardCmd) unverified.push('验证命令与当前卡不一致')
    verifyLines = [
      `- **执行命令**：\`${clipText(redact(cmd), 300)}\``,
      `- **退出状态**：${exit}`,
      `- **输出指纹**：SHA-256 = \`${hash}\``,
      `- **卡绑定**：${bound}`,
    ]
    // 验证失败的定位（findings）：只投影已有结构化结果，不猜行号。
    if (verifyFindings.length) {
      const shown = verifyFindings.slice(0, 8)
      verifyLines.push('', `**失败定位（findings，共 ${verifyFindings.length} 条${verifyFindings.length > shown.length ? '，仅显示前 8 条' : ''}）**`)
      for (const f of shown) {
        const where = f && f.file ? `${f.file}${f.line ? ':' + f.line : ''}` : '位置未定位'
        const msg = f && f.message ? clipText(redact(f.message), 160) : '无错误文本'
        verifyLines.push(`- \`${where}\`：${msg}`)
      }
    }
  }

  let falsifyLines
  if (isDoc) {
    falsifyLines = ['- **负对照**：不适用（文档卡无可执行测试）']
  } else if (!lf || typeof lf !== 'object') {
    unverified.push('负对照未执行')
    falsifyLines = ['- **负对照**：未执行（未验证）']
  } else {
    const before = lf.before || {}
    const after = lf.after || {}
    const restore = lf.restore || {}
    if (lf.card_ts !== undefined && lf.card_ts !== cardTs) unverified.push('负对照证据不属于当前卡')
    if (cardCmd && String(lf.cmd || '').trim() !== cardCmd) unverified.push('负对照命令与当前卡不一致')
    if (lf.verdict !== 'meaningful') unverified.push('负对照未被判定为有效证伪')
    // 现有负对照没有独立 card_ts，用「改动后输出哈希 = 当前验证输出哈希」绑定同一次运行，
    // 旧卡的负对照哈希不会等于新卡验证哈希，因此不会被复用。
    if (lv && typeof lv === 'object' && lf.after?.hash !== lv.output_hash) {
      unverified.push('负对照的「改动后」结果与当前验证不一致')
    }
    if (typeof lf.ts === 'string' && typeof lv?.ts === 'string' && Date.parse(lf.ts) < Date.parse(lv.ts)) {
      unverified.push('负对照早于当前验证')
    }
    if (before.ok !== false) unverified.push('负对照「改动前必须失败」未确认')
    if (after.ok !== true) unverified.push('负对照「改动后必须通过」未确认')
    if (restore.ok !== true) unverified.push('负对照后还原未确认')
    falsifyLines = [
      `- **负对照判定**：${lf.verdict || '未记录'}`,
      `- **改动前**：${before.ok === false ? '按预期失败' : '未确认失败'}（exitCode = ${Number.isInteger(before.exitCode) ? before.exitCode : '未记录'}）`,
      `- **改动后**：${after.ok === true ? '通过' : '未确认通过'}（exitCode = ${Number.isInteger(after.exitCode) ? after.exitCode : '未记录'}）`,
      `- **还原核对**：${restore.ok === true ? `通过（${Number.isInteger(restore.checked) ? restore.checked : '未记录'} 个文件）` : '未通过/未记录'}`,
    ]
  }

  const standardsLine = axisLine('Standards 规范轴', axes.standards, cardTs)
  const specLine = axisLine('Spec 验收轴', axes.spec, cardTs)
  for (const [name, axis] of [['Standards 规范轴', axes.standards], ['Spec 验收轴', axes.spec]]) {
    if (!axis || typeof axis !== 'object' || !['PASS', 'WARN'].includes(axis.verdict) || axis.card_ts !== cardTs || !clipText(axis.evidence, 10)) {
      unverified.push(`${name}结论不完整`)
    }
  }

  let docLines = []
  let docObsValid = false
  if (isDoc) {
    const digests = docRec && typeof docRec === 'object' && Array.isArray(docRec.content_digests) ? docRec.content_digests : []
    const validDigests = digests.filter((d) => d && typeof d.path === 'string' && typeof d.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(d.sha256))
    const recOk = !!docRec && typeof docRec === 'object' && docRec.kind === 'doc' && docRec.code_checks === 'not_applicable' &&
      docRec.card_ts === cardTs && validDigests.length > 0 && validDigests.length === digests.length
    if (!recOk) unverified.push('文档内容验收记录缺失或不属于当前卡')
    const tokens = recOk ? validDigests.map((d) => `${d.path}@${d.sha256.slice(0, 12)}`.toLowerCase()) : []
    for (const [name, axis] of [['Standards 规范轴', axes.standards], ['Spec 验收轴', axes.spec]]) {
      const ev = axis && typeof axis.evidence === 'string' ? axis.evidence.toLowerCase() : ''
      if (recOk && !tokens.every((t) => ev.includes(t))) unverified.push(`${name}证据未绑定文档内容摘要`)
    }
    // 本次可信的现场观察是文档卡 PASS 的必要证据：历史 PASS 时刻的记录 + 两轴旧摘要只能说明「当时」，
    // 不能证明导出时文档仍是那份内容（用户可能在 PASS 之后又改了文档）。缺观察 / 空 / 别的卡 / 版本或 kind 不对 / 状态非 accepted 一律未验证。
    docObsValid = !!docObs && docObs.v === 1 && docObs.kind === 'doc' && docObs.card_ts === cardTs && docObs.status === 'accepted'
    if (!docObs) unverified.push('本次未取得可信的文档现场观察（导出时未重新采样），不能确认当前文档内容；历史 PASS 时刻记录仅供参考')
    else if (!docObsValid) unverified.push(`当前文档内容未能确认（观察无效或不属于当前卡，状态：${typeof docObs.status === 'string' ? docObs.status : '未知'}）`)
    docLines = [
      '',
      '### 3b. 文档内容验收 (Document Acceptance)',
      `- **验收记录**：${recOk ? `已记录 ${validDigests.length} 份文档的内容摘要（采样于 PASS 时刻）` : '缺失或不属于当前卡（未验证）'}`,
      `- **当前内容复核**：${docObsValid ? '本次导出前重新采样，内容与记录一致' : docObs ? `本次重新采样无效或未通过（${typeof docObs.status === 'string' ? docObs.status : '未知'}）` : '导出时未重新采样，当前内容未复核（仅有 PASS 时刻的历史记录，不能据此宣称当前内容未变）'}`,
    ]
  }

  // PASS 由证据派生：任何一项缺失/失效/验证失败都会拦住 PASS 头条。
  const evidenceComplete = unverified.length === 0
  const passed =
    evidenceComplete &&
    state.completed_ok === true &&
    state.verdict === 'PASS' &&
    state.verdict_role === 'auditor' &&
    !staleNow
  if (!passed) unverified.push('审查角色（auditor）的最终裁定尚未取得 PASS')

  return [
    '## 📋 Carlos 完工电子质检交付单',
    '',
    `> **任务目标**：${clipText(goal, 300)}`,
    `> **用户原话**：\`${clipText(quote, 200)}\``,
    `> **当前状态**：${passed ? `✅ PASS（已有当前任务的审查角色交叉复核裁定；角色不等于独立身份证明）${declared.length ? `；另有 ${declared.length} 项验收无法机器验证，见 4b` : ''}` : '⚠️ 未完成 / 未验证（不得据此宣称验收通过）'}`,
    '',
    '### 1. 修改范围与授权文件 (Scope)',
    scope.length > 0 ? scope.map((s) => `- \`${s}\``).join('\n') : '- 零文件改动 (只读/分析)',
    newFiles.length > 0 ? '\n**获授权新建文件**：\n' + newFiles.map((f) => `- \`${f}\``).join('\n') : '',
    '',
    '### 2. 真实验证证据 (Verification Proof)',
    ...verifyLines,
    '',
    '### 3. 负对照证据 (Negative Control)',
    ...falsifyLines,
    ...docLines,
    '',
    '### 4. 交叉复核结论 (Cross Review，由审查角色提交)',
    standardsLine,
    specLine,
    '',
    ...(declared.length
      ? [
          '### 4b. 无法机器验证的验收项 (Declared Unverifiable)',
          '> 以下验收项由审查角色显式声明「无法机器验证」，**不是已通过**；声明不放宽任何门禁。',
          ...declared.map((d) => `- 「${clipText(redact(d.item), 120)}」：${clipText(redact(d.reason), 200)}`),
          '',
        ]
      : []),
    '### 5. 未验证项',
    unverified.length > 0 ? unverified.map((u) => `- ${u}`).join('\n') : '- 无（证据齐备）',
    '',
    '### 6. 安全保障与回滚说明',
    `- 🛡️ 改动前快照由派发记录生成；还原入口：\`flow_revert_plan({ sessionId: "${clipText(options.sessionId || state.sessionId || '<填入会话ID>', 80)}" })\``,
    '- 💡 还原计划**不会自动执行**，需人工确认后按计划操作；',
    '- ℹ️ 本交付单只投影导出时的真实证据，不补造 PASS，也不自动重跑命令。',
    '',
    '### 7. 人工点验清单（需人工确认，不影响 PASS，也不计入未验证项）',
    '> 以下为人工复核提示，不参与自动验证判定，不替代上面的真实验证证据。',
    `- [ ] 对照任务目标确认实际效果符合预期：${clipText(goal, 160)}`,
    '- [ ] 对照授权范围与 new_files 清单确认无遗漏授权文件，也无意外越界改动',
    '- [ ] 若涉及界面、外部服务或人工体验，请在真实环境手动点验（自动验证命令无法覆盖）',
    '- [ ] 如需还原，先检查 flow_revert_plan 的输出并人工确认后再执行；还原不会自动执行',
    ...deriveManualChecklist(card),
    ...(Array.isArray(options.insights) && options.insights.length
      ? ['', formatInsightsText(options.insights)]
      : []),
    typeof notes === 'string' && notes.trim() ? `\n> **审查员附注**：${clipText(redactSheet(notes), 500)}` : '',
  ].join('\n')
}

/**
 * 真实导出动作：把交付单写成 Markdown 文件。
 * - 必须显式给出输出目录（由本次获授权范围决定），不猜默认位置；
 * - 内容先脱敏；
 * - 原子写入并返回 sha256，导出是否成功由返回值如实报告。
 */
export async function exportQASheet(state = {}, options = {}) {
  const path = await import('node:path')
  const { createHash } = await import('node:crypto')
  const outDir = options.outDir
  if (typeof outDir !== 'string' || !outDir.trim()) {
    return { ok: false, reason: '未指定获授权的输出目录' }
  }
  if (!path.isAbsolute(outDir)) return { ok: false, reason: '输出目录必须是绝对路径' }
  const sessionId = clipText(options.sessionId || state.sessionId || 'unknown', 80).replace(/[^\w.-]+/g, '-') || 'unknown'
  const body = redactSheet(generateQASheet(state, options.notes || '', { stale: options.stale === true, doc: options.doc, docAcceptance: options.docAcceptance }))
  const file = path.join(outDir, `carlos-qa-sheet-${sessionId}.md`)
  try {
    writeFileAtomic(file, body, { encoding: 'utf8' })
  } catch (e) {
    return { ok: false, reason: `写入失败：${e && e.code ? e.code : 'UNKNOWN'}` }
  }
  const sha256 = createHash('sha256').update(body, 'utf8').digest('hex')
  return { ok: true, path: file, sha256, bytes: Buffer.byteLength(body, 'utf8') }
}

export function narrate(event = {}) {
  const reason = event.reason || event.msg || '逻辑冲突';
  return {
    text: `⚠️ 抱歉，这里有点问题，建议检查一下配置：${reason}`,
    action: '查看原文'
  };
}

/**
 * 门禁拦截大白话翻译器（100% 通俗人话，零技术黑话）
 */
export function translateGateError(technicalMsg, state = {}) {
  const msg = String(technicalMsg || '');
  const mode = state && state.mode === 'guide' ? 'guide' : 'pro';
  if (/审查者（auditor）处于只读审查模式|auditor.*只读/i.test(msg)) {
    return friendlyGuidance('auditor_readonly', { mode });
  }
  if (/两轴审查未齐|双轴|交叉复核未齐|审查轴未齐|两轴审计未齐|两轴.*未齐/.test(msg)) {
    return friendlyGuidance('cross_review_pending', { mode });
  }
  if (/验证结果已过期|验证.*?(?:过期|STALE)|STALE.*验证|验证通过后代码又有改动/i.test(msg)) {
    return friendlyGuidance('verify_stale', { mode });
  }
  if (/没有留痕|record/i.test(msg)) {
    return '🛑 为了防止代码改乱，我先帮您踩了刹车。\n💡 为什么停下：还没记录这次要修改的具体目标。\n👉 怎么办：请先告诉我这次修改的目标是什么。';
  }
  if (/越界|scope.*越界|不在.*范围/i.test(msg)) {
    return '🛑 发现 AI 正在尝试修改没有约定过的文件。\n💡 为什么停下：这次只约定了修改特定文件，AI 越界去动了其他代码。\n👉 怎么办：如果您确实需要改它，请回复“允许追加”；否则我将阻止它的改动。';
  }
  if (/未\s*claim|入场券|名额/i.test(msg)) {
    return '🛑 尚未领取这次工作的「入场券」。\n💡 为什么停下：门禁需要先登记是谁在写代码还是在复核。\n👉 怎么办：请先执行角色认领（claim），登记后再开始工作。';
  }
  if (/占位卡尚未补齐|激活占位卡/i.test(msg)) {
    return '🛑 任务卡还需要补齐必要信息。\n💡 为什么停下：刚才自动记录了目标，但还没确认要改哪些文件和怎么验证。\n👉 怎么办：请告诉我修改文件的路径（或直接说“按方案改”）。';
  }
  if (/stale|过期/i.test(msg)) {
    return '🛑 这张任务卡已经过期或失效。\n💡 为什么停下：可能太久未操作，或目标已被推翻。\n👉 怎么办：请重新说明一下目标，我将为您开启一张新卡。';
  }
  if (/自己.*批|executor.*无权.*PASS|无权记录\s*PASS/i.test(msg)) {
    return '🛑 写代码的角色不能自己给自己批作业。\n💡 为什么停下：为了保证代码质量，必须由独立的复核角色检查。\n👉 怎么办：请由独立的复核角色重新领取审查；门禁不会自动派发，也不会自动完成验收。';
  }
  if (/推翻|换思路|换方案/i.test(msg)) {
    return '🛑 检测到您想推翻当前思路、换个方案。\n👉 可先用 flow_revert_plan 生成还原计划；还原不会自动执行，需要您确认。';
  }
  if (/未指定\s*verify|没有可核验的验证/i.test(msg)) {
    return '🛑 任务还没有指定验证方法。\n💡 为什么停下：没有验证命令就无法确认改动是否真正修好。\n👉 怎么办：请提供验证命令，或者让我帮您自动跑现有测试。';
  }
  if (/验证未通过|exitCode/i.test(msg)) {
    return '🛑 验证命令跑失败了，说明还有问题没解决。\n💡 为什么停下：改动后的代码未能通过测试。\n👉 怎么办：请继续修复代码，直到测试全绿。';
  }

  return `🛑 为了防止代码改乱，我先帮您踩了刹车。\n💡 为什么停下：${msg}\n👉 怎么办：回复“取消门禁”可重置任务状态，或直接告诉我您的具体要求。`;
}

// 只投影白名单摘要；不读取文件、不调用宿主，也不信任 UI 自报步骤。
// observation 只由 flow_status 的本次权威验证采样提供，缺失即未知。
export function deriveWizardStatus(s = {}, observation = {}) {
  const card = s.card
  const text = (v) => typeof v === 'string' && v.trim().length > 0
  const list = (v) => Array.isArray(v) && v.length > 0 && v.every(text)
  const stamp = (v) => typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN
  const currentTs = stamp(s.card_ts)
  const current = (v) => Number.isFinite(stamp(v)) && stamp(v) >= currentTs
  const hash = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/i.test(v)
  const labels = { start: '启动', goal: '说明目标', scope: '范围与验收', execution: '执行', checks: '检查与负对照', review: '独立审查', complete: '完成', problem: '处理问题' }
  const out = {
    stage: 'start', stage_label: labels.start, status: 'waiting', completed_ok: false,
    goal: card && text(card.goal) ? '已记录目标' : '尚未记录目标',
    scope_count: Array.isArray(card?.scope) ? card.scope.length : 0,
    reason: '请在原对话说明希望解决的问题。', next_responsible: '用户',
    sampled_at: Number.isFinite(observation.sampled_at) ? observation.sampled_at : null,
    warning_count: 0,
  }
  const at = (stage, reason, status = 'waiting', who = '原任务助手') => ({ ...out, stage, stage_label: labels[stage], reason, status, next_responsible: who })
  if (!card || typeof card !== 'object' || Array.isArray(card)) return out
  if (!text(card.goal)) return at('goal', '请先明确任务目标。', 'waiting', '用户')
  if (card.kind === 'doc') return deriveDocWizard(s, observation, { out, at, text, list, stamp, currentTs })
  if (!Number.isFinite(currentTs) || currentTs <= 0 || !list(card.scope) || !list(card.acceptance) || !text(card.verify?.cmd) ||
      !Array.isArray(s.activation_pending) || s.activation_pending.length > 0) {
    return at('scope', '修改范围或验收依据尚未完整确认，不能开始执行。', 'blocked', '用户与原任务助手')
  }
  if (s.audit_pending) return at('problem', '审计记录尚未确认，不能宣称完成。', 'unknown')
  if (s.stale === true || observation.task_stale === true || s.bypass === true) return at('problem', '任务已过期或处于免检状态，需要重新确认正常流程。', 'blocked')
  const lv = s.last_verify
  const lf = s.last_falsify
  if (lf?.restore?.ok === false) return at('problem', '负对照后还原未通过核对，请先确认工作区。', 'blocked')
  if (!lv) return at('execution', '执行状态待确认；派发记录不代表工作已完成。', 'unknown')
  const bound = lv.card_ts === s.card_ts && current(lv.ts) && text(lv.cmd) && lv.cmd.trim() === card.verify.cmd.trim()
  if (!bound) return at('checks', '验证证据不属于当前任务，需要重新检查。', 'blocked')
  if (observation.verify_state === 'stale') return at('checks', '验证后内容发生变化，需要重新检查。', 'blocked')
  if (lv.ok !== true || observation.verify_state === 'fail') return at('checks', '检查未通过或验证依据不可用，不能继续。', 'blocked')
  if (observation.verify_passed !== true || observation.verify_state !== 'pass' || observation.fingerprint_available !== true || lv.exitCode !== 0 || !hash(lv.output_hash)) {
    return at('checks', '当前有效验证证据尚未确认，不能继续。', 'unknown')
  }
  // 现有负对照没有独立 card_ts；通过当前验证的命令、时间与输出哈希绑定。
  // 时间未知、空哈希、超时或仅自报 meaningful 都不构成有效负对照。
  const negative = lf && (lf.card_ts === undefined || lf.card_ts === s.card_ts) && current(lf.ts) && stamp(lv.ts) >= stamp(lf.ts) &&
    text(lf.cmd) && lf.cmd.trim() === card.verify.cmd.trim() && lf.verdict === 'meaningful' &&
    lf.before?.ok === false && Number.isInteger(lf.before?.exitCode) && lf.before.exitCode > 0 && hash(lf.before.hash) &&
    lf.after?.ok === true && lf.after.exitCode === 0 && hash(lf.after.hash) && lf.after.hash === lv.output_hash &&
    lf.restore?.ok === true && Number.isInteger(lf.restore.checked) && lf.restore.checked > 0 &&
    Array.isArray(lf.restore.mismatched) && lf.restore.mismatched.length === 0
  if (!negative) return at('checks', '负对照及还原的当前有效证据尚未齐全。', 'blocked')
  const axes = ['standards', 'spec'].map((name) => s.audit_axes?.[name])
  const axisCurrent = (axis) => axis && axis.card_ts === s.card_ts && current(axis.ts) && stamp(axis.ts) >= stamp(lv.ts)
  if (axes.some((axis) => axisCurrent(axis) && axis.verdict === 'FAIL')) return at('review', '独立审查发现问题，需先处理后重新检查。', 'blocked', '独立审查者')
  if (!axes.every((axis) => axisCurrent(axis) && ['PASS', 'WARN'].includes(axis.verdict) && text(axis.evidence))) {
    return at('review', '当前任务的两项独立审查证据尚未齐全。', 'waiting', '独立审查者')
  }
  out.warning_count = axes.filter((axis) => axis.verdict === 'WARN').length
  const final = s.completed_ok === true && s.verdict === 'PASS' && s.verdict_role === 'auditor' &&
    Number.isInteger(s.dispatch_count) && s.dispatch_count > 0 && current(s.verdict_ts) &&
    stamp(s.verdict_ts) >= Math.max(stamp(lv.ts), ...axes.map((axis) => stamp(axis.ts)))
  if (!final) return at('review', '尚无当前任务的合法独立最终裁定，不能宣称完成。', 'waiting', '独立审查者')
  return { ...at('complete', out.warning_count ? '检查与独立裁定已确认；仍有审查提醒。' : '检查与独立裁定已确认。', 'complete', '无需继续'), completed_ok: true }
}

// 文档卡向导：只消费 flow_status 本次现场采样的 observation.doc（kind、路径安全、当前内容、基线/越界复核、
// 两轴证据绑定当前内容、合法 auditor 最终裁定）。state.doc_acceptance 是 PASS 时刻的自报快照，
// 不会被读取来变绿；未知 / 文件变化 / 未创建产物 / 外部脏代码变化一律不得 complete。
// verify / 负对照对文档卡不适用，既不要求，也不会因此变绿或变红。
function deriveDocWizard(s, observation, h) {
  const { out, at, text, list, stamp, currentTs } = h
  const card = s.card
  out.kind = 'doc'
  out.code_checks = 'not_applicable'
  const withDoc = (stage, reason, status = 'waiting', who = '原任务助手') => ({ ...at(stage, reason, status, who), kind: 'doc', code_checks: 'not_applicable' })
  const paths = [...(Array.isArray(card.scope) ? card.scope : []), ...(Array.isArray(card.new_files) ? card.new_files : [])]
  out.scope_count = paths.length
  if (!Number.isFinite(currentTs) || currentTs <= 0 || !list(paths) || !list(card.acceptance) || text(card.verify?.cmd) ||
      !Array.isArray(s.activation_pending) || s.activation_pending.length > 0) {
    return withDoc('scope', '文档范围或验收依据尚未完整确认（文档卡不应带验证命令），不能开始执行。', 'blocked', '用户与原任务助手')
  }
  if (s.audit_pending) return withDoc('problem', '审计记录尚未确认，不能宣称完成。', 'unknown')
  if (s.stale === true || observation.task_stale === true || s.bypass === true) return withDoc('problem', '任务已过期或处于免检状态，需要重新确认正常流程。', 'blocked')
  const d = observation.doc
  const axisNames = ['standards', 'spec']
  if (!d || typeof d !== 'object' || d.v !== 1 || d.kind !== 'doc' || d.card_ts !== s.card_ts) {
    return withDoc('execution', '文档内容的当前观察缺失或不属于当前任务，不能确认进度。', 'unknown')
  }
  if (!Number.isInteger(s.dispatch_count) || s.dispatch_count <= 0) return withDoc('execution', '尚无派发记录；派发记录也不代表工作已完成。', 'unknown')
  if (d.paths_safe === false) return withDoc('problem', '文档路径未通过安全复核，需要重新确认。', 'blocked')
  if (d.status === 'unknown' || d.state_changed === true || d.paths_safe !== true) return withDoc('checks', '当前文档内容无法确认（观察未知或期间状态已变化），不能继续。', 'unknown')
  if (d.content === 'missing') return withDoc('checks', '授权的文档产物尚未创建或已被删除，不能宣称完成。', 'blocked')
  if (d.content !== 'current') return withDoc('checks', '当前文档内容无法确认，不能继续。', 'unknown')
  if (d.baseline?.state === 'changed' || d.scope_clean === false) return withDoc('problem', '检测到授权文档以外的内容发生了变化，需要先处理。', 'blocked')
  if (d.baseline?.state !== 'ok' || d.scope_clean !== true) return withDoc('checks', '授权范围外的变化无法确认，不能继续。', 'unknown')
  if (axisNames.some((name) => d.axes?.[name] === 'fail')) return withDoc('review', '独立审查发现问题，需先处理后重新审查。', 'blocked', '独立审查者')
  if (axisNames.some((name) => d.axes?.[name] !== 'bound')) {
    return withDoc('review', '两项独立审查证据尚未齐全，或文档在审查之后发生了变化，需要重新审查。', 'waiting', '独立审查者')
  }
  out.warning_count = Number.isInteger(d.axes?.warn_count) ? d.axes.warn_count : 0
  const axisTs = axisNames.map((name) => stamp(s.audit_axes?.[name]?.ts))
  const final = d.final_verdict === true && s.completed_ok === true && s.verdict === 'PASS' && s.verdict_role === 'auditor' &&
    Number.isFinite(stamp(s.verdict_ts)) && axisTs.every((t) => Number.isFinite(t)) && stamp(s.verdict_ts) >= Math.max(...axisTs)
  if (!final) return withDoc('review', '尚无当前任务的合法独立最终裁定，不能宣称完成。', 'waiting', '独立审查者')
  if (d.acceptance_record === 'mismatch') return withDoc('review', '文档在最终裁定之后发生了变化，需要重新审查。', 'blocked', '独立审查者')
  if (d.acceptance_record !== 'matches') return withDoc('review', '裁定时刻的内容验收记录缺失，无法确认，不能宣称完成。', 'unknown', '独立审查者')
  if (d.status !== 'accepted') return withDoc('checks', '文档内容验收的当前状态未确认，不能宣称完成。', 'unknown')
  return { ...withDoc('complete', out.warning_count ? '文档内容验收与独立裁定已确认；仍有审查提醒。代码检查不适用。' : '文档内容验收与独立裁定已确认。代码检查不适用。', 'complete', '无需继续'), completed_ok: true }
}
