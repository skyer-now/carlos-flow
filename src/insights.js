// src/insights.js — 公版证据洞察引擎（纯同步、零外部依赖、只读建议）
//
// 约束：
// 1. 只有真实证据才生成洞察；0 命中完全静默。
// 2. 洞察仅供用户决定，AI 不得自行执行；模块不修改裁定、不派发、不调用修复。
// 3. 支持 v1 七类 + v2 三类（重复实现、破坏性接口变更、构建产物残留）。
// 4. 敏感值绝不进入事实、建议或修复 Prompt。

import { isSecretBearingPath, hasSecretContent } from './secret-paths.js'

export const INSIGHT_SCENARIOS = {
  hardcoded_secret: { weight: 100, label: '凭据硬编码' },
  vacuous_test: { weight: 90, label: '测试判别力不足' },
  breaking_api_change: { weight: 85, label: '破坏性接口变更' },
  scope_violation: { weight: 80, label: '越界写入' },
  repeated_failure: { weight: 70, label: '连续失败' },
  undeclared_dependency: { weight: 60, label: '未声明依赖' },
  duplicate_implementation: { weight: 55, label: '重复实现' },
  format_pollution: { weight: 50, label: '格式污染' },
  silent_catch: { weight: 40, label: '空 catch' },
  build_artifact_residue: { weight: 30, label: '构建产物残留' },
}

const BUILTIN_MODULES = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'crypto', 'dgram', 'dns', 'events',
  'fs', 'http', 'http2', 'https', 'module', 'net', 'os', 'path', 'perf_hooks', 'process',
  'querystring', 'readline', 'stream', 'string_decoder', 'timers', 'tls', 'tty', 'url',
  'util', 'v8', 'vm', 'worker_threads', 'zlib', 'test', 'sqlite', 'node:test',
])

const SCENARIO_TEXT = {
  hardcoded_secret: {
    pro: {
      tag: '安全合规 · 凭据明文硬编码',
      fact: (d) => `命中凭据特征：${d.file || '改动内容'}${d.line ? ` 第 ${d.line} 行` : ''}（只记录位置与类别，不记录凭据值）。`,
      advice: '移除明文凭据，改从环境变量或安全凭据库读取，并轮换已暴露凭据。',
      prompt: (d) => `请检查 ${d.file || '本次改动'}${d.line ? ` 第 ${d.line} 行附近` : ''} 的疑似明文凭据。先移除硬编码值，改为从环境变量读取，并说明需要轮换的凭据类别；不要在任何输出中打印凭据值。完成后运行相关测试与凭据扫描。`,
    },
    guide: {
      tag: '密码密钥写死在代码里了',
      fact: (d) => `在 ${d.file || '改动内容'}${d.line ? ` 第 ${d.line} 行` : ''} 发现疑似写死的密钥或密码（不显示具体值）。`,
      advice: '把密钥从代码里删掉，改从本地环境变量读取，并换一把新密钥。',
      prompt: (d) => `请把 ${d.file || '代码'}${d.line ? ` 第 ${d.line} 行附近` : ''} 写死的密钥删掉，改成从环境变量读取；不要打印密钥内容，并提醒我更换已暴露的密钥。改完运行测试确认没有破坏功能。`,
    },
  },
  vacuous_test: {
    pro: {
      tag: '测试有效性 · 测试判别力不足',
      fact: (d) => `负对照显示：${d.reason || `撤掉本次改动后测试仍然通过（exitCode=${d.beforeExit ?? 0}）`}。`,
      advice: '补充对返回值、状态或副作用的精确断言，让测试在缺陷存在时失败。',
      prompt: (d) => `请检查 ${d.file || '本次涉及的测试'} 的断言。负对照证据：${d.reason || '撤掉本次改动后测试仍然通过'}。请补充能区分修复前后行为的断言，确保缺陷存在时测试失败、修复后通过；不要通过跳过测试或删除断言来变绿。`,
    },
    guide: {
      tag: '测试没起作用',
      fact: (d) => `撤掉这次修复后测试还是通过，说明测试没有真正检查到问题（${d.file || '相关测试'}）。`,
      advice: '给测试加上真实的结果检查，让它在问题还在时报错。',
      prompt: (d) => `请检查 ${d.file || '相关测试'}。现在把修复撤掉测试仍然通过，说明它没测到问题。请补上对实际结果的检查，让有问题时测试会失败；改完请重新运行测试。`,
    },
  },
  scope_violation: {
    pro: {
      tag: '模块边界 · 越界写入',
      fact: (d) => `检测到未在当前任务授权范围内的改动：${d.file || '未授权文件'}。`,
      advice: '核对是否误改公共文件；撤销越界改动，或由用户明确扩大任务范围后再改。',
      prompt: (d) => `请检查越界改动 ${d.file || '未授权文件'}。它不在当前任务授权范围内：请先说明改动目的，并撤销不属于本次任务的修改；如果确实需要修改该文件，先停下来请我确认扩大任务范围，不要自行追加授权。`,
    },
    guide: {
      tag: '改到范围外面的文件了',
      fact: (d) => `这次任务没允许修改 ${d.file || '某个文件'}，但工作区里出现了对它的改动。`,
      advice: '先确认是不是改错地方了，把不该改的文件恢复原样。',
      prompt: (d) => `请检查 ${d.file || '这个文件'} 的改动。它不在当前任务允许修改的范围内：请说明为什么改它，并撤销不属于本次任务的修改；如果需要改它，先问我是否同意扩大范围。`,
    },
  },
  repeated_failure: {
    pro: {
      tag: '验证过程 · 连续失败',
      fact: (d) => `同一验证命令在代码未变化时已连续失败 ${d.count} 次${d.cmd ? `（${d.cmd}）` : ''}。${d.environmentHint ? '错误输出包含环境/端口/网络线索，优先排查环境。' : '请先阅读错误输出，避免继续盲改。'}`,
      advice: d_environHintAdvice(),
      prompt: (d) => `当前验证命令${d.cmd ? `（${d.cmd}）` : ''}已在代码未变化时连续失败 ${d.count} 次。${d.environmentHint ? '错误输出有环境阻塞线索，请先检查依赖服务、端口或网络，不要盲改业务代码。' : '请先阅读完整错误输出，定位失败根因后再做最小修改；不要重复运行同一条命令空耗。'}改完重新验证。`,
    },
    guide: {
      tag: '同一个测试一直过不了',
      fact: (d) => `同一项检查在代码没变的情况下已经失败 ${d.count} 次${d.cmd ? `（${d.cmd}）` : ''}。`,
      advice: d_environHintAdvice(),
      prompt: (d) => `同一个检查已经连续失败 ${d.count} 次${d.cmd ? `（${d.cmd}）` : ''}。${d.environmentHint ? '请先检查本地服务、端口或网络是不是没准备好，不要一直改代码。' : '请先看完整报错，找到真正原因再改，不要反复重跑。'}处理后重新验证。`,
    },
  },
  undeclared_dependency: {
    pro: {
      tag: '依赖管理 · 未声明依赖',
      fact: (d) => `源码引用了未在依赖清单声明的外部模块：${d.dep || '未知包'}${d.file ? `（${d.file}${d.line ? `:${d.line}` : ''}）` : ''}。`,
      advice: '在依赖清单中正式声明，或改用 Node 内置/已有依赖实现。',
      prompt: (d) => `请检查 ${d.file || '源码'}${d.line ? ` 第 ${d.line} 行` : ''} 引用的外部包 ${d.dep || ''}。它没有在项目依赖清单中声明：请改为已声明依赖或 Node 内置模块；如果确实需要该包，请明确说明并补上依赖声明与安装步骤。完成后运行测试。`,
    },
    guide: {
      tag: '用了没登记的新软件包',
      fact: (d) => `代码里用了 ${d.dep || '一个新软件包'}，但项目配置里没有声明它（${d.file || '源码'}${d.line ? `:${d.line}` : ''}）。`,
      advice: '要么换成已有工具，要么在配置文件里正式登记这个包。',
      prompt: (d) => `请检查 ${d.file || '源码'}${d.line ? ` 第 ${d.line} 行` : ''} 用到的 ${d.dep || '新软件包'}。项目没有登记它：请换成已有依赖或 Node 自带功能；如果确实需要，请在依赖清单里正式声明并说明安装方式。改完运行测试。`,
    },
  },
  format_pollution: {
    pro: {
      tag: '变更卫生 · 格式污染',
      fact: (d) => `R13 提示 ${d.file || '目标文件'} 的改动行数占比过高（约 ${d.lines ?? '大量'} 行），可能混入无关格式化。`,
      advice: '撤销无关排版变更，只保留修复所需的逻辑差异。',
      prompt: (d) => `请检查 ${d.file || '目标文件'} 的差异。R13 提示改动范围过大（约 ${d.lines ?? '大量'} 行），可能混入无关格式化：请撤销与本次修复无关的排版/空格改动，只保留必要逻辑修改，并重新运行验证。`,
    },
    guide: {
      tag: '改动太乱了',
      fact: (d) => `${d.file || '目标文件'} 一下子改了约 ${d.lines ?? '大量'} 行，可能把无关的排版也一起改了。`,
      advice: '只保留真正修问题的那几行，把无关排版改回去。',
      prompt: (d) => `请检查 ${d.file || '目标文件'} 的改动。它改了太多行（约 ${d.lines ?? '大量'} 行），可能混入了无关排版：请只保留修复问题需要的改动，把无关格式改回去，再运行测试确认。`,
    },
  },
  silent_catch: {
    pro: {
      tag: '健壮性 · 空 catch',
      fact: (d) => `发现空 catch 或只写注释的异常块：${d.file || '源码'}${d.line ? ` 第 ${d.line} 行` : ''}。`,
      advice: '至少记录错误日志或向上抛出，不要无提示吞掉异常。',
      prompt: (d) => `请检查 ${d.file || '源码'}${d.line ? ` 第 ${d.line} 行` : ''} 的空 catch。请不要静默吞掉异常：至少记录包含错误信息的日志，或按业务语义向上抛出/返回明确错误；保持原有正常流程兼容，并运行相关测试。`,
    },
    guide: {
      tag: '报错被假装没看见',
      fact: (d) => `${d.file || '代码'}${d.line ? ` 第 ${d.line} 行` : ''} 有一个空的 catch，出错了没有任何提示。`,
      advice: '出错时至少要打印日志或把错误报出来，不能当作没发生。',
      prompt: (d) => `请检查 ${d.file || '代码'}${d.line ? ` 第 ${d.line} 行` : ''} 的空 catch。不要在出错时什么都不做：至少把错误日志打印出来，或者把错误交给上层处理；改完运行测试。`,
    },
  },
  duplicate_implementation: {
    pro: {
      tag: '代码维护 · 重复实现',
      fact: (d) => (d.otherFile
        ? `跨文件重复代码块：${d.file}:${d.startLine || d.line}-${d.endLine || d.line} 与 ${d.otherFile}:${d.otherStart}-${d.otherEnd}（${d.lines} 行规范化后一致）。`
        : `跨文件重复代码块：${d.file || '源码'} 与其它文件存在相似逻辑。`),
      advice: '确认两处职责是否一致；适合共享时提取单一辅助函数，避免以后改一处漏一处。',
      prompt: (d) => (d.otherFile
        ? `请检查 ${d.file}:${d.startLine || d.line}-${d.endLine || d.line} 与 ${d.otherFile}:${d.otherStart}-${d.otherEnd} 的重复代码块。先确认两处业务语义与边界是否一致；若确实相同，请提取为单一共享函数并保留现有公开接口与行为，补充测试；若语义不同，请不要强行合并。`
        : `请检查 ${d.file || '源码'} 的重复代码块，确认语义后决定是否提取共享实现并补充测试。`),
    },
    guide: {
      tag: '同样的代码抄了好几遍',
      fact: (d) => (d.otherFile
        ? `${d.file}:${d.startLine || d.line}-${d.endLine || d.line} 和 ${d.otherFile}:${d.otherStart}-${d.otherEnd} 有 ${d.lines} 行几乎一模一样。`
        : `${d.file || '源码'} 里有重复写的代码。`),
      advice: '如果两处做的是同一件事，可以合并成一个公用函数，以后只改一个地方。',
      prompt: (d) => (d.otherFile
        ? `请检查 ${d.file}:${d.startLine || d.line}-${d.endLine || d.line} 和 ${d.otherFile}:${d.otherStart}-${d.otherEnd} 重复的代码。先确认两处是不是同一用途；如果是，请合成一个公用函数并补测试；如果不是，请保留原样并说明区别。`
        : `请检查 ${d.file || '源码'} 里的重复代码，确认后再决定是否合并。`),
    },
  },
  breaking_api_change: {
    pro: {
      tag: '接口兼容 · 破坏性接口变更',
      fact: (d) => `公开导出 ${d.symbol || '接口'}（${d.file || '源码'}${d.line ? `:${d.line}` : ''}）${d.reason || '签名变化可能破坏既有调用方'}。`,
      advice: '保持旧签名兼容；如必须变更，先确认所有调用方并说明迁移方案。',
      prompt: (d) => `请检查 ${d.file || '源码'}${d.line ? ` 第 ${d.line} 行` : ''} 的公开导出 ${d.symbol || ''}。检测到接口变更：${d.reason || '签名变化'}。请优先恢复旧调用兼容（保留原参数/导出，或提供兼容层），并运行相关测试确认既有调用方不受影响；如必须破坏性变更，请先停下说明影响范围，不要自行删除旧接口。`,
    },
    guide: {
      tag: '把原来的接口改坏了',
      fact: (d) => `${d.file || '源码'} 里的公开功能 ${d.symbol || ''} 被改得可能让旧代码报错：${d.reason || '参数或导出发生变化'}。`,
      advice: '不要删掉旧的用法，先保留旧参数让它还能用。',
      prompt: (d) => `请检查 ${d.file || '源码'} 里公开功能 ${d.symbol || ''} 的改动。${d.reason || '参数或导出发生变化'}：旧代码可能会调用失败。请保留旧参数和旧用法，需要新功能时在旁边增加，并运行测试确认旧用法正常。`,
    },
  },
  build_artifact_residue: {
    pro: {
      tag: '工作区卫生 · 构建产物残留',
      fact: (d) => `执行后新出现在构建输出目录：${d.file || '构建产物'}（${d.reason || '未被授权的新文件'}）。`,
      advice: '将构建输出目录加入忽略规则或在测试末尾清理；不要误删普通新增源码文件。',
      prompt: (d) => `请检查执行后新出现的构建产物 ${d.file || ''}（${d.reason || '位于构建输出目录'}）。先确认它确实不是本次授权的源码或必需的发布文件；若只是构建残留，请清理并在脚本或忽略规则中处理，不要删除未授权的普通源码，处理后重新运行验证。`,
    },
    guide: {
      tag: '测试跑完留下垃圾文件',
      fact: (d) => `运行后多出了构建临时文件：${d.file || '构建产物'}（在输出目录 ${d.dir || ''} 里）。`,
      advice: '把自动生成的临时文件清理掉或加进忽略列表，别误删自己写的源码。',
      prompt: (d) => `请检查运行后多出来的构建文件 ${d.file || ''}。确认它不是你写的源码或需要发布的文件后，清理它并加上忽略/清理步骤；不要误删普通文件，改完再跑一次测试。`,
    },
  },
}

function d_environHintAdvice() {
  return '先读错误输出：有环境/端口/网络线索时先排查环境；否则定位根因后做最小修改，不要重复空跑。'
}

function cleanPath(p) {
  const s = String(p == null ? '' : p).replace(/[\r\n\t]/g, ' ').trim().slice(0, 200)
  return s.replace(/[<>"'`]/g, '')
}

function normalizeLine(n) {
  return Number.isInteger(n) && n > 0 ? n : null
}

function normalizeEvidence(raw) {
  if (!raw || typeof raw !== 'object') return null
  const key = String(raw.key || raw.scenario || '')
  if (!INSIGHT_SCENARIOS[key]) return null
  const file = raw.file ? cleanPath(raw.file) : ''
  const dep = raw.dep ? String(raw.dep).replace(/[^A-Za-z0-9@/_.-]/g, '').slice(0, 80) : ''
  return {
    key,
    source: String(raw.source || 'unknown'),
    sessionId: String(raw.sessionId || ''),
    cardTs: Number.isFinite(raw.cardTs) ? raw.cardTs : null,
    file,
    line: normalizeLine(raw.line),
    startLine: normalizeLine(raw.startLine),
    endLine: normalizeLine(raw.endLine),
    otherFile: raw.otherFile ? cleanPath(raw.otherFile) : '',
    otherStart: normalizeLine(raw.otherStart),
    otherEnd: normalizeLine(raw.otherEnd),
    dir: raw.dir ? String(raw.dir).slice(0, 80) : '',
    symbol: raw.symbol ? String(raw.symbol).slice(0, 120) : '',
    dep,
    count: Number.isFinite(raw.count) ? raw.count : null,
    cmd: raw.cmd ? String(raw.cmd).replace(/[\r\n]/g, ' ').slice(0, 200) : '',
    reason: raw.reason ? String(raw.reason).replace(/[\r\n]/g, ' ').slice(0, 240) : '',
    beforeExit: Number.isInteger(raw.beforeExit) ? raw.beforeExit : null,
    lines: Number.isFinite(raw.lines) ? raw.lines : null,
    environmentHint: raw.environmentHint === true,
    observedAt: raw.observedAt || null,
  }
}

function evidenceId(e) {
  return `${e.key}:${e.file || '-'}:${e.line || e.startLine || 0}:${e.otherFile || ''}:${e.otherStart || 0}:${e.symbol || ''}:${e.dep || ''}`
}

/**
 * 从状态与调用方提供的真实证据中收集洞察证据。
 * 只接受真实业务出口传来的字段，不把审查员自由文本直接当成机器实测。
 */
export function collectEvidence(state = {}, options = {}) {
  const out = []
  const card = state && state.card && typeof state.card === 'object' ? state.card : {}
  const scope = Array.isArray(card.scope) ? card.scope : []
  const sessionId = options.sessionId || state.sessionId || ''
  const cardTs = Number.isFinite(state.card_ts) ? state.card_ts : null

  const push = (raw) => {
    const e = normalizeEvidence({ ...raw, sessionId, cardTs })
    if (e) out.push(e)
  }

  if (Array.isArray(options.evidence)) {
    for (const item of options.evidence) push(item)
  }

  // 凭据硬编码：只接受真实增量命中或明确的改动内容/路径证据。
  if (Array.isArray(options.secret_hits)) {
    for (const h of options.secret_hits) {
      if (!h) continue
      push({ key: 'hardcoded_secret', source: h.source || 'secret_scan', file: h.file, line: h.line, reason: '命中凭据特征（值已省略）' })
    }
  } else if (typeof options.diffText === 'string' && options.diffText) {
    if (hasSecretContent(options.diffText)) {
      push({ key: 'hardcoded_secret', source: 'diff_scan', file: options.diffFile || '代码改动', reason: '增量差异命中凭据特征（值已省略）' })
    }
  } else if (Array.isArray(options.changed_files)) {
    const hit = options.changed_files.find((f) => isSecretBearingPath(f))
    if (hit) push({ key: 'hardcoded_secret', source: 'path_scan', file: hit, reason: '改动涉及敏感路径' })
  }

  // 测试判别力不足：来自真实负对照结论。
  const lf = state && state.last_falsify && typeof state.last_falsify === 'object' ? state.last_falsify : null
  if (lf && lf.verdict === 'vacuous' && (!cardTs || !lf.card_ts || lf.card_ts === cardTs)) {
    const testFile = scope.find((f) => /(?:^|[\\/])(?:test|tests|spec)|\.test\.|\.spec\./i.test(f)) || scope[0] || ''
    push({
      key: 'vacuous_test',
      source: 'falsify',
      file: testFile,
      reason: lf.reason || '撤掉本次改动后测试仍然通过',
      beforeExit: lf.before && Number.isInteger(lf.before.exitCode) ? lf.before.exitCode : 0,
    })
  }
  if (Array.isArray(options.vacuous_tests)) {
    for (const v of options.vacuous_tests) push({ key: 'vacuous_test', source: v.source || 'falsify', ...v })
  }

  // 越界写入：来自真实范围检查。
  const scopeViolations = Array.isArray(options.scope_violations) ? options.scope_violations : []
  for (const v of scopeViolations) {
    const file = typeof v === 'string' ? v : v && v.file
    if (file) push({ key: 'scope_violation', source: options.scope_source || 'scope_check', file })
  }

  // 连续失败：来自持久化的验证循环计数。
  const tracker = state && state.verify_loop_tracker && typeof state.verify_loop_tracker === 'object' ? state.verify_loop_tracker : null
  if (tracker && Number.isFinite(tracker.fail_count) && tracker.fail_count >= 3 &&
      (!cardTs || !tracker.card_ts || tracker.card_ts === cardTs)) {
    const hintText = [options.verify_error_text, state.last_verify && state.last_verify.findings].flat().filter(Boolean).join(' ')
    const environmentHint = /(ECONNREFUSED|EADDRINUSE|ENOTFOUND|ETIMEDOUT|timeout|port|端口|网络|服务未启动)/i.test(hintText)
    push({
      key: 'repeated_failure',
      source: 'verify_loop',
      count: tracker.fail_count,
      cmd: tracker.cmd || (state.last_verify && state.last_verify.cmd) || '',
      environmentHint,
    })
  }
  if (options.repeated_failure && Number.isFinite(options.repeated_failure.count)) {
    push({ key: 'repeated_failure', source: 'verify', ...options.repeated_failure })
  }

  // 未声明依赖：优先使用真实扫描结果。
  if (Array.isArray(options.undeclared_dependencies)) {
    for (const d of options.undeclared_dependencies) {
      if (!d) continue
      if (typeof d === 'string') push({ key: 'undeclared_dependency', source: 'dependency_scan', dep: d })
      else push({ key: 'undeclared_dependency', source: d.source || 'dependency_scan', ...d })
    }
  }

  // 格式污染 R13：来自真实 diff 规则结果。
  if (Array.isArray(options.r13_violations)) {
    for (const v of options.r13_violations) {
      push({ key: 'format_pollution', source: 'r13', file: v.file || v, lines: v.lines, reason: v.message || '' })
    }
  }
  if (Array.isArray(options.format_pollution)) {
    for (const v of options.format_pollution) push({ key: 'format_pollution', source: 'r13', ...v })
  }

  // 空 catch：来自真实源码扫描/差异扫描结果。
  if (Array.isArray(options.silent_catches)) {
    for (const c of options.silent_catches) {
      if (!c) continue
      if (typeof c === 'string') push({ key: 'silent_catch', source: 'catch_scan', file: c })
      else push({ key: 'silent_catch', source: c.source || 'catch_scan', ...c })
    }
  }

  // 重复实现：来自跨文件规范化块扫描。
  if (Array.isArray(options.duplicate_blocks)) {
    for (const b of options.duplicate_blocks) {
      if (!b) continue
      push({
        key: 'duplicate_implementation',
        source: b.source || 'block_scan',
        file: b.file,
        line: b.startLine || b.line,
        startLine: b.startLine,
        endLine: b.endLine,
        otherFile: b.otherFile,
        otherStart: b.otherStart,
        otherEnd: b.otherEnd,
        lines: b.lines,
      })
    }
  }

  // 破坏性接口变更：来自导出签名前后解析对比。
  if (Array.isArray(options.breaking_api_changes)) {
    for (const c of options.breaking_api_changes) {
      if (!c) continue
      push({
        key: 'breaking_api_change',
        source: c.source || 'api_contract',
        file: c.file,
        line: c.line,
        symbol: c.name || c.symbol,
        reason: c.message || c.reason,
      })
    }
  }

  // 构建产物残留：来自执行前后文件清单与输出目录分类。
  const artifacts = Array.isArray(options.build_artifact_residue)
    ? options.build_artifact_residue
    : (Array.isArray(options.artifact_residue) ? options.artifact_residue : [])
  for (const a of artifacts) {
    if (!a) continue
    if (typeof a === 'string') push({ key: 'build_artifact_residue', source: 'artifact_scan', file: a })
    else push({
      key: 'build_artifact_residue',
      source: a.source || 'artifact_scan',
      file: a.file,
      dir: a.dir,
      reason: a.reason,
    })
  }

  return out
}

function buildInsight(evidence, mode) {
  const def = INSIGHT_SCENARIOS[evidence.key]
  const text = SCENARIO_TEXT[evidence.key]
  const branch = text && text[mode] ? text[mode] : null
  const d = evidence
  return {
    id: evidenceId(evidence),
    key: evidence.key,
    mode,
    weight: def ? def.weight : 0,
    severity: def ? def.weight : 0,
    label: def ? def.label : evidence.key,
    tag: branch ? branch.tag : evidence.key,
    fact: branch && typeof branch.fact === 'function' ? branch.fact(d) : '',
    advice: branch ? branch.advice : '',
    prompt: branch && typeof branch.prompt === 'function' ? branch.prompt(d) : '',
    send: branch && typeof branch.prompt === 'function' ? branch.prompt(d) : '',
    source: evidence.source,
    file: evidence.file,
    line: evidence.line,
    observedAt: evidence.observedAt,
    advisoryOnly: true,
  }
}

/**
 * 提取洞察：去重、按严重度排序、最多 Top 2；0 命中返回 []。
 */
export function extractInsights(state = {}, options = {}) {
  const sessionId = options.sessionId || (state && state.sessionId) || ''
  if (!sessionId || sessionId === 'unknown') return []
  const mode = options.mode === 'guide' || state.mode === 'guide' ? 'guide' : 'pro'
  const evidence = collectEvidence(state, options)
  if (!evidence.length) return []
  const seen = new Map()
  for (const e of evidence) {
    const id = evidenceId(e)
    if (!seen.has(id)) seen.set(id, e)
  }
  const sorted = [...seen.values()].sort((a, b) => {
    const wa = INSIGHT_SCENARIOS[a.key]?.weight || 0
    const wb = INSIGHT_SCENARIOS[b.key]?.weight || 0
    if (wb !== wa) return wb - wa
    return evidenceId(a).localeCompare(evidenceId(b))
  })
  return sorted.slice(0, 2).map((e) => buildInsight(e, mode))
}

export function formatInsightsText(insights = [], options = {}) {
  if (!Array.isArray(insights) || insights.length === 0) return ''
  const mode = insights[0]?.mode === 'guide' ? 'guide' : 'pro'
  const title = mode === 'guide' ? '### 质量与安全提示' : '### 质量与架构洞察'
  const lines = [title, '', '> 以下内容仅供用户决定，AI 不得自行执行；不会改变本次裁定。', '']
  insights.forEach((item, i) => {
    lines.push(`${i + 1}. **${item.tag}**`)
    lines.push(`   - 事实：${item.fact}`)
    lines.push(`   - 建议：${item.advice}`)
    if (options.includePrompt !== false && item.prompt) {
      lines.push(`   - 完整修复指令：`)
      lines.push('')
      lines.push('```text')
      lines.push(item.prompt)
      lines.push('```')
      lines.push('')
    }
  })
  return lines.join('\n').trimEnd()
}

export function renderInsightsCardUi(insights = [], options = {}) {
  // 兼容旧导入：实际渲染在 ui/insights-renderer.js；这里做轻量转发由调用方直接引用渲染器。
  if (!Array.isArray(insights) || insights.length === 0) return ''
  const ops = [
    { version: 1, seq: 1, op: 'create', id: 'carlos_insights_root', kind: 'stack', props: { style: { gap: 12 } } },
    { seq: 2, op: 'create', id: 'carlos_insights_title', kind: 'heading', parent: 'carlos_insights_root', props: { text: '质量与架构洞察' } },
  ]
  let seq = 3
  insights.forEach((item, i) => {
    const n = i + 1
    ops.push({ seq: seq++, op: 'create', id: `ci_box_${n}`, kind: 'group', parent: 'carlos_insights_root', props: { style: { gap: 6 } } })
    ops.push({ seq: seq++, op: 'create', id: `ci_md_${n}`, kind: 'markdown', parent: `ci_box_${n}`, props: { text: `**${item.tag}**\n\n- 事实：${item.fact}\n- 建议：${item.advice}` } })
    ops.push({ seq: seq++, op: 'create', id: `ci_btn_${n}`, kind: 'button', parent: `ci_box_${n}`, props: { label: '一键发送修复指令', send: item.prompt } })
  })
  return '```cindy-ui\n' + ops.map((o) => JSON.stringify(o)).join('\n') + '\n```'
}
