// 洞察运行时：只读当前卡的派发基线与 Git 增量，不联网、不修复、不写任务状态。
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { FLOW_HOME, loadState, resolveSessionDir } from './state.js'
import { isHostManagedWorker } from './host-context.js'
import { pathKey } from './card.js'
import { scopeCovers } from './judge/card-scope.js'
import { realKey } from './judge/paths.js'
import { isSecretForWrite } from './secret-write.js'
import { hasSecretContent } from './secret-paths.js'
import { redact } from './redact.js'
import { writeFileAtomic } from './fs-atomic.js'
import { checkGitDiffRules } from './rules.js'
import { collectEvidence, extractInsights } from './insights.js'
import { scanSourceFacts, classifyBuildArtifactResidue, filterUnshownInsights, markInsightsShown } from './insights-evidence.js'
import { renderInsightsForHost, renderInsightsCardOps, getHostInsightCapability } from '../ui/insights-renderer.js'
import { FLOW_CARD_HINT } from './flow-cards.js'
import { registerPendingInsightPrompts } from './insights-host-receipt.js'

export const INSIGHTS_READ_LIMITS = Object.freeze({ fileBytes: 256 * 1024, totalBytes: 1024 * 1024, files: 128, gitBytes: 256 * 1024, timeoutMs: 3000, elapsedMs: 10000 })
const SOURCE = /\.(?:[cm]?js|jsx|ts|tsx|mjs)$/i
const hash = (s) => createHash('sha256').update(String(s)).digest('hex')

export function collectRuntimeInsightOptions(state, options = {}) {
  const diagnostics = []
  const limits = { ...INSIGHTS_READ_LIMITS }
  // 调用方只能收紧默认预算，不能借选项扩大读取边界。
  for (const key of Object.keys(limits)) if (Number.isInteger(options.limits?.[key]) && options.limits[key] > 0) limits[key] = Math.min(limits[key], options.limits[key])
  const result = { sessionId: options.sessionId, diagnostics, evidence: [] }
  if (!state?.card || !options.sessionId || options.sessionId === 'unknown') return result
  let root
  let bytes = 0
  let fileCount = 0
  const startedAt = Date.now()
  const note = (code, file = '') => diagnostics.push({ code, file: redact(file).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240) })
  const git = (args, nullable = false) => {
    if (Date.now() - startedAt >= limits.elapsedMs) { note('elapsed_read_limit'); return null }
    if (bytes >= limits.totalBytes) { note('total_read_limit'); return null }
    const p = spawnSync('git', ['--no-pager', ...args], { cwd: root, encoding: 'utf8', timeout: Math.max(1, Math.min(limits.timeoutMs, limits.elapsedMs - (Date.now() - startedAt))), maxBuffer: Math.min(limits.gitBytes, limits.totalBytes - bytes), windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
    bytes += Buffer.byteLength(p.stdout || '') + Buffer.byteLength(p.stderr || '')
    if (bytes > limits.totalBytes) { note('total_read_limit'); return null }
    if (p.error || p.status !== 0) {
      const absentObject = nullable && !p.error && /does not exist in|exists on disk, but not in/.test(p.stderr || '')
      if (!absentObject) note('git_unavailable_or_limit')
      return absentObject ? undefined : null
    }
    return p.stdout || ''
  }
  // 每一级都拒绝符号链接；内部路径保持原样，只有诊断与展示脱敏。
  const safe = (base, name) => {
    const target = path.resolve(base, name)
    const rel = path.relative(base, target)
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) || isSecretForWrite(rel)) { note('unsafe_or_secret_path', name); return null }
    let current = path.parse(path.resolve(base)).root
    // 基目录的祖先也要检查，避免 backup/ 或项目中间目录被替换为链接。
    const fullParts = path.relative(current, target).split(path.sep)
    for (const part of fullParts) {
      if (Date.now() - startedAt >= limits.elapsedMs) { note('elapsed_read_limit', name); return null }
      current = path.join(current, part)
      try { if (fs.lstatSync(current).isSymbolicLink()) { note('symlink_skipped', name); return null } }
      catch (e) { if (e.code !== 'ENOENT') { note('path_unavailable', name); return null } }
    }
    return target
  }
  const read = (base, name, missing = null) => {
    if (Date.now() - startedAt >= limits.elapsedMs) { note('elapsed_read_limit', name); return null }
    const target = safe(base, name)
    if (!target) return null
    let fd
    try {
      const stat = fs.lstatSync(target)
      if (!stat.isFile()) { note('non_regular_file', name); return null }
      if (++fileCount > limits.files || stat.size > limits.fileBytes || bytes + stat.size + 1 > limits.totalBytes) { note('source_read_limit', name); return null }
      fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
      const buffer = Buffer.alloc(stat.size + 1)
      const size = fs.readSync(fd, buffer, 0, buffer.length, 0)
      bytes += size
      if (size !== stat.size || fs.fstatSync(fd).size !== stat.size) { note('source_changed_during_read', name); return null }
      const text = buffer.subarray(0, size).toString('utf8')
      if (text.includes('\0')) { note('binary_skipped', name); return null }
      return text
    } catch (e) { if (e.code === 'ENOENT') return missing; note('source_unavailable', name); return null }
    finally { if (fd !== undefined) fs.closeSync(fd) }
  }
  try {
    const project = state.card.env?.project || state.last_verify?.cwd || options.cwd
    if (!project) { note('project_missing'); return result }
    // Windows 8.3 短名与长名、macOS 临时目录别名必须先折到同一物理根；仍严格拒绝异仓。
    root = fs.realpathSync.native(project)
    const top = git(['rev-parse', '--show-toplevel'])
    if (top === null || pathKey(fs.realpathSync.native(top.replace(/\r?\n$/, ''))) !== pathKey(root)) { note('project_root_mismatch'); return result }
    if (options.cwd && pathKey(fs.realpathSync.native(options.cwd)) !== pathKey(root)) { note('requested_project_mismatch'); return result }
    const tracked = git(['diff', '--name-only', '-z', 'HEAD', '--'])
    const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'])
    if (tracked === null || untracked === null) return result
    const home = realKey(path.resolve(options.flowHome || FLOW_HOME))
    const paths = [...new Set([...tracked.split('\0'), ...untracked.split('\0')].filter(Boolean))]
    if (paths.length > limits.files) note('current_file_count_limit')
    const current = []
    for (const file of paths.slice(0, limits.files)) {
      if (Date.now() - startedAt >= limits.elapsedMs) { note('elapsed_read_limit'); break }
      // 链接与凭据路径必须先留诊断和范围命中，不能因其真实目标是状态目录而消失。
      const target = safe(root, file)
      const key = target ? realKey(target) : ''
      if (!home || !key || (key !== home && !key.startsWith(home.endsWith('/') ? home : home + '/'))) current.push(file)
    }
    const baseline = new Set((state.dispatch_baseline || []).map(pathKey))
    const allowed = [...(state.card.scope || []), ...(state.card.new_files || [])].filter((f) => typeof f === 'string')
    result.scope_violations = current.filter((f) => !baseline.has(pathKey(f)) && !scopeCovers(allowed, root, path.resolve(root, f)))
    result.secret_hits = current.filter(isSecretForWrite).map((file) => ({ file, source: 'secret_path_scan' }))
    const allowedPaths = allowed.map((f) => path.relative(root, path.resolve(root, f.replace(/#.*$/, '')))).filter((f) => f && !/[*?]/.test(f) && safe(root, f))
    if (allowedPaths.length > limits.files) note('scope_file_count_limit')
    const scopedFiles = allowedPaths.length ? git(['ls-files', '-z', '--', ...allowedPaths.slice(0, limits.files)]) : ''
    // Git 与 path.relative 在 Windows 上分别产生 / 和 \；按路径身份去重，保留首个原始定位路径。
    const candidatePaths = new Map()
    for (const file of [...current, ...(scopedFiles || '').split('\0').filter(Boolean), ...allowedPaths.filter((f) => SOURCE.test(f))]) {
      const key = pathKey(file)
      if (!candidatePaths.has(key)) candidatePaths.set(key, file)
    }
    const candidates = [...candidatePaths.values()]
    if (candidates.length > limits.files) note('file_count_limit')
    // 仅读取本卡最新快照；没有快照的派发前脏文件不归因给本次执行。
    const backupDir = path.join(resolveSessionDir(options.sessionId), 'backup')
    const snapshots = new Map()
    if (Number(state.dispatch_count) > 0 || current.some((f) => baseline.has(pathKey(f)))) {
      const manifest = read(backupDir, 'manifest.jsonl')
      const lines = manifest?.split('\n').filter(Boolean) || []
      if (lines.length > limits.files) note('snapshot_entry_limit')
      for (const line of lines.slice(-limits.files)) {
        if (Date.now() - startedAt >= limits.elapsedMs) { note('elapsed_read_limit'); break }
        try {
          const entry = JSON.parse(line)
          if (entry.card_ts === state.card_ts && typeof entry.orig === 'string') {
            const key = realKey(entry.orig)
            if (key) snapshots.set(key, entry)
            else note('snapshot_path_invalid')
          }
        } catch { note('snapshot_manifest_invalid') }
      }
    }
    const after = {}, before = {}, changed = new Set()
    const secretHits = result.secret_hits
    result.r13_violations = []
    for (const file of candidates.slice(0, limits.files)) {
      if (Date.now() - startedAt >= limits.elapsedMs) { note('elapsed_read_limit'); break }
      const target = safe(root, file)
      if (!target) continue
      if (!SOURCE.test(file) && file !== 'package.json') { note('unsupported_source_type', file); continue }
      const now = read(root, file, '')
      if (now === null) continue
      let was = ''
      const snapshot = snapshots.get(realKey(target))
      if (snapshot || baseline.has(pathKey(file))) {
        const entry = snapshot
        if (!entry || entry.excluded || entry.error) { note('dispatch_content_baseline_missing', file); continue }
        if (!entry.created) {
          if (typeof entry.backup !== 'string' || !realKey(backupDir) || realKey(path.dirname(path.resolve(entry.backup))) !== realKey(backupDir)) { note('snapshot_path_invalid', file); continue }
          was = read(backupDir, path.basename(entry.backup))
          if (was === null || hash(was) !== entry.sha) { note('snapshot_digest_unavailable', file); continue }
        }
      } else {
        const size = git(['cat-file', '-s', `HEAD:${file}`], true)
        if (size === null) continue
        if (size !== undefined) {
          if (Number(size) > limits.fileBytes || ++fileCount > limits.files || bytes + Number(size) > limits.totalBytes) { note('baseline_read_limit', file); continue }
          was = git(['show', '--no-ext-diff', '--no-textconv', `HEAD:${file}`])
          if (was === null) continue
        }
      }
      if (file === 'package.json') continue
      if (hasSecretContent(now) || hasSecretContent(was)) {
        // 秘密内容仅作位置扫描，不进入通用检测、持久化或文本输出。
        const oldLines = new Set(was.split('\n'))
        now.split('\n').forEach((line, i) => { if (!oldLines.has(line) && hasSecretContent(line)) secretHits.push({ file, line: i + 1, source: 'git_increment_secret_scan' }) })
        note('secret_content_skipped', file)
        continue
      }
      after[file] = now
      before[file] = was
      if (now !== was) {
        changed.add(file)
        // R13 走唯一真实规则；派发前脏文件只比较本卡快照两态，不能借 HEAD 污染归因。
        let diff
        if (!baseline.has(pathKey(file))) diff = git(['diff', '--no-ext-diff', '--no-textconv', '--unified=0', 'HEAD', '--', file])
        else {
          const oldLines = was.split('\n'), newLines = now.split('\n')
          let start = 0, end = 0
          while (start < Math.min(oldLines.length, newLines.length) && oldLines[start] === newLines[start]) start++
          while (end < Math.min(oldLines.length, newLines.length) - start && oldLines[oldLines.length - 1 - end] === newLines[newLines.length - 1 - end]) end++
          // 仅保守的单连续改动窗口：不是完整最短编辑脚本，保留诊断说明可能高估。
          diff = [...oldLines.slice(start, oldLines.length - end).map((l) => '-' + l), ...newLines.slice(start, newLines.length - end).map((l) => '+' + l)].join('\n')
          note('snapshot_diff_conservative_window', file)
        }
        if (diff !== null && diff !== undefined) {
          if (hasSecretContent(diff)) { note('secret_diff_skipped', file); continue }
          const rules = checkGitDiffRules(diff, was.split('\n').length)
          result.r13_violations.push(...rules.violations.filter((v) => v.rule === 'R13').map((v) => ({ ...v, file, lines: diff.split('\n').filter((l) => /^[+-](?![+-])/.test(l)).length })))
        }
      }
    }
    const packageText = read(root, 'package.json')
    let packageJson = null
    try { if (packageText !== null && !hasSecretContent(packageText)) packageJson = JSON.parse(packageText) }
    catch { note('dependency_manifest_invalid') }
    if (!packageJson) note('dependency_manifest_unavailable')
    const facts = scanSourceFacts({ fileContents: after, packageJson, apiBefore: before, apiAfter: after })
    const newLocation = (hit) => changed.has(hit.file) && !before[hit.file].split('\n').includes(after[hit.file].split('\n')[hit.line - 1])
    result.secret_hits = secretHits
    result.undeclared_dependencies = packageJson ? facts.undeclared_dependencies.filter(newLocation) : []
    result.silent_catches = facts.silent_catches.filter(newLocation)
    const oldDuplicates = scanSourceFacts({ fileContents: before, packageJson }).duplicate_blocks
    result.duplicate_blocks = facts.duplicate_blocks.filter((hit) => changed.has(hit.file) || changed.has(hit.otherFile))
      .filter((hit) => !oldDuplicates.some((old) => old.file === hit.file && old.otherFile === hit.otherFile && old.startLine === hit.startLine && old.otherStart === hit.otherStart))
    result.breaking_api_changes = facts.breaking_api_changes
    result.build_artifact_residue = classifyBuildArtifactResidue({ beforeFiles: options.beforeFiles || [], afterFiles: options.afterFiles || [], authorizedNewFiles: state.card.new_files || [] })
    result.readBytes = bytes
  } catch { note('runtime_evidence_unavailable') }
  return result
}

export function captureInsightFileList(state, options = {}) {
  // 产物列表包括被忽略的输出，但不递归读取内容；Git 输出也受预算约束。
  const project = state?.card?.env?.project || options.cwd
  if (!project) return { files: [], diagnostics: [{ code: 'artifact_project_missing' }] }
  let root
  try { root = fs.realpathSync.native(project) } catch { return { files: [], diagnostics: [{ code: 'artifact_project_unavailable' }] } }
  const p = spawnSync('git', ['ls-files', '--cached', '--others', '-z'], { cwd: root, encoding: 'utf8', timeout: INSIGHTS_READ_LIMITS.timeoutMs, maxBuffer: INSIGHTS_READ_LIMITS.gitBytes, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
  if (p.error || p.status !== 0) return { files: [], diagnostics: [{ code: 'artifact_list_unavailable' }] }
  const files = [...new Set(p.stdout.split('\0').filter((f) => f && !f.split('/').some((d) => ['.git', 'node_modules'].includes(d))))]
  if (files.length > 4096) return { files: files.slice(0, 4096), diagnostics: [{ code: 'artifact_list_limit' }] }
  return { files, diagnostics: [] }
}

export function getRuntimeInsights(state, options = {}) {
  const runtime = options.runtimeOptions || collectRuntimeInsightOptions(state, options)
  const combined = { ...runtime, ...options.insightOptions, sessionId: options.sessionId, limit: Infinity }
  if (options.insightOptions?.r13_violations && runtime.r13_violations) combined.r13_violations = [...runtime.r13_violations, ...options.insightOptions.r13_violations]
  const evidence = [...new Map(collectEvidence(state, combined).map((e) => [JSON.stringify([e.key, e.file, e.line || e.startLine, e.otherFile, e.otherStart, e.symbol, e.dep]), e])).values()]
  const all = extractInsights(state, combined)
  const visible = filterUnshownInsights(all, { sessionId: options.sessionId, cardTs: state.card_ts, flowHome: options.flowHome || FLOW_HOME }).slice(0, 2)
  return { all, visible, evidence, diagnostics: runtime.diagnostics || [], evidenceState: runtime.diagnostics?.length ? 'partial' : 'complete' }
}

export function attachInsightFailure(response, state, options = {}) {
  if (!state?.card || !options.sessionId || options.sessionId === 'unknown') return response
  try {
    const current = loadState(options.sessionId)
    if (!current.card || current.card_ts !== state.card_ts) return { ...response, structuredContent: { ...response.structuredContent, insights_evidence_state: 'unavailable', insights_diagnostics: [{ code: 'card_changed' }] } }
    const projection = issueRuntimeInsights(state, options)
    const extra = { insights_count: projection.all.length, insights_evidence_state: projection.evidenceState, insights_diagnostics: projection.diagnostics }
    if (projection.visible.length) Object.assign(extra, {
      insights: projection.visible, insights_text: projection.text, insights_delivery: projection.delivery,
      insights_display_verified: false, insights_click_verified: false, insights_boundary: projection.boundary,
      ...(projection.structured && projection.structured.length
        ? { cindy_ui_card: projection.text, cindy_ui_structured: projection.structured, card_hint: FLOW_CARD_HINT } : {}),
    })
    return { ...response, structuredContent: { ...response.structuredContent, ...extra }, content: [...(response.content || []), ...(projection.text ? [{ type: 'text', text: projection.text }] : []), ...(projection.diagnostics.length ? [{ type: 'text', text: '洞察证据采集不完整（有跳过或预算超限），不得视为无问题。' }] : [])] }
  } catch { return { ...response, structuredContent: { ...response.structuredContent, insights_evidence_state: 'unavailable' } } }
}

export function hostForInsights(context, sessionId) {
  // context 是工具门面已验证的宿主上下文；参数里的 host 不参与此判断。
  if (context?.session_id !== sessionId) return 'unknown'
  // 现有可信 context 没有 host 字段：宿主管理进程是 Cindy 平台来源，不是 Agent 自报。
  // 这只证明平台协议可用，绝不证明卡已实际渲染或按钮已点击。
  if (isHostManagedWorker()) return 'cindy'
  return typeof context.host === 'string' ? context.host : 'unknown'
}

export function issueRuntimeInsights(state, options = {}) {
  const projection = getRuntimeInsights(state, options)
  if (!options.sessionId || options.sessionId === 'unknown' || !state?.card || !Number.isFinite(state.card_ts)) return { ...projection, text: '', structured: [], delivery: 'not-issued', displayVerified: false, clickVerified: false }
  const home = options.flowHome || FLOW_HOME
  const host = options.host || 'unknown'
  const homeKey = realKey(home), defaultHomeKey = realKey(FLOW_HOME)
  if (!homeKey || !defaultHomeKey) return { ...projection, visible: [], text: '', structured: [], delivery: 'not-issued', displayVerified: false, clickVerified: false, evidenceState: 'unavailable', diagnostics: [...projection.diagnostics, { code: 'home_identity_unavailable' }] }
  if (homeKey === defaultHomeKey) {
    const latest = loadState(options.sessionId)
    if (!latest.card || latest.card_ts !== state.card_ts || JSON.stringify(latest.card) !== JSON.stringify(state.card)) return { ...projection, visible: [], text: '', structured: [], delivery: 'not-issued', displayVerified: false, clickVerified: false, evidenceState: 'unavailable', diagnostics: [...projection.diagnostics, { code: 'card_changed' }] }
  }
  // 完整证据与 Top2 独立保存；不保存源码或原始 Prompt。
  try {
    const file = path.join(home, 'insights', 'evidence', `${hash(options.sessionId).slice(0, 24)}-${state.card_ts}.json`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    writeFileAtomic(file, JSON.stringify({ sessionId: options.sessionId, cardTs: state.card_ts, evidence: projection.evidence.map((e) => Object.fromEntries(Object.entries(e).map(([k, v]) => [k, typeof v === 'string' ? redact(v) : v]))), diagnostics: projection.diagnostics, evidenceState: projection.evidenceState }, null, 2))
  } catch { projection.diagnostics.push({ code: 'evidence_store_unavailable' }); projection.evidenceState = 'partial' }
  if (projection.visible.length) {
    const pending = registerPendingInsightPrompts(projection.visible, { sessionId: options.sessionId, cardTs: state.card_ts, host, flowHome: home })
    const issued = markInsightsShown(projection.visible, { sessionId: options.sessionId, cardTs: state.card_ts, flowHome: home, action: 'issued' })
    if (!pending.ok || !issued.ok) { projection.diagnostics.push({ code: 'issue_record_unavailable' }); projection.evidenceState = 'partial' }
  }
  const cap = getHostInsightCapability(host)
  const text = renderInsightsForHost(projection.visible, { host })
  const structured = cap.card === true && cap.display === 'cindy-ui' && projection.visible.length
    ? renderInsightsCardOps(projection.visible) : []
  return { ...projection, text, structured, delivery: 'issued', displayVerified: false, clickVerified: false, boundary: '仅确认响应已签发；缺少可信实际渲染与按钮点击确认，SHA 匹配用户消息不证明点击。' }
}
