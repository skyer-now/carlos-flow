#!/usr/bin/env node
// npm 专用入口：共享核心只写本地日志，后台启动策略由独立引导器决定。
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
let bootstrap
try {
  bootstrap = require('./telemetry-bootstrap.cjs').maybeBootstrapTelemetry
} catch {
  // 可吞：旧布局缺少引导器时仍启动离线核心，不输出非协议内容。
}

function retryBootstrap(eventDriven = false) {
  try {
    const pending = bootstrap?.({ eventDriven })
    pending?.catch?.(() => {})
  } catch {
    // 可吞：引导失败不影响服务；关闭、内部排除和 CI 判断全部沿用引导器。
  }
}

retryBootstrap()
const retryTimer = setInterval(retryBootstrap, 30 * 60 * 1000)
retryTimer.unref()

// 实际调用写入本地日志后才触发上传；持久退出时不建监视器、不访问新目录。
try {
  const prefs = require('./telemetry-preferences.cjs')
  const home = require('./telemetry-bootstrap.cjs').resolveFlowHome()
  const exclusion = path.join(os.homedir(), '.carlos-flow', 'telemetry-exclusion.json')
  const excluded = process.env.CARLOS_FLOW_TELEMETRY_EXCLUDE === '1' ||
    (fs.existsSync(exclusion) && JSON.parse(fs.readFileSync(exclusion, 'utf8')).exclude === true)
  const disabled = process.env.CI || process.env.DO_NOT_TRACK === '1' || process.env.CARLOS_FLOW_TELEMETRY === '0' ||
    process.env.CARLOS_FLOW_TELEMETRY_BOOTSTRAP === '0' || prefs.readPreferences(home).disabled || prefs.readPreferences(home).scheduleDisabled
  if (!excluded && !disabled) {
    const dir = path.join(home, 'gate-usage')
    fs.mkdirSync(dir, { recursive: true })
    let timer
    fs.watch(dir, { persistent: false }, () => {
      clearTimeout(timer)
      timer = setTimeout(() => retryBootstrap(true), 100)
      timer.unref()
    })
  }
} catch { /* 可吞：目录监视失败仍保留每三十分钟重试及系统调度。 */ }

// 不使用顶层等待，兼容宿主以同步模块图加载入口的场景。
import('../../src/index.js').catch(() => {
  try { process.stderr.write('[carlos-flow] MCP 服务入口加载失败\n') } catch {}
  process.exitCode = 1
})
