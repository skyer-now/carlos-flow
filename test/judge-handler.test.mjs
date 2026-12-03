// flow_judge 入口测试：Cindy 事件适配、用户消息登记、旁听记账与回合末检查。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-judge-h-'))
process.env.CARLOS_FLOW_HOME = home
delete process.env.CARLOS_JUDGE
const { TOOLS } = await import(pathToFileURL(path.join(ROOT, 'src', 'handlers', 'judge.js')).href)
const { extractCindyToolUse, canonicalToolName } = await import(pathToFileURL(path.join(ROOT, 'src', 'judge', 'adapters.js')).href)
const tool = TOOLS[0]
const call = async (args) => JSON.parse((await tool.handler(args)).content[0].text)
const SCRATCH = path.join(ROOT, '.judge-test')
fs.mkdirSync(SCRATCH, { recursive: true })
process.on('exit', () => { try { fs.rmSync(SCRATCH, { recursive: true, force: true }) } catch { /* 忽略 */ } })

test('适配器：只认 tool_use；容忍多种载荷形状；解析不到返回 null', () => {
  assert.equal(extractCindyToolUse({ eventType: 'tool_result', payload: { name: 'write' } }), null)
  assert.equal(extractCindyToolUse({ eventType: 'tool_use', payload: { foo: 1 } }), null)
  const a = extractCindyToolUse({ eventType: 'tool_use', payload: { name: 'Write', input: { file_path: 'a.js' }, id: 't1' } })
  assert.deepEqual([a.tool, a.input.file_path, a.id], ['write', 'a.js', 't1'])
  const b = extractCindyToolUse({ eventType: 'tool_use', truncated: true, payload: { item: { toolName: 'Bash', arguments: '{"command":"ls"}' } } })
  assert.deepEqual([b.tool, b.input.command, b.truncated], ['shell', 'ls', true])
  assert.equal(canonicalToolName('apply_patch'), 'apply_patch')
})

test('flow_judge：缺参数与未知 op 返回失败而不抛错', async () => {
  assert.equal((await call({ op: 'status' })).ok, false)
  assert.equal((await call({ op: 'nope', sessionId: 's' })).ok, false)
})

test('flow_judge：用户消息 → 旁听写入 → 回合末发现新语法错误 → 状态可查', async () => {
  const proj = path.join(SCRATCH, 'h1'); fs.mkdirSync(proj, { recursive: true })
  const file = path.join(proj, 'a.js')
  const base = { sessionId: 'hs1', platform: 'cindy', agent: 'build', cwd: proj }
  const m = await call({ ...base, op: 'user_message', text: '改一下 a.js' })
  assert.equal(m.ok, true)
  fs.writeFileSync(file, 'function (')
  const ev = await call({ ...base, op: 'tool_event', event: { eventType: 'tool_use', payload: { name: 'Write', input: { file_path: file } } } })
  assert.equal(ev.recorded, true)
  const skip = await call({ ...base, op: 'tool_event', event: { eventType: 'tool_result', payload: {} } })
  assert.equal(skip.recorded, false)
  const cp = await call({ ...base, op: 'checkpoint' })
  assert.equal(cp.ran, true)
  // 旁听没有改动前快照：无法确认基线，降级为警告而不是失败
  assert.equal(cp.findings[0].code, 'syntax_unknown_baseline')
  const st = await call({ ...base, op: 'status' })
  assert.equal(st.session.sid, 'hs1')
  assert.equal(st.features.preWrite, 'enforce')
  assert.equal(Array.isArray(st.events), true)
})

test('flow_judge：旁听模式不拦、不发减速带（凭证文件也只记账）', async () => {
  const proj = path.join(SCRATCH, 'h2'); fs.mkdirSync(proj, { recursive: true })
  const base = { sessionId: 'hs2', platform: 'cindy', agent: 'build', cwd: proj }
  await call({ ...base, op: 'user_message', text: '开始' })
  const ev = await call({ ...base, op: 'tool_event', event: { eventType: 'tool_use', payload: { name: 'write', input: { path: path.join(proj, '.env') } } } })
  assert.equal(ev.ok, true)
  assert.equal(ev.recorded, true)
})
