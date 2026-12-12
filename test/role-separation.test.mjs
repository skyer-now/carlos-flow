// 角色隔离与防假绿回归（对齐真实闸门顺序）
//
// 三条不变式：
//   1. 执行者（executor）不能自批 PASS —— 由门禁 7/9 的 role 闸门拦下，并给出「下一步」；
//   2. 审查者（auditor）处于只读审查态时，写文件命令被 gate-eval 硬拦截；
//   3. 审查轴未齐时不能落 PASS（防止空话/机器人互评推动完成）。
//
// 注意：这里**不再**断言 flow_audit_submit 会按 evidence 文案拒绝提交。
// 那种「按正则猜证据真假」的硬闸会误杀正常结论、破坏向后兼容，
// 真正有判别力的证据约束由 verify（真实 exitCode）+ falsify（负对照）+ 轴结论三重闸门承担。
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
  env: { CARLOS_FLOW_HOME: home },
})

const call = async (name, args) => {
  const r = await client.request('tools/call', { name, arguments: args }, 20000)
  return { ok: !r.result?.isError, text: r.result?.content?.[0]?.text || '' }
}

try {
  await client.initialize()

  const sid = 'sid-role-' + Date.now()
  fs.writeFileSync(path.join(work, 'app.js'), 'console.log(1)\n')
  await call('carlos_task', { action: 'add_user_msg', sessionId: sid, text: '角色隔离测试' })

  const card = await call('carlos_task', {
    action: 'start',
    sessionId: sid,
    goal: '角色隔离测试',
    quote: '角色隔离测试',
    scope: ['app.js'],
    files: [{ path: 'app.js', line: 1 }],
    acceptance: ['ok'],
    // 验证命令必须真的能区分改动前后，否则负对照不成立（无法推进到 role 闸门）
    verify: { cmd: "node -e \"process.exit(require('fs').readFileSync('app.js','utf8').includes('fixed')?0:1)\"" },
    confirmed: true,
    cwd: work,
  })
  assert.equal(JSON.parse(card.text).ok, true, card.text)

  // ── 1. 执行者自批：必须被 role 闸门拦下，且给出「下一步」 ──
  await call('carlos_task', { action: 'claim', sessionId: sid, role: 'executor' })
  await call('carlos_task', { action: 'dispatch', sessionId: sid, role: 'executor', run: false, cwd: work })
  // 先让验证与负对照真正成立，才能把闸门推进到「role 必须是 auditor」这一道
  fs.writeFileSync(path.join(work, 'app.js'), 'fixed\n')
  const verified = await call('carlos_verify', { action: 'run', sessionId: sid, cwd: work })
  assert.equal(verified.ok, true, '验证应通过：' + verified.text.slice(0, 150))
  const falsified = await call('carlos_verify', { action: 'falsify', sessionId: sid, cwd: work })
  assert.equal(falsified.ok, true, '负对照应成立：' + falsified.text.slice(0, 150))

  const verdict = await call('carlos_review', { action: 'verdict', sessionId: sid, verdict: 'PASS', cwd: work })
  assert.equal(verdict.ok, false, '执行者自批必须被拒绝：' + verdict.text.slice(0, 120))
  assert.match(verdict.text, /auditor/, '拒绝原因必须点明需要 auditor 角色')
  assert.match(verdict.text, /下一步/, '拒绝原因必须给出可操作的下一步')
  assert.match(verdict.text, /flow_claim\(role="auditor"\)/, '下一步必须给出领取 auditor 的具体调用')
  assert.match(verdict.text, /claimed_role=executor/, '必须回显当前会话的 claimed_role')

  // ── 2. auditor 只读：写文件与写命令都被硬拦截，只读放行 ──
  await call('carlos_task', { action: 'claim', sessionId: sid, role: 'auditor' })
  const { evaluateToolCall } = await import('../src/judge/gate-eval.js')

  const writeBlocked = evaluateToolCall({
    tool: 'Write',
    input: { path: path.join(work, 'app.js') },
    cwd: work,
    env: process.env,
    sessionId: sid,
  })
  assert.equal(writeBlocked.allow, false, 'auditor 写文件必须被拦截')
  assert.match(writeBlocked.reason, /审查者（auditor）处于只读审查模式/)

  const shellBlocked = evaluateToolCall({
    tool: 'Bash',
    input: { command: 'echo hi > out.txt' },
    cwd: work,
    env: process.env,
    sessionId: sid,
  })
  assert.equal(shellBlocked.allow, false, 'auditor 写文件命令必须被拦截')
  assert.match(shellBlocked.reason, /审查者（auditor）处于只读审查模式/)

  const readAllowed = evaluateToolCall({
    tool: 'Bash',
    input: { command: 'ls -la 2>/dev/null' },
    cwd: work,
    env: process.env,
    sessionId: sid,
  })
  assert.equal(readAllowed.allow, true, 'auditor 只读命令必须放行')

  // ── 3. 审查轴未齐时不能落 PASS ──
  const verdictNoAxes = await call('carlos_review', { action: 'verdict', sessionId: sid, verdict: 'PASS', cwd: work })
  assert.equal(verdictNoAxes.ok, false, '轴未齐时不能落 PASS')
  assert.match(verdictNoAxes.text, /审查轴未齐|两轴|未派发|验证/, '拒绝原因必须指向缺失的前置条件')

  // 提交审查结论本身不应因 evidence 措辞被拒（向后兼容：不按文案猜真假）
  const axes = await call('carlos_review', { action: 'axes', sessionId: sid, cwd: work })
  const axesData = JSON.parse(axes.text)
  assert.equal(axesData.ok, true, axes.text)
  const dispatched = Array.isArray(axesData.axes) ? axesData.axes : ['standards', 'spec']
  const submit = await call('carlos_review', {
    action: 'submit',
    sessionId: sid,
    axis: dispatched[0],
    batch_id: axesData.batch_id,
    verdict: 'PASS',
    evidence: '人工核验：逐条对照验收标准',
  })
  assert.equal(submit.ok, true, '正常文字结论应可提交（不得按措辞拦截）：' + submit.text.slice(0, 120))

  console.log('ROLE_SEPARATION_OK')
} finally {
  await client.close()
}