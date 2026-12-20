// audit 领域：真实工具实现与原始契约。
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  audit,
  preflightAuditEvent,
  preflightAuditInput,
  bindAuditVersion,
  readAuditState,
  ok,
  fail as baseFail,
  loadState,
  readAuditDetailed,
  verifyAuditChain,
  commitState,
  auditHashMode,
  buildContractPrompt,
  writeDispatchPrompt,
  resolveRepoRoot,
  FLOW_HOME,
} from './shared.js'
import { attachNext, nextForMessage } from '../friendly-guidance.js'
import { presentVerifyOutput } from '../verify-output.js'
import { redact } from '../redact.js'
import { analyzeStructure } from '../judge/structure.js'
import { inspectFailureMemory, failureMemoryWarnings } from '../failure-memory.js'
import { collectAssertionWarnings } from '../assertion-guard.js'

function audit_axis_submitted(args, axisCardTs, reqBatchId) {
  return {
    kind: 'audit_axis_submitted', axis: args.axis, verdict: args.verdict,
    findings: Array.isArray(args.findings) ? args.findings : [],
    has_evidence: typeof args.evidence === 'string' && args.evidence.trim() !== '',
    card_ts: axisCardTs, batch_id: reqBatchId,
  }
}

/**
 * 受限异步执行 Git 命令，带超时与输出截断保护（T14）
 */
function runGitAsync(args, targetCwd, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false

    const proc = spawn('git', args, {
      cwd: targetCwd,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { proc.kill() } catch {}
      resolve({ ok: false, status: -1, stdout, stderr: stderr + '\nGit 命令执行超时' })
    }, timeoutMs)

    proc.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    proc.stderr.on('data', (d) => { stderr += d.toString('utf8') })

    proc.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, status: -1, stdout, stderr: stderr + '\n' + (err?.message || String(err)) })
    })

    proc.on('close', (status) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: status === 0, status, stdout, stderr })
    })
  })
}
const fail = (message) => {
  const res = baseFail(message)
  const msg = message && typeof message === 'object' ? message.message : message
  return attachNext(res, nextForMessage(typeof msg === 'string' ? msg : ''))
}

const TOOLS = [
{
    name: 'flow_audit_axes',
    description:
      '派发两个并行审计 subagent（Standards 轴 / Spec 轴），生成两段审计合同 prompt。' +
      'executor 改动通过 flow_run_verify 与负对照后、落 PASS 裁定前必须先调用本工具。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID' },
        cwd: {
          type: 'string',
          description: '仓库工作目录，默认 process.cwd()',
        },
      },
    },
    handler: async (args) => {
      try {
        const sid = args.sessionId || 'unknown'
        const state = loadState(sid)
        if (!state.card) return fail('无卡，无法派发审计轴')

        // 校验工作区目录合法性（对齐 T14 约束）
        const cardProject = state.card.env && typeof state.card.env.project === 'string' ? state.card.env.project : ''
        const declaresWorktree = !!(state.card.env && state.card.env.worktree)
        let taskWorktree = null
        if (declaresWorktree) {
          const { resolveTaskWorkdir } = await import('../worktree.js')
          taskWorktree = resolveTaskWorkdir(state.card, { flowHome: FLOW_HOME })
          if (!taskWorktree) {
            return fail('任务卡声明的任务工作区未登记或不可用；拒绝派发审计。')
          }
          if (args.cwd && path.resolve(args.cwd) !== path.resolve(taskWorktree.path)) {
            return fail('显式 cwd 与任务卡绑定的工作区不一致；拒绝派发审计。')
          }
        }
        const targetCwd = args.cwd || (taskWorktree ? taskWorktree.path : null) || cardProject || process.cwd()

        // Auditor 纯 Diff 单向信道隔离（Prompt Diode，T14/T15）：
        // 物理过滤掉 executor 的思考历史与对话上下文，仅将任务卡目标、范围、验收标准、规则与纯 Diff 补丁喂入 Auditor；
        // 严格限定在任务卡声明的 scope 与 new_files 文件路径列表内，禁止全仓扫描导致无关改动或未授权文件泄露；
        // 使用受限异步 Git 采集，全量经过 redact 脱敏处理，4KB 截断预览，超长内容安全落地为受保护的工件；
        let pureDiff = ''
        let artifactInfo = null
        const scopeFiles = Array.isArray(state.card.scope) ? state.card.scope : []
        const newFiles = Array.isArray(state.card.new_files) ? state.card.new_files : []
        const acceptanceItems = Array.isArray(state.card.acceptance) ? state.card.acceptance : []
        const allTargets = [...new Set([...scopeFiles, ...newFiles])].filter((f) => typeof f === 'string' && f.trim() !== '')

        const gitDiffArgs = allTargets.length > 0
          ? ['diff', 'HEAD', '-U3', '--no-color', '--', ...allTargets]
          : ['diff', 'HEAD', '-U3', '--no-color', '--']
        const diffRes = await runGitAsync(gitDiffArgs, targetCwd, 15000)

        if (diffRes.ok && diffRes.stdout) {
          const rawDiff = diffRes.stdout.trim()
          if (rawDiff) {
            // 对采集到的 Diff 内容强制进行全量凭据与敏感信息脱敏（redact）
            const redactedDiff = redact(rawDiff)
            const diffBuf = Buffer.from(redactedDiff, 'utf8')
            if (diffBuf.length > 4096) {
              // 超过 4KB，存为受保护的会话工件供按需读取
              try {
                const presented = await presentVerifyOutput(
                  { ok: true, exitCode: 0, stdout: redactedDiff, stderr: '' },
                  { flowHome: FLOW_HOME, sessionId: sid, outputHash: 'audit-diff-' + Date.now() },
                )
                if (presented.output_metadata?.artifact?.path) {
                  artifactInfo = presented.output_metadata.artifact
                }
              } catch {}
              pureDiff = diffBuf.subarray(0, 4096).toString('utf8') +
                (artifactInfo ? `\n\n…[Diff 补丁已折叠（超过 4KB 上限）；完整内容请通过 flow_read_artifact 切片读取句柄: ${artifactInfo.path}]…` : '\n\n…[Diff 补丁已折叠（超过 4KB 上限）]…')
            } else {
              pureDiff = redactedDiff
            }
          }
        }

        // 结构侵蚀度量（非阻塞）
        const structureMetrics = analyzeStructure(pureDiff, allTargets)

        // 按任务卡档位决定派出轴
        // read_only / single_file → 只派 spec；cross_module / sensitive → 交叉复核两轴
        function resolveAuditAxes(tier) {
          if (tier === 'read_only' || tier === 'single_file') return ['spec']
          return ['standards', 'spec']
        }
        const resolvedAxes = resolveAuditAxes(state.tier)

        // T16/T17: 生成批次身份并自动生成材料条目与验收条目
        const batchId = `batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

        const coverageItems = allTargets.map((f, i) => ({
          file_id: `f${i + 1}`,
          path: f,
          is_new: newFiles.includes(f),
        }))

        const acceptanceMap = acceptanceItems.map((a, i) => ({
          acceptance_id: `a${i + 1}`,
          item: a,
        }))

        const batchObj = {
          batch_id: batchId,
          card_ts: state.card_ts,
          files: coverageItems,
          acceptance: acceptanceMap,
          structure: structureMetrics,
          axes: resolvedAxes,
          artifact_sha256: artifactInfo?.sha256 || null,
          issued_at: Date.now(),
        }

        // 短锁内持久化 audit_batch 批次身份，并重置两轴结论
        await commitState(sid, (latest) => {
          if (!latest.card || latest.card_ts !== state.card_ts) {
            throw new Error('卡片状态在批次签发期间已改变，拒绝签发')
          }
          latest.audit_batch = batchObj
          latest.audit_axes = { standards: null, spec: null }
          latest.audit_axes_ts = 0
          bindAuditVersion(sid, latest)
        })

        // 自动 WARN 提醒：断言/测试完整性 + 历史重复失败升级建议；只附在审查 Prompt，不改变任何门禁结论。
        let assertionWarnings = []
        try {
          assertionWarnings = collectAssertionWarnings({ sessionId: sid, state, cwd: targetCwd, flowHome: FLOW_HOME }).warnings || []
        } catch { assertionWarnings = [] }
        let memoryWarnings = []
        try { memoryWarnings = failureMemoryWarnings({ flowHome: FLOW_HOME, cwd: targetCwd }) } catch { memoryWarnings = [] }
        const autoWarnLines = [
          ...assertionWarnings.map((w) => `- [${w.code}] ${w.file || ''} ${w.message}`.trim()),
          ...memoryWarnings.map((w) => `- [${w.source || 'failure-memory'}] ${w.finding}`),
        ]
        const autoWarnBlock = autoWarnLines.length
          ? `\n\n=== [自动 WARN 提醒（不改变审查结论，仅需核实）] ===\n${autoWarnLines.join('\n')}`
          : ''
        const res = { standards: null, spec: null }
        for (const axis of resolvedAxes) {
          const prompt = buildContractPrompt(
            'auditor',
            state.card,
            (pureDiff ? `\n\n=== [Auditor 单向隔离信道: 当前真实代码 Diff 补丁] ===\n${pureDiff}` : '') + autoWarnBlock,
            { axis },
          )
          const { file } = writeDispatchPrompt(sid, 'auditor', prompt, targetCwd, { axis })
          res[axis] = { prompt, file }
        }
        return ok({
          ok: true,
          batch_id: batchId,
          coverage: {
            files: coverageItems,
            acceptance: acceptanceMap,
          },
          ...res,
          structure: structureMetrics,
          axes: resolvedAxes,
          ...(assertionWarnings.length ? { assertion_warnings: assertionWarnings } : {}),
          ...(memoryWarnings.length ? { failure_memory_warnings: memoryWarnings } : {}),
          ...((!structureMetrics.unanalyzable) &&
              (structureMetrics.cc_added > 20 || structureMetrics.dup_lines > 30)
            ? { structure_warn: `本轮新增圈复杂度 ${structureMetrics.cc_added}，重复行 ${structureMetrics.dup_lines}` }
            : {}),
          ...(artifactInfo ? { artifact: artifactInfo } : {}),
        })
      } catch (e) {
        return fail(String(e))
      }
    },
  },
{
    name: 'flow_audit_submit',
    description:
      '保存某一审计轴（standards|spec）的结论与证据到会话状态。' +
      'PASS 裁定前必须两轴都提交，且各自绑定的 card_ts 与当前卡一致。同轴可重复提交（后者覆盖）。' +
      '必须携带有效的 batch_id 进行审查批次强校验；支持 coverage_disposition 覆盖处置回执（T16/T17）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID' },
        batch_id: { type: 'string', description: 'flow_audit_axes 签发的审查批次 ID（必填）' },
        coverage_disposition: {
          type: 'object',
          description: '自动覆盖处置回执字典，如 { files: { f1: "reviewed" }, acceptance: { a1: "verified_pass" } }',
        },
        axis: {
          type: 'string',
          enum: ['standards', 'spec'],
          description: '审计轴',
        },
        verdict: {
          type: 'string',
          enum: ['PASS', 'FAIL', 'WARN'],
          description: '轴判定；WARN=坏味道等 judgement call，不硬拦',
        },
        findings: {
          type: 'array',
          items: { type: 'string' },
          description: '每条含 file:line 或证据',
        },
        evidence: { type: 'string', description: '实跑命令输出 / diff 摘录' },
      },
      required: ['batch_id', 'axis', 'verdict'],
    },
    handler: async (args) => {
      try {
        const sid = args.sessionId || 'unknown'
        const state = readAuditState(sid)
        if (!state.card) return fail('无卡，无法提交审计轴结论')
        let axisCardTs = state.card_ts
        let reqBatchId = typeof args.batch_id === 'string' ? args.batch_id.trim() : null
        if (!reqBatchId) {
          return fail('缺少必填字段 batch_id。请先调用 flow_audit_axes 取得当前任务卡签发的有效审查批次 ID 后重审。')
        }
        let currentBatch = state.audit_batch
        if (!currentBatch || currentBatch.batch_id !== reqBatchId || currentBatch.card_ts !== axisCardTs) {
          return fail(`审查批次已失效或与当前任务卡不匹配（传入=${reqBatchId}，当前=${currentBatch?.batch_id || '无'}）。请重新调用 flow_audit_axes 取得最新批次后重审。`)
        }

        // evidence 不写入事件全文，仍按实际保存的脱敏表示限制容量；不得静默截断。
        preflightAuditInput({ findings: args.findings, evidence: args.evidence, coverage_disposition: args.coverage_disposition })

        // sensitive 档位强制 coverage_disposition
        const submitState = loadState(sid)
        if (submitState.tier === 'sensitive' && !args.coverage_disposition) {
          return fail('sensitive 档位改动必须提交 coverage_disposition')
        }

        let event = null
        await commitState(sid, (latest) => {
          if (!latest.card) throw new Error('无卡，无法提交审计轴结论')
          // 若在短锁前发生真实换卡（如并发接纳对手B），采用最新接纳卡与批次核验
          if (latest.card_ts !== axisCardTs && latest.audit_batch?.batch_id === reqBatchId && latest.audit_batch?.card_ts === latest.card_ts) {
            axisCardTs = latest.card_ts
            currentBatch = latest.audit_batch
          }
          if (JSON.stringify([latest.card_ts, latest.card]) !== JSON.stringify([axisCardTs, latest.card]))
            throw new Error('审计轴提交前任务卡已变化，旧轴结论未写入新卡')
          if (!latest.audit_batch || latest.audit_batch.batch_id !== reqBatchId || latest.audit_batch.card_ts !== axisCardTs) {
            throw new Error('审计轴提交前审查批次已刷新或失效，旧批次结论拒绝写入')
          }
          bindAuditVersion(sid, latest)
          latest.audit_axes = latest.audit_axes || { standards: null, spec: null }
          latest.audit_axes[args.axis] = {
            verdict: args.verdict,
            findings: args.findings,
            evidence: args.evidence,
            batch_id: reqBatchId,
            coverage_disposition: args.coverage_disposition && typeof args.coverage_disposition === 'object' ? args.coverage_disposition : null,
            // 绑定提交时的卡片：换卡后该轴证据立即失效，必须重审
            card_ts: axisCardTs,
            ts: Date.now(),
          }
          latest.audit_axes_ts = Date.now()
          state.audit_axes = latest.audit_axes
          state.card_ts = latest.card_ts
          event = audit_axis_submitted(args, axisCardTs, reqBatchId)
          preflightAuditEvent('decision', sid, event)
        })

        // 审计留痕：只落在 state 里的轴结论可被覆盖、不可追溯。
        // 因此补一条审计事件，回答「这条结论是谁在什么时候提交的」。
        // 只记结论与证据摘要，不整段拷贝 evidence（验证输出可能很长）。
        audit('decision', sid, event)
        const stored = [
          state.audit_axes.standards,
          state.audit_axes.spec,
        ].filter(Boolean).length
        return ok({
          ok: true,
          axis: args.axis,
          batch_id: reqBatchId,
          stored_axes_count: stored,
        })
      } catch (e) {
        return fail(String(e && e.message ? e.message : e))
      }
    },
  },
{
    name: 'flow_audit_guard',
    description:
      '校验两轴是否已通过且证据齐全（与 flow_verdict 内的交叉复核门禁同口径）。' +
      '主 Agent 落 PASS 前可主动自查；flow_verdict 不受此调用影响，仍会再拦一道。',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', description: '会话 ID' } },
    },
    handler: async (args) => {
      try {
        const sid = args.sessionId || 'unknown'
        const state = loadState(sid)
        const ax = state.audit_axes
        // 口径与 flow_verdict 的交叉复核门禁完全一致：
        // 两轴都有 verdict（不能缺失/空）、card_ts 与当前卡一致、且无轴 FAIL。
        const axisOk = (a) =>
          ax && ax[a] && ax[a].verdict && ax[a].card_ts === state.card_ts
        // 与 flow_verdict 同口径：只要求本批次实际派发的轴（single_file / read_only 只派 spec）
        const requiredAxes = Array.isArray(state.audit_batch?.axes) && state.audit_batch.axes.length > 0
          ? state.audit_batch.axes
          : ['standards', 'spec']
        const missingAxes = requiredAxes.filter((x) => !axisOk(x))
        if (missingAxes.length > 0) {
          return fail(
            '两轴审计未齐或证据失效（缺：' + missingAxes.join('、') +
              '；需 flow_audit_axes 派发 + flow_audit_submit 提交且 card_ts 与当前卡一致）',
          )
        }
        // fail-closed：任一已提交轴判 FAIL 都拦（与 flow_verdict 同口径）
        const failedAxes = ['standards', 'spec'].filter((x) => ax && ax[x] && ax[x].card_ts === state.card_ts && ax[x].verdict === 'FAIL')
        if (failedAxes.length > 0) {
          return fail(
            '审查轴中至少一轴 FAIL（' +
              ['standards', 'spec'].filter((x) => ax && ax[x]).map((x) => x + '=' + ax[x].verdict).join(', ') + '）。',
          )
        }
        return ok({ ok: true })
      } catch (e) {
        return fail(String(e))
      }
    },
  },
{
    name: 'flow_audit',
    description:
      '读取审计流水（gate-audit/*.jsonl），返回事件列表与按 type / kind 的统计。可按 sessionId、type（run/finding/decision/resolution）、日期过滤。' +
      '不给 sessionId 则聚合全部会话。用于复核“到底派发了什么、改了什么、谁批的”，也用于事后追溯。' +
      '默认只返回最近 20 条（带截断元信息）；用 offset 翻页，或用 all:true 显式取全部。' +
      '同时可验证审计链完整性（verifyChain 始终校验全部记录，不受 limit/offset 影响）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID；不传则聚合全部' },
        type: {
          type: 'string',
          description: '事件类型过滤：run / finding / decision / resolution',
        },
        limit: {
          type: 'number',
          description: '本页最多返回多少条（默认 20；忽略 all:true）',
        },
        offset: {
          type: 'number',
          description: '从最新一条往前跳过多少条再取（默认 0，用于翻页）',
        },
        all: {
          type: 'boolean',
          description: 'true = 显式请求全部事件（不截断；数据多时载荷很大，慎用）',
        },
        date: { type: 'string', description: 'YYYY-MM-DD，默认今天' },
        verifyChain: { type: 'boolean', description: '是否验证审计链完整性（全量）' },
        fields: {
          type: 'array',
          items: { type: 'string' },
          description: '可选字段投影列表（如 ["ok", "total", "events", "by_type"]），按需精简返回',
        },
      },
    },
    handler: async (args) => {
      try {
        const a = args || {}
        // carlos_review(action:"lessons") 的内部只读查询：不新增顶层工具，也不改 flow_audit 的既有契约。
        if (a.type === 'failure_memory_lessons') {
          const cwd = typeof a.cwd === 'string' && a.cwd.trim() ? a.cwd : process.cwd()
          const inspected = inspectFailureMemory({ flowHome: FLOW_HOME, cwd })
          return ok({ ...inspected, view: 'failure_memory' })
        }
        const opts = {}
        if (a.sessionId != null && a.sessionId !== '')
          opts.sessionId = a.sessionId
        if (a.type != null && a.type !== '') opts.type = a.type
        if (typeof a.date === 'string' && a.date !== '') opts.date = a.date

        // 分页口径：审计文件是“追加写”，readAuditDetailed 的 cap 保留**最近 N 条**。
        // 所以 offset=20&limit=20 需要请求 cap=41，再切掉最新的 20 条与那 1 条探测记录。
        const DEFAULT_AUDIT_LIMIT = 20
        const wantAll = a.all === true
        const rawLimit = typeof a.limit === 'number' && Number.isFinite(a.limit) ? a.limit : DEFAULT_AUDIT_LIMIT
        const limit = wantAll ? Infinity : Math.max(0, Math.floor(rawLimit))
        const offset = typeof a.offset === 'number' && Number.isFinite(a.offset) ? Math.max(0, Math.floor(a.offset)) : 0
        // 全量请求：不传 limit，让 state 层不设上限（保持“显式 all 才能拿全部”）。
        if (wantAll) {
          // 不写 opts.limit
        } else if (limit === 0) {
          opts.limit = 0
        } else {
          opts.limit = offset + limit + 1
        }

        const readResult = readAuditDetailed(opts)
        const scanned = readResult.rows
        let page = []
        let hasMore = false
        if (!wantAll && limit > 0) {
          const end = Math.max(0, scanned.length - offset)
          const start = Math.max(0, end - limit)
          page = scanned.slice(start, end)
          hasMore = scanned.length > offset + limit
        } else {
          page = wantAll ? scanned : []
          hasMore = false
        }

        const by_type = {}
        const by_kind = {}
        for (const row of page) {
          const t = row.type || 'none'
          by_type[t] = (by_type[t] || 0) + 1
          const k = row.kind || 'none'
          by_kind[k] = (by_kind[k] || 0) + 1
        }

        let chainResult = null
        if (a.verifyChain) {
          // 链校验必须看到全部记录：显式剔除分页参数，避免“校验了被截断的尾部”却报 ok。
          const chainOpts = { ...opts }
          delete chainOpts.limit
          chainResult = verifyAuditChain(chainOpts)
        }

        return ok({
          ok: readResult.complete,
          complete: readResult.complete,
          readErrors: readResult.readErrors,
          invalidLines: readResult.invalidLines,
          empty: readResult.empty,
          coverage: readResult.coverage,
          // total 是“本次实际扫描到的事件数”，不冒充全量总数。
          total: scanned.length,
          total_is_lower_bound: hasMore,
          limit: wantAll ? 'all' : limit,
          offset,
          returned: page.length,
          has_more: hasMore,
          truncated: hasMore,
          stats_scope: 'page',
          by_type,
          by_kind,
          events: page,
          chain: chainResult,
          mode: auditHashMode(),
          ...(hasMore
            ? { next: { offset: offset + page.length, limit: wantAll ? 'all' : limit } }
            : {}),
        }, { fields: Array.isArray(a.fields) && a.fields.length > 0 ? a.fields : null })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
]
export { TOOLS }
