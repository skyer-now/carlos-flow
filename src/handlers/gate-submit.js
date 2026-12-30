// gate 领域：flow_submit_requirement（从 gate.js 拆出，行为不变）。
// gate 领域：真实工具实现与原始契约。
import {
  auditCardIdentity,
  archiveCardAudit,
  audit,
  bindAuditVersion,
  log,
  ok,
  fail as baseFail,
  asStringArray,
  resolveRepoRoot,
  asRawArray,
  asObject,
  spawnSync,
  statSync,
  realpathSync,
  parseCard,
  validateCard,
  validateNewFiles,
  riskTier,
  isSensitive,
  isMetadata,
  pathKey,
  detectProjectTestCommand,
  validateAgentMesh,
  checkCardScopeRules,
  loadState,
  saveState,
  appendAudit,
  getUserMessages,
  pathExists,
  gitHead,
  withStateLock,
  commitState,
  freshCardState,
  nextCardTs,
  snapshotFiles,
  path,
  FLOW_HOME,
} from './shared.js'
import { attachNext, nextForMessage } from '../friendly-guidance.js'
import { autoRuleDecision } from '../judge/rule-verdict.js'
import { requestDigest, userAuthorized, takeGrant, verifiedTurnTexts, directModeTrustsAgent } from '../user-grants.js'
import { attachConfirmRequest, isConfirmRelated } from './user-auth.js'
import { loadProjectSensitiveConfig } from '../protocol.js'
import { normalizeUnverifiable } from '../unverifiable.js'
// 文档卡（kind:'doc'）与绝对路径 scope 的项目根一致性（T7/T8）：规则本体在 card.js，唯一一份。
import {
  CARD_KINDS,
  cardTier,
  checkQuoteAnchor,
  isAnchoredInUserWords,
  validateDocCardPaths,
  resolveAbsoluteScope,
  captureDocBaseline,
  verifyDocBaseline,
  docContentTokens,
} from '../card.js'
import { staleCardMessage } from './gate-helpers.js'
import { attachFlowCard, buildTaskCard } from '../flow-cards.js'
import { resolveLocale, tr } from '../i18n.js'
import { hostForInsights } from '../insights-runtime.js'
import { recommendAcceptance } from '../acceptance-map.js'

const fail = (message) => {
  const res = baseFail(message)
  const msg = message && typeof message === 'object' ? message.message : message
  return attachNext(res, nextForMessage(typeof msg === 'string' ? msg : ''))
}

// 原话锚点失败时返回交互式补全说明：不替用户编造 quote，不静默放行，
// 只把「数据源状态 → 下一步补录/摘录 → 原样重试」明确交回给调用方。
function quoteCompletionGuide(reason, diagnostic, sourceError) {
  const scene = nextForMessage(reason)
  const code = scene && (scene.code === 'QUOTE_MISSING' || scene.code === 'QUOTE_NOT_FOUND') ? scene.code : null
  if (!code) return null
  const sourceState = code === 'QUOTE_MISSING'
    ? (sourceError ? 'unavailable' : 'empty')
    : 'available'
  const count = Number(diagnostic && diagnostic.message_count) || 0
  const candidate = diagnostic && typeof diagnostic.candidate_quote === 'string' && diagnostic.candidate_quote.trim()
    ? diagnostic.candidate_quote.trim().slice(0, 120)
    : null
  const steps = code === 'QUOTE_MISSING'
    ? sourceState === 'unavailable'
      ? [
          '用户原话数据源读取失败：先确认宿主会话已正确连接，或请用户提供原话后调用 flow_add_user_msg 登记。',
          '用逐字摘录的用户原话作为 quote，原样重试 flow_submit_requirement（保留已填字段）。',
        ]
      : [
          '请用户给出本次需求的原话（不要改写或编造），或从当前对话中复制用户原话。',
          '调用 flow_add_user_msg 把该原话登记到当前会话。',
          '用同一段原话作为 quote，原样重试 flow_submit_requirement（保留已填字段）。',
        ]
    : [
        `已登记 ${count} 条用户原话，但都不包含当前 quote：请逐字复制其中与需求对应的片段，不要概括或改写。`,
        ...(candidate ? [`可从已验证用户原话中逐字复制这段候选片段作为 quote：${candidate}`] : []),
        '如果用户还没有说出授权/需求原话，请先请用户明确说出，调用 flow_add_user_msg 登记后再试。',
        '用逐字原话替换 quote 后，原样重试 flow_submit_requirement（保留已填字段）。',
      ]
  return {
    mode: 'complete_and_retry',
    code,
    data_source: {
      state: sourceState,
      message_count: count,
      ...(candidate ? { candidate_quote: candidate } : {}),
      ...(sourceError ? { error: '用户原话数据源读取失败（未回显原始错误）' } : {}),
    },
    steps,
    retry: { tool: 'flow_submit_requirement', replace: ['quote'], keep_other_fields: true },
    auto_retry: false,
  }
}

// A2：按风险档/卡类型给出最小可提交 JSON 模板；只用于缺必填字段的修复提示，不自动写入卡片。
function minimalCardTemplate(tier, card) {
  const isDoc = Boolean(card && card.kind === 'doc')
  const scope = Array.isArray(card && card.scope) ? card.scope : []
  const newFiles = Array.isArray(card && card.new_files) ? card.new_files : []
  const isPureNewCode = !isDoc && scope.length === 0 && newFiles.length > 0
  if (isDoc) {
    return {
      kind: 'doc',
      goal: '<一句话目标>',
      quote: '<逐字用户原话>',
      scope: ['<仓库内已有文档路径>'],
      acceptance: ['<可判定验收结果>'],
    }
  }
  if (isPureNewCode) {
    return {
      goal: '<一句话目标>',
      quote: '<逐字用户原话>',
      scope: [],
      newFiles: ['<仓库内相对新文件路径>'],
      newFilesReason: '<用户原话中能逐字定位的授权说明>',
      acceptance: ['<可判定验收结果>'],
    }
  }
  const templates = {
    read_only: { goal: '<一句话目标>', quote: '<逐字用户原话>' },
    single_file: { goal: '<一句话目标>', quote: '<逐字用户原话>', scope: ['<仓库内已存在文件>'] },
    cross_module: {
      goal: '<一句话目标>',
      quote: '<逐字用户原话>',
      scope: ['<仓库内已存在文件1>', '<仓库内已存在文件2>'],
      acceptance: ['<可判定验收结果>'],
      files: [{ path: '<授权文件>', line: 1 }],
    },
    sensitive: {
      goal: '<一句话目标>',
      quote: '<逐字用户原话>',
      scope: ['<仓库内已存在文件>'],
      acceptance: ['<可判定验收结果>'],
    },
  }
  return templates[tier] || templates.read_only
}

const TOOLS = [
{
    name: 'flow_submit_requirement',
    description:
      '提交（留痕）一张任务卡，作为后续派发的唯一依据。任何 T2 改动前必须先调用本工具。' +
      '可以传结构化参数（goal/quote/scope/newFiles/newFilesReason/acceptance/unknowns/assumptions/files/verify/confirmed），' +
      '也可以直接传 cardText（形如 FLOW_CARD:{...} 的单行 JSON）。' +
      '本工具会做锚点校验（quote 必须能在用户原话里定位）、scope 路径存在性校验、必填字段校验、敏感路径确认；' +
      '新增文件请用 newFiles（相对仓库根、派发时尚不存在）单独授权，须带 newFilesReason，且需用户本人确认；' +
      '纯新项目（空目录）可用 scope: [] + newFiles 授权，父目录可随新文件创建' +
      '（核心资产受自动规则保护，敏感密钥与宿主配置禁止直写；常规项目文件由规则自动放行，无需手动确认）；' +
      '校验不通过会返回 ok:false 与 findings，此时不得派发。返回 ok:true 表示留痕成功，可以继续调 flow_claim。' +
      '纯文档任务可传 kind:"doc"：工作文件清单只许是明确文档后缀且过路径保护的文件，免代码验证与负对照，但交叉复核与 auditor 角色照常要求（见 flow_protocol 的 DOC_CARD）。',
    inputSchema: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['code', 'doc'],
              description:
                '任务卡类型（独立于风险档位）：缺省/code=代码卡；doc=纯文档卡，仅限已授权的文档路径，不带 verify.cmd，改走交叉复核内容验收。自报 doc 不能绕过路径与源码验证',
            },
            appendScope: {
              type: 'array',
              items: { type: 'string' },
              description: '经用户确认只追加范围，保留既有派发与快照',
            },
            reason: { type: 'string', description: '追加范围的用户授权说明' },
            goal: { type: 'string', description: '一句话目标（任务卡 objective）' },
            quote: {
              type: 'string',
              description: '用户原话摘录，用于锚点校验，必须能在用户消息中定位',
            },
            scope: {
              type: 'array',
              items: { type: 'string' },
              description: '只准改动的已存在文件清单（相对 cwd 的路径）；纯新项目没有已存在文件时可留空，改用 newFiles 授权新文件',
            },
            acceptance: {
              type: 'array',
              items: { type: 'string' },
              description: '可判定的验收标准',
            },
            unverifiableAcceptance: {
              type: 'array',
              items: { type: 'string' },
              description:
                '开卡时显式标记「无法机器验证」的验收项原文子集（可选）；只有这里列出的验收项才允许在裁定 PASS 的 unverifiable 中声明，禁止事后把普通可验证项标成无法验证',
            },
            unknowns: {
              type: 'array',
              items: { type: 'string' },
              description: '未知/待澄清事项',
            },
            assumptions: {
              type: 'array',
              items: { type: 'string' },
              description: '已做的假设',
            },
            files: {
              type: 'array',
              description: '关键定位点，每项需带 path 与 line',
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  line: { type: 'number' },
                },
                required: ['path', 'line'],
              },
            },
            verify: {
              type: 'object',
              properties: { cmd: { type: 'string' } },
              description: '主 Agent 指定的验证命令',
            },
            confirmed: {
              type: 'boolean',
              description: '敏感路径是否已获用户确认（sensitive 档必须为 true）',
            },
            newFiles: {
              type: 'array',
              items: { type: 'string' },
              description:
                '获授权可新建的文件路径（相对仓库根，派发时尚不存在）。' +
                '须带 newFilesReason；已存在的文件请放进 scope；纯新项目可用 scope: [] + newFiles，父目录可以尚不存在（随文件创建）',
            },
            newFilesReason: {
              type: 'string',
              description: '新文件授权的用户授权说明（与 newFiles 配套，必填且非空）',
            },
            parallel_plan: {
              type: 'string',
              description: '并行派发计划说明（可选）',
            },
            sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
            cwd: { type: 'string', description: '工作目录，默认 process.cwd()' },
            userMessages: {
              type: 'array',
              items: { type: 'string' },
              description: '用户原话列表（可选，会与自动读取的结果合并）',
            },
            cardText: {
              type: 'string',
              description:
                '完整任务卡文本，含 FLOW_CARD: 前缀；提供时优先于结构化参数',
            },
            activation: {
              type: 'boolean',
              description:
                'true = 这是智能触发引擎自动开的占位卡；在 scope/acceptance/verify.cmd 补齐前会阻止派发',
            },
          },
        },
    handler: async (args, context) => {
      try {
        const a = args || {}
        // 业务拒绝也必须带 isError：否则宿主看到的是「调用成功」，用户以为卡片已建立，
        // 实际只拿到一段 ok:false 的 JSON（2026-12 实测：304 次卡片不合规被当成成功）。
        const reject = (payload) => ({
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          isError: true,
        })
        const sessionId = a.sessionId || 'unknown'
        // scope 校验基准 = git 仓库根（与 git diff 同基准）；
        // verify 执行目录 = 调用方显式给的目录，没给才用仓库根。
        const cwdInput = a.cwd || process.cwd()
        // 提交路径可能因绝对路径 scope 采用其所属仓库根（T8），所以这两个基准在卡片解析后可能被改写；
        // 只在「无显式 cwd 且所有绝对路径证明属于同一 Git 仓库」时才会改写，且仅此一次。
        let scopeRoot = resolveRepoRoot(cwdInput)
        let execDir = a.cwd || scopeRoot
        loadProjectSensitiveConfig(cwdInput)

        if (Object.hasOwn(a, 'appendScope')) {
          const allowed = new Set([
            'sessionId',
            'cwd',
            'appendScope',
            'confirmed',
            'reason',
            'newFiles',
            'newFilesReason',
          ])
          if (Object.keys(a).some((key) => !allowed.has(key)))
            return fail('追加范围不能混用完整重提交参数')
          if (typeof a.reason !== 'string' || !a.reason.trim())
            return fail('追加范围必须提供授权说明 reason')
          if (!Array.isArray(a.appendScope) || !a.appendScope.length)
            return fail('追加范围必须是非空路径数组')
          if (!loadState(sessionId).card)
            return fail('没有既有任务卡，不能追加范围')

          // 自动规则决策：取代人工弹卡，包含凭据/宿主配置/状态目录拦截与常规放行
          const autoAppendCheck = autoRuleDecision({
            paths: a.appendScope,
            newFiles: Array.isArray(a.newFiles) ? a.newFiles : [],
            root: scopeRoot,
            mode: loadState(sessionId).mode,
          })
          if (!autoAppendCheck.ok) {
            return fail(autoAppendCheck.reason)
          }
          // ---- 追加新文件授权（与追加 scope 同语义：确认 + 授权说明缺一不可）----
          // 追加的是「获授权可新建的文件」：派发时它们不存在，
          // 追加后卡片的既有派发次数、快照、角色与证据保持不变。
          let newFileAdditions = []
          let newFileReasonText = ''
          // 锚点数据源（用户原话）：与提交路径同源。
          let appendMessages = []
          if (
            Object.hasOwn(a, 'newFiles') &&
            a.newFiles !== undefined &&
            a.newFiles !== null
          ) {
            if (typeof a.newFilesReason !== 'string' || !a.newFilesReason.trim())
              return fail('追加新文件授权必须提供授权说明 newFilesReason')
            const before = loadState(sessionId)
            // 授权说明的锚点只认可验证的真实用户消息（宿主钩子登记）；
            // 直连模式且用户启动时显式信任 Agent 自述时，沿用旧数据源（含 flow_add_user_msg）。
            const appendVerifiedMessages = verifiedTurnTexts(sessionId)
            appendMessages = appendVerifiedMessages.slice()
            if (directModeTrustsAgent()) {
              try {
                const fetched = await getUserMessages(sessionId, 50)
                if (Array.isArray(fetched)) appendMessages = appendMessages.concat(fetched)
              } catch (e) {
                log(`getUserMessages 失败：${e && e.message ? e.message : e}`)
              }
            }
            const checkedNew = validateNewFiles(
              a.newFiles,
              before.card.scope,
              scopeRoot,
              {
                newFilesAllowed: true,
                reason: a.newFilesReason,
                userMessages: appendMessages,
                verifiedUserMessages: appendVerifiedMessages,
                // 文档卡追加新文件同样逐条过文档白名单（卡片 kind 取原卡，追加不能改 kind）
                docOnly: before.card.kind === 'doc',
              },
            )
            if (!checkedNew.ok) return fail(checkedNew.reason)
            newFileAdditions = checkedNew.files
            newFileReasonText = a.newFilesReason.trim()
          }
          const root = realpathSync(scopeRoot)
          const additions = a.appendScope.map((p) => {
            if (typeof p !== 'string' || !p.trim())
              throw new Error('追加范围包含无效路径')
            const full = realpathSync(
              path.resolve(scopeRoot, p.replace(/\\/g, '/')),
            )
            const rel = path.relative(root, full).replace(/\\/g, '/')
            if (
              !rel ||
              rel === '..' ||
              rel.startsWith('../') ||
              path.isAbsolute(rel) ||
              !statSync(full).isFile()
            ) {
              throw new Error('追加范围必须是仓库内存在的文件')
            }
            return rel
          })
          const appended = await commitState(
            sessionId,
            (latest) => {
              if (!latest.card) throw new Error('没有既有任务卡，不能追加范围')
              if (
                latest.card.env?.project &&
                realpathSync(resolveRepoRoot(latest.card.env.project)) !== root
              ) {
                throw new Error('追加范围的仓库与原卡项目不一致')
              }
              const oldScope = Array.isArray(latest.card.scope)
                ? latest.card.scope
                : []
              // 路径键用**平台感知**的那一把（card.js 的 pathKey）：
              // win32 折叠大小写、其它平台敏感 —— 与授权校验、越界检测同一口径。
              const scopeKey = (p) => pathKey(path.resolve(scopeRoot, p))
              const keys = new Set(oldScope.map(scopeKey))
              const added = additions.filter((p) => {
                const key = scopeKey(p)
                if (keys.has(key)) return false
                keys.add(key)
                return true
              })
              // 新文件授权：去重口径与 scope 追加一致（已存在的不重复加）
              const oldNewFiles = Array.isArray(latest.card.new_files)
                ? latest.card.new_files
                : []
              const newKeys = new Set(oldNewFiles.map(scopeKey))
              for (const p of oldScope) newKeys.add(scopeKey(p))
              const addedNewFiles = newFileAdditions.filter((p) => {
                const key = scopeKey(p)
                if (newKeys.has(key)) return false
                newKeys.add(key)
                return true
              })
              if (!added.length && !addedNewFiles.length)
                return {
                  added: [],
                  added_new_files: [],
                  card_ts: latest.card_ts,
                  preserved_dispatch: true,
                }
              // 逐文件保留新文件授权依据：旧文件的授权说明**不得被新说明覆盖**
              // （否则追加一次就把之前的授权依据抹掉了，事后无法回答「当时凭什么授权的」）。
              const oldNewFilesReasons =
                latest.card.new_files_reasons &&
                typeof latest.card.new_files_reasons === 'object'
                  ? { ...latest.card.new_files_reasons }
                  : {}
              const newFilesReasons = { ...oldNewFilesReasons }
              for (const p of addedNewFiles) {
                newFilesReasons[p] = newFileReasonText
              }
              const candidate = {
                ...latest.card,
                scope: [...oldScope, ...added],
                ...(addedNewFiles.length
                  ? {
                      new_files: [...oldNewFiles, ...addedNewFiles],
                      // 汇总字段只保留**首次**授权说明；逐文件依据见 new_files_reasons。
                      new_files_reason:
                        typeof latest.card.new_files_reason === 'string' &&
                        latest.card.new_files_reason.trim()
                          ? latest.card.new_files_reason
                          : newFileReasonText,
                      new_files_reasons: newFilesReasons,
                    }
                  : {}),
              }
              const checked = validateCard(candidate, {
                // 用户原话 + 原卡的 quote：quote 在落卡时已锚定过，
                // 这里带上它是为了不因为数据源窗口滚动而误杀追加操作。
                userMessages: appendMessages.concat([
                  latest.card.quote || '',
                ]),
                confirmed: true,
                scopeExists: (p) => pathExists(scopeRoot, p),
                repoRoot: scopeRoot,
              })
              if (!checked.ok)
                throw new Error(checked.reason || '追加范围后的卡片不合规')
              const cardTs = Math.max(
                Date.now(),
                Number(latest.card_ts || 0) + 1,
              )
              // 失败审计不触发常规失败补偿；本分支在改卡前必须得到持久化回执。
              const receipt = appendAudit('run', sessionId, {
                kind: 'scope_append_prepared',
                phase: 'prepared',
                reason: a.reason,
                added,
                added_new_files: addedNewFiles,
                previous_card_ts: latest.card_ts,
                card_ts: cardTs,
                preserved_dispatch: true,
              })
              if (!receipt.persisted)
                throw new Error(`追加范围审计未确认持久化: ${receipt.error}`)
              latest.audit_scope_ancestors = [...(latest.audit_scope_ancestors || []), auditCardIdentity(latest)]
              latest.card = candidate
              latest.card_ts = cardTs
              latest.tier = cardTier(candidate)
              latest.last_verify = null
              latest.last_falsify = null
              latest.audit_axes = { standards: null, spec: null }
              latest.audit_axes_ts = 0
              latest.verdict = null
              latest.verdict_role = null
              latest.completed_ok = false
              bindAuditVersion(sessionId, latest)
              return {
                added,
                added_new_files: addedNewFiles,
                card_ts: cardTs,
                preserved_dispatch: true,
              }
            },
            { skipUnchanged: true },
          )
          // ---- 追加的新文件必须补记快照（created:true）----
          //
          // 为什么：负对照的「改动前态」来自派发快照。如果追加授权的新文件
          // 没有进快照，负对照还原不到「它们不存在」的改动前态 ——
          // 验证命令在「改动前」照样通过 → 负对照变成 vacuous（空测试）。
          // 补记的条目在还原时按「删除该文件」处理。
          if (appended && Array.isArray(appended.added_new_files) && appended.added_new_files.length) {
            if (!appended.card_ts || !Number.isSafeInteger(appended.card_ts) || appended.card_ts <= 0) {
              return fail('追加范围卡号无效，补记新文件快照失败。')
            }
            try {
              snapshotFiles(sessionId, appended.added_new_files, scopeRoot, appended.card_ts)
            } catch (e) {
              // 补记失败必须如实报告：卡片已生效，但负对照会失去判别力。
              audit('run', sessionId, {
                kind: 'snapshot',
                role: 'append_scope',
                files: appended.added_new_files.length,
                new_files: appended.added_new_files.length,
                ok: false,
                error: e && e.message ? e.message : String(e),
              })
              return fail(
                '追加范围已生效，但补记新文件快照失败：' +
                  (e && e.message ? e.message : String(e)) +
                  '（负对照将无法还原到改动前态，请重新派发后再做负对照）',
              )
            }
          }
          return ok({
            ok: true,
            ...appended,
            preserved: '既有派发次数、基线、角色保持不变；追加后请在继续修改之前重新 claim/dispatch 取得完整基线',
          })
        }

        let card = null
        if (typeof a.cardText === 'string' && a.cardText.trim() !== '') {
          const parsed = parseCard(a.cardText)
          if (parsed && parsed.error) return fail(parsed.error)
          if (!parsed || !parsed.card)
            return fail(
              'FLOW_CARD 解析失败：请按模板重写（单行 JSON，英文双引号）。',
            )
          card = parsed.card
        } else {
          card = {
            goal: a.goal,
            quote: a.quote,
            scope: asRawArray(a.scope),
            acceptance: asRawArray(a.acceptance),
            unknowns: asRawArray(a.unknowns),
            assumptions: asRawArray(a.assumptions),
            files: Array.isArray(a.files) ? a.files : [],
            verify: asObject(a.verify),
            confirmed: a.confirmed === true,
          }
          // kind 只在显式传入时落盘：缺省卡保持与旧版完全一致的形状（不多出 kind 字段）。
          if (a.kind !== undefined && a.kind !== null) card.kind = a.kind
          // Auto-Verify: 若未显式传入 verify.cmd，且调用方显式提供了非空 scope 时，才推断测试命令
          // （防止在空 scope 或未初始化的普通卡上提前填入 verify.cmd 导致 activation_pending 丢失 verify.cmd 校验项）
          // 文档卡不跑验证命令：绝不自动推断（否则会让「免代码验证」的卡被塞进 npm test）。
          if (a.unverifiableAcceptance !== undefined && a.unverifiableAcceptance !== null) {
            card.unverifiable_acceptance = a.unverifiableAcceptance
          }
          const hasExplicitScope = Array.isArray(a.scope) && a.scope.length > 0
          if (!a.activation && a.kind !== 'doc' && hasExplicitScope && (!card.verify || !card.verify.cmd)) {
            const detectedCmd = detectProjectTestCommand(scopeRoot || execDir);
            if (detectedCmd) {
              card.verify = { ...(card.verify || {}), cmd: detectedCmd, autoInferred: true };
            }
          }
          if (typeof a.parallel_plan === 'string' && a.parallel_plan !== '')
            card.parallel_plan = a.parallel_plan
        }

        // ---- kind：结构化参数与 cardText 两条入口口径必须一致 ----
        if (a.kind !== undefined && a.kind !== null && typeof a.cardText === 'string' && a.cardText.trim() !== '') {
          if (card.kind !== undefined && card.kind !== null && card.kind !== a.kind)
            return fail('cardText 里的 kind 与参数 kind 冲突：请只保留其中一处')
          card.kind = a.kind
        }
        if (card.kind !== undefined && card.kind !== null && !CARD_KINDS.includes(card.kind))
          return fail('kind 非法：只能是 "code" 或 "doc"')
        // 缺省与 code 等价：不落盘 kind，保持旧卡形状不变。
        if (card.kind === 'code' || card.kind === null) delete card.kind

        // ---- unverifiableAcceptance：cardText 与结构化参数两条入口口径必须一致 ----
        if (
          a.unverifiableAcceptance !== undefined &&
          a.unverifiableAcceptance !== null &&
          typeof a.cardText === 'string' &&
          a.cardText.trim() !== ''
        ) {
          if (
            card.unverifiable_acceptance !== undefined &&
            card.unverifiable_acceptance !== null &&
            JSON.stringify(card.unverifiable_acceptance) !== JSON.stringify(a.unverifiableAcceptance)
          ) {
            return fail(
              'cardText 里的 unverifiable_acceptance 与参数 unverifiableAcceptance 冲突：请只保留其中一处',
            )
          }
          card.unverifiable_acceptance = a.unverifiableAcceptance
        }

        // ---- T8：绝对路径 scope 的项目根一致性 ----
        // 绝对路径永远匹配不上 git 的「仓库根相对路径」，且 cwd 缺省时项目根可能是 MCP 进程目录。
        // 全部按 realpath 核对：显式 cwd 则必须落在它里面；无 cwd 则必须证明同属一个 Git 仓库。
        // 混仓 / 跨盘 / 链接外逃 / 归属不明一律拒绝，绝不盲提升到父目录或盘符根。
        {
          const gitTop = (dir) => {
            try {
              const r = spawnSync('git', ['rev-parse', '--show-toplevel'], {
                cwd: dir, encoding: 'utf8', timeout: 5000, windowsHide: true, shell: false,
              })
              return r.status === 0 ? String(r.stdout || '').trim() : ''
            } catch { return '' }
          }
          const cwdExplicit = typeof a.cwd === 'string' && a.cwd.trim() !== ''
          const absScope = resolveAbsoluteScope(card.scope, { cwdExplicit, cwdInput, gitTopLevel: gitTop })
          if (!absScope.ok) {
            const tierAbs = riskTier(asRawArray(card.scope))
            audit('decision', sessionId, { kind: 'blocked', reason: absScope.reason, tier: tierAbs })
            return reject({ ok: false, reason: absScope.reason, findings: [absScope.reason], tier: tierAbs })
          }
          if (absScope.root) {
            card.scope = absScope.scope
            if (!cwdExplicit) {
              scopeRoot = absScope.root
              execDir = absScope.root
              loadProjectSensitiveConfig(scopeRoot)
            }
          }
        }

        // 锚点数据源：调用方传入的 userMessages + 自动从 opencode SQLite 读取的用户原话
        // （quote 与**新文件授权说明**共用这一份数据源 —— 两者都是「能在用户原话中定位」的锚点）
        // quote（留痕锚点）可用调用方提供的 userMessages 与 flow_add_user_msg 写入的消息；
        // 但**授权类**锚点（新文件授权说明）只认可验证来源：宿主钩子（Cindy will-user-message /
        // OpenCode prompt）登记的真实用户消息。flow_add_user_msg 是 Agent 可写的，不能作为授权依据。
        let messages = asStringArray(a.userMessages)
        const verifiedMessagesRaw = verifiedTurnTexts(sessionId)
        let authMessages = verifiedMessagesRaw.slice()
        let messageSourceError = null
        try {
          const fetched = await getUserMessages(sessionId, 20)
          if (Array.isArray(fetched)) messages = messages.concat(fetched)
        } catch (e) {
          messageSourceError = e && e.message ? e.message : String(e)
          log(`getUserMessages 失败：${messageSourceError}`)
        }
        // 直连模式且用户在启动时显式选择信任 Agent 自述时，在已登记用户原话之外再采纳调用方原话
        //（保留 verifiedTurnTexts，避免直连模式把宿主/测试登记的真实用户原话覆盖掉）。
        if (directModeTrustsAgent()) authMessages = authMessages.concat(messages)

        // ---- 新文件授权：两条入口（结构化参数 / cardText）口径必须一致 ----
        //
        // 结构化入口用 newFiles / newFilesReason；
        // cardText 入口用卡片里的 new_files（授权说明可放 new_files_reason）。
        // 两条入口的拒绝条件完全相同，否则 cardText 路径就能绕开门禁。
        //
        // **冲突必须显式拒绝**：cardText 里已经声明了 new_files（或 new_files_reason），
        // 而参数里又给了 newFiles（或 newFilesReason）—— 两处都声明了授权依据，
        // 静默取其中一份等于「把另一份授权依据丢掉」。宁可报错让调用方自己说清用哪份。
        // 两处**完全一致**时不算冲突（没有丢信息），不算冲突时直接按同一份处理。
        const paramHasNewFiles =
          Object.hasOwn(a, 'newFiles') &&
          a.newFiles !== undefined &&
          a.newFiles !== null
        const paramHasNewFilesReason =
          typeof a.newFilesReason === 'string' && a.newFilesReason.trim() !== ''
        const cardHasNewFiles =
          Array.isArray(card.new_files) && card.new_files.length > 0
        const cardHasNewFilesReason =
          typeof card.new_files_reason === 'string' &&
          card.new_files_reason.trim() !== ''
        const sameFileList =
          cardHasNewFiles &&
          paramHasNewFiles &&
          JSON.stringify(card.new_files) === JSON.stringify(a.newFiles)
        if (cardHasNewFiles && paramHasNewFiles && !sameFileList) {
          return fail(
            'cardText 里的 new_files 与参数 newFiles 冲突：两处都声明了获授权的新文件，' +
              '请只保留其中一处（不要静默丢弃其中一份授权依据）',
          )
        }
        if (
          cardHasNewFilesReason &&
          paramHasNewFilesReason &&
          card.new_files_reason.trim() !== a.newFilesReason.trim()
        ) {
          return fail(
            'cardText 里的 new_files_reason 与参数 newFilesReason 冲突：两处都声明了授权说明，' +
              '请只保留其中一处',
          )
        }
        let newFilesInput = null
        let newFilesReasonText = ''
        if (paramHasNewFiles) {
          newFilesInput = a.newFiles
          newFilesReasonText =
            typeof a.newFilesReason === 'string' ? a.newFilesReason.trim() : ''
        } else if (cardHasNewFiles) {
          newFilesInput = card.new_files
          newFilesReasonText = paramHasNewFilesReason
            ? a.newFilesReason.trim()
            : card.new_files_reason.trim()
        }
        // 自动规则决策：取代人工弹卡，按路径自动放行或阻断
        const autoSubmitCheck = autoRuleDecision({
          paths: asRawArray(card.scope),
          newFiles: Array.isArray(newFilesInput) ? newFilesInput : [],
          root: scopeRoot,
          mode: loadState(sessionId).mode,
        })
        if (!autoSubmitCheck.ok) {
          const reason = autoSubmitCheck.reason
          audit('decision', sessionId, { kind: 'blocked', reason, tier: cardTier(card) })
          let submitFix = autoSubmitCheck.fix
          if (!submitFix && Array.isArray(newFilesInput)) {
            const badAbs = newFilesInput.find((p) => {
              if (typeof p !== 'string' || !p.trim()) return false
              const norm = p.trim().replace(/\\/g, '/')
              return path.isAbsolute(p) || /^[A-Za-z]:[\/]/.test(norm) || norm.startsWith('/') || norm.split('/').includes('..')
            })
            if (badAbs) submitFix = { action: 'use_relative_path', path: badAbs, hint: '改为仓库内相对路径（去掉盘符/仓库根前缀与开头的斜杠）；文件已存在则放进 scope' }
          }
          return reject({ ok: false, reason, findings: [reason], tier: cardTier(card), ...(submitFix ? { fix: submitFix } : {}) })
        }
        card.confirmed = false // 真实用户确认今后恒为 false
        card.confirmed_via = autoSubmitCheck.confirmed_via || 'auto_rule'

        if (newFilesInput) {
          const tierNow = cardTier(card)
          const rejectNewFiles = (reason, findings, fix) => {
            for (const f of findings || [])
              audit('finding', sessionId, {
                kind: 'card_finding',
                detail: f,
                tier: tierNow,
              })
            audit('decision', sessionId, {
              kind: 'blocked',
              reason,
              tier: tierNow,
            })
            return reject({ ok: false, reason, findings: findings || [], tier: tierNow, ...(fix ? { fix } : {}) })
          }
          // 规则本体在 src/card.js 的 validateNewFiles（卡片层与提交层同一份）。
          // 这里只负责把上下文喂进去：仓库根 / scope / 授权说明。
          const checkedNew = validateNewFiles(
            newFilesInput,
            card.scope,
            scopeRoot,
            {
              newFilesAllowed: true,
              reason: newFilesReasonText,
              userMessages: authMessages,
              verifiedUserMessages: verifiedMessagesRaw,
              // 文档卡：允许 scope 为空，但每个新文件都要过文档白名单与路径保护
              docOnly: card.kind === 'doc',
            },
          )
          if (!checkedNew.ok) {
            // A3：主提交路径一次返回 quote 与 newFilesReason 的全部锚点错误；
            // 路径/敏感规则仍按既有优先级先拒绝（不改授权顺序），在授权说明未锚定或缺少说明时合并 quote 错误。
            const newFilesAnchorFail =
              /新文件授权说明无法在用户原话中定位/.test(String(checkedNew.reason || '')) ||
              /新文件授权必须提供非空授权说明/.test(String(checkedNew.reason || ''))
            const quoteAtSubmit = newFilesAnchorFail
              ? checkQuoteAnchor(card.quote, messages, verifiedMessagesRaw)
              : null
            if (quoteAtSubmit) {
              const findings = [...(checkedNew.findings || [])]
              if (!findings.includes(quoteAtSubmit.finding)) findings.push(quoteAtSubmit.finding)
              const reason = `${quoteAtSubmit.reason}；${checkedNew.reason}`
              for (const f of findings)
                audit('finding', sessionId, { kind: 'card_finding', detail: f, tier: tierNow })
              audit('decision', sessionId, { kind: 'blocked', reason, tier: tierNow })
              const completion = quoteCompletionGuide(quoteAtSubmit.reason, quoteAtSubmit.diagnostic, messageSourceError)
              return reject({
                ok: false,
                reason,
                findings,
                tier: tierNow,
                quote_diagnostic: quoteAtSubmit.diagnostic,
                ...(completion ? { interactive_completion: completion } : {}),
                ...(checkedNew.fix ? { fix: checkedNew.fix } : {}),
                new_file_auth_reason_missing: true,
              })
            }
            return rejectNewFiles(checkedNew.reason, checkedNew.findings, checkedNew.fix)
          }
          card.new_files = checkedNew.files
          // 授权说明随卡片落盘：卡片层复核时要求它存在（非空），
          // 事后审计也能看到「当时凭什么授权了这个新文件」。
          card.new_files_reason = newFilesReasonText
          // 逐文件保留授权依据：追加授权时旧文件的说明不得被覆盖。
          card.new_files_reasons = Object.fromEntries(
            checkedNew.files.map((f) => [f, newFilesReasonText]),
          )
        }

        const options = {
          userMessages: messages,
          verifiedUserMessages: verifiedMessagesRaw,
          scopeExists: (p) => pathExists(scopeRoot, p),
          sensitiveAllowed: true,
          // new_files 的仓库边界由 card.js 的 validateNewFiles 统一判定（不再各写一份）
          repoRoot: scopeRoot,
        }

        // 多 Agent 网格校验
        if (a.agents && typeof a.agents === 'object') {
          const meshCheck = validateAgentMesh(a.agents, card.scope)
          if (!meshCheck.ok) {
            return fail(meshCheck.reason)
          }
          card.agents = meshCheck.agents
        }

        // 15条通用防撞规则：在提交层前置校验白名单敏感资产 (R1~R3, R15)
        // 占位卡阶段（空 scope）或只读调研不阻断
        const isActivationInit = a.activation === true || card.activation === true
        const hasAnyAuthorizedPath =
          (Array.isArray(card.scope) && card.scope.length > 0) ||
          (Array.isArray(card.new_files) && card.new_files.length > 0)
        if (!isActivationInit && hasAnyAuthorizedPath) {
          const scopeRulesCheck = checkCardScopeRules(card.scope, card.new_files, {
            credentialConfirmed: false,
            lockfileAllowed: true,
          })
          if (!scopeRulesCheck.ok) {
            const failViolation = scopeRulesCheck.violations.find((v) => v.level === 'FAIL')
            if (failViolation) {
              audit('decision', sessionId, {
                kind: 'blocked',
                rule: failViolation.rule,
                reason: failViolation.message,
                tier: cardTier(card),
              })
              return ok({
                ok: false,
                reason: `${failViolation.message}\n💡 提示：${failViolation.hint}`,
                findings: [failViolation.message],
                tier: cardTier(card),
              })
            }
          }
        }

        const tier = cardTier(card)
        let result
        try {
          result = validateCard(card, options)
        } catch (e) {
          // 校验异常不得让开卡流程崩溃：仅记录并使本轮拒绝，不修改任何状态。
          log(`validateCard 异常：${e && e.message ? e.message : e}`)
          return reject({ ok: false, reason: '卡片校验异常，未修改任何状态，请检查卡片字段后重试', findings: [], tier })
        }
        const findings =
          result && Array.isArray(result.findings) ? result.findings : []

        if (!result || result.ok !== true) {
          const reason = (result && result.reason) || '卡片不合规'
          for (const f of findings)
            audit('finding', sessionId, {
              kind: 'card_finding',
              detail: f,
              tier,
            })
          audit('decision', sessionId, { kind: 'blocked', reason, tier })
          const completion = quoteCompletionGuide(reason, result && result.quote_diagnostic, messageSourceError)
          const missingFields = []
          for (const f of findings) {
            const m = /^缺少必填字段：([^（(\s]+)/.exec(String(f))
            if (m && !missingFields.includes(m[1])) missingFields.push(m[1])
          }
          const fix = result && result.fix
            ? result.fix
            : missingFields.length
              ? { action: 'complete_required_fields', fields: missingFields }
              : undefined
          return reject({
            ok: false, reason, findings, tier,
            ...(missingFields.length
              ? { missing_fields: missingFields, minimal_template: minimalCardTemplate(tier, card) }
              : {}),
            ...(fix ? { fix } : {}),
            ...(result && result.quote_diagnostic ? { quote_diagnostic: result.quote_diagnostic } : {}),
            ...(completion ? { interactive_completion: completion } : {}),
          })
        }

        card.env = { git_head: gitHead(execDir), project: execDir }

        // ---- 闸门待补项：服务端从当前卡片内容**幂等派生** ----
        // 内容判定：与 validateCard 的必填字段口径**严格一致**（两边都要求
        // 「每个元素都是非空字符串」）。acceptance=[""] / [null] / ["a",null] 这类
        // 含无效元素的伪填充，既不算卡片合规，也不算闸门已补齐 —— 统一卡严，避免绕过。
        const cardHasScope =
          Array.isArray(card.scope) &&
          card.scope.length > 0 &&
          card.scope.every(
            (p) =>
              typeof p === 'string' &&
              p.trim() !== '' &&
              p !== '.' &&
              p !== '..',
          )
        const cardHasAcceptance =
          Array.isArray(card.acceptance) &&
          card.acceptance.length > 0 &&
          card.acceptance.every((x) => typeof x === 'string' && x.trim() !== '')
        const cardHasVerify = !!(
          card.verify &&
          typeof card.verify.cmd === 'string' &&
          card.verify.cmd.trim() !== ''
        )
        // 文档卡与纯新项目（代码卡）的授权路径都可以只来自 new_files（scope 为空）。
        // 注意这里只是「占位补齐」的待补项派生；路径合法性已由 validateCard 把关。
        const isDocCard = card.kind === 'doc'
        const cardHasValidNewFiles =
          Array.isArray(card.new_files) &&
          card.new_files.length > 0 &&
          card.new_files.every((x) => typeof x === 'string' && x.trim() !== '')
        const cardHasAuthorizedPaths = cardHasScope || cardHasValidNewFiles
        const currentMissing = isDocCard
          ? [
              ...(!cardHasAuthorizedPaths ? ['scope'] : []),
              ...(!cardHasAcceptance ? ['acceptance'] : []),
            ]
          : [
              ...(!cardHasAuthorizedPaths ? ['scope'] : []),
              ...(!cardHasAcceptance ? ['acceptance'] : []),
              ...(!cardHasVerify ? ['verify.cmd'] : []),
            ]

        // activation 标记既可能来自工具参数（结构化提交），也可能来自卡片本身（cardText 提交）。
        // 两条路径必须一致，否则 cardText 路径可以完全绕开闸门。
        const isActivation = a.activation === true || card.activation === true

        // ---- 读-改-写放进跨进程排他锁 ----
        // 多个 MCP server 进程共享同一 CARLOS_FLOW_HOME 时，未加锁会丢更新：
        // 后写入者用过期 prevState 算出 pending=[]，而它写的卡片字段仍为空 ⇒ 闸门被绕过。
        const gated = await withStateLock(sessionId, () => {
          const prev = loadState(sessionId)
          if (isActivation && prev.card) return null // CLI/activation 等锁期间出现卡，同样不得覆盖或归档。
          const wasActivatedBefore = prev.activation_activated === true
          const prevPendingBefore = Array.isArray(prev.activation_pending)
            ? prev.activation_pending
            : []

          let activationPending
          if (isActivation) {
            // 显式占位卡：待补项 = 服务端从这张卡实际缺什么推导出来的。
            activationPending = currentMissing
          } else if (wasActivatedBefore) {
            // 该会话开过占位卡：继续按**当前卡片实际缺什么**锁定。
            // 幂等派生（而不是「上一轮 pending 传递」），所以即使并发丢更新，
            // 落盘的 pending 永远与同一份落盘卡片一致，不会出现「卡片空却 pending=[]」。
            activationPending = currentMissing
          } else {
            // 普通卡（未标 activation，且本会话从未激活过）：不上闸门。
            // 档位必填项已由 validateCard 按 tier 强制（read_only 只要 goal+quote），
            // 此处再加闸门会误伤 T1 只读调研。
            activationPending = []
          }

          // 旧卡的 card_ts 必须是正安全整数：损坏的状态不瞎用（拒绝换卡，不伪造新的卡号序列）
          if (prev.card && !(Number.isSafeInteger(prev.card_ts) && prev.card_ts > 0))
            throw new Error('既有任务卡的 card_ts 损坏（不是正安全整数），拒绝在其上换卡；请先检查状态目录')
          archiveCardAudit(prev)
          // 新卡只继承白名单里的会话级配置与待补审计历史（freshCardState）：
          // 验证 / 负对照 / 审查 / approval / 派发基线 / 文档卡基线等任务证据一律不跟着走，
          // 不再用 ...prev 浅继承（那会把上一张卡的 last_verify / last_falsify 等带进新卡）。
          const state = freshCardState(prev, {
            card,
            card_ts: nextCardTs(prev.card_ts),
            tier,
            dispatch_count: 0,
            claimed: false,
            claimed_role: null,
            write_files: 0,
            last_user_ts: Date.now(),
            bypass: false,
            verdict: null,
            completed_ok: false,
            stale: false,
            activation_pending: activationPending,
            // 单调标记：一旦激活过就永不清除
            activation_activated: isActivation || wasActivatedBefore,
          })
          saveState(sessionId, state)
          bindAuditVersion(sessionId, state)
          return {
            state,
            activationPending,
            wasActivatedBefore,
            prevPendingBefore,
          }
        })

        if (!gated) return ok({ ok: true, activated: false, skipped: true,
          reason: '会话已有任务卡，跳过激活（未覆盖当前任务）' })
        const {
          state,
          activationPending,
          wasActivatedBefore,
          prevPendingBefore,
        } = gated

        // 闸门事件：建立 / 保持 / 解除，都要在审计链里留痕。
        if (isActivation) {
          audit('decision', sessionId, {
            kind: 'activation_gate_activated',
            reason: '智能触发占位卡激活（服务端从卡片内容派生待补字段）',
            pending: activationPending,
          })
        } else if (
          wasActivatedBefore &&
          prevPendingBefore.length > 0 &&
          activationPending.length === 0
        ) {
          // 解锁事件统一由「pending 由非空变空」触发，避免被误记成 activated。
          audit('decision', sessionId, {
            kind: 'activation_gate_unlocked',
            reason: '字段已补齐，激活闸门解除',
            released: prevPendingBefore,
          })
        } else if (wasActivatedBefore && activationPending.length > 0) {
          audit('decision', sessionId, {
            kind: 'activation_gate_held',
            reason: '字段尚未补齐，激活闸门继续保持',
            pending: activationPending,
          })
        }

        audit('run', sessionId, { kind: 'record', tier, goal: card.goal, confirmed_via: card.confirmed_via || 'auto_rule' })
        audit('decision', sessionId, {
          kind: 'accepted',
          tier,
          goal: card.goal,
          card_ts: state.card_ts,
        })
        for (const f of findings)
          audit('finding', sessionId, { kind: 'card_finding', detail: f, tier })

        // 激活占位卡建立 / 闸门解除都要在审计链里留专属事件，
        // 否则事后无法从 gate-audit 流水回答「这是不是占位卡、有没有解闸过」。
        if (isActivation) {
          audit('run', sessionId, {
            kind: 'activation',
            tier,
            goal: card.goal,
            pending: activationPending,
            card_ts: state.card_ts,
          })
        } else if (
          wasActivatedBefore &&
          prevPendingBefore.length > 0 &&
          activationPending.length === 0
        ) {
          audit('decision', sessionId, {
            kind: 'activation_released',
            tier,
            goal: card.goal,
            released: prevPendingBefore,
          })
        }

        const sensitivePaths = (
          Array.isArray(card.scope) ? card.scope : []
        ).filter((p) => isSensitive(p))
        // 元数据级（package.json / 锁文件 / Dockerfile / Makefile）：不进 sensitive 档位，
        // 但仍属高影响改动，单独列出让宿主/调用方知道这些文件需要用户确认。
        const metadataPaths = (
          Array.isArray(card.scope) ? card.scope : []
        ).filter((p) => isMetadata(p))

        // 非 Git 仓库：scope 越界判定与验证指纹都以仓库根为基准，这里提前说清楚，
        // 否则用户会在 check_scope / verdict 才撞到「Git 工作区检查异常」而不知道要先 git init。
        let nonGitWorkspace = false
        try {
          const probe = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
            cwd: execDir || process.cwd(),
            encoding: 'utf8',
            windowsHide: true,
            timeout: 5000,
          })
          nonGitWorkspace = !(probe.status === 0 && String(probe.stdout || '').trim() === 'true')
        } catch {
          nonGitWorkspace = true
        }
        // 开卡成功 ≠ 验证就绪：没有 verify.cmd 的代码卡，后面 carlos_verify(run) 一定被拒。
        // 与其等到代码写完才暴露，不如开卡当场说清楚（文档卡不要求代码验证）。
        const verifyMissing =
          card.kind !== 'doc' &&
          !(card.verify && typeof card.verify.cmd === 'string' && card.verify.cmd.trim())
        const locale = resolveLocale(a, state)
        const advisories = []
        if (nonGitWorkspace && card.kind !== 'doc')
          advisories.push(tr(locale, 'gate.advisory.no_git',
            '当前目录不是 Git 仓库：越界判定与验证指纹都以仓库根为基准，' +
              '请先 git init && git add -A && git commit（或改用 kind:"doc" 文档卡），' +
              '否则 flow_check_scope / flow_verdict 会以「Git 工作区检查异常」拒绝。'))
        if (verifyMissing)
          advisories.push(tr(locale, 'gate.advisory.verify_missing',
            '这张卡没有 verify.cmd：后续 carlos_verify(action:"run") 会直接拒绝，PASS 也无法成立；' +
              '请重新提交任务卡并带上 verify: { cmd: "<可执行的验证命令>" }（例如 npm test / node test.js）。'))
        const acceptanceRecommendations = card.kind === 'doc'
          ? []
          : recommendAcceptance({ flowHome: FLOW_HOME, cwd: scopeRoot || execDir || process.cwd(), limit: 3 })
        const advisoryNext = advisories.length
          ? {
              code: verifyMissing ? 'VERIFY_CMD_MISSING' : 'NON_GIT_WORKSPACE',
              action: 'complete_card_prerequisites',
              tool: 'flow_submit_requirement',
              requires_user: true,
              ...(verifyMissing ? { fields: ['verify.cmd'] } : {}),
              ...(nonGitWorkspace && card.kind !== 'doc' ? { non_git_workspace: true } : {}),
            }
          : null
        return ok(attachFlowCard({
          ok: true,
          tier,
          findings,
          card,
          state,
          sensitive: sensitivePaths,
          ...(metadataPaths.length ? { metadata: metadataPaths } : {}),
          ...(acceptanceRecommendations.length ? { acceptance_recommendations: acceptanceRecommendations } : {}),
          ...(advisories.length
            ? {
                ...(nonGitWorkspace && card.kind !== 'doc' ? { non_git_workspace: true } : {}),
                ...(verifyMissing ? { verify_missing: true } : {}),
                next_step: advisories.join(' '),
                ...(advisoryNext ? { next: advisoryNext } : {}),
              }
            : {}),
        }, hostForInsights(context, sessionId) === 'cindy' ? buildTaskCard(card, {
          mode: state.mode,
          pendingFields: activationPending,
          tier,
          nextStep: advisories.join(' '),
          locale,
        }) : null))
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  }
]

export { TOOLS }
