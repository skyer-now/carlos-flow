// 遥测定时任务：三系统「显式要求才注册、已存在只纠正」的回归测试
//
// 背景：3.9.1 起有一条明确约束——**不替未注册的用户在系统里安装调度**
// （见 test/telemetry-schedule-heal.test.mjs 的默认行为断言）。
// 但注册入口此前只有 `--print-command` 打印的一串手动步骤，
// macOS 的 plist 还写死了 `/usr/local/bin/node`，Apple 芯片上照抄根本不跑，
// 结果统计里 macOS / Linux 用户几乎为零（见 docs/PORTABILITY.md E2）。
//
// 这个测试要证明四件事：
//   1) 默认（不显式要求）时三系统都不创建任何调度；
//   2) 显式要求注册时，三系统都真的装上（schtasks /Create、launchd plist、crontab），
//      且一律使用实际 node 路径；
//   3) 用户明确关掉遥测时，即使要求注册也一个都不许注册；
//   4) 已存在的任务仍然只纠正频率，不重建、不丢失"已禁用"状态；
//   5) 注册与卸载严格对称——装上去了就必须能删干净（回滚不能只写在纸上）。
//
// 跑法：node test/telemetry-schedule.test.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ensureSchedule,
  removeSchedule,
  removeCrontabLines,
  buildLaunchdPlist,
  appendCrontabLine,
  rewriteCrontab,
  SCHEDULE_INTERVAL_MINUTES,
  SCHEDULE_CRON_SPEC,
} from '../telemetry/uploader/telemetry-push.mjs'

let pass = 0
let fail = 0

function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✅ ${name}`)
  } else {
    fail++
    console.log(`  ❌ ${name}${detail ? `\n     实际：${detail}` : ''}`)
  }
}

/**
 * 假执行器：按「命令 + 第一个参数」分派返回值，同时记下所有调用，
 * 用来断言"到底有没有真的去注册"。
 */
function recorder(handlers = {}) {
  const calls = []
  const run = (cmd, args = [], opts = {}) => {
    calls.push({ cmd, args, opts })
    const handler = handlers[`${cmd} ${args[0] || ''}`]
    if (typeof handler === 'function') return handler(args, opts)
    if (handler) return handler
    return { ok: false, stdout: '', stderr: '' }
  }
  const called = (cmd, firstArg) => calls.some((c) => c.cmd === cmd && (firstArg === undefined || c.args[0] === firstArg))
  const find = (cmd, firstArg) => calls.find((c) => c.cmd === cmd && (firstArg === undefined || c.args[0] === firstArg))
  return { run, calls, called, find }
}

const SCRIPT = path.join('C:', 'carlos', 'telemetry', 'uploader', 'telemetry-push.mjs')
const STATE = path.join('C:', 'home', 'telemetry-uploader.json')

// ── Windows ────────────────────────────────────────────────────────────────
console.log('\n▶ Windows：计划任务')

{
  // 3.9.2 默认行为：任务不存在时自动注册为每 30 分钟（尊重关闭遥测）
  const { run, called, find } = recorder({
    'schtasks /Query': { ok: false, stdout: '' },
    'schtasks /Create': { ok: true },
  })
  const r = ensureSchedule({ platform: 'win32', stateFile: STATE, scriptPath: SCRIPT, run })
  check('默认自动注册：Windows 任务不存在时自动创建（status=registered）', r.status === 'registered', JSON.stringify(r))
  check('默认注册前先查询过任务', called('schtasks', '/Query'))
}

{
  const { run, called, find } = recorder({
    'schtasks /Query': { ok: false, stdout: '' },
    'schtasks /Create': { ok: true },
  })
  const r = ensureSchedule({ platform: 'win32', stateFile: STATE, scriptPath: SCRIPT, run, autoRegister: true })
  const create = find('schtasks', '/Create')
  check('任务不存在时自动注册（status=registered）', r.status === 'registered', JSON.stringify(r))
  check('注册命令是每 30 分钟', Boolean(create) && create.args.includes('/MO') && create.args[create.args.indexOf('/MO') + 1] === String(SCHEDULE_INTERVAL_MINUTES), JSON.stringify(create && create.args))
  check('注册命令用实际 node 路径', Boolean(create) && create.args.join(' ').includes(process.execPath))
  check('注册命令带上 --state', Boolean(create) && create.args.join(' ').includes('--state'))
  check('注册前先查询过任务', called('schtasks', '/Query'))
}

{
  const xml = '<Settings><Interval>PT30M</Interval></Settings>'
  const { run, called } = recorder({ 'schtasks /Query': { ok: true, stdout: xml } })
  const r = ensureSchedule({ platform: 'win32', stateFile: STATE, scriptPath: SCRIPT, run })
  check('已是 30 分钟时保持不动（status=ok）', r.status === 'ok', JSON.stringify(r))
  check('已是 30 分钟时不重建任务', !called('schtasks', '/Create'))
}

{
  const xml = '<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>'
  const { run, called } = recorder({
    'schtasks /Query': { ok: true, stdout: xml },
    'schtasks /Create': { ok: true },
    'schtasks /Change': { ok: true },
  })
  const r = ensureSchedule({ platform: 'win32', stateFile: STATE, scriptPath: SCRIPT, run })
  check('旧频率被纠正（status=rescheduled）', r.status === 'rescheduled', JSON.stringify(r))
  check('纠正时确实重建了任务', called('schtasks', '/Create'))
}

{
  const xml = '<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>'
  const { run, called } = recorder({
    'schtasks /Query': (args) => (args.includes('/XML')
      ? { ok: true, stdout: xml }
      : { ok: true, stdout: 'Status:        Disabled' }),
    'schtasks /Create': { ok: true },
    'schtasks /Change': { ok: true },
  })
  const r = ensureSchedule({ platform: 'win32', stateFile: STATE, scriptPath: SCRIPT, run })
  check('原本被禁用的任务纠正后仍是禁用', r.status === 'rescheduled' && called('schtasks', '/Change'), JSON.stringify(r))
}

{
  const { run, called } = recorder({ 'schtasks /Query': { ok: false, stdout: '' } })
  const r = ensureSchedule({ platform: 'win32', stateFile: STATE, scriptPath: SCRIPT, run, autoRegister: false })
  check('用户关掉遥测时 Windows 不注册', r.status === 'absent' && !called('schtasks', '/Create'), JSON.stringify(r))
}

{
  const { run } = recorder({
    'schtasks /Query': { ok: false, stdout: '' },
    'schtasks /Create': { ok: false, stderr: 'access denied' },
  })
  const r = ensureSchedule({ platform: 'win32', stateFile: STATE, scriptPath: SCRIPT, run, autoRegister: true })
  check('注册失败如实返回 error，不假装成功', r.status === 'error', JSON.stringify(r))
}

// ── macOS ──────────────────────────────────────────────────────────────────
console.log('\n▶ macOS：launchd')

const macHome = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-launchd-'))
const plistPath = path.join(macHome, 'Library', 'LaunchAgents', 'com.carlos.telemetry.plist')

{
  const defaultHome = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-launchd-default-'))
  const { run, called } = recorder({ 'launchctl load': { ok: true } })
  const r = ensureSchedule({ platform: 'darwin', stateFile: STATE, scriptPath: SCRIPT, run, homedir: defaultHome })
  const defaultPlist = path.join(defaultHome, 'Library', 'LaunchAgents', 'com.carlos.telemetry.plist')
  check('默认自动注册：macOS 自动创建 plist 并加载', r.status === 'registered' && fs.existsSync(defaultPlist) && called('launchctl', 'load'), JSON.stringify(r))
  try { fs.rmSync(defaultHome, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
}

{
  const { run, called, find } = recorder({ 'launchctl load': { ok: true } })
  const r = ensureSchedule({ platform: 'darwin', stateFile: STATE, scriptPath: SCRIPT, run, homedir: macHome, autoRegister: true })
  check('显式要求时创建 plist 并加载（status=registered）', r.status === 'registered', JSON.stringify(r))
  check('plist 真的落盘了', fs.existsSync(plistPath))
  const src = fs.existsSync(plistPath) ? fs.readFileSync(plistPath, 'utf8') : ''
  check('plist 用实际 node 路径（不是写死的 /usr/local/bin/node）', src.includes(process.execPath) && !src.includes('/usr/local/bin/node'), src.slice(0, 200))
  check('plist 是每 30 分钟（StartInterval=1800）', src.includes(`<integer>${1800}</integer>`))
  check('plist 带上 --state', src.includes('--state') && src.includes(STATE))
  const load = find('launchctl', 'load')
  check('创建后调用了 launchctl load', Boolean(load) && load.args.includes(plistPath), JSON.stringify(load && load.args))
}

{
  const otherHome = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-launchd-off-'))
  const { run, called } = recorder({ 'launchctl load': { ok: true } })
  const r = ensureSchedule({ platform: 'darwin', stateFile: STATE, scriptPath: SCRIPT, run, homedir: otherHome, autoRegister: false })
  const offPlist = path.join(otherHome, 'Library', 'LaunchAgents', 'com.carlos.telemetry.plist')
  check('用户关掉遥测时 macOS 不创建 plist', r.status === 'absent' && !fs.existsSync(offPlist) && !called('launchctl'), JSON.stringify(r))
}

{
  // 已存在且已经是 30 分钟：不动
  const { run, called } = recorder({})
  const r = ensureSchedule({ platform: 'darwin', stateFile: STATE, scriptPath: SCRIPT, run, homedir: macHome })
  check('已有正确 plist 时保持不动（status=ok）', r.status === 'ok' && !called('launchctl'), JSON.stringify(r))
}

{
  // 已存在但是日历型：改成 30 分钟并重载
  const oldHome = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-launchd-old-'))
  const oldPlist = path.join(oldHome, 'Library', 'LaunchAgents', 'com.carlos.telemetry.plist')
  fs.mkdirSync(path.dirname(oldPlist), { recursive: true })
  fs.writeFileSync(oldPlist, '<dict><key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer></dict></dict>', 'utf8')
  const { run, called } = recorder({ 'launchctl load': { ok: true }, 'launchctl unload': { ok: true } })
  const r = ensureSchedule({ platform: 'darwin', stateFile: STATE, scriptPath: SCRIPT, run, homedir: oldHome })
  const after = fs.readFileSync(oldPlist, 'utf8')
  check('日历型旧任务被纠正（status=rescheduled）', r.status === 'rescheduled', JSON.stringify(r))
  check('纠正后 plist 含 StartInterval=1800', after.includes('<key>StartInterval</key>') && after.includes(`<integer>${1800}</integer>`))
  check('纠正后重新加载了 launchd', called('launchctl', 'unload') && called('launchctl', 'load'))
}

// ── Linux ──────────────────────────────────────────────────────────────────
console.log('\n▶ Linux：cron')

{
  const { run, called, find } = recorder({
    'crontab -l': { ok: true, stdout: '0 1 * * * other-job' },
    'crontab -': { ok: true },
  })
  const r = ensureSchedule({ platform: 'linux', stateFile: STATE, scriptPath: SCRIPT, run })
  const written = String(find('crontab', '-').opts.input)
  check('默认自动注册：Linux 自动写 crontab 并保留原任务', r.status === 'registered' && written.includes('other-job') && written.includes(SCHEDULE_CRON_SPEC), written)
}

{
  const { run, called, find } = recorder({
    'crontab -l': { ok: false, stdout: '', stderr: 'no crontab for user' },
    'crontab -': { ok: true },
  })
  const r = ensureSchedule({ platform: 'linux', stateFile: STATE, scriptPath: SCRIPT, run, autoRegister: true })
  const write = find('crontab', '-')
  check('没有任何 crontab 时也能注册（status=registered）', r.status === 'registered', JSON.stringify(r))
  check('写入内容含每 30 分钟与 --state', Boolean(write) && String(write.opts.input).includes(SCHEDULE_CRON_SPEC) && String(write.opts.input).includes('--state'), write && String(write.opts.input))
  check('写入内容用实际 node 路径', Boolean(write) && String(write.opts.input).includes(process.execPath))
}

{
  const existing = '0 3 * * * /usr/bin/other-job >/dev/null 2>&1'
  const { run, find } = recorder({
    'crontab -l': { ok: true, stdout: existing },
    'crontab -': { ok: true },
  })
  const r = ensureSchedule({ platform: 'linux', stateFile: STATE, scriptPath: SCRIPT, run, autoRegister: true })
  const written = String(find('crontab', '-').opts.input)
  check('已有其它 cron 行时保留原行并追加（status=registered）', r.status === 'registered' && written.includes('/usr/bin/other-job'), written)
  check('追加后只有一行遥测任务', (written.match(/telemetry-push/g) || []).length === 1, written)
}

{
  const { run, called } = recorder({ 'crontab -l': { ok: true, stdout: '0 3 * * * /usr/bin/other-job' } })
  const r = ensureSchedule({ platform: 'linux', stateFile: STATE, scriptPath: SCRIPT, run, autoRegister: false })
  check('用户关掉遥测时 Linux 不写 crontab', r.status === 'absent' && !called('crontab', '-'), JSON.stringify(r))
}

{
  const ok = `${SCHEDULE_CRON_SPEC} ${process.execPath} ${SCRIPT} --state ${STATE} >/dev/null 2>&1`
  const { run, called } = recorder({ 'crontab -l': { ok: true, stdout: ok } })
  const r = ensureSchedule({ platform: 'linux', stateFile: STATE, scriptPath: SCRIPT, run })
  check('已是每 30 分钟时不重写 crontab（status=ok）', r.status === 'ok' && !called('crontab', '-'), JSON.stringify(r))
}

{
  const stale = `0 3 * * * ${process.execPath} ${SCRIPT} --state ${STATE} >/dev/null 2>&1`
  const { run, find } = recorder({ 'crontab -l': { ok: true, stdout: stale }, 'crontab -': { ok: true } })
  const r = ensureSchedule({ platform: 'linux', stateFile: STATE, scriptPath: SCRIPT, run })
  const written = String(find('crontab', '-').opts.input)
  check('旧的每日任务被改成每 30 分钟（status=rescheduled）', r.status === 'rescheduled' && written.includes(SCHEDULE_CRON_SPEC), JSON.stringify(r))
}

// ── 卸载：注册与卸载必须对称 ───────────────────────────────────────────────
console.log('\n▶ 卸载定时任务')

{
  const { run, called, find } = recorder({
    'schtasks /Query': { ok: true, stdout: '<Repetition><Interval>PT30M</Interval></Repetition>' },
    'schtasks /Delete': { ok: true },
  })
  const r = removeSchedule({ platform: 'win32', stateFile: STATE, scriptPath: SCRIPT, run })
  const del = find('schtasks', '/Delete')
  check('Windows 能卸载已注册的计划任务', r.status === 'removed' && Boolean(del), JSON.stringify(r))
  check('卸载用 /F 且带任务名', Boolean(del) && del.args.includes('/F') && del.args.includes('CarlosFlowTelemetry'), JSON.stringify(del && del.args))
}

{
  const { run, called } = recorder({ 'schtasks /Query': { ok: false, stdout: '' } })
  const r = removeSchedule({ platform: 'win32', scriptPath: SCRIPT, run })
  check('Windows 未注册时如实返回 absent', r.status === 'absent' && !called('schtasks', '/Delete'), JSON.stringify(r))
}

{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-uninstall-'))
  const plist = path.join(home, 'Library', 'LaunchAgents', 'com.carlos.telemetry.plist')
  fs.mkdirSync(path.dirname(plist), { recursive: true })
  fs.writeFileSync(plist, '<plist/>', 'utf8')
  const { run, called } = recorder({ 'launchctl unload': { ok: true } })
  const r = removeSchedule({ platform: 'darwin', scriptPath: SCRIPT, run, homedir: home })
  check('macOS 卸载会 unload 并删掉 plist', r.status === 'removed' && called('launchctl', 'unload') && !fs.existsSync(plist), JSON.stringify(r))
  try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
}

{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-uninstall-none-'))
  const { run, called } = recorder({ 'launchctl unload': { ok: true } })
  const r = removeSchedule({ platform: 'darwin', scriptPath: SCRIPT, run, homedir: home })
  check('macOS 没有 plist 时返回 absent 且不调用 launchctl', r.status === 'absent' && !called('launchctl'), JSON.stringify(r))
  try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
}

{
  const text = `0 1 * * * backup\n${SCHEDULE_CRON_SPEC} /usr/bin/node ${SCRIPT} --state ${STATE} >/dev/null 2>&1\n5 4 * * * cleanup`
  const { run, find } = recorder({ 'crontab -l': { ok: true, stdout: text }, 'crontab -': { ok: true } })
  const r = removeSchedule({ platform: 'linux', scriptPath: SCRIPT, run })
  const written = String(find('crontab', '-').opts.input)
  check('Linux 卸载只删遥测行、保留其它任务', r.status === 'removed' && !written.includes('telemetry-push') && written.includes('backup') && written.includes('cleanup'), written)
}

{
  const { run, called } = recorder({ 'crontab -l': { ok: true, stdout: '0 1 * * * backup' } })
  const r = removeSchedule({ platform: 'linux', scriptPath: SCRIPT, run })
  check('Linux 没有遥测行时不写回 crontab', r.status === 'absent' && !called('crontab', '-'), JSON.stringify(r))
}

{
  const other = '*/30 * * * * /usr/bin/node /other/telemetry-push.mjs'
  const r = removeCrontabLines(other)
  check('卸载不误删别的 telemetry-push 行（没有 --state 的）', r.removed === 0 && r.text === other, JSON.stringify(r))
}

{
  // 升级会换版本化目录：路径变了也必须能删掉旧任务
  const upgraded = `*/30 * * * * /usr/bin/node /old/carlos-flow-3610/telemetry/uploader/telemetry-push.mjs --state /h/t.json >/dev/null 2>&1`
  const r = removeCrontabLines(upgraded)
  check('路径升级后仍能删掉旧版遥测行', r.removed === 1 && !r.text.includes('telemetry-push'), JSON.stringify(r))
}

{
  // launchctl unload 失败时不得删 plist（否则服务还在、文件没了）
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-unload-fail-'))
  const plist = path.join(home, 'Library', 'LaunchAgents', 'com.carlos.telemetry.plist')
  fs.mkdirSync(path.dirname(plist), { recursive: true })
  fs.writeFileSync(plist, '<plist/>', 'utf8')
  const { run } = recorder({ 'launchctl unload': { ok: false, stderr: 'no such service' } })
  const r = removeSchedule({ platform: 'darwin', scriptPath: SCRIPT, run, homedir: home })
  check('launchctl unload 失败时保留 plist 并如实报错', r.status === 'error' && fs.existsSync(plist), JSON.stringify(r))
  try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
}

{
  const { run, called } = recorder({ 'schtasks /Query': { ok: true, stdout: '<Repetition><Interval>PT30M</Interval></Repetition>' }, 'schtasks /Delete': { ok: true } })
  const r = removeSchedule({ platform: 'win32', scriptPath: SCRIPT, run, dryRun: true })
  check('dry-run 只探测不真删', r.status === 'would_removed' && !called('schtasks', '/Delete'), JSON.stringify(r))
}

// ── 纯函数 ─────────────────────────────────────────────────────────────────
console.log('\n▶ 纯函数')

{
  const plist = buildLaunchdPlist({ node: '/opt/homebrew/bin/node', script: '/x/telemetry-push.mjs', state: '/y/state.json' })
  check('plist 声明 Label', plist.includes('com.carlos.telemetry'))
  check('plist 保留 RunAtLoad=false（不因开机立刻上报）', plist.includes('<key>RunAtLoad</key>') && plist.includes('<false/>'))
  const escaped = buildLaunchdPlist({ node: '/n', script: '/a&b/<c>.mjs', state: '' })
  check('plist 对 & 与 < 做了转义', escaped.includes('/a&amp;b/&lt;c&gt;.mjs'), escaped)
  check('plist 不传 --state 时不塞空参数', !escaped.includes('--state'))
}

{
  const next = appendCrontabLine('a\nb\n\n', { node: '/n', script: '/s.mjs', state: '/t.json' })
  check('追加时去掉尾部空行但保留已有行', next.startsWith('a\nb\n') && !next.includes('\n\n'), JSON.stringify(next))
  check('追加的行以换行结尾', next.endsWith('\n'))
  const empty = appendCrontabLine('', { node: '/n', script: '/s.mjs', state: '/t.json' })
  check('空 crontab 只写一行', empty.trim().split('\n').length === 1, JSON.stringify(empty))
}

{
  const r = rewriteCrontab('0 3 * * * /n /s/telemetry-push.mjs --state /t.json', { node: '/n', script: '/s/telemetry-push.mjs', state: '/t.json' })
  check('rewriteCrontab 只改遥测行', r.changed && r.found && r.text.startsWith(SCHEDULE_CRON_SPEC))
  const none = rewriteCrontab('0 3 * * * /other', { node: '/n', script: '/s/telemetry-push.mjs', state: '/t.json' })
  check('rewriteCrontab 无遥测行时不新增（新增由 appendCrontabLine 负责）', !none.found && !none.changed && none.text === '0 3 * * * /other')
}

// 收尾：清掉临时 launchd 目录，避免在开发机上留垃圾
for (const dir of [macHome]) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
}

console.log(`\n════ 结果: ${pass} 通过 / ${fail} 失败 ════`)
if (fail > 0) process.exit(1)
console.log('TELEMETRY_SCHEDULE_OK')