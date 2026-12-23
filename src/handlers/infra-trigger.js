// infra 领域：真实工具实现与原始契约。
import { requestDigest, userAuthorized } from '../user-grants.js'
import { realTargetPath, pathKey } from '../card.js'
import { attachFlowCard, buildActivationCard } from '../flow-cards.js'
import { resolveLocale, tr } from '../i18n.js'
import { friendlyGuidance, attachNext, nextForMessage } from '../friendly-guidance.js'
import { hostForInsights } from '../insights-runtime.js'
import { listActiveCardsForCwd } from '../judge/card-scope.js'
import {
  audit,
  bindAuditVersion,
  readAuditState,
  archiveCardAudit,
  ok,
  fail as baseFail,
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

const fail = (message) => {
  const res = baseFail(message)
  const msg = message && typeof message === 'object' ? message.message : message
  return attachNext(res, nextForMessage(typeof msg === 'string' ? msg : ''))
}

const TOOLS = [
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
        let unavailable = 0
        for (const entry of entries) {
          if (!entry) continue
          if (entry.excluded) {
            unavailable++
            plan.push({
              action: 'unavailable',
              target: entry.orig,
              source: null,
              reason: String(entry.excluded),
              note: '该文件无快照，不能自动还原',
            })
            continue
          }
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
          unavailable,
          note: '这是还原计划，不会自动执行；实际还原需人工确认后按 plan 操作。标记 unavailable 的条目无快照，不能自动还原。',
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

        const friendlyMessage = !result.ok
          ? friendlyGuidance('scope_violation', {
              mode: state.mode,
              files: result.violations || [],
            })
          : null
        return ok({
          ok: result.ok,
          scope,
          new_files: newFiles,
          checked: paths.length ? paths : result.checked || [],
          ...(friendlyMessage ? { friendly_message: friendlyMessage, guidance_scene: 'scope_violation' } : {}),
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
        opencodeHost: {
          type: 'boolean',
          description: '由 OpenCode 触发插件传入；为 true 时，当前项目已有活跃任务卡则不自动新建占位卡',
        },
      },
      required: ['message'],
    },
    handler: async (args, context) => {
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

        // OpenCode 宿主：当前会话没有任务卡，但项目里已有活跃任务卡时，不自动开新占位卡。
        // 仅由 OpenCode 触发插件传 opencodeHost=true 时生效；其它宿主行为保持不变。
        // 当前会话是已结案权威完成卡且本条是明确新需求换卡（completedSwitch）时不受此限制。
        if (a.opencodeHost === true && !completedSwitch) {
          const activationCwd = typeof a.cwd === 'string' && a.cwd.trim() ? a.cwd : process.cwd()
          const activeCards = listActiveCardsForCwd(activationCwd, process.env, Date.now()).map((c) => ({
            sessionId: c.sid,
            goal: c.goal,
            scope: c.scope,
          }))
          if (activeCards.length > 0) {
            audit('run', sessionId, {
              kind: 'activation_skipped_project_has_active_cards',
              count: activeCards.length,
              active_session_ids: activeCards.map((c) => c.sessionId).slice(0, 20),
            })
            return ok({
              ...base,
              activated: false,
              skip_reason: 'project_has_active_cards',
              active_cards: activeCards,
              executed: [],
              note: `项目已有 ${activeCards.length} 张进行中的任务卡，本次不自动新建占位卡；继续哪张卡请在调用 Carlos 工具时传对应 sessionId，新任务请先补齐任务卡。`,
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
              try {
                writeUserMessage(sessionId, String(stepArgs.text || message))
                executed.push({ tool: step.tool, ok: true })
              } catch (e) {
                // 非关键留痕失败只记录，不阻断占位卡建立（卡片校验仍会独立核验 quote）。
                executed.push({ tool: step.tool, ok: false, reason: '写入用户原话失败' })
                try { audit('run', sessionId, { kind: 'activation_user_msg_failed' }) } catch {}
              }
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
            let r = null
            try {
              r = validateCard(triggerCard, {
                userMessages: triggerMessages,
                scopeExists: () => true,
                confirmed: stepArgs.confirmed === true,
                repoRoot: triggerRoot,
              })
            } catch (e) {
              r = { ok: false, reason: '卡片校验异常（已记录，未修改任务状态）' }
              try { audit('run', sessionId, { kind: 'activation_validate_failed' }) } catch {}
            }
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
        if (!after.card) {
          return ok({
            ...base,
            activated: false,
            executed,
            has_card: false,
            note: '自动开卡未完成；未修改任何已有任务状态，可稍后重试或手动开卡',
          })
        }
        const locale = resolveLocale(a, after)
        return ok(attachFlowCard({
          ...base,
          activated: true,
          executed,
          has_card: true,
          activation_pending: Array.isArray(after.activation_pending)
            ? after.activation_pending
            : [],
          pending_fields: plan.pendingFields || [],
          note: tr(locale, 'infra.activate.done', 'Carlos 已启用'),
        }, hostForInsights(context, sessionId) === 'cindy' ? buildActivationCard({
          goal: after.card && after.card.goal,
          pendingFields: Array.isArray(after.activation_pending) ? after.activation_pending : [],
          mode: after.mode,
          locale,
        }) : null))
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  }
]

export { classifyExplicitNewTask }

export { TOOLS }
