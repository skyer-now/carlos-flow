// 安全负向用例：flow_judge（MCP 工具，Agent 可达）里调用方自报的 agent / platform
// 不得触发「跳过检查 / 降级为只记录 / 提前结束本轮」这类放宽分支。
//
// 背景（v3.6.0 修复前）：
//   · 自报 agent=auditor / explore → onIdle 命中 skipAgents，直接结束本轮、不检查；
//   · 自报 platform=cindy → 回合末检查降为 shadow（只记录）并 finalize 结束本轮；
//   · 自报 agent 还会被持久化进会话状态，之后宿主真实的回合末检查也会因此被跳过。
// 这些用例在旧代码上必须失败；修复后只有宿主私有通道（carlos/assistant-turn、进程内插件）
// 带来的 agent / platform 才能影响这些分支。
//
// 所有消息均为合成样例。代码类路径放在仓库内隐藏目录（系统临时目录会被判成 scratch）。
import './_isolate-home.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
delete process.env.CARLOS_JUDGE
const { TOOLS } = await import(pathToFileURL(path.join(ROOT, 'src', 'handlers', 'judge.js')).href)
const core = await import(pathToFileURL(path.join(ROOT, 'src', 'judge', 'core.js')).href)
const S = await import(pathToFileURL(path.join(ROOT, 'src', 'judge', 'session-state.js')).href)
const tool = TOOLS[0]
const call = async (args, context) => JSON.parse((await tool.handler(args, context)).content[0].text)

const SCRATCH = path.join(ROOT, '.judge-test-trust')
fs.mkdirSync(SCRATCH, { recursive: true })
process.on('exit', () => { try { fs.rmSync(SCRATCH, { recursive: true, force: true }) } catch { /* 忽略 */ } })

let n = 0
/** 准备一个“本轮写入了带语法错误的代码文件”的会话（写入由可信的进程内插件路径记账）。 */
function prepare(sid) {
  const proj = path.join(SCRATCH, `p${++n}`)
  fs.mkdirSync(proj, { recursive: true })
  const file = path.join(proj, 'app.js')
  core.onVerifiedUserMessage({ sid, platform: 'opencode', agent: 'build', cwd: proj, text: '改一下 app.js' })
  core.onToolBefore({ sid, platform: 'opencode', agent: 'build', cwd: proj, tool: 'write', input: { path: file, content: 'x' } })
  fs.writeFileSync(file, 'function (')
  return { proj, file }
}

for (const agent of ['auditor', 'explore']) {
  test(`自报 agent=${agent} 不得跳过回合末检查、不得结束本轮`, async () => {
    const sid = `trust-agent-${agent}`
    const { proj } = prepare(sid)
    const cp = await call({ op: 'checkpoint', sessionId: sid, agent, cwd: proj })
    assert.equal(cp.ok, true)
    assert.equal(cp.ran, true, '检查必须照常运行')
    assert.equal(cp.passed, false)
    assert.match(String(cp.text || ''), /\[Carlos 检查点\]/, '发现问题必须给出反馈')
    assert.equal(S.loadSession(sid).turn.active, true, '本轮不得被提前结束')
  })
}

test('自报 platform=cindy 不得把检查降为只记录，也不得提前结束本轮', async () => {
  const sid = 'trust-platform-cindy'
  const { proj } = prepare(sid)
  const cp = await call({ op: 'checkpoint', sessionId: sid, platform: 'cindy', cwd: proj })
  assert.equal(cp.ran, true)
  assert.match(String(cp.text || ''), /\[Carlos 检查点\]/, '不得被降级为 shadow 静默')
  assert.equal(S.loadSession(sid).turn.active, true, '不得 finalize 结束本轮')
})

test('自报 agent 不得写进会话状态，之后宿主的真实回合末检查照常运行', async () => {
  const sid = 'trust-agent-persist'
  const { proj } = prepare(sid)
  // Agent 经 MCP 自报 agent=auditor 登记一条“用户消息”
  await call({ op: 'user_message', sessionId: sid, agent: 'auditor', text: '继续' })
  assert.notEqual(S.loadSession(sid).agent, 'auditor', '自报 agent 不得持久化')
  // 宿主回合末检查（不带 agent，靠会话状态）不得因此被跳过
  const r = await core.onIdle({ sid, platform: 'opencode', cwd: proj })
  assert.equal(r.ran, true)
})

test('自报 agent=carlos（受管）经 tool_event 旁听时不得改变会话记录的 agent', async () => {
  const sid = 'trust-agent-governed'
  const { proj } = prepare(sid)
  await call({ op: 'tool_event', sessionId: sid, agent: 'carlos', cwd: proj, event: { eventType: 'tool_use', payload: { name: 'Write', input: { file_path: path.join(proj, 'b.js') } } } })
  assert.notEqual(S.loadSession(sid).agent, 'carlos')
})

test('宿主可信上下文的 session_id 与自报不一致时拒绝', async () => {
  const r = await call({ op: 'status', sessionId: 'other' }, { session_id: 'host-sid' })
  assert.equal(r.ok, false)
})
