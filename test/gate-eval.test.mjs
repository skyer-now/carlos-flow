// gate-eval 重定向判定回归：只读命令不误拦，真实重定向（含多目标、二次解释）在无卡时仍拦截。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluateToolCall, extractRedirectTargets } from '../src/judge/gate-eval.js'

// 隔离的空状态目录：保证“无卡”，不读用户真实任务卡
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-gate-eval-home-'))
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-gate-eval-cwd-'))
const env = { ...process.env, CARLOS_FLOW_HOME: home, CARLOS_FLOW_STATE_DIR: path.join(home, 'gate-state') }

const bash = (command) => evaluateToolCall({ tool: 'Bash', input: { command }, cwd, env })

test('只读命令不再被当成重定向写入', () => {
  const readOnly = [
    "grep -cE '^(<|[>]) ' a.txt",
    "grep '^[<>]' a.txt",
    'git log --format="%h -> %s"',
    'npm test 2>&1',
    'node build.js 2>/dev/null',
    'dir 2>NUL',
    'echo warn >&2',
    'cmd 2>&1 | head -5',
    'exec 3>&-',
    'echo "a > b"',
    'grep -n "gate-eval" plugins/carlos-flow-kimi-hook.cjs',
    'cat .carlos-flow/state.json',
    'head -n 20 .kimi-code/config.toml'
  ]
  for (const cmd of readOnly) {
    const r = bash(cmd)
    assert.equal(r.allow, true, `应放行：${cmd} → ${JSON.stringify(r)}`)
  }
})

test('真实重定向在无卡时仍被拦截', () => {
  const writes = [
    'echo x > out.txt',
    'echo x >> out.txt',
    'echo x >| out.txt',
    'echo x &> out.txt',
    'echo x >& out.txt',
    'echo x 2> err.log',
    'echo x > "my file.txt"',
    'echo a > /dev/null; echo b > out.txt',
    'npm test 2>&1 > out.txt',
    'bash -c "echo x > out.txt"',
    "sh -c 'echo x > out.txt'",
    'echo "$(echo x > out.txt)"',
    'echo "`echo x > out.txt`"',
    // 独立审查提出的引号绕过手法（转义引号、ANSI-C 引号、注释、引号拼接、cmd 风格转义）
    "echo \\' > out.txt",
    'echo \\" > out.txt',
    "echo $'\\'' > out.txt",
    "echo x #'\necho y > out.txt",
    'echo x > ""out.txt',
    'echo x > "o"ut.txt',
    'echo a \\> b'
  ]
  for (const cmd of writes) {
    const r = bash(cmd)
    assert.equal(r.allow, false, `应拦截：${cmd}`)
    assert.equal(r.kind, 'shell_redirect_no_card', `拦截类型应为无卡重定向：${cmd} → ${r.kind}`)
  }
})

test('重定向目标无法解析时 fail-closed', () => {
  for (const cmd of ['echo x > ""', "echo x > ''", 'echo x >']) {
    const r = bash(cmd)
    assert.equal(r.allow, false, `应拦截：${cmd}`)
    assert.equal(r.kind, 'shell_redirect_unresolved', `${cmd} → ${r.kind}`)
  }
})

test('引号拼接的目标按完整词解析，写入门禁状态目录被拦截', () => {
  const h = home.split('\\').join('/')
  assert.deepEqual(extractRedirectTargets(`echo x > "${h}/st"ate.json`), [`${h}/state.json`])
  assert.deepEqual(extractRedirectTargets('a > x; b >> "y"z 2>&1; c &> w'), ['x', 'yz', 'w'])
  const r = bash(`echo x > "${h}/st"ate.json`)
  assert.equal(r.allow, false)
})

test('回归：cd ... && git show ... 组合只读命令不被误判为篡改配置', () => {
  const cmd = 'cd /c/Users/EDY && git show HEAD:CHANGELOG.md | head -n 30'
  const r = bash(cmd)
  assert.equal(r.allow, true, `只读组合命令应放行：${cmd}`)
})

test('回归：只读 git diff / git show 即使包含门禁或配置状态关键词也不误判为改写状态', () => {
  const cmd = 'git diff HEAD -- .carlos-flow/state.json'
  const r = bash(cmd)
  assert.equal(r.allow, true, `只读 diff 不应触发 gate_tamper: ${cmd}`)
})

test('安全隔离：指定 sessionId 时不跨会话借用其他会话的 auditor 角色', () => {
  const runs = path.join(home, 'gate-state', 'runs')
  const otherSid = 'other-auditor-session'
  const mySid = 'my-normal-session'
  fs.mkdirSync(path.join(runs, otherSid), { recursive: true })
  fs.mkdirSync(path.join(runs, mySid), { recursive: true })

  fs.writeFileSync(path.join(runs, otherSid, 'state.json'), JSON.stringify({
    card_ts: Date.now(),
    card: { goal: 'other goal', scope: ['src/app.js'], env: { project: cwd } },
    claimed_role: 'auditor',
    stale: false,
    cwd
  }))
  fs.writeFileSync(path.join(runs, mySid, 'state.json'), JSON.stringify({
    card_ts: Date.now(),
    card: { goal: 'my goal', scope: ['src/app.js'], env: { project: cwd } },
    claimed_role: 'executor',
    stale: false,
    cwd
  }))

  const r = evaluateToolCall({
    tool: 'Write',
    input: { path: 'src/app.js' },
    cwd,
    env,
    sessionId: mySid
  })
  assert.equal(r.allow, true, '非 auditor 会话在其合法 scope 内应放行写入，不应被其它会话的 auditor 状态阻断')
})
