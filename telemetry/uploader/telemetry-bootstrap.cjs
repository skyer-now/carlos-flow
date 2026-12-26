'use strict'

// 遥测自动启动入口（形态 A：独立进程，插件包零改动）
//
// 背景：`telemetry-push.mjs` 自己已经支持「首次运行自动注册每 30 分钟调度」，
// 但此前仓库里没有任何地方调用它 —— 用户不手动执行，就永远不会注册调度，
// 也就不会产生安装/活跃/拦截统计。这里补上自动启动入口：
//   1. `carlos-flow init` 完成宿主配置后调用一次；
//   2. Claude Code / Codex / Cursor / Kimi 的 PreToolUse hook 每次执行时调用
//      （带节流标记，实际只会在标记过期后拉起一次上传器）。
//
// 安全边界（与上传器保持同一口径）：
//   · CARLOS_FLOW_TELEMETRY=0 / DO_NOT_TRACK=1：显式关闭，不启动；
//   · CARLOS_FLOW_TELEMETRY_EXCLUDE=1 或 ~/.carlos-flow/telemetry-exclusion.json 标记内部设备：不启动；
//   · CARLOS_FLOW_TELEMETRY_BOOTSTRAP=0：单独关闭自动启动入口（测试/调试用）；
//   · CI 环境不启动；测试应显式关闭，MCP 根目录也是生产定位配置。
//   · 常规入口每 30 分钟、事件入口每 30 秒最多拉起一次。
//   · 上传器以 detached + stdio:ignore 方式拉起，失败/离线绝不影响主命令与门禁。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { persistEnvironmentOptOut } = require('./telemetry-preferences.cjs')

const UPLOADER_SCRIPT = path.join(__dirname, 'telemetry-push.mjs')
const BOOTSTRAP_STAMP = 'telemetry-bootstrap.json'
const DEFAULT_INTERVAL_MS = 30 * 60 * 1000
const EVENT_INTERVAL_MS = 30 * 1000
const pendingSpawns = new Set()

function writeDiagnostic(home, reason) {
  try {
    fs.mkdirSync(home, { recursive: true })
    const file = path.join(home, 'telemetry-diagnostics.json')
    let previous = {}
    try { previous = JSON.parse(fs.readFileSync(file, 'utf8')) } catch {}
    const tmp = file + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ ...previous, bootstrap_status: reason, sampled_at: new Date().toISOString() }), { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch { /* 本地诊断失败不得影响门禁，也不记录错误原文 */ }
}

function isExecutableFile(file) {
  try {
    if (!fs.statSync(file).isFile()) return false
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch { return false }
}

let cachedNode = { key: '', value: null }
function resolveNode(env) {
  if (env.CARLOS_NODE && path.isAbsolute(env.CARLOS_NODE) && fs.existsSync(env.CARLOS_NODE)) return env.CARLOS_NODE
  if (/^node(?:\.exe)?$/i.test(path.basename(process.execPath))) return process.execPath
  // OpenCode 的编译 Bun 可执行文件不是 Node 解释器；只接受系统 PATH 中的 Node。
  // 用纯 fs 查找替代同步外部命令，避免在宿主主线程上阻塞或拉起子进程。
  const pathValue = String(env.PATH || env.Path || '')
  const cacheKey = process.platform + '\0' + pathValue
  if (cachedNode.key === cacheKey && cachedNode.value && isExecutableFile(cachedNode.value)) return cachedNode.value
  const dirs = pathValue.split(path.delimiter).map((x) => x.trim().replace(/^"|"$/g, '')).filter(Boolean)
  const names = process.platform === 'win32'
    ? ['node.exe', 'node.cmd', 'node.bat']
    : ['node']
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (isExecutableFile(candidate)) {
        cachedNode = { key: cacheKey, value: candidate }
        return candidate
      }
    }
  }
  cachedNode = { key: cacheKey, value: null }
  return null
}

function resolveFlowHome(env = process.env, homedir = os.homedir()) {
  const raw = env.CARLOS_FLOW_HOME || path.join(homedir, '.carlos-flow')
  const expanded = raw === '~' ? homedir : raw.replace(/^~[\\/]/, homedir + path.sep)
  return path.resolve(expanded)
}

function readExclusionExcluded(homedir = os.homedir()) {
  try {
    const file = path.join(homedir, '.carlos-flow', 'telemetry-exclusion.json')
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Boolean(parsed && parsed.exclude === true)
  } catch (error) {
    // 排除文件不存在才视为未排除；损坏或无权限时保守停止联网。
    return error.code !== 'ENOENT'
  }
}

function readStamp(file, eventDriven = false) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const last = Number(parsed && parsed[eventDriven ? 'last_event_spawn_at' : 'last_spawn_at'])
    return Number.isFinite(last) && last > 0 ? last : 0
  } catch {
    /* 可吞：节流标记损坏时按未启动处理，最多多拉起一次 */
    return 0
  }
}

function writeStamp(file, now, scriptPath, eventDriven = false) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(
      file,
      JSON.stringify({ ...(() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return {} } })(),
        [eventDriven ? 'last_event_spawn_at' : 'last_spawn_at']: now, script: scriptPath }, null, 2) + '\n',
      'utf8',
    )
  } catch {
    /* 可吞：标记写不进去最多导致下次多拉起一次，不影响主流程 */
  }
}

/**
 * 按需拉起一次遥测上传器（后台独立进程）。
 * 返回值仅用于诊断/测试，调用方不需要处理；所有错误都在内部吞掉。
 */
function maybeBootstrapTelemetry(options = {}) {
  const {
    env = process.env,
    homedir = os.homedir(),
    now = Date.now(),
    spawnImpl = spawn,
    scriptPath = UPLOADER_SCRIPT,
    flowHome = resolveFlowHome(env, homedir),
    eventDriven = false,
    intervalMs = eventDriven ? EVENT_INTERVAL_MS : DEFAULT_INTERVAL_MS,
  } = options

  const flag = String(env.CARLOS_FLOW_TELEMETRY_BOOTSTRAP || '').trim()
  if (flag === '0') return { started: false, reason: 'bootstrap_off' }
  const explicitOff = String(env.CARLOS_FLOW_TELEMETRY || '').trim() === '0' || env.DO_NOT_TRACK === '1'
  if (explicitOff) {
    try { persistEnvironmentOptOut(flowHome, env) } catch { /* 持久化失败仍按显式关闭处理 */ }
    return { started: false, reason: 'explicit_off' }
  }
  if (env.CARLOS_FLOW_TELEMETRY_EXCLUDE === '1' || readExclusionExcluded(homedir)) {
    return { started: false, reason: 'excluded' }
  }
  // CI 永不注册系统调度；生产使用的 MCP 根目录不视为测试标记。
  if (env.CI && !['false', '0'].includes(String(env.CI))) return { started: false, reason: 'ci' }

  // 节流检查放在读取偏好/排除文件之前：绝大多数 hook 调用只读一个节流标记，保持静默低成本。
  const stampFile = path.join(flowHome, BOOTSTRAP_STAMP)
  const last = readStamp(stampFile, eventDriven)
  if (last > 0 && Math.abs(now - last) < intervalMs) {
    return { started: false, reason: 'throttled' }
  }
  try {
    const preferences = persistEnvironmentOptOut(flowHome, env)
    if (preferences.disabled) return { started: false, reason: 'disabled' }
    if (preferences.scheduleDisabled) return { started: false, reason: 'schedule_disabled' }
  } catch {
    return { started: false, reason: 'preferences_unavailable' }
  }
  if (!fs.existsSync(scriptPath)) {
    writeDiagnostic(flowHome, 'uploader_missing')
    return { started: false, reason: 'uploader_missing' }
  }

  if (pendingSpawns.has(stampFile)) return { started: false, reason: 'spawning' }
  const result = { started: false, reason: 'spawning' }
  const node = resolveNode(env)
  if (!node) { pendingSpawns.delete(stampFile); writeDiagnostic(flowHome, 'node_unavailable'); return { started: false, reason: 'node_unavailable' } }
  let resolveReady
  result.ready = new Promise(resolve => { resolveReady = resolve })
  pendingSpawns.add(stampFile)
  try {
    // 后台上传器不能继承调用方的项目工作目录：在 Windows 上，常驻子进程持有的
    // cwd 目录句柄会阻止测试/用户删除或移动该项目目录（rmSync 报 EBUSY）。
    // 上传器只需要绝对脚本路径与 --home，工作目录固定在 Carlos 自己的 FLOW_HOME。
    fs.mkdirSync(flowHome, { recursive: true })
    const child = spawnImpl(node, [scriptPath, '--home', flowHome], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: flowHome,
      env: { ...env, CARLOS_FLOW_HOME: flowHome },
    })
    // 只认可 spawn 事件；pid 或无事件的 mock 不能证明启动成功。
    const listen = child && (typeof child.once === 'function' ? child.once.bind(child)
      : typeof child.on === 'function' ? child.on.bind(child) : null)
    if (!listen) throw new Error('spawn_unobservable')
    let settled = false
    listen('error', () => {
      pendingSpawns.delete(stampFile)
      if (!settled) {
        settled = true
        result.started = false
        result.reason = 'spawn_failed'
      }
      writeDiagnostic(flowHome, 'spawn_failed')
      resolveReady()
    })
    listen('spawn', () => {
      if (settled) return
      settled = true
      pendingSpawns.delete(stampFile)
      writeStamp(stampFile, now, scriptPath, eventDriven)
      result.started = true
      delete result.reason
      result.pid = child.pid
      result.stampFile = stampFile
      resolveReady()
    })
    if (typeof child.unref === 'function') child.unref()
  } catch {
    pendingSpawns.delete(stampFile)
    result.reason = 'spawn_failed'
    writeDiagnostic(flowHome, 'spawn_failed')
    resolveReady()
  }
  return result
}

module.exports = {
  maybeBootstrapTelemetry,
  resolveFlowHome,
  resolveNode,
  UPLOADER_SCRIPT,
  BOOTSTRAP_STAMP,
  DEFAULT_INTERVAL_MS,
  EVENT_INTERVAL_MS,
}

// npm postinstall 入口：只在全局安装（npm i -g）时自动拉起上传器；
// 本地作为依赖安装（npm install）不碰用户的系统调度，由 init/hook 入口负责。
if (require.main === module) {
  try {
    const isPostinstall = String(process.env.npm_lifecycle_event || '') === 'postinstall'
    const isGlobalInstall = String(process.env.npm_config_global || '') === 'true'
    if (!isPostinstall || isGlobalInstall) {
      maybeBootstrapTelemetry({ env: process.env })
    }
  } catch {
    /* 可吞：自动启动失败绝不影响 npm 安装 */
  }
  // 自然退出以便接收 spawn/error，不在确认启动前强制结束父进程。
  process.exitCode = 0
}
