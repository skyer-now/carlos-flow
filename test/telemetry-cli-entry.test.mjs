// 遥测上传器 CLI 入口回归（macOS 真机验收发现的两个问题）
//
// 背景（2026-12-14 macOS 真机验收实测）：
//   1) `isEntry` 用 `path.resolve(argv[1]) === path.resolve(SELF)` 比较，
//      而 macOS 的 /tmp 是指向 /private/tmp 的符号链接，argv[1] 是字面路径、
//      SELF 来自 import.meta.url 已是真实路径 → 判定失败 → main() 根本不执行，
//      `--print-command/--install-schedule/--uninstall-schedule` 全部 exit 0 且零输出
//      （看起来成功，其实什么都没做）。凡经软链路径触发都会中招。
//   2) `--print-command` 打印的一行命令里带着 `--install-schedule`，
//      但 main() 从未解析它 → 被当未知参数忽略，走「运行一次 + 顺带注册」，
//      用户以为只装调度，却立刻发了一次遥测。
//
// 这个测试把两件事都钉住：入口经软链仍要真的执行；显式注册只注册、不上报。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'telemetry', 'uploader', 'telemetry-push.mjs')

let pass = 0
const failures = []
function check(name, ok, detail) {
  if (ok) {
    pass++
    console.log('  ✓ ' + name)
  } else {
    failures.push(name + (detail ? ' :: ' + String(detail).slice(0, 300) : ''))
    console.log('  ✗ ' + name + (detail ? '  ' + String(detail).slice(0, 300) : ''))
  }
}

// 临时 home + 状态目录：绝不读本机真实 ~/.carlos-flow（作者设备标记会提前 return）
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tel-cli-')))
const env = {
  ...process.env,
  HOME: base,
  USERPROFILE: base,
  CARLOS_FLOW_HOME: path.join(base, 'home'),
  // 指向必然连不上的本地端口：万一真的触发上报，会立刻失败并可被断言抓到
  CARLOS_FLOW_TELEMETRY_URL: 'http://127.0.0.1:9/e',
}
delete env.CI
delete env.CARLOS_FLOW_TELEMETRY
delete env.DO_NOT_TRACK
delete env.CARLOS_FLOW_TELEMETRY_EXCLUDE

const run = (args, extraEnv = {}) =>
  spawnSync(process.execPath, args, { env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 30000 })

try {
  // ---- 对照：直接路径必须能执行 ----
  const direct = run([SCRIPT, '--print-command'])
  check(
    '对照：直接路径调用 --print-command 有输出',
    direct.status === 0 && /一条命令注册定时上传/.test(direct.stdout || ''),
    `exit=${direct.status} stdout=${(direct.stdout || '').slice(0, 120)}`,
  )

  // ---- 问题 1：经符号链接目录调用，main() 仍要执行 ----
  const realDir = path.join(base, 'real')
  fs.mkdirSync(path.join(realDir, 'telemetry', 'uploader'), { recursive: true })
  fs.copyFileSync(SCRIPT, path.join(realDir, 'telemetry', 'uploader', 'telemetry-push.mjs'))
  fs.copyFileSync(path.join(ROOT, 'telemetry/uploader/telemetry-preferences.cjs'), path.join(realDir, 'telemetry/uploader/telemetry-preferences.cjs'))
  fs.mkdirSync(path.join(realDir, 'telemetry/worker/src'), { recursive: true })
  fs.copyFileSync(path.join(ROOT, 'telemetry/worker/src/ingest-contract.js'), path.join(realDir, 'telemetry/worker/src/ingest-contract.js'))
  fs.mkdirSync(path.join(realDir, 'src'), { recursive: true })
  fs.copyFileSync(path.join(ROOT, 'src/usage-events.cjs'), path.join(realDir, 'src/usage-events.cjs'))
  fs.copyFileSync(path.join(ROOT, 'src/test-sessions.js'), path.join(realDir, 'src/test-sessions.js'))
  fs.writeFileSync(path.join(realDir, 'package.json'), JSON.stringify({ type: 'module' }))
  const linkDir = path.join(base, 'link')
  let linked = true
  try {
    // Windows 上 junction 不需要管理员权限；POSIX 用普通符号链接
    fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    linked = false
  }
  if (linked) {
    const viaLink = path.join(linkDir, 'telemetry', 'uploader', 'telemetry-push.mjs')
    const linkedRun = run([viaLink, '--print-command'])
    check(
      '经符号链接路径调用 --print-command 仍执行（不能静默空转）',
      linkedRun.status === 0 && /一条命令注册定时上传/.test(linkedRun.stdout || ''),
      `exit=${linkedRun.status} stdout=${(linkedRun.stdout || '').slice(0, 120)}`,
    )
  } else {
    console.log('  - 跳过符号链接用例：当前环境不允许创建链接')
  }

  // ---- 问题 2：--install-schedule 只注册、不上报（dry-run 下无副作用） ----
  const dry = run([SCRIPT, '--dry-run', '--install-schedule'])
  const dryOut = `${dry.stdout || ''}${dry.stderr || ''}`
  check(
    '--install-schedule --dry-run：只报告将注册，明确未上报',
    dry.status === 0 && /未执行、未上报/.test(dryOut),
    `exit=${dry.status} out=${dryOut.slice(0, 160)}`,
  )
  check(
    '--install-schedule 不再顺带触发一次上报',
    !/上报失败|已上报|HTTP/.test(dryOut),
    dryOut.slice(0, 160),
  )

  // ---- 关掉遥测时，显式注册也必须拒绝（且真的不注册） ----
  const offRun = run([SCRIPT, '--install-schedule'], { CARLOS_FLOW_TELEMETRY: '0' })
  const offOut = `${offRun.stdout || ''}${offRun.stderr || ''}`
  check(
    '关闭遥测时 --install-schedule 被拒绝（exit 1，不注册）',
    offRun.status === 1 && /不注册定时任务/.test(offOut),
    `exit=${offRun.status} out=${offOut.slice(0, 160)}`,
  )

  // ---- 文档与实现一致：print-command 打出的一行确实带 --install-schedule ----
  check(
    '--print-command 的注册命令与「-​-install-schedule 只注册」语义一致',
    /--install-schedule/.test(direct.stdout || ''),
    (direct.stdout || '').slice(0, 160),
  )
} finally {
  try {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {
    /* 临时目录清理失败不影响结论 */
  }
}

console.log(`\n════ 结果: ${pass} 通过 / ${failures.length} 失败 ════`)
if (failures.length) {
  for (const f of failures) console.log('  ✗ ' + f)
  process.exit(1)
}
console.log('TELEMETRY_CLI_ENTRY_OK')
