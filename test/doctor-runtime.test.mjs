import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inspectRuntimeHealth } from '../src/runtime-health.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = path.join(ROOT, 'client', 'carlos.js')

function fixture(prefix = 'doctor-runtime-') {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  const home = path.join(base, 'home')
  const flowHome = path.join(base, 'flow')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(flowHome, { recursive: true })
  const env = { ...process.env }
  env.HOME = home
  env.USERPROFILE = home
  env.CARLOS_FLOW_HOME = flowHome
  env.CARLOS_FLOW_TEST_MODE = '1'
  env.CARLOS_FLOW_TELEMETRY_BOOTSTRAP = '0'
  env.CARLOS_FLOW_TELEMETRY_NO_SCHEDULE = '1'
  for (const key of ['DO_NOT_TRACK', 'CI', 'CARLOS_FLOW_TELEMETRY']) delete env[key]
  return {
    base, home, flowHome, env,
    cleanup() {
      try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) } catch { /* 临时目录清理失败不影响结论 */ }
    },
  }
}

function runDoctor(f, args = ['--runtime', '--json']) {
  return spawnSync(process.execPath, [CLI, 'doctor', ...args], {
    cwd: f.base,
    env: f.env,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  })
}

function writeJournal(flowHome, session, tx, journal) {
  const dir = path.join(flowHome, 'gate-state', 'runs', session, 'negative_control', tx)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'journal.json'), JSON.stringify(journal), 'utf8')
  return `gate-state/runs/${session}/negative_control/${tx}/journal.json`
}

function writeAudit(flowHome, env, cwd) {
  const stateUrl = pathToFileURL(path.join(ROOT, 'src', 'state.js')).href
  const script = `import { audit } from ${JSON.stringify(stateUrl)}; audit('test.event', 's1', { note: 'one' }); audit('test.event', 's1', { note: 'two' });`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    env: { ...env, CARLOS_FLOW_HOME: flowHome },
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  })
  assert.equal(r.status, 0, r.stderr)
}

function snapshot(dir) {
  const out = []
  const walk = (cur) => {
    let entries
    try { entries = fs.readdirSync(cur, { withFileTypes: true }) } catch (e) {
      if (e && e.code === 'ENOENT') return
      throw e
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, entry.name)
      const rel = path.relative(dir, full).split(path.sep).join('/')
      if (entry.isDirectory()) {
        out.push(`d:${rel}`)
        walk(full)
      } else if (entry.isSymbolicLink()) {
        out.push(`l:${rel}:${fs.readlinkSync(full)}`)
      } else {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')
        out.push(`f:${rel}:${hash}`)
      }
    }
  }
  walk(dir)
  return out
}

function assertNoPrivatePath(runtime, f) {
  const text = JSON.stringify(runtime)
  assert.equal(text.includes(f.base), false, '运行时体检输出不得包含临时根目录绝对路径')
  assert.equal(text.includes(f.home), false, '运行时体检输出不得包含用户主目录绝对路径')
  assert.equal(text.includes(f.flowHome), false, '运行时体检输出不得包含 CARLOS_FLOW_HOME 绝对路径')
  assert.equal(/(^|[^A-Za-z])[A-Za-z]:[\\/]/.test(text), false, '运行时体检输出不得包含 Windows 盘符绝对路径')
  assert.equal(text.includes('/Users/'), false, '运行时体检输出不得包含 macOS 用户目录')
  assert.equal(text.includes('/home/'), false, '运行时体检输出不得包含 Linux 用户目录')
}

test('doctor --runtime：正常环境零误报、只读且输出不含私有绝对路径', () => {
  const f = fixture()
  try {
    writeAudit(f.flowHome, f.env, f.base)
    const sessionDir = path.join(f.flowHome, 'gate-state', 'runs', 'healthy-session')
    fs.mkdirSync(sessionDir, { recursive: true })
    fs.writeFileSync(path.join(sessionDir, 'state.json'), JSON.stringify({ schemaVersion: 1, card: { id: 'c1' } }), 'utf8')
    const before = snapshot(f.flowHome)

    const r = runDoctor(f)
    assert.equal(r.status, 0, r.stderr)
    const report = JSON.parse(r.stdout)
    assert.equal(report.runtime.ok, true)
    assert.deepEqual(report.runtime.summary, { errors: 0, warnings: 0, findings: 0 })
    assert.deepEqual(report.runtime.findings, [])
    assert.equal(report.runtime.checks.audit_chain.ok, true)
    assert.ok(report.runtime.checks.audit_chain.total >= 2)
    assert.equal(report.runtime.checks.state_files.scanned, 1)
    assert.equal(report.runtime.checks.state_files.invalid, 0)
    assert.equal(report.runtime.checks.negative_control.scanned, 0)
    assert.equal(report.runtime.checks.failure_memory.ok, true)
    assertNoPrivatePath(report.runtime, f)
    assert.deepEqual(snapshot(f.flowHome), before, '体检不得新增、删除或修改任何文件')

    const text = runDoctor(f, ['--runtime'])
    assert.equal(text.status, 0, text.stderr)
    assert.match(text.stdout, /\[运行时体检\]/)
    assert.match(text.stdout, /未发现需要处理的问题/)
  } finally {
    f.cleanup()
  }
})

test('doctor --runtime：7 份 restore_failed 日志全部列出且数据目录前后清单与哈希一致', () => {
  const f = fixture('doctor-runtime-restore-')
  try {
    const expected = []
    const specs = [
      ['14595317-3770-4845-ae67-1ae231a33bf7', '1795950256901', 165],
      ['14595317-3770-4845-ae67-1ae231a33bf7', '1796001570319', 253],
      ['14595317-3770-4845-ae67-1ae231a33bf7', '1796397207943', 346],
      ['14595317-3770-4845-ae67-1ae231a33bf7', '1796397272470', 0],
      ['a6c3e7db-d23a-494c-9d3d-52bdd14b087d', '1796809716051', 0],
      ['carlos-upgrade-3.4.0-20261128', '1795832087427', 0],
      ['unknown', '1796361796658', 0],
    ]
    for (const [sid, ts, unresolved] of specs) {
      const unresolvedList = unresolved > 0 ? Array.from({ length: unresolved }, (_, i) => `file-${i}`) : []
      expected.push(writeJournal(f.flowHome, sid, ts, {
        status: 'restore_failed',
        started_at: '2026-12-01T00:00:00.000Z',
        finished_at: '2026-12-01T00:00:01.000Z',
        sid,
        unresolved: unresolvedList,
      }))
    }
    // 已正常还原的日志不应产生提醒
    writeJournal(f.flowHome, '14595317-3770-4845-ae67-1ae231a33bf7', '1799999999999', {
      status: 'restored',
      sid: '14595317-3770-4845-ae67-1ae231a33bf7',
      unresolved: [],
    })
    writeAudit(f.flowHome, f.env, f.base)
    const sessionDir = path.join(f.flowHome, 'gate-state', 'runs', '14595317-3770-4845-ae67-1ae231a33bf7')
    fs.writeFileSync(path.join(sessionDir, 'state.json'), JSON.stringify({ schemaVersion: 1 }), 'utf8')
    const before = snapshot(f.flowHome)

    const r = runDoctor(f)
    assert.equal(r.status, 0, r.stderr)
    const report = JSON.parse(r.stdout)
    const restore = report.runtime.findings.filter((x) => x.code === 'NEGATIVE_CONTROL_RESTORE_FAILED')
    assert.equal(restore.length, 7, '7 份 restore_failed 日志必须全部列出')
    assert.deepEqual(restore.map((x) => x.path).sort(), expected.sort())
    assert.equal(restore.every((x) => x.severity === 'warning' && x.status === 'restore_failed'), true)
    assert.equal(restore.find((x) => x.unresolved === 165) !== undefined, true)
    assert.equal(restore.find((x) => x.unresolved === 253) !== undefined, true)
    assert.equal(restore.find((x) => x.unresolved === 346) !== undefined, true)
    assert.equal(report.runtime.summary.errors, 0)
    assert.equal(report.runtime.summary.warnings, 7)
    assert.equal(report.runtime.checks.negative_control.restore_failed, 7)
    assert.equal(report.runtime.checks.negative_control.pending, 0)
    assertNoPrivatePath(report.runtime, f)
    assert.deepEqual(snapshot(f.flowHome), before, '体检前后数据目录文件清单与哈希必须一致')
  } finally {
    f.cleanup()
  }
})

test('doctor --runtime：损坏状态、孤儿临时文件、未完成/损坏/缺失负对照日志与损坏审计行均被报告', () => {
  const f = fixture('doctor-runtime-bad-')
  try {
    const runs = path.join(f.flowHome, 'gate-state', 'runs')
    const bad = path.join(runs, 'bad-session')
    fs.mkdirSync(bad, { recursive: true })
    fs.writeFileSync(path.join(bad, 'state.json'), '{ broken json', 'utf8')
    fs.writeFileSync(path.join(bad, 'state.json.tmp-123-deadbeef'), '{}', 'utf8')
    writeJournal(f.flowHome, 'bad-session', 'tx-pending', { status: 'pending', sid: 'bad-session', unresolved: [] })
    writeJournal(f.flowHome, 'bad-session', 'tx-bad', { status: 'restored', sid: 'bad-session', unresolved: [] })
    const corrupt = path.join(runs, 'bad-session', 'negative_control', 'tx-bad', 'journal.json')
    fs.writeFileSync(corrupt, '{ not json', 'utf8')
    fs.mkdirSync(path.join(runs, 'bad-session', 'negative_control', 'tx-missing'), { recursive: true })
    const auditDir = path.join(f.flowHome, 'gate-audit')
    fs.mkdirSync(auditDir, { recursive: true })
    fs.writeFileSync(path.join(auditDir, '2026-01-01.jsonl'), 'not-json-line\n', 'utf8')
    const before = snapshot(f.flowHome)

    const r = runDoctor(f)
    assert.equal(r.status, 0, r.stderr)
    const report = JSON.parse(r.stdout)
    const codes = report.runtime.findings.map((x) => x.code).sort()
    for (const code of [
      'AUDIT_INVALID_LINES',
      'STATE_FILE_CORRUPT',
      'STATE_TMP_ORPHAN',
      'NEGATIVE_CONTROL_UNFINISHED',
      'NEGATIVE_CONTROL_JOURNAL_CORRUPT',
      'NEGATIVE_CONTROL_JOURNAL_MISSING',
    ]) assert.ok(codes.includes(code), `缺少 ${code}，实际：${codes.join(', ')}`)
    assert.equal(report.runtime.ok, false, '存在错误时 ok 必须为 false')
    assert.ok(report.runtime.summary.errors >= 5)
    assert.equal(report.runtime.checks.audit_chain.ok, false)
    assert.equal(report.runtime.checks.audit_chain.invalid_lines, 1)
    assert.equal(report.runtime.checks.state_files.invalid, 1)
    assert.equal(report.runtime.checks.state_files.orphan_temps, 1)
    assert.equal(report.runtime.checks.negative_control.pending, 1)
    assert.equal(report.runtime.checks.negative_control.missing_journals, 1)
    assertNoPrivatePath(report.runtime, f)
    assert.deepEqual(snapshot(f.flowHome), before, '即使发现问题也不得修改任何文件')
  } finally {
    f.cleanup()
  }
})

test('inspectRuntimeHealth：底层写文件 API 被禁用时仍能完成只读体检', () => {
  const f = fixture('doctor-runtime-readonly-')
  try {
    writeJournal(f.flowHome, 's1', 't1', { status: 'restore_failed', sid: 's1', unresolved: [] })
    const blocked = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'renameSync', 'chmodSync', 'truncateSync', 'copyFileSync', 'symlinkSync', 'linkSync']
    const originals = {}
    for (const name of blocked) {
      originals[name] = fs[name]
      fs[name] = () => { throw new Error(`READ_ONLY_VIOLATION:${name}`) }
    }
    try {
      const report = inspectRuntimeHealth({
        flowHome: f.flowHome,
        cwd: f.base,
        verifyAuditChain: () => ({ ok: true, total: 0, broken: 0, invalidLines: 0, readErrors: [], legacy: 0, mode: 'plain' }),
        inspectFailureMemory: () => ({ ok: true, degraded: false, degraded_reason: null, rules: [], candidates: [], candidates_error: null, project: { key: 'test-key' } }),
      })
      assert.equal(report.ok, true)
      assert.equal(report.findings.length, 1)
      assert.equal(report.findings[0].code, 'NEGATIVE_CONTROL_RESTORE_FAILED')
    } finally {
      for (const name of blocked) fs[name] = originals[name]
    }
  } finally {
    f.cleanup()
  }
})
