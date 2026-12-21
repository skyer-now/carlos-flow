// 公版写前门禁回归：真实临时 Git、隔离卡片状态与逐文件字节断言，不接触用户目录。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { evaluateToolCall } from '../src/judge/gate-eval.js'
import { scopeCovers } from '../src/judge/card-scope.js'
import { extractWriteTargets, parsePatchPaths, realKey } from '../src/judge/paths.js'
import { validateNewFiles, checkNewFilesBoundary } from '../src/card.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-repair-'))
  const cwd = path.join(base, 'repo'), home = path.join(base, 'home'), sid = '回归会话'
  fs.mkdirSync(cwd)
  const env = { ...process.env, CARLOS_FLOW_HOME: home, CARLOS_FLOW_STATE_DIR: path.join(home, 'gate-state'), CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0', CARLOS_FLOW_TELEMETRY: '0' }
  // 避免继承开发机器上的宿主探针，普通分支与 Codex 分支分别显式测试。
  delete env.CODEX_SESSION_ID
  delete env.CLAUDE_SESSION_ID
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
    assert.equal(r.status, 0, `临时 Git 失败：${r.stderr}`)
    return r.stdout
  }
  git('init', '-q')
  git('config', 'user.email', 'repair@example.invalid')
  git('config', 'user.name', '回归测试')
  fs.writeFileSync(path.join(cwd, 'inside.txt'), Buffer.from('卡内原始字节\n'))
  fs.writeFileSync(path.join(cwd, 'outside.txt'), Buffer.from('卡外原始字节\n'))
  fs.writeFileSync(path.join(cwd, '.env'), Buffer.from('不应被通配授权\n'))
  fs.mkdirSync(path.join(cwd, 'allowed'))
  fs.writeFileSync(path.join(cwd, 'allowed', 'a.txt'), 'a\n')
  fs.writeFileSync(path.join(cwd, 'allowed', 'b.txt'), 'b\n')
  git('add', '-A')
  git('commit', '-q', '-m', '回归基线')
  assert.match(git('rev-parse', 'HEAD'), /^[0-9a-f]+\s*$/)
  const stateFile = path.join(env.CARLOS_FLOW_STATE_DIR, 'runs', sid, 'state.json')
  function card(scope = ['inside.txt', 'allowed'], extra = {}) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true })
    fs.writeFileSync(stateFile, JSON.stringify({ card_ts: Date.now(), cwd, stale: false, claimed_role: 'executor', card: { goal: '回归卡', scope, env: { project: cwd }, ...extra } }))
  }
  card()
  const gate = (tool, input, sessionId = sid) => evaluateToolCall({ tool, input, cwd, env, sessionId })
  const bytes = (file) => fs.readFileSync(path.join(cwd, file))
  const before = { inside: bytes('inside.txt'), outside: bytes('outside.txt'), secret: bytes('.env') }
  function attempt(tool, input, effect) {
    const r = gate(tool, input)
    if (r.allow) effect()
    return r
  }
  function unchanged() {
    assert.deepEqual(bytes('inside.txt'), before.inside, '被拒调用不得先写第一个合法文件')
    assert.deepEqual(bytes('outside.txt'), before.outside, '卡外文件字节必须保持不变')
    assert.deepEqual(bytes('.env'), before.secret, '隐藏文件字节必须保持不变')
  }
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return { base, cwd, home, env, sid, stateFile, git, card, gate, bytes, before, attempt, unchanged }
}

test('有效授权上下文的新文件通配符拒绝，字面文件和目录范围不退化', t => {
  const f = fixture(t)
  const reason = '用户明确允许新建文件'
  for (const value of ['*', '?', 'allowed/*.txt', 'allowed/a?.txt']) {
    const r = validateNewFiles([value], ['inside.txt'], f.cwd, { confirmed: true, newFilesAllowed: true, reason, userMessages: [reason] })
    assert.equal(r.ok, false, value)
    assert.match(r.reason, /通配符/)
    assert.equal(checkNewFilesBoundary(f.cwd, [value]).ok, false)
  }
  assert.equal(validateNewFiles(['allowed/new.txt'], ['inside.txt'], f.cwd, { confirmed: true, reason, userMessages: [reason] }).ok, true)
  assert.equal(scopeCovers(['*'], f.cwd, path.join(f.cwd, '.env')), false)
  assert.equal(scopeCovers(['?'], f.cwd, path.join(f.cwd, '.env')), false)
  assert.equal(scopeCovers(['inside.txt#允许符号'], f.cwd, path.join(f.cwd, 'inside.txt')), true)
  assert.equal(scopeCovers(['allowed'], f.cwd, path.join(f.cwd, 'allowed', 'new.txt')), true)
  assert.equal(scopeCovers(['allowed'], f.cwd, path.join(f.cwd, 'allowed-other', 'new.txt')), false)
  f.card([], { new_files: ['*'] })
  const r = f.attempt('Write', { path: '.env' }, () => fs.writeFileSync(path.join(f.cwd, '.env'), '绕过'))
  assert.equal(r.allow, false)
  f.unchanged()
})

test('多目标写入和编辑必须先核对全部文件，第二项越界时一个字节也不写', t => {
  const f = fixture(t)
  const effect = () => { for (const name of ['inside.txt', 'outside.txt']) fs.writeFileSync(path.join(f.cwd, name), '不应落盘') }
  for (const [tool, input] of [
    ['Write', { files: ['inside.txt', 'outside.txt'] }],
    ['EditFiles', { files: [{ path: 'inside.txt' }, { file_path: 'outside.txt' }] }],
    ['MultiEdit', { edits: [{ filePath: 'inside.txt' }, { filePath: 'outside.txt' }] }],
    ['Edit', { path: 'inside.txt', files: ['outside.txt'], edits: [{ oldText: '原', newText: '新' }] }],
    ['Edit', { path: 'inside.txt', edits: [{ path: 'outside.txt' }] }],
    ['Write', { path: 'inside.txt', file_path: 'outside.txt' }],
  ]) {
    assert.equal(f.attempt(tool, input, effect).allow, false, `${tool} ${JSON.stringify(input)}`)
    f.unchanged()
  }
  assert.equal(f.gate('MultiEdit', { files: [{ path: 'inside.txt' }, { path: 'allowed/a.txt' }] }).allow, true)
  const r = f.attempt('Write', { files: ['inside.txt', {}] }, effect)
  assert.equal(r.allow, false)
  assert.equal(r.kind, 'no_path')
  f.unchanged()
  assert.equal(f.attempt('Write', { path: 'inside.txt', content: '合法落盘\n' }, () => fs.writeFileSync(path.join(f.cwd, 'inside.txt'), '合法落盘\n')).allow, true)
  assert.equal(f.bytes('inside.txt').toString(), '合法落盘\n')
  assert.deepEqual(f.bytes('outside.txt'), f.before.outside)
})

test('补丁和移动同时核对源与目标，删除源和混合补丁头不能漏检', t => {
  const f = fixture(t)
  const patches = [
    '*** Begin Patch\n*** Update File: inside.txt\n*** Move to: outside.txt\n@@\n-旧\n+新\n*** End Patch',
    '*** Begin Patch\n*** Update File: outside.txt\n*** Move to: inside.txt\n@@\n-旧\n+新\n*** End Patch',
    '--- a/outside.txt\n+++ b/inside.txt\n@@ -1 +1 @@\n-旧\n+新',
    '--- a/outside.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-旧',
    '*** Update File: inside.txt\n--- a/outside.txt\n+++ b/outside.txt',
    '*** Update File: inside.txt\n*** Move to:   ',
  ]
  for (const patchText of patches) {
    assert.equal(f.attempt('apply_patch', { patchText }, () => fs.renameSync(path.join(f.cwd, 'inside.txt'), path.join(f.cwd, 'outside.txt'))).allow, false, patchText)
    f.unchanged()
  }
  assert.equal(f.gate('apply_patch', { patchText: '*** Update File: inside.txt', patch: '*** Update File: outside.txt' }).allow, false)
  assert.equal(f.gate('apply_patch', { patchText: '*** Update File: inside.txt', files: ['outside.txt'] }).allow, false)
  assert.deepEqual(parsePatchPaths('*** Update File: inside.txt\n*** Move to: allowed/new.txt').map(x => x.path), ['inside.txt', 'allowed/new.txt'])
  const ok = '*** Begin Patch\n*** Update File: allowed/a.txt\n*** Move to: allowed/new.txt\n@@\n-a\n+新\n*** End Patch'
  assert.equal(f.attempt('patch', { patch: ok }, () => fs.renameSync(path.join(f.cwd, 'allowed/a.txt'), path.join(f.cwd, 'allowed/new.txt'))).allow, true)
  assert.equal(fs.existsSync(path.join(f.cwd, 'allowed/a.txt')), false)
  assert.equal(f.bytes('allowed/new.txt').toString(), 'a\n')
  assert.deepEqual(f.bytes('outside.txt'), f.before.outside)
})

test('常见 shell 工具检查全部目标，多源复制及移动源不遗漏，未知目标有卡也拒绝', t => {
  const f = fixture(t)
  const denied = [
    'touch inside.txt outside.txt', 'tee inside.txt outside.txt', 'truncate -s 0 inside.txt outside.txt',
    "sed -i 's/旧/新/g' inside.txt outside.txt", 'cp inside.txt outside.txt',
    'mv outside.txt inside.txt', 'mv inside.txt outside.txt', 'install -m 644 inside.txt outside.txt',
    'dd if=inside.txt of=outside.txt', 'rsync inside.txt outside.txt',
    'cp -t allowed/link/.. inside.txt', 'mv -t allowed/link/.. inside.txt',
    'chmod --reference=inside.txt outside.txt inside.txt', 'chown --reference=inside.txt outside.txt inside.txt',
    'touch "$DEST"', 'tee *.txt', 'cp -r allowed outside.txt', 'sed -i.bak s/a/b/ inside.txt',
    'rsync --delete allowed/ allowed/', 'rsync -l inside.txt allowed/link && echo x > allowed/link', 'find . -fls outside.txt', 'touch allowed/link/../outside.txt', 'dd if=inside.txt', 'touch inside.txt; touch outside.txt',
    'cd allowed && touch ../outside.txt', 'touch inside.txt\ntouch outside.txt',
    "sed -i 's/a/b/g;w outside.txt' inside.txt", 'npm test 2>&1', 'node script.js 2>/dev/null',
    './未知程序', 'eval "touch outside.txt"',
  ]
  for (const command of denied) {
    const r = f.attempt('Bash', { command }, () => fs.writeFileSync(path.join(f.cwd, 'outside.txt'), '不应执行'))
    assert.equal(r.allow, false, command)
    f.unchanged()
  }
  for (const command of [
    'touch inside.txt allowed/a.txt', 'tee inside.txt allowed/a.txt', 'truncate -s 0 inside.txt allowed/a.txt',
    'chmod 644 inside.txt allowed/a.txt', 'cp -t allowed inside.txt', 'mv -t allowed inside.txt',
    "sed -i 's/a/b/g' inside.txt allowed/a.txt", 'cp inside.txt allowed/new.txt',
    'cp allowed/a.txt allowed/b.txt allowed/', 'mv allowed/a.txt allowed/new.txt',
    'install -m 644 inside.txt allowed/new.txt', 'dd if=inside.txt of=allowed/new.txt',
    'rsync inside.txt allowed/new.txt', 'cd allowed && echo x > new.txt',
  ]) assert.equal(f.gate('Bash', { command }).allow, true, command)
})

test('行内脚本只允许限定字面语法，全部写目标过卡，任意程序不能借卡放行', t => {
  const f = fixture(t)
  const denied = [
    `node -e "require('fs').writeFileSync('outside.txt','坏')"`,
    `node -e "const fs=require('fs'); fs.writeFileSync('inside.txt','先写'); fs.appendFileSync('outside.txt','坏')"`,
    `python -c "open('outside.txt','w').write('坏')"`,
    `node -e "require('fs').writeFileSync(process.env.DEST,'坏')"`,
    `node -e "require('fs').writeFileSync('inside.txt','先写'); require('./script.js')"`,
    `python -c "exec('任意程序')"`,
    `node -e "require('fs').renameSync('outside.txt','inside.txt')"`,
    `node -e "require('fs').renameSync('inside.txt','allowed/link.txt'); require('fs').writeFileSync('allowed/link.txt','x')"`,
  ]
  for (const command of denied) {
    assert.equal(f.attempt('Shell', { command }, () => fs.writeFileSync(path.join(f.cwd, 'outside.txt'), '不应执行')).allow, false, command)
    f.unchanged()
  }
  const command = `node -e "require('fs').writeFileSync('inside.txt','合法脚本')"`
  const r = f.gate('Bash', { command })
  assert.equal(r.allow, true, JSON.stringify(r))
  const actual = spawnSync(process.execPath, ['-e', "require('fs').writeFileSync('inside.txt','合法脚本')"], { cwd: f.cwd, env: f.env, encoding: 'utf8', windowsHide: true })
  assert.equal(actual.status, 0, actual.stderr)
  assert.equal(f.bytes('inside.txt').toString(), '合法脚本')
  assert.deepEqual(f.bytes('outside.txt'), f.before.outside)
})

test('无卡、坏状态、坏目标与审查者写入均拒绝，明确只读和空设备不误拒', t => {
  const f = fixture(t)
  for (const [tool, input] of [['Write', { path: 'inside.txt' }], ['Bash', { command: 'touch inside.txt' }], ['Bash', { command: 'echo x > inside.txt' }]]) {
    assert.equal(f.gate(tool, input, '无卡会话').allow, false)
  }
  fs.writeFileSync(f.stateFile, '{坏状态')
  assert.equal(f.gate('Write', { path: 'inside.txt' }).allow, false)
  for (const input of [{}, { path: '*' }, { files: ['inside.txt', null] }, { patchText: '坏补丁' }]) {
    assert.equal(f.gate(input.patchText ? 'apply_patch' : 'Write', input).allow, false)
  }
  f.card()
  for (const command of [null, {}, [], '']) assert.equal(f.gate('Bash', { command }).allow, false)
  for (const command of [
    'git status --short', 'git diff --no-ext-diff --no-textconv -- inside.txt', 'git show --no-ext-diff --no-textconv HEAD:inside.txt',
    "grep '^[<>]' inside.txt", 'cat inside.txt 2>&1', 'head -n 2 inside.txt 2>/dev/null',
    'dir 2>NUL', 'echo warn >&2', 'exec 3>&-', 'cmd 2>&1 | head -5',
    "sed -n '1,2p' inside.txt", "sed 's/旧/新/g' inside.txt",
    'echo "a > b"', 'node --version 2>/dev/null', `node -e "console.log('只读')"`,
    `python -c "print('只读')"`,
  ]) assert.equal(f.gate('Bash', { command }, '无卡会话').allow, true, command)
  const st = JSON.parse(fs.readFileSync(f.stateFile, 'utf8'))
  st.claimed_role = 'auditor'
  fs.writeFileSync(f.stateFile, JSON.stringify(st))
  assert.equal(f.gate('Bash', { command: 'touch inside.txt allowed/a.txt' }).kind, 'auditor_write_blocked')
  f.unchanged()
})

test('目录链接与平台路径语义保持，链接外逃拒绝且卡外字节不变', t => {
  const f = fixture(t)
  const alias = path.join(f.base, 'alias'), outside = path.join(f.base, 'external')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'outside.txt'), '外仓字节')
  if (!symlink(t, f.cwd, alias, process.platform === 'win32' ? 'junction' : 'dir')) return
  if (!symlink(t, outside, path.join(f.cwd, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')) return
  assert.equal(f.gate('Write', { path: path.join(alias, 'inside.txt') }).allow, true)
  f.card(['inside.txt', 'escape'])
  assert.equal(f.gate('Write', { path: 'escape/outside.txt' }).allow, false)
  assert.equal(fs.readFileSync(path.join(outside, 'outside.txt'), 'utf8'), '外仓字节')
  if (process.platform !== 'win32') {
    assert.notEqual(realKey(path.join(f.cwd, 'allowed\\a.txt')), realKey(path.join(f.cwd, 'allowed', 'a.txt')))
    assert.equal(scopeCovers(['allowed/a.txt'], f.cwd, path.join(f.cwd, 'allowed\\a.txt')), false)
  }
  f.unchanged()
})

// 仅对本机确实不支持或无权限的链接操作跳过，其他文件系统错误必须使测试失败。
function symlink(t, target, link, type) {
  try { fs.symlinkSync(target, link, type); return true } catch (e) {
    if (!['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(e.code)) throw e
    t.skip(`本机不能创建${type === 'junction' ? '目录联接' : '符号链接'}：${e.code}，${e.message}`)
    return false
  }
}

test('悬空文件与目录链接递归解析目标，新文件不能借字面祖先混入卡内', t => {
  const f = fixture(t)
  const outside = path.join(f.cwd, 'outside')
  fs.mkdirSync(outside)
  const link = path.join(f.cwd, 'allowed', 'link')
  if (!symlink(t, '../outside/new.txt', link, 'file')) return
  assert.equal(realKey(link), realKey(path.join(outside, 'new.txt')), '悬空文件链接必须解析到真实落点')
  assert.equal(scopeCovers(['allowed'], f.cwd, link), false)
  const r = f.attempt('Write', { path: link }, () => fs.writeFileSync(link, '不能落盘'))
  assert.equal(r.allow, false)
  assert.equal(fs.existsSync(path.join(outside, 'new.txt')), false, '卡外尚不存在文件不得被创建')
  const second = path.join(f.cwd, 'allowed', '二级链接')
  if (!symlink(t, 'link', second, 'file')) return
  assert.equal(realKey(second), realKey(path.join(outside, 'new.txt')), '递归链接链也必须折到最终新文件')
  assert.equal(scopeCovers(['allowed'], f.cwd, second), false)
  const dirLink = path.join(f.cwd, 'allowed', '目录链接')
  const target = path.join(outside, '未建目录')
  if (!symlink(t, process.platform === 'win32' ? target : '../outside/未建目录', dirLink, process.platform === 'win32' ? 'junction' : 'dir')) return
  assert.equal(realKey(path.join(dirLink, 'new.txt')), realKey(path.join(target, 'new.txt')))
  assert.equal(scopeCovers(['allowed'], f.cwd, path.join(dirLink, 'new.txt')), false)
  assert.equal(f.gate('Write', { path: path.join(dirLink, 'new.txt') }).allow, false)
  assert.equal(fs.existsSync(target), false)
  const deep = path.join(outside, '深层目录'), alias = path.join(f.cwd, 'allowed', '目录别名')
  fs.mkdirSync(deep)
  if (!symlink(t, deep, alias, process.platform === 'win32' ? 'junction' : 'dir')) return
  const nested = path.join(alias, '子链接')
  if (!symlink(t, '../new.txt', nested, 'file')) return
  assert.equal(realKey(nested), realKey(path.join(outside, 'new.txt')), '前导 .. 的链接目标必须从物理父目录上溯')
  const hop = path.join(f.cwd, 'allowed', 'hop')
  if (!symlink(t, deep, hop, process.platform === 'win32' ? 'junction' : 'dir')) return
  const unsafe = path.join(f.cwd, 'allowed', '中段点点链接')
  if (!symlink(t, 'hop/../未建.txt', unsafe, 'file')) return
  assert.equal(realKey(unsafe), '', '悬空目标中段 .. 不得先词法折叠误授权')
  assert.equal(f.gate('Write', { path: unsafe }).allow, false)
  assert.equal(scopeCovers(['allowed'], f.cwd, nested), false)
  assert.equal(f.gate('Write', { path: nested }).allow, false)
  f.unchanged()
})

test('循环链接与递归预算耗尽返回安全失效键，双方失效也不能互相授权', t => {
  const f = fixture(t)
  const first = path.join(f.cwd, 'allowed', '循环甲')
  if (!symlink(t, '循环乙', first, 'file')) return
  if (!symlink(t, '循环甲', path.join(f.cwd, 'allowed', '循环乙'), 'file')) return
  assert.equal(realKey(first), '')
  assert.equal(scopeCovers(['allowed', 'allowed/循环甲'], f.cwd, first), false)
  assert.equal(f.gate('Write', { path: first }).allow, false)
  for (let i = 0; i < 45; i++) {
    if (!symlink(t, `长链${i + 1}`, path.join(f.cwd, 'allowed', `长链${i}`), 'file')) return
  }
  const chain = path.join(f.cwd, 'allowed', '长链0')
  assert.equal(realKey(chain), '', '过长悬空链接链不得回退字面路径')
  assert.equal(scopeCovers(['allowed', 'allowed/长链0'], f.cwd, chain), false)
  f.unchanged()
})

test('链接目标读取失败不能回退字面路径授权', t => {
  const f = fixture(t)
  const link = path.join(f.cwd, 'allowed', '不可读取链接')
  if (!symlink(t, '../outside/new.txt', link, 'file')) return
  const readlink = fs.readlinkSync
  let code = 'EACCES'
  t.mock.method(fs, 'readlinkSync', function (p, ...args) {
    if (path.resolve(String(p)) === link) throw Object.assign(new Error('模拟链接目标读取错误'), { code })
    return readlink.call(this, p, ...args)
  })
  for (code of ['EACCES', 'ENOENT']) {
    assert.equal(realKey(link), '', code)
    assert.equal(scopeCovers(['allowed', 'allowed/不可读取链接'], f.cwd, link), false, code)
    assert.equal(f.gate('Write', { path: link }).allow, false, code)
  }
  f.unchanged()
})

test('路径权限或非目录错误不是文件不存在，失效键不得被范围匹配', t => {
  const f = fixture(t)
  const denied = path.join(f.cwd, 'allowed', '无权限.txt')
  const native = fs.realpathSync.native
  const lstat = fs.lstatSync
  let nativeError = 'EACCES', lstatError = 'ENOENT'
  // 显式模拟权限错误，避免管理员运行时 chmod 无法真实制造拒绝。
  t.mock.method(fs.realpathSync, 'native', function (p, ...args) {
    if (path.resolve(String(p)) === denied) throw Object.assign(new Error('模拟路径错误'), { code: nativeError })
    return native.call(this, p, ...args)
  })
  t.mock.method(fs, 'lstatSync', function (p, ...args) {
    if (path.resolve(String(p)) === denied) throw Object.assign(new Error('模拟链接属性错误'), { code: lstatError })
    return lstat.call(this, p, ...args)
  })
  for (const code of ['EACCES', 'EPERM', 'ENOTDIR']) {
    nativeError = code
    assert.equal(realKey(denied), '', code)
    assert.equal(scopeCovers(['allowed', 'allowed/无权限.txt'], f.cwd, denied), false, code)
    assert.equal(f.gate('Write', { path: denied }).allow, false, code)
  }
  nativeError = 'ENOENT'; lstatError = 'EACCES'
  assert.equal(realKey(denied), '', '属性读取权限错误不能按缺失文件处理')
  assert.equal(scopeCovers(['allowed/无权限.txt'], f.cwd, denied), false)
  f.unchanged()
})

test('简单相对符号链接源按链接父目录检查，卡内精确目标仍可建立', t => {
  const f = fixture(t)
  fs.writeFileSync(path.join(f.cwd, 'a.txt'), '根目录授权字节\n')
  f.card(['a.txt', 'allowed/link.txt'])
  assert.equal(f.gate('Bash', { command: 'ln -s a.txt allowed/link.txt' }).allow, false, '实际源是卡外 allowed/a.txt，不是根目录 a.txt')
  f.card(['allowed/a.txt', 'allowed/link.txt'])
  const command = 'ln -s a.txt allowed/link.txt'
  assert.equal(f.gate('Bash', { command }).allow, true, '真实源和链接均授权的简单命令应放行')
  const link = path.join(f.cwd, 'allowed', 'link.txt')
  if (!symlink(t, 'a.txt', link, 'file')) return
  assert.equal(realKey(link), realKey(path.join(f.cwd, 'allowed', 'a.txt')))
  assert.equal(fs.readFileSync(link, 'utf8'), 'a\n')
  assert.equal(fs.readFileSync(path.join(f.cwd, 'a.txt'), 'utf8'), '根目录授权字节\n')
  const deep = path.join(f.cwd, 'outside', '深层目录'), alias = path.join(f.cwd, 'allowed', '目录别名')
  fs.mkdirSync(deep, { recursive: true })
  if (!symlink(t, deep, alias, process.platform === 'win32' ? 'junction' : 'dir')) return
  f.card(['allowed/a.txt', 'allowed/目录别名/new.txt'])
  assert.equal(f.gate('Bash', { command: 'ln -s ../a.txt allowed/目录别名/new.txt' }).allow, false, '链接父目录的别名不能把真实 outside/a.txt 误认成 allowed/a.txt')
  assert.equal(fs.existsSync(path.join(deep, 'new.txt')), false)
  f.unchanged()
})

test('链接或移动改变拓扑时复合写入不能沿用原快照证明，拒绝后所有字节不变', t => {
  const f = fixture(t)
  fs.writeFileSync(path.join(f.cwd, 'a.txt'), '根目录授权字节\n')
  f.card(['a.txt', 'allowed/link.txt'])
  const commands = [
    'ln -s a.txt allowed/link.txt && echo x > allowed/link.txt',
    'ln -s a.txt allowed/link.txt; echo x > allowed/link.txt',
    'ln -s a.txt allowed/link.txt\necho x > allowed/link.txt',
  ]
  for (const command of commands) {
    assert.equal(f.attempt('Bash', { command }, () => {
      fs.symlinkSync('a.txt', path.join(f.cwd, 'allowed', 'link.txt'), 'file')
      fs.writeFileSync(path.join(f.cwd, 'allowed', 'link.txt'), '错误写入')
    }).allow, false, command)
    assert.equal(fs.existsSync(path.join(f.cwd, 'allowed', 'link.txt')), false)
    assert.equal(f.bytes('allowed/a.txt').toString(), 'a\n')
  }
  // 连源与目标都在卡内也不能证明随后写入；同时核对嵌套解释器和移动。
  f.card(['a.txt', 'allowed'])
  for (const command of [
    'ln -s a.txt allowed/link.txt && echo x > allowed/link.txt',
    'ln allowed/a.txt allowed/link.txt && echo x > allowed/link.txt',
    'mv allowed/a.txt allowed/link.txt && echo x > allowed/a.txt',
    'mv allowed/a.txt allowed/link.txt > allowed/a.txt',
    `sh -c 'ln -s a.txt allowed/link.txt' && echo x > allowed/link.txt`,
    `sh -c 'mv allowed/a.txt allowed/link.txt && echo x > allowed/a.txt'`,
  ]) assert.equal(f.gate('Bash', { command }).allow, false, command)
  assert.equal(f.gate('Bash', { command: 'mv allowed/a.txt allowed/link.txt' }).allow, true)
  const source = path.join(f.cwd, '移动源.txt'), dest = path.join(f.cwd, 'allowed', 'link.txt')
  if (!symlink(t, 'a.txt', source, 'file')) return
  f.card(['a.txt', '移动源.txt', 'allowed/link.txt'])
  const move = 'mv 移动源.txt allowed/link.txt && echo x > allowed/link.txt'
  assert.equal(f.attempt('Bash', { command: move }, () => {
    fs.renameSync(source, dest)
    fs.writeFileSync(dest, '移动后写入卡外文件')
  }).allow, false, '移动相对链接后落点会从根目录 a.txt 变为卡外 allowed/a.txt')
  assert.equal(fs.lstatSync(source).isSymbolicLink(), true, '被拒绝的移动不得先发生')
  assert.equal(fs.existsSync(dest), false)
  assert.equal(f.bytes('allowed/a.txt').toString(), 'a\n')
  f.unchanged()
})

test('file 编译和 Git 隐式执行无卡有卡均拒绝，明确禁用外部差异转换才算只读', t => {
  const f = fixture(t)
  for (const sessionId of [f.sid, '无卡会话']) {
    for (const command of [
      'file --compile inside.txt', 'file -C -m inside.txt', 'file -bC -m inside.txt',
      'git show HEAD:inside.txt', 'git log -p', 'git diff -- inside.txt',
      'git show --no-ext-diff HEAD:inside.txt', 'git log --no-textconv -p',
      'git -c core.pager=touch.sh log --oneline', 'git log --format="%G? %h"',
      'git diff --no-ext-diff --no-textconv --ext-diff -- inside.txt',
      'git show --no-ext-diff --no-textconv --textconv HEAD:inside.txt',
      'git diff -- --no-ext-diff --no-textconv',
      'git diff --no-ext-diff --no-textconv --output=allowed/result.txt',
    ]) {
      assert.equal(f.attempt('Bash', { command }, () => fs.writeFileSync(path.join(f.cwd, 'outside.txt'), '隐式副作用')).allow, false, `${sessionId}：${command}`)
      assert.equal(f.gate('Bash', { command }, sessionId).allow, false, `${sessionId}：${command}`)
      f.unchanged()
    }
    for (const command of [
      'file inside.txt', 'git status --short',
      'git show --no-ext-diff --no-textconv HEAD:inside.txt',
      'git log --no-ext-diff --no-textconv --format="%h -> %s"',
      'git log --format="%h -> %s"', 'git log --no-textconv --oneline -5',
      'git diff --no-ext-diff --no-textconv -- inside.txt',
    ]) assert.equal(f.gate('Bash', { command }, sessionId).allow, true, command)
  }
})

function hook(f, script, input, extraEnv = {}) {
  const r = spawnSync(process.execPath, [script], { cwd: f.cwd, env: { ...f.env, ...extraEnv }, input, encoding: 'utf8', timeout: 15000, windowsHide: true })
  assert.equal(r.error, undefined, String(r.error))
  return r
}

test('Claude 与 Kimi 坏 JSON、空输入和坏入参严格拒绝，日志失败不改变宿主拒绝协议', t => {
  const f = fixture(t)
  for (const name of ['claude', 'kimi']) {
    const script = path.join(ROOT, 'plugins', `carlos-flow-${name}-hook.cjs`)
    for (const input of ['{坏JSON', '', 'null', '[]', JSON.stringify({ tool_name: 'Write', tool_input: [] })]) {
      const r = hook(f, script, input)
      assert.equal(r.status, 2, `${name} ${input} ${r.stderr}`)
      assert.match(r.stderr, /门禁健康异常/)
      if (name === 'claude') assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny')
      else assert.equal(r.stdout, '')
    }
    // 把状态根设成普通文件，审计 mkdir 必然失败；拒绝仍必须有效。
    const badHome = path.join(f.base, `${name}-日志不可写`)
    fs.writeFileSync(badHome, '非目录')
    const r = hook(f, script, '{坏JSON', { CARLOS_FLOW_HOME: badHome, CARLOS_FLOW_STATE_DIR: path.join(badHome, 'gate-state') })
    assert.equal(r.status, 2)
    assert.match(r.stderr, /审计日志写入失败/)
    if (name === 'claude') assert.equal(JSON.parse(r.stdout).decision, 'block')
  }
  const codex = hook(f, path.join(ROOT, 'plugins', 'carlos-flow-claude-hook.cjs'), '{坏JSON', { CODEX_SESSION_ID: '明确兼容分支' })
  assert.equal(codex.status, 0, '仅保留既有 Codex JSON 兼容分支，不等于宿主硬门禁验收')
  assert.equal(JSON.parse(codex.stdout).decision, 'block')
  f.unchanged()
})

test('Hook 核心导入、执行与返回形状异常均拒绝，正常卡内卡外分支符合协议', t => {
  const f = fixture(t)
  for (const name of ['claude', 'kimi']) {
    const source = path.join(ROOT, 'plugins', `carlos-flow-${name}-hook.cjs`)
    const sandbox = path.join(f.base, `隔离-${name}`), dest = path.join(sandbox, 'plugins', 'hook.cjs')
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(source, dest)
    const payload = JSON.stringify({ tool_name: 'Write', tool_input: { path: 'inside.txt' }, session_id: f.sid, cwd: f.cwd })
    // 缺核心模块，加载异常必须拒绝。
    assert.equal(hook(f, dest, payload).status, 2)
    const core = path.join(sandbox, 'src', 'judge', 'gate-eval.js')
    fs.mkdirSync(path.dirname(core), { recursive: true })
    fs.writeFileSync(path.join(sandbox, 'package.json'), '{"type":"module"}')
    for (const code of ['export function evaluateToolCall(){throw new Error("隔离判定错误")}', 'export function evaluateToolCall(){return {}}']) {
      fs.writeFileSync(core, code)
      const r = hook(f, dest, payload)
      assert.equal(r.status, 2)
      assert.match(r.stderr, /门禁健康异常/)
      if (name === 'claude') assert.equal(JSON.parse(r.stdout).decision, 'block')
    }
    assert.equal(hook(f, source, payload).status, 0, '合法卡内写入放行')
    const bad = hook(f, source, JSON.stringify({ tool_name: 'MultiEdit', tool_input: { files: ['inside.txt', 'outside.txt'] }, session_id: f.sid, cwd: f.cwd }))
    assert.equal(bad.status, 2)
    if (name === 'claude') assert.equal(JSON.parse(bad.stdout).hookSpecificOutput.permissionDecision, 'deny')
  }
  f.unchanged()
})

test('工具解析器不只看首项，坏项和补丁移动目标会进入闭包判定', t => {
  const f = fixture(t)
  assert.deepEqual(extractWriteTargets('Write', { files: ['inside.txt', { path: 'outside.txt' }] }, f.cwd).targets.map(x => path.basename(x.path)), ['inside.txt', 'outside.txt'])
  assert.equal(extractWriteTargets('Write', { files: ['inside.txt', {}] }, f.cwd).unknown, true)
  assert.equal(extractWriteTargets('apply_patch', { patchText: '*** Update File: inside.txt\n*** Move to: ' }, f.cwd).unknown, true)
})
