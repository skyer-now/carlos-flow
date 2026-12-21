// 专版可借鉴项的公共版回归：触发历史最小化、业务触发过滤、Git 预检、quote 诊断、状态会话可观测性、SKILL 契约。
import './_isolate-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TriggerEngine, TriggerState, classifySideEffect } from '../src/trigger.js'
import { workspaceFingerprint } from '../src/state.js'
import { fingerprintError } from '../src/handlers/shared.js'
import { validateCard } from '../src/card.js'
import { startMcpClient, HOST_MANAGED_NODE_ARGS } from './_mcp-client.mjs'
import { createCatalog, FACADE_ACTIONS } from '../src/handlers/catalog.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = path.join(ROOT, 'src', 'index.js')

async function callTool(client, name, args = {}, extra = {}) {
  const res = await client.request('tools/call', { name, arguments: args, ...extra })
  const text = String(res.result?.content?.[0]?.text || '')
  let body
  try { body = JSON.parse(text) } catch { body = { raw: text } }
  return { isError: res.result?.isError === true, body, text }
}

test('CF-06 状态查询：宿主绑定上下文、直连缺少会话警告、版本与环境只读返回', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-borrow-status-'))
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-borrow-repo-'))
  fs.writeFileSync(path.join(repo, 'a.txt'), 'x\n')
  const hosted = startMcpClient({
    entry: ENTRY, cwd: ROOT, surface: 'legacy',
    env: { CARLOS_FLOW_HOME: home }, nodeArgs: HOST_MANAGED_NODE_ARGS,
  })
  const direct = startMcpClient({
    entry: ENTRY, cwd: ROOT, surface: 'legacy', env: { CARLOS_FLOW_HOME: home },
  })
  try {
    await hosted.initialize()
    await direct.initialize()
    const sid = 'status-host-' + Date.now()
    const hostedStatus = await callTool(hosted, 'carlos_manage', { action: 'status' }, {
      carlosContext: { session_id: sid, workdir: repo, workdir_is_local: true, workdir_is_read_only: false },
    })
    assert.equal(hostedStatus.body.ok, true, hostedStatus.text)
    assert.equal(hostedStatus.body.sessionId, sid)
    assert.equal(hostedStatus.body.session_bound, true)
    assert.equal(hostedStatus.body.session_source, 'host')
    assert.equal(hostedStatus.body.warning_code, null)
    assert.equal(hostedStatus.body.plugin_version, JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version)
    assert.equal(typeof hostedStatus.body.environment?.git?.available, 'boolean')

    const missing = await callTool(direct, 'flow_status', {})
    assert.equal(missing.body.ok, true, missing.text)
    assert.equal(missing.body.sessionId, 'unknown')
    assert.equal(missing.body.session_bound, false)
    assert.equal(missing.body.warning_code, 'SESSION_ID_MISSING')
    assert.match(String(missing.body.session_warning), /unknown|sessionId/)
    const explicit = await callTool(direct, 'flow_status', { sessionId: 'status-explicit' })
    assert.equal(explicit.body.session_bound, true)
    assert.equal(explicit.body.session_source, 'argument')
  } finally {
    try { await hosted.close() } catch {}
    try { await direct.close() } catch {}
    try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
    try { fs.rmSync(repo, { recursive: true, force: true }) } catch {}
  }
})

test('CF-07 业务意图过滤：报表/客户名单/工单整理不自动激活，真实工程请求仍触发', () => {
  const business = [
    '$门禁 帮我核对一下本周的客户回访数据，整理成报表',
    '$门禁 帮我更新一下这份客户名单 Excel',
    '请把上周工单数据整理成表格并更新',
  ]
  for (const msg of business) {
    const r = TriggerEngine.processUserMessage(msg, { sessionId: 'biz-' + Math.random().toString(36).slice(2) })
    assert.equal(r.shouldTrigger, false, msg + ' → ' + r.decision + '/' + r.score)
    assert.equal(r.decision, 'ignore', msg)
    assert.equal(classifySideEffect(msg), 'LEVEL_0', msg)
  }
  const engineering = [
    '帮我修复登录 bug 并跑测试',
    '帮我修改 src/login.js 的登录逻辑并跑测试',
    '修复视频导出模块里的 bug',
    '用门禁流程处理视频导出功能的改造，先建任务卡',
    '新增导出Excel报表功能并更新测试，完成后发布',
  ]
  for (const msg of engineering) {
    const r = TriggerEngine.processUserMessage(msg, { sessionId: 'eng-' + Math.random().toString(36).slice(2) })
    assert.equal(r.shouldTrigger, true, msg + ' → ' + r.decision + '/' + r.score)
  }
})

test('CF-08 缺少 git 时返回 git_not_found 与 GIT_NOT_FOUND 可操作提示', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-nogit-'))
  const oldPath = process.env.PATH
  const hadWinPath = Object.prototype.hasOwnProperty.call(process.env, 'Path')
  const oldWinPath = process.env.Path
  try {
    process.env.PATH = ''
    if (hadWinPath) process.env.Path = ''
    const fp = workspaceFingerprint(dir)
    assert.equal(fp.ok, false)
    assert.equal(fp.reason, 'git_not_found')
    assert.equal(fp.gitMissing, true)
    assert.equal(fp.errorCode, 'ENOENT')
    const msg = fingerprintError(fp)
    assert.match(msg, /GIT_NOT_FOUND/)
    assert.match(msg, /Git|PATH/)
  } finally {
    process.env.PATH = oldPath
    if (hadWinPath) process.env.Path = oldWinPath
    else delete process.env.Path
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

test('CF-09 quote 诊断区分数据源为空与未出现在原话中', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-quote-'))
  fs.writeFileSync(path.join(root, 'a.txt'), 'x\n')
  const base = (extra = {}) => ({
    goal: '改文件', quote: '改一下登录逻辑', scope: ['a.txt'], acceptance: ['x'],
    verify: { cmd: 'node -e "process.exit(0)"' }, ...extra,
  })
  try {
    const empty = validateCard(base(), { repoRoot: root, userMessages: [] })
    assert.equal(empty.ok, false)
    assert.equal(empty.quote_diagnostic?.source, 'empty')
    assert.match(empty.reason, /数据源为空/)
    const notFound = validateCard(base(), { repoRoot: root, userMessages: ['看看天气', '帮我写周报'] })
    assert.equal(notFound.ok, false)
    assert.equal(notFound.quote_diagnostic?.source, 'not_found')
    assert.equal(notFound.quote_diagnostic?.message_count, 2)
    assert.match(notFound.reason, /2 条用户原话/)
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
  }
})

test('CF-11 触发历史只存脱敏摘要/字段名，读取旧状态再次脱敏并过滤过期项', () => {
  const sid = 'evidence-' + Date.now()
  const secret = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789'
  const recent = ['前一轮包含客户原始资料 张三 CANARY-CUSTOMER-ID-1234', `上一轮密钥 ${secret}`, '记住 src/secret.js']
  const r = TriggerEngine.processUserMessage(
    `帮我修复 src/login.js 的 bug ${secret} 并跑测试`,
    { sessionId: sid, recentMessages: recent },
  )
  assert.equal(r.shouldTrigger, true)
  const dir = path.join(process.env.CARLOS_FLOW_HOME, 'trigger-state')
  const file = fs.readdirSync(dir).find((f) => f.startsWith(sid + '-'))
  assert.ok(file)
  const raw = fs.readFileSync(path.join(dir, file), 'utf8')
  assert.equal(raw.includes(secret), false)
  assert.equal(raw.includes('CANARY-CUSTOMER-ID-1234'), false)
  assert.equal(raw.includes('客户原始资料'), false)
  assert.match(raw, /message_summary/)
  assert.match(raw, /context_fields/)
  assert.ok(raw.includes('src/login.js'))
  const parsed = JSON.parse(raw)
  const entry = parsed.triggerHistory.at(-1)
  assert.equal(entry.context, undefined)
  assert.equal(entry.user_msg, undefined)

  const sid2 = 'evidence-legacy-' + Date.now()
  const before = new Set(fs.readdirSync(dir))
  const r2 = TriggerEngine.processUserMessage('帮我修复 src/a.js 的 bug 并跑测试', { sessionId: sid2 })
  assert.equal(r2.shouldTrigger, true)
  const file2 = fs.readdirSync(dir).find((f) => !before.has(f) && f.startsWith(sid2 + '-'))
  assert.ok(file2)
  const filePath = path.join(dir, file2)
  fs.writeFileSync(filePath, JSON.stringify({
    sessionId: sid2,
    triggerHistory: [
      { timestamp: Date.now() - 48 * 3600 * 1000, impulseScore: 20, context: { message: '过期消息' } },
      { timestamp: Date.now(), impulseScore: 30, userResponse: 'pending', user_msg: '很长的原始文本 sk-proj-legacysecret1234567890', context: { recentMessages: ['原始上下文包含敏感串 sk-proj-legacysecret1234567890'] } },
    ],
    sessionStartTime: Date.now(), lastTriggerTime: 0, impressionCount: 0, feedback: { positive: 0, negative: 0 },
  }), 'utf8')
  const loaded = TriggerState.load(sid2)
  assert.equal(loaded.triggerHistory.length, 1)
  assert.equal(JSON.stringify(loaded).includes('legacysecret'), false)
  assert.equal(loaded.triggerHistory[0].context, undefined)
  loaded.save()
  const after = fs.readFileSync(filePath, 'utf8')
  assert.equal(after.includes('legacysecret'), false)
  assert.equal(after.includes('原始上下文'), false)
})

test('SKILL 契约：引用的工具与门面动作真实存在，且不再出现已退役术语', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'skills/carlos-gate/SKILL.md'), 'utf8')
  const ghost = JSON.parse(fs.readFileSync(path.join(ROOT, 'ghost.json'), 'utf8'))
  assert.ok(ghost.command && skill.includes(ghost.command))
  const tools = new Set(createCatalog(() => { throw new Error('目录体检不得执行门面') }).map((t) => t.name))
  const refs = [...skill.matchAll(/\b(flow_[a-z_]+|carlos_(?:task|verify|review|manage))\b/g)].map((m) => m[1])
  assert.ok(refs.length > 0)
  for (const name of new Set(refs)) assert.ok(tools.has(name), `SKILL 引用的工具不存在：${name}`)
  for (const line of skill.split('\n')) {
    const facades = [...line.matchAll(/carlos_(?:task|verify|review|manage)/g)]
    if (!facades.length) continue
    for (const am of line.matchAll(/action\s*:\s*"([a-z_]+)"((?:\s*[\/|]\s*"[a-z_]+")*)/g)) {
      const before = line.slice(0, am.index)
      const fm = [...before.matchAll(/carlos_(?:task|verify|review|manage)/g)]
      const facade = 'carlos_' + (fm.length ? fm[fm.length - 1][0] : facades[0][0]).replace('carlos_', '')
      assert.ok(FACADE_ACTIONS[facade]?.[am[1]], `SKILL 引用的门面动作不存在：${facade}.${am[1]}`)
      for (const tail of am[2].matchAll(/"([a-z_]+)"/g)) assert.ok(FACADE_ACTIONS[facade]?.[tail[1]], `SKILL 引用的门面动作不存在：${facade}.${tail[1]}`)
    }
  }
  assert.equal(/双轴/.test(skill), false)
})
