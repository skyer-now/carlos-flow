// audit 领域：真实工具实现与原始契约。
import {
  audit,
  bindAuditVersion,
  readAuditState,
  ok,
  fail,
  loadState,
  readAuditDetailed,
  verifyAuditChain,
  commitState,
  auditHashMode,
  buildContractPrompt,
  writeDispatchPrompt,
} from './shared.js'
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

        const cwd = args.cwd || process.cwd()
        // Auditor 纯 Diff 单向信道隔离（Prompt Diode）：
        // 物理过滤掉 executor 的思考历史与对话上下文，仅将任务卡目标、范围、验收标准、规则与纯 Diff 补丁喂入 Auditor；
        // 对齐 4KB 截断策略，防止超大改动打爆模型上下文
        let pureDiff = ''
        try {
          const diffProc = spawnSync('git', ['diff', 'HEAD', '-U3', '--no-color'], {
            cwd,
            encoding: 'utf8',
            timeout: 10000,
            windowsHide: true,
          })
          if (diffProc.status === 0 && diffProc.stdout) {
            const rawDiff = diffProc.stdout.trim()
            if (rawDiff) {
              const diffBuf = Buffer.from(rawDiff, 'utf8')
              if (diffBuf.length > 4096) {
                pureDiff = diffBuf.subarray(0, 4096).toString('utf8') + '\n\n…[Diff 补丁已折叠（超过 4KB 上限）；完整内容请通过 flow_read_artifact 切片读取]…'
              } else {
                pureDiff = rawDiff
              }
            }
          }
        } catch {}

        const res = { standards: null, spec: null }
        for (const axis of ['standards', 'spec']) {
          const prompt = buildContractPrompt('auditor', state.card, pureDiff ? `\n\n=== [Auditor 单向隔离信道: 当前真实代码 Diff 补丁] ===\n${pureDiff}` : '', axis)
          const { file } = writeDispatchPrompt(sid, 'auditor', prompt, cwd)
          res[axis] = { prompt, file }
        }
        return ok({ ok: true, ...res })
      } catch (e) {
        return fail(String(e))
      }
    },
  },
{
    name: 'flow_audit_submit',
    description:
      '保存某一审计轴（standards|spec）的结论与证据到会话状态。' +
      'PASS 裁定前必须两轴都提交，且各自绑定的 card_ts 与当前卡一致。同轴可重复提交（后者覆盖）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID' },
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
    },
    handler: async (args) => {
      try {
        const sid = args.sessionId || 'unknown'
        const state = readAuditState(sid)
        if (!state.card) return fail('无卡，无法提交审计轴结论')
        const axisCardTs = state.card_ts
        await commitState(sid, (latest) => {
          if (!latest.card || JSON.stringify([latest.card_ts, latest.card]) !== JSON.stringify([state.card_ts, state.card]))
            throw new Error('审计轴提交前任务卡已变化，旧轴结论未写入新卡')
          bindAuditVersion(sid, latest)
          latest.audit_axes[args.axis] = {
            verdict: args.verdict,
            findings: args.findings,
            evidence: args.evidence,
            // 绑定提交时的卡片：换卡后该轴证据立即失效，必须重审
            card_ts: axisCardTs,
            ts: Date.now(),
          }
          latest.audit_axes_ts = Date.now()
          state.audit_axes = latest.audit_axes
        })

        // 审计留痕：只落在 state 里的轴结论可被覆盖、不可追溯。
        // 因此补一条审计事件，回答「这条结论是谁在什么时候提交的」。
        // 只记结论与证据摘要，不整段拷贝 evidence（验证输出可能很长）。
        audit('decision', sid, {
          kind: 'audit_axis_submitted',
          axis: args.axis,
          verdict: args.verdict,
          findings: Array.isArray(args.findings) ? args.findings : [],
          has_evidence:
            typeof args.evidence === 'string' && args.evidence.trim() !== '',
          card_ts: state.card_ts,
        })
        const stored = [
          state.audit_axes.standards,
          state.audit_axes.spec,
        ].filter(Boolean).length
        return ok({ ok: true, axis: args.axis, stored_axes_count: stored })
      } catch (e) {
        return fail(String(e))
      }
    },
  },
{
    name: 'flow_audit_guard',
    description:
      '校验两轴是否已通过且证据齐全（与 flow_verdict 内的双轴门禁同口径）。' +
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
        // 口径与 flow_verdict 的双轴门禁完全一致：
        // 两轴都有 verdict（不能缺失/空）、card_ts 与当前卡一致、且无轴 FAIL。
        const axisOk = (a) =>
          ax && ax[a] && ax[a].verdict && ax[a].card_ts === state.card_ts
        if (!axisOk('standards') || !axisOk('spec')) {
          return fail(
            '两轴审计未齐或证据失效（需 flow_audit_axes 派发 + flow_audit_submit 两轴且 card_ts 与当前卡一致）',
          )
        }
        if (ax.standards.verdict === 'FAIL' || ax.spec.verdict === 'FAIL') {
          return fail(
            '两轴中至少一轴 FAIL（standards=' +
              ax.standards.verdict +
              ', spec=' +
              ax.spec.verdict +
              '）。',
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
