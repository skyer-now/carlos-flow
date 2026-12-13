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

const TOOLS = [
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
  }
]

export { TOOLS }
