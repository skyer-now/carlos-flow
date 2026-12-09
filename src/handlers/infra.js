// infra 领域：真实工具实现与原始契约。
import { requestDigest, userAuthorized } from '../user-grants.js'
import { realTargetPath, pathKey } from '../card.js'
import {
  audit,
  bindAuditVersion,
  readAuditState,
  archiveCardAudit,
  ok,
  fail,
  asStringArray,
  resolveRepoRoot,
  dispatchDirInsideProject,
  verifyPassed,
  verifyState,
  collectAxisWarnings,
  evidenceIdentity,
  introducedChanges,
  spawnSync,
  PROTOCOL,
  validateCard,
  validateNewFiles,
  riskTier,
  deriveWizardStatus,
  storageOverview,
  loadState,
  saveState,
  defaultState,
  writeUserMessage,
  gitHead,
  isStale,
  detectProjectTestCommand,
  calculateTaskReceipt,
  withStateLock,
  commitState,
  completedCardEligibility,
  observeDocAcceptance,
  switchCardCas,
  freshCardState,
  nextCardTs,
  FLOW_HOME,
  readManifest,
  saveAgentResult,
  snapshotIdentity,
  enforceScope,
  MAX_DISPATCH,
  path,
} from './shared.js'

// ---- 「明确新任务」正向识别（纯函数，换卡的第二个必要条件）----
//
// 为什么不能只看触发评分：score>=15 只说明「像工程请求」，并不说明「这是一项与刚结案那张卡不同的新需求」。
// 低分、泛词、进度询问、报错重试、引用上一轮、否定句都会被评分抬高，若据此换卡，旧卡的结案证据就被无意义地清走了。
// 这里要求同时满足（缺一不可，任何分支拿不准一律不换）：
//   1) 排除：继续/按你说的/选A 之类的续接，进度询问，报错/重试/没生效，引用上一轮成果，咨询式提问，被否定的动作；
//   2) 正向：存在未被否定的「动作动词」，且动作对象是具体实体（文件路径 / 英文标识符 / 非泛词的中文名词短语）；
//   3) 与旧卡目标不同：新实体的特征词与旧卡 goal/quote/scope 的重合度不超过一半。
// 只产出布尔结论与证据，不产生任何授权；换卡仍要过「权威完成」与 CAS。
const NT_ACTION_RE = new RegExp(
  '(新增|添加|增加|实现|开发|编写|撰写|创建|新建|构建|搭建|重构|修复|修一下|改造|迁移|升级|接入|集成|支持|删除|移除|替换|发布|生成|导出|导入|部署|拆分|合并|改成|改为|写个|写一个|写一段|做个|做一个|加个|加一个|' +
    '\\b(?:implement|add|create|build|refactor|fix|migrate|upgrade|integrate|support|remove|delete|replace|deploy|generate|export|import|develop|write)\\b)',
  'gi',
)
const NT_MARKER_RE = /(新任务|新需求|新的需求|新的任务|另一个(?:任务|需求)|另外一个(?:任务|需求)|换个任务|下一个(?:任务|需求)|接下来(?:要|我要|我们要|开始)(?:做|开发|实现|写|加)|\bnew task\b|\bnext task\b|\banother task\b)/i
const NT_CONTINUE_HEAD_RE = /^[\s"'「『【(（]*(?:继续|接着|然后|再继续|按(?:你|刚才|上面|之前|前面)(?:说|讲|提|的)|就(?:这么|这样)(?:干|办|改|做|来)|好的?(?![一-龥a-z])|好吧|行(?![一-龥])|可以(?![一-龥])|同意|没问题|ok\b|okay\b|go on\b|continue\b|proceed\b|yes\b|是的|选\s*[A-Za-z1-9]|方案\s*[A-Za-z1-9一二三四五六七八九]|第[一二三四五六七八九十\d]+(?:个|种|步|项|条)?|下一步)/i
const NT_PROGRESS_RE = /(进度|做到哪|做到什么|做完(?:了)?(?:吗|没)|完成(?:了)?(?:吗|没)|好了吗|好了没|怎么样了|到哪一步|\bstatus\b|\bprogress\b|how is it going)/i
// 「错误状态陈述 / 重试指令」：只匹配对已有成果的状态汇报或续跑要求（还是报错、仍失败、没生效、报错重试、句首的重试指令…）。
// 不再用「失败/错误/异常」这类泛词一刀切：「补齐保存失败测试」「新增错误重试中间件」里的它们是任务对象命名，不是状态陈述。
// 按分句逐句检查，且动作对象（实体）自身的文字不参与检查。
const NT_ERROR_STATUS_RES = [
  /(?:还是|仍然|依旧|依然|仍|又|还)\s*(?:会|在)?\s*(?:报错|出错|失败|错误|异常|崩溃|崩了|不行|不对|没(?:好|通过|生效|成功|解决)|有问题)/,
  /(?:报错|出错|失败|错误|异常|崩溃|崩了)\s*(?:了|啦|依旧|还在|没(?:好|解决))/,
  /没(?:有)?(?:生效|通过|成功|解决|好|效果|反应|起作用)|不生效|还没好|不通过/,
  /(?:报错|出错|失败|错误|异常)\s*[,，、:：]?\s*(?:重试|再试|重跑|重新)/,
  /^\s*(?:请|帮我|麻烦|再|重新|先)?\s*(?:重试|再试|重跑|重新(?:跑|运行|执行|试|测|来))/,
  /(?:重试|再试|重新(?:跑|运行|执行|试|测)|重跑)\s*(?:一下|一次|一遍)?\s*(?:刚才|上面|之前|上述|它|这个|那个|的)/,
  /\bretry\b|\bagain\b|\bstill (?:broken|failing|not)\b/i,
]
function ntHasErrorStatus(framing) {
  return String(framing || '')
    .split(/[，,。；;！!？?\n\r]/)
    .some((clause) => clause.trim() !== '' && NT_ERROR_STATUS_RES.some((re) => re.test(clause.trim())))
}
const NT_REFERENCE_RE = /(刚才|刚刚|上面|上述|之前(?:的|那|做|改|写)|前面(?:的|那)|上一(?:个|步|次|轮)|你(?:刚|之前|上次)(?:改|写|做|说|提)|这个(?:任务|需求|卡|改动|实现)|该(?:任务|需求|卡|改动)|此(?:任务|需求|卡|改动)|\bthe previous\b|\babove\b|\bearlier\b|\blast (?:one|change|task)\b)/i
const NT_CONSULT_HEAD_RE = /^[\s"'「『【(（]*(?:为什么|为啥|怎么(?:样|回事|办|会)|如何|是否|有没有|请问|什么(?:是|叫)|why\b|what is\b|how (?:does|do|is)\b)/i
const NT_NEGATION_BEFORE_RE = /(不要|别|勿|不用|无需|不必|先别|暂时不|不能|不可以|禁止|不许|不准|没让|不是要)\s*(?:再|去|帮我|给我|来)?\s*$/
const NT_FILLER_HEAD_RE = /^(?:一下|一个|一些|个|下|出|成|为|了|的|这个|那个|它|其|该|对|把|将|给|帮我|请|\s)+/
const NT_GENERIC_WORDS = ['功能', '问题', '东西', '事情', '内容', '代码', '文件', '任务', '需求', '项目', '流程', '工作', '方案', '这些', '那些', '所有', '全部', '一下']

function ntFeatureTokens(text) {
  const tokens = new Set()
  const src = String(text || '').toLowerCase()
  for (const run of src.match(/[一-龥]+/g) || []) {
    let cleaned = run
    for (const g of NT_GENERIC_WORDS) cleaned = cleaned.split(g).join(' ')
    for (const part of cleaned.split(' ')) {
      for (let i = 0; i + 1 < part.length; i++) tokens.add(part.slice(i, i + 2))
    }
  }
  for (const word of src.match(/[a-z0-9_]{3,}/g) || []) tokens.add(word)
  for (const p of src.match(/[\w./\-]+\.[a-z0-9]{1,6}/g) || []) {
    const base = p.split(/[\/]/).pop()
    if (base) tokens.add(base)
  }
  return tokens
}

// 取动作对象在**原文**中的精确区间 [start,end)：不靠「去填充后再按长度反推偏移」，否则会截错框架文字。
// 对象只取到本分句内第一个连接词之前（「导出CSV功能并提交发布」的对象是「导出CSV功能」）。
function ntEntitySpan(text, verbEnd) {
  const tail = text.slice(verbEnd)
  const clauseAt = tail.search(/[，,。；;！!？?\n\r]/)
  const clauseLen = clauseAt < 0 ? tail.length : clauseAt
  const cutAt = tail.slice(0, clauseLen).search(/(?<=.)(?:并且|并(?!发)|然后|接着|之后|同时|完成后|再)/)
  let end = cutAt >= 0 ? cutAt : clauseLen
  const head = NT_FILLER_HEAD_RE.exec(tail.slice(0, end))
  const start = head ? head[0].length : 0
  end = Math.min(end, start + 36)
  while (end > start && /\s/.test(tail[end - 1])) end--
  const entity = tail.slice(start, end)
  let stripped = entity
  for (const g of NT_GENERIC_WORDS) stripped = stripped.split(g).join('')
  const hasPath = /[\w./\-]+\.[A-Za-z0-9]{1,6}\b/.test(entity)
  const hasIdent = /[A-Za-z][A-Za-z0-9_]{2,}/.test(entity)
  const cjk = (stripped.match(/[一-龥]/g) || []).length
  return { entity, concrete: hasPath || hasIdent || cjk >= 2, start: verbEnd + start, end: verbEnd + end }
}

/**
 * @param {string} message 用户本条原话
 * @param {object} oldCard 刚结案的旧卡（goal/quote/scope）
 * @param {{decision?:string, score?:number}} result 触发引擎结果（只作必要前置，不作充分条件）
 * @returns {{ok:boolean, reason:string, verb?:string, entity?:string, overlap?:number, marker?:boolean}}
 */
function classifyExplicitNewTask(message, oldCard, result) {
  const text = typeof message === 'string' ? message.trim() : ''
  if (!text) return { ok: false, reason: 'empty_message' }
  const decided = result && (result.decision === 'trigger' || result.decision === 'auto') && Number(result.score) >= 15
  if (!decided) return { ok: false, reason: 'trigger_not_decided' }
  // 触发引擎给出的意图类别只作**否决**辅助（短确认/进度询问/非代码/否定/咨询一律不是新需求），绝不作授权。
  const engineKind = result && result.intent && typeof result.intent === 'object' ? result.intent.kind : null
  if (['progress_query', 'non_code', 'confirm_continue', 'negated', 'question'].includes(engineKind)) {
    return { ok: false, reason: 'trigger_intent_veto', engine_kind: engineKind }
  }
  if (NT_CONTINUE_HEAD_RE.test(text)) return { ok: false, reason: 'continuation' }
  if (NT_CONSULT_HEAD_RE.test(text)) return { ok: false, reason: 'consultation' }
  const marker = NT_MARKER_RE.test(text)
  if (!marker && /[吗嘛呢?？]\s*$/.test(text)) return { ok: false, reason: 'question' }
  // 找第一个「未被否定、且后面跟着具体实体」的动作。
  NT_ACTION_RE.lastIndex = 0
  let hit = null
  let sawNegated = false
  let m
  while ((m = NT_ACTION_RE.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 8), m.index)
    if (NT_NEGATION_BEFORE_RE.test(before)) { sawNegated = true; continue }
    const span = ntEntitySpan(text, m.index + m[0].length)
    if (!span.concrete) continue
    hit = { verb: m[0], entity: span.entity, start: span.start, end: span.end }
    break
  }
  if (!hit) return { ok: false, reason: sawNegated ? 'negated_action' : 'no_action_with_entity', marker }
  // 排除词只看「实体以外的框架文字」：「修复登录失败问题」的「失败」属于实体本身，不算报错续接。
  const framing = text.slice(0, hit.start) + ' ' + text.slice(hit.end)
  if (NT_PROGRESS_RE.test(framing)) return { ok: false, reason: 'progress_query', ...hit }
  if (ntHasErrorStatus(framing)) return { ok: false, reason: 'error_or_retry', ...hit }
  if (NT_REFERENCE_RE.test(framing) && !marker) return { ok: false, reason: 'references_previous_work', ...hit }
  const fresh = ntFeatureTokens(hit.entity)
  if (fresh.size === 0) return { ok: false, reason: 'entity_without_features', ...hit }
  const old = ntFeatureTokens(
    [oldCard && oldCard.goal, oldCard && oldCard.quote, ...(Array.isArray(oldCard && oldCard.scope) ? oldCard.scope : [])].join(' '),
  )
  let shared = 0
  for (const t of fresh) if (old.has(t)) shared++
  const overlap = shared / fresh.size
  if (overlap > 0.5) return { ok: false, reason: 'same_as_previous_goal', overlap, ...hit }
  return { ok: true, reason: 'explicit_new_task', overlap, marker, verb: hit.verb, entity: hit.entity }
}

const TOOLS = [
{
    name: 'flow_protocol',
    description:
      '读取 Carlos 工作流协议全文（路由档位 T0/T1/T2、四段合同、报告规格、错误分层、状态字段、审计事件类型、免检触发词、任务卡模板）。' +
      '当你不确定该走哪一档、任务卡该怎么写、executor/auditor 报告格式或门禁规则时，先调用本工具拿到权威定义，不要凭记忆猜。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    handler: async () => ok({ protocol: PROTOCOL }),
  },
{
    name: 'flow_mode',
    description: '切换工作流模式：pro（专业）/ guide（向导）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        mode: { type: 'string', enum: ['pro', 'guide'] },
        reason: { type: 'string' },
      },
      required: ['mode'],
    },
    handler: async (args) => {
      const { sessionId, mode, reason } = args
      const sid = sessionId || 'unknown'
      let nextMode = mode
      await commitState(sid, (latest) => {
        bindAuditVersion(sid, latest)
        latest.mode = mode
        latest.mode_ts = Date.now()
        nextMode = latest.mode
      })
      audit('decision', sid, { kind: 'mode_on', mode: mode, reason: reason })
      return ok({ mode: nextMode })
    },
  },
{
    name: 'flow_stats',
    description:
      '存储与运行态统计（**只读**）：各会话占用 Top N、备份去重率、审计日志按日增长、' +
      '陈旧会话清单（含最近活跃时间与是否终态）。清理/归档前先用它看清楚「现在占了多少、谁占的、删了会不会影响回溯」，' +
      '不要凭感觉删目录。不会修改任何文件。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: '返回多少个会话/多少天（默认 10，最大 50）',
        },
        inactiveDays: {
          type: 'integer',
          description: '判定「陈旧会话」的天数阈值（默认 7）',
        },
      },
    },
    handler: async (args) => {
      try {
        const a = args || {}
        const limit = Math.min(50, Math.max(1, Number(a.limit) || 10))
        const inactiveDays = Math.max(1, Number(a.inactiveDays) || 7)

        // 口径统一在 src/storage.js（度量和清理必须用同一份，否则「统计说 4MB、
        // 清理删了 6MB」这类对不上账的情况迟早发生）。
        const o = storageOverview({ limit, inactiveDays })

        return ok({
          ok: true,
          home: FLOW_HOME,
          generated_at: new Date().toISOString(),
          total: {
            bytes: o.totalBytes,
            sessions: o.summaries.length,
            backup_bytes: o.backupBytes,
            backup_share:
              o.totalBytes > 0
                ? Number((o.backupBytes / o.totalBytes).toFixed(3))
                : 0,
          },
          sessions_top: o.top,
          backup: o.dedup,
          audit: {
            total_bytes: o.auditBytes,
            days: o.auditDays.length,
            recent_days: o.auditDays.slice(0, limit),
            note: '单文件上限由 CARLOS_FLOW_AUDIT_MAX_BYTES 控制（默认 8MB），超出后滚动为 <date>.N.jsonl。',
          },
          trigger_state: o.triggerUsage,
          stale: {
            threshold_days: inactiveDays,
            count: o.staleCandidates.length,
            terminal_count: o.terminal.length,
            samples: o.staleCandidates.slice(0, limit),
            note: 'verdict 非 null 的会话属终态，可安全归档；没有结论的会话请先确认没有在跑的派发。',
          },
          advice:
            o.staleCandidates.length > 0
              ? '存在陈旧会话：' +
                o.terminal.length +
                ' 个已是终态（可归档），其余 ' +
                (o.staleCandidates.length - o.terminal.length) +
                ' 个仍有未完成状态，建议先看 flow_status 再决定。' +
                '归档用 `carlos prune --apply`（移动，不删除；审计目录永不参与）。'
              : '没有超过阈值的陈旧会话。',
        })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
{
    name: 'flow_status',
    description:
      '查询当前会话的门禁状态：是否有任务卡、风险档、已派发次数/上限、裁定结果、是否过期、是否处于免检模式、卡片内容与时间戳。' +
      '在汇报进度、判断能否继续派发、或确认任务是否真的收尾时调用。',
    inputSchema: {
      type: 'object',
      properties: {
        includeSnapshots: { type: 'boolean', default: false },
        sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
        detail: {
          type: 'string',
          enum: ['summary', 'full'],
          description: '状态详细程度：summary（默认，紧凑摘要，保留全部判据），full（完整任务卡/审查证据/流水）',
        },
        fields: {
          type: 'array',
          items: { type: 'string' },
          description: '可选字段投影列表（如 ["ok", "sessionId", "verdict", "verify_passed"]），只返回必要属性',
        },
      },
    },
    handler: async (args, context, runtime) => {
      try {
        const a = args || {}
        const sessionId = a.sessionId || 'unknown'
        let state = loadState(sessionId)
        const sampledIdentity = evidenceIdentity(state)
        let verification = await verifyState(state, runtime)
        const latest = loadState(sessionId)
        if (evidenceIdentity(latest) !== sampledIdentity) {
          verification = { state: 'fail', fingerprint: 'unavailable' }
        }
        state = latest
        // 文档卡：锁外只读采样「当前」文档内容/基线/越界，并在内部用完整 doc 证据身份 CAS 重读；
        // 非文档卡为 null，行为不变。旧 doc_acceptance 只是 PASS 时刻的自报快照，不参与「已验收」判定。
        const docObservation = await observeDocAcceptance(sessionId, state)
        const warns = collectAxisWarnings(state)
        const verificationPassed = verification.fingerprint === 'unavailable' && verification.state === 'fail' ? false : verifyPassed(state)
        const taskStale = isStale(state)

        const result = {
          sessionId,
          has_card: !!state.card,
          tier: state.tier,
          dispatch_count: state.dispatch_count,
          max_dispatch: MAX_DISPATCH,
          verdict: state.verdict,
          // 本条裁定是谁落的（"auditor" | "executor" | null）。
          // 与 claimed_role 不同：后者是「会话最近 claim 的角色」，可能已过期；
          // 这个字段直接回答「这条 PASS 是谁落的」。
          verdict_role:
            state.verdict_role === undefined ? null : state.verdict_role,
          verified: !!state.verdict,
          // verify_passed：真实验证是否通过（last_verify.ok===true 且命令与当前卡片一致）。
          // 注意 verified 只表示「是否已有裁定」，不代表验证通过——两者语义不同，不可混用。
          verify_passed: verificationPassed,
          // 四态验证状态：not_run / fail / stale / pass。
          // stale = 验证通过后代码被改过 —— 不阻断（fail-open），但必须如实告知。
          verify_state: verification.state,
          wizard: deriveWizardStatus(state, {
            verify_state: verification.state,
            verify_passed: verificationPassed,
            fingerprint_available: typeof verification.fingerprint === 'string' && /^[a-f0-9]{64}$/i.test(verification.fingerprint),
            task_stale: taskStale,
            sampled_at: Date.now(),
            ...(docObservation ? { doc: docObservation } : {}),
          }),
          completed_ok: state.completed_ok === true,
          audit_pending: state.audit_pending || null,
          audit_history_pending: state.audit_history_pending || [],
          stale: taskStale,
          bypass: !!state.bypass,
          card: state.card,
          card_ts: state.card_ts,
          activation_pending: Array.isArray(state.activation_pending)
            ? state.activation_pending
            : [],
          // 调研/方案互审（v3.1）：与 T2 双轴无关，只用于“回答前是否已复核”。
          advisory: (await import('../advisory.js')).summarizeAdvisory(state.advisory),
          // 双轴审查证据：主 Agent 落 PASS 前可读它确认两轴状态与 card_ts 绑定。
          // axes_ready = 两轴都有结论且 card_ts 与当前卡一致且无轴 FAIL。
          audit_axes: state.audit_axes,
          audit_axes_ts: state.audit_axes_ts,
          audit_batch: state.audit_batch || null,
          axes_ready: (() => {
            const ax = state.audit_axes
            const axisOk = (x) =>
              ax && ax[x] && ax[x].verdict && ax[x].card_ts === state.card_ts
            return (
              axisOk('standards') &&
              axisOk('spec') &&
              ax.standards.verdict !== 'FAIL' &&
              ax.spec.verdict !== 'FAIL'
            )
          })(),
          // WARN 汇总（与 flow_verdict 同一份派生口径）：只读镜像，供事后复查。
          warn_count: warns.length,
        }
        if (docObservation) {
          // 文档卡：verify_state 仍是原四态、verify_passed 仍只表示真实验证（文档卡没跑 verify / falsify，恒为 false/not_run）；
          // 「代码检查不适用」与「文档内容验收的当前状态」单独表达，二者不混用。
          result.code_checks = 'not_applicable'
          result.document_acceptance = docObservation.status
          result.doc_observation = docObservation
        }
        if (a.includeSnapshots === true) {
          result.snapshot_identity = snapshotIdentity(
            sessionId,
            state.dispatch_baseline,
          )
        }
        if (warns.length) result.warn_findings = warns
        if (state.card && !state.verdict) result.unreviewed = true
        if (state.verdict) {
          result.receipt = calculateTaskReceipt(state)
        }

        const wantFull = a.detail === 'full'
        if (!wantFull) {
          if (result.card) {
            result.card = {
              goal: result.card.goal,
              scope_count: Array.isArray(result.card.scope) ? result.card.scope.length : 0,
              acceptance_count: Array.isArray(result.card.acceptance) ? result.card.acceptance.length : 0,
              ...(result.card.kind ? { kind: result.card.kind } : {}),
              has_verify: Boolean(result.card.verify && result.card.verify.cmd),
              confirmed: Boolean(result.card.confirmed),
              ...(result.card.new_files ? { new_files: result.card.new_files } : {}),
              ...(result.card.new_files_reasons ? { new_files_reasons: result.card.new_files_reasons } : {}),
            }
            result.card_is_summary = true
          }
          result.audit_history_pending_count = Array.isArray(state.audit_history_pending)
            ? state.audit_history_pending.length
            : 0
          delete result.audit_history_pending
          const ax = state.audit_axes
          const axisBrief = (x) =>
            x && typeof x === 'object'
              ? {
                  verdict: x.verdict,
                  card_ts: x.card_ts,
                  findings_count: Array.isArray(x.findings) ? x.findings.length : 0,
                  has_evidence: typeof x.evidence === 'string' && x.evidence.trim() !== '',
                }
              : null
          result.audit_axes = ax
            ? { standards: axisBrief(ax.standards), spec: axisBrief(ax.spec) }
            : null
          result.audit_axes_is_summary = true
          if (Array.isArray(result.warn_findings)) {
            result.warn_findings = result.warn_findings.map((f) =>
              typeof f === 'string' && f.length > 100 ? f.slice(0, 97) + '...' : f,
            )
          }
        }

        const projectFields = Array.isArray(a.fields) && a.fields.length > 0 ? a.fields : null
        return ok(result, { fields: projectFields })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
{
    name: 'flow_diff_hunks',
    description:
      '对指定文件跑 git diff -U0 并解析出每个文件的 hunk 范围（oldStart/oldCount/newStart/newCount）。' +
      '用于独立复核 executor 到底改了哪些行、是否越界。cwd 不是 git 仓库或 git 失败时返回 files:[] 与 error 字段（不算工具错误）。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: '仓库工作目录，默认 process.cwd()',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: '要检查的文件路径列表',
        },
      },
    },
    handler: async (args) => {
      try {
        const a = args || {}
        const cwd = resolveRepoRoot(a.cwd || process.cwd())
        const paths = asStringArray(a.paths)

        const proc = spawnSync('git', ['diff', '-U0', '--no-color', ...paths], {
          cwd,
          encoding: 'utf8',
          shell: false,
          maxBuffer: 10 * 1024 * 1024,
        })

        const stderr = proc.stderr ? String(proc.stderr) : ''
        if (proc.error || (proc.status !== 0 && !stderr)) {
          return ok({
            ok: false,
            files: [],
            raw_length: 0,
            error: proc.error
              ? String(proc.error.message || proc.error)
              : stderr || `git exited with status ${proc.status}`,
          })
        }

        const out = proc.stdout ? String(proc.stdout) : ''
        const files = []
        let current = null
        for (const line of out.split('\n')) {
          if (line.startsWith('+++ ')) {
            const p = line.slice(4).trim()
            current = { path: p.startsWith('b/') ? p.slice(2) : p, hunks: [] }
            files.push(current)
            continue
          }
          if (line.startsWith('@@')) {
            const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
            if (m && current) {
              current.hunks.push({
                oldStart: Number(m[1]),
                oldCount: m[2] === undefined ? 1 : Number(m[2]),
                newStart: Number(m[3]),
                newCount: m[4] === undefined ? 1 : Number(m[4]),
              })
            }
          }
        }

        return ok({ ok: true, files, raw_length: out.length })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
{
    name: 'flow_cancel',
    description:
      '一键撤销/取消当前任务卡，重置门禁状态回自由态。' +
      '当用户明确说“取消门禁 / 撤销任务 / 不走流程 / 随便问问”时调用。' +
      '会清空未决占位卡，记录审计事件并释放派发锁。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
        reason: { type: 'string', description: '取消理由（建议写用户原话）' },
      },
    },
    handler: async (args) => {
      try {
        const a = args || {}
        const sessionId = a.sessionId || 'unknown'
        const state = loadState(sessionId)
        const cancelledTaskId =
          state && state.card && state.card.env
            ? (state.card.env.worktree_task_id || (state.card.env.worktree && state.card.env.worktree.task_id) || null)
            : null

        await commitState(sessionId, (latest) => {
          // 清身份前保留当前卡及 scope 祖先的完整事件；取消自身审计绑定实际取消的卡。
          bindAuditVersion(sessionId, latest)
          archiveCardAudit(latest)
          latest.card = null
          latest.card_ts = 0
          delete latest.audit_scope_ancestors
          latest.activation_pending = []
          latest.activation_activated = false
          latest.claimed = false
          latest.claimed_role = null
          latest.dispatch_count = 0
          latest.verdict = null
          latest.completed_ok = false
          latest.stale = false
        })

        // 取消即任务结束：清掉工作区运行标记，允许后续受控清理。
        if (cancelledTaskId) {
          try {
            const { clearTaskRunning } = await import('../worktree.js')
            clearTaskRunning(cancelledTaskId, { flowHome: FLOW_HOME })
          } catch {}
        }

        audit('decision', sessionId, {
          kind: 'card_cancelled',
          reason: a.reason || '用户请求撤销',
        })

        // 在线学习：捕获负向信号，自动将触发句式与特征存入本地抑制规则库
        try {
          const { LearnedRulesManager } = await import('../trigger.js')
          if (state && state.card && state.card.quote) {
            LearnedRulesManager.recordNegativeFeedback(state.card.quote, 'hard_negative')
          }
        } catch {}

        return ok({
          ok: true,
          sessionId,
          cancelled: true,
          reason: a.reason || '用户请求撤销',
          note: '门禁任务卡已一键撤销，会话已恢复自由态。',
        })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
{
    name: 'flow_bypass',
    description:
      '开关免检模式（bypass）。当用户明确说“直接干 / 跳过门禁 / 免检 / 别管流程”时调用。' +
      'on=true 打开，on=false 关闭，每次开关都会写入审计流水并留下时间戳与理由。' +
      '开启需要用户本人授权：只认用户本人在对话中明确说出的绕过词（宿主钩子登记，否定式不算）；' +
      '没有可验证授权时直接拒绝并返回 BYPASS_NOT_AUTHORIZED，不会生成确认请求或确认卡片，Agent 应回头处理原先的阻断而不是再次申请免检。' +
      'Agent 传 confirmed=true、reason 或 flow_add_user_msg 写入的文本都不能代替用户授权' +
      '（直连模式仅当用户启动 MCP 服务时显式设置 CARLOS_FLOW_TRUST_AGENT_CONFIRM=1 才沿用 confirmed；' +
      '升级前已签发、未过期的单次卡片授权仍可兑现一次，之后不再产生新的免检卡片授权）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
        on: { type: 'boolean', description: 'true 开启免检，false 关闭' },
        confirmed: {
          type: 'boolean',
          description: '兼容字段：Agent 自述，不能代替用户授权（宿主托管时忽略；直连仅在用户启动时设置 CARLOS_FLOW_TRUST_AGENT_CONFIRM=1 才采用）',
        },
        reason: {
          type: 'string',
          description: '开启/关闭理由（建议写用户原话）',
        },
      },
      required: ['on'],
    },
    handler: async (args) => {
      try {
        const a = args || {}
        const sessionId = a.sessionId || 'unknown'
        const state = readAuditState(sessionId)

        if (!state.card) {
          return fail(
            '没有留痕，无法开启免检。免检只能在已提交任务卡的前提下使用。',
          )
        }

        // 开启免检属于放宽类操作：只认宿主可验证的用户授权——
        //   · 近 30 分钟内真实用户消息（宿主钩子登记）里明确说了「直接干 / 跳过门禁 / 免检」（否定式不算）；
        //   · 兼容：升级前已签发、未过期（≤10 分钟）的单次卡片授权仍由 userAuthorized 兑现一次；
        //   · 直连模式：用户启动时显式设置 CARLOS_FLOW_TRUST_AGENT_CONFIRM=1 才采用 Agent 的 confirmed。
        // 没有可验证授权时直接拒绝：不登记确认请求、不返回可点击卡片，避免把「申请免检」变成 Agent 可反复触发的打扰。
        // Agent 传入的 confirmed=true / reason 原话 / 引用方案里的免检词都不能代替用户授权。
        let bypassAuth = { ok: true, via: null }
        const bypassDigest = requestDigest('bypass', sessionId, { card_ts: state.card_ts || 0 })
        if (a.on === true) {
          bypassAuth = userAuthorized(sessionId, 'bypass', bypassDigest, { agentConfirmed: a.confirmed === true })
          if (!bypassAuth.ok) {
            audit('decision', sessionId, { kind: 'bypass_denied', reason: '无可验证的用户授权' })
            // 机器可解析的稳定拒绝码（刻意不同于 USER_CONFIRM_REQUIRED，宿主 main.js 只对后者弹卡）。
            return {
              ...fail(
                '开启免检被拒绝：当前没有可验证的用户授权（只认用户本人在对话中亲自说出的绕过词，由宿主钩子登记）。' +
                  '本次不会生成确认请求或确认卡片。请回到原先被门禁拦住的问题，按提示补齐或修正后继续，不要再次申请免检。',
              ),
              structuredContent: { ok: false, code: 'BYPASS_NOT_AUTHORIZED', kind: 'bypass' },
            }
          }
        }

        let bypassNow = false
        await commitState(sessionId, (latest) => {
          if (JSON.stringify([latest.card_ts, latest.card]) !== JSON.stringify([state.card_ts, state.card]))
            throw new Error('免检提交前任务卡已变化，未修改新卡')
          bindAuditVersion(sessionId, latest)
          latest.bypass = a.on === true
          latest.bypass_ts = Date.now()
          bypassNow = latest.bypass
          state.bypass = bypassNow
        })
        void bypassNow
        audit('decision', sessionId, {
          kind: state.bypass ? 'bypass_on' : 'bypass_off',
          reason: a.reason,
          confirmed_via: bypassAuth.via,
        })
        if (state.bypass && state.card && state.card.quote) {
          try {
            const { LearnedRulesManager } = await import('../trigger.js')
            LearnedRulesManager.recordNegativeFeedback(state.card.quote, 'hard_negative')
          } catch {}
        }
        return ok({
          ok: true,
          bypass: state.bypass,
          reason: a.reason,
          note: state.bypass
            ? '免检已开启；下次 flow_dispatch 后会自动清零。'
            : '免检已关闭。',
        })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
{
    name: 'flow_add_user_msg',
    description:
      '写入一条用户原话到会话消息文件，仅供 quote 留痕锚点校验使用；' +
      '它由 Agent 写入，不作为任何授权依据（免检、敏感路径、新文件、追加范围均不采信）。' +
      '在提交任务卡之前调用，把用户消息原文存下来。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
        text: { type: 'string', description: '用户原话原文' },
      },
    },
    handler: async (args) => {
      try {
        const a = args || {}
        const sessionId = a.sessionId || 'unknown'
        const text = String(a.text || '')
        if (!text) return fail('text 不能为空')
        const ok2 = writeUserMessage(sessionId, text)
        return ok({ ok: ok2, sessionId, text_len: text.length })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
{
    name: 'flow_save_result',
    description:
      '保存子 Agent（executor/auditor）的执行结果到会话目录。' +
      '主 Agent 通过 subagent 工具拿到结果后调用本工具持久化，便于后续审计与还原。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
        role: {
          type: 'string',
          enum: ['executor', 'auditor'],
          description: '执行角色',
        },
        stdout: { type: 'string', description: '子 Agent 的 stdout' },
        stderr: { type: 'string', description: '子 Agent 的 stderr' },
        code: { type: 'number', description: '退出码' },
      },
    },
    handler: async (args) => {
      try {
        const a = args || {}
        const sessionId = a.sessionId || 'unknown'
        const role = a.role === 'auditor' ? 'auditor' : 'executor'
        readAuditState(sessionId) // 同步保存产物前接纳实际卡，不能沿用入口 await 前的卡。
        const file = saveAgentResult(
          sessionId,
          role,
          a.stdout,
          a.stderr,
          a.code,
        )
        audit('run', sessionId, {
          kind: 'agent_result',
          role,
          code: a.code,
          file,
        })
        return ok({ ok: !!file, sessionId, role, file })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
{
    name: 'flow_revert_plan',
    description:
      '根据本次会话的快照 manifest 生成还原计划：新建文件（created）→ delete，原有文件 → 从 backup 恢复到 orig。' +
      '只返回计划，绝不自动执行；实际还原需人工确认后按 plan 操作。用于改动出问题需要回滚的场景。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
      },
    },
    handler: async (args) => {
      try {
        const a = args || {}
        const sessionId = a.sessionId || 'unknown'
        const state = loadState(sessionId)
        const filterCardTs = state && state.card_ts ? state.card_ts : null
        const entries = readManifest(sessionId, filterCardTs)
        const plan = []
        for (const entry of entries) {
          if (!entry) continue
          if (entry.created === true) {
            plan.push({ action: 'delete', target: entry.orig, source: null })
          } else {
            plan.push({
              action: 'restore',
              source: entry.backup,
              target: entry.orig,
            })
          }
        }
        return ok({
          sessionId,
          card_ts: filterCardTs,
          count: plan.length,
          plan,
          note: '这是还原计划，不会自动执行；实际还原需人工确认后按 plan 操作。',
        })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
{
    name: 'flow_check_scope',
    description:
      '检查指定文件列表是否在卡片 scope 范围内。用于在提交裁定前自查越界改动。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: '要检查的文件路径列表',
        },
        cwd: {
          type: 'string',
          description: '仓库工作目录，默认 process.cwd()',
        },
      },
    },
    handler: async (args) => {
      try {
        const a = args || {}
        const sessionId = a.sessionId || 'unknown'
        const state = loadState(sessionId)
        if (!state.card) return fail('没有留痕，无法检查 scope。')

        const scope = Array.isArray(state.card.scope) ? state.card.scope : []
        // 允许集 = scope + new_files（获授权可新建的文件同样算在允许范围内）
        const newFiles = Array.isArray(state.card.new_files)
          ? state.card.new_files
          : []
        const allowed = [...scope, ...newFiles]
        const paths = Array.isArray(a.paths) ? a.paths : []
        // 不传 paths → 自动跑 `git diff --name-only` 取当前实际改动清单。
        // 传了 paths → 用调用方给的清单（自查场景）。
        // 自查同样按仓库根基准，否则「自查没越界、裁定却报越界」会自相矛盾
        const scopeRoot = resolveRepoRoot(state.card.env?.project || a.cwd || process.cwd())
        if (a.cwd && !dispatchDirInsideProject(scopeRoot, resolveRepoRoot(a.cwd)))
          return fail('范围自查目录与卡片项目根不一致')
        // 自动模式（不传 paths）：与裁定路径**一致**地减去派发时基线。
        // 派发前就存在的未跟踪文件属于基线，不是本次执行引入的改动，
        // 自查时不得把它报成越界（否则「自查没越界、裁定却报越界」自相矛盾）。
        // 传了 paths → 用调用方给的清单逐项自查（调用方自己指定要查什么）。
        let result
        if (paths.length) {
          // 与落卡使用相同真实项目根；绝对路径不能直接与仓库相对 scope 比较。
          // 同时检查相对路径的真实落点，不能借链接把仓库外目标伪装成授权文件。
          const root = realTargetPath(scopeRoot)
          if (root.error) return fail('无法解析范围自查项目根：' + root.error)
          const rootKey = pathKey(root.path)
          const normalized = []
          for (const raw of paths) {
            const absolute = path.resolve(scopeRoot, raw)
            const target = realTargetPath(absolute)
            // 根和目标都使用真实长路径；8.3 短名不是跨仓，真实落点在根外仍拒绝。
            const relative = target.error ? '..' : path.relative(root.path, target.path)
            const targetKey = target.path ? pathKey(target.path) : ''
            if (target.error || relative === '..' || relative.startsWith('..' + path.sep) ||
                path.isAbsolute(relative) || !(targetKey === rootKey || targetKey.startsWith(rootKey + '/'))) {
              return fail('范围自查路径不在任务卡登记的项目范围内：' + raw)
            }
            normalized.push(relative.replace(/\\/g, '/'))
          }
          result = enforceScope(allowed, scopeRoot, normalized)
        } else {
          const current = enforceScope(allowed, scopeRoot)
          if (!current.ok && current.checked && current.checked.length === 0 && current.violations && current.violations.length === 0) {
            // Git 检查异常（如非 git 目录、命令失败）：直接 fail-closed 抛错返回
            return fail(current.message || 'Git 检查异常，无法完成自动范围比对')
          }
          const introduced = introducedChanges(
            current.checked || [],
            state.dispatch_baseline,
          )
          const scoped = enforceScope(allowed, scopeRoot, introduced)
          result = {
            ...scoped,
            checked: introduced,
            baseline_excluded: (current.checked || []).length - introduced.length,
          }
        }

        return ok({
          ok: result.ok,
          scope,
          new_files: newFiles,
          checked: paths.length ? paths : result.checked || [],
          ...result,
        })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
{
    name: 'flow_trigger_check',
    description:
      '智能触发检查：判断当前这条用户消息是否应该启动 Carlos 工作流，并在达标时**实际完成激活**（写入用户原话 + 开占位卡 → 会话进入门禁态）。' +
      '宿主在收到用户消息时调用本工具，就能获得与命令行客户端完全一致的自动触发行为。' +
      '未达阈值时只如实返回评分与决策，不做任何动作；被限流时也如实返回真实评分。' +
      '中文流程词（工作流/门禁/派发/审计…）已内置，中文需求同样能触发。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
        message: {
          type: 'string',
          description: '用户本轮消息原文（必须是真实原话，用于 quote 锚点）',
        },
        recentMessages: {
          type: 'array',
          maxItems: 5,
          items: { type: 'string', maxLength: 2000 },
          description: '当前会话最近五条真实消息；仅供触发判断，不作为修改授权',
        },
        complexity: { type: 'number', description: '任务复杂度系数，默认 1.0' },
        execute: {
          type: 'boolean',
          description:
            'true = 达标时实际执行激活步骤（默认 true）；false = 只评分不动作',
        },
        cwd: { type: 'string', description: '工作目录，默认 process.cwd()' },
      },
      required: ['message'],
    },
    handler: async (args) => {
      try {
        const a = args || {}
        const sessionId = a.sessionId || 'unknown'
        const message = String(a.message || '')
        if (!message.trim()) {
          return fail(
            'message 不能为空：触发检查需要用户本轮消息原文（quote 锚点与评分都依赖它）',
          )
        }
        const shouldExecute = a.execute !== false

        // 触发引擎（纯 JS，零外部依赖）：与 CLI 客户端共用同一份实现，
        // 保证「命令行路径」与「MCP 路径」的评分与决策完全一致。
        const { TriggerEngine } = await import('../trigger.js')
        const result = TriggerEngine.processUserMessage(message, {
          sessionId,
          recentMessages: Array.isArray(a.recentMessages)
            ? a.recentMessages.filter((text) => typeof text === 'string').slice(-5).map((text) => text.slice(0, 2000))
            : [],
          complexity: typeof a.complexity === 'number' ? a.complexity : 1.0,
        })

        // 旁路：只附带“这次内容是否需要调研/方案互审”，不改变 T0/T1/T2 决策与激活。
        const advisoryModule = await import('../advisory.js')
        const advisoryHint = advisoryModule.classifyAdvisory({ text: message, state: loadState(sessionId) })

        // 只提示，不自动建记录/写 prompt：由 Agent 在决定交付前显式调用
        // carlos_review{action:'advisory_axes'}，避免每条消息都落盘。

        const base = {
          ok: true,
          sessionId,
          advisory: {
            level: advisoryHint.level,
            matched_rules: advisoryHint.matched_rules,
            reason: advisoryHint.reason,
            budget: advisoryHint.budget,
            prepared: false,
            advisory_id: null,
            axes: [],
            prompts: null,
            next: advisoryHint.level === 'none'
              ? null
              : '如需互审，调用 carlos_review{action:"advisory_axes"} 生成两轴合同；常规核查不需要。',
          },
          decision: result.decision,
          score: result.score,
          confidence: result.confidence,
          breakdown: result.breakdown,
          reason: result.reason,
          should_trigger: result.shouldTrigger === true,
          executed: [],
        }

        // 未达标 / 被限流：只如实报告，不做任何动作。
        if (
          !result.shouldTrigger ||
          !result.activationPlan ||
          !result.activationPlan.activated
        ) {
          return ok({
            ...base,
            activated: false,
            pending_fields:
              (result.activationPlan && result.activationPlan.pendingFields) ||
              [],
            note:
              result.decision === 'throttled'
                ? '被限流：本轮不触发（已如实返回真实评分）'
                : (result.reason && result.reason.includes('只读')
                    ? '只读意图保护：不激活门禁'
                    : (result.decision === 'review'
                        ? '接近阈值：建议手动启动门禁，未自动激活'
                        : '未达触发阈值：不激活')),
          })
        }

        // 只读调研意图不进门禁（占位卡恒为 read_only，待补项永远无法满足 → 会话会被锁死）
        const plan = result.activationPlan
        if (plan.activated === false) {
          return ok({
            ...base,
            activated: false,
            pending_fields: plan.pendingFields || [],
            note: plan.reason || '不激活',
          })
        }

        if (!shouldExecute) {
          return ok({
            ...base,
            activated: false,
            execute_suppressed: true,
            pending_fields: plan.pendingFields || [],
            note: '只评分不动作（execute=false）',
          })
        }

        // ---- 执行激活计划中 auto=true 的步骤 ----
        // 安全约束（与 CLI 客户端一致）：
        //   · 会话已有任务卡 → 不自动开卡（不覆盖用户已有任务）
        //   · 特例 1（独立严格旧语义）：可证明是纯自动触发、从未确认/认领/派发/写入的过期占位卡，安全清退（只清退，不开新卡）
        //   · 特例 2（v3.6.1 换卡）：旧卡处于「权威完成」（completed_ok + PASS 且由 auditor 落下 + 无未决审计）
        //     且本条是「明确新需求」（正向证据，见 classifyExplicitNewTask）时，先把完整旧卡归档到 history/，
        //     再在短锁内用 观察身份+内容 CAS 复核后换卡。未完成/非权威完成的卡绝不走这条路，也绝不归档。
        const existing = readAuditState(sessionId)
        let completedSwitch = null
        if (existing.card) {
          if (completedCardEligibility(existing).ok) {
            const intent = classifyExplicitNewTask(message, existing.card, result)
            if (!intent.ok) {
              return ok({
                ...base,
                activated: false,
                resume_required: true,
                card_switch: { status: 'not_new_task', reason: intent.reason },
                note: '会话已有已结案的任务卡，但本条不是明确的新需求（' + intent.reason + '），保持原卡不动。',
              })
            }
            completedSwitch = { observed: existing, intent }
          } else {
            // 未完成或非权威完成：只保留「自动占位过期」的独立严格清退语义。
            // 绝不传 isNewTask：未完成卡不会因任何新需求措辞被归档或清退。
            const observed = TriggerEngine.canRetireAutoPlaceholder(existing)
            if (observed.retire !== true) {
              return ok({
                ...base,
                activated: false,
                resume_required: true,
                note: '会话已有任务卡，跳过自动开卡（不覆盖用户已有任务）',
              })
            }
            const observedCardTs = observed.cardTs
            // 锁内重读复查：等锁期间可能出现新提交的显式卡，绝不能用锁外的旧判断删掉它。
            const retiredCardTs = await withStateLock(sessionId, () => {
              const latest = loadState(sessionId)
              const recheck = TriggerEngine.canRetireAutoPlaceholder(latest, {
                expectedCardTs: observedCardTs,
              })
              if (recheck.retire !== true) return null
              if (latest.card_ts !== observedCardTs) return null
              bindAuditVersion(sessionId, latest)
              archiveCardAudit(latest)
              latest.card = null
              latest.card_ts = 0
              delete latest.audit_scope_ancestors
              latest.activation_pending = []
              latest.activation_activated = false
              delete latest.activation_source
              latest.claimed = false
              latest.claimed_role = null
              latest.dispatch_count = 0
              latest.write_files = 0
              latest.verdict = null
              latest.completed_ok = false
              latest.stale = false
              saveState(sessionId, latest)
              return observedCardTs
            })
            if (retiredCardTs === null || retiredCardTs === undefined) {
              return ok({
                ...base,
                activated: false,
                resume_required: true,
                note: '会话已有任务卡，跳过自动开卡（不覆盖用户已有任务）',
              })
            }
            audit('run', sessionId, {
              kind: 'activation_placeholder_retired',
              card_ts: retiredCardTs,
              source: 'auto_trigger',
              reason: 'pure-auto placeholder expired',
            })
            return ok({
              ...base,
              activated: false,
              retired_placeholder: { card_ts: retiredCardTs },
              note:
                '已清退过期的自动占位卡（未确认、未认领、未派发、无写入）。' +
                '本次不自动开卡；若仍需门禁，请重新提出该需求，下一次检查会重新判定。',
            })
          }
        }

        const executed = []
        let deferredUserMsg = null
        let switchDone = false
        for (const step of plan.steps || []) {
          if (!step || step.auto !== true) continue
          const stepArgs = { ...(step.args || {}), sessionId }
          if (step.tool === 'flow_add_user_msg') {
            if (completedSwitch) {
              // 换卡路径：用户原话等换卡真正提交后再记，换卡失败时不留半截痕迹。
              deferredUserMsg = String(stepArgs.text || message)
              executed.push({ tool: step.tool, ok: true, deferred: true })
            } else {
              writeUserMessage(sessionId, String(stepArgs.text || message))
              executed.push({ tool: step.tool, ok: true })
            }
          } else if (step.tool === 'flow_submit_requirement') {
            // 触发器落卡路径与提交路径**口径一致**：
            //   · 同样给卡片层校验补上仓库根（缺了就按保守口径拒绝）；
            //   · 同样用 card.js 的 validateNewFiles 校新文件授权
            //     （确认 + 授权说明 + 授权说明能在用户原话中定位）。
            const triggerRoot = resolveRepoRoot(a.cwd || process.cwd())
            const triggerMessages = [message]
            const triggerCard = { ...stepArgs }
            if (Array.isArray(stepArgs.newFiles) && stepArgs.newFiles.length) {
              const checkedNew = validateNewFiles(
                stepArgs.newFiles,
                stepArgs.scope,
                triggerRoot,
                {
                  confirmed: stepArgs.confirmed === true,
                  reason:
                    typeof stepArgs.newFilesReason === 'string'
                      ? stepArgs.newFilesReason
                      : '',
                  userMessages: triggerMessages,
                },
              )
              if (!checkedNew.ok) {
                executed.push({
                  tool: step.tool,
                  ok: false,
                  reason: checkedNew.reason,
                })
                continue
              }
              triggerCard.new_files = checkedNew.files
              triggerCard.new_files_reason = checkedNew.reason
              triggerCard.new_files_reasons = Object.fromEntries(
                checkedNew.files.map((f) => [f, checkedNew.reason]),
              )
            }
            const r = validateCard(triggerCard, {
              userMessages: triggerMessages,
              scopeExists: () => true,
              confirmed: stepArgs.confirmed === true,
              repoRoot: triggerRoot,
            })
            if (!r || r.ok !== true) {
              executed.push({
                tool: step.tool,
                ok: false,
                reason: (r && r.reason) || '卡片不合规',
              })
              continue
            }
            const card = { ...triggerCard }
            card.env = {
              git_head: gitHead(a.cwd || process.cwd()),
              project: a.cwd || process.cwd(),
            }
            // 自动预感知验证命令：如果当前项目有明确单测脚本，自动挂载预填
            if (!card.verify || !card.verify.cmd) {
              const detected = detectProjectTestCommand(a.cwd || process.cwd())
              if (detected) {
                card.verify = { cmd: detected }
              }
            }
            const tier = riskTier(card.scope)
            const cardFields = (cardTs) => ({
              card,
              card_ts: cardTs,
              tier,
              last_user_ts: cardTs,
              // 幂等派生：待补项由当前卡片内容算出，落盘状态自洽
              activation_pending: ['scope', 'acceptance', 'verify.cmd'],
              activation_activated: true,
              // 可信来源标记：只有自动触发写下的占位卡才能被安全清退。
              activation_source: 'auto_trigger',
            })
            let withLock = null
            if (completedSwitch) {
              // 已结案旧卡 → 新卡：先归档完整旧卡（锁外 IO），再短锁内 CAS 复核后单文件原子替换。
              // 两个文件之间没有跨文件原子事务；失败时旧卡原样保留，归档只是「候选」。
              let builtState = null
              const sw = await switchCardCas(sessionId, {
                observed: completedSwitch.observed,
                eligible: completedCardEligibility,
                build: (latest, { cardTs }) => {
                  builtState = freshCardState(latest, cardFields(cardTs))
                  return builtState
                },
              })
              if (sw.status !== 'switched') {
                audit('run', sessionId, {
                  kind: 'completed_card_switch_not_done',
                  status: sw.status,
                  reason: sw.reason || null,
                  old_card_ts: completedSwitch.observed.card_ts,
                  archive_file: sw.archive ? sw.archive.name : null,
                  archive_status: sw.archive ? sw.archive.status : null,
                })
                const notes = {
                  rejected: '旧卡已不满足「权威完成」条件，未换卡、未归档判定；保持原卡不动。',
                  archive_failed: '旧卡完整归档写入失败，按设计不换卡；旧卡原样保留。',
                  cas_conflict: '等锁期间旧卡已被其它调用变更（观察身份或内容不一致），本次放弃，未覆盖对方写入。',
                  not_committed: '换卡写入失败，回读确认 state.json 仍是旧卡；候选归档只是备份，不代表旧卡已退场。可稍后重试。',
                  unknown: '换卡提交状态无法确认（回读既不是旧卡也不是新卡）：请先用 carlos_manage status 核对当前卡，不要重复触发换卡。',
                }
                return ok({
                  ...base,
                  activated: false,
                  executed,
                  resume_required: true,
                  card_switch: {
                    status: sw.status,
                    reason: sw.reason || null,
                    old_card_retained: sw.old_card_retained === undefined ? null : sw.old_card_retained,
                    archive: sw.archive ? { file: sw.archive.name, status: sw.archive.status } : null,
                    error: sw.error || null,
                  },
                  note: notes[sw.status] || '换卡未完成，旧卡保持原状。',
                })
              }
              switchDone = true
              bindAuditVersion(sessionId, builtState)
              withLock = builtState
              if (deferredUserMsg !== null) writeUserMessage(sessionId, deferredUserMsg)
              audit('run', sessionId, {
                kind: 'completed_card_transition',
                old_card_ts: completedSwitch.observed.card_ts,
                new_card_ts: sw.card_ts,
                archive_file: sw.archive.name,
                archive_status: sw.archive.status,
                commit: sw.commit,
                intent: {
                  verb: completedSwitch.intent.verb,
                  entity: completedSwitch.intent.entity,
                  overlap: completedSwitch.intent.overlap,
                },
                source: 'auto_trigger',
                reason: 'authoritatively completed card archived then switched to explicit new task',
              })
            } else {
              withLock = await withStateLock(sessionId, () => {
                const prev = loadState(sessionId)
                if (prev.card) return null // 锁外观察为空不是覆盖许可；等待期间新卡必须保留。
                archiveCardAudit(prev)
                // 白名单继承：只带会话级配置与审计待补历史，不浅继承 last_verify/last_falsify/approval/bypass/task 等任务字段。
                const state = freshCardState(prev, cardFields(nextCardTs(prev.card_ts)))
                saveState(sessionId, state)
                bindAuditVersion(sessionId, state)
                return state
              })
              if (!withLock) return ok({
                ...base, activated: false, executed, resume_required: true,
                note: '等锁期间会话已有任务卡，跳过自动开卡（未覆盖当前任务）',
              })
            }
            audit('run', sessionId, {
              kind: 'activation',
              tier,
              goal: card.goal,
              pending: withLock.activation_pending,
            })
            executed.push({ tool: step.tool, ok: true, tier })
          }
        }

        if (completedSwitch && !switchDone) {
          // 计划里没有可执行的落卡步骤：绝不能对着旧卡宣称「已自动激活」。
          return ok({
            ...base,
            activated: false,
            executed,
            resume_required: true,
            card_switch: { status: 'no_submit_step', reason: 'plan_without_submit' },
            note: '本次激活计划没有可自动落卡的步骤，旧卡保持原状。',
          })
        }

        const after = loadState(sessionId)
        return ok({
          ...base,
          activated: true,
          executed,
          has_card: !!after.card,
          activation_pending: Array.isArray(after.activation_pending)
            ? after.activation_pending
            : [],
          pending_fields: plan.pendingFields || [],
          note: '已自动激活：会话进入门禁态，补齐 scope/acceptance/verify.cmd 后方可派发',
        })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
]
export { TOOLS, classifyExplicitNewTask }
