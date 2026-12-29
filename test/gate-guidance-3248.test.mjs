// 3.24.8 门禁摩擦收敛：新文件授权锚定提示与改卡后旧派发快照提示的负对照基线回归。
// 本文件以独立测试文件存在，保证负对照能在「修复前源码 + 本测试」下真实失败。
import './_isolate-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { friendlyGuidance, guidanceSceneFor, nextForMessage } from '../src/friendly-guidance.js'
import { formatError, runNegativeControl } from '../src/dispatch.js'
import { RUNS_DIR, sanitizeId, saveState, defaultState } from '../src/state.js'

test('新文件授权锚定提示可执行且机器可读 next 明确', () => {
  const anchorMsg = '新文件授权说明无法在用户原话中定位（需引用用户明确同意新建该文件的原话），拒绝派发'
  assert.equal(guidanceSceneFor(anchorMsg), 'new_file_anchor_missing')
  assert.equal(nextForMessage(anchorMsg)?.code, 'NEW_FILE_AUTH_UNANCHORED')
  const anchorPro = formatError(anchorMsg)
  assert.match(anchorPro, /【发生了什么】/)
  assert.match(anchorPro, /【为什么】/)
  assert.match(anchorPro, /【你现在该怎么做】/)
  assert.match(anchorPro, /newFilesReason/)
  assert.match(anchorPro, /逐字/)
  assert.equal(formatError(anchorPro), anchorPro)
  const anchorGuide = friendlyGuidance('new_file_anchor_missing', { mode: 'guide' })
  assert.match(anchorGuide, /newFilesReason/)
  assert.match(anchorGuide, /【可直接复制给 AI】/)
  const anchorProFromScene = friendlyGuidance('new_file_anchor_missing', { mode: 'pro' })
  assert.match(anchorProFromScene, /new_files_reason/)
})

test('改卡后负对照识别旧卡快照并指引重新 flow_dispatch', async () => {
  const changedMsg = '当前任务卡在派发后有更新（当前 card_ts=2002，已有派发快照属于旧卡 card_ts=1001），旧派发快照不能复用作负对照；请对当前任务卡重新 flow_dispatch 后再 flow_falsify'
  assert.equal(guidanceSceneFor(changedMsg), 'card_changed_after_dispatch')
  assert.equal(nextForMessage(changedMsg)?.code, 'CARD_CHANGED_AFTER_DISPATCH')
  assert.equal(nextForMessage(changedMsg)?.tool, 'flow_dispatch')
  const changedPro = formatError(changedMsg)
  assert.match(changedPro, /【发生了什么】/)
  assert.match(changedPro, /旧卡/)
  assert.match(changedPro, /重新调用 flow_dispatch/)
  assert.equal(formatError(changedPro), changedPro)

  const sid = 'gate-guidance-3248-' + Date.now()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-guidance-3248-'))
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
