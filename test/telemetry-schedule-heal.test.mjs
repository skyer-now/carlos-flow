// 调度自愈：默认自动注册保留，autoRegister=false 不新建；持久停调度由入口先行核验。
// 全部用注入的假执行器，不触碰真实系统计划任务/crontab。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ensureSchedule,
  windowsTaskNeedsReschedule,
  rewriteCrontab,
  patchLaunchdPlist,
  SCHEDULE_INTERVAL_MINUTES,
} from '../telemetry/uploader/telemetry-push.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const script = path.join(root, 'telemetry/uploader/telemetry-push.mjs')
const state = '/tmp/carlos-state.json'

const DAILY_XML = '<Task><Triggers><CalendarTrigger><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger></Triggers></Task>'
const HALF_HOUR_XML = '<Task><Triggers><TimeTrigger><Repetition><Interval>PT30M</Interval></Repetition></TimeTrigger></Triggers></Task>'

function fakeRun(handlers) {
  const calls = []
  const run = (cmd, args, opts) => {
    calls.push({ cmd, args: [...args], opts })
    const key = `${cmd} ${args.join(' ')}`
    for (const [pattern, result] of handlers) {
      if (key.includes(pattern)) return result
    }
    return { ok: false, stdout: '', stderr: 'not handled' }
  }
  return { run, calls }
}

test('Windows 判定：每日型与其它频率都要纠正，已是 30 分钟不动', () => {
  assert.equal(windowsTaskNeedsReschedule(DAILY_XML), true)
  assert.equal(windowsTaskNeedsReschedule('<Repetition><Interval>PT24H</Interval></Repetition>'), true)
  assert.equal(windowsTaskNeedsReschedule('<Repetition><Interval>PT5M</Interval></Repetition>'), true)
  assert.equal(windowsTaskNeedsReschedule(HALF_HOUR_XML), false)
  assert.equal(windowsTaskNeedsReschedule(''), false)
})

test('Windows：autoRegister 为 false 或显式关闭时不新建任务', () => {
  const { run, calls } = fakeRun([['/Query', { ok: false, stdout: '' }]])
  const r = ensureSchedule({ platform: 'win32', stateFile: state, scriptPath: script, run, autoRegister: false })
  assert.equal(r.status, 'absent')
  assert.equal(calls.some((c) => c.args.includes('/Create')), false, '不得调用 /Create')
})

test('Windows：默认（autoRegister=true）任务不存在时自动注册为每 30 分钟', () => {
  const { run, calls } = fakeRun([
    ['/Query', { ok: false, stdout: '', stderr: 'cannot find the file specified' }],
    ['/Create', { ok: true, stdout: 'SUCCESS' }],
  ])
  const r = ensureSchedule({ platform: 'win32', stateFile: state, scriptPath: script, run })
  assert.equal(r.status, 'registered')
  const create = calls.find((c) => c.args.includes('/Create'))
  assert.ok(create, '必须调用 /Create')
  assert.equal(create.args[create.args.indexOf('/MO') + 1], String(SCHEDULE_INTERVAL_MINUTES))
})

test('Windows：已是 30 分钟时不重复写入', () => {
  const { run, calls } = fakeRun([['/XML', { ok: true, stdout: HALF_HOUR_XML }]])
  const r = ensureSchedule({ platform: 'win32', stateFile: state, scriptPath: script, run })
  assert.equal(r.status, 'ok')
  assert.equal(calls.some((c) => c.args.includes('/Create')), false)
})

test('Windows：每日型被改成 30 分钟，且原为禁用则保持禁用', () => {
  const { run, calls } = fakeRun([
    ['/XML', { ok: true, stdout: DAILY_XML }],
    ['/FO LIST', { ok: true, stdout: 'TaskName:     \\CarlosFlowTelemetry\r\nStatus:       Disabled\r\n' }],
    ['/Create', { ok: true, stdout: 'SUCCESS' }],
    ['/Change', { ok: true, stdout: 'SUCCESS' }],
  ])
  const r = ensureSchedule({ platform: 'win32', stateFile: state, scriptPath: script, run })
  assert.equal(r.status, 'rescheduled')
  const create = calls.find((c) => c.args.includes('/Create'))
  assert.ok(create, '必须调用 /Create')
  assert.equal(create.args[create.args.indexOf('/SC') + 1], 'MINUTE')
  assert.equal(create.args[create.args.indexOf('/MO') + 1], String(SCHEDULE_INTERVAL_MINUTES))
  const disable = calls.find((c) => c.args.includes('/DISABLE'))
  assert.ok(disable, '原禁用状态必须保持禁用')
})

test('Windows：启用中的任务改频率后不得被误禁用', () => {
  const { run, calls } = fakeRun([
    ['/XML', { ok: true, stdout: DAILY_XML }],
    ['/FO LIST', { ok: true, stdout: 'Status:       Ready\r\n' }],
    ['/Create', { ok: true, stdout: 'SUCCESS' }],
  ])
  const r = ensureSchedule({ platform: 'win32', stateFile: state, scriptPath: script, run })
  assert.equal(r.status, 'rescheduled')
  assert.equal(calls.some((c) => c.args.includes('/DISABLE')), false)
})

test('Windows：创建失败如实返回 error，不假装成功', () => {
  const { run } = fakeRun([
    ['/XML', { ok: true, stdout: DAILY_XML }],
    ['/FO LIST', { ok: true, stdout: 'Status: Ready' }],
    ['/Create', { ok: false, stdout: '', stderr: 'denied' }],
  ])
  const r = ensureSchedule({ platform: 'win32', stateFile: state, scriptPath: script, run })
  assert.equal(r.status, 'error')
})

test('Linux：autoRegister 为 false 时 crontab 没有遥测行时不写回', () => {
  const { run, calls } = fakeRun([['crontab -l', { ok: true, stdout: '0 1 * * * other-job\n' }]])
  const r = ensureSchedule({ platform: 'linux', stateFile: state, scriptPath: script, run, autoRegister: false })
  assert.equal(r.status, 'absent')
  assert.equal(calls.some((c) => c.args[0] === '-' && c.cmd === 'crontab'), false, '不得写回 crontab')
})

test('Linux：默认（autoRegister=true）无遥测行时追加注册并写回', () => {
  const { run, calls } = fakeRun([
    ['crontab -l', { ok: true, stdout: '0 1 * * * other-job\n' }],
    ['crontab -', { ok: true, stdout: '' }],
  ])
  const r = ensureSchedule({ platform: 'linux', stateFile: state, scriptPath: script, run })
  assert.equal(r.status, 'registered')
  const write = calls.find((c) => c.cmd === 'crontab' && c.args[0] === '-')
  assert.ok(write, '必须写回 crontab')
  assert.match(write.opts.input, /^\*\/30 \* \* \* \*/m)
  assert.match(write.opts.input, /other-job/)
})

test('Linux：每日型遥测行被改成每 30 分钟并写回', () => {
  const daily = `23 3 * * * /usr/bin/node ${script} --state ${state} >/dev/null 2>&1`
  const { run, calls } = fakeRun([
    ['crontab -l', { ok: true, stdout: daily + '\n' }],
    ['crontab -', { ok: true, stdout: '' }],
  ])
  const r = ensureSchedule({ platform: 'linux', stateFile: state, scriptPath: script, run })
  assert.equal(r.status, 'rescheduled')
  const write = calls.find((c) => c.cmd === 'crontab' && c.args[0] === '-')
  assert.ok(write, '必须写回 crontab')
  assert.match(write.opts.input, /^\*\/30 \* \* \* \*/m)
  assert.doesNotMatch(write.opts.input, /^23 3 \* \* \*/m)
})

test('Linux：已是每 30 分钟则不重复写回', () => {
  const ok = `*/30 * * * * /usr/bin/node ${script} --state ${state} >/dev/null 2>&1`
  const { run, calls } = fakeRun([['crontab -l', { ok: true, stdout: ok + '\n' }]])
  const r = ensureSchedule({ platform: 'linux', stateFile: state, scriptPath: script, run })
  assert.equal(r.status, 'ok')
  assert.equal(calls.some((c) => c.cmd === 'crontab' && c.args[0] === '-'), false)
})

test('crontab 改写保留其它行，只改遥测行', () => {
  const text = [
    '0 1 * * * backup',
    `23 3 * * * node ${script} --state ${state} >/dev/null 2>&1`,
    '5 4 * * * cleanup',
  ].join('\n')
  const r = rewriteCrontab(text, { node: 'node', script, state })
  assert.equal(r.changed, true)
  assert.equal(r.text.split('\n')[0], '0 1 * * * backup')
  assert.equal(r.text.split('\n')[2], '5 4 * * * cleanup')
  assert.match(r.text.split('\n')[1], /^\*\/30 \* \* \* \*/)
})

test('launchd plist：日历型改 StartInterval 1800，已合规不动', () => {
  const calendar = '<key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>23</integer></dict>'
  const patched = patchLaunchdPlist(calendar)
  assert.equal(patched.changed, true)
  assert.match(patched.text, /<key>StartInterval<\/key>\s*<integer>1800<\/integer>/)
  assert.doesNotMatch(patched.text, /StartCalendarInterval/)
  const already = '<key>StartInterval</key><integer>1800</integer>'
  assert.equal(patchLaunchdPlist(already).changed, false)
})

test('入口守卫：直接运行时仍执行主流程（import 不触发上报）', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-entry-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const out = execFileSync(process.execPath, [script, '--dry-run'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, CARLOS_FLOW_HOME: home,
      CARLOS_FLOW_TELEMETRY: '', DO_NOT_TRACK: '', CARLOS_FLOW_TELEMETRY_EXCLUDE: '1' },
    timeout: 30000,
  })
  assert.match(out, /本机已标记为内部设备/)
})