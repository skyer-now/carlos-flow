// Cindy 侧智能判定钩子：真实后端（随包 MCP），宿主事件与裁决由 VM 模拟。
//   · did-tool-execution：只旁听记账，无回包；
//   · will-assistant-message：默认只记录（exitRewrite=shadow）→ allow；
//     启用后（enforce）有问题才把检查结果追加到回复末尾，原文保留；通过则静默放行；
//   · 任何后端失败 → allow（不能丢回复）；
//   · will-user-message：遗留问题提醒只出现一次。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { startMcpClient, HOST_MANAGED_NODE_ARGS } from './_mcp-client.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-cindy-judge-'))
const work = path.join(root, '.judge-test', 'cindy-' + process.pid)
fs.mkdirSync(work, { recursive: true })
process.env.CARLOS_FLOW_HOME = home
delete process.env.CARLOS_JUDGE
const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8')
const server = startMcpClient({ entry: path.join(root, 'src/index.js'), cwd: root, env: { CARLOS_FLOW_HOME: home }, surface: 'default', nodeArgs: HOST_MANAGED_NODE_ARGS })
let handler
const sent = []
const calls = []
let nodeFail = false
vm.runInNewContext(source, { console, setInterval, clearInterval, cindy: {
  onHostMessage(fn) { handler = fn },
  send(msg) { sent.push(msg) },
  node: { async request(req) {
    calls.push(req)
    if (nodeFail) throw new Error('node bridge down')
    const reply = await server.request(req.method, req.params)
    assert.equal(reply.error, undefined, '真实后端不得返回协议错误')
    return { ok: true, result: reply.result }
  } },
} })

const REPLY = '已完成修改，请查看。'
async function user(sid, text) {
  sent.length = 0
  await handler({ type: 'event', name: 'will-user-message', hookId: 'u-' + sid, data: { sessionId: sid, text } })
  return sent[0]
}
async function tool(sid, file) {
  sent.length = 0
  await handler({ type: 'event', name: 'did-tool-execution', data: { sessionId: sid, eventType: 'tool_use', payload: { name: 'Write', input: { file_path: file }, id: 't1' } } })
  assert.equal(sent.length, 0, '旁听事件不回包')
}
async function exit(sid, text = REPLY) {
  sent.length = 0
  await handler({ type: 'event', name: 'will-assistant-message', hookId: 'a-' + sid, data: { sessionId: sid, text } })
  assert.equal(sent.length, 1, '出口钩子只回一份裁决')
  assert.equal(sent[0].hookId, 'a-' + sid)
  return sent[0]
}
function enableRewrite(mode) {
  fs.writeFileSync(path.join(home, 'judge.json'), JSON.stringify({ features: { exitRewrite: mode } }))
}

try {
  await server.initialize()

  // 1. 默认（shadow）：有问题也只记录，回复原样放行
  const bad = path.join(work, 'bad.js')
  fs.writeFileSync(bad, 'function (')
  await user('s-shadow', '改一下 bad.js')
  await tool('s-shadow', bad)
  const shadow = await exit('s-shadow')
  assert.equal(shadow.action, 'allow', '默认不改写用户可见回复')
  console.log('通过：默认 shadow，不改写回复')

  // 2. enforce：有问题 → 回复末尾追加检查结果，原文保持在前
  enableRewrite('enforce')
  await user('s-enforce', '改一下 bad.js')
  await tool('s-enforce', bad)
  const rewritten = await exit('s-enforce')
  assert.equal(rewritten.action, 'rewrite')
  assert.ok(rewritten.text.startsWith(REPLY), '原回复必须保持在前且不变')
  assert.match(rewritten.text, /\[Carlos 检查点\]/)
  assert.match(rewritten.text, /bad\.js/)
  console.log('通过：enforce 时追加检查结果，原回复不变')

  // 3. 通过 → 静默放行（读类工具与无问题文件）
  const good = path.join(work, 'good.js')
  fs.writeFileSync(good, 'const ok = 1\n')
  await user('s-good', '改一下 good.js')
  await tool('s-good', good)
  assert.equal((await exit('s-good')).action, 'allow', '无问题静默放行')
  await user('s-none', '只是问个问题')
  assert.equal((await exit('s-none')).action, 'allow', '本轮无改动不检查')
  console.log('通过：无问题或无改动时静默')

  // 4. 过长回复不改写（避免超过宿主 16000 字符上限而被丢弃）
  await user('s-long', '改一下 bad.js')
  await tool('s-long', bad)
  assert.equal((await exit('s-long', 'x'.repeat(15600))).action, 'allow', '超长回复放行，不冒险改写')
  console.log('通过：超长回复不改写')

  // 5. 后端失败 → allow
  nodeFail = true
  try {
    assert.equal((await exit('s-fail')).action, 'allow', '后端失败必须 fail-open')
    sent.length = 0
    await handler({ type: 'event', name: 'did-tool-execution', data: { sessionId: 's-fail', eventType: 'tool_use', payload: { name: 'Write', input: {} } } })
  } finally {
    nodeFail = false
  }
  console.log('通过：后端失败不丢回复、不抛错')

  // 6. 请求预算：每个钩子都满足宿主 1000–120000ms 约束
  for (const req of calls) {
    assert.ok(req.timeoutMs >= 1000 && req.timeoutMs <= 120000, '超时必须在宿主允许范围内：' + req.timeoutMs)
    // 用户消息走宿主私有方法（不是工具调用），参数里只有会话与原文
    if (req.method === 'carlos/user-turn') { assert.deepEqual(Object.keys(req.params).sort(), ['sessionId', 'text']); continue }
    // v3.6.0：出口钩子与工具旁听走宿主私有方法，不再经 Agent 可达的 tools/call
    if (req.method === 'carlos/assistant-turn') { assert.deepEqual(Object.keys(req.params).sort(), ['sessionId', 'text']); continue }
    if (req.method === 'carlos/tool-event') { assert.deepEqual(Object.keys(req.params).sort(), ['event', 'sessionId']); continue }
    assert.equal(req.method, 'tools/call')
    assert.equal(req.params.arguments.action, req.params.arguments.action === 'trigger_check' ? 'trigger_check' : 'judge')
  }
  console.log('通过：请求预算合规')
  console.log('CINDY_JUDGE_HOOKS_OK（非桌面真机验收）')
} finally {
  await server.close()
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(path.join(root, '.judge-test'), { recursive: true, force: true })
}
