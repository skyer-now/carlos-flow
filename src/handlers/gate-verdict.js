// gate 领域：flow_verdict（从 gate.js 拆出，行为不变）。
// gate 领域：真实工具实现与原始契约。
import {
  pendingAuditEntries,
  storeAuditEntries,
  isRetryableVerdict,
  audit,
  preflightAuditEvent,
  preflightAuditInput,
  auditRequests,
  readAuditState,
  ok,
  fail as baseFail,
  guideError,
  resolveRepoRoot,
  readManifest,
  dispatchDirInsideProject,
  cardVerifyCmd,
  fingerprintKind,
  fingerprintFailed,
  fingerprintError,
  collectAxisWarnings,
  introducedChanges,
  readHardDenyFalsifyInvalidation,
  readFalsifyInvalidationFailure,
  spawnSync,
  readFileSync,
  statSync,
  checkGitDiffRules,
  generateQASheet,
  observeDocAcceptance,
  loadState,
  saveState,
  isStale,
  withStateLock,
  workspaceFingerprintAsync,
  enforceScope,
  formatError,
  path,
  issueStaleOffer,
  attachNext,
  nextForMessage,
  nextForScene,
  FLOW_HOME,
} from './shared.js'
import { autoRuleDecision } from '../judge/rule-verdict.js'
import { isTestLikePath } from '../rules.js'
import { requestDigest, userAuthorized, takeGrant, verifiedTurnTexts, directModeTrustsAgent } from '../user-grants.js'
import { attachConfirmRequest, isConfirmRelated } from './user-auth.js'
import { loadProjectSensitiveConfig } from '../protocol.js'
import { normalizeUnverifiable } from '../unverifiable.js'
import { attachInsightFailure, hostForInsights } from '../insights-runtime.js'
// 文档卡（kind:'doc'）与绝对路径 scope 的项目根一致性（T7/T8）：规则本体在 card.js，唯一一份。
import {
  CARD_KINDS,
  cardTier,
  validateDocCardPaths,
  resolveAbsoluteScope,
  captureDocBaseline,
  verifyDocBaseline,
  docContentTokens,
} from '../card.js'
import { staleCardMessage } from './gate-helpers.js'
import { postVerdictSideEffects, buildVerdictResponse } from './gate-verdict-tail.js'
import { recordAcceptedCard } from '../acceptance-map.js'

const TOOLS = [
{
    name: 'flow_verdict',
    description:
      '记录 auditor 的裁定结果（PASS / DIRECTION / LOCAL）。只有 PASS 会把 completed_ok 置为 true。' +
      'DIRECTION 表示方向对但需返工，LOCAL 表示问题局限在局部。在向用户汇报完成前必须先落裁定，否则视为未复核。' +
      '【交叉复核门禁】记 PASS 前必须先 flow_audit_axes 派发 Standards/Spec 两轴、由 subagent 取证后 flow_audit_submit 提交两轴结论；任一轴 FAIL 会被拒，WARN 不硬拦。',
    inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
            verdict: {
              type: 'string',
              enum: ['PASS', 'DIRECTION', 'LOCAL'],
              description: '裁定结果',
            },
            notes: { type: 'string', description: '裁定说明/证据摘要' },
            role: { type: 'string', description: '记录裁定者角色（通常 auditor）' },
            cwd: { type: 'string', description: '工作目录，默认 process.cwd()' },
            unverifiable: {
              type: 'array',
              description:
                '仅 PASS 可用：逐项声明「验收项无法机器验证」，必须写原因，item 必须是卡上验收项原文且开卡时已在 unverifiableAcceptance 中显式标记（最多 20 项）。' +
                '声明不会放宽任何门禁（验证 / 负对照 / 交叉复核照旧必须齐备），只做如实记账并出现在交付单里。',
              items: {
                type: 'object',
                properties: {
                  item: { type: 'string', description: '卡上 acceptance 里的原文' },
                  reason: { type: 'string', description: '为什么无法机器验证（如需要真机/人工判断）' },
                },
                required: ['item', 'reason'],
              },
            },
          },
        },
    handler: async (args, context, runtime) => {
      let insightState
      const sessionId = args?.sessionId || 'unknown'
      const insightOptions = {}
      const fail = (message) => {
        const res = attachInsightFailure(baseFail(message), insightState, { sessionId, host: hostForInsights(context, sessionId), insightOptions })
        const msg = message && typeof message === 'object' ? message.message : message
        return attachNext(res, nextForMessage(typeof msg === 'string' ? msg : ''))
      }
      try {
        const a = args || {}
        // 必须早于失效旧完成/负对照等任何业务写；超长 notes 不能留下半次裁定。
        preflightAuditInput(a)
        preflightAuditEvent('resolution', a.sessionId || 'unknown', {
          kind: 'verdict', verdict: a.verdict, notes: a.notes, role: a.role,
          card_ts: Number.MAX_SAFE_INTEGER,
        })
        const state = readAuditState(sessionId)
        insightState = state
        const judgedSnapshot = JSON.stringify(state)

        // 裁定闸门的分组与顺序与 docs/TOOL_CONTRACTS.md 第 1.2 节严格一致：
        //   【无条件 2 组】1 有卡 · 2 占位卡已补齐
        //   【仅 PASS 7 组】3 派发过 · 4 验证有效 · 5 验证未过期 · 6 无越界
        //                 · 7 role=auditor · 8 负对照 · 9 交叉复核齐且无 FAIL
        // 顺序不可调换：先证实验证有效（4/5）→ 再证改动合规（6/7）→ 再证测试有判别力（8）
        // → 再证审查到位（9）。错位会让「未验证」被「交叉复核未齐」掩盖，调用方拿到不可操作的下一步。
        // 另有 8e「既有负对照结论可作废」：它是**前置否决闸**（先于 3~9 求值）——
        // 标记存在就意味着旧结论不可信，任何 PASS 都不该落；先说它是因为
        // 它给出的下一步最具体（先修状态存储，再重做负对照）。
        if (!state.card)
          return fail(guideError(state, '没有留痕，无法记录裁定。'))

        const verdict = a.verdict

        // 「无法机器验证」的声明先校验：它只做如实记账，不放宽任何门禁；
        // 但一旦声明不合规（凭空造项 / 没有原因 / 拿去顶替失败项），必须当场拒绝。
        let unverifiableList = null
        try {
          unverifiableList = normalizeUnverifiable(a.unverifiable, state.card.acceptance, state.card.unverifiable_acceptance)
        } catch (e) {
          return fail(`unverifiable 声明不合规：${e && e.message ? e.message : String(e)}`)
        }
        if (unverifiableList && verdict !== 'PASS') {
          return fail('unverifiable 只能随 PASS 裁定声明：非 PASS 的裁定不需要标注无法验证项。')
        }

        // 文档卡 PASS：kind:'doc' 只是卡上的自报，是否真的免代码验证下面还要重新证明
        // （路径复核 / 增量改动 / 审计证据）；证明不了就拒绝，绝不回退成「免验证放行」。
        const docCardPass = verdict === 'PASS' && state.card.kind === 'doc'
        // 文档卡 PASS 的验收摘要：与 completed_ok 分开表达「代码检查不适用」与「内容验收证据」，
        // 不伪造 verify_passed（verify / falsify 并没有跑）。写入动态 state 字段 doc_acceptance，
        // 供状态投影（shared.verifyState / ui 向导）按文档卡展示；非文档卡 / 非 PASS 时清除。
        let docAcceptance = null

        // ── 门禁 2/9（无条件）：激活占位卡必须已补齐 ──
        // 否则会出现「未派发、未验证、却直接 PASS」的假闭环。
        // （先于 dispatch_count 检查：占位卡的错误信息更具体，也更可操作）
        if (
          Array.isArray(state.activation_pending) &&
          state.activation_pending.length > 0
        ) {
          audit('decision', sessionId, {
            kind: 'verdict_denied',
            reason: '激活占位卡未补齐',
            pending: state.activation_pending,
          })
          return fail(
            guideError(
              state,
              '激活占位卡尚未补齐（待补：' +
                state.activation_pending.join('、') +
                '），不能记录裁定。请先补齐后重新调用 flow_submit_requirement。',
            ),
          )
        }

        // ── 前置否决闸（仅 PASS，计入门禁 8e）：既有负对照结论必须可作废 ──
        //
        // 负对照失败/异常时必须作废上一轮的 last_falsify；**作废这一步本身失败**
        // （状态锁损坏 / 超时）时，旧结论会继续支撑 PASS。
        // 这种情况下状态里写不进「已作废」，所以作废失败会另外落一个持久标记；
        // 标记在时任何 PASS 都不许落 —— 宁可拒，也不能让旧结论冒充新证据。
        // 放在最前面是因为它给出的下一步最具体（先修状态存储，再重做负对照）。
        if (verdict === 'PASS') {
          const invalidationFailure = readFalsifyInvalidationFailure(sessionId)
          const hardDeny = readHardDenyFalsifyInvalidation(sessionId)
          // 硬拒（标记文件写不进去时的进程内兜底）与持久标记同口径：
          // 属于当前卡（或未绑定卡）时一律拒 PASS。
          const hardDenyApplies =
            hardDeny &&
            (hardDeny.card_ts === null ||
              hardDeny.card_ts === undefined ||
              Number(hardDeny.card_ts) === Number(state.card_ts))
          if (
            (invalidationFailure &&
              (invalidationFailure.card_ts === null ||
                invalidationFailure.card_ts === undefined ||
                Number(invalidationFailure.card_ts) === Number(state.card_ts))) ||
            hardDenyApplies
          ) {
            const failureReason = invalidationFailure
              ? invalidationFailure.reason || '未知原因'
              : hardDeny.reason || '未知原因'
            audit('decision', sessionId, {
              kind: 'verdict_denied',
              reason: '既有负对照结论未能作废',
              invalidation_reason: failureReason,
              invalidation_persisted: !!invalidationFailure,
            })
            return fail(
              formatError(
                '上一次的负对照结论未能作废（状态写入失败：' +
                  failureReason +
                  '），不能记录 PASS 裁定。请先修复状态存储，再对当前卡片重新调用 flow_falsify。',
              ),
            )
          }
        }

        // ── 门禁 3/9（仅 PASS）：确实派发过 ──
        // 从未派发过任何执行，就不允许落 PASS 裁定。
        // 否则一张刚提交、什么都没跑的卡也能直接标 completed_ok=true。
        // 只施加于 PASS：DIRECTION / LOCAL 是「有问题」的裁定，不构成「完成」，
        // 允许在未派发时先记录返工意见。
        if (verdict === 'PASS' && !(Number(state.dispatch_count) > 0)) {
          const oldCardTs = readManifest(sessionId)
            .map((e) => Number(e && e.card_ts))
            .filter((ts) => Number.isSafeInteger(ts) && ts > 0 && ts !== Number(state.card_ts))
          const latestOldTs = oldCardTs.length ? Math.max(...oldCardTs) : null
          const deniedReason = latestOldTs
            ? `当前任务卡在派发后有更新（当前 card_ts=${state.card_ts}，已有派发快照属于旧卡 card_ts=${latestOldTs}），旧派发不算当前卡已执行；请对当前任务卡重新 flow_dispatch 并完成验证后再落 PASS 裁定。`
            : '尚未派发任何执行（dispatch_count=0），不能记录 PASS 裁定。' +
              '请先 flow_claim / flow_dispatch 派发并完成验证后再落 PASS。'
          audit('decision', sessionId, {
            kind: 'verdict_denied',
            reason: latestOldTs ? '任务卡在派发后已更新，旧派发快照属于旧卡' : '尚未派发任何执行',
            dispatch_count: state.dispatch_count,
            ...(latestOldTs ? { old_card_ts: latestOldTs, card_ts: Number(state.card_ts) } : {}),
          })
          return fail(guideError(state, deniedReason))
        }

        // ── 文档卡复核（仅 PASS + kind:'doc'）：免的是代码验证，不是路径授权 ──
        // 落卡之后路径可能被换成符号链接 / 硬链接 / 别名，卡也可能被改出带命令的形状；
        // 每次裁定都按真实磁盘重新证明「卡里每条路径都是安全文档」。
        if (docCardPass) {
          const docRootNow = resolveRepoRoot(
            (state.card.env && state.card.env.project) || a.cwd || process.cwd(),
          )
          const docRecheck = validateDocCardPaths(state.card, docRootNow)
          const docHasVerify =
            state.card.verify &&
            typeof state.card.verify.cmd === 'string' &&
            state.card.verify.cmd.trim() !== ''
          if (!docRecheck.ok || docHasVerify) {
            const docWhy = !docRecheck.ok
              ? docRecheck.reason
              : '文档卡带有 verify.cmd（文档卡不跑验证命令）'
            audit('decision', sessionId, {
              kind: 'verdict_denied',
              reason: '文档卡复核未通过',
              detail: docWhy,
            })
            return fail(
              formatError(
                '文档卡复核未通过，不能记录 PASS 裁定：' +
                  docWhy +
                  '。请修正后重新提交任务卡；若任务含代码改动，请改用代码卡（不带 kind:"doc"）走验证流程。',
              ),
            )
          }
        }

        // ── 门禁 4/9（仅 PASS）：验证真实有效 ──
        // 记 PASS 必须有**真实验证通过**的证据。
        // 「派发过」≠「验证过」——只查 dispatch_count 时，一张跑过但验证失败的卡
        // 照样能落 PASS（completed_ok=true），等于把验证环节架空。
        // 三个条件同时成立才放行：
        //   1) 存在 flow_run_verify 写入的 state.last_verify；
        //   2) last_verify.ok === true（真实执行退出码为 0）；
        //   3) last_verify.cmd 与**当前卡片**的 verify.cmd 一致（防止旧卡结果冒充新卡）。
        // 只施加于 PASS：DIRECTION / LOCAL 是返工意见，不要求已完成验证。
        if (verdict === 'PASS') {
          // 文档卡不跑代码验证：门禁 4/9（验证）与 5/9（验证未过期）仅对代码卡生效；是否文档卡由 docCardPass 重新判定。
          if (!docCardPass) {
            const lv = state.last_verify
            const want = cardVerifyCmd(state)
            if (!lv || typeof lv !== 'object') {
              // 区分两种「没验证」：卡片压根没写 verify.cmd（用户无从下手）
              // vs 写了但还没跑。前者必须给出可操作的下一步，否则是死路。
              if (!want) {
                audit('decision', sessionId, {
                  kind: 'verdict_denied',
                  reason: '卡片未指定验证命令',
                })
                return fail(
                  '卡片未指定 verify.cmd，没有可核验的验证依据，不能记录 PASS 裁定。' +
                    '请重新提交带 verify.cmd 的任务卡（flow_submit_requirement），' +
                    '用 flow_run_verify 跑通后再记录裁定。',
                )
              }
              audit('decision', sessionId, {
                kind: 'verdict_denied',
                reason: '尚未执行验证',
              })
              return fail(
                '尚未执行验证，不能记录 PASS 裁定。请先调用 flow_run_verify ' +
                  '跑通卡片里的 verify.cmd，再记录裁定。',
              )
            }
            if (lv.ok !== true) {
              audit('decision', sessionId, {
                kind: 'verdict_denied',
                reason: '验证未通过',
                exitCode: lv.exitCode,
                verify_cmd: lv.cmd,
              })
              return fail(
                formatError(
                  '验证未通过（exitCode=' +
                    lv.exitCode +
                    '），不能记录 PASS 裁定。' +
                    '请先修复问题、让 verify.cmd 真实跑通（flow_run_verify），再记录裁定。',
                ),
              )
            }
            // 「证据属于当前这张卡」：旧卡的绿灯不能给新卡复用。
            // 兼容历史状态：2.15.0 之前写入的 last_verify 没有 card_ts 字段 —— 那时
            // 只能靠命令一致性把关，缺字段按「无法证明属于当前卡」处理会更安全，
            // 但会让所有升级用户手上跑通的验证立刻作废。这里取折中：
            //   缺 card_ts 时要求验证时间晚于当前卡的提交时间（证据不可能早于卡）。
            if (
              lv.card_ts !== undefined &&
              Number(lv.card_ts) !== Number(state.card_ts)
            ) {
              audit('decision', sessionId, {
                kind: 'verdict_denied',
                reason: '验证证据属于另一张任务卡',
                verify_card_ts: lv.card_ts,
                card_ts: state.card_ts,
              })
              return fail(
                formatError(
                  '现有的验证结果属于**上一张任务卡**（card_ts 不一致），不能给当前卡记 PASS 裁定。' +
                    '请对当前卡片重新执行 flow_run_verify（或 flow_falsify）后再记录裁定。',
                ),
              )
            }
            if (lv.card_ts === undefined) {
              const verifiedAt = Date.parse(String(lv.ts || ''))
              if (
                Number.isFinite(verifiedAt) &&
                Number(verifiedAt) < Number(state.card_ts || 0)
              ) {
                audit('decision', sessionId, {
                  kind: 'verdict_denied',
                  reason: '验证早于当前卡提交时间',
                  verify_ts: lv.ts,
                  card_ts: state.card_ts,
                })
                return fail(
                  formatError(
                    '现有的验证结果早于当前任务卡的提交时间，不能给当前卡记 PASS 裁定。' +
                      '请重新执行 flow_run_verify 后再记录裁定。',
                  ),
                )
              }
            }
            if (!want || typeof lv.cmd !== 'string' || lv.cmd.trim() !== want) {
              audit('decision', sessionId, {
                kind: 'verdict_denied',
                reason: '验证命令与当前卡片不一致',
                verify_cmd: lv.cmd,
                card_cmd: want,
              })
              return fail(
                formatError(
                  '已有的验证结果对应的命令与当前卡片的 verify.cmd 不一致，不能记录 PASS 裁定。' +
                    '请对当前卡片重新执行 flow_run_verify，再记录裁定。',
                ),
              )
            }

            // ── 门禁 5/9（仅 PASS）：验证结果未过期 ──
            // 验证结果必须绑定当时的**代码状态**（A1）。
            //
            // 前面三道判断只看「验证跑过 / 跑通了 / 命令对得上」，**不看代码变没变**。
            // 于是存在这条绕过路径：
            //   1. flow_run_verify 跑通 → last_verify = {ok:true, cmd:"npm test"}
            //   2. executor 继续改代码（甚至改坏）
            //   3. flow_verdict(PASS) → 三道全过 → 放行
            // 指纹把「验证通过」绑定到一次**可复现的运行**：验证之后再动过代码，指纹就变了。
            //
            // 非 git 目录：fail-open（Carlos Flow 支持非 Git 项目），但要在 flow_status
            // 里如实标注指纹不可用（见 R1）。
            const fpCwd =
              a.cwd ||
              (state.last_verify && state.last_verify.cwd) ||
              process.cwd()
            const fpWas = lv.fingerprint
            const fpNow = await workspaceFingerprintAsync(fpCwd, runtime)
            const legacyNonGit = fpWas == null && fingerprintKind(fpNow) === 'non_git'
            if ((!legacyNonGit && fingerprintFailed(fpWas)) || fingerprintFailed(fpNow))
              return fail(fingerprintError(!legacyNonGit && fingerprintFailed(fpWas) ? fpWas : fpNow))
            if (
              fingerprintKind(fpWas) === 'git' &&
              fingerprintKind(fpNow) === 'git' &&
              (fpNow.head !== fpWas.head || fpNow.diff_sha256 !== fpWas.diff_sha256)
            ) {
              const isHeadChanged = fpNow.head !== fpWas.head
              const staleReason = isHeadChanged
                ? '验证结果已过期（检测到 Git Commit HEAD 已变动，请确认分支状态或重新验证）'
                : '验证结果已过期（检测到工作区未提交代码有增减，请重新验证）'
              audit('decision', sessionId, {
                kind: 'verdict_denied',
                reason: staleReason,
                fp_was: fpWas.diff_sha256,
                fp_now: fpNow.diff_sha256,
                head_was: fpWas.head,
                head_now: fpNow.head,
              })
              let offer
              if (context?.session_id === sessionId && context.workdir_is_local === true && context.workdir_is_read_only === false) {
                try { offer = await issueStaleOffer(sessionId, state, fpCwd) } catch { /* 不确定时只保留普通手动验证入口 */ }
              }
              return {
                ...fail(formatError(`验证结果已过期（STALE）：${isHeadChanged ? '检测到 Git 分支/HEAD 已变动' : '验证通过后代码又有改动'}，请重新执行 flow_run_verify 再记录裁定。`)),
                structuredContent: { ok: false, code: 'VERIFY_STALE', detectedAt: offer?.detectedAt || Date.now(),
                  cause: isHeadChanged ? 'git_head_changed' : 'working_diff_changed',
                  ...(offer ? { expected: { caseKey: offer.caseKey }, expiresAt: offer.expiresAt } : {}),
                  next: nextForScene('verify_stale'),
                },
              }
            }
          }

          // ── 门禁 6/9（仅 PASS）：无越界改动 ──
          // 越界改动必须被拦住。
          //
          // 「越界直接阻断」的**真实落点**在这里：判定「本次执行有没有改到
          // scope 之外的文件」，而不是「派发前工作区干不干净」。
          //
          // 做法：拿「当前 git 改动清单」减去「派发时记录的基线」，
          // 剩下的就是**本次执行引入的**改动 —— 用户自己原有的未提交改动
          // 不会被误判为越界。
          //
          // 无基线（未走过 flow_dispatch）时退化为「全量改动」判定：
          // 此时没有参照点，用全量更保守（fail-closed）。
          const scopeNow = Array.isArray(state.card.scope)
            ? state.card.scope
            : []
          // 允许集 = scope + new_files：获授权可新建的文件被创建后不得判越界。
          // scope 为空且没有新文件授权时，仍然是空 allow 集 → fail-closed。
          const newFilesNow = Array.isArray(state.card.new_files)
            ? state.card.new_files
            : []
          const allowedScope = [...scopeNow, ...newFilesNow]
          const scopeRootNow = resolveRepoRoot(state.card.env?.project || a.cwd || process.cwd())
          if (a.cwd && !dispatchDirInsideProject(scopeRootNow, resolveRepoRoot(a.cwd)))
            return fail('裁定目录与卡片项目根不一致，拒绝读取其他项目证据')
          if (pendingAuditEntries(state).some(e => !isRetryableVerdict(e, state, auditRequests.getStore())) ||
              (state.audit_pending?.kind === 'verdict' && state.audit_pending.card_ts !== state.card_ts))
            return fail('审计仍待确认，不能消费旧证据记录 PASS')
          const current = enforceScope(allowedScope, scopeRootNow)
          // 文档卡不走验证指纹，这里的 git 采样就是唯一的改动清单来源：采样失败
          // （enforceScope 返回 ok:false 却没有任何 violations / checked）时，下面第二次比对会
          // 拿到空清单而误得 ok:true —— 必须在此 fail-closed；有 violations 的正常越界不在此列。
          if (
            docCardPass &&
            current.ok === false &&
            (!Array.isArray(current.violations) || current.violations.length === 0)
          ) {
            audit('decision', sessionId, {
              kind: 'verdict_denied',
              reason: '文档卡无法确认工作区改动清单（git 采样失败）',
              detail: current.message || '',
            })
            return fail(
              formatError(
                '文档卡无法确认工作区改动清单（git 采样失败），不能记录 PASS 裁定：' +
                  (current.message || '未知错误') +
                  '。请确认仓库状态正常后重新记录裁定。',
              ),
            )
          }
          const introduced = introducedChanges(
            current.checked || [],
            state.dispatch_baseline,
          )
          const scopeCheck = enforceScope(allowedScope, scopeRootNow, introduced)
          if (!scopeCheck.ok) {
            audit('decision', sessionId, {
              kind: 'scope_violation',
              reason: '越界改动',
              violations: scopeCheck.violations,
              introduced: introduced.length,
            })
            insightOptions.scope_violations = scopeCheck.violations || []
            return fail(
              guideError(
                state,
                '检测到越界改动，不能记录 PASS 裁定：' +
                  (scopeCheck.violations || []).join(', ') +
                  '。这些文件不在卡片 scope 白名单内。' +
                  '请把越界文件加入 scope（重新提交任务卡）后重试，或先撤销这些改动。',
              ),
            )
          }

          // 文档卡的内容边界（不靠 mtime —— mtime 可回设、可同精度更新、文件还可能被删）：
          //   ① 每个授权产物必须真实存在且是普通文件（授权新建却没建出来、被删除、被换成链接都不放行）；
          //   ② 派发前就已脏的 scope 外文件（用户自己的并行改动），内容必须与派发时记录的 sha256 摘要
          //      完全一致（改动 / 删除 / 还原 / 读取失败都拒绝；基线缺失按 fail-closed）。
          // 派发之后新出现的 scope 外改动由上面的越界检查拦截。
          // 这只保证「这些文件在本卡期间没被动过」，并不声称支持与并行的脏代码同时开发；
          // 超出基线上限时 flow_dispatch 会直接拒绝派发。
          if (docCardPass) {
            const docBase = await verifyDocBaseline(scopeRootNow, state.doc_baseline, allowedScope)
            const docNow = await docContentTokens(scopeRootNow, allowedScope)
            if (!docBase.ok || !docNow.ok) {
              const docWhy = !docBase.ok ? docBase.reason : docNow.problems.join('；')
              audit('decision', sessionId, {
                kind: !docBase.ok && docBase.changed.length ? 'scope_violation' : 'verdict_denied',
                reason: !docBase.ok ? '文档卡内容基线复核未通过' : '文档卡授权产物不存在或不是普通文件',
                detail: docWhy,
              })
              return fail(
                formatError(
                  '文档卡内容边界复核未通过，不能记录 PASS 裁定：' + docWhy +
                    (!docBase.ok && docBase.changed.length
                      ? '。文档卡只许改动授权文档：请撤销这些改动（或确认非本任务造成）后重新 flow_claim / flow_dispatch。'
                      : '。'),
                ),
              )
            }
          }

          // 15条通用防撞规则：R11 降级断言 / R13 格式污染检查。
          // 仅检查当前任务卡授权文件（scope + new_files），不把仓库其他改动算到本任务头上；
          // 未跟踪的新测试文件单独扫描新增 skip。
          try {
            const rawTargets = [
              ...(Array.isArray(state.card && state.card.scope) ? state.card.scope : []),
              ...(Array.isArray(state.card && state.card.new_files) ? state.card.new_files : []),
            ]
            const r11Targets = [...new Set(
              rawTargets
                .filter((p) => typeof p === 'string' && p.trim())
                .map((p) => {
                  const s = p.trim().replace(/\\/g, '/')
                  const hashIdx = s.indexOf('#')
                  return hashIdx > 0 ? s.slice(0, hashIdx).trim() : s
                })
                .filter(Boolean),
            )]
            if (r11Targets.length > 0) {
              const diffProc = spawnSync('git', ['diff', 'HEAD', '--', ...r11Targets], { cwd: scopeRootNow, encoding: 'utf8', windowsHide: true })
              const untrackedTestFiles = []
              const untrackedProc = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', ...r11Targets], { cwd: scopeRootNow, encoding: 'utf8', windowsHide: true })
              if (untrackedProc.status === 0 && untrackedProc.stdout) {
                for (const rel of String(untrackedProc.stdout).split('\0').map((x) => x.trim()).filter(Boolean)) {
                  if (!isTestLikePath(rel)) continue
                  try {
                    const abs = path.resolve(scopeRootNow, rel)
                    const st = statSync(abs)
                    if (!st.isFile()) continue
                    // 超过 1MB 的未跟踪测试文件：分块流式读取或只读前 2MB，不能因文件大直接漏检
                    const fd = fs.openSync(abs, 'r')
                    const buf = Buffer.alloc(Math.min(st.size, 2 * 1024 * 1024))
                    fs.readSync(fd, buf, 0, buf.length, 0)
                    fs.closeSync(fd)
                    untrackedTestFiles.push({ path: rel, content: buf.toString('utf8') })
                  } catch (e) {
                    // 读取失败记入告警，不静默放行
                    log(`R11 读取未跟踪测试文件失败：${rel} (${e && e.message ? e.message : e})`)
                  }
                }
              }
              if (diffProc.status === 0 && (diffProc.stdout || untrackedTestFiles.length)) {
                const diffRules = checkGitDiffRules(diffProc.stdout || '', 100, { paths: r11Targets, untrackedTestFiles })
                const r13 = diffRules.violations.filter((v) => v.rule === 'R13')
                if (r13.length) {
                  insightOptions.r13_violations = r13.map((v) => ({
                    file: v.file || '',
                    message: v.message,
                  }))
                }
                if (!diffRules.ok) {
                  const failV = diffRules.violations.find((v) => v.level === 'FAIL')
                  if (failV) {
                    audit('decision', sessionId, { kind: 'verdict_denied', rule: failV.rule, reason: failV.message, evidence: failV.evidence })
                    const detail = Array.isArray(failV.evidence) && failV.evidence.length
                      ? '\n命中：' + failV.evidence.flatMap((e) => e.lines || []).slice(0, 5).join('；')
                      : ''
                    return fail(`${failV.message}${detail}\n💡 提示：${failV.hint}`)
                  }
                }
              }
            }
          } catch { /* ignore git diff errors */ }

          // ── 门禁 7/9（仅 PASS）：裁定角色必须是 auditor（执行者自批硬阻断） ──
          // role 门禁绑定到会话 ID（claimed_role），而非调用方自述字符串
          if (verdict === 'PASS' && state.claimed_role !== 'auditor') {
            audit('decision', sessionId, {
              kind: 'verdict_denied',
              reason: 'role 未绑定到 auditor 会话',
              claimed_role: state.claimed_role,
            })
            // 门禁拒绝（非工具故障）：必须给出可操作的下一步。
            // 这里不做「伪独立身份」：auditor 只是本会话领取的角色标记，不构成独立身份的证明，
            // 两个角色 / 两轴审查结论也只是可追溯的声明；所以下一步只是领取角色 + 补齐适用的检查。
            const roleNextStep = docCardPass
              ? '先调用 flow_claim(role="auditor") 领取审查角色，再确认两轴审查（flow_audit_axes / flow_audit_submit，须带内容验收证据）已齐且无 FAIL，然后重新记录 PASS。'
              : '先调用 flow_claim(role="auditor") 领取审查角色，再确认负对照（flow_falsify）与两轴审查（flow_audit_axes / flow_audit_submit）已完成，然后重新记录 PASS。'
            const roleRes = fail(
              'PASS 裁定必须由已领取 auditor 角色的会话（flow_claim role=auditor）落下。当前会话 claimed_role=' +
                (state.claimed_role || 'null') +
                '。\n💡 下一步：' +
                roleNextStep,
            )
            roleRes.structuredContent = {
              ok: false,
              code: 'VERDICT_ROLE_REQUIRED',
              claimed_role: state.claimed_role || null,
              next_step: roleNextStep,
              next: nextForScene('role_required'),
            }
            return roleRes
          }

          // ── 门禁 8/9（仅 PASS）：负对照证明测试有判别力 ──
          // 证明 verify.cmd 真的在测「本次改动」。
          //
          // 「验证通过」本身不是证据：verify.cmd 可以是 `|| true` / `echo ok`，
          // 改动前后都退 0，门禁却以为测试过了。负对照要求：
          //   · 还原到派发时（改动前）跑同一命令 → 必须失败
          //   · 还原回改动后跑同一命令 → 必须通过
          // 只有「改动前失败 + 改动后通过」才说明这个测试有判别力。
          // 文档卡不跑代码负对照（flow_falsify 只对代码验证有意义）；内容验收走门禁 9/9 的交叉复核证据。
          if (!docCardPass) {
            const lf = state.last_falsify
            if (!lf || typeof lf !== 'object') {
              audit('decision', sessionId, {
                kind: 'verdict_denied',
                reason: '尚未做负对照',
              })
              return fail(
                '尚未做负对照（flow_falsify），不能记录 PASS 裁定。' +
                  '请先用 flow_falsify 证明 verify.cmd 在改动前失败、改动后通过。',
              )
            }
            if (lf.verdict !== 'meaningful') {
              audit('decision', sessionId, {
                kind: 'verdict_denied',
                reason: '负对照未通过',
                falsify_verdict: lf.verdict,
              })
              return fail(
                formatError(
                  '负对照未通过（' +
                    lf.verdict +
                    '）：' +
                    (lf.reason || '') +
                    ' 不能记录 PASS 裁定。请修正 verify.cmd 或改动后重试。',
                ),
              )
            }
            // 还原不完整 → 负对照结论不成立（PASS 闸不能只看 verdict）。
            //
            // 「改动前失败 + 改动后通过」只说明命令有区分度；如果工作区**没能完整回到**
            // 进入负对照时的状态，那「改动后」这一态就不是我们以为的那一态。
            // 这里再独立核一次还原回执：还原核对失败一律拒 PASS（双保险）。
            if (lf.restore && lf.restore.ok === false) {
              audit('decision', sessionId, {
                kind: 'verdict_denied',
                reason: '负对照还原未通过核对',
                falsify_verdict: lf.verdict,
                restore_mismatched: lf.restore.mismatched || [],
              })
              return fail(
                formatError(
                  '负对照的工作区还原未通过核对（' +
                    ((lf.restore.mismatched || []).join(', ') || '详见负对照回执') +
                    '），不能记录 PASS 裁定。请先确认工作区状态并重新做负对照。',
                ),
              )
            }
            // 证据必须属于当前卡：旧卡的负对照结论不得冒充新卡（缺 card_ts 的旧记录宽容放行）。
            if (lf.card_ts !== undefined && lf.card_ts !== state.card_ts) {
              audit('decision', sessionId, {
                kind: 'verdict_denied',
                reason: '负对照证据不属于当前卡',
                falsify_card_ts: lf.card_ts,
                card_ts: state.card_ts,
              })
              return fail(
                '负对照证据不属于当前卡片（card_ts 不一致），不能记录 PASS 裁定。' +
                  '请对当前卡片重新调用 flow_falsify。',
              )
            }
            // 绑定：裁定的证据必须就是负对照里「改动后」的那次运行。
            if (
              typeof lf.after === 'object' &&
              lf.after &&
              typeof lf.after.hash === 'string' &&
              state.last_verify &&
              state.last_verify.output_hash !== lf.after.hash
            ) {
              audit('decision', sessionId, {
                kind: 'verdict_denied',
                reason: '验证证据与负对照不一致',
              })
              return fail(
                '已有的验证结果与负对照的运行结果不一致，不能记录 PASS 裁定。' +
                  '请重新调用 flow_falsify（它会把改动后的运行写为验证证据）。',
              )
            }
          }

          // ── 门禁 9/9（仅 PASS）：交叉复核齐且无 FAIL ──
          //
          // 位置说明（重要）：必须放在负对照**之后**。语义顺序是
          // 「先证实验证有效 → 再证审查到位」，九道门（2 无条件 + 7 仅 PASS）
          // 各自独立、互不掩盖。
          // 若前置，会让「未验证」「未派发」「未做负对照」这些更基础的问题被
          // 交叉复核错误信息掩盖，调用方拿到的是不可操作的下一步。
          //
          // 判定口径：
          //   · 两轴都必须有结论，且 card_ts 与当前卡一致（防旧卡审查结果冒充新卡，
          //     也防两轴跨卡拼接：卡A的 standards + 卡B的 spec 不算数）；
          //   · FAIL 硬拦（规范硬违规 / 未实现验收）；
          //   · WARN 不硬拦（坏味道是 judgement call），由主 Agent 读 audit_axes 后标注。
          const ax = state.audit_axes
          const axisOk = (a) =>
            ax && ax[a] && ax[a].verdict && ax[a].card_ts === state.card_ts
          // 本批次实际派发了哪些轴：single_file / read_only 只派 spec（见 flow_audit_axes 的 resolveAuditAxes）。
          // 缺省（旧批次或未派发）时按交叉复核要求，保持 fail-closed。
          const requiredAxes = Array.isArray(state.audit_batch?.axes) && state.audit_batch.axes.length > 0
            ? state.audit_batch.axes
            : ['standards', 'spec']
          const missingAxes = requiredAxes.filter((a) => !axisOk(a))
          if (missingAxes.length > 0) {
            audit('decision', sessionId, {
              kind: 'verdict_denied',
              reason: '审查轴未齐',
              missing: missingAxes,
              required: requiredAxes,
              card_ts: state.card_ts,
            })
            const axisNames = { standards: 'Standards 规范轴', spec: 'Spec 验收轴' }
            return fail(
              '审查轴未齐（缺：' + missingAxes.map((a) => axisNames[a] || a).join('、') + '），不能记录 PASS 裁定。' +
                '请先 flow_audit_axes 派发审查轴，由 subagent 取证后 flow_audit_submit 提交结论，再记录裁定。',
            )
          }
          // fail-closed：任一已提交的轴判 FAIL 都拦（即使该轴不在本批次派发清单里，也不允许被静默忽略）
          const failedAxes = ['standards', 'spec'].filter((a) => ax && ax[a] && ax[a].card_ts === state.card_ts && ax[a].verdict === 'FAIL')
          if (failedAxes.length > 0) {
            audit('decision', sessionId, {
              kind: 'verdict_denied',
              reason: '有轴不通过',
              failed: failedAxes,
            })
            return fail(
              'PASS 被拒：审查轴中至少一轴 FAIL（' +
                ['standards', 'spec'].filter((a) => ax && ax[a]).map((a) => a + '=' + ax[a].verdict).join(', ') +
                '）。请修复后重跑验证与审计。',
            )
          }


          // 文档卡的内容证据：免了代码验证，两轴证据就必须能对上「当前这份文档内容」——
          // 每个授权文档的摘要令牌（<路径>@<sha256 前 12 位>）都要出现在两轴各自的 evidence 里，
          // 令牌是 PASS 时按磁盘当前内容重新计算的：文档在审查之后再有任何变化，令牌就对不上，旧证据作废。
          // 注意这只证明「证据绑定的是当前内容」，不证明审查本身质量；评价审查质量仍属人工 / 宿主侧的职责。
          if (docCardPass) {
            const docTokens = await docContentTokens(scopeRootNow, allowedScope)
            const evText = (axis) => (typeof axis.evidence === 'string' ? axis.evidence : '')
            const missingTokens = (axis) =>
              docTokens.tokens.filter((t) => !evText(axis).toLowerCase().includes(t.token.toLowerCase()))
            const strip = (axis) =>
              docTokens.tokens
                .reduce((acc, t) => acc.split(t.token).join(''), evText(axis))
                .trim().length
            const lackStd = missingTokens(ax.standards)
            const lackSpec = missingTokens(ax.spec)
            if (!docTokens.ok || lackStd.length || lackSpec.length || strip(ax.standards) < 12 || strip(ax.spec) < 12) {
              const need = docTokens.tokens.map((t) => t.token).join('、')
              audit('decision', sessionId, {
                kind: 'verdict_denied',
                reason: '文档卡审计证据未绑定当前文档内容',
                standards_missing: lackStd.map((t) => t.path),
                spec_missing: lackSpec.map((t) => t.path),
                problems: docTokens.problems,
              })
              return fail(
                formatError(
                  '文档卡的两轴审计证据没有绑定当前文档内容，不能记录 PASS 裁定。' +
                    (docTokens.problems.length ? '问题：' + docTokens.problems.join('；') + '。' : '') +
                    '请对当前内容完成审查后重新 flow_audit_submit：两轴的 evidence 都必须逐个包含这些当前内容摘要令牌：' +
                    need + '（并附上对照验收标准的实际检查说明）。文档在审查之后再改动，令牌会变化，需要重新审查。',
                ),
              )
            }
            docAcceptance = {
              kind: 'doc',
              code_checks: 'not_applicable', // verify / falsify 对纯文档不适用，并未执行
              content_acceptance: 'axes_evidence_bound_to_content_digest',
              content_digests: docTokens.tokens.map((t) => ({ path: t.path, sha256: t.sha })),
              outside_baseline_files: Object.keys((state.doc_baseline && state.doc_baseline.outside) || {}).length,
              // 轴证据绑定：两轴的 evidence 都已包含上面 content_digests 对应的当前内容令牌
              axes: {
                standards: { ts: Number(ax.standards.ts) || 0, bound_to_content_digest: true },
                spec: { ts: Number(ax.spec.ts) || 0, bound_to_content_digest: true },
              },
              card_ts: state.card_ts,
              // 这是 PASS 落盘那一刻对磁盘内容的一次采样，不是对「当前磁盘仍一致」的持续保证；
              // 展示层不得单靠它宣称当前文档未变，需要时应重新采样比对。
              sampled_at: Date.now(),
            }
          }
        }

        // 写入用**短锁 + card_ts CAS**：所有门禁判定都在锁外（只读快照）完成，
        // 拿锁后先核对卡片没被替换，再写。否则出现「判定用的卡 A、写进去的是卡 B」：
        // 裁定看起来合规，实际对着一张已经不存在的卡。
        const judgedCardTs = state.card_ts
        const findings = []
        const prevVerdict = state.verdict
        let cardReplaced = false
        await withStateLock(sessionId, () => {
          const latest = loadState(sessionId)
          if (JSON.stringify(latest) !== judgedSnapshot) {
            cardReplaced = true
            return
          }

          // F1: 在任何业务 save 之前，必须对锁内实际事件（包括覆盖事件与新裁定事件）预检
          if (latest.verdict && latest.verdict !== verdict) {
            preflightAuditEvent('finding', sessionId, {
              kind: 'verdict_overwrite',
              from: latest.verdict,
              to: verdict,
              tier: latest.tier,
            })
          }
          preflightAuditEvent('resolution', sessionId, {
            kind: 'verdict',
            verdict,
            notes: a.notes,
            role: a.role,
            card_ts: judgedCardTs,
          })

          // F2: 对锁内所有本次要移除的匹配 retryable entries，核完整原载荷及 recovery 包装预算
          const request = auditRequests.getStore()
          for (const entry of pendingAuditEntries(latest)) {
            if (isRetryableVerdict(entry, latest, request) && entry.event) {
              preflightAuditEvent('resolution', sessionId, {
                kind: 'audit_recovery',
                pending_id: entry.id,
                card_ts: entry.card_ts,
                card_identity: entry.card_identity,
                original_event: entry.event,
                business_replayed: false,
                note: '仅补记原未确认事件，不证明原业务重新执行或完整完成；允许未知追加造成重复',
              })
            }
          }

          // 先取消已有 PASS，再进行可能失败的审计。
          latest.completed_ok = false
          const carriedEntries = pendingAuditEntries(latest)
          if (latest.audit_pending?.kind === 'verdict' &&
              (latest.audit_pending.verdict !== verdict || latest.audit_pending.card_ts !== judgedCardTs))
            carriedEntries.push({ ...latest.audit_pending, entries: undefined })
          latest.audit_pending = {
            kind: 'verdict',
            verdict,
            card_ts: judgedCardTs,
            entries: carriedEntries,
          }
          saveState(sessionId, latest)
          if (latest.verdict && latest.verdict !== verdict) {
            findings.push(`裁定被覆盖：${latest.verdict} → ${verdict}`)
            audit('finding', sessionId, {
              kind: 'verdict_overwrite',
              from: latest.verdict,
              to: verdict,
              tier: latest.tier,
            })
          }
          // 中断或失败可重试同一裁定；成功后清除可选 pending 字段。
          audit('resolution', sessionId, {
            kind: 'verdict',
            verdict,
            notes: a.notes,
            role: a.role,
            card_ts: judgedCardTs,
            ...(unverifiableList && unverifiableList.length ? { unverifiable: unverifiableList } : {}),
          })
          storeAuditEntries(latest, pendingAuditEntries(latest).filter(e =>
            !isRetryableVerdict(e, latest, auditRequests.getStore())))
          latest.verdict = verdict
          latest.completed_ok = verdict === 'PASS' && !latest.audit_pending
          latest.verdict_ts = Date.now()
          // 落盘裁定者角色：审计链据此回溯「这条 PASS 是谁落的」。
          latest.verdict_role = a.role === undefined ? null : a.role
          // 无法机器验证的验收项：与本次裁定同卡绑定；非 PASS 一律清除，换卡也不会继承。
          if (verdict === 'PASS' && unverifiableList && unverifiableList.length) {
            latest.unverifiable = { card_ts: judgedCardTs, items: unverifiableList }
          } else {
            delete latest.unverifiable
          }
          if (docAcceptance && latest.completed_ok) latest.doc_acceptance = docAcceptance
          else delete latest.doc_acceptance
          saveState(sessionId, latest)
          state.verdict = latest.verdict
          state.completed_ok = latest.completed_ok
          state.verdict_role = latest.verdict_role
          // 成功写入后回填本次裁定的时间与文档验收摘要（供当场 QA 使用；doc_acceptance 只是 PASS 时刻的采样记录）
          state.verdict_ts = latest.verdict_ts
          if (latest.doc_acceptance) state.doc_acceptance = latest.doc_acceptance
          else delete state.doc_acceptance
        })
        await postVerdictSideEffects(state, verdict)
        if (verdict === 'PASS' && state.completed_ok) {
          try {
            recordAcceptedCard(state, {
              flowHome: FLOW_HOME,
              cwd: a.cwd || (state.card && state.card.env && state.card.env.project) || process.cwd(),
            })
          } catch { /* 验收地图沉淀失败不影响裁定回执 */ }
        }
        if (cardReplaced) {
          audit('decision', sessionId, {
            kind: 'verdict_denied',
            reason: '裁定期间任务卡被替换',
            judged_card_ts: judgedCardTs,
          })
          return fail(
            formatError(
              '裁定期间任务卡或判定证据已变化，本次裁定未写入。' +
                '请重新读 flow_status 确认当前卡，再重新走验证与裁定。',
            ),
          )
        }
        void prevVerdict

        // 裁定审计已在状态临界区内确认持久化。

        return ok(
          await buildVerdictResponse({
            state, verdict, notes: a.notes, sessionId, findings, unverifiableList, docAcceptance,
            observesDoc: verdict === 'PASS' && state.card && state.card.kind === 'doc',
            insightOptions, host: hostForInsights(context, sessionId),
          }),
        )
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  }
]

export { TOOLS }
