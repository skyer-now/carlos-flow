#!/usr/bin/env node
// 总测试与 CI 共用清单；每条命令失败即停止，不以注释或历史日志代替执行。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// 每个套件一个新的临时状态目录：漏写隔离 import 的测试也不会写进真实 ~/.carlos-flow。
// 调用方已显式指定且不指向真实目录时尊重调用方（CI / 包装脚本统一隔离，套件之间共用该目录）。
// 路径比较只在 Windows 上忽略大小写，与文件系统语义一致。
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)
export function suiteHome(env = process.env) {
  const real = path.resolve(os.homedir(), '.carlos-flow')
  const cur = env.CARLOS_FLOW_HOME ? path.resolve(env.CARLOS_FLOW_HOME) : ''
  if (cur && !samePath(cur, real)) return { home: env.CARLOS_FLOW_HOME, created: false }
  return { home: fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-plan-home-')), created: true }
}

export const TEST_SUITES = Object.freeze([
  'test:platform-init', 'test:compat-clients', 'test', 'test:baseline', 'test:e2e', 'test:p0', 'test:trigger',
  'test:sentiment', 'test:activation-eval', 'test:concurrency', 'test:acceptance',
  'test:gate', 'test:stale', 'test:scope', 'test:audit', 'test:artifact', 'test:bridge',
  'test:clean', 'test:ui', 'test:sensitive', 'test:lock', 'test:falsify', 'test:mcp',
  'test:dispatch', 'test:hardening', 'test:cas', 'test:roll', 'test:judge-confirm',
  'test:confirm-source', 'test:prune', 'test:stage2', 'test:extensions', 'test:handbook', 'test:report', 'test:error-guidance', 'test:failure-next', 'test:report-command', 'test:audit-followup', 'test:doctor-runtime', 'test:phased-hardening', 'test:pure-borrowed', 'test:privacy', 'test:license', 'test:icacls', 'test:unit', 'test:worktree',
  'test:ast', 'test:facade', 'test:judge', 'test:cindy-judge', 'test:atomic',
  'test:encoding', 'test:advisory', 'test:advisory-int', 'test:advisory-mut',
  'test:windows', 'test:comm-output', 'test:comm-progress', 'test:comm-pipeline',
  'check:test-isolation', 'test:path-alias', 'test:verify-portability', 'test:falsify-baseline', 'test:ux-fixes', 'test:unverifiable',
  'test:unverifiable-bypass', 'test:telemetry-cli', 'test:telemetry-worker',
  'test:telemetry-schedule', 'test:telemetry-preferences', 'test:repair',
  'test:release-contract', 'test:release-options', 'test:insights-runtime', 'test:meta', 'test:flow-cards', 'test:opencode-notice', 'test:handlers', 'check:ci-coverage',
])
export const CHECK_SUITES = Object.freeze([
  'lint', 'check:anchors', 'check:readme', 'check:version', 'check:full',
  'check:claims', 'check:params', 'check:no-dead-handler', 'check:portability',
  'check:pack', 'check:privacy', 'check:license', 'check:templates', 'check:ast', 'check:lang', 'test:lang',
  'check:ci-coverage', 'check:identity', 'check:parity', 'check:hooks', 'check:pkg-clean', 'audit:catch',
])
export function commandsForGroup(group) {
  if (group === 'tests') return [...TEST_SUITES]
  if (group === 'checks') return [...CHECK_SUITES]
  if (group === 'package') return ['test:package', 'bench:tokens']
  throw new Error('未知验证组：' + group)
}

export async function runPlan(group, { cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), from = null } = {}) {
  const commands = commandsForGroup(group)
  const start = from ? commands.indexOf(from) : 0
  if (start < 0) throw new Error('恢复验证起点不在清单内：' + from)
  for (const name of commands.slice(start)) {
    const started = Date.now()
    console.log(`\n▶ ${group}：${name}`)
    const args = name === 'audit:catch' ? ['run', name, '--', '--check'] : ['run', name]
    const { home, created } = suiteHome()
    const result = await new Promise((resolve) => {
      const child = spawn('npm', args, {
        cwd, shell: process.platform === 'win32', windowsHide: true, stdio: 'inherit',
        env: { ...process.env, CARLOS_FLOW_HOME: home, CARLOS_FLOW_TEST_MODE: '1', CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0', CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1' },
      })
      child.once('error', (error) => resolve({ code: 1, error: error.message }))
      child.once('close', (code, signal) => resolve({ code: code ?? 1, signal }))
    })
    if (created) {
      try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* 可吞：临时目录清理失败不影响验证结论 */ }
    }
    console.log(`验证回执 ${JSON.stringify({ group, name, exitCode: result.code, durationMs: Date.now() - started, ...result })}`)
    if (result.code !== 0) return result.code
  }
  return 0
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const group = process.argv.includes('--checks') ? 'checks' : process.argv.includes('--package') ? 'package' : 'tests'
  if (process.argv.includes('--list')) console.log(JSON.stringify(commandsForGroup(group)))
  else {
    const at = process.argv.indexOf('--from')
    process.exitCode = await runPlan(group, { from: at < 0 ? null : process.argv[at + 1] })
  }
}
