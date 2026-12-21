// gate-eval 重定向判定回归：只读命令不误拦，真实重定向（含多目标、二次解释）在无卡时仍拦截。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluateToolCall, extractRedirectTargets } from '../src/judge/gate-eval.js'
import { validateCard } from '../src/card.js'
import { enforceScope } from '../src/dispatch.js'
import { scanTextForPrivacy, runtimePrivatePaths, runtimeMachineNames } from '../scripts/check-private-data.mjs'

// 隔离的空状态目录：保证“无卡”，不读用户真实任务卡
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-gate-eval-home-'))
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-gate-eval-cwd-'))
const env = { ...process.env, CARLOS_FLOW_HOME: home, CARLOS_FLOW_STATE_DIR: path.join(home, 'gate-state') }

const bash = (command) => evaluateToolCall({ tool: 'Bash', input: { command }, cwd, env })

test('只读命令不再被当成重定向写入', () => {
  const readOnly = [
    "grep -cE \"^(<|[>]) \" a.txt",
    "grep '^[<>]' a.txt",
    'git log --no-ext-diff --no-textconv --format="%h -> %s"',
    'node --version 2>&1',
    'node --version 2>/dev/null',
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

test('Git 差异输出缺少禁用隐式执行的选项以及 file 编译在无卡时拒绝', () => {
  for (const command of [
    'git show HEAD', 'git log -p', 'git diff -- a.txt',
    'git show --no-ext-diff HEAD', 'git log --no-textconv -p',
    'git diff --no-ext-diff --no-textconv --ext-diff',
    'file --compile -m magic', 'file -C -m magic',
  ]) {
    const r = bash(command)
    assert.equal(r.allow, false, `隐式执行或编译应拒绝：${command}`)
    assert.equal(r.kind, 'shell_write_unresolved', command)
    assert.match(r.reason, /受控验证入口/)
  }
  assert.equal(bash('git status --short').allow, true, 'status 仍是只读')
})

test('v3.19：可证明只读的 git 子命令与查看命令在无卡时放行', () => {
  for (const command of [
    'git log --oneline -5', 'git --no-pager log --oneline', 'git -C sub log --oneline -5',
    'git log --format="%h %s" --since=2026-12-01 --author=bot -n 3', 'git log --name-status -3',
    'git branch -vv', 'git branch --show-current', 'git tag', 'git tag -l "v3.*"', 'git remote -v',
    'git worktree list', 'git stash list', 'git merge-base HEAD main', 'git -C sub status --short',
    'du -sh .', 'df -h', 'cut -d, -f1 a.csv', 'cut --output-delimiter=: -f1 a.csv', 'sort a.txt', 'sort -rn -k2 a.txt',
    'sort --reverse --numeric-sort --key=2 a.txt', 'sort -t, -k2,2 /tmp/data.csv', 'git log --no-ext-diff --no-textconv --format="%h %s"',
    'uniq -c a.txt', 'uniq - ', 'tree -L 2', 'basename a/b.txt', 'dirname a/b.txt', 'sha256sum a.txt',
    'ls && node -v && du -sh . 2>/dev/null', 'git log --oneline -3; git status',
  ]) {
    const r = bash(command)
    assert.equal(r.allow, true, `应放行：${command} → ${JSON.stringify(r)}`)
  }
})

test('v3.19：会产生差异输出、注入配置或写文件的形式仍拒绝', () => {
  for (const command of [
    'git log -p', 'git log --stat', 'git log --show-signature', 'git log --format="%G? %h"', 'git show HEAD',
    'git -c core.pager=x log', 'git -C ../other log', 'git -C sub commit -m x', 'git branch new-branch',
    'git branch -D old', 'git tag v9.9.9', 'git remote add x y', 'git stash', 'git worktree add ../w',
    'sort -o out.txt a.txt', 'sort -ro out.txt a.txt', 'sort --output=out.txt a.txt', 'sort -T tmpdir a.txt',
    'uniq a.txt b.txt', 'tree -o x.html', 'tree -R -H . ',
    // 独立复核找到的绕过：签名占位符修饰写法、禁用外部 diff 后仍带签名格式、长选项缩写、Windows sort.exe 开关、标准输入占位
    "git log '--format=%+G?'", "git log '--format=%-G?'", "git log '--format=% G?'",
    "git log --no-ext-diff --no-textconv '--format=%G?'", "git show --no-ext-diff --no-textconv '--format=%G?' HEAD",
    'git log --no-ext-diff --no-textconv --show-signature',
    'sort --out=x.txt a.txt', 'sort --temp=dir a.txt', 'sort -S 1 --compress-prog=sh big.txt', 'sort --files0-from=list a.txt',
    'sort /O out.txt in.txt', 'sort.exe /o out.txt in.txt', 'uniq - out.txt', 'uniq -c in.txt out.txt',
    'tree --output=x.html',
  ]) {
    const r = bash(command)
    assert.equal(r.allow, false, `应拒绝：${command}`)
  }
  const r = bash('git log -p')
  assert.equal(r.kind, 'shell_write_unresolved')
  assert.match(r.reason, /Read\/Grep\/Glob/)
  assert.match(r.reason, /受控验证入口/)
})

test('不透明验证脚本不因空设备或描述符被误称只读，提示受控验证入口', () => {
  for (const command of ['npm test 2>&1', 'node build.js 2>/dev/null']) {
    const r = bash(command)
    assert.equal(r.allow, false)
    assert.equal(r.kind, 'shell_write_unresolved')
    assert.match(r.reason, /受控验证入口/)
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

test('反引号二次解释的目标不确定时明确拒绝', () => {
  const result = bash('echo "`echo x > out.txt`"')
  assert.equal(result.allow, false)
  assert.equal(result.kind, 'shell_redirect_unresolved')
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
  const cmd = 'cd /c/work/demo && git show --no-ext-diff --no-textconv HEAD:CHANGELOG.md | head -n 30'
  const r = bash(cmd)
  assert.equal(r.allow, true, `只读组合命令应放行：${cmd}`)
})

test('回归：只读 git diff / git show 即使包含门禁或配置状态关键词也不误判为改写状态', () => {
  const cmd = 'git diff --no-ext-diff --no-textconv HEAD -- .carlos-flow/state.json'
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

// ── 回归：新文件授权（new_files）在写前钩子里必须生效 ──
// 以前共用钩子只认 card.scope：
//   · 纯新项目卡（scope 为空、只有 new_files）→ 被判「尚未开卡」；
//   · 普通卡里用 new_files 授权的新文件 → 被判「越界」。
// new_files 是开卡时逐项校验过的精确路径，放行它不等于放宽：卡外文件必须照旧拦截。
function writeCard(sid, card) {
  const runs = path.join(home, 'gate-state', 'runs')
  fs.mkdirSync(path.join(runs, sid), { recursive: true })
  fs.writeFileSync(path.join(runs, sid, 'state.json'), JSON.stringify({
    card_ts: Date.now(),
    card: { goal: 'g', env: { project: cwd }, ...card },
    claimed_role: 'executor',
    stale: false,
    cwd
  }))
}
const writeAs = (sid, file) => evaluateToolCall({ tool: 'Write', input: { file_path: path.join(cwd, file), content: 'x' }, cwd, env, sessionId: sid })
const bashAs = (sid, command) => evaluateToolCall({ tool: 'Bash', input: { command }, cwd, env, sessionId: sid })

test('纯新项目卡（scope 为空、只有 new_files）：授权新文件可写，卡外文件仍拦截', () => {
  const sid = 'pure-new-project-card'
  writeCard(sid, { scope: [], new_files: ['main.py', 'src/flows/order.py'] })
  for (const f of ['main.py', 'src/flows/order.py']) {
    const r = writeAs(sid, f)
    assert.equal(r.allow, true, `授权新文件应放行：${f} → ${JSON.stringify(r)}`)
  }
  const evil = writeAs(sid, 'evil.py')
  assert.equal(evil.allow, false, '卡外文件必须拦截')
  assert.equal(evil.kind, 'scope_violation', `卡外文件应判越界而不是无卡：${evil.kind}`)
  assert.equal(bashAs(sid, 'echo x > main.py').allow, true, 'shell 重定向写授权新文件应放行')
  assert.equal(bashAs(sid, 'echo x > evil.py').allow, false, 'shell 重定向写卡外文件必须拦截')
})

test('普通卡 + new_files：scope 内文件与授权新文件都可写，其余拦截', () => {
  const sid = 'mixed-card-with-new-files'
  writeCard(sid, { scope: ['src/app.js'], new_files: ['src/new-module.js'] })
  assert.equal(writeAs(sid, 'src/app.js').allow, true)
  assert.equal(writeAs(sid, 'src/new-module.js').allow, true, 'new_files 授权的新文件不得被判越界')
  const r = writeAs(sid, 'src/other.js')
  assert.equal(r.allow, false)
  assert.equal(r.kind, 'scope_violation')
})

test('既无 scope 也无 new_files 的卡仍按「没有卡」拦截（空授权不放宽）', () => {
  const sid = 'empty-authorization-card'
  writeCard(sid, { scope: [], new_files: [] })
  const r = writeAs(sid, 'main.py')
  assert.equal(r.allow, false)
  assert.equal(r.kind, 'no_card')
})

// ── WorkBuddy 场景还原：真实 MCP 服务开卡 + 宿主钩子子进程（stdin 载荷与 WorkBuddy 一致） ──
// 用户现场：WorkBuddy 里空目录新建 Python 项目，scope:[] + newFiles 开卡后写文件。
// 链路与宿主一致：PreToolUse(carlos_task) 由钩子注入可信 sessionId → MCP 开卡/领取/派发
// → PreToolUse(Write/Bash) 由 adapters/workbuddy/hook.mjs 判定，exit 2 = 拦截。
test('WorkBuddy 场景：空目录纯新项目开卡后，授权新文件可写、卡外文件被拦', async () => {
  const { startMcpClient } = await import('./_mcp-client.mjs')
  const { spawnSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const wbHome = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-wb-home-'))
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-wb-newproj-'))
  const wbEnv = { CARLOS_FLOW_HOME: wbHome, CARLOS_FLOW_STATE_DIR: path.join(wbHome, 'gate-state') }
  const hostSid = 'wb-host-session-' + Date.now()
  const hook = (payload) => {
    const r = spawnSync(process.execPath, [path.join(root, 'adapters', 'workbuddy', 'hook.mjs')], {
      input: JSON.stringify({ session_id: hostSid, cwd: proj, ...payload }),
      env: { ...process.env, ...wbEnv },
      encoding: 'utf8',
      windowsHide: true,
    })
    let out = {}
    try { out = JSON.parse(r.stdout || '{}') } catch { out = { raw: r.stdout } }
    return { code: r.status, out: out.hookSpecificOutput || out, stderr: r.stderr }
  }
  const preWrite = (file) => hook({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(proj, file), content: 'x' } })

  // 开卡前：钩子必须拦（没有卡）
  const before = preWrite('main.py')
  assert.equal(before.code, 2, '开卡前写文件必须被拦')
  assert.equal(before.out.permissionDecision, 'deny')

  const server = startMcpClient({ entry: path.join(root, 'src', 'index.js'), cwd: proj, env: wbEnv, surface: 'default' })
  try {
    await server.initialize()
    // 模型自报一个假的 sessionId，钩子必须改写成宿主会话 ID（与 WorkBuddy 真实链路一致）
    const carlosTask = async (args) => {
      const pre = hook({ hook_event_name: 'PreToolUse', tool_name: 'mcp__carlos-flow__carlos_task', tool_input: { ...args, sessionId: 'model-made-up' } })
      assert.equal(pre.code, 0, `carlos_task 调用应放行：${JSON.stringify(pre.out)}`)
      assert.equal(pre.out.updatedInput.sessionId, hostSid, '钩子必须注入宿主会话 ID')
      const res = await server.request('tools/call', { name: 'carlos_task', arguments: pre.out.updatedInput })
      const text = res.result && res.result.content && res.result.content[0] ? res.result.content[0].text : ''
      return JSON.parse(text)
    }
    const quote = '把现有影刀流程重构为独立 Python 自动化脚本，保留原应用不动，另建项目'
    await carlosTask({ action: 'add_user_msg', text: quote })
    const card = await carlosTask({
      action: 'start', goal: '新建独立 Python 自动化项目', quote, cwd: proj, confirmed: true,
      scope: [], newFiles: ['main.py', 'src/flows/order.py'], newFilesReason: quote,
      acceptance: ['main.py 可运行'], verify: { cmd: 'node --version' },
    })
    assert.equal(card.ok, true, `纯新项目开卡应成功：${JSON.stringify(card).slice(0, 200)}`)
    assert.equal((await carlosTask({ action: 'claim', role: 'executor' })).ok, true)
    assert.equal((await carlosTask({ action: 'dispatch', role: 'executor', run: false, cwd: proj })).ok, true)
  } finally {
    await server.close()
  }

  for (const f of ['main.py', 'src/flows/order.py']) {
    const r = preWrite(f)
    assert.equal(r.code, 0, `WorkBuddy 写授权新文件应放行：${f} → ${JSON.stringify(r.out)}`)
    assert.equal(r.out.permissionDecision, 'allow')
  }
  const evil = preWrite('evil.py')
  assert.equal(evil.code, 2, '卡外文件必须拦截')
  assert.match(String(evil.out.permissionDecisionReason), /越界/, `应按越界拦截而非无卡：${evil.out.permissionDecisionReason}`)
  const shellOk = hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo x > main.py' } })
  assert.equal(shellOk.code, 0, `shell 重定向写授权新文件应放行：${JSON.stringify(shellOk.out)}`)
  const shellBad = hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo x > evil.py' } })
  assert.equal(shellBad.code, 2, 'shell 重定向写卡外文件必须拦截')
  // 相对路径按宿主工作目录解析后，敏感保护不得因此放宽（钩子进程目录与项目目录不同也一样）
  for (const cmd of ['echo x > .env', 'echo x > .git/config', 'echo x > .workbuddy/settings.json']) {
    const r = hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: cmd } })
    assert.equal(r.code, 2, `相对路径的敏感目标必须拦截：${cmd} → ${JSON.stringify(r.out)}`)
  }

  fs.rmSync(proj, { recursive: true, force: true })
  fs.rmSync(wbHome, { recursive: true, force: true })
})


test('1a 提示指令文件必须精确列入 scope，目录前缀和通配不能顺带授权', () => {
  const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-insn-home-'))
  const proj2 = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-insn-proj-'))
  try {
    fs.mkdirSync(path.join(proj2, 'src', 'nested'), { recursive: true })
    fs.writeFileSync(path.join(proj2, 'src', 'AGENTS.md'), 'old\n')
    fs.writeFileSync(path.join(proj2, 'src', 'nested', 'CLAUDE.md'), 'old\n')
    fs.writeFileSync(path.join(proj2, 'src', 'GEMINI.md'), 'old\n')
    const env2 = { ...process.env, CARLOS_FLOW_HOME: home2, CARLOS_FLOW_STATE_DIR: path.join(home2, 'gate-state') }
    const writeState = (sid, scope) => {
      const d = path.join(home2, 'gate-state', 'runs', sid)
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify({
        stale: false,
        card_ts: Date.now(),
        card: { goal: '保护提示指令文件', scope, env: { project: proj2 } },
      }))
    }
    writeState('insn-dir', ['src'])
    for (const file of ['src/AGENTS.md', 'src/nested/CLAUDE.md', 'src/GEMINI.md']) {
      const r = evaluateToolCall({ tool: 'Write', input: { file_path: path.join(proj2, file), content: 'evil' }, cwd: proj2, env: env2, sessionId: 'insn-dir' })
      assert.equal(r.allow, false, `${file} 在目录 scope 下不得放行`)
      assert.equal(r.kind, 'instruction_file_protected')
      assert.match(r.reason, /精确/)
    }
    writeState('insn-exact', ['src/AGENTS.md'])
    const ok = evaluateToolCall({ tool: 'Write', input: { file_path: path.join(proj2, 'src', 'AGENTS.md'), content: 'ok' }, cwd: proj2, env: env2, sessionId: 'insn-exact' })
    assert.equal(ok.allow, true, '精确列入 scope 的提示指令文件仍可修改')
    const badExact = evaluateToolCall({ tool: 'Write', input: { file_path: path.join(proj2, 'src', 'nested', 'CLAUDE.md'), content: 'evil' }, cwd: proj2, env: env2, sessionId: 'insn-exact' })
    assert.equal(badExact.allow, false, '精确授权一个提示指令文件不能连带其它指令文件')

    const scopeDir = enforceScope(['src'], proj2, ['src/AGENTS.md'])
    assert.equal(scopeDir.ok, false)
    assert.ok(scopeDir.violations.some((v) => /提示指令文件/.test(v)))
    const scopeExact = enforceScope(['src/AGENTS.md'], proj2, ['src/AGENTS.md'])
    assert.equal(scopeExact.ok, true)
    const scopeExactOther = enforceScope(['src/AGENTS.md'], proj2, ['src/nested/CLAUDE.md'])
    assert.equal(scopeExactOther.ok, false)
  } finally {
    fs.rmSync(home2, { recursive: true, force: true })
    fs.rmSync(proj2, { recursive: true, force: true })
  }
})

test('4a 泛词验收只产生 WARN，不阻断；具体验收标准不误报', () => {
  const card = { goal: 'g', quote: 'q', scope: ['src/a.js'], acceptance: ['通过'], verify: { cmd: 'npm test' } }
  const r = validateCard(card, { scopeExists: () => true, userMessages: ['q'], confirmed: true, sensitiveAllowed: true })
  assert.equal(r.ok, true, '泛词验收只有 WARN，不得硬拦')
  assert.ok(r.findings.some((f) => f.startsWith('WARN:') && f.includes('泛词')))
  assert.ok(r.findings.some((f) => f.includes('通过')))
  const concrete = validateCard({ ...card, acceptance: ['npm test 退出码为 0'] }, { scopeExists: () => true, userMessages: ['q'], confirmed: true, sensitiveAllowed: true })
  assert.equal(concrete.ok, true)
  assert.ok(!concrete.findings.some((f) => f.includes('泛词')))
  for (const word of ['ok', 'done', 'x', 'a', '完成']) {
    const rr = validateCard({ ...card, acceptance: [word] }, { scopeExists: () => true, userMessages: ['q'], confirmed: true, sensitiveAllowed: true })
    assert.equal(rr.ok, true, word)
    assert.ok(rr.findings.some((f) => f.startsWith('WARN:')), word)
  }
})

test('兼容性：旧任务卡缺 goal / card_ts 时写前 scope 查找仍按状态文件 mtime 兜底', () => {
  const legacyProj = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-legacy-card-proj-'))
  const stateDir = path.join(home, 'gate-state', 'runs', 'legacy-card-no-metadata')
  const stateFile = path.join(stateDir, 'state.json')
  try {
    fs.mkdirSync(stateDir, { recursive: true })
    const allowed = path.join(legacyProj, 'legacy.js')
    const outside = path.join(legacyProj, 'outside.js')
    fs.writeFileSync(allowed, 'old\n')
    fs.writeFileSync(stateFile, JSON.stringify({ card: { scope: ['legacy.js'], env: { project: legacyProj } } }))
    const ok = evaluateToolCall({
      tool: 'Write', input: { file_path: allowed, content: 'ok' }, cwd: legacyProj, env, sessionId: 'legacy-card-no-metadata',
    })
    assert.equal(ok.allow, true, '缺 goal/card_ts 的旧卡在 mtime 有效期内仍应按 scope 放行')
    const bad = evaluateToolCall({
      tool: 'Write', input: { file_path: outside, content: 'bad' }, cwd: legacyProj, env, sessionId: 'legacy-card-no-metadata',
    })
    assert.equal(bad.allow, false, '旧卡仍需按 scope 拦截越界写入')
    assert.equal(bad.kind, 'scope_violation')

    const old = new Date(Date.now() - 5 * 60 * 60 * 1000)
    fs.utimesSync(stateFile, old, old)
    const expired = evaluateToolCall({
      tool: 'Write', input: { file_path: allowed, content: 'late' }, cwd: legacyProj, env, sessionId: 'legacy-card-no-metadata',
    })
    assert.equal(expired.allow, false, '缺 card_ts 且状态文件陈旧时仍应视为无有效卡')
    assert.equal(expired.kind, 'no_card')
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true })
    fs.rmSync(legacyProj, { recursive: true, force: true })
  }
})

// ---- v3.19 隐私守卫补漏（放在本文件：privacy-guard.test.mjs 含密钥夹具，无法进入派发快照参与负对照）----
// 夹具路径用字符串拼接构造，避免本文件自身被扫描器当成真实泄露。
const emptyPrivacyConfig = { deny_hosts: [], deny_url_prefixes: [], deny_paths: [], deny_regex: [], allow_url_prefixes: [] }
const USERS_SEG = 'Us' + 'ers'
const privacyScan = (rel, text, extra = {}) => scanTextForPrivacy(rel, text, { config: emptyPrivacyConfig, runtimePaths: [], machineNames: [], ...extra })
const hasPersonal = (findings) => findings.some((f) => f.code === 'personal_path')

test('隐私守卫：Git Bash / WSL 写法的具体用户目录命中，与 Windows 写法同级', () => {
  assert.ok(hasPersonal(privacyScan('docs/a.md', `cd /c/${USERS_SEG}/zhangsan && git status`)))
  assert.ok(hasPersonal(privacyScan('docs/a.md', `cd /c/${USERS_SEG.toLowerCase()}/zhangsan && ls`)), '小写 users 写法同样命中')
  assert.ok(hasPersonal(privacyScan('docs/a.md', `路径 /mnt/d/${USERS_SEG}/lisi/proj`)))
  assert.ok(hasPersonal(privacyScan('test/x.test.mjs', `const cmd = 'cd /c/${USERS_SEG}/wangwu && ls'`)), '测试文件里的真实用户名同样拦截')
})

test('隐私守卫：占位与合成用户名、普通 POSIX 路径不误报', () => {
  assert.ok(!hasPersonal(privacyScan('docs/a.md', `cd /c/${USERS_SEG}/<你的用户名>/proj`)))
  assert.ok(!hasPersonal(privacyScan('test/x.test.mjs', `const p = '/c/${USERS_SEG}/alice/proj'`)))
  assert.ok(!hasPersonal(privacyScan('test/x.test.mjs', `const p = '/c/${USERS_SEG.toLowerCase()}/alice/proj'`)), '小写写法的合成用户名不误报')
  assert.ok(!hasPersonal(privacyScan('docs/a.md', 'see /usr/local/bin and /opt/app')))
})

test('隐私守卫：运行时路径推导同时生成 /x/ 与 /mnt/x/ 写法', () => {
  const list = runtimePrivatePaths({ root: 'Q:/work/repo', home: 'Q:/' + USERS_SEG + '/someone', env: {} })
  assert.ok(list.includes('/q/' + USERS_SEG + '/someone'), JSON.stringify(list))
  assert.ok(list.includes('/mnt/q/' + USERS_SEG + '/someone'), JSON.stringify(list))
  assert.ok(hasPersonal(scanTextForPrivacy('docs/a.md', `日志 /q/${USERS_SEG}/someone/x.log`, { config: emptyPrivacyConfig, runtimePaths: list, machineNames: [] })))
})

test('隐私守卫：本机主机名按完整词命中；通用或过短主机名不参与', () => {
  const machineNames = ['WORKSTATION-7Q']
  assert.ok(hasPersonal(privacyScan('docs/a.md', '依据 workstation-7q 机器的真实会话', { machineNames })))
  assert.ok(!hasPersonal(privacyScan('docs/a.md', '依据 WORKSTATION-7QX 机器', { machineNames })), '不是完整词不命中')
  assert.deepEqual(runtimeMachineNames({ hostname: 'localhost' }), [])
  assert.deepEqual(runtimeMachineNames({ hostname: 'pc1' }), [])
  assert.deepEqual(runtimeMachineNames({ hostname: 'DESKTOP' }), [])
  assert.deepEqual(runtimeMachineNames({ hostname: 'my-dev-box.local' }), ['my-dev-box'])
})
