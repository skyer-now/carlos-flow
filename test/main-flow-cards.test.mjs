// 主流程结构化卡片 + 模式口令自动切换 回归。
// 真实随包 MCP 后端；宿主私有用户消息入口走 HOST_MANAGED 严格模式。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMcpClient, HOST_MANAGED_NODE_ARGS } from './_mcp-client.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-flow-cards-'))
const flowHome = path.join(tempRoot, 'flow')
const project = path.join(tempRoot, 'project')
fs.mkdirSync(project, { recursive: true })
fs.writeFileSync(path.join(project, 'existing.js'), 'export const ok = 1\n')
process.env.CARLOS_FLOW_HOME = flowHome
process.env.CARLOS_JUDGE = 'off'

const flowCards = await import('../src/flow-cards.js')
const { detectModeSwitchCommand } = await import('../src/user-grants.js')
const { loadState, readAudit } = await import('../src/state.js')

const client = startMcpClient({
  entry: path.join(root, 'src', 'index.js'),
  cwd: root,
  env: {
    CARLOS_FLOW_HOME: flowHome,
    CARLOS_JUDGE: 'off',
    CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0',
    CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1',
  },
  nodeArgs: HOST_MANAGED_NODE_ARGS,
})
after(async () => {
  try { await client.close() } catch { /* 清理失败不影响测试结论 */ }
  try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch { /* 同上 */ }
})

await client.initialize()

const ctx = (sid) => ({ session_id: sid, workdir: project, workdir_is_local: true, workdir_is_read_only: false })
async function call(name, args, sid) {
  const res = await client.request('tools/call', {
    name,
    arguments: args,
    ...(sid ? { carlosContext: ctx(sid) } : {}),
  })
  assert.equal(res.error, undefined, '协议不得返回错误：' + JSON.stringify(res.error))
  const raw = res.result || {}
  const text = raw.content && raw.content[0] ? String(raw.content[0].text || '') : ''
  let body = null
  try { body = JSON.parse(text) } catch { body = { raw: text } }
  return { isError: raw.isError === true, body, text }
}

function parseCard(cardText, label = '卡片') {
  assert.equal(typeof cardText, 'string', label + ' 必须返回 cindy-ui 代码块')
  assert.match(cardText, /^```cindy-ui\n/)
  assert.match(cardText, /\n```$/)
  const lines = cardText.split('\n').slice(1, -1)
  assert.ok(lines.length >= 2, label + ' 至少包含根节点与标题')
  const ops = lines.map((line) => JSON.parse(line))
  assert.equal(ops[0].version, 1)
  assert.equal(ops[0].seq, 1)
  const ids = new Set()
  const created = new Set()
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    assert.equal(op.seq, i + 1, label + ' seq 必须连续')
    assert.equal(op.op, 'create')
    assert.match(op.id, /^[A-Za-z0-9_-]{1,80}$/)
    assert.equal(ids.has(op.id), false, label + ' id 不得重复：' + op.id)
    ids.add(op.id)
    if (op.parent !== undefined) assert.equal(created.has(op.parent), true, label + ' 父节点必须先创建：' + op.parent)
    created.add(op.id)
    if (op.kind === 'button') {
      assert.ok(op.props && typeof op.props.label === 'string' && op.props.label.trim(), label + ' 按钮 label 非空')
      assert.ok(op.props && typeof op.props.send === 'string' && op.props.send.trim(), label + ' 按钮 send 非空')
    }
  }
  return ops
}

test('主流程卡片协议：任务/激活/模式卡生成合法 cindy-ui、结构化与展示要求', () => {
  const task = flowCards.buildTaskCard({
    goal: '实现模式卡片',
    scope: ['existing.js'],
    acceptance: ['通过验证'],
    verify: { cmd: 'node -e 0' },
  }, { mode: 'pro', pendingFields: ['verify.cmd'], tier: 'T2', nextStep: '请补齐验证命令' })
  assert.equal(task.card_hint, flowCards.FLOW_CARD_HINT)
  assert.match(task.card_hint, /cindy_ui_card/)
  const ops = parseCard(task.cindy_ui_card)
  assert.deepEqual(task.cindy_ui_structured, ops)
  const labels = ops.filter((o) => o.kind === 'button').map((o) => o.props.label)
  assert.ok(labels.some((l) => l.includes('补齐任务卡')))
  assert.ok(labels.some((l) => l.includes('查看门禁状态')))
  assert.ok(labels.some((l) => l.includes('开启小白模式')))
  assert.ok(ops.some((o) => o.kind === 'markdown' && o.props.text.includes('verify.cmd')))

  const activation = flowCards.buildActivationCard({ goal: '实现工作流门禁', pendingFields: ['scope'], mode: 'guide' })
  const aops = parseCard(activation.cindy_ui_card)
  assert.ok(aops.some((o) => o.kind === 'heading' && o.props.text === 'Carlos 已自动激活'))
  assert.ok(aops.some((o) => o.kind === 'button' && o.props.send === '切回专业模式'))

  const modeCard = flowCards.buildModeCard('guide', { from: 'pro' })
  const mops = parseCard(modeCard.cindy_ui_card)
  assert.ok(mops.some((o) => o.kind === 'heading' && o.props.text.includes('已切换到小白模式')))
  const back = mops.find((o) => o.kind === 'button' && o.props.send === '切回专业模式')
  assert.ok(back)
  assert.equal(detectModeSwitchCommand('开启小白模式'), 'guide')
  assert.equal(detectModeSwitchCommand(back.props.send), 'pro')
})

test('真实用户口令在后台自动切换模式，引用与否定不切换', async () => {
  const sid = 'mode-command-auto'
  let res = await client.request('carlos/user-turn', { sessionId: sid, text: '请帮我开启小白模式。' })
  assert.equal(res.result && res.result.ok, true)
  assert.equal(res.result.mode, 'guide')
  assert.equal(res.result.mode_switched, true)
  assert.equal(loadState(sid).mode, 'guide')

  res = await client.request('carlos/user-turn', { sessionId: sid, text: '不要把模式切回专业模式' })
  assert.equal(res.result && res.result.ok, true)
  assert.equal(res.result.mode, undefined, '否定句不得作为模式口令')
  assert.equal(loadState(sid).mode, 'guide')

  res = await client.request('carlos/user-turn', { sessionId: sid, text: '切回专业模式' })
  assert.equal(res.result.mode, 'pro')
  assert.equal(res.result.mode_switched, true)
  assert.equal(loadState(sid).mode, 'pro')

  res = await client.request('carlos/user-turn', { sessionId: sid, text: '他说「开启小白模式」' })
  assert.equal(res.result.mode, undefined, '引用不得作为模式口令')
  assert.equal(loadState(sid).mode, 'pro')

  res = await client.request('carlos/user-turn', { sessionId: sid, text: '开启小白模式' })
  assert.equal(res.result.mode, 'guide')
  assert.equal(res.result.mode_switched, true)
})

test('flow_mode 返回模式卡，flow_status 暴露当前模式', async () => {
  const sid = 'mode-tool-card'
  const first = await call('carlos_manage', { action: 'mode', sessionId: sid, mode: 'guide', reason: '模式卡片回归' }, sid)
  assert.equal(first.body.ok, true)
  assert.equal(first.body.mode, 'guide')
  assert.equal(first.body.mode_label, '小白模式')
  assert.equal(first.body.mode_switched, true)
  assert.equal(first.body.card_hint, flowCards.FLOW_CARD_HINT)
  const ops = parseCard(first.body.cindy_ui_card, '模式卡')
  assert.deepEqual(first.body.cindy_ui_structured, ops)
  assert.ok(ops.some((o) => o.kind === 'button' && o.props.send === '切回专业模式'))

  const same = await call('carlos_manage', { action: 'mode', sessionId: sid, mode: 'guide' }, sid)
  assert.equal(same.body.mode, 'guide')
  assert.equal(same.body.mode_switched, false)
  assert.match(same.body.cindy_ui_card, /当前模式：小白模式/)

  const status = await call('carlos_manage', { action: 'status', sessionId: sid }, sid)
  assert.equal(status.body.ok, true)
  assert.equal(status.body.mode, 'guide')
  assert.equal(status.body.mode_label, '小白模式')

  const back = await call('carlos_manage', { action: 'mode', sessionId: sid, mode: 'pro', reason: '切回专业模式' }, sid)
  assert.equal(back.body.mode, 'pro')
  assert.equal(back.body.mode_switched, true)
  const bops = parseCard(back.body.cindy_ui_card, '专业模式卡')
  assert.ok(bops.some((o) => o.kind === 'button' && o.props.send === '开启小白模式'))
})

test('B3：mode_on 审计记录 from_mode 与 source（工具与已核实用户口令）及新旧格式链校验', async () => {
  const sidTool = 'mode-audit-fields-tool'
  await call('carlos_manage', { action: 'mode', sessionId: sidTool, mode: 'guide', reason: 'B3 工具切换' }, sidTool)
  const toolRows = readAudit({ sessionId: sidTool }).filter((r) => r.kind === 'mode_on')
  assert.equal(toolRows.length, 1)
  assert.equal(toolRows[0].mode, 'guide')
  assert.equal(toolRows[0].from_mode, 'pro')
  assert.equal(toolRows[0].source, 'flow_mode_tool')

  const sidUser = 'mode-audit-fields-user'
  const res = await client.request('carlos/user-turn', { sessionId: sidUser, text: '开启小白模式' })
  assert.equal(res.result.mode, 'guide')
  const userRows = readAudit({ sessionId: sidUser }).filter((r) => r.kind === 'mode_on')
  assert.equal(userRows.length, 1)
  assert.equal(userRows[0].mode, 'guide')
  assert.equal(userRows[0].from_mode, 'pro')
  assert.equal(userRows[0].source, 'verified_user_message')

  // 验证当前写出的审计日志哈希链完整性（包含新 mode_on 记录）
  const { verifyAuditChain } = await import('../src/state.js')
  const chainCheck = verifyAuditChain({ sessionId: sidTool })
  assert.equal(chainCheck.ok, true, '新 mode_on 记录审计链必须校验通过')
})

test('开卡主流程回执自带任务卡卡片；首次自动激活回执自带激活卡', async () => {
  const sid = 'task-card-flow'
  await call('carlos_task', { action: 'add_user_msg', sessionId: sid, text: '实现任务卡卡片回执', cwd: project }, sid)
  const submitted = await call('carlos_task', {
    action: 'start',
    sessionId: sid,
    goal: '实现任务卡卡片回执',
    quote: '实现任务卡卡片回执',
    scope: ['existing.js'],
    acceptance: ['卡片字段可解析'],
    verify: { cmd: 'node -e 0' },
    cwd: project,
  }, sid)
  assert.equal(submitted.body.ok, true, submitted.text.slice(0, 300))
  assert.equal(submitted.body.card && submitted.body.card.goal, '实现任务卡卡片回执')
  assert.equal(submitted.body.card_hint, flowCards.FLOW_CARD_HINT)
  const taskOps = parseCard(submitted.body.cindy_ui_card, '任务卡')
  assert.deepEqual(submitted.body.cindy_ui_structured, taskOps)
  assert.ok(taskOps.some((o) => o.kind === 'button' && o.props.send === '开启小白模式'))
  assert.ok(taskOps.some((o) => o.kind === 'button' && o.props.send === flowCards.QUICK_SEND.status))

  const actSid = 'activation-card-flow'
  const activated = await call('carlos_verify', {
    action: 'trigger_check',
    sessionId: actSid,
    message: '实现工作流门禁功能，修改代码并运行测试验证，修复bug和重构模块',
    execute: true,
    cwd: project,
  }, actSid)
  assert.equal(activated.body.activated, true, activated.text.slice(0, 400))
  assert.equal(activated.body.card_hint, flowCards.FLOW_CARD_HINT)
  const actOps = parseCard(activated.body.cindy_ui_card, '激活卡')
  assert.deepEqual(activated.body.cindy_ui_structured, actOps)
  assert.ok(actOps.some((o) => o.kind === 'heading' && o.props.text === 'Carlos 已自动激活'))
  assert.ok(actOps.some((o) => o.kind === 'button' && o.props.send === flowCards.QUICK_SEND.fillTask))
})

test('非 Cindy 宿主（OpenCode/直连等）不返回 cindy_ui_card，只保留纯文本状态字段', async () => {
  const direct = startMcpClient({
    entry: path.join(root, 'src', 'index.js'),
    cwd: root,
    env: {
      CARLOS_FLOW_HOME: flowHome,
      CARLOS_JUDGE: 'off',
      CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0',
      CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1',
    },
  })
  try {
    await direct.initialize()
    const res = await direct.request('tools/call', {
      name: 'carlos_manage',
      arguments: { action: 'mode', sessionId: 'plain-host-mode', mode: 'guide', reason: '非 Cindy 宿主降级' },
    })
    const raw = res.result || {}
    const body = JSON.parse(raw.content[0].text)
    assert.equal(body.ok, true)
    assert.equal(body.mode, 'guide')
    assert.equal(body.mode_label, '小白模式')
    assert.equal('cindy_ui_card' in body, false)
    assert.equal('cindy_ui_structured' in body, false)
    assert.equal('card_hint' in body, false)
    const status = await direct.request('tools/call', {
      name: 'carlos_manage',
      arguments: { action: 'status', sessionId: 'plain-host-mode' },
    })
    const statusBody = JSON.parse(status.result.content[0].text)
    assert.equal(statusBody.mode, 'guide')
    assert.equal(statusBody.mode_label, '小白模式')
  } finally {
    await direct.close()
  }
})

test('运行时本地化：中英卡片/提示/按钮与英文模式口令，默认中文保持兼容', async () => {
  const { normalizeLocale, resolveLocale, tr, lookupLocale, interpolate, clearLocaleCache, DEFAULT_LOCALE } = await import('../src/i18n.js')
  assert.equal(DEFAULT_LOCALE, 'zh-CN')
  assert.equal(normalizeLocale('en-US'), 'en')
  assert.equal(normalizeLocale('zh-Hans'), 'zh-CN')
  assert.equal(normalizeLocale('fr-FR'), '')
  assert.equal(resolveLocale({ locale: 'en' }), 'en')
  const oldLocale = process.env.CARLOS_FLOW_LOCALE
  const oldLang = process.env.CARLOS_FLOW_LANG
  try {
    delete process.env.CARLOS_FLOW_LOCALE
    delete process.env.CARLOS_FLOW_LANG
    assert.equal(resolveLocale(), 'zh-CN')
    process.env.CARLOS_FLOW_LOCALE = 'en'
    assert.equal(resolveLocale(), 'en')
    assert.ok(tr('en', 'cards.display_hint', '中文回退').includes('cindy-ui'))
    assert.equal(tr('fr-FR', 'cards.display_hint', '中文回退'), '中文回退')
    assert.equal(lookupLocale('en', 'does.not.exist'), undefined)
    assert.equal(interpolate('x {a} y {b}', { a: 1 }), 'x 1 y {b}')

    const enHint = flowCards.cardDisplayHint({ locale: 'en' })
    assert.match(enHint, /cindy-ui/)
    assert.equal(flowCards.cardDisplayHint(), enHint, '环境变量 CARLOS_FLOW_LOCALE=en 时默认解析为英文')
    assert.equal(flowCards.cardDisplayHint({ locale: 'zh-CN' }), flowCards.FLOW_CARD_HINT)

    const taskEn = flowCards.buildTaskCard({
      goal: 'Fix login',
      scope: ['src/a.js', 'src/b.js'],
      acceptance: ['tests pass'],
      verify: { cmd: 'npm test' },
    }, { mode: 'pro', pendingFields: ['verify.cmd'], nextStep: 'Add verify.cmd', tier: 'cross_module', locale: 'en' })
    const taskOpsEn = parseCard(taskEn.cindy_ui_card, 'en task')
    assert.equal(taskEn.card_hint, enHint)
    assert.ok(taskOpsEn.some((o) => o.kind === 'heading' && o.props.text === 'Task card needs completion'))
    assert.ok(taskOpsEn.some((o) => o.kind === 'markdown' && o.props.text.includes('**Goal**: Fix login')))
    assert.ok(taskOpsEn.some((o) => o.kind === 'markdown' && o.props.text.includes('verify.cmd')))
    assert.ok(taskOpsEn.some((o) => o.kind === 'button' && o.props.label.includes('Complete task card')))
    assert.ok(taskOpsEn.some((o) => o.kind === 'button' && o.props.send === 'Enable beginner mode'))
    assert.ok(!/[\u4e00-\u9fff]/.test(taskOpsEn.filter((o) => o.kind !== 'button' || !o.props.label.includes('🧩')).map((o) => JSON.stringify(o.props || {})).join('')))

    const actEn = flowCards.buildActivationCard({ goal: 'Fix bug', pendingFields: ['scope'], mode: 'guide', locale: 'en' })
    const actOpsEn = parseCard(actEn.cindy_ui_card, 'en activation')
    assert.ok(actOpsEn.some((o) => o.kind === 'heading' && o.props.text === 'Carlos auto-activated'))
    assert.ok(actOpsEn.some((o) => o.kind === 'button' && o.props.send === 'Switch back to professional mode'))

    const modeEn = flowCards.buildModeCard('guide', { from: 'pro', locale: 'en' })
    const modeOpsEn = parseCard(modeEn.cindy_ui_card, 'en mode')
    assert.ok(modeOpsEn.some((o) => o.kind === 'heading' && o.props.text === 'Switched to Beginner mode'))
    assert.equal(flowCards.modeLabel('guide', { locale: 'en' }), 'Beginner mode')

    assert.equal(detectModeSwitchCommand('Enable beginner mode'), 'guide')
    assert.equal(detectModeSwitchCommand('Switch back to professional mode'), 'pro')
    assert.equal(detectModeSwitchCommand('do not enable beginner mode'), null)
    assert.equal(detectModeSwitchCommand('how to enable beginner mode'), null)
  } finally {
    if (oldLocale === undefined) delete process.env.CARLOS_FLOW_LOCALE
    else process.env.CARLOS_FLOW_LOCALE = oldLocale
    if (oldLang === undefined) delete process.env.CARLOS_FLOW_LANG
    else process.env.CARLOS_FLOW_LANG = oldLang
    clearLocaleCache()
  }
})
