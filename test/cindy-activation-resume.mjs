// 验证自动激活提示与已有卡静默放行；真实后端，Host 事件与裁决消费由 VM 模拟。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { startMcpClient, HOST_MANAGED_NODE_ARGS } from './_mcp-client.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-activation-resume-'))
process.env.CARLOS_FLOW_HOME = home
const { defaultState, saveState, resolveSessionDir } = await import('../src/state.js')
const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8')
// 与真实 Cindy 一致：由宿主托管启动（宿主私有方法 carlos/user-turn 只在这种进程里存在）。
const server = startMcpClient({ nodeArgs: HOST_MANAGED_NODE_ARGS, entry: path.join(root, 'src/index.js'), cwd: root,
  env: { CARLOS_FLOW_HOME: home }, surface: 'default' })
const message = '实现工作流门禁功能，修改代码并运行测试验证，修复bug和重构模块'
let handler
const sent = []
const calls = []
// 模拟一次 node 桥不可用：用于证明诊断能区分「事件未投」与「node 失败」。
let nodeFail = null
vm.runInNewContext(source, { console, setInterval, clearInterval, cindy: {
  onHostMessage(fn) { handler = fn },
  send(msg) { sent.push(msg) },
  node: { async request(req) {
    calls.push(req)
    if (nodeFail) throw new Error(nodeFail)
    const reply = await server.request(req.method, req.params)
    assert.equal(reply.error, undefined, '真实后端不得返回协议错误')
    return { ok: true, result: reply.result }
  } },
} })
async function event(sid, text) {
  sent.length = 0
  await handler({ type: 'event', name: 'will-user-message', hookId: sid,
    data: { sessionId: sid, text } })
  assert.equal(sent.length, 1, '每次询问只回一份裁决')
  assert.equal(sent[0].hookId, sid, '裁决归属必须不变')
  return sent[0]
}
try {
  await server.initialize()
  for (const [label, extra] of [
    ['进行中', { claimed: true, dispatch_count: 1 }],
    ['已完成', { completed_ok: true, verdict: 'PASS' }],
    ['过期', { stale: true }],
    ['待处理', { verdict: 'LOCAL' }],
    ['占位卡', { activation_pending: ['scope', 'acceptance', 'verify.cmd'],
      activation_activated: true, activation_source: 'auto_trigger' }],
  ]) {
    const sid = 'resume-' + label
    saveState(sid, { ...defaultState(), card_ts: Date.now(), last_user_ts: Date.now(),
      card: { goal: '不可覆盖的旧任务', quote: '旧任务', scope: [], acceptance: [],
        verify: { cmd: '' }, env: { project: root } }, ...extra })
    const stateFile = path.join(resolveSessionDir(sid), 'state.json')
    const before = fs.readFileSync(stateFile, 'utf8')
    const verdict = await event(sid, message)
    assert.equal(verdict.action, 'allow', label + '卡必须后台静默放行，不向可见正文追加接续提示')
    assert.equal(verdict.text, undefined, label + '卡不得改写或追加用户消息')
    assert.doesNotMatch(JSON.stringify(verdict), /已有任务卡|本次未新开卡|carlos_manage/, '裁决不得携带内部接续指令')
    assert.equal(fs.readFileSync(stateFile, 'utf8'), before, label + '卡及证据不得被改写')
    console.log('通过：' + label + '卡后台静默放行，原状态逐字节未变')
  }
  sent.length = 0
  await handler({ type: 'tool-call', tool: 'list_tools', args: {}, callId: 'diag-existing' })
  const existingDiag = sent[0].result.diagnostics.will_user_message
  assert.equal(existingDiag.last.decision, 'allow_resume_silent', '已有卡必须记为后台静默放行')
  assert.equal(existingDiag.last.resume_required, true, '确实命中了已有卡分支')
  assert.equal(existingDiag.last.verdict_sent, true, '静默放行也必须回一份裁决')
  console.log('通过：已有卡后台静默放行诊断一致')
  const first = await event('new-task', message)
  assert.equal(first.action, 'rewrite')
  assert.match(first.text, /已登记占位卡/, '首次激活行为保留')
  console.log('通过：首次自动开卡仍有提示')
  const readonlySid = 'readonly-task'
  saveState(readonlySid, { ...defaultState(), card_ts: Date.now(),
    card: { goal: '旧任务', scope: [], acceptance: [], verify: { cmd: '' } } })
  const readonly = await event(readonlySid, '只分析原因，先别改代码，不要执行测试')
  assert.equal(readonly.action, 'allow', '只读请求不能因旧卡而被追加开发提示')
  console.log('通过：只读请求不追加接续提示')
  for (const req of calls) {
    if (req.method === 'tools/list') continue
    assert.equal(req.timeoutMs, 1500, '符合宿主 1000–120000ms 约束')
    assert.equal(req.maxTotalMs, 1600)
  }
  const toolCalls = calls.filter((r) => r.method === 'tools/call')
  const userTurns = calls.filter((r) => r.method === 'carlos/user-turn')
  const toolListCalls = calls.filter((r) => r.method === 'tools/list')
  assert.equal(toolListCalls.length, 1, '只读取一次工具目录')
  assert.equal(toolCalls.length + userTurns.length + toolListCalls.length, calls.length, '只允许工具调用、工具目录与宿主私有方法三类请求')
  for (const req of toolCalls) {
    assert.equal(req.params.arguments.cwd, undefined, '事件没有可信目录，不得猜测')
    assert.equal(req.params.arguments.recentMessages, undefined, '事件没有历史，不得补造')
    assert.equal(req.params.arguments.action, 'trigger_check', '工具调用只做触发检查，不能偷偷运行验证或覆盖旧卡')
  }
  assert.equal(toolCalls.length, 7, '每次事件仍只发一次触发请求')
  // 真实用户消息改走宿主私有方法登记（Agent 的工具调用到不了这里），不再经 tools/call 的 flow_judge。
  assert.equal(userTurns.length, 7, '每次事件另发一次真实用户消息登记（并行，不增加串行耗时）')
  for (const r of userTurns) {
    assert.equal(typeof r.params.sessionId, 'string')
    assert.equal(typeof r.params.text, 'string')
  }
  console.log('通过：请求数和预算不增加，不伪造目录与历史')

  // ---- 诊断：与裁决一致、有界、不含正文 ----
  sent.length = 0
  await handler({ type: 'tool-call', tool: 'list_tools', args: {}, callId: 'diag-1' })
  assert.equal(sent.length, 1, 'list_tools 只回一份结果')
  const overview = sent[0].result
  const diagBox = overview.diagnostics && overview.diagnostics.will_user_message
  assert.ok(diagBox, '概览必须带 diagnostics.will_user_message')
  assert.equal(diagBox.events, 7, '事件计数必须等于实际询问次数')
  assert.equal(diagBox.last.decision, 'allow_no_trigger', '诊断结论必须与最后一条裁决 allow 一致')
  assert.equal(diagBox.last.verdict_sent, true)
  assert.equal(diagBox.last.received, true)
  assert.equal(typeof diagBox.last.duration_ms, 'number')
  const diagJson = JSON.stringify(diagBox)
  assert.equal(diagJson.includes(message), false, '诊断不得存用户正文')
  assert.equal(diagJson.includes('旧任务'), false, '诊断不得存卡片正文')
  assert.equal(diagJson.includes(root), false, '诊断不得存 cwd/仓库路径')
  for (const banned of ['"text"', '"cwd"', '"command"', '"stack"', '"message"', '"goal"']) {
    assert.equal(diagJson.includes(banned), false, '诊断字段白名单被破坏：' + banned)
  }
  console.log('通过：诊断可读、与裁决一致、不含正文与路径')

  // ---- 诊断：node 失败必须与「后端未触发」区分开，且错误只存白名单分类 ----
  nodeFail = 'node bridge not ready: socket closed'
  try {
    sent.length = 0
    await handler({ type: 'event', name: 'will-user-message', hookId: 'node-fail',
      data: { sessionId: 'node-fail', text: message } })
    assert.equal(sent.length, 1, 'node 失败也必须回一份裁决')
    assert.equal(sent[0].action, 'allow', 'node 失败必须 fail-open，不阻断用户消息')
  } finally {
    nodeFail = null
  }
  sent.length = 0
  await handler({ type: 'tool-call', tool: 'list_tools', args: {}, callId: 'diag-2' })
  const diagBox2 = sent[0].result.diagnostics.will_user_message
  assert.equal(diagBox2.events, 8)
  assert.equal(diagBox2.last.decision, 'allow_node_error', 'node 失败必须归为 allow_node_error，不能冒充未触发')
  assert.equal(diagBox2.last.error_class, 'node_unavailable', '错误必须归入白名单分类')
  assert.equal(diagBox2.last.parse_ok, null, '未拿到响应时不得声称解析成功')
  const diagJson2 = JSON.stringify(diagBox2)
  assert.equal(diagJson2.includes('socket closed'), false, '不得泄漏原始错误文本')
  assert.equal(diagJson2.includes(message), false, '不得存用户正文')
  console.log('通过：node 失败与未触发可区分，且不泄漏原始错误')
  console.log('CINDY_ACTIVATION_RESUME_OK（非桌面真机验收）')
} finally {
  await server.close()
  fs.rmSync(home, { recursive: true, force: true })
}
