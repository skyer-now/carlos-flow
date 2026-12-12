import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMcpClient } from './_mcp-client.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-input-verify-'))
process.env.CARLOS_FLOW_HOME = home
const work = path.join(home, 'work')
fs.mkdirSync(work)

const client = startMcpClient({
  entry: path.join(root, 'src/index.js'),
  cwd: work,
  env: {
    CARLOS_FLOW_HOME: home,
  },
})

try {
  await client.initialize()

  // 1. 初始化一个会话与任务卡
  const sid = 'sid-audit-verify-' + Date.now()
  fs.writeFileSync(path.join(work, 'README.md'), '# test\n')
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: { action: 'add_user_msg', sessionId: sid, text: '审计定向校验' },
  }, 10000)

  const cardRes = await client.request('tools/call', {
    name: 'carlos_task',
    arguments: {
      action: 'start',
      sessionId: sid,
      goal: '审计定向校验',
      quote: '审计定向校验',
      scope: ['README.md'],
      acceptance: ['ok'],
      verify: { cmd: 'node -e 0' },
      confirmed: true,
      cwd: work,
    },
  }, 10000)
  assert.equal(JSON.parse(cardRes.result.content[0].text).ok, true)

  // 2. 调用 flow_audit_axes / carlos_review axes 派发审计
  const axesRes = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: { action: 'axes', sessionId: sid, cwd: work },
  }, 10000)
  const axesData = JSON.parse(axesRes.result.content[0].text)
  assert.equal(axesData.ok, true)

  // 核心断言：派发的各轴 prompt 文件必须真实存在
  const dispatched = Array.isArray(axesData.axes) ? axesData.axes : ['standards', 'spec']
  for (const axis of dispatched) {
    assert.ok(axesData[axis]?.file, `${axis} 轴必须生成 prompt 文件`)
    assert.ok(axesData[axis].file.includes(`_${axis}_`), `${axis} 文件名必须包含轴标识`)
    assert.ok(fs.existsSync(axesData[axis].file), `${axis} prompt 文件必须存在`)
  }

  // 3. 校验声明不存在的 worktree 必须被拦截
  const { loadState, saveState } = await import('../src/state.js')
  const st = loadState(sid)
  st.card.env = { ...(st.card.env || {}), worktree: { task_id: 'invalid-wt' } }
  saveState(sid, st)

  const failRes = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: { action: 'axes', sessionId: sid, cwd: work },
  }, 10000)
  const failText = failRes.result?.content?.[0]?.text || ''
  assert.match(failText, /工作区未登记或不可用/)

  // 4. T16/T17: 批次签发与自动覆盖条目核验
  delete st.card.env.worktree
  saveState(sid, st)
  const axesNewRes = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: { action: 'axes', sessionId: sid, cwd: work },
  }, 10000)
  const axesNewData = JSON.parse(axesNewRes.result.content[0].text)
  assert.equal(axesNewData.ok, true)
  assert.ok(typeof axesNewData.batch_id === 'string' && axesNewData.batch_id.startsWith('batch-'))
  assert.ok(Array.isArray(axesNewData.coverage.files), '必须包含自动覆盖文件条目')
  assert.ok(axesNewData.coverage.files.some(f => f.path === 'README.md'))
  assert.ok(Array.isArray(axesNewData.coverage.acceptance), '必须包含验收项清单')

  // 5. 回传错误 batch_id 提交必须被阻断
  const submitBadBatch = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: {
      action: 'submit',
      sessionId: sid,
      axis: 'standards',
      batch_id: 'batch-mismatched-fake',
      verdict: 'PASS',
      findings: ['ok'],
      evidence: 'exit code 0 passed in 12ms',
    },
  }, 10000)
  const badBatchText = submitBadBatch.result?.content?.[0]?.text || ''
  assert.match(badBatchText, /审查批次已失效或与当前任务卡不匹配/)

  // 6. 回传正确 batch_id 提交成功
  const submitGoodBatch = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: {
      action: 'submit',
      sessionId: sid,
      axis: 'standards',
      batch_id: axesNewData.batch_id,
      coverage_disposition: { files: { f1: 'reviewed' } },
      verdict: 'PASS',
      findings: ['ok'],
      evidence: 'exit code 0 passed in 12ms',
    },
  }, 10000)
  const goodBatchData = JSON.parse(submitGoodBatch.result.content[0].text)
  assert.equal(goodBatchData.ok, true)
  assert.equal(goodBatchData.batch_id, axesNewData.batch_id)

  console.log('AUDIT_INPUT_VERIFY_OK')
} finally {
  await client.close()
}
