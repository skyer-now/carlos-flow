import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMcpClient } from './_mcp-client.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'role-sep-'))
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

  const sid = 'sid-role-' + Date.now()
  fs.writeFileSync(path.join(work, 'app.js'), 'console.log(1)\n')
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: { action: 'add_user_msg', sessionId: sid, text: '角色隔离测试' },
  }, 10000)

  const cardRes = await client.request('tools/call', {
    name: 'carlos_task',
    arguments: {
      action: 'start',
      sessionId: sid,
      goal: '角色隔离测试',
      quote: '角色隔离测试',
      scope: ['app.js'],
      acceptance: ['ok'],
      verify: { cmd: 'node -e 0' },
      confirmed: true,
      cwd: work,
    },
  }, 10000)
  assert.equal(JSON.parse(cardRes.result.content[0].text).ok, true)

  // 1. executor 自批阻断
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: { action: 'claim', sessionId: sid, role: 'executor' },
  }, 10000)

  const verdictRes = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: { action: 'verdict', sessionId: sid, verdict: 'PASS' },
  }, 10000)
  const vText = verdictRes.result?.content?.[0]?.text || ''
  assert.match(vText, /自批阻断|auditor/i)

  // 2. auditor 角色写文件 -> gate-eval 拦截
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: { action: 'claim', sessionId: sid, role: 'auditor' },
  }, 10000)

  const { evaluateToolCall } = await import('../src/judge/gate-eval.js')
  const gateRes = evaluateToolCall({
    tool: 'Write',
    input: { path: path.join(work, 'app.js') },
    cwd: work,
    env: process.env,
    sessionId: sid,
  })
  assert.equal(gateRes.allow, false)
  assert.match(gateRes.reason, /审查者（auditor）处于只读审查模式/)

  // 3. 双轴均无实测 evidence -> verdict PASS 被阻断
  // 派发审计轴
  const axesRes = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: { action: 'axes', sessionId: sid, cwd: work },
  }, 10000)
  const axesData = JSON.parse(axesRes.result.content[0].text)

  // 提交 spec，但是不带物理实测证据的空话证据（或伪共识拦截）
  // 伪共识拦截会在 submit 时直接拦下无物理实测证据的 PASS
  const submitFake = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: {
      action: 'submit',
      sessionId: sid,
      axis: 'spec',
      batch_id: axesData.batch_id,
      verdict: 'PASS',
      evidence: '我觉得写得挺好的，逻辑没问题，同意放行',
    },
  }, 10000)
  const fakeText = submitFake.result?.content?.[0]?.text || ''
  assert.match(fakeText, /必须附带可验证的实测摘要/)

  console.log('ROLE_SEPARATION_OK')
} finally {
  await client.close()
}
