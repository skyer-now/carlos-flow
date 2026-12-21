// carlos-flow MCP server — stdio transport.
// Carlos 工作流的机械门禁工具集（留痕 / 派发 / 裁定 / 审计 / 快照还原计划）。
// 重要：stdout 是 MCP 传输通道，所有日志一律走 stderr。
import { createHash, randomUUID } from 'node:crypto'
import { findProjectRoot, REPO_ROOT_CACHE, resolveRepoRoot, dispatchDirInsideProject } from './shared-repo.js'
import { auditRequests } from './shared-context.js'
import { applyProjection, ok, fail, asStringArray, asRawArray, asObject } from './shared-projection.js'
import { activationCardGuide, guideError } from './shared-guide.js'
import { attachNext, nextForMessage, nextForScene } from '../friendly-guidance.js'
import { failureMemoryWarnings } from '../failure-memory.js'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs'
import path from 'node:path'
import { createServer, connect } from 'node:net'
// MCP stdio 服务端：自己实现的零依赖版本（见 src/mcp-stdio.mjs 开头的理由）。
// 不再依赖 @modelcontextprotocol/sdk —— 插件要以 .cindy 形态随包运行，
// 打包会跳过 node_modules，运行期也不许联网装依赖。
import { AsyncLocalStorage } from 'node:async_hooks'
import { serveStdio } from '../mcp-stdio.mjs'
import { PROTOCOL, loadProjectSensitiveConfig } from '../protocol.js'
import { parseCard, validateCard, validateNewFiles, riskTier, isSensitive, isMetadata, needsConfirm, pathKey, checkNewFilesBoundary, detectProjectTestCommand, validateAgentMesh, validateDocCardPaths, verifyDocBaseline, docContentTokens } from '../card.js'
import { checkCardScopeRules, checkCommandRules, checkGitDiffRules, checkCodePatternRules, checkPhantomDependencies } from '../rules.js'
import { deriveWizardStatus, generateQASheet } from '../../ui/narrator.js'
import { storageOverview } from '../storage.js'
import {
  loadState,
  saveState,
  defaultState,
  audit as appendAudit,
  preflightAuditEvent,
  preflightAuditInput,
  readAuditDetailed,
  getUserMessages,
  writeUserMessage,
  pathExists,
  gitHead,
  isStale,
  isBypassed,
  verifyAuditChain,
  withStateLock,
  commitState,
  auditHashMode,
  workspaceFingerprintAsync,
  FLOW_HOME,
  AUDIT_DIR,
  RUNS_DIR,
  sanitizeId,
  sanitizeFields,
  switchCardCas,
  freshCardState,
  cardStateDigest,
  nextCardTs,
} from '../state.js'
import {
  buildContractPrompt,
  snapshotFiles,
  readManifest,
  readManifestAll,
  writeDispatchPrompt,
  saveAgentResult,
  runVerifyCommand,
  runNegativeControl,
  snapshotIdentity,
  computeOutputHash,
  enforceScope,
  formatError,
  MAX_DISPATCH,
} from '../dispatch.js'


// 身份只保存摘要；补记载荷使用 state.audit 已脱敏的回执，不保存原始入参/卡片。
// 身份里的路径必须折成真实路径再参与摘要。
// macOS 上 process.cwd() 会把 /var 解析成 /private/var，而调用方传的是字面路径；
// 两边直接摘要就对不上，「同一请求重试补记」永远匹配不到，巨欠账会绕过容量闸门。
const identityPath = (p) => {
  if (typeof p !== 'string' || !p) return p
  try {
    return realpathSync.native ? realpathSync.native(p) : realpathSync(p)
  } catch {
    return p
  }
}
const auditIdentity = (value) => {
  const canonical = (v, key) => Array.isArray(v) ? v.map((item) => canonical(item)) :
    v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k], k)])) :
    (key === 'cwd' || key === 'project') ? identityPath(v) : v
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}
const pendingAuditEntries = (state) => {
  const p = state.audit_pending
  if (!p) return []
  if (Array.isArray(p.entries)) return p.entries
  // 老 verdict 标记沿用全门禁重审；无完整载荷的老非 verdict 失败不能猜测补记。
  return p.kind === 'verdict' ? [] : [p]
}
function storeAuditEntries(state, entries) {
  if (entries.length) state.audit_pending = { kind: 'events', entries }
  else delete state.audit_pending
}
const historicalAuditEntries = (state) => state.audit_history_pending || []
const auditCardIdentity = (state) => ({ card_ts: state.card_ts, card_identity: auditIdentity(sanitizeFields(state.card)) })
// 绑定实际接纳/提交的卡快照（按落盘脱敏表示），长操作后不追认届时 latest 卡。
function bindAuditVersion(sid, state) {
  const request = auditRequests.getStore()
  if (request) request.version = { sid, card_ts: state.card_ts, card: structuredClone(sanitizeFields(state.card)) }
  return state
}
const readAuditState = sid => bindAuditVersion(sid, loadState(sid))
const isCurrentAuditFailure = (entry, state) => {
  const same = version => entry.card_ts === version.card_ts && entry.card_identity === version.card_identity
  return same(auditCardIdentity(state)) || !!state.card && (state.audit_scope_ancestors || []).some(same)
}
// 仅明确完整换卡/取消调用；scope 延续绝不迁移。无归属/载荷的老标记保守留在活动队列。
function archiveCardAudit(state) {
  const entries = pendingAuditEntries(state)
  const movable = entries.filter(e => e.id && e.event && e.request && isCurrentAuditFailure(e, state))
  if (!movable.length) return
  const moved = new Set(movable.map(e => e.id))
  const history = historicalAuditEntries(state)
  const known = new Set(history.map(e => e.id))
  state.audit_history_pending = [...history, ...movable.filter(e => !known.has(e.id))]
  storeAuditEntries(state, entries.filter(e => !moved.has(e.id)))
}
// 「权威完成」判定（换卡的唯一前提，纯函数）：
//   completed_ok===true 且 verdict==='PASS' 且 PASS 由 auditor 落下（verdict_role），
//   且确实派发过、没有未决审计/占位待补项、没有过期标记，card_ts 合法且不在未来。
//   executor 自批、老状态缺 verdict_role、PASS 之后又被改回的状态，一律不算「已结案」。
function completedCardEligibility(state, now = Date.now()) {
  const s = state && typeof state === 'object' ? state : null
  if (!s || !s.card || typeof s.card !== 'object') return { ok: false, reason: 'no_card' }
  if (s.completed_ok !== true) return { ok: false, reason: 'not_completed' }
  if (s.verdict !== 'PASS') return { ok: false, reason: 'completed_without_pass' }
  if (s.verdict_role !== 'auditor') return { ok: false, reason: 'verdict_not_by_auditor' }
  if (typeof s.dispatch_count !== 'number' || !(s.dispatch_count > 0)) return { ok: false, reason: 'never_dispatched' }
  const pending = s.audit_pending
  if (pending && !(pending.kind === 'events' && Array.isArray(pending.entries) && pending.entries.length === 0)) {
    return { ok: false, reason: 'audit_pending_unresolved' }
  }
  if (Array.isArray(s.activation_pending) && s.activation_pending.length > 0) return { ok: false, reason: 'activation_pending' }
  if (s.stale === true) return { ok: false, reason: 'stale' }
  const cardTs = s.card_ts
  if (typeof cardTs !== 'number' || !Number.isFinite(cardTs) || cardTs <= 0) return { ok: false, reason: 'bad_ts' }
  if (cardTs > now) return { ok: false, reason: 'future_ts' }
  return { ok: true, cardTs }
}
const matchesAuditRequest = (entry, request) => typeof entry.request === 'string' && entry.request === request?.identity
const isRetryableVerdict = (entry, state, request) => entry.kind === 'verdict' &&
  entry.card_ts === state.card_ts && entry.card_identity === auditCardIdentity(state).card_identity && matchesAuditRequest(entry, request)

// 原请求重试优先补记，而不是再消费额度/永久 claim 或重跑命令。
// 锁内追加确认后只移除匹配 ID；换卡仍能补记旧卡历史，但不执行旧业务、不产生新卡证据。
async function recoverRequestAudit(sid) {
  const request = auditRequests.getStore()
  const observed = loadState(sid)
  const recoveryFields = entry => ({
    kind: 'audit_recovery', pending_id: entry.id, card_ts: entry.card_ts,
    card_identity: entry.card_identity, original_event: entry.event,
    business_replayed: false, note: '仅补记原未确认事件，不证明原业务重新执行或完整完成；允许未知追加造成重复',
  })
  // 同裁定的旧入口仍会在裁定成功时移除匹配项；容量拒绝必须先于该业务分支，
  // 否则巨型 original_event 会被一条小的新裁定事件替代后静默消失。
  for (const entry of pendingAuditEntries(observed)) {
    if (isRetryableVerdict(entry, observed, request) && entry.event)
      preflightAuditEvent('resolution', sid, recoveryFields(entry))
  }
  const candidates = state => [
    ...pendingAuditEntries(state).filter(e => matchesAuditRequest(e, request) &&
      !(request.tool === 'flow_verdict' && isRetryableVerdict(e, state, request))),
    ...historicalAuditEntries(state).filter(e => matchesAuditRequest(e, request)),
  ]
  if (!candidates(observed).length) return null
  // 等锁期间另一恢复者可能已清除匹配项；本请求仍只做恢复，不能意外降级为业务重放。
  let recovered
  await commitState(sid, (latest) => {
    recovered = { ok: true, audit_recovered: [], business_replayed: false,
      completed_ok: latest.completed_ok === true, note: '匹配审计已由并发请求补记；本次未执行原业务，请复核 flow_status。' }
    const entries = pendingAuditEntries(latest)
    const history = historicalAuditEntries(latest)
    const matching = candidates(latest)
    if (!matching.length) return
    const removed = new Set()
    for (const entry of matching) {
      if (!entry.event || !entry.id) throw new Error('旧审计待确认缺少可信补记载荷，需人工核验，不能自动清除')
      const fields = recoveryFields(entry)
      // 对最终 original_event 包装预算；失败先抛，不清队列、不改载荷/ID、不重放。
      preflightAuditEvent('resolution', sid, fields)
      const receipt = appendAudit('resolution', sid, fields)
      if (!receipt.persisted) throw new Error(`审计补记未确认持久化: ${receipt.error}`)
      removed.add(entry.id)
    }
    if (entries.some(e => removed.has(e.id)))
      storeAuditEntries(latest, entries.filter(e => !removed.has(e.id)))
    if (history.some(e => removed.has(e.id))) {
      const remaining = history.filter(e => !removed.has(e.id))
      if (remaining.length) latest.audit_history_pending = remaining
      else delete latest.audit_history_pending
    }
    // 补记只改对应队列，不改完成/验证/领取；旧代恢复不能取消新卡的完成状态。
    recovered = { ok: true, audit_recovered: [...removed], business_replayed: false,
      completed_ok: latest.completed_ok === true, note: '本次仅补记审计，未重跑业务；请核对 flow_status 与原操作产物，需继续业务时另行调用。' }
  })
  return recovered
}

function audit(...args) {
  const sid = args[1]
  // 只读请求版本用于绑定旧事件；绝不在同步审计 API 内写状态。
  const request = auditRequests.getStore()
  const version = request?.version?.sid === sid ? request.version : loadState(sid)
  const receipt = appendAudit(...args)
  if (!receipt.persisted) {
    const failure = {
      id: randomUUID(),
      sid,
      card_ts: args[2]?.card_ts ?? version.card_ts,
      card_identity: auditCardIdentity(version).card_identity,
      request: request?.identity,
      event: Object.fromEntries(Object.entries(receipt).filter(([key]) => !['hash', 'prevHash'].includes(key))),
      kind: args[2]?.kind || args[0],
      failed_at: Date.now(),
      error: receipt.error,
    }
    auditRequests.getStore()?.push(failure)
    throw new Error(`审计未确认持久化，请重试并复核状态: ${receipt.error}`)
  }
  return receipt
}

const log = (msg) => {
  try {
    process.stderr.write(`[carlos-flow] ${msg}\n`)
  } catch {
    /* 可吞：stderr 不可写时静默 */
  }
}
// 往上找**第一个包含 package.json 的目录**（项目根），处理 server 从包 src 目录启动导致 workdir 错位的场景
// ---- 新文件授权（new_files）-----------------------------------------------
//
// 语义（与 scope 严格分离，**不放宽** scope 的既有语义）：
//   · scope 里的路径必须**已经存在**；
//   · new_files 表达的是「获授权可以新建的文件」：派发时它们**不存在**，
//     快照按 created:true 记录，事后还原时按「删除」处理。
//
// 校验口径**只有一份**：实现在 src/card.js 的 validateNewFiles（卡片层与提交层共用），
// 入口层只负责把上下文（仓库根 / scope / 授权说明 / 用户原话）喂给它。
// 规则一旦有多份副本就会漂移，而漂移的后果是**门禁口径自相矛盾**
//（落卡时判在仓库内、执行时判在仓库外），所以规则只允许存在一份。
//
// 校验口径全部 fail-closed（任一条不满足即拒绝，且**不落卡**）：
//   ① 必须同时带 confirmed===true 与非空授权说明（newFilesReason）；
//   ② 授权说明必须能在**用户原话**中定位（与 quote 同级锚定）；
//   ③ 数组非空，每项是非空字符串；
//   ④ 按仓库根解析后必须仍在仓库内（拒绝 '..' 逃逸、绝对路径越界、指向仓库外）；
//   ⑤ 已存在的路径一律拒绝：目录拒绝；普通文件提示「已存在文件请放入 scope」；
//   ⑥ 父目录可以尚不存在（纯新项目随文件创建目录），但最近的已存在祖先必须是目录；
//   ⑦ 与 scope 重复的路径拒绝；
//   ⑧ 授权列表内部出现重复路径拒绝（同一路径只留一条授权）；
//   ⑨ scope 可以为空（纯新项目）：空 scope 不授予其他路径，只按 newFiles 逐项精确授权。

// 卡片里声明的验证命令（归一化后用于比较）
const cardVerifyCmd = (state) => {
  const c = state && state.card && state.card.verify
  return c && typeof c.cmd === 'string' ? c.cmd.trim() : ''
}

// 真实验证是否已通过：必须存在 flow_run_verify 写入的 last_verify、ok===true，
// 且验证的正是**当前卡片**的 verify.cmd（防止拿旧卡的验证结果冒充新卡）。
const verifyPassed = (state) => {
  const lv = state && state.last_verify
  if (!lv || typeof lv !== 'object') return false
  if (lv.ok !== true) return false
  const want = cardVerifyCmd(state)
  if (!want) return false
  return typeof lv.cmd === 'string' && lv.cmd.trim() === want
}

// 验证状态四态（R4：保持 verify_passed 为 boolean，只**新增**本字段）。
//
//   not_run  —— 没跑过 / 没有对应当前卡片的验证结果
//   fail     —— 跑了但没通过
//   stale    —— 跑通了，但验证之后代码又变了（指纹不一致）—— 这一态正是 A1 要堵的
//   pass     —— 跑通且代码自那以后没动过
//
// 指纹不可用时（非 git 目录）按 fail-open 处理：算 pass，但在 fingerprint 字段里
// 如实标注「不可用」，不装作验证过（A1 R1）。
// 只有确认非 Git 才可兼容放行；未知、截断和超时不构成有效验证证据。
const fingerprintKind = (fp) => {
  if (fp?.ok === false && fp.reason === 'not_a_git_repo') return 'non_git'
  if (fp?.ok === true && typeof fp.head === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(fp.head) &&
      typeof fp.diff_sha256 === 'string' && /^[a-f0-9]{64}$/i.test(fp.diff_sha256)) return 'git'
  return 'unknown'
}
const fingerprintFailed = (fp) => fingerprintKind(fp) === 'unknown'
const fingerprintError = (fp) =>
  fp?.reason === 'git_not_found' || fp?.errorCode === 'ENOENT'
    ? '工作区指纹读取失败（GIT_NOT_FOUND：未找到 Git 可执行文件，PATH 中没有 git），不能确认验证有效；本门禁保留 fail-closed，不会跳过验证或范围核验，请安装 Git 并加入 PATH 后重新验证。'
    : `工作区指纹读取失败（${fp?.phase || 'unknown'} / ${fp?.errorCode || fp?.reason || 'unavailable'}），不能确认验证有效；请排除 Git 故障后重新验证。`

const verifyState = async (state, runtime) => {
  const lv = state && state.last_verify
  if (!lv || typeof lv !== 'object')
    return { state: 'not_run', fingerprint: 'unavailable' }
  const want = cardVerifyCmd(state)
  if (!want || typeof lv.cmd !== 'string' || lv.cmd.trim() !== want) {
    return { state: 'not_run', fingerprint: 'unavailable' }
  }
  if (lv.ok !== true) return { state: 'fail', fingerprint: 'unavailable' }

  const fpWas = lv.fingerprint
  const fpNow = await workspaceFingerprintAsync(lv.cwd || process.cwd(), runtime)
  // 非 Git 旧记录可能没有指纹字段；仅当前 Git 明确认定非仓库时兼容。
  const legacyNonGit = fpWas == null && fingerprintKind(fpNow) === 'non_git'
  if ((!legacyNonGit && fingerprintFailed(fpWas)) || fingerprintFailed(fpNow))
    return { state: 'fail', fingerprint: 'unavailable' }
  if (legacyNonGit || fingerprintKind(fpWas) === 'non_git' || fingerprintKind(fpNow) === 'non_git')
    return { state: 'pass', fingerprint: 'unavailable' }
  if (fpNow.head !== fpWas.head || fpNow.diff_sha256 !== fpWas.diff_sha256) {
    return { state: 'stale', fingerprint: fpNow.diff_sha256 }
  }
  return { state: 'pass', fingerprint: fpNow.diff_sha256 }
}

// WARN 汇总条数上限：防止 WARN 通胀把返回值灌成噪音，主 Agent 反而开始忽略。
const WARN_FINDINGS_LIMIT = 20

// 汇总两轴的 WARN 结论（坏味道等 judgement call）。
//
// 为什么即时派生、而不是再存一份进 state：
//   WARN 数据本来就在 state.audit_axes 里；再落一份进 state 就得 bump
//   schemaVersion 并写迁移分支，而派生是零迁移、零漂移的。
//
// 口径与交叉复核门禁完全一致（复用 axisOk 的 card_ts 绑定）：
//   只认 card_ts 与当前卡一致的轴结论 —— 换卡后旧卡的 WARN 必须失效，
//   否则「门禁判未齐、汇总却报 WARN」两种口径会打架。
//
// 附带回答 DIRECTION/LOCAL 路径：返工意见恰恰最需要坏味道清单，
// 所以三种裁定都带这份汇总。
function collectAxisWarnings(state) {
  if (!state || typeof state !== 'object') return []
  const out = []
  // ① 负对照的还原核对失败：改动可能没被完整写回工作区。
  // 这不是「审查意见」而是「环境事实」，优先级最高 —— 放在最前面，
  // 因为它意味着「你以为的改动后状态」可能已经不成立。
  const lf = state.last_falsify
  if (lf && typeof lf === 'object' && lf.restore && lf.restore.ok === false) {
    out.push({
      axis: 'falsify',
      finding:
        '负对照后工作区还原未通过核对：' +
        (lf.restore.mismatched || []).join(', '),
    })
  }
  const appendMemoryWarnings = () => {
    // ③ 历史重复失败（≥2 次）的规则升级建议：仅 WARN 提醒，不改变裁定结果。
    try {
      const cwd = state.card && state.card.env && typeof state.card.env.project === 'string' && state.card.env.project
        ? state.card.env.project
        : process.cwd()
      for (const w of failureMemoryWarnings({ flowHome: FLOW_HOME, cwd })) {
        if (out.length >= WARN_FINDINGS_LIMIT) break
        out.push(w)
      }
    } catch { /* 记忆不可用不阻断既有审查提醒 */ }
  }
  // ② 两轴里的 WARN（坏味道等 judgement call）
  const ax = state.audit_axes
  if (!ax || typeof ax !== 'object') {
    appendMemoryWarnings()
    return out
  }
  for (const name of ['standards', 'spec']) {
    const a = ax[name]
    if (!a || !a.verdict) continue
    if (a.card_ts !== state.card_ts) continue // 旧卡结论不算数
    if (a.verdict !== 'WARN') continue
    const findings = Array.isArray(a.findings) ? a.findings : []
    for (const f of findings) {
      if (out.length >= WARN_FINDINGS_LIMIT) return out
      out.push({ axis: name, finding: String(f) })
    }
  }
  appendMemoryWarnings()
  return out
}

// 完整证据身份用于短锁CAS；时间/输出hash/指纹均不可省略。
const evidenceIdentity = (state, falsify = false) => JSON.stringify([
  state.card_ts, state.card, state.last_verify, ...(falsify ? [state.last_falsify] : []),
])

// 「本次执行引入的改动」= 当前改动清单 - 派发时基线。
//
// 裁定（flow_verdict）与自查（flow_check_scope 自动模式）**共用这一份口径**：
// 派发前就存在的未跟踪文件属于基线，不得被当成「本次执行越界」。
// 路径比较用 card.js 的 pathKey（平台感知：win32 折叠大小写、其它平台敏感），
// 与允许集比对同一把。
const introducedChanges = (currentChecked, baseline) => {
  const base = new Set(
    (Array.isArray(baseline) ? baseline : []).map((f) => pathKey(f)),
  )
  return (Array.isArray(currentChecked) ? currentChecked : []).filter(
    (f) => !base.has(pathKey(f)),
  )
}

// ---- 文档卡验收的「本次可信观察」（只读；IO 在锁外）----------------------------
//
// 目标：flow_status / 向导 / 质检单对 kind:'doc' 的卡表达「代码检查不适用 + 文档内容验收的当前状态」，
// 且只信**本次调用现场采样**到的事实，不信 state.doc_acceptance（那是 PASS 时刻的一次自报快照）：
//   · 授权产物此刻是否真实存在且是普通文件、内容摘要是什么（card.js docContentTokens）；
//   · 派发前就脏的 scope 外文件内容是否仍与基线一致（card.js verifyDocBaseline）；
//   · 派发后是否出现新的 scope 外改动（dispatch.js enforceScope + introducedChanges，与裁定同口径）；
//   · 两轴结论是否属于当前卡，且 evidence 是否包含**当前内容**的摘要令牌；
//   · 最终裁定是否由 auditor 落下、时间不早于两轴。
// 采样完成后用 evidenceIdentity + 完整 doc 证据身份重读状态做 CAS：期间状态变了（换卡/补证据/重派发）
// 就整体降为 unknown，不把「前一张卡的采样」贴到「后一张卡」上。
// 本函数不写任何状态、不持有锁、不调用宿主；返回值不含原始路径或证据正文。
const docEvidenceIdentity = (state) => JSON.stringify([
  state.card_ts, state.card, state.doc_baseline, state.doc_acceptance, state.audit_axes,
  state.verdict, state.verdict_role, state.verdict_ts, state.completed_ok,
  state.dispatch_count, state.dispatch_baseline, state.audit_pending ?? null, state.stale, state.bypass,
])

const stampOf = (v) => (typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN)

async function observeDocAcceptance(sid, state) {
  if (!state || typeof state !== 'object' || !state.card || state.card.kind !== 'doc') return null
  const base = {
    v: 1, kind: 'doc', card_ts: state.card_ts, code_checks: 'not_applicable', sampled_at: Date.now(),
  }
  const unknown = (reason, extra = {}) => ({
    ...base, status: 'unknown', reason, paths_safe: null, artifact_count: 0, content: 'unknown',
    baseline: { state: 'unknown', outside_files: 0 }, scope_clean: null,
    axes: { standards: 'unknown', spec: 'unknown', warn_count: 0 }, final_verdict: false,
    acceptance_record: 'unknown', content_digests: [], ...extra,
  })
  try {
    const identityBefore = evidenceIdentity(state) + docEvidenceIdentity(state)
    const card = state.card
    const root = resolveRepoRoot((card.env && card.env.project) || process.cwd())
    const scope = Array.isArray(card.scope) ? card.scope : []
    const newFiles = Array.isArray(card.new_files) ? card.new_files : []
    const allowed = [...scope, ...newFiles]
    const hasVerify = !!(card.verify && typeof card.verify.cmd === 'string' && card.verify.cmd.trim() !== '')
    const pathsCheck = validateDocCardPaths(card, root)
    const pathsSafe = pathsCheck.ok === true && !hasVerify
    const tokens = await docContentTokens(root, allowed)
    const digests = tokens.tokens.map((t) => ({ sha12: t.sha.slice(0, 12) }))
    const content = tokens.ok ? 'current' : (tokens.problems.length && tokens.tokens.length < allowed.length ? 'missing' : 'unknown')

    // 派发前已脏的 scope 外文件：内容必须与基线一致；基线缺失 = 未知（fail-closed）。
    const dispatched = Number.isInteger(state.dispatch_count) && state.dispatch_count > 0
    let baselineState = 'unknown'
    let outsideFiles = 0
    if (state.doc_baseline && typeof state.doc_baseline === 'object') {
      outsideFiles = Object.keys(state.doc_baseline.outside || {}).length
      const vb = await verifyDocBaseline(root, state.doc_baseline, allowed)
      baselineState = vb.ok ? 'ok' : (vb.changed && vb.changed.length ? 'changed' : 'unknown')
    } else {
      baselineState = dispatched ? 'unknown' : 'missing'
    }

    // 派发后新出现的 scope 外改动：与裁定同一口径（当前改动 - 派发基线 → 必须都在授权集内）。
    let scopeClean = null
    const cur = enforceScope(allowed, root)
    if (cur.ok === false && !(Array.isArray(cur.violations) && cur.violations.length)) {
      scopeClean = null // Git 检查本身失败：不能当作「干净」
    } else {
      const introduced = introducedChanges(cur.checked || [], state.dispatch_baseline)
      const sc = enforceScope(allowed, root, introduced)
      scopeClean = sc.ok === true
    }

    // 两轴：必须属于当前卡，evidence 必须包含当前内容的摘要令牌（与 flow_verdict 的文档卡口径一致）。
    const axisState = (axis) => {
      if (!axis || typeof axis !== 'object' || typeof axis.verdict !== 'string' || !axis.verdict) return 'missing'
      if (axis.card_ts !== state.card_ts) return 'stale_card'
      if (axis.verdict === 'FAIL') return 'fail'
      if (!['PASS', 'WARN'].includes(axis.verdict)) return 'unknown'
      const ev = typeof axis.evidence === 'string' ? axis.evidence : ''
      const lower = ev.toLowerCase()
      const bound = tokens.tokens.length > 0 && tokens.tokens.every((t) => lower.includes(t.token.toLowerCase()))
      const rest = tokens.tokens.reduce((acc, t) => acc.split(t.token).join(''), ev).trim().length
      return bound && rest >= 12 ? 'bound' : 'unbound'
    }
    const ax = state.audit_axes && typeof state.audit_axes === 'object' ? state.audit_axes : {}
    const axes = {
      standards: axisState(ax.standards),
      spec: axisState(ax.spec),
      warn_count: ['standards', 'spec'].filter((n) => ax[n] && ax[n].verdict === 'WARN').length,
    }
    const axisTs = ['standards', 'spec'].map((n) => stampOf(ax[n] && ax[n].ts))
    const finalVerdict = state.completed_ok === true && state.verdict === 'PASS' && state.verdict_role === 'auditor' &&
      dispatched && Number.isFinite(stampOf(state.verdict_ts)) && axisTs.every((t) => Number.isFinite(t)) &&
      stampOf(state.verdict_ts) >= Math.max(...axisTs)

    // PASS 时刻的自报快照：只作交叉核对（必须与当前内容一致），不能单独支撑任何「已验收」结论。
    const rec = state.doc_acceptance
    let acceptanceRecord = 'missing'
    if (rec && typeof rec === 'object') {
      const recDigests = Array.isArray(rec.content_digests) ? rec.content_digests : []
      const nowSet = new Set(tokens.tokens.map((t) => t.path + '@' + t.sha))
      const recSet = new Set(recDigests.map((d) => String(d && d.path) + '@' + String(d && d.sha256)))
      const same = rec.kind === 'doc' && rec.code_checks === 'not_applicable' && rec.card_ts === state.card_ts &&
        recSet.size > 0 && recSet.size === nowSet.size && [...nowSet].every((x) => recSet.has(x))
      acceptanceRecord = same ? 'matches' : 'mismatch'
    }

    let status = 'accepted'
    let reason = 'ok'
    const decide = (s, r) => { if (status === 'accepted') { status = s; reason = r } }
    if (!pathsSafe) decide('blocked', hasVerify ? 'doc_card_has_verify' : 'doc_paths_unsafe')
    if (content === 'missing') decide('blocked', 'artifact_missing')
    if (baselineState === 'changed') decide('blocked', 'outside_baseline_changed')
    if (scopeClean === false) decide('blocked', 'outside_change')
    if (axes.standards === 'fail' || axes.spec === 'fail') decide('blocked', 'axis_failed')
    if (acceptanceRecord === 'mismatch' && finalVerdict) decide('blocked', 'content_changed_after_pass')
    if (!dispatched) decide('pending', 'not_dispatched')
    if (content !== 'current') decide('unknown', 'content_unknown')
    if (baselineState !== 'ok') decide('unknown', 'baseline_unavailable')
    if (scopeClean !== true) decide('unknown', 'scope_unavailable')
    if (axes.standards !== 'bound' || axes.spec !== 'bound') decide('pending', 'axes_not_bound_to_current_content')
    if (!finalVerdict) decide('pending', 'no_auditor_final_verdict')
    if (acceptanceRecord === 'missing') decide('unknown', 'acceptance_record_missing')
    if (acceptanceRecord === 'mismatch') decide('blocked', 'content_changed_after_pass')

    // 采样结束后重读状态做 CAS：期间身份变了，整体降为 unknown。
    const latest = loadState(sid)
    if (evidenceIdentity(latest) + docEvidenceIdentity(latest) !== identityBefore) {
      return unknown('state_changed_during_sampling', { state_changed: true })
    }
    return {
      ...base, status, reason, paths_safe: pathsSafe, artifact_count: tokens.tokens.length, content,
      baseline: { state: baselineState, outside_files: outsideFiles }, scope_clean: scopeClean,
      axes, final_verdict: finalVerdict, acceptance_record: acceptanceRecord, content_digests: digests,
    }
  } catch (error) {
    return unknown('observation_failed', { error_code: (error && error.code) || 'ERR' })
  }
}

// ---- 负对照结论的「作废」：失败也必须失败关闭 ------------------------------
//
// 作废 = 把状态里的 last_falsify 清空。作废失败往往正是因为**状态存储坏了**
// （锁损坏 / 超时）—— 这时旧结论还留在状态里，会继续支撑 PASS，
// 门禁就退化成「历史上通过过一次就永远通过」。
// 因此作废失败时除了报错，还必须留下「不可 PASS」的**持久标记**：
// 标记写在状态目录里、不依赖状态锁（状态写不进去时，只有它还能作证），
// 裁定闸看到标记一律拒 PASS。
//
// 三层防线（由弱到强，任何一层生效即拒 PASS）：
//   ① 状态写入成功 → 旧结论真被清空（最理想，什么都不用额外做）；
//   ② 状态写入失败但标记写得进去 → 标记作证，跨进程都拒 PASS；
//   ③ 状态与标记都写不进去 → 落进程内硬拒名单：本进程内一律拒 PASS。
//      此时**没有任何**跨进程持久化手段可用（存储不可写是物理限制），
//      所以只能保证进程内不放行 —— 宁可拒，也不能让旧结论冒充新证据。
const falsifyInvalidationMarker = (sid) =>
  path.join(RUNS_DIR, sanitizeId(sid), 'falsify_invalidation_failed.json')

// 进程内硬拒名单：标记文件写不进去时的兜底（键 = 会话 id）。
// 存储不可写时跨进程持久化在物理上不可能，这里保证的是「本进程内不放行」。
const falsifyInvalidationHardDeny = new Map()

function hardDenyFalsifyInvalidation(sid, cardTs, reason) {
  falsifyInvalidationHardDeny.set(String(sid), {
    card_ts: cardTs === undefined ? null : cardTs,
    reason: String(reason || ''),
    ts: new Date().toISOString(),
  })
}

function clearHardDenyFalsifyInvalidation(sid) {
  falsifyInvalidationHardDeny.delete(String(sid))
}

// 读进程内硬拒记录（裁定闸用）。
function readHardDenyFalsifyInvalidation(sid) {
  const hit = falsifyInvalidationHardDeny.get(String(sid))
  return hit && typeof hit === 'object' ? hit : null
}

function readFalsifyInvalidationFailure(sid) {
  try {
    const parsed = JSON.parse(
      readFileSync(falsifyInvalidationMarker(sid), 'utf8'),
    )
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

// 写入「不可 PASS」标记。返回 { ok:true } 或 { ok:false, error }。
// 写不进去必须**如实返回**：忽略返回值等于「既没作废、也没标记」，
// 旧结论会继续支撑 PASS（门禁静默退化）。
function markFalsifyInvalidationFailure(sid, payload) {
  try {
    const file = falsifyInvalidationMarker(sid)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8')
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) }
  }
}

// 清除「不可 PASS」标记。返回 { ok:true } 或 { ok:false, error }。
// 标记删不掉必须**如实报告**：静默吞掉会让「不可 PASS」永久挡着 PASS，
// 而用户重跑负对照也清不掉（看起来像门禁坏了，却查不到原因）。
// 标记本来就不存在 = 没有残留（ok:true）。
function clearFalsifyInvalidationFailure(sid) {
  try {
    unlinkSync(falsifyInvalidationMarker(sid))
    return { ok: true }
  } catch (e) {
    const code = e && e.code
    if (code === 'ENOENT') return { ok: true }
    return { ok: false, error: e && e.message ? e.message : String(e) }
  }
}

// 作废既有负对照结论。
// 返回 { ok, reason, marker }：
//   · ok=true  → 旧结论已真被清空（marker='none' 或 'cleared'）；
//   · ok=false → 旧结论**仍在**状态里，调用方必须原样报出失败，
//     marker='written'（持久标记已落盘，跨进程拒 PASS）
//     或 marker='not_written'（标记也写不进去：进程内已硬拒 PASS）。
async function invalidateLastFalsify(sid, cardTs, reason, identity) {
  let superseded = false
  try {
    await commitState(sid, (s2) => {
      if (s2.card_ts !== cardTs || (identity && evidenceIdentity(s2, true) !== identity)) {
        superseded = true
        return
      }
      s2.last_falsify = null
      s2.completed_ok = false
      s2.verdict = null
      s2.verdict_role = null
      s2.verdict_ts = 0
    })
  } catch (e) {
    const msg = e && e.message ? e.message : String(e)
    const marked = markFalsifyInvalidationFailure(sid, {
      ts: new Date().toISOString(),
      card_ts: cardTs === undefined ? null : cardTs,
      reason: reason + '：' + msg,
    })
    if (!marked.ok) {
      // 标记也写不进去 → 没有任何持久化作证手段：进程内硬拒，绝不放行旧结论。
      hardDenyFalsifyInvalidation(
        sid,
        cardTs,
        reason + '：' + msg + '；「不可 PASS」标记写入失败：' + marked.error,
      )
      return {
        ok: false,
        marker: 'not_written',
        reason:
          msg +
          '；且「不可 PASS」标记写入失败（' +
          marked.error +
          '）：无法持久化拒绝 PASS，本进程内已硬拒',
      }
    }
    return { ok: false, marker: 'written', reason: msg }
  }
  if (superseded) return { ok: false, marker: 'superseded', reason: '卡片或证据已变化，拒绝作废新版本证据' }
  // 状态写入成功：旧结论已清空。此时旧的「不可 PASS」标记必须撤销 ——
  // 撤不掉要如实报告（否则它会一直挡着 PASS，且没人知道为什么）。
  const cleared = clearFalsifyInvalidationFailure(sid)
  if (!cleared.ok) {
    hardDenyFalsifyInvalidation(
      sid,
      cardTs,
      '旧的「不可 PASS」标记清除失败：' + cleared.error,
    )
    return {
      ok: true,
      marker: 'clear_failed',
      reason: '旧的「不可 PASS」标记清除失败：' + cleared.error,
    }
  }
  clearHardDenyFalsifyInvalidation(sid)
  return { ok: true, marker: 'cleared', reason: '' }
}


import { issueStaleOffer, claimStaleOffer, staleCaseIdentity, calculateTaskReceipt, cleanExpiredRuns } from '../state.js'
export { preflightAuditEvent, attachNext, nextForMessage, nextForScene, preflightAuditInput, observeDocAcceptance, docEvidenceIdentity, completedCardEligibility, bindAuditVersion, readAuditState, archiveCardAudit, historicalAuditEntries, auditCardIdentity, isCurrentAuditFailure, auditIdentity, pendingAuditEntries, storeAuditEntries, matchesAuditRequest, isRetryableVerdict, recoverRequestAudit, auditRequests, audit, log, findProjectRoot, ok, fail, activationCardGuide, guideError, asStringArray, REPO_ROOT_CACHE, resolveRepoRoot, dispatchDirInsideProject, asRawArray, asObject, cardVerifyCmd, verifyPassed, fingerprintKind, fingerprintFailed, fingerprintError, verifyState, WARN_FINDINGS_LIMIT, collectAxisWarnings, evidenceIdentity, introducedChanges, falsifyInvalidationMarker, falsifyInvalidationHardDeny, hardDenyFalsifyInvalidation, clearHardDenyFalsifyInvalidation, readHardDenyFalsifyInvalidation, readFalsifyInvalidationFailure, markFalsifyInvalidationFailure, clearFalsifyInvalidationFailure, invalidateLastFalsify, spawnSync, existsSync, readFileSync, readdirSync, statSync, realpathSync, mkdirSync, writeFileSync, unlinkSync, createServer, connect, AsyncLocalStorage, serveStdio, PROTOCOL, loadProjectSensitiveConfig, parseCard, validateCard, validateNewFiles, riskTier, isSensitive, isMetadata, needsConfirm, pathKey, checkNewFilesBoundary, detectProjectTestCommand, validateAgentMesh, checkCardScopeRules, checkCommandRules, checkGitDiffRules, checkCodePatternRules, checkPhantomDependencies, deriveWizardStatus, generateQASheet, storageOverview, loadState, saveState, defaultState, appendAudit, readAuditDetailed, getUserMessages, writeUserMessage, pathExists, gitHead, isStale, isBypassed, verifyAuditChain, withStateLock, commitState, switchCardCas, freshCardState, cardStateDigest, nextCardTs, auditHashMode, workspaceFingerprintAsync, FLOW_HOME, AUDIT_DIR, RUNS_DIR, sanitizeId, buildContractPrompt, snapshotFiles, readManifest, readManifestAll, writeDispatchPrompt, saveAgentResult, runVerifyCommand, runNegativeControl, snapshotIdentity, computeOutputHash, enforceScope, formatError, MAX_DISPATCH, path, issueStaleOffer, claimStaleOffer, staleCaseIdentity, applyProjection, calculateTaskReceipt, cleanExpiredRuns }
