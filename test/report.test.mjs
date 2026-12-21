// 工作流报告 W1：范围/格式解析、只读有界采集、固定口径聚合与 Markdown 渲染。
import './_isolate-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { startMcpClient } from './_mcp-client.mjs'
import {
  aggregateReport,
  buildNextSuggestions,
  buildSummaryLines,
  collectAuditEvents,
  collectStateSnapshots,
  collectUsageDenials,
  generateWorkflowReport,
  localDateKey,
  renderHtml,
  safeWriteReport,
  normalizeReportFormat,
  normalizeReportRange,
  parseReportRequest,
  renderMarkdown,
  resolveReportPeriod,
  sanitizeGoal,
} from '../src/report.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-report-w1-'))
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} })

function localIso(y, month, d, h = 0, min = 0, sec = 0) {
  return new Date(y, month - 1, d, h, min, sec, 0).toISOString()
}

function makeDir(name) {
  const dir = path.join(tmp, `${name}-${Math.random().toString(16).slice(2)}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n', 'utf8')
}

function baseEvent(type, kind, sid, ts, extra = {}) {
  return { ts, type, kind, sessionID: sid, platform: 'opencode', ...extra }
}

function collectFixture(name, rows, start, end, bounds = {}) {
  const auditDir = makeDir(name)
  writeJsonl(path.join(auditDir, '2026-12-21.jsonl'), rows)
  return { auditDir, result: collectAuditEvents({ auditDir, start, end, bounds }) }
}

test('范围与格式：全部别名、默认值与非法值明确拒绝', () => {
  for (const alias of ['今天', '当天', '今日', 'today', ' TODAY ']) assert.equal(normalizeReportRange(alias), 'today')
  for (const alias of ['最近三天', '三天', '3天', '近三天', '最近3天', '近3天', '3d']) assert.equal(normalizeReportRange(alias), '3d')
  for (const alias of ['最近一周', '一周', '7天', '近一周', '最近7天', '近7天', 'week', '7d']) assert.equal(normalizeReportRange(alias), 'week')
  for (const alias of ['最近一月', '一月', '30天', '近一月', '最近30天', '近30天', '一个月', 'month', '30d']) assert.equal(normalizeReportRange(alias), 'month')
  for (const alias of ['安装以来', '全部', '所有', '历史', '从安装以来', 'all']) assert.equal(normalizeReportRange(alias), 'all')
  assert.equal(normalizeReportRange(), 'today')
  assert.equal(normalizeReportRange('  '), 'today')
  assert.throws(() => normalizeReportRange('去年'), /未知时间范围/)
  assert.equal(normalizeReportFormat(), 'html')
  assert.equal(normalizeReportFormat('HTML'), 'html')
  assert.equal(normalizeReportFormat('md'), 'md')
  assert.equal(normalizeReportFormat('Markdown'), 'md')
  assert.throws(() => normalizeReportFormat('pdf'), /未知输出格式/)
})

test('时间范围边界：本地自然日、3/7/30 天含今天、安装以来最早记录', () => {
  const now = new Date(2026, 11, 21, 9, 30, 0, 0)
  const today = resolveReportPeriod('today', now)
  assert.equal(today.start_local, '2026-12-21 00:00')
  assert.equal(today.end_local, '2026-12-21 09:30')
  const three = resolveReportPeriod('3d', now)
  assert.equal(three.start_local, '2026-12-19 00:00')
  const week = resolveReportPeriod('week', now)
  assert.equal(week.start_local, '2026-12-15 00:00')
  const month = resolveReportPeriod('month', now)
  assert.equal(month.start_local, '2026-11-22 00:00')
  const earliest = new Date(2026, 10, 3, 8, 0, 0, 0).getTime()
  const all = resolveReportPeriod('all', now, earliest)
  assert.equal(all.start_ms, earliest)
  assert.equal(all.end_ms, now.getTime())
  // 跨年边界
  const newYear = resolveReportPeriod('3d', new Date(2027, 0, 1, 0, 5, 0, 0))
  assert.equal(newYear.start_local, '2026-12-30 00:00')
  // 空记录安装以来不伪造更早时间
  const allEmpty = resolveReportPeriod('all', now, null)
  assert.equal(allEmpty.start_ms, now.getTime())
})

test('请求解析：固定口令、自然语言、默认值，信息问题不触发', () => {
  assert.deepEqual(parseReportRequest('/工作流报告 今天 html'), { triggered: true, fixed: true, range: 'today', format: 'html' })
  assert.deepEqual(parseReportRequest('／工作流报告 最近一周 md'), { triggered: true, fixed: true, range: 'week', format: 'md' })
  assert.deepEqual(parseReportRequest('/工作流报告 安装以来'), { triggered: true, fixed: true, range: 'all', format: 'html' })
  assert.throws(() => parseReportRequest('/工作流报告 今天 pdf'), /无法识别的工作流报告参数/)
  assert.throws(() => parseReportRequest('/工作流报告 今天 明天'), /无法识别的工作流报告参数/)

  assert.deepEqual(parseReportRequest('生成今天的工作流报告'), { triggered: true, fixed: false, range: 'today', format: 'html' })
  assert.deepEqual(parseReportRequest('把最近一周的工作流报告输出为 Markdown'), { triggered: true, fixed: false, range: 'week', format: 'md' })
  assert.deepEqual(parseReportRequest('帮我汇总安装以来的工作流报告'), { triggered: true, fixed: false, range: 'all', format: 'html' })
  assert.deepEqual(parseReportRequest('导出最近一月的工作流报告为 HTML'), { triggered: true, fixed: false, range: 'month', format: 'html' })
  assert.equal(parseReportRequest('什么是工作流报告').triggered, false)
  assert.equal(parseReportRequest('工作流报告怎么写').triggered, false)
  assert.equal(parseReportRequest('如何生成工作流报告').triggered, false)
  assert.equal(parseReportRequest('今天天气不错').triggered, false)
  assert.throws(() => parseReportRequest('生成最近两周的工作流报告'), /无法识别这个时间范围/)
  assert.throws(() => parseReportRequest('生成今天的工作流报告，输出 html 和 markdown'), /一次只能选择一种报告格式/)
})

test('只读采集：分片合并、事件本地日过滤、坏行/超预算/截断尾如实计数', () => {
  const auditDir = makeDir('audit-shards')
  fs.writeFileSync(path.join(auditDir, '2026-12-20.jsonl'), [
    // 文件日期与事件本地日不一致：归日按 ts，不按文件名
    JSON.stringify(baseEvent('decision', 'accepted', 's-cross', localIso(2026, 12, 21, 0, 5), { goal: '跨日事件', card_ts: 11 })),
    '{"broken":',
  ].join('\n') + '\n')
  fs.writeFileSync(path.join(auditDir, '2026-12-20.1.jsonl'), [
    JSON.stringify(baseEvent('decision', 'accepted', 's-old', localIso(2026, 12, 20, 23, 59), { goal: '昨天', card_ts: 10 })),
  ].join('\n') + '\n')
  fs.writeFileSync(path.join(auditDir, '2026-12-21.jsonl'), [
    JSON.stringify(baseEvent('decision', 'accepted', 's-today', localIso(2026, 12, 21, 8, 0), { goal: '今天', card_ts: 12 })),
    '{"broken":',
    // 无换行结尾的截断尾行（即使看起来是 JSON 也跳过）
    JSON.stringify(baseEvent('decision', 'accepted', 's-tail', localIso(2026, 12, 21, 8, 1), { goal: '截断', card_ts: 13 })),
  ].join('\n'))
  fs.writeFileSync(path.join(auditDir, 'not-audit.jsonl'), 'not used\n')

  const now = new Date(2026, 11, 21, 9, 30)
  const start = resolveReportPeriod('today', now).start_ms
  const end = now.getTime()
  const today = collectAuditEvents({ auditDir, start, end })
  assert.equal(today.stats.files_scanned, 1)
  assert.equal(today.events.length, 1)
  assert.equal(today.events[0].id_short.startsWith('S-'), true)
  assert.equal(today.events.some((e) => e.goal?.includes('截断')), false)
  assert.ok(today.warnings.some((w) => w.startsWith('audit_truncated_tail')))
  assert.ok(today.warnings.some((w) => w.startsWith('audit_invalid_lines')))
  assert.equal(today.partial, true)

  const both = collectAuditEvents({ auditDir, start: resolveReportPeriod('3d', now).start_ms, end })
  assert.equal(both.events.length, 3)
  const days = both.events.map((e) => e.ts).sort()
  assert.equal(days.length, 3)
  assert.ok(both.events.some((e) => e.goal === '昨天'))
  assert.ok(both.events.some((e) => e.goal === '跨日事件'))

  // 超事件预算：只取前 1 条并标 partial
  const limited = collectAuditEvents({ auditDir, start, end, bounds: { maxEvents: 1, maxLines: 100 } })
  assert.ok(limited.events.length <= 1)
  // 超单行预算：超大行被跳过并记警告
  const auditBig = makeDir('audit-big-line')
  fs.writeFileSync(path.join(auditBig, '2026-12-21.jsonl'), JSON.stringify(baseEvent('decision', 'accepted', 's-big', localIso(2026, 12, 21, 8), { goal: 'x'.repeat(500) })) + '\n')
  const oversize = collectAuditEvents({ auditDir: auditBig, start, end, bounds: { maxLineBytes: 32 } })
  assert.equal(oversize.events.length, 0)
  assert.ok(oversize.warnings.some((w) => w.startsWith('audit_line_too_large')))
  // 缺目录：正常空结果，不抛错
  const missing = collectAuditEvents({ auditDir: path.join(tmp, 'no-such-audit'), start, end })
  assert.equal(missing.events.length, 0)
  assert.equal(missing.stats.missing_dir, true)
})

test('状态快照采集：脱敏白名单、复合目录、损坏/链接跳过且有界', () => {
  const runsDir = makeDir('runs')
  const put = (dirName, state, raw) => {
    const dir = path.join(runsDir, dirName)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'state.json'), raw !== undefined ? raw : JSON.stringify(state))
  }
  put('sid-pass', {
    card_ts: 101,
    card: {
      goal: '完成登录修复 C:/Users/alice/private/app.js sk-' + 'a'.repeat(32) + ' <script>alert(1)</script>',
      quote: '用户原话秘密',
      scope: ['C:/Users/alice/private/app.js'],
      verify: { cmd: 'npm test -- secret-command' },
    },
    verdict: 'PASS',
    completed_ok: true,
    stale: false,
    activation_pending: [],
    last_verify: { ok: true, cmd: 'secret-command', card_ts: 101 },
    audit_axes: { standards: { verdict: 'PASS' }, spec: { verdict: 'PASS' } },
  })
  put('sid-fail_ab12cd34', {
    card_ts: 102,
    card: { goal: '未通过任务', quote: '秘密原话', scope: ['/home/alice/project/a.js'] },
    verdict: null,
    stale: false,
    activation_pending: ['scope'],
    last_verify: { ok: false, cmd: 'secret' },
  })
  put('sid-broken', {}, '{bad json')
  // state.json 是目录：非普通文件跳过
  const dirFile = path.join(runsDir, 'sid-dirfile', 'state.json')
  fs.mkdirSync(dirFile, { recursive: true })

  const res = collectStateSnapshots({ runsDir })
  assert.equal(res.stats.states, 2)
  assert.equal(res.stats.invalid_states, 1)
  assert.ok(res.warnings.some((w) => w.startsWith('state_invalid')))
  assert.ok(res.warnings.some((w) => w.startsWith('state_non_regular_skipped')))
  const pass = res.states.find((s) => s.card_ts === 101)
  assert.ok(pass)
  assert.equal(pass.verdict, 'PASS')
  assert.equal(pass.has_card, true)
  assert.equal(pass.goal.length <= 60, true)
  assert.equal(pass.goal.includes('alice'), false)
  assert.equal(pass.goal.includes('sk-'), false)
  // 复合目录 <sid>_<hash> 归并到 base sid
  const composite = res.states.find((s) => s.card_ts === 102)
  assert.ok(composite)
  assert.equal(composite.id_short, res.states.find((s) => s.card_ts === 102).id_short)
  // 原始敏感内容不在投影对象里
  const serialized = JSON.stringify(res.states)
  assert.equal(serialized.includes('用户原话秘密'), false)
  assert.equal(serialized.includes('secret-command'), false)
  assert.equal(serialized.includes('C:/Users/alice'), false)
  assert.equal(serialized.includes('/home/alice'), false)

  // 无目录容忍
  const none = collectStateSnapshots({ runsDir: path.join(tmp, 'missing-runs') })
  assert.equal(none.states.length, 0)
  assert.equal(none.stats.missing_dir, true)
})

test('聚合指标、拦截分类、任务明细与 Markdown 共用模型', () => {
  const rows = [
    baseEvent('decision', 'accepted', 's1', localIso(2026, 12, 21, 9, 0), { goal: '修复登录接口', card_ts: 1001 }),
    baseEvent('decision', 'accepted', 's2', localIso(2026, 12, 21, 9, 1), { goal: '更新文档 C:/Users/bob/secret/doc.md sk-' + 'b'.repeat(32) + ' <script>x</script>', card_ts: 1002 }),
    baseEvent('decision', 'accepted', 's3', localIso(2026, 12, 21, 9, 2), { goal: '仅日志任务 C:/Users/carol/private/app.js sk-' + 'c'.repeat(32) + ' <script>x</script>', card_ts: 1003 }),
    baseEvent('resolution', 'verdict', 's1', localIso(2026, 12, 21, 9, 5), { verdict: 'PASS', role: 'auditor', card_ts: 1001 }),
    baseEvent('resolution', 'verdict', 's3', localIso(2026, 12, 21, 9, 6), { verdict: 'PASS', role: 'auditor', card_ts: 1003 }),
    baseEvent('resolution', 'verdict', 's2', localIso(2026, 12, 21, 9, 7), { verdict: 'DIRECTION', role: 'auditor', card_ts: 1002 }),
    baseEvent('run', 'snapshot', 's1', localIso(2026, 12, 21, 9, 3), { ok: true, role: 'executor', card_ts: 1001 }),
    baseEvent('run', 'snapshot', 's2', localIso(2026, 12, 21, 9, 4), { ok: true, role: 'auditor', card_ts: 1002 }),
    baseEvent('run', 'snapshot', 's3', localIso(2026, 12, 21, 9, 4), { ok: true, role: 'reviewer', card_ts: 1003 }),
    baseEvent('run', 'falsify', 's1', localIso(2026, 12, 21, 9, 4), { verdict: 'meaningful', card_ts: 1001 }),
    baseEvent('run', 'verify_result', 's1', localIso(2026, 12, 21, 9, 4), { ok: true, exitCode: 0, card_ts: 1001 }),
    baseEvent('run', 'verify_result', 's2', localIso(2026, 12, 21, 9, 4), { ok: false, exitCode: 1, card_ts: 1002 }),
    baseEvent('decision', 'scope_violation', 's1', localIso(2026, 12, 21, 9, 8), { violations: ['a'], introduced: ['a'] }),
    baseEvent('decision', 'verdict_denied', 's2', localIso(2026, 12, 21, 9, 9), { standards: 'FAIL', spec: 'PASS' }),
    baseEvent('decision', 'verify_loop_blocked', 's2', localIso(2026, 12, 21, 9, 10), {}),
    baseEvent('decision', 'command_denied', 's2', localIso(2026, 12, 21, 9, 11), { reason: '命令原文 canary-command' }),
    baseEvent('decision', 'bypass_denied', 's2', localIso(2026, 12, 21, 9, 12), {}),
    baseEvent('decision', 'blocked', 's2', localIso(2026, 12, 21, 9, 13), { reason: '原始原因 canary-reason' }),
    baseEvent('finding', 'dangerous_shell', 's2', localIso(2026, 12, 21, 9, 14), { command: 'rm -rf /' }),
  ]
  const { auditDir, result } = collectFixture('agg', rows, new Date(2026, 11, 21, 0, 0).getTime(), new Date(2026, 11, 21, 9, 30).getTime())
  assert.equal(result.warnings.length, 0)

  const runsDir = makeDir('agg-runs')
  const putState = (dirName, state) => {
    fs.mkdirSync(path.join(runsDir, dirName), { recursive: true })
    fs.writeFileSync(path.join(runsDir, dirName, 'state.json'), JSON.stringify(state))
  }
  putState('s1', {
    card_ts: 1001, card: { goal: '修复登录接口', quote: '原话不可入报告', scope: ['src/a.js'] },
    verdict: 'PASS', completed_ok: true, stale: false, activation_pending: [],
    last_verify: { ok: true, cmd: 'npm test', card_ts: 1001 },
    last_falsify: { verdict: 'meaningful', card_ts: 1001 },
    audit_axes: { standards: { verdict: 'PASS' }, spec: { verdict: 'PASS' } },
  })
  putState('s2', {
    card_ts: 1002, card: { goal: '更新文档', quote: '原话不可入报告', scope: ['docs/guide.md'] },
    verdict: 'DIRECTION', completed_ok: false, stale: false, activation_pending: [],
    last_verify: { ok: false, cmd: 'secret-verify-cmd', card_ts: 1002 },
    last_falsify: { verdict: 'not_meaningful', card_ts: 1002 },
  })
  const snapshots = collectStateSnapshots({ runsDir })
  assert.equal(snapshots.states.length, 2)

  const now = new Date(2026, 11, 21, 9, 30)
  const period = resolveReportPeriod('today', now)
  // 仅用今天：事件文件 2026-12-21；文件选择按日期，事件按区域过滤
  const model = aggregateReport({
    events: result.events,
    states: snapshots.states,
    start: period.start_ms,
    end: period.end_ms,
    range: 'today',
    format: 'html',
    now,
    partial: result.partial || snapshots.partial,
    warnings: [...result.warnings, ...snapshots.warnings],
  })
  assert.equal(model.metrics.conversations, 3)
  assert.equal(model.metrics.tasks, 3)
  assert.equal(model.metrics.dispatched, 2)
  assert.equal(model.metrics.verify_passed, 1)
  assert.equal(model.metrics.reverse_verified, 1)
  assert.equal(model.metrics.approved, 2)
  assert.equal(model.metrics.unapproved, 1)
  assert.equal(model.metrics.blocked, 7)
  assert.equal(model.blocked_categories.reduce((n, x) => n + x.count, 0), 7)
  assert.equal(model.blocked_categories.find((x) => x.category === '改了允许范围外的文件').count, 1)
  assert.equal(model.blocked_categories.find((x) => x.category === '审核条件未满足').count, 1)
  assert.equal(model.blocked_categories.find((x) => x.category === '检查或反向验证未通过').count, 1)
  assert.equal(model.blocked_categories.find((x) => x.category === '危险操作 / 没建任务就改动').count, 2)
  assert.equal(model.blocked_categories.find((x) => x.category === '授权或免检不允许').count, 1)
  assert.equal(model.blocked_categories.find((x) => x.category === '其他规则拦截').count, 1)
  assert.equal(model.empty, false)
  assert.equal(model.partial, false)
  assert.deepEqual(model.platforms, [{ name: 'OpenCode', count: 3 }])
  assert.equal(model.trend.length, 1)
  assert.deepEqual({ date: model.trend[0].date, new_tasks: model.trend[0].new_tasks, approved: model.trend[0].approved, blocked: model.trend[0].blocked, verify_passed: model.trend[0].verify_passed }, { date: '2026-12-21', new_tasks: 3, approved: 2, blocked: 7, verify_passed: 1 })

  const s1Task = model.tasks.find((t) => t.goal === '修复登录接口')
  assert.ok(s1Task)
  assert.equal(s1Task.status, '审核通过')
  assert.equal(s1Task.id_short.startsWith('S-'), true)
  assert.equal(s1Task.source, 'state')
  const s2Task = model.tasks.find((t) => t.goal.startsWith('更新文档'))
  assert.ok(s2Task)
  assert.equal(s2Task.status, '审核不通过')
  assert.equal(s2Task.status_code, 'rejected')
  assert.equal(s2Task.bucket, 'rejected')
  assert.equal(s2Task.stage, '已裁定 DIRECTION')
  const s3Task = model.tasks.find((t) => t.goal.startsWith('仅日志任务'))
  assert.ok(s3Task)
  assert.equal(s3Task.stage, '仅日志记录')
  assert.equal(s3Task.source, 'log')
  assert.equal(model.metrics.pending_review, 0)
  assert.equal(model.metrics.pending_needs_action, 0)
  assert.equal(model.metrics.pending_no_action, 0)
  assert.equal(model.metrics.review_rejected, 1)
  assert.equal(model.metrics.unapproved, 1)

  // 摘要：固定信息块顺序，不出现内部字段，不包含敏感内容
  assert.match(model.summary_lines[0], /^📊 今天的工作流报告 · 截至 12-21 09:30$/)
  assert.match(model.summary_lines[1], /^✅ 审核通过 2 个 · 待审核 0 个（需要你处理 0 个、暂不用管 0 个） · ❌ 审核不通过 1 个$/)
  assert.match(model.summary_lines[2], /^🛡️ 拦下 7 次：改了允许范围外的文件$/)
  assert.match(model.summary_lines[3], /^💡 还可以问我：看最近三天、看最近一周，或换成 Markdown$/)
  assert.equal(model.summary_lines.join('\n').includes('completed_ok'), false)
  assert.equal(model.summary_lines.join('\n').includes('verdict_denied'), false)

  // Markdown 含全部章节，无外部链接/脚本标签，敏感目标已转义/脱敏
  const md = renderMarkdown(model)
  assert.match(md, /^# Carlos 工作流报告 · 今天/m)
  assert.match(md, /## 一句话总结/)
  assert.match(md, /## 关键数字/)
  assert.match(md, /## 每天的变化/)
  assert.match(md, /## 被拦下的原因/)
  assert.match(md, /## 任务明细/)
  assert.match(md, /## 接下来可以问我/)
  assert.equal(md.includes('完成'), false)
  assert.ok(md.includes('审核通过'))
  assert.equal(md.includes('alice'), false)
  assert.equal(md.includes('bob'), false)
  assert.equal(md.includes('sk-' + 'b'.repeat(10)), false)
  assert.equal(md.includes('<script>'), false)
  assert.equal(md.includes('C:/Users'), false)
  assert.equal(md.includes('canary-command'), false)
  assert.equal(md.includes('canary-reason'), false)
  assert.equal(md.includes('原话不可入报告'), false)
  assert.equal(md.includes('secret-verify-cmd'), false)
  assert.equal(/https?:\/\//.test(md), false)
  assert.equal(md.includes('<iframe'), false)
  assert.equal(md.includes('<link'), false)
  assert.ok(md.includes('&lt;script&gt;'))

  // 摘要带路径时独立一行，不生成伪链接
  model.file_path = path.join(tmp, 'reports', 'workflow-report-today-20261221-093000-ab12.md')
  const withPath = buildSummaryLines(model)
  assert.equal(withPath.length, 5)
  assert.equal(withPath[3], `📄 详细报告（HTML）：\`${model.file_path}\``)
  assert.equal(withPath.join('\n').includes('http'), false)
})

test('无数据：极简空报告、不堆 0 指标/空图表、引导按规则收敛', () => {
  const auditDir = makeDir('empty-audit')
  const runsDir = makeDir('empty-runs')
  const period = resolveReportPeriod('today', new Date(2026, 11, 21, 9, 30))
  const audit = collectAuditEvents({ auditDir, start: period.start_ms, end: period.end_ms })
  const states = collectStateSnapshots({ runsDir })
  const model = aggregateReport({
    events: audit.events, states: states.states, start: period.start_ms, end: period.end_ms,
    range: 'today', format: 'html', now: period.end, partial: audit.partial || states.partial,
    warnings: [...audit.warnings, ...states.warnings],
  })
  assert.equal(model.empty, true)
  assert.equal(model.metrics.tasks, 0)
  assert.equal(model.metrics.verify_passed, null)
  assert.deepEqual(model.trend, [])
  assert.deepEqual(model.next_suggestions, ['看最近一周的工作流报告'])
  assert.equal(model.summary_lines.some((l) => l.includes('审核通过 0')), false)
  assert.equal(model.summary_lines.some((l) => l.includes('没有被拦下')), false)
  assert.match(model.summary_lines[1], /^🌙 这段时间还没有工作记录$/)
  assert.match(model.summary_lines[2], /^💡 可以问我：看最近一周的工作流报告$/)
  const md = renderMarkdown(model)
  assert.match(md, /本时段没有记录/)
  assert.equal(md.includes('| 对话数 |'), false)
  assert.equal(md.includes('<svg'), false)
  assert.equal(md.includes('审核通过 0'), false)
})

test('动态引导：范围/格式/空数据变化且不超过 3 条', () => {
  const base = { empty: false, format: 'html' }
  assert.deepEqual(buildNextSuggestions({ ...base, range: 'today' }), ['看最近三天', '看最近一周', '换成 Markdown'])
  assert.deepEqual(buildNextSuggestions({ ...base, range: '3d' }), ['看今天', '看最近一周', '换成 Markdown'])
  assert.deepEqual(buildNextSuggestions({ ...base, range: 'week' }), ['看最近一月', '看安装以来', '换成 Markdown'])
  assert.deepEqual(buildNextSuggestions({ ...base, range: 'month' }), ['看最近一周', '看安装以来', '换成 Markdown'])
  assert.deepEqual(buildNextSuggestions({ ...base, range: 'all' }), ['看今天', '看最近一周', '换成 Markdown'])
  assert.deepEqual(buildNextSuggestions({ empty: false, format: 'md', range: 'week' }), ['看最近一月', '看安装以来', '换成 HTML'])
  assert.deepEqual(buildNextSuggestions({ empty: true, format: 'html', range: 'today' }), ['看最近一周的工作流报告'])
  assert.deepEqual(buildNextSuggestions({ empty: true, format: 'html', range: 'week' }), ['看最近一月的工作流报告', '看安装以来的工作流报告'])
  for (const range of ['today', '3d', 'week', 'month', 'all']) {
    assert.ok(buildNextSuggestions({ empty: false, format: 'html', range }).length <= 3)
  }
})

test('历史缺 card_ts：按会话+时间兼容归并并记兼容说明，不标 partial', () => {
  const rows = [
    // 旧事件没有 card_ts
    baseEvent('decision', 'accepted', 'legacy-sid', localIso(2026, 12, 21, 8, 0), { goal: '旧任务' }),
    baseEvent('resolution', 'verdict', 'legacy-sid', localIso(2026, 12, 21, 8, 5), { verdict: 'PASS' }),
  ]
  const { result } = collectFixture('legacy', rows, new Date(2026, 11, 21, 0, 0).getTime(), new Date(2026, 11, 21, 9, 30).getTime())
  const period = resolveReportPeriod('today', new Date(2026, 11, 21, 9, 30))
  const model = aggregateReport({
    events: result.events, states: [], start: period.start_ms, end: period.end_ms,
    range: 'today', now: period.end, partial: result.partial, warnings: result.warnings,
  })
  assert.equal(model.metrics.tasks, 1)
  assert.equal(model.metrics.approved, 1)
  assert.equal(model.partial, false)
  assert.equal(model.warnings.some((w) => w.startsWith('legacy_card_ts_fallback')), false)
  assert.ok(model.compatibilityNotes.some((n) => n.code === 'legacy_card_ts_fallback' && n.count >= 1))
  assert.equal(model.tasks[0].status, '审核通过')
  assert.equal(model.tasks[0].stage, '仅日志记录')
  const md = renderMarkdown(model)
  assert.match(md, /兼容说明：部分旧记录缺少任务卡号/)
  assert.equal(md.includes('部分记录读取受限'), false)
})

test('超过 300 个会话仍全量统计；无 verify_result 时检查通过为 null', () => {
  const rows = []
  for (let i = 0; i < 305; i++) {
    rows.push(baseEvent('decision', 'accepted', `sid-${i}`, localIso(2026, 12, 21, 8, 0, i % 60), { goal: `任务 ${i}`, card_ts: 2000 + i }))
  }
  const auditDir = makeDir('many-sessions')
  writeJsonl(path.join(auditDir, '2026-12-21.jsonl'), rows)
  const period = resolveReportPeriod('today', new Date(2026, 11, 21, 9, 30))
  const collected = collectAuditEvents({ auditDir, start: period.start_ms, end: period.end_ms })
  const model = aggregateReport({
    events: collected.events, states: [], start: period.start_ms, end: period.end_ms,
    range: 'today', now: period.end, partial: collected.partial, warnings: collected.warnings,
  })
  assert.equal(model.metrics.conversations, 305)
  assert.equal(model.metrics.tasks, 305)
  assert.equal(model.metrics.approved, 0)
  assert.equal(model.metrics.pending_review, 305)
  assert.equal(model.metrics.review_rejected, 0)
  assert.equal(model.metrics.unapproved, 305)
  assert.equal(model.metrics.verify_passed, null)
  assert.equal(model.trend[0].verify_passed, null)
  assert.equal(model.detailTotal, 305)
  assert.equal(model.detailTruncated, true)
  assert.equal(model.tasks.length, 300, '明细文件只保留最近 300 条')
  const md = renderMarkdown(model)
  assert.ok(md.includes('暂无历史检查记录'))
  assert.ok(md.includes('明细仅列出最近 300 条任务，共 305 条'))
  assert.ok(md.includes('需要你处理（待审核）（305 条）'))
})

test('三态口径与待审核拆分：待审核/审核通过/审核不通过、需要你处理与暂不用管及占比', () => {
  const tsBase = new Date(2026, 11, 21, 8, 0, 0).getTime()
  const mk = (i) => new Date(tsBase + i * 1000).toISOString()
  const rows = [
    baseEvent('decision', 'accepted', 'tri-a', mk(1), { goal: '待补任务', card_ts: 5001 }),
    baseEvent('decision', 'accepted', 'tri-p', mk(2), { goal: '等待复核任务', card_ts: 5002 }),
    baseEvent('decision', 'accepted', 'tri-t', mk(3), { goal: '测试占位任务', card_ts: 5003 }),
    baseEvent('decision', 'accepted', 'tri-ok', mk(4), { goal: '通过任务', card_ts: 5004 }),
    baseEvent('decision', 'accepted', 'tri-rej', mk(5), { goal: '驳回任务', card_ts: 5005 }),
    baseEvent('resolution', 'verdict', 'tri-rej', mk(6), { verdict: 'DIRECTION', card_ts: 5005 }),
  ]
  const auditDir = makeDir('tri-audit')
  writeJsonl(path.join(auditDir, '2026-12-21.jsonl'), rows)
  const runsDir = makeDir('tri-runs')
  const put = (dir, state) => {
    fs.mkdirSync(path.join(runsDir, dir), { recursive: true })
    fs.writeFileSync(path.join(runsDir, dir, 'state.json'), JSON.stringify(state))
  }
  put('tri-a', { card_ts: 5001, card: { goal: '待补任务' }, activation_pending: ['scope'], dispatch_count: 0 })
  put('tri-p', { card_ts: 5002, card: { goal: '等待复核任务' }, activation_pending: [], dispatch_count: 1, last_verify: { ok: true } })
  put('tri-t', { card_ts: 5003, card: { goal: '测试占位任务' }, activation_pending: [], dispatch_count: 0 })
  put('tri-ok', { card_ts: 5004, card: { goal: '通过任务' }, activation_pending: [], dispatch_count: 1, verdict: 'PASS' })
  put('tri-rej', { card_ts: 5005, card: { goal: '驳回任务' }, activation_pending: [], dispatch_count: 1, verdict: 'DIRECTION' })
  const period = resolveReportPeriod('today', new Date(2026, 11, 21, 9, 30))
  const audit = collectAuditEvents({ auditDir, start: period.start_ms, end: period.end_ms })
  const snapshots = collectStateSnapshots({ runsDir })
  const model = aggregateReport({
    events: audit.events, states: snapshots.states, start: period.start_ms, end: period.end_ms,
    range: 'today', now: period.end, partial: audit.partial || snapshots.partial,
    warnings: [...audit.warnings, ...snapshots.warnings],
  })
  assert.equal(model.metrics.tasks, 5)
  assert.equal(model.metrics.approved, 1)
  assert.equal(model.metrics.pending_review, 3)
  assert.equal(model.metrics.pending_needs_action, 1)
  assert.equal(model.metrics.pending_no_action, 2)
  assert.equal(model.metrics.review_rejected, 1)
  assert.equal(model.metrics.unapproved, 4)
  assert.equal(model.metrics.pending_needs_action + model.metrics.pending_no_action, model.metrics.pending_review)
  const byGoal = Object.fromEntries(model.tasks.map((t) => [t.goal, t]))
  assert.equal(byGoal['待补任务'].status, '待审核')
  assert.equal(byGoal['待补任务'].bucket, 'action')
  assert.equal(byGoal['待补任务'].reason, '任务信息没填齐')
  assert.match(byGoal['待补任务'].progress_note, /任务信息待补齐/)
  assert.equal(byGoal['等待复核任务'].bucket, 'progress')
  assert.equal(byGoal['等待复核任务'].status_code, 'pending')
  assert.equal(byGoal['测试占位任务'].bucket, 'test')
  assert.equal(byGoal['通过任务'].status, '审核通过')
  assert.equal(byGoal['驳回任务'].status, '审核不通过')
  assert.equal(byGoal['驳回任务'].bucket, 'rejected')
  assert.equal(model.summary_lines[1], '✅ 审核通过 1 个 · 待审核 3 个（需要你处理 1 个、暂不用管 2 个） · ❌ 审核不通过 1 个')
  const md = renderMarkdown(model)
  assert.match(md, /需要你处理 1 条（33\.3%）/)
  assert.match(md, /暂不用管 2 条（66\.7%）/)
  assert.match(md, /### 需要你处理（待审核）（1 条）/)
  assert.match(md, /### 测试\/占位记录（待审核，暂不用管）（1 条）/)
  assert.match(md, /### 审核不通过（1 条）/)
  assert.match(md, /### 审核通过（生效）（1 条）/)
  const html = renderHtml(model)
  assert.ok(html.includes('其中需要你处理 1 条（33.3%）、暂不用管 2 条（66.7%）'))
  assert.ok(html.includes('需要你处理（待审核）'))
  assert.ok(html.includes('测试/占位记录（待审核，暂不用管）'))
})

test('旧卡按时间就近匹配：同会话多张旧卡不串状态，旧裁定按时间归属', () => {
  const now = new Date(2026, 11, 21, 9, 30)
  const period = resolveReportPeriod('today', now)
  const t1 = now.getTime() - 60_000
  const t2 = now.getTime() - 30_000
  const rows = [
    baseEvent('decision', 'accepted', 'multi-old', new Date(t1 + 100).toISOString(), { goal: '旧卡一' }),
    baseEvent('decision', 'accepted', 'multi-old', new Date(t2 + 100).toISOString(), { goal: '旧卡二' }),
    baseEvent('resolution', 'verdict', 'multi-old', new Date(t2 + 2000).toISOString(), { verdict: 'PASS' }),
  ]
  const auditDir = makeDir('multi-old-audit')
  writeJsonl(path.join(auditDir, '2026-12-21.jsonl'), rows)
  const runsDir = makeDir('multi-old-runs')
  const put = (dir, state) => {
    fs.mkdirSync(path.join(runsDir, dir), { recursive: true })
    fs.writeFileSync(path.join(runsDir, dir, 'state.json'), JSON.stringify(state))
  }
  put('multi-old', { card_ts: t1 + 100, card: { goal: '旧卡一' }, activation_pending: ['scope'], dispatch_count: 0 })
  put('multi-old_ab12cd34', { card_ts: t2 + 100, card: { goal: '旧卡二' }, activation_pending: [], dispatch_count: 1, verdict: null })
  const audit = collectAuditEvents({ auditDir, start: period.start_ms, end: period.end_ms })
  const snapshots = collectStateSnapshots({ runsDir })
  const model = aggregateReport({
    events: audit.events, states: snapshots.states, start: period.start_ms, end: period.end_ms,
    range: 'today', now: period.end, partial: audit.partial || snapshots.partial,
    warnings: [...audit.warnings, ...snapshots.warnings],
  })
  assert.equal(model.metrics.tasks, 2)
  const one = model.tasks.find((t) => t.goal === '旧卡一')
  const two = model.tasks.find((t) => t.goal === '旧卡二')
  assert.ok(one && two)
  assert.equal(one.status, '待审核', '第一张旧卡绑定自己的待补状态')
  assert.equal(one.bucket, 'action')
  assert.equal(one.reason, '任务信息没填齐')
  assert.equal(two.status, '审核通过', '旧裁定按时间归属到第二张旧卡')
  assert.equal(two.stage, '已通过')
  assert.equal(two.reason, '-')
  assert.equal(model.metrics.approved, 1)
  assert.equal(model.metrics.pending_review, 1)
  assert.equal(model.partial, false)
})

test('读取预算与部分损坏：仍保留有效数据并标 partial/warning，不把 0 当完整', () => {
  const auditDir = makeDir('partial-audit')
  const rows = []
  for (let i = 0; i < 5; i++) rows.push(baseEvent('decision', 'accepted', `p-${i}`, localIso(2026, 12, 21, 8, i), { goal: `任务${i}`, card_ts: 3000 + i }))
  writeJsonl(path.join(auditDir, '2026-12-21.jsonl'), [...rows.slice(0, 2), '{bad', rows[2], rows[3]])
  const period = resolveReportPeriod('today', new Date(2026, 11, 21, 9, 30))
  const collected = collectAuditEvents({ auditDir, start: period.start_ms, end: period.end_ms, bounds: { maxEvents: 2 } })
  assert.equal(collected.events.length, 2)
  assert.equal(collected.partial, true)
  assert.ok(collected.warnings.some((w) => w.startsWith('audit_event_budget_exceeded')))
  assert.ok(collected.warnings.some((w) => w.startsWith('audit_invalid_lines')))
  const model = aggregateReport({
    events: collected.events, states: [], start: period.start_ms, end: period.end_ms,
    range: 'today', now: period.end, partial: collected.partial, warnings: collected.warnings,
  })
  assert.equal(model.partial, true)
  assert.equal(model.metrics.tasks, 2)
  assert.equal(model.warnings.join(',').includes('C:/'), false)
  assert.ok(renderMarkdown(model).includes('部分记录读取受限'))
})

test('目标摘要白名单：截断 ≤60 字，脱敏路径/凭据/控制字符', () => {
  const raw = '修复 C:/Users/carol/private/project/src/a.js 的 sk-' + 'c'.repeat(32) + '\nBearer abcdefghijklmnop 问题'
  const out = sanitizeGoal(raw)
  assert.ok(Array.from(out).length <= 60)
  assert.equal(out.includes('carol'), false)
  assert.equal(out.includes('C:/Users'), false)
  assert.equal(out.includes('sk-' + 'c'.repeat(10)), false)
  assert.equal(out.includes('\n'), false)
  assert.equal(/[\u0000-\u001F]/.test(out), false)
  assert.equal(sanitizeGoal('短目标').length <= 60, true)
})

function hashTree(dir) {
  const out = []
  const walk = (d) => {
    let names = []
    try { names = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    names.sort((a, b) => (a.name < b.name ? -1 : 1))
    for (const ent of names) {
      const full = path.join(d, ent.name)
      if (ent.isDirectory()) { walk(full); continue }
      if (!ent.isFile()) continue
      out.push(`${path.relative(dir, full)}:${createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`)
    }
  }
  walk(dir)
  return out.join('|')
}

test('HTML 渲染：自包含/CSP/内联 SVG/深色与窄屏/无脚本外链，动态文本全部转义', () => {
  const auditDir = makeDir('html-audit')
  const runsDir = makeDir('html-runs')
  writeJsonl(path.join(auditDir, '2026-12-21.jsonl'), [
    baseEvent('decision', 'accepted', 'html-s1', localIso(2026, 12, 21, 8, 0), { goal: '修复 <script>alert(1)</script> C:/Users/dave/private/a.js sk-' + 'd'.repeat(32), card_ts: 7001 }),
    baseEvent('resolution', 'verdict', 'html-s1', localIso(2026, 12, 21, 8, 10), { verdict: 'PASS', card_ts: 7001 }),
    baseEvent('decision', 'scope_violation', 'html-s1', localIso(2026, 12, 21, 8, 11), { card_ts: 7001, violations: ['x'] }),
  ])
  fs.mkdirSync(path.join(runsDir, 'html-s1'), { recursive: true })
  fs.writeFileSync(path.join(runsDir, 'html-s1', 'state.json'), JSON.stringify({
    card_ts: 7001, card: { goal: '修复 <script>alert(1)</script> C:/Users/dave/private/a.js sk-' + 'd'.repeat(32), quote: 'quote-canary' }, verdict: 'PASS', completed_ok: true,
  }))
  const now = new Date(2026, 11, 21, 9, 30)
  const period = resolveReportPeriod('today', now)
  const audit = collectAuditEvents({ auditDir, start: period.start_ms, end: period.end_ms })
  const states = collectStateSnapshots({ runsDir })
  const model = aggregateReport({ events: audit.events, states: states.states, start: period.start_ms, end: period.end_ms, range: 'today', format: 'html', now })
  const html = renderHtml(model)
  assert.match(html, /^<!doctype html>/i)
  assert.ok(html.includes("default-src 'none'; style-src 'unsafe-inline'"))
  assert.ok(html.includes('prefers-color-scheme:dark'))
  assert.ok(html.includes('@media (max-width:640px)'))
  assert.ok(html.includes('<svg'))
  assert.ok(html.includes('<style>'))
  assert.equal(/<script/i.test(html), false)
  assert.equal(/<iframe/i.test(html), false)
  assert.equal(/<link/i.test(html), false)
  assert.equal(/https?:\/\//i.test(html), false)
  assert.equal(html.includes('<script>alert(1)</script>'), false)
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;') || html.includes('&lt;script&gt;'))
  assert.equal(html.includes('dave'), false)
  assert.equal(html.includes('sk-' + 'd'.repeat(10)), false)
  assert.equal(html.includes('quote-canary'), false)
})

test('v3.19：宿主钩子拒绝只在 gate-usage 时也计入拦截，MCP 门面拒绝与放行不重复计数', () => {
  const flowHome = makeDir('usage-home')
  const usageDir = path.join(flowHome, 'gate-usage')
  const at = (h, m) => localIso(2026, 12, 21, h, m)
  writeJsonl(path.join(usageDir, '2026-12-21.jsonl'), [
    { ts: at(8, 1), type: 'usage_observation', tool: 'Bash', outcome: 'deny', platform: 'claude', block_kind: 'shell_write_unresolved' },
    { ts: at(8, 2), type: 'usage_observation', tool: 'Edit', outcome: 'deny', platform: 'kimi', block_kind: 'scope_violation' },
    { ts: at(8, 3), type: 'usage_observation', tool: 'Write', outcome: 'deny', platform: 'opencode', block_kind: 'not-a-known-kind' },
    { ts: at(8, 4), type: 'usage_observation', tool: 'Bash', outcome: 'allow', platform: 'claude' },
    { ts: at(8, 5), type: 'usage_observation', tool: 'carlos_task', outcome: 'deny', platform: 'claude', block_kind: 'blocked' },
    { ts: localIso(2026, 12, 19, 8, 0), type: 'usage_observation', tool: 'Bash', outcome: 'deny', platform: 'claude', block_kind: 'dangerous_shell' },
    '{坏行',
  ])
  const start = new Date(2026, 11, 21, 0, 0).getTime()
  const end = new Date(2026, 11, 21, 23, 59).getTime()
  const got = collectUsageDenials({ usageDir, start, end })
  assert.equal(got.events.length, 3, JSON.stringify(got.events))
  assert.deepEqual(got.events.map((e) => [e.type, e.kind, e.platform]), [
    ['finding', 'shell_write_unresolved', 'claude'],
    ['decision', 'scope_violation', 'kimi'],
    ['decision', 'blocked', 'opencode'],
  ])
  assert.ok(got.warnings.some((w) => w.startsWith('usage_invalid_lines')))
  assert.deepEqual(collectUsageDenials({ usageDir: path.join(flowHome, 'missing') }).events, [])

  const res = generateWorkflowReport({ range: 'today', format: 'md', flowHome, now: new Date(2026, 11, 21, 9, 0) })
  assert.equal(res.ok, true, res.reason)
  assert.equal(res.metrics.blocked, 3, JSON.stringify(res.metrics))
})

test('安全落盘：生成 HTML/Markdown、保留 30 份且不误删其他文件、只读不改门禁审计', async () => {
  const flowHome = makeDir('gen-home')
  const auditDir = path.join(flowHome, 'gate-audit')
  const runsDir = path.join(flowHome, 'gate-state', 'runs')
  writeJsonl(path.join(auditDir, '2026-12-21.jsonl'), [
    baseEvent('decision', 'accepted', 'gen-s1', localIso(2026, 12, 21, 8, 0), { goal: '生成报告任务', card_ts: 8001 }),
    baseEvent('resolution', 'verdict', 'gen-s1', localIso(2026, 12, 21, 8, 5), { verdict: 'PASS', card_ts: 8001 }),
    baseEvent('run', 'verify_result', 'gen-s1', localIso(2026, 12, 21, 8, 6), { ok: true, exitCode: 0, card_ts: 8001 }),
  ])
  fs.mkdirSync(path.join(runsDir, 'gen-s1'), { recursive: true })
  fs.writeFileSync(path.join(runsDir, 'gen-s1', 'state.json'), JSON.stringify({
    card_ts: 8001, card: { goal: '生成报告任务', quote: '秘密' }, verdict: 'PASS', completed_ok: true, last_verify: { ok: true, card_ts: 8001 },
  }))
  const beforeAudit = hashTree(auditDir)
  const beforeState = hashTree(runsDir)
  const now = new Date(2026, 11, 21, 9, 30)
  const htmlRes = generateWorkflowReport({ range: 'today', format: 'html', flowHome, now })
  assert.equal(htmlRes.ok, true, htmlRes.reason)
  assert.equal(htmlRes.action, 'report')
  assert.equal(htmlRes.range, 'today')
  assert.equal(htmlRes.format, 'html')
  assert.match(htmlRes.file_path, /workflow-report-today-\d{8}-\d{6}-[0-9a-f]{4}\.html$/)
  assert.equal(fs.existsSync(htmlRes.file_path), true)
  assert.equal(htmlRes.metrics.tasks, 1)
  assert.equal(htmlRes.metrics.verify_passed, 1)
  assert.equal('tasks' in htmlRes, false)
  assert.equal('html' in htmlRes, false)
  assert.ok(htmlRes.summary_lines.some((l) => l.includes(htmlRes.file_path)))
  assert.equal(JSON.stringify(htmlRes).includes('秘密'), false)
  const html = fs.readFileSync(htmlRes.file_path, 'utf8')
  assert.ok(html.includes("default-src 'none'"))

  const mdRes = generateWorkflowReport({ range: 'today', format: 'md', flowHome, now: new Date(now.getTime() + 1000) })
  assert.equal(mdRes.ok, true, mdRes.reason)
  assert.equal(mdRes.format, 'md')
  assert.ok(mdRes.file_path.endsWith('.md'))
  const md = fs.readFileSync(mdRes.file_path, 'utf8')
  assert.match(md, /^# Carlos 工作流报告/)
  assert.equal(/<script/i.test(md), false)
  assert.equal(hashTree(auditDir), beforeAudit, '生成报告不得修改审计链')
  assert.equal(hashTree(runsDir), beforeState, '生成报告不得修改门禁状态')
  assert.equal(fs.existsSync(path.join(flowHome, 'gate-telemetry')), false)

  // 保留最近 30 份：预置 35 份旧报告 + 非报告文件/子目录/临时文件，全部保留其他文件
  const reportsDir = path.join(flowHome, 'reports')
  for (let i = 0; i < 35; i++) {
    const stamp = `202601${String(1 + (i % 28)).padStart(2, '0')}-${String(i % 24).padStart(2, '0')}0000`
    fs.writeFileSync(path.join(reportsDir, `workflow-report-today-${stamp}-${(0x1000 + i).toString(16).slice(-4)}.html`), 'old')
  }
  const keepOther = path.join(reportsDir, 'my-notes.txt')
  fs.writeFileSync(keepOther, 'keep me')
  fs.writeFileSync(path.join(reportsDir, '.workflow-report-today-20260101-000000-ab12.html.tmp-x'), 'tmp')
  fs.mkdirSync(path.join(reportsDir, 'nested'), { recursive: true })
  const third = generateWorkflowReport({ range: 'today', format: 'html', flowHome, now: new Date(now.getTime() + 5000) })
  assert.equal(third.ok, true, third.reason)
  const remaining = fs.readdirSync(reportsDir).filter((n) => /^workflow-report-(today|3d|week|month|all)-\d{8}-\d{6}-[0-9a-f]{4}\.(html|md)$/.test(n))
  assert.equal(remaining.length, 30)
  assert.ok(remaining.includes(path.basename(third.file_path)))
  assert.ok(fs.existsSync(keepOther))
  assert.ok(fs.existsSync(path.join(reportsDir, 'nested')))
  assert.ok(fs.existsSync(path.join(reportsDir, '.workflow-report-today-20260101-000000-ab12.html.tmp-x')))

  // 并发两次生成不冲突、互不覆盖
  const concurrent = await Promise.all([
    Promise.resolve(generateWorkflowReport({ range: 'today', format: 'html', flowHome, now: new Date(now.getTime() + 9000) })),
    Promise.resolve(generateWorkflowReport({ range: 'today', format: 'html', flowHome, now: new Date(now.getTime() + 9000) })),
  ])
  assert.equal(concurrent.every((x) => x.ok), true)
  assert.notEqual(concurrent[0].file_path, concurrent[1].file_path)
  assert.ok(fs.existsSync(concurrent[0].file_path) && fs.existsSync(concurrent[1].file_path))

  // 非法范围/格式：报错且不写文件、不创建 reports
  const freshHome = path.join(tmp, 'invalid-home')
  assert.throws(() => generateWorkflowReport({ range: '去年', format: 'html', flowHome: freshHome, now }), /未知时间范围/)
  assert.throws(() => generateWorkflowReport({ range: 'today', format: 'pdf', flowHome: freshHome, now }), /未知输出格式/)
  assert.equal(fs.existsSync(path.join(freshHome, 'reports')), false)
})

test('安全落盘拒绝符号链接 reports，失败不返回假路径', () => {
  const flowHome = makeDir('symlink-home')
  const outside = makeDir('symlink-outside')
  let linked = false
  try {
    fs.symlinkSync(outside, path.join(flowHome, 'reports'), process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch { linked = false }
  if (!linked) return
  const res = safeWriteReport({ content: 'x', flowHome, range: 'today', format: 'html', now: new Date(2026, 11, 21, 9, 30) })
  assert.equal(res.ok, false)
  assert.equal('path' in res, false)
  assert.equal(fs.readdirSync(outside).length, 0)
})

test('真实 MCP：carlos_manage(report) 与 flow_report 无 sessionId 可调用，默认面只暴露四门面', async () => {
  const home = makeDir('mcp-report-home')
  fs.mkdirSync(path.join(home, 'gate-audit'), { recursive: true })
  const now = new Date()
  const localMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime()
  const ts = new Date(Math.max(localMidnight + 1000, now.getTime() - 1000)).toISOString()
  writeJsonl(path.join(home, 'gate-audit', `${localDateKey(now)}.jsonl`), [
    baseEvent('decision', 'accepted', 'mcp-s1', ts, { goal: 'MCP 报告任务', card_ts: 9101 }),
    baseEvent('resolution', 'verdict', 'mcp-s1', ts, { verdict: 'PASS', card_ts: 9101 }),
  ])
  const client = startMcpClient({
    entry: path.join(process.cwd(), 'src', 'index.js'),
    cwd: process.cwd(),
    surface: 'default',
    env: { CARLOS_FLOW_HOME: home },
  })
  try {
    await client.initialize()
    const list = await client.request('tools/list', {})
    assert.deepEqual((list.result?.tools || []).map((t) => t.name).sort(), ['carlos_manage', 'carlos_review', 'carlos_task', 'carlos_verify'])
    const res = await client.request('tools/call', { name: 'carlos_manage', arguments: { action: 'report', range: '今天', format: 'html' } })
    assert.ok(!res.result?.isError, res.result?.content?.[0]?.text)
    const payload = JSON.parse(res.result.content[0].text)
    assert.equal(payload.ok, true)
    assert.equal(payload.action, 'report')
    assert.ok(fs.existsSync(payload.file_path))
    assert.match(payload.summary_lines[0], /^📊 今天的工作流报告/)
    const bad = await client.request('tools/call', { name: 'carlos_manage', arguments: { action: 'report', range: '去年' } })
    assert.equal(bad.result?.isError, true)
    assert.match(bad.result?.content?.[0]?.text || '', /未知时间范围/)
  } finally {
    client.close()
  }
})

test('状态文件损坏不影响工作流报告：报告绕过 loadState/bindAuditVersion', async () => {
  const home = makeDir('corrupt-state-report-home')
  const sid = 'corrupt-report-sid'
  const runDir = path.join(home, 'gate-state', 'runs', sid)
  fs.mkdirSync(runDir, { recursive: true })
  fs.writeFileSync(path.join(runDir, 'state.json'), '{坏状态 JSON')
  const client = startMcpClient({
    entry: path.join(process.cwd(), 'src', 'index.js'),
    cwd: process.cwd(),
    surface: 'default',
    env: { CARLOS_FLOW_HOME: home },
  })
  try {
    await client.initialize()
    const res = await client.request('tools/call', { name: 'carlos_manage', arguments: { action: 'report', sessionId: sid, format: 'md' } })
    assert.equal(res.result?.isError, undefined, res.result?.content?.[0]?.text)
    const payload = JSON.parse(res.result.content[0].text)
    assert.equal(payload.ok, true)
    assert.equal(payload.action, 'report')
    assert.ok(fs.existsSync(payload.file_path))
    assert.equal(payload.partial, true, '损坏的状态文件作为读取警告如实标记')
    assert.ok(payload.warnings.some((w) => w.startsWith('state_invalid')))
    assert.equal(fs.readFileSync(path.join(runDir, 'state.json'), 'utf8'), '{坏状态 JSON', '报告只读，不改损坏状态')
  } finally {
    await client.close()
  }
})

test('专版报告口径借鉴：activation 与 accepted 同卡去重、会话仅计任务会话、任务显示卡住原因', () => {
  const rows = [
    baseEvent('decision', 'accepted', 'task-s1', localIso(2026, 12, 21, 8, 0), { goal: '自动激活任务', card_ts: 9901 }),
    baseEvent('run', 'activation', 'task-s1', localIso(2026, 12, 21, 8, 0, 1), { goal: '自动激活任务', card_ts: 9901 }),
    baseEvent('decision', 'accepted', 'task-s2', localIso(2026, 12, 21, 8, 5), { goal: '待补任务', card_ts: 9902 }),
    baseEvent('decision', 'scope_violation', 'noise-s3', localIso(2026, 12, 21, 8, 6), {}),
  ]
  const auditDir = makeDir('borrow-metrics')
  writeJsonl(path.join(auditDir, '2026-12-21.jsonl'), rows)
  const runsDir = makeDir('borrow-metrics-runs')
  fs.mkdirSync(path.join(runsDir, 'task-s2'), { recursive: true })
  fs.writeFileSync(path.join(runsDir, 'task-s2', 'state.json'), JSON.stringify({
    card_ts: 9902, card: { goal: '待补任务' }, activation_pending: ['acceptance'], dispatch_count: 0,
  }))
  const period = resolveReportPeriod('today', new Date(2026, 11, 21, 9, 30))
  const audit = collectAuditEvents({ auditDir, start: period.start_ms, end: period.end_ms })
  const states = collectStateSnapshots({ runsDir })
  const model = aggregateReport({ events: audit.events, states: states.states, start: period.start_ms, end: period.end_ms, range: 'today', now: period.end })
  assert.equal(model.metrics.tasks, 2)
  assert.equal(model.metrics.conversations, 2, '只统计有任务记录的会话')
  const pending = model.tasks.find((t) => t.goal === '待补任务')
  assert.ok(pending)
  assert.equal(pending.reason, '任务信息没填齐')
})
