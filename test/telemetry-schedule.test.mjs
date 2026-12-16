// 三系统调度全部使用 mock 执行器与临时目录，禁止真实注册/卸载。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureSchedule, removeSchedule, removeCrontabLines, buildLaunchdPlist, appendCrontabLine, rewriteCrontab } from '../telemetry/uploader/telemetry-push.mjs'
const SCRIPT = '/pkg/carlos-flow-3611/telemetry/uploader/telemetry-push.mjs'
const STATE = '/home/telemetry-uploader.json'
function mock(handlers = {}) {
  const calls = []
  const run = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts })
    const result = handlers[`${cmd} ${args[0]}`]
    return typeof result === 'function' ? result(args, opts) : result || { ok: false, stdout: '', stderr: '' }
  }
  return { run, calls }
}
function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-schedule-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  return home
}
const opts = { scriptPath: SCRIPT, stateFile: STATE }

test('Windows 默认自动注册使用实际 node，显式停自动注册时 absent', () => {
  const m = mock({ 'schtasks /Query': { ok: false }, 'schtasks /Create': { ok: true } })
  assert.equal(ensureSchedule({ ...opts, platform: 'win32', run: m.run }).status, 'registered')
  const create = m.calls.find(c => c.args[0] === '/Create')
  assert.equal(create.args[create.args.indexOf('/MO') + 1], '30')
  assert.ok(create.args.join(' ').includes(process.execPath))
  assert.ok(create.args.join(' ').includes('--state'))
  const off = mock({ 'schtasks /Query': { ok: false } })
  assert.equal(ensureSchedule({ ...opts, platform: 'win32', run: off.run, autoRegister: false }).status, 'absent')
  assert.equal(off.calls.some(c => c.args[0] === '/Create'), false)
})

test('Windows 卸载只访问 Carlos 专属任务，失败不能当 absent', () => {
  const m = mock({ 'schtasks /Query': { ok: true }, 'schtasks /Delete': { ok: true } })
  assert.equal(removeSchedule({ ...opts, platform: 'win32', run: m.run }).status, 'removed')
  assert.ok(m.calls.every(c => c.args.includes('CarlosFlowTelemetry')))
  const failed = mock({ 'schtasks /Query': { ok: false, stderr: 'access denied' } })
  assert.equal(removeSchedule({ ...opts, platform: 'win32', run: failed.run }).status, 'error')
  assert.equal(ensureSchedule({ ...opts, platform: 'win32', run: failed.run }).status, 'error')
  const del = mock({ 'schtasks /Query': { ok: true }, 'schtasks /Delete': { ok: false } })
  assert.equal(removeSchedule({ ...opts, platform: 'win32', run: del.run }).status, 'error')
})

test('macOS 默认创建专属 plist，真实失败返回 error，卸载失败保留文件', t => {
  const homedir = tempHome(t)
  const plist = path.join(homedir, 'Library', 'LaunchAgents', 'com.carlos.telemetry.plist')
  const m = mock({ 'launchctl load': { ok: true }, 'launchctl unload': { ok: true } })
  assert.equal(ensureSchedule({ ...opts, platform: 'darwin', homedir, run: m.run }).status, 'registered')
  const text = fs.readFileSync(plist, 'utf8')
  assert.ok(text.includes(process.execPath))
  assert.match(text, /<key>StartInterval<\/key>\s*<integer>1800<\/integer>/)
  assert.match(text, /<key>RunAtLoad<\/key>\s*<false\/>/)
  const fail = mock({ 'launchctl unload': { ok: false } })
  assert.equal(removeSchedule({ ...opts, platform: 'darwin', homedir, run: fail.run }).status, 'error')
  assert.equal(fs.existsSync(plist), true)
  assert.equal(removeSchedule({ ...opts, platform: 'darwin', homedir, run: m.run }).status, 'removed')
  assert.equal(fs.existsSync(plist), false)
  assert.equal(removeSchedule({ ...opts, platform: 'darwin', homedir, run: m.run }).status, 'absent')
})

test('macOS 不自动注册模式不写文件；纠正卸载/加载失败均 error', t => {
  const homedir = tempHome(t)
  const m = mock()
  assert.equal(ensureSchedule({ ...opts, platform: 'darwin', homedir, run: m.run, autoRegister: false }).status, 'absent')
  assert.equal(m.calls.length, 0)
  const plist = path.join(homedir, 'Library', 'LaunchAgents', 'com.carlos.telemetry.plist')
  fs.mkdirSync(path.dirname(plist), { recursive: true })
  const daily = '<key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer></dict>'
  fs.writeFileSync(plist, daily)
  assert.equal(ensureSchedule({ ...opts, platform: 'darwin', homedir, run: m.run }).status, 'error')
  assert.equal(fs.readFileSync(plist, 'utf8'), daily, 'unload 失败不写新文件')
  const loadFail = mock({ 'launchctl unload': { ok: true }, 'launchctl load': { ok: false } })
  assert.equal(ensureSchedule({ ...opts, platform: 'darwin', homedir, run: loadFail.run }).status, 'error')
})

test('Linux 默认自动注册保留其他任务并安全引用空格/百分号，卸载只删 Carlos 自身', () => {
  const other = '0 1 * * * backup\n*/30 * * * * /usr/bin/node /other/telemetry-push.mjs --state /other/state.json\n'
  const m = mock({ 'crontab -l': { ok: true, stdout: other }, 'crontab -': { ok: true } })
  assert.equal(ensureSchedule({ ...opts, platform: 'linux', run: m.run }).status, 'registered')
  const written = m.calls.find(c => c.args[0] === '-').opts.input
  assert.ok(written.includes(other.trim()))
  assert.match(written, /# carlos-flow-telemetry/)
  const remove = mock({ 'crontab -l': { ok: true, stdout: written }, 'crontab -': { ok: true } })
  assert.equal(removeSchedule({ ...opts, platform: 'linux', run: remove.run }).status, 'removed')
  assert.ok(remove.calls.find(c => c.args[0] === '-').opts.input.includes('/other/telemetry-push.mjs'))
  assert.equal(removeCrontabLines(other).removed, 0)
  const old = '0 3 * * * /usr/bin/node /old/carlos-flow-3610/telemetry/uploader/telemetry-push.mjs --state /h/state.json'
  assert.equal(removeCrontabLines(old).removed, 1)
  const quoted = appendCrontabLine('backup\n', { node: '/node path/bin', script: '/Carlos path/telemetry-push.mjs', state: "/a'b/50%.json" })
  assert.ok(quoted.includes("'/node path/bin'"))
  assert.ok(quoted.includes('50\\%.json'))
  assert.ok(quoted.includes("'\\''"))
})

test('Linux 查询权限错误不能冒充空 crontab，写入错误如实返回', () => {
  const fail = mock({ 'crontab -l': { ok: false, stderr: 'permission denied' } })
  assert.equal(ensureSchedule({ ...opts, platform: 'linux', run: fail.run }).status, 'error')
  assert.equal(removeSchedule({ ...opts, platform: 'linux', run: fail.run }).status, 'error')
  const absent = mock({ 'crontab -l': { ok: false, stderr: 'no crontab for user' }, 'crontab -': { ok: true } })
  assert.equal(ensureSchedule({ ...opts, platform: 'linux', run: absent.run }).status, 'registered')
  const writeFail = mock({ 'crontab -l': { ok: true, stdout: '' }, 'crontab -': { ok: false } })
  assert.equal(ensureSchedule({ ...opts, platform: 'linux', run: writeFail.run }).status, 'error')
})

test('调度 dry-run 不删任务；plist 转义与 cron 自愈只改 Carlos 行', () => {
  const m = mock({ 'schtasks /Query': { ok: true }, 'schtasks /Delete': { ok: true } })
  assert.equal(removeSchedule({ ...opts, platform: 'win32', run: m.run, dryRun: true }).status, 'would_removed')
  assert.equal(m.calls.some(c => c.args[0] === '/Delete'), false)
  const plist = buildLaunchdPlist({ node: '/node', script: '/a&b/<c>.mjs' })
  assert.ok(plist.includes('/a&amp;b/&lt;c&gt;.mjs'))
  assert.equal(plist.includes('--state'), false)
  const other = '0 1 * * * /other/telemetry-push.mjs --state /other.json'
  const before = other + '\n0 3 * * * node ' + SCRIPT + ' --state ' + STATE
  const rewritten = rewriteCrontab(before, { node: 'node', script: SCRIPT, state: STATE })
  assert.equal(rewritten.changed, true)
  assert.equal(rewritten.text.split('\n')[0], other)
  assert.match(rewritten.text.split('\n')[1], /^\*\/30 \* \* \* \*/)
})
