// B11：报错层收敛回归——三层报错入口统一经 friendlyGuidance，保留占位卡 recovery。
import './_isolate-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { friendlyGuidance, guidanceSceneFor, nextForMessage } from '../src/friendly-guidance.js'
import { translateGateError } from '../ui/narrator.js'
import { guideError } from '../src/handlers/shared.js'
import { formatError, runNegativeControl } from '../src/dispatch.js'
import { checkQuoteAnchor, validateNewFiles } from '../src/card.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RUNS_DIR, sanitizeId, saveState, defaultState } from '../src/state.js'

const NEW_SCENES = [
  'claim_required', 'role_required', 'verify_missing', 'verify_required',
  'dispatch_required', 'card_changed_after_dispatch', 'new_file_anchor_missing',
  'verify_loop', 'falsify_missing', 'falsify_snapshot_missing', 'falsify_snapshot_empty', 'falsify_failed',
  'dispatch_limit', 'stale_card', 'dangerous_command', 'invalid_arguments',
  'quote_missing', 'path_missing', 'lock_timeout', 'general_error',
]

test('friendlyGuidance 覆盖收敛后的全部场景：三段提示 + guide 可复制指令', () => {
  for (const scene of NEW_SCENES.concat(['no_card', 'scope_violation', 'sensitive_file', 'activation_pending', 'auditor_readonly', 'cross_review_pending', 'verify_stale', 'verify_failed'])) {
    const guide = friendlyGuidance(scene, { mode: 'guide' })
    assert.match(guide, /【发生了什么】/, scene)
    assert.match(guide, /【为什么】/, scene)
    assert.match(guide, /【你现在该怎么做】/, scene)
    assert.match(guide, /【可直接复制给 AI】/, scene)
    const pro = friendlyGuidance(scene, { mode: 'pro', technicalMessage: '原始技术信息-x' })
    assert.match(pro, /【发生了什么】/, scene)
    assert.match(pro, /【为什么】/, scene)
    assert.match(pro, /【你现在该怎么做】/, scene)
    assert.ok(pro.includes('技术信息：') || pro.includes('原始技术信息-x'), scene)
  }
  assert.match(friendlyGuidance('claim_required', { mode: 'guide' }), /你还没有领取这次工作的「入场券」/)
  assert.match(friendlyGuidance('role_required', { mode: 'pro' }), /auditor/)
})

test('场景识别统一：旧技术与自然语言报错都映射到同一场景', () => {
  const cases = [
    ['没有留痕，不能领取', 'no_card'],
    ['scope 路径越界违背锚点约束', 'scope_violation'],
    ['未 claim，请先领取派发名额', 'claim_required'],
    ['executor 角色无权落定 PASS 裁定', 'role_required'],
    ['卡片未指定 verify.cmd', 'verify_missing'],
    ['尚未执行验证', 'verify_required'],
    ['尚未派发任何执行', 'dispatch_required'],
    ['连续 3 次验证失败触发熔断', 'verify_loop'],
    ['负对照未通过', 'falsify_failed'],
    ['尚未做负对照', 'falsify_missing'],
    ['派发次数已达上限', 'dispatch_limit'],
    ['验证结果已过期（STALE）', 'verify_stale'],
    ['包含高危模式', 'dangerous_command'],
    ['缺少必填字段', 'invalid_arguments'],
    ['quote 锚点无法匹配', 'quote_missing'],
    ['路径在磁盘上不存在', 'path_missing'],
    ['获取状态锁超时', 'lock_timeout'],
    ['占位卡尚未补齐', 'activation_pending'],
  ]
  for (const [msg, scene] of cases) assert.equal(guidanceSceneFor(msg), scene, msg)
  assert.equal(guidanceSceneFor('稀有的未知错误'), null)
})

test('translateGateError 统一走 friendlyGuidance（不再维护第二份旧文案）', () => {
  const record = translateGateError('ERROR: record missing, dispatch forbidden')
  assert.match(record, /【发生了什么】/)
  assert.match(record, /没有留痕/)
  assert.ok(!record.includes('🛑 为了防止代码改乱'))
  const scope = translateGateError('ERROR: scope 路径越界违背锚点约束')
  assert.match(scope, /【发生了什么】/)
  assert.match(scope, /scope\/new_files/)
  const role = translateGateError('ERROR: executor 角色无权落定 PASS 裁定')
  assert.match(role, /auditor/)
  const guide = translateGateError('审查者（auditor）处于只读审查模式，严禁修改文件', { mode: 'guide' })
  assert.match(guide, /【可直接复制给 AI】/)
  assert.match(translateGateError('完全陌生的错误'), /【发生了什么】/)
})

test('guideError 统一走 friendlyGuidance，并保留占位卡 recovery 结构', () => {
  const state = { mode: 'guide', card: { goal: 'g', quote: 'q' }, activation_pending: ['acceptance', 'verify.cmd'] }
  const act = guideError(state, '激活占位卡尚未补齐（待补：acceptance、verify.cmd）')
  assert.equal(typeof act, 'object')
  assert.match(act.message, /【发生了什么】/)
  assert.match(act.message, /flow_submit_requirement\(/)
  assert.equal(act.recovery.tool, 'flow_submit_requirement')
  assert.deepEqual(act.recovery.missing, ['acceptance', 'verify.cmd'])
  const claim = guideError({ mode: 'guide', card: {}, activation_pending: [] }, '没有留痕，不能领取')
  assert.match(claim, /还没有提交任务卡哦/)
  const dispatch = guideError({ mode: 'guide', card: {}, activation_pending: [] }, '未 claim，请先 flow_claim 领取派发名额')
  assert.match(dispatch, /你还没有领取这次工作的「入场券」/)
  const unknownPro = guideError({ mode: 'pro', card: {}, activation_pending: [] }, '未知错误')
  assert.equal(unknownPro, '未知错误')
  const unknownGuide = guideError({ mode: 'guide', card: {}, activation_pending: [] }, '未知错误')
  assert.match(unknownGuide, /【发生了什么】/)
})

test('formatError 统一走 friendlyGuidance；已格式化消息不重复叠加', () => {
  const cases = [
    ['验证命令为空', /verify\.cmd/],
    ['命令包含高危模式，已拒绝执行', /高危/],
    ['验证未通过：exitCode=1', /验证/],
    ['验证结果已过期（STALE）', /验证/],
    ['缺少必填字段：goal', /参数/],
    ['没有留痕，不能执行', /没有留痕/],
    ['quote 锚点无法匹配', /quote/],
    ['路径在磁盘上不存在', /路径/],
    ['获取状态锁超时', /状态锁/],
    ['两轴审查未齐', /两轴|Standards|Spec/],
    ['PASS 只能由已领取 auditor 角色的会话落下', /auditor/],
  ]
  for (const [msg, expected] of cases) {
    const out = formatError(msg)
    assert.match(out, /【发生了什么】/, msg)
    assert.match(out, /【为什么】/, msg)
    assert.match(out, /【你现在该怎么做】/, msg)
    assert.match(out, expected, msg)
    assert.equal(formatError(out), out, '已格式化结果必须幂等')
  }
  assert.equal(formatError('完全未知错误'), '完全未知错误')
})

test('nextForMessage：B11 新场景补齐机器可读 next', () => {
  assert.equal(nextForMessage('尚未执行验证')?.code, 'VERIFY_REQUIRED')
  assert.equal(nextForMessage('尚未派发任何执行')?.code, 'DISPATCH_REQUIRED')
  assert.equal(nextForMessage('未 claim，请先 flow_claim')?.code, 'CLAIM_REQUIRED')
  assert.equal(nextForMessage('PASS 只能由已领取 auditor 角色的会话落下')?.code, 'VERDICT_ROLE_REQUIRED')
  assert.equal(nextForMessage('负对照未通过')?.code, 'FALSIFY_FAILED')
})

test('3.24.8 回归：新文件授权锚定与改卡后旧派发快照有明确可执行提示', async () => {
  const anchorMsg = '新文件授权说明无法在用户原话中定位（需引用用户明确同意新建该文件的原话），拒绝派发'
  assert.equal(guidanceSceneFor(anchorMsg), 'new_file_anchor_missing')
  assert.equal(nextForMessage(anchorMsg)?.code, 'NEW_FILE_AUTH_UNANCHORED')
  const anchorPro = formatError(anchorMsg)
  assert.match(anchorPro, /【发生了什么】/)
  assert.match(anchorPro, /newFilesReason/)
  assert.match(anchorPro, /逐字/)
  assert.equal(formatError(anchorPro), anchorPro)
  const anchorGuide = friendlyGuidance('new_file_anchor_missing', { mode: 'guide' })
  assert.match(anchorGuide, /newFilesReason/)
  assert.match(anchorGuide, /【可直接复制给 AI】/)

  const changedMsg = '当前任务卡在派发后有更新（当前 card_ts=2002，已有派发快照属于旧卡 card_ts=1001），旧派发快照不能复用作负对照；请对当前任务卡重新 flow_dispatch 后再 flow_falsify'
  assert.equal(guidanceSceneFor(changedMsg), 'card_changed_after_dispatch')
  assert.equal(nextForMessage(changedMsg)?.code, 'CARD_CHANGED_AFTER_DISPATCH')
  assert.equal(nextForMessage(changedMsg)?.tool, 'flow_dispatch')
  const changedPro = formatError(changedMsg)
  assert.match(changedPro, /【发生了什么】/)
  assert.match(changedPro, /旧卡/)
  assert.match(changedPro, /重新调用 flow_dispatch/)
  assert.equal(formatError(changedPro), changedPro)

  const sid = 'changed-card-' + Date.now()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-changed-worker-'))
  try {
    const target = path.join(work, 'target.txt')
    fs.writeFileSync(target, 'fixed\n', 'utf8')
    const oldTs = 1001
    saveState(sid, {
      ...defaultState(),
      card_ts: 2002,
      card: { goal: 'changed-card-test', quote: 'q', scope: [target], verify: { cmd: '' }, env: { project: work } },
    })
    const backupDir = path.join(RUNS_DIR, sanitizeId(sid), 'backup')
    fs.mkdirSync(backupDir, { recursive: true })
    fs.writeFileSync(
      path.join(backupDir, 'manifest.jsonl'),
      JSON.stringify({ ts: Date.now(), orig: target, backup: path.join(backupDir, 'target.bak'), created: false, card_ts: oldTs }) + '\n',
      'utf8',
    )
    const res = await runNegativeControl(sid, 'node -e "process.exit(0)"', work)
    assert.equal(res.ok, false)
    assert.match(String(res.error || ''), /当前任务卡在派发后有更新/)
    assert.match(String(res.error || ''), /旧卡 card_ts=1001/)
    assert.match(String(res.error || ''), /重新 flow_dispatch/)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('P1 摩擦回归：派发快照缺失/为空、负对照证据不一致与 record 路径误判', () => {
  const missingSnapshot = '负对照未执行'
  assert.equal(guidanceSceneFor(missingSnapshot), 'falsify_missing')
  assert.equal(nextForMessage(missingSnapshot)?.code, 'FALSIFY_REQUIRED')

  const missingSnapshotMsg = '未找到当前任务卡（card_ts=1798343000828）的派发快照，无法做负对照（请先 flow_dispatch）'
  assert.equal(guidanceSceneFor(missingSnapshotMsg), 'falsify_snapshot_missing')
  assert.equal(nextForMessage(missingSnapshotMsg)?.code, 'FALSIFY_SNAPSHOT_MISSING')
  assert.ok(nextForMessage(missingSnapshotMsg)?.tools?.includes('flow_dispatch'))

  const emptySnapshot = '当前任务卡（card_ts=1798343000828）已派发但派发快照为空（scope 与 new_files 均为空，没有授权任何可还原文件），没有可还原的派发快照，无法做负对照；重复 flow_dispatch 不会产生可还原快照。'
  assert.equal(guidanceSceneFor(emptySnapshot), 'falsify_snapshot_empty')
  assert.equal(nextForMessage(emptySnapshot)?.code, 'FALSIFY_SNAPSHOT_EMPTY')
  assert.equal(nextForMessage(emptySnapshot)?.tool, 'flow_submit_requirement')

  const mismatch = '已有的验证结果与负对照的运行结果不一致，不能记录 PASS 裁定。请重新调用 flow_falsify（它会把改动后的运行写为验证证据）。'
  assert.equal(guidanceSceneFor(mismatch), 'falsify_missing')
  assert.equal(nextForMessage(mismatch)?.code, 'FALSIFY_REQUIRED')
  assert.equal(guidanceSceneFor('验证证据与负对照不一致'), 'falsify_missing')
  assert.equal(nextForMessage('验证证据与负对照不一致')?.code, 'FALSIFY_REQUIRED')

  const recordPath = '绝对路径 scope 无法证明属于某个 Git 仓库根（请显式传 cwd 指定项目根）：D:\\RecordingHub'
  assert.equal(guidanceSceneFor(recordPath), 'invalid_arguments')
  assert.equal(nextForMessage(recordPath)?.code, 'INVALID_ARGUMENTS')
  assert.notEqual(guidanceSceneFor(recordPath), 'no_card')
  assert.equal(guidanceSceneFor('ERROR: record missing, dispatch forbidden'), 'no_card')
  assert.equal(nextForMessage('ERROR: record missing, dispatch forbidden')?.code, 'NO_CARD')
})


test('3.24.9 回归：已派发但空快照不再循环提示先 flow_dispatch', async () => {
  const sid = 'empty-snapshot-' + Date.now()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-empty-snapshot-'))
  try {
    saveState(sid, {
      ...defaultState(),
      card_ts: 2002,
      dispatch_count: 1,
      card: { goal: 'empty-scope', quote: 'q', scope: [], new_files: [], verify: { cmd: 'node -e "process.exit(0)"' }, env: { project: work } },
    })
    const res = await runNegativeControl(sid, 'node -e "process.exit(0)"', work)
    assert.equal(res.ok, false)
    const msg = String(res.error || '')
    assert.match(msg, /已派发但派发快照为空/)
    assert.match(msg, /重复 flow_dispatch 不会产生可还原快照/)
    assert.ok(!/请先 flow_dispatch/.test(msg))
    assert.equal(nextForMessage(msg)?.code, 'FALSIFY_SNAPSHOT_EMPTY')
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('3.24.9 回归：锚点失败把脱敏候选原话片段带进错误与 fix', () => {
  const verified = ['好的，继续，不用问我，自行决策把验证和收尾做完。']
  const quoteRes = checkQuoteAnchor('请帮我继续，不用问我，自行决策把验证和收尾做完。', ['请把活干完'], verified)
  assert.ok(quoteRes)
  assert.ok(quoteRes.diagnostic?.candidate_quote)
  assert.match(quoteRes.reason, /候选片段/)
  assert.ok(quoteRes.reason.includes(quoteRes.diagnostic.candidate_quote))

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-anchor-candidate-'))
  try {
    const newRes = validateNewFiles(['new-test-file.txt'], [], work, {
      newFilesAllowed: true,
      reason: '允许新建 new-test-file.txt 用于回归',
      userMessages: ['其他无关对话'],
      verifiedUserMessages: ['好的，允许新建 new-test-file.txt 用于回归。'],
      existence: false,
    })
    assert.equal(newRes.ok, false)
    assert.ok(newRes.fix?.candidate_quote)
    assert.match(newRes.reason, /候选片段/)
    assert.ok(newRes.reason.includes(newRes.fix.candidate_quote))
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})
