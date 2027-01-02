import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validateCard, findPosixEnvPrefixes } from '../src/card.js'
import { runVerifyCommand } from '../src/dispatch.js'

const QUOTE = '修改验证命令写法'

function card(verifyCmd) {
  return {
    kind: 'code',
    goal: '验证命令跨平台写法检查',
    quote: QUOTE,
    scope: [],
    read_only: true,
    verify: { cmd: verifyCmd },
  }
}

const OPTS = { userMessages: [QUOTE] }

test('findPosixEnvPrefixes 识别命令首位的赋值前缀与多段命令', () => {
  assert.deepEqual(findPosixEnvPrefixes('CARLOS_FLOW_TEST_MODE=0 node test/x.mjs'), ['CARLOS_FLOW_TEST_MODE'])
  assert.deepEqual(findPosixEnvPrefixes('A=1 B=2 node test/x.mjs'), ['A', 'B'])
  assert.deepEqual(findPosixEnvPrefixes('node a.mjs && FOO=bar node b.mjs'), ['FOO'])
  assert.deepEqual(findPosixEnvPrefixes('node a.mjs || FOO="x y" node b.mjs'), ['FOO'])
  assert.deepEqual(findPosixEnvPrefixes('FOO=bar; node a.mjs'), ['FOO'])
  assert.deepEqual(findPosixEnvPrefixes('node -e "const s=\'FOO=bar\'; console.log(s)"'), [])
  assert.deepEqual(findPosixEnvPrefixes('echo FOO=bar'), [])
  assert.deepEqual(findPosixEnvPrefixes('set FOO=bar && node a.mjs'), [])
  assert.deepEqual(findPosixEnvPrefixes('npm test'), [])
})

test('Windows 提交层拒绝 POSIX 环境变量前缀并给出修正提示', () => {
  const r = validateCard(card('CARLOS_FLOW_TEST_MODE=0 node test/mcp-stdio.mjs'), { ...OPTS, platform: 'win32' })
  assert.equal(r.ok, false)
  assert.match(r.reason, /POSIX 环境变量前缀/)
  assert.match(r.reason, /CARLOS_FLOW_TEST_MODE/)
  assert.match(r.reason, /跨平台无前缀写法/)
})

test('Windows 提交层放行无前缀命令；POSIX 不收紧合法前缀写法', () => {
  const plain = validateCard(card('node test/mcp-stdio.mjs'), { ...OPTS, platform: 'win32' })
  assert.equal(plain.ok, true, plain.reason)
  const posix = validateCard(card('CARLOS_FLOW_TEST_MODE=0 node test/mcp-stdio.mjs'), { ...OPTS, platform: 'linux' })
  assert.equal(posix.ok, true, posix.reason)
})

test('执行层：Windows 拦截前缀；POSIX 前缀写法照常执行', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-verify-portability-'))
  try {
    const prefixCmd = 'CARLOS_FLOW_TEST_MODE=0 node -e "process.exit(0)"'
    const prefixed = await runVerifyCommand(prefixCmd, cwd, { timeoutMs: 15000 })
    if (process.platform === 'win32') {
      assert.equal(prefixed.ok, false)
      assert.equal(prefixed.exitCode, -1)
      assert.match(prefixed.stderr, /POSIX 环境变量前缀/)
    } else {
      assert.equal(prefixed.ok, true, prefixed.stderr)
      assert.equal(prefixed.exitCode, 0)
    }
    const plain = await runVerifyCommand('node -e "process.exit(0)"', cwd, { timeoutMs: 15000 })
    assert.equal(plain.ok, true, plain.stderr)
    assert.equal(plain.exitCode, 0)
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})
