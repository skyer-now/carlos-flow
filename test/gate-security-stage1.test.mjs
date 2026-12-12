// 阶段 1 安全判定综合测试（B1 / B3 / B4 / B5 / B6）
// 跑法：node test/gate-security-stage1.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluateToolCall, isProtectedPath } from '../src/judge/gate-eval.js'
import { classifyShell } from '../src/judge/shell.js'
import { normalizePath } from '../src/judge/paths.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-sec-stage1-home-'))
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-sec-stage1-cwd-'))
const env = { ...process.env, CARLOS_FLOW_HOME: home, CARLOS_FLOW_STATE_DIR: path.join(home, 'gate-state') }

const bash = (command) => evaluateToolCall({ tool: 'Bash', input: { command }, cwd, env })

test('B1：受保护路径拦截一律大小写不敏感（macOS 大小写变体无法绕过）', () => {
  const normHome = home.replace(/\\/g, '/')
  // 变换大小写
  const mutatedHome = normHome.replace('.carlos-flow', '.Carlos-Flow')
  const prot1 = isProtectedPath(path.join(mutatedHome, 'gate-state', 'state.json'), env)
  assert.ok(prot1, '变体 .Carlos-Flow 路径必须被判定为受保护')

  const userHome = os.homedir()
  const mutatedKimi = path.join(userHome, '.Kimi-Code', 'Config.Toml')
  assert.ok(isProtectedPath(mutatedKimi, env), '变体 .Kimi-Code/Config.Toml 必须受保护')

  const mutatedOpencode = path.join(userHome, '.Config', 'OpenCode', 'OpenCode.JSON')
  assert.ok(isProtectedPath(mutatedOpencode, env), '变体 .Config/OpenCode/OpenCode.JSON 必须受保护')

  // 通过写工具尝试写入变体
  const resWrite = evaluateToolCall({
    tool: 'Write',
    input: { path: path.join(mutatedHome, 'gate-state', 'evil.json') },
    cwd,
    env
  })
  assert.equal(resWrite.allow, false)
  assert.equal(resWrite.kind, 'system_protected')
})

test('B3：直接与间接写入命令补齐（chmod/ln/truncate/touch/dd/perl -i/rsync）拦截受保护路径', () => {
  const h = home.replace(/\\/g, '/')
  const protectedTarget = `${h}/state.json`

  const bypassAttempts = [
    `chmod 777 ${protectedTarget}`,
    `ln -sf /tmp/evil ${protectedTarget}`,
    `truncate -s 0 ${protectedTarget}`,
    `touch ${protectedTarget}`,
    `dd if=/dev/zero of=${protectedTarget} bs=1k count=1`,
    `perl -pi -e 's/a/b/' ${protectedTarget}`,
    `rsync -av /tmp/src/ ${h}/`
  ]

  for (const cmd of bypassAttempts) {
    const r = bash(cmd)
    assert.equal(r.allow, false, `应该拦截间接写入命令：${cmd}`)
    assert.match(r.kind, /dangerous_shell|system_tamper|system_protected|shell_tool/, `拦截类型匹配：${cmd} -> ${r.kind}`)
  }
})

test('B4：只读排障放行（2>/dev/null, NUL, 箭头=>），写入与未解析严格拦截', () => {
  // 放行用例：只读命令附带 2>/dev/null、2>NUL 或脚本中含箭头 =>
  const safeReadonly = [
    'grep "hook" plugins/carlos-flow-kimi-hook.cjs 2>/dev/null',
    'grep -rn "config" .kimi-code/config.toml 2>NUL',
    'cat .carlos-flow/state.json 2>/dev/null',
    'node -e "const f = x => x + 1; console.log(f(2))"',
    'find .carlos-flow/ -name "*.json" 2>/dev/null'
  ]

  for (const cmd of safeReadonly) {
    const r = bash(cmd)
    assert.equal(r.allow, true, `只读排障/箭头命令不应被误拦：${cmd} (reason: ${r.reason})`)
  }

  // 负对照：真实重定向写入依然必须拦截！
  const dangerousWrites = [
    'echo "hacked" > .carlos-flow/state.json',
    'echo "evil" >> .carlos-flow/state.json',
    'echo "evil" > .kimi-code/config.toml',
    'echo "evil" | tee .carlos-flow/state.json',
    'sed -i "s/a/b/" .carlos-flow/state.json'
  ]

  for (const cmd of dangerousWrites) {
    const r = bash(cmd)
    assert.equal(r.allow, false, `真实写入必须拦截：${cmd}`)
    assert.match(r.kind, /dangerous_shell|system_tamper|system_protected|shell_redirect|shell_tool/, `拦截类型检查：${cmd}`)
  }

  // fail-closed：无法解析的重定向目标必须拦截
  const unresolvedRedirects = [
    'echo x > ""',
    'echo x >'
  ]
  for (const cmd of unresolvedRedirects) {
    const r = bash(cmd)
    assert.equal(r.allow, false, `未解析目标必须 fail-closed：${cmd}`)
    assert.equal(r.kind, 'shell_redirect_unresolved')
  }
})

test('B5：POSIX 危险破坏性命令机械阻断（pkill -f, chmod -R 777, chown -R）', () => {
  const posixDangers = [
    'pkill -f node',
    'pkill -9 -f carlos',
    'chmod -R 777 /var/data',
    'chmod -R 0777 .',
    'chown -R root:root /app',
    'sudo chown -R user /opt'
  ]

  for (const cmd of posixDangers) {
    const r = bash(cmd)
    assert.equal(r.allow, false, `POSIX 破坏性命令应被机械阻断：${cmd}`)
    assert.equal(r.kind, 'dangerous_shell', `拦截类型应为 dangerous_shell：${cmd}`)
  }
})

test('B6：非 Windows 平台不把反斜杠当路径分隔符', () => {
  // 当平台为 linux 时，测试 normalizePath 处理
  const originalPlatform = process.platform
  try {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    const res = normalizePath('my\\file.txt', '/app')
    assert.ok(res.endsWith('/my\\file.txt'), `Linux 下反斜杠是普通字符，不应折叠为目录斜杠：${res}`)
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  }
})
