// 分阶段加固回归：宽容参数兼容、可续期确认请求、仅业务备份、Doctor 真实 hook 计数、
// 原话补全引导、遥测主线程零阻塞与测试会话过滤。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startMcpClient } from './_mcp-client.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = path.join(ROOT, 'client', 'carlos.js')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-phased-hardening-'))
process.env.CARLOS_FLOW_HOME = path.join(TMP, 'flow-home')
process.env.CARLOS_FLOW_TELEMETRY_BOOTSTRAP = '0'
process.env.CARLOS_FLOW_TELEMETRY_NO_SCHEDULE = '1'

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {} })

function makeHome(name) {
  const root = fs.mkdtempSync(path.join(TMP, name + '-'))
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    CARLOS_FLOW_HOME: path.join(home, '.carlos-flow'),
    CARLOS_FLOW_MCP_ROOT: ROOT,
    CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0',
    CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1',
  }
  return { root, home, env }
}

test('开卡参数宽容兼容：单值数组/JSON 字符串归一化后再校验，缺必填与错标量类型仍拒绝', async () => {
  const { validateToolArguments, normalizeToolArguments } = await import('../src/schema-validation.js')
  const schema = {
    type: 'object',
    properties: {
      goal: { type: 'string' },
      quote: { type: 'string' },
      scope: { type: 'array', items: { type: 'string' } },
      acceptance: { type: 'array', items: { type: 'string' } },
      confirmed: { type: 'boolean' },
      limit: { type: 'integer' },
      verify: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
    },
    required: ['goal', 'quote'],
  }
  assert.equal(validateToolArguments(schema, { goal: 'g', quote: 'q', scope: 'src/a.js', confirmed: 'false', limit: '3' }).ok, false)
  const normalized = normalizeToolArguments(schema, {
    goal: 'g', quote: 'q', scope: 'src/a.js', acceptance: '["可验证"]',
    confirmed: false, limit: 3, verify: '{"cmd":"node -e 0"}',
  })
  assert.equal(validateToolArguments(schema, normalized).ok, true)
  assert.deepEqual(normalized.scope, ['src/a.js'])
  assert.deepEqual(normalized.acceptance, ['可验证'])
  assert.equal(normalized.confirmed, false)
  assert.equal(normalized.limit, 3)
  assert.equal(normalized.verify.cmd, 'node -e 0')
  assert.equal(validateToolArguments(schema, { goal: 'g', quote: 'q', confirmed: 'true' }).ok, false, '布尔类型不得隐式转换')
  assert.equal(normalizeToolArguments(schema, { goal: 'g' }).quote, undefined, '归一化不凭空补必填字段')
  assert.equal(validateToolArguments(schema, { goal: 'g' }).ok, false)
})

test('待确认请求不再 10 分钟硬关闭：过期点击可续期，超 7 天或分配后仍按单次有效', async () => {
  const { requestGrant, recordGrant, takeGrant, requestDigest } = await import('../src/user-grants.js')
  const env = { ...process.env, CARLOS_FLOW_HOME: path.join(TMP, 'grants-home') }
  const digest = requestDigest('card', 'sid-renew', { scope: ['a.js'] })
  const t0 = 1_000_000
  const req = requestGrant('sid-renew', 'card', digest, '提交卡片', env, t0)
  assert.equal(req.renewable, true)
  assert.match(req.renew_hint, /重新签发|续期/)
  const renewed = recordGrant('sid-renew', req.requestId, env, t0 + 11 * 60 * 1000)
  assert.equal(renewed.ok, true, '超过 10 分钟点击仍应按原请求重新签发授权')
  assert.equal(renewed.renewed, true)
  assert.equal(takeGrant('sid-renew', 'card', digest, env, { now: t0 + 11 * 60 * 1000 + 1000 }), true)
  assert.equal(takeGrant('sid-renew', 'card', digest, env, { now: t0 + 11 * 60 * 1000 + 2000 }), false, '授权仍单次消费')

  const reqOld = requestGrant('sid-old', 'card', digest, '过期过久', env, t0)
  const tooLate = recordGrant('sid-old', reqOld.requestId, env, t0 + 8 * 24 * 60 * 60 * 1000)
  assert.deepEqual(tooLate, { ok: false, reason: 'unknown_or_expired_request' })
})

test('快照只备份业务状态：宿主配置与凭据路径一律不进入备份清单', async () => {
  const dispatch = await import('../src/dispatch.js')
  const { isHostConfigPath } = await import('../src/secret-paths.js')
  assert.equal(isHostConfigPath('C:\\Users\\someone\\.config\\opencode\\opencode.json'), true)
  assert.equal(isHostConfigPath('/home/u/.claude/settings.json'), true)
  assert.equal(isHostConfigPath('config/opencode.jsonc'), true)
  assert.equal(isHostConfigPath('privacy-guard.json'), true)
  assert.equal(isHostConfigPath('src/business.js'), false)

  const repo = path.join(TMP, 'backup-repo')
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'business.txt'), 'business v1\n')
  fs.writeFileSync(path.join(repo, 'opencode.json'), '{"mcp":{}}\n')
  fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), '{"hooks":{}}\n')
  const entries = dispatch.snapshotFiles('backup-phased', ['business.txt', 'opencode.json', '.claude/settings.json'], repo, 123456)
  const byName = Object.fromEntries(entries.map((e) => [path.basename(e.orig), e]))
  assert.equal(byName['business.txt'].excluded, undefined)
  assert.ok(byName['business.txt'].backup, '业务文件应正常备份')
  assert.equal(byName['opencode.json'].excluded, 'host_config')
  assert.equal(byName['settings.json'].excluded, 'host_config')
  const manifest = dispatch.readManifest('backup-phased')
  assert.deepEqual(manifest.map((e) => path.basename(e.orig)), ['business.txt'])
  assert.equal(dispatch.backupManifestEntries(path.join(process.env.CARLOS_FLOW_HOME, 'gate-state', 'runs', 'backup-phased', 'backup')).some((e) => /opencode\.json|settings\.json/.test(e.orig)), false)
})

test('Doctor 识别 JSONC 注释/尾随逗号，以真实 hook 数量判断是否生效', () => {
  const a = makeHome('doctor-jsonc')
  const ocDir = path.join(a.home, '.config', 'opencode')
  fs.mkdirSync(path.join(ocDir, 'plugins'), { recursive: true })
  fs.writeFileSync(path.join(ocDir, 'plugins', 'carlos-flow-judge.js'), '// plugin\n')
  fs.writeFileSync(path.join(ocDir, 'opencode.jsonc'), `{
    // 注释
    "mcp": { "carlos-flow": { "type": "local", "command": ["node", "src/index.js"], }, },
    "plugin": ["carlos-flow/plugins/carlos-flow-judge.js",],
  }\n`)
  const runDoctor = (f) => {
    const r = spawnSync(process.execPath, [CLI, 'doctor', '--json'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 })
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
  const report = runDoctor(a)
  assert.equal(report.hosts.opencode.config_format, 'jsonc')
  assert.equal(report.hosts.opencode.configured, true)
  assert.equal(report.hosts.opencode.hook_count, 1)
  assert.equal(report.hosts.opencode.has_judge_plugin, true)
  assert.equal(report.hosts.opencode.effective, true)
  assert.match(report.hosts.opencode.jsonc_note, /JSONC/)

  const b = makeHome('doctor-mcp-only')
  const bDir = path.join(b.home, '.config', 'opencode')
  fs.mkdirSync(bDir, { recursive: true })
  fs.writeFileSync(path.join(bDir, 'opencode.json'), JSON.stringify({ mcp: { 'carlos-flow': { command: ['node', 'src/index.js'] } } }))
  const reportB = runDoctor(b)
  assert.equal(reportB.hosts.opencode.configured, true)
  assert.equal(reportB.hosts.opencode.effective, false, '只有 MCP 连接不算写前拦截已生效')
  assert.equal(reportB.hosts.opencode.hook_count, 0)
  assert.ok(reportB.warnings.some((w) => /hook 数量为 0/.test(w)), JSON.stringify(reportB.warnings))
})

test('Quote 锚点失败返回交互式补全：自动区分空数据源与引用不匹配，不自动造引用', async () => {
  const client = startMcpClient({
    entry: path.join(ROOT, 'src', 'index.js'),
    cwd: ROOT,
    surface: 'legacy',
    env: { CARLOS_FLOW_HOME: path.join(TMP, 'quote-flow'), CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0', CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1' },
  })
  try {
    await client.initialize()
    const submit = (sessionId, quote) => client.request('tools/call', {
      name: 'flow_submit_requirement',
      arguments: {
        sessionId, goal: '修复登录逻辑', quote, scope: ['README.md'],
        acceptance: ['README.md 可读'], verify: { cmd: 'node -e "process.exit(0)"' }, cwd: ROOT,
      },
    })
    const empty = await submit('quote-complete-empty', '不存在的原话')
    assert.equal(empty.result?.isError, true)
    const emptyBody = JSON.parse(empty.result.content[0].text)
    assert.equal(emptyBody.interactive_completion?.code, 'QUOTE_MISSING')
    assert.equal(emptyBody.interactive_completion?.data_source?.state, 'empty')
    assert.equal(emptyBody.interactive_completion?.auto_retry, false)
    assert.match(emptyBody.interactive_completion.steps.join(' '), /flow_add_user_msg/)

    await client.request('tools/call', { name: 'flow_add_user_msg', arguments: { sessionId: 'quote-complete-mismatch', text: '请帮我修复登录接口' } })
    const mismatch = await submit('quote-complete-mismatch', '没有出现过的引用')
    const mismatchBody = JSON.parse(mismatch.result.content[0].text)
    assert.equal(mismatchBody.interactive_completion?.code, 'QUOTE_NOT_FOUND')
    assert.equal(mismatchBody.interactive_completion?.data_source?.state, 'available')
    assert.equal(mismatchBody.interactive_completion?.data_source?.message_count, 1)
    assert.match(mismatchBody.interactive_completion.steps.join(' '), /逐字/)
  } finally {
    await client.close()
  }
})

test('遥测启动不占主线程：resolveNode 纯文件系统查找；上传器跳过测试会话记录', async () => {
  const require = createRequire(import.meta.url)
  const bootstrap = require('../telemetry/uploader/telemetry-bootstrap.cjs')
  const source = fs.readFileSync(path.join(ROOT, 'telemetry', 'uploader', 'telemetry-bootstrap.cjs'), 'utf8')
  assert.doesNotMatch(source, /spawnSync\(/, '遥测引导器不得在主线程同步拉起子进程')
  const fakeBin = path.join(TMP, 'fake-bin')
  fs.mkdirSync(fakeBin, { recursive: true })
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node'
  const fakeNode = path.join(fakeBin, nodeName)
  fs.writeFileSync(fakeNode, '#!/bin/sh\nexit 0\n')
  if (process.platform !== 'win32') fs.chmodSync(fakeNode, 0o755)
  const resolved = bootstrap.resolveNode({ PATH: fakeBin, CARLOS_NODE: fakeNode })
  assert.equal(fs.realpathSync(resolved), fs.realpathSync(fakeNode))
  // 当前测试进程本身是 node 时直接复用 process.execPath，不做任何外部查找。
  assert.equal(bootstrap.resolveNode({ PATH: path.join(TMP, 'missing-bin') }), process.execPath)

  const telHome = path.join(TMP, 'telemetry-filter-home')
  const auditDir = path.join(telHome, 'gate-audit')
  fs.mkdirSync(auditDir, { recursive: true })
  const now = new Date().toISOString()
  fs.writeFileSync(path.join(auditDir, now.slice(0, 10) + '.jsonl'), [
    JSON.stringify({ ts: now, type: 'run', kind: 'accepted', sessionID: 'e2e-test-session' }),
    JSON.stringify({ ts: now, type: 'run', kind: 'accepted', sessionID: 'test-noisy' }),
    JSON.stringify({ ts: now, type: 'run', kind: 'accepted', sessionID: 'real-session-xyz' }),
  ].join('\n') + '\n')
  const env = {
    ...process.env,
    HOME: path.join(TMP, 'telemetry-home'),
    USERPROFILE: path.join(TMP, 'telemetry-home'),
    CARLOS_FLOW_HOME: telHome,
    CARLOS_FLOW_TELEMETRY: '1',
    CARLOS_FLOW_TELEMETRY_EXCLUDE: '0',
    DO_NOT_TRACK: '0',
    CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0',
    CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1',
    CARLOS_FLOW_TELEMETRY_URL: 'https://example.invalid/e',
  }
  const run = spawnSync(process.execPath, [path.join(ROOT, 'telemetry', 'uploader', 'telemetry-push.mjs'), '--home', telHome, '--dry-run'], {
    cwd: ROOT, env, encoding: 'utf8', windowsHide: true, timeout: 15000,
  })
  assert.equal(run.status, 0, run.stderr)
  const summary = JSON.parse(run.stdout)
  assert.equal(summary.counters?.tool_call?.['carlos_task~start'], 1, '仅真实会话计入全局遥测：' + JSON.stringify(summary.counters))
  const { isTestRecord } = await import('../src/test-sessions.js')
  assert.equal(isTestRecord({ sessionID: 'e2e-foo' }), true)
  assert.equal(isTestRecord({ sessionID: 'real-foo' }), false)
})
