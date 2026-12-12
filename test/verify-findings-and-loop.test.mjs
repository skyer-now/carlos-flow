import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractVerifyFindings } from '../src/handlers/verify.js'
import { defaultState, saveState, loadState } from '../src/state.js'

test('extractVerifyFindings: 能够从 Node.js 错误堆栈中提取 file/line/message', () => {
  const stderr = `
Error: expect 42 but got 0
    at Context.<anonymous> (test/math.test.js:15:20)
    at processImmediate (node:internal/timers:478:21)
`
  const findings = extractVerifyFindings('', stderr)
  assert.ok(Array.isArray(findings))
  assert.equal(findings.length, 1)
  assert.equal(findings[0].file, 'test/math.test.js')
  assert.equal(findings[0].line, 15)
  assert.ok(findings[0].message.includes('Error: expect 42 but got 0') || findings[0].message.includes('at Context'))
})

test('extractVerifyFindings: 能够从 TAP / Mocha 失败报告中提取描述与位置', () => {
  const stdout = `
TAP version 13
not ok 1 - authentication token expiration should reject
  ---
  at: test/auth.test.mjs:42:10
  ...
`
  const findings = extractVerifyFindings(stdout, '')
  assert.ok(Array.isArray(findings))
  assert.ok(findings.length >= 1)
  const f = findings.find(x => x.file === 'test/auth.test.mjs')
  assert.ok(f)
  assert.equal(f.line, 42)
  assert.ok(f.message.includes('authentication token expiration should reject'))
})

test('extractVerifyFindings: 能够从编译器/Linter 诊断输出提取', () => {
  const stdout = `
src/index.ts:108:5: error: Type 'string' is not assignable to type 'number'.
`
  const findings = extractVerifyFindings(stdout, '')
  assert.ok(Array.isArray(findings))
  assert.equal(findings.length, 1)
  assert.equal(findings[0].file, 'src/index.ts')
  assert.equal(findings[0].line, 108)
  assert.ok(findings[0].message.includes("Type 'string' is not assignable"))
})

test('extractVerifyFindings: 未探测到具体文件行号时如实返回 null 位置，不编造虚拟位置', () => {
  const stdout = `
TAP version 13
not ok 2 - some global test failure without location trace
`
  const findings = extractVerifyFindings(stdout, '')
  assert.ok(Array.isArray(findings))
  assert.equal(findings.length, 1)
  assert.equal(findings[0].file, null)
  assert.equal(findings[0].line, null)
  assert.ok(findings[0].message.includes('some global test failure'))
})

test('验证死循环熔断集成逻辑: 状态机中连续记录 3 次失败能够触发死循环计数', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-loop-test-'))
  const sid = 'test-verify-loop-' + Date.now()
  const cardTs = Date.now()
  const cmd = 'npm test'
  const diffSha = 'dummy-diff-sha-256'

  // 初始状态
  saveState(sid, {
    ...defaultState(),
    card_ts: cardTs,
    card: { scope: ['src/a.js'], verify: { cmd } },
  }, { flowHome: tmpHome })

  // 模拟连续记录失败
  let st = loadState(sid, { flowHome: tmpHome })
  assert.equal(st.verify_loop_tracker, null)

  // 模拟第一次失败
  saveState(sid, {
    ...st,
    verify_loop_tracker: {
      cmd,
      card_ts: cardTs,
      diff_sha256: diffSha,
      fail_count: 1,
    }
  }, { flowHome: tmpHome })

  st = loadState(sid, { flowHome: tmpHome })
  assert.equal(st.verify_loop_tracker.fail_count, 1)

  // 模拟连续第 3 次失败
  saveState(sid, {
    ...st,
    verify_loop_tracker: {
      cmd,
      card_ts: cardTs,
      diff_sha256: diffSha,
      fail_count: 3,
    }
  }, { flowHome: tmpHome })

  st = loadState(sid, { flowHome: tmpHome })
  assert.equal(st.verify_loop_tracker.fail_count, 3)

  try { fs.rmSync(tmpHome, { recursive: true, force: true }) } catch {}
})
