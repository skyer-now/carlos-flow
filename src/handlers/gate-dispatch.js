// gate 领域：flow_dispatch（从 gate.js 拆出，行为不变）。
// gate 领域：真实工具实现与原始契约。
import {
  audit,
  bindAuditVersion,
  readAuditState,
  ok,
  fail as baseFail,
  guideError,
  resolveRepoRoot,
  dispatchDirInsideProject,
  checkNewFilesBoundary,
  isStale,
  commitState,
  buildContractPrompt,
  snapshotFiles,
  writeDispatchPrompt,
  enforceScope,
  formatError,
  MAX_DISPATCH,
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
  validateDocCardPaths,
  resolveAbsoluteScope,
  captureDocBaseline,
  verifyDocBaseline,
  docContentTokens,
} from '../card.js'
import { excludedReasonLabel } from '../dispatch.js'
import { staleCardMessage } from './gate-helpers.js'
import { writeVerifyBaseline } from '../assertion-guard.js'

const fail = (message) => {
  const res = baseFail(message)
  const msg = message && typeof message === 'object' ? message.message : message
  return attachNext(res, nextForMessage(typeof msg === 'string' ? msg : ''))
}

const TOOLS = [
{
    name: 'flow_dispatch',
    description:
      '按四段合同派发子 Agent（executor 写代码 / auditor 独立复核）。' +
      '派发前会自动对 scope 内文件做快照（用于事后还原），message 会以原样附在合同末尾。' +
      'run=false（默认）只生成 prompt 供你自己派子 Agent；run=true 则由本工具拉起 opencode 子进程直接跑并回传 stdout/stderr。' +
      '必须先 flow_submit_requirement 留痕，否则报错。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
        role: {
          type: 'string',
          enum: ['executor', 'auditor'],
          description: '派发角色',
        },
        message: { type: 'string', description: '附加说明，原样附在合同末尾' },
        run: {
          type: 'boolean',
          description:
            'true = 由本工具直接运行 opencode；false/absent = 只返回 prompt',
        },
        cwd: { type: 'string', description: '工作目录，默认 process.cwd()' },
      },
    },
    handler: async (args) => {
      try {
        const a = args || {}
        // Phase 1-1: role 白名单校验（非法值必须报错，不得静默降级）
        const rawRole =
          a.role === undefined || a.role === null || a.role === ''
            ? 'executor'
            : String(a.role)
        if (rawRole !== 'executor' && rawRole !== 'auditor') {
          return fail('非法 role：' + rawRole + '，必须是 executor 或 auditor')
        }
        const role = rawRole

        // Phase 1-1: dispatch 前强制校验 stale / dispatch_count / claim
        const sessionId = a.sessionId || 'unknown'
        const state = readAuditState(sessionId)
        if (!state.card)
          return fail(guideError(state, '没有留痕，不允许派发。'))
        if (isStale(state))
          return fail(
            guideError(state, staleCardMessage(state)),
          )
        if (state.dispatch_count >= MAX_DISPATCH)
          return fail(
            guideError(
              state,
              '派发次数已达上限 ' + MAX_DISPATCH + '，停止派发并向用户汇报。',
            ),
          )
        // 激活占位卡闸门：占位卡未补齐字段时不允许派发
        if (
          Array.isArray(state.activation_pending) &&
          state.activation_pending.length > 0
        ) {
          return fail(
            guideError(
              state,
              '激活占位卡尚未补齐（待补：' +
                state.activation_pending.join('、') +
                '）。请先补齐后重新调用 flow_submit_requirement，再来派发。',
            ),
          )
        }
        // 必须先 flow_claim 领取派发名额（claimed 标记由 claim 设置）
        if (state.claimed !== true)
          return fail(
            guideError(state, '未 claim，请先 flow_claim 领取派发名额。'),
          )

        // 派发基准必须**按卡片登记的项目根**（card.env.project）：
        // scope 是仓库根相对路径，snapshot / baseline / 裁定三处要用同一个基准，
        // 否则越界判定会自相矛盾。
        //
        // 为什么不能拿「派发时 cwd 的仓库根」当基准：授权（落卡）与执行（派发）
        // 可能不在同一个仓库/目录 —— 拿新根复核等于「换个基准重新判一次」，
        // 原本越出卡片项目根的授权路径会被判成「在新根里没越界」。
        // 口径：卡片登记了项目根时，**一律按它复核**；
        // 派发目录不在卡片项目根之内 → 明确拒绝派发并说明原因。
        const newFiles = Array.isArray(state.card.new_files)
          ? state.card.new_files
          : []
        const cardProjectRaw =
          state.card && state.card.env && typeof state.card.env.project === 'string'
            ? state.card.env.project
            : ''
        const cardProjectRoot = cardProjectRaw.trim()
          ? resolveRepoRoot(cardProjectRaw)
          : ''
        // 派发目录：显式给了就用它；没给就回落到卡片项目根
        // （卡片已经定义了「这次工作在哪个项目」，没给 cwd 不是「换个项目」）。
        const dispatchRoot = a.cwd
          ? resolveRepoRoot(a.cwd)
          : cardProjectRoot || resolveRepoRoot(process.cwd())
        if (!cardProjectRoot) {
          // 卡片没登记项目根 → 无从复核授权路径的边界（fail-open 风险）。
          // 有待复核的新文件时不得派发。
          if (newFiles.length > 0) {
            audit('decision', sessionId, {
              kind: 'dispatch_project_root_missing',
              dispatch_root: dispatchRoot,
            })
            return fail(
              formatError(
                '卡片未登记项目根（card.env.project），无法按卡片项目根复核新文件授权边界，拒绝派发。' +
                  '请重新提交带工作目录的任务卡。',
              ),
            )
          }
        } else if (!dispatchDirInsideProject(cardProjectRoot, dispatchRoot)) {
          audit('decision', sessionId, {
            kind: 'dispatch_project_root_mismatch',
            card_project_root: cardProjectRoot,
            dispatch_root: dispatchRoot,
          })
          return fail(
            formatError(
              '派发目录与卡片登记的项目根不一致（卡片项目根：' +
                cardProjectRoot +
                '；派发目录：' +
                dispatchRoot +
                '），拒绝派发：新文件授权的越界复核必须按卡片项目根进行。',
            ),
          )
        }
        const cwd = cardProjectRoot || dispatchRoot

        // 获授权的新文件在**派发时**要再核一次真实路径边界。
        //
        // 为什么：授权（落卡）与执行（派发）之间可能隔很久 —— 期间授权路径的
        // 父目录可能被换成指向仓库外的符号链接 / junction。落卡时安全，
        // 执行时文件已经写到仓库外了。
        // 口径与落卡时一致（card.js 的 checkNewFilesBoundary）：解析不出真实路径
        // 一律按保守口径拒绝 → 拒绝派发，并给出原因。
        // 复核的根 = **卡片登记的项目根**（不是派发时 cwd 的仓库根）。
        if (newFiles.length > 0) {
          const boundary = checkNewFilesBoundary(cwd, newFiles)
          if (!boundary.ok) {
            audit('decision', sessionId, {
              kind: 'new_files_boundary_violation',
              reason: boundary.reason,
            })
            return fail(
              formatError(
                '新文件授权路径复核未通过，拒绝派发：' + boundary.reason,
              ),
            )
          }
        }
        const cardTsAtDispatch =
          (typeof state.card_ts === 'number' && Number.isSafeInteger(state.card_ts) && state.card_ts > 0)
            ? state.card_ts
            : null
        if (!cardTsAtDispatch) {
          return fail('当前任务卡缺少有效的服务端状态卡号（state.card_ts），拒绝派发。')
        }
        // 记录派发时的 verify.cmd 摘要基线（只读哈希，不保存命令明文），供后续检测任务内改弱验证命令。
        writeVerifyBaseline(sessionId, { card: state.card, card_ts: cardTsAtDispatch })

        // 计数与清零在短锁内合并（不整体回写校验时的快照）
        let bypassReset = false
        await commitState(sessionId, (latest) => {
          if (latest.card_ts !== state.card_ts || JSON.stringify(latest.card) !== JSON.stringify(state.card) ||
              !latest.card || isStale(latest) || latest.activation_pending?.length || latest.dispatch_count >= MAX_DISPATCH ||
              latest.claimed !== true || latest.dispatch_count !== state.dispatch_count)
            throw new Error('派发前任务卡或名额已变化，请重新领取并核对状态')
          bindAuditVersion(sessionId, latest)
          latest.dispatch_count = (Number(latest.dispatch_count) || 0) + 1
          // 额度已消耗，需要重新 claim 才能再次派发
          latest.claimed = false
          latest.write_files = 0
          // Phase 1-1: 派发后自动清零免检，避免“忘记关免检”长期生效
          if (latest.bypass === true) {
            latest.bypass = false
            latest.bypass_ts = 0
            bypassReset = true
          }
          state.dispatch_count = latest.dispatch_count
          state.bypass = latest.bypass
        })
        if (bypassReset) {
          audit('decision', sessionId, {
            kind: 'bypass_auto_reset',
            reason: '派发后自动清零',
          })
        }

        // 声明了任务工作区但登记不可用：拒绝派发，避免改动落在主工作区后验证又 fail-closed。
        if (state.card.env && state.card.env.worktree) {
          const { resolveTaskWorkdir } = await import('../worktree.js')
          if (!resolveTaskWorkdir(state.card, { flowHome: FLOW_HOME })) {
            return fail('任务卡声明的任务工作区未登记或不可用；拒绝派发。')
          }
        }
        const prompt = buildContractPrompt(role, state.card, a.message)

        const scope = Array.isArray(state.card.scope) ? state.card.scope : []
        // 快照必须覆盖「获授权可新建的文件」：它们在派发时尚不存在，
        // snapshotFiles 会按 created:true 记录（派发时不存在 → 还原时删除）。
        const snapshotTargets = [...scope, ...newFiles]
        const entries = snapshotFiles(sessionId, snapshotTargets, cwd, cardTsAtDispatch)
        const excludedSnapshot = entries
          .filter((e) => e && e.excluded)
          .map((e) => ({
            path: e.orig,
            reason: String(e.excluded),
            file: path.basename(e.orig || ''),
            category: excludedReasonLabel(e.excluded),
          }))
        const snapshotWarning = excludedSnapshot.length > 0
          ? '派发快照有 ' +
            excludedSnapshot.length +
            ' 个文件被排除（' +
            excludedSnapshot.slice(0, 5).map((e) => `${e.category}：${e.file}`).join('、') +
            '），它们无法参与负对照还原；若本任务需要做负对照（flow_falsify）或 PASS，请先将这些文件移出 scope，重新提交卡片并派发后再做负对照。'
          : undefined
        audit('run', sessionId, {
          kind: 'snapshot',
          role,
          files: snapshotTargets.length,
          new_files: newFiles.length,
          excluded: excludedSnapshot.length,
          ok: true,
          card_ts: cardTsAtDispatch,
        })

        // Phase 1-1: 记录「派发前基线」。
        // 使用与后续校验一致的 cwd，修正基准
        const baseline = enforceScope(snapshotTargets, cwd)
        const baselineFiles = Array.isArray(baseline.checked)
          ? baseline.checked
          : []
        // 文档卡专用内容基线（锁外 IO）：派发前就已脏的 scope 外文件的 sha256 / 不存在 / 类型，
        // 以及授权文档此刻的摘要；PASS 时按它复核，不靠 mtime。动态 state 字段 doc_baseline，
        // 仅文档卡写入；git 检查失败或超出基线上限一律拒绝派发（fail-closed）。
        let docBaseline = null
        if (state.card.kind === 'doc') {
          const gitFailed =
            baseline.ok === false && (!Array.isArray(baseline.violations) || baseline.violations.length === 0)
          const captured = gitFailed
            ? { ok: false, reason: 'Git 工作区检查失败，无法确认派发前的改动清单' }
            : await captureDocBaseline(cwd, baselineFiles, snapshotTargets)
          if (!captured.ok) {
            audit('decision', sessionId, { kind: 'doc_baseline_failed', reason: captured.reason })
            return fail(
              formatError(
                '文档卡无法建立派发基线，拒绝派发：' + captured.reason + '。（本次领取的名额已消耗，处理后请重新 flow_claim 再派发。）',
              ),
            )
          }
          docBaseline = captured.baseline
        }
        // 快照 + git diff 是慢操作，必须在锁外；这里只合并 dispatch_baseline（及文档卡的 doc_baseline）
        await commitState(sessionId, (latest) => {
          if (latest.card_ts !== state.card_ts || JSON.stringify(latest.card) !== JSON.stringify(state.card) ||
              latest.dispatch_count !== state.dispatch_count)
            throw new Error('快照后任务卡或派发代已变化，拒绝合并旧基线')
          latest.dispatch_baseline = baselineFiles
          state.dispatch_baseline = baselineFiles
          if (docBaseline) latest.doc_baseline = docBaseline
          else delete latest.doc_baseline
        })
        audit('run', sessionId, {
          kind: 'dispatch_baseline',
          role,
          files: state.dispatch_baseline.length,
        })

        const snapshotFields = {
          snapshot_verifiable: excludedSnapshot.length === 0,
          ...(excludedSnapshot.length > 0 ? {
            snapshot_excluded: excludedSnapshot,
            snapshot_warning: snapshotWarning,
          } : {}),
        }
        if (a.run === true) {
          // 写入 prompt 文件，供主 Agent 读取后通过 subagent 工具派发
          const { file } = writeDispatchPrompt(sessionId, role, prompt, cwd)
          audit('run', sessionId, { kind: 'dispatch', role, prompt_file: file })
          return ok({
            ok: true,
            role,
            prompt,
            snapshot: entries,
            ...snapshotFields,
            run: {
              prompt_file: file,
              note: '主 Agent 请读取 prompt_file 内容，使用 subagent 工具按角色派发（executor=worker, auditor=reviewer）。执行完成后调用 save_agent_result 保存结果。',
            },
          })
        }

        return ok({ ok: true, role, prompt, snapshot: entries, ...snapshotFields, run: null })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  }
]

export { TOOLS }
