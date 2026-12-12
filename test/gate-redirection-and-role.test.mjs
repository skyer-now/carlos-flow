import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluateToolCall } from '../src/judge/gate-eval.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-gate-role-home-'))
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-gate-role-cwd-'))
const env = { ...process.env, CARLOS_FLOW_HOME: home, CARLOS_FLOW_STATE_DIR: path.join(home, 'gate-state') }

const bash = (command, extra = {}) => evaluateToolCall({ tool: 'Bash', input: { command }, cwd, env, ...extra })

test('1. ls -la 2>/dev/null -> ALLOW', () => {
  const r = bash('ls -la 2>/dev/null')
  assert.equal(r.allow, true)
})

test('2. cat file.txt 2>/dev/null | grep foo -> ALLOW', () => {
  const r = bash('cat file.txt 2>/dev/null | grep foo')
  assert.equal(r.allow, true)
})

test('3. node test.js >/dev/null 2>&1 -> ALLOW', () => {
  const r = bash('node test.js >/dev/null 2>&1')
  assert.equal(r.allow, true)
})

test('4. cmd 2>nul -> ALLOW', () => {
  const r = bash('cmd 2>nul')
  assert.equal(r.allow, true)
})

test('5. echo hello > output.txt 2>/dev/null -> BLOCK（有真实写目标）', () => {
  const r = bash('echo hello > output.txt 2>/dev/null')
  assert.equal(r.allow, false)
})

test('6. python -c "x=1" > out.py 2>&1 -> BLOCK', () => {
  const r = bash("python -c 'x=1' > out.py 2>&1")
  assert.equal(r.allow, false)
})

test('7. cat a >> b 2>/dev/null -> BLOCK（追加写）', () => {
  const r = bash('cat a >> b 2>/dev/null')
  assert.equal(r.allow, false)
})

test('8. auditor 角色执行任意写文件命令 -> BLOCK', () => {
  // 设置 auditor 角色
  const sid = 'test-auditor-session'
  const sessionDir = path.join(home, 'gate-state', 'runs', sid)
  fs.mkdirSync(sessionDir, { recursive: true })
  fs.writeFileSync(path.join(sessionDir, 'state.json'), JSON.stringify({
    card_ts: Date.now(),
    card: { goal: 'test', scope: ['out.txt'], env: { project: cwd } },
    claimed_role: 'auditor',
    stale: false,
    cwd
  }))

  const r1 = bash('echo hello > out.txt', { sessionId: sid })
  assert.equal(r1.allow, false)
  assert.equal(r1.reason, '审查者（auditor）处于只读审查模式，严禁修改或写入任何工作区文件。')

  const r2 = evaluateToolCall({
    tool: 'Write',
    input: { path: 'out.txt' },
    cwd,
    env,
    sessionId: sid
  })
  assert.equal(r2.allow, false)
  assert.equal(r2.reason, '审查者（auditor）处于只读审查模式，严禁修改或写入任何工作区文件。')
})

test('9. auditor 角色执行只读命令 -> ALLOW', () => {
  const sid = 'test-auditor-session'
  const r = bash('ls -la', { sessionId: sid })
  assert.equal(r.allow, true)
})
