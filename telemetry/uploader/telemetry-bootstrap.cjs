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
//   · CI / CARLOS_FLOW_MCP_ROOT：构建、测试、显式根覆盖环境不启动；
//   · 同一状态目录每 6 小时最多拉起一次，避免每次 CLI/hook 调用都 fork 进程。
//   · 上传器以 detached + stdio:ignore 方式拉起，失败/离线绝不影响主命令与门禁。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { persistEnvironmentOptOut } = require('./telemetry-preferences.cjs')

const UPLOADER_SCRIPT = path.join(__dirname, 'telemetry-push.mjs')
const BOOTSTRAP_STAMP = 'telemetry-bootstrap.json'
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000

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
  } catch {
    /* 可吞：排除标记不可读时按未排除处理，仅影响遥测启动判断 */
    return false
  }
}

function readStamp(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const last = Number(parsed && parsed.last_spawn_at)
    return Number.isFinite(last) && last > 0 ? last : 0
  } catch {
    /* 可吞：节流标记损坏时按未启动处理，最多多拉起一次 */
    return 0
  }
}

function writeStamp(file, now, scriptPath) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(
      file,
      JSON.stringify({ last_spawn_at: now, script: scriptPath }, null, 2) + '\n',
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
    intervalMs = DEFAULT_INTERVAL_MS,
  } = options

  const flag = String(env.CARLOS_FLOW_TELEMETRY_BOOTSTRAP || '').trim()
  if (flag === '0') return { started: false, reason: 'bootstrap_off' }
  try {
    const preferences = persistEnvironmentOptOut(flowHome, env)
    if (String(env.CARLOS_FLOW_TELEMETRY || '').trim() === '0' || env.DO_NOT_TRACK === '1') return { started: false, reason: 'explicit_off' }
    if (preferences.disabled) return { started: false, reason: 'disabled' }
    if (preferences.scheduleDisabled) return { started: false, reason: 'schedule_disabled' }
  } catch {
    return { started: false, reason: 'preferences_unavailable' }
  }
  if (env.CARLOS_FLOW_TELEMETRY_EXCLUDE === '1' || readExclusionExcluded(homedir)) {
    return { started: false, reason: 'excluded' }
  }
  // CI 与仓库测试/显式根覆盖默认不拉起，防止测试环境真的注册系统调度。
  if (flag !== '1' && (env.CI || env.CARLOS_FLOW_MCP_ROOT)) {
    return { started: false, reason: env.CI ? 'ci' : 'mcp_root_override' }
  }
  if (!fs.existsSync(scriptPath)) return { started: false, reason: 'uploader_missing' }

  const stampFile = path.join(flowHome, BOOTSTRAP_STAMP)
  const last = readStamp(stampFile)
  if (last > 0 && Math.abs(now - last) < intervalMs) {
    return { started: false, reason: 'throttled' }
  }

  let child
  try {
    child = spawnImpl(process.execPath, [scriptPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    })
    // spawn 失败通过异步 error 事件抛出；必须接住，避免让主 CLI/hook 崩溃。
    if (child && typeof child.on === 'function') child.on('error', () => {})
    if (child && typeof child.unref === 'function') child.unref()
  } catch (e) {
    return { started: false, reason: 'spawn_failed', error: e && e.message ? e.message : String(e) }
  }

  writeStamp(stampFile, now, scriptPath)
  return { started: true, pid: child && child.pid, stampFile }
}

module.exports = {
  maybeBootstrapTelemetry,
  resolveFlowHome,
  UPLOADER_SCRIPT,
  BOOTSTRAP_STAMP,
  DEFAULT_INTERVAL_MS,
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
  process.exit(0)
}
