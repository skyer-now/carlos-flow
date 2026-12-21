// 宿主原生 /carlos-report 命令安装、幂等、用户文件保护、doctor 与卸载。
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const cli = resolve('client/carlos.js')
const repoRoot = resolve('.')
const TMP_BASE = realpathSync(tmpdir())
const fixtures = []
afterEach(() => { for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = mkdtempSync(join(TMP_BASE, 'carlos-report-command-'))
  fixtures.push(root)
  const home = join(root, 'home')
  mkdirSync(home)
  const env = {
    ...process.env,
    CARLOS_FLOW_MCP_ROOT: repoRoot,
    CARLOS_INIT_TARGET: '',
    CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0',
    CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1',
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData'),
    CARLOS_FLOW_HOME: join(home, '.carlos-flow'),
  }
  const run = (command, ...args) => spawnSync(process.execPath, [cli, command, ...args], {
    cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 15000,
  })
  return { root, home, env, run }
}

const claudeCommand = (home) => join(home, '.claude', 'commands', 'carlos-report.md')
const opencodeCommand = (home) => join(home, '.config', 'opencode', 'command', 'carlos-report.md')

test('claude-code init 安装 /carlos-report 命令、内容可执行规则与幂等', () => {
  const f = fixture()
  const first = f.run('init', '--target', 'claude-code')
  assert.equal(first.status, 0, first.stderr)
  const out1 = JSON.parse(first.stdout)
  assert.equal(out1.command, claudeCommand(f.home))
  assert.equal(out1.command_status, 'created')
  const text = readFileSync(claudeCommand(f.home), 'utf8')
  assert.ok(text.includes('<!-- carlos-flow-managed:carlos-report -->'))
  assert.ok(text.includes('carlos_manage'))
  assert.ok(text.includes('action: "report"'))
  assert.ok(text.includes('summary_lines'))
  assert.ok(text.includes('$ARGUMENTS'))
  const bytes = readFileSync(claudeCommand(f.home))
  const second = f.run('init', '--target', 'claude-code')
  assert.equal(second.status, 0, second.stderr)
  const out2 = JSON.parse(second.stdout)
  assert.equal(out2.command_status, 'unchanged')
  assert.deepEqual(readFileSync(claudeCommand(f.home)), bytes, '二次安装字节幂等')
})

test('opencode init 安装 command/carlos-report.md 并保持幂等', () => {
  const f = fixture()
  const first = f.run('init', '--target', 'opencode')
  assert.equal(first.status, 0, first.stderr)
  const out1 = JSON.parse(first.stdout)
  assert.equal(out1.command, opencodeCommand(f.home))
  assert.equal(out1.command_status, 'created')
  const text = readFileSync(opencodeCommand(f.home), 'utf8')
  assert.ok(text.includes('<!-- carlos-flow-managed:carlos-report -->'))
  assert.ok(text.includes('action: "report"'))
  const bytes = readFileSync(opencodeCommand(f.home))
  const second = f.run('init', '--target', 'opencode')
  assert.equal(second.status, 0, second.stderr)
  assert.equal(JSON.parse(second.stdout).command_status, 'unchanged')
  assert.deepEqual(readFileSync(opencodeCommand(f.home)), bytes)
})

test('同名用户自有命令文件不覆盖（Claude Code / OpenCode）', () => {
  for (const target of ['claude-code', 'opencode']) {
    const f = fixture()
    const file = target === 'claude-code' ? claudeCommand(f.home) : opencodeCommand(f.home)
    mkdirSync(resolve(file, '..'), { recursive: true })
    writeFileSync(file, '用户自己的同名命令，不得覆盖\n')
    const r = f.run('init', '--target', target)
    assert.equal(r.status, 0, r.stderr)
    const out = JSON.parse(r.stdout)
    assert.equal(out.command_status, 'skipped_existing')
    assert.equal(out.command_changed, false)
    assert.equal(readFileSync(file, 'utf8'), '用户自己的同名命令，不得覆盖\n')
  }
})

test('doctor 只读报告命令文件存在/托管状态', () => {
  const f = fixture()
  assert.equal(f.run('init', '--target', 'claude-code').status, 0)
  assert.equal(f.run('init', '--target', 'opencode').status, 0)
  const r = f.run('doctor', '--json')
  assert.equal(r.status, 0, r.stderr)
  const report = JSON.parse(r.stdout)
  for (const host of ['claude_code', 'opencode']) {
    const info = report.hosts[host].commands.carlos_report
    assert.equal(info.present, true, host)
    assert.equal(info.managed, true, host)
    assert.equal(info.safe, true, host)
  }
  const g = fixture()
  const before = JSON.parse(g.run('doctor', '--json').stdout)
  assert.equal(before.hosts.claude_code.commands.carlos_report.present, false)
  assert.equal(before.hosts.opencode.commands.carlos_report.present, false)
})

test('uninstall --commands 仅删除 Carlos 托管文件，不删宿主配置也不删用户文件', () => {
  const f = fixture()
  assert.equal(f.run('init', '--target', 'claude-code').status, 0)
  assert.equal(f.run('init', '--target', 'opencode').status, 0)
  const r1 = f.run('uninstall', '--commands', '--target', 'claude-code')
  assert.equal(r1.status, 0, r1.stderr)
  const out1 = JSON.parse(r1.stdout)
  assert.equal(out1.removed.length, 1)
  assert.equal(existsSync(claudeCommand(f.home)), false)
  assert.equal(existsSync(opencodeCommand(f.home)), true, '指定目标不得删除另一宿主命令')
  assert.equal(existsSync(join(f.home, '.claude', 'settings.json')), true, '不得删除宿主配置')
  assert.equal(existsSync(join(f.home, '.config', 'opencode', 'opencode.json')), true)

  // 用户自有文件绝不删除，并如实列为 skipped user_owned
  writeFileSync(opencodeCommand(f.home), '用户自己写的命令\n')
  const r2 = f.run('uninstall', '--commands', '--target', 'opencode')
  assert.equal(r2.status, 0, r2.stderr)
  const out2 = JSON.parse(r2.stdout)
  assert.equal(out2.removed.length, 0)
  assert.equal(out2.skipped.length, 1)
  assert.equal(out2.skipped[0].reason, 'user_owned')
  assert.equal(readFileSync(opencodeCommand(f.home), 'utf8'), '用户自己写的命令\n')

  // 缺少 --commands 拒绝，避免误以为完整卸载
  const bad = f.run('uninstall')
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /uninstall --commands/)
  assert.equal(existsSync(join(f.home, '.carlos-flow', 'bridge-token')), false, '卸载不得初始化 bridge token')
})
