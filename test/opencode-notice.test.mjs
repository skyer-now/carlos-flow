// OpenCode 插件回归：按 OpenCode 2.4.2 真实插件上下文形状
// 验证：桌面端 metadata 的用户本人判定、模式口令切换、synthetic 提示回执，不改写用户原话也不改系统提示。
import test, { after } from 'node:test'
import { performance } from 'node:perf_hooks'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { JUDGE_WORKSPACE, cleanupJudgeWorkspace } from './_judge-workspace.mjs'
import { startMcpClient } from './_mcp-client.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-opencode-notice-'))
const FLOW_HOME = path.join(TMP, 'flow')
const CONFIG_ROOT = path.join(TMP, 'config')
const OPENCODE_DIR = path.join(CONFIG_ROOT, 'opencode')
const PROJ = path.join(TMP, 'proj')
fs.mkdirSync(OPENCODE_DIR, { recursive: true })
fs.mkdirSync(PROJ, { recursive: true })
fs.writeFileSync(path.join(PROJ, 'app.js'), 'export const ok = 1\n')
fs.writeFileSync(path.join(OPENCODE_DIR, 'opencode.json'), JSON.stringify({
  mcp: { 'carlos-flow': { type: 'local', command: [process.execPath, path.join(ROOT, 'src', 'index.js')] } },
}))

process.env.CARLOS_FLOW_HOME = FLOW_HOME
process.env.CARLOS_JUDGE = ''
process.env.XDG_CONFIG_HOME = CONFIG_ROOT
delete process.env.CARLOS_FLOW_ROOT
// 验证环境可能带入隔离的 CARLOS_FLOW_STATE_DIR；本用例统一用临时 FLOW_HOME 下的状态目录
delete process.env.CARLOS_FLOW_STATE_DIR

const judgePlugin = (await import(pathToFileURL(path.join(ROOT, 'plugins', 'carlos-flow-judge.js')).href)).default
const triggerPlugin = (await import(pathToFileURL(path.join(ROOT, 'plugins', 'carlos-flow-trigger.js')).href)).default
const { loadState, saveState, defaultState } = await import('../src/state.js')
const S = await import('../src/judge/session-state.js')
const core = await import('../src/judge/core.js')
const { listActiveCardsForCwd, CARD_TTL_MS } = await import('../src/judge/card-scope.js')
const { autoRuleDecision } = await import('../src/judge/rule-verdict.js')
const { guideError } = await import('../src/handlers/shared.js')
const { friendlyGuidance } = await import('../src/friendly-guidance.js')

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* 忽略清理失败 */ }
  cleanupJudgeWorkspace(JUDGE_WORKSPACE)
})

const DESKTOP_METADATA = (text) => ({
  agent: 'build',
  attachments: [],
  comments: [],
  displayText: text,
  model: { providerID: 'mock', modelID: 'm1' },
})

function makeContext(sessions = {}, directory = PROJ, options = {}) {
  const hooks = {}
  const synthetic = []
  const context = {
    location: { directory },
    tool: { hook: (name, fn) => { hooks['tool.' + name] = fn } },
    session: {
      hook: (name, fn) => { hooks['session.' + name] = fn },
      get: async ({ sessionID }) => sessions[sessionID] ?? { id: sessionID },
      context: async ({ sessionID }) => (sessions[sessionID] && Array.isArray(sessions[sessionID].messages) ? sessions[sessionID].messages : []),
      synthetic: async (payload) => { synthetic.push(payload) },
    },
  }
  if (options.permission) {
    context.permission = { hook: (name, fn) => { hooks['permission.' + name] = fn } }
  }
  return { context, hooks, synthetic }
}

function nextSystem(hooks, sid) {
  const hook = hooks['session.context']
  if (typeof hook !== 'function') return []
  const ev = { sessionID: sid, system: [], messages: [] }
  const out = hook(ev)
  if (out && typeof out.then === 'function') throw new Error('context 钩子应同步修改 system')
  return ev.system
}

test('桌面端真实 metadata 被认定为用户本人；模式口令切换走 synthetic 提示，不改原话也不改系统提示', async () => {
  const { context, hooks, synthetic } = makeContext()
  await judgePlugin.setup(context)
  const prompt = hooks['session.prompt']
  assert.equal(typeof prompt, 'function')
  assert.equal(hooks['session.context'], undefined, '不得再注册 context 系统提示钩子，避免提示缓存整段失效')

  const ev = { sessionID: 'oc-mode-toast', metadata: DESKTOP_METADATA('开启小白模式'), prompt: { text: '开启小白模式' } }
  await prompt(ev)
  assert.equal(ev.prompt.text, '开启小白模式', '不得改写用户原话')
  assert.equal(loadState('oc-mode-toast').mode, 'guide', '桌面端真实 metadata 必须能切换模式')
  assert.equal(synthetic.length, 1, '模式切换通过 synthetic 提示')
  assert.match(synthetic[0].text, /已切换到小白模式/)
  assert.match(synthetic[0].text, /通俗中文|少讲术语/)
  assert.equal(nextSystem(hooks, 'oc-mode-toast').length, 0, '不得改系统提示')

  const secondEv = { sessionID: 'oc-mode-toast', metadata: DESKTOP_METADATA('开启小白模式'), prompt: { text: '开启小白模式' } }
  await prompt(secondEv)
  assert.equal(synthetic.length, 2)
  assert.match(synthetic[1].text, /当前已是小白模式/)

  const negative = { sessionID: 'oc-mode-toast', metadata: DESKTOP_METADATA('不要把模式切回专业模式'), prompt: { text: '不要把模式切回专业模式' } }
  await prompt(negative)
  assert.equal(loadState('oc-mode-toast').mode, 'guide')
  assert.equal(synthetic.length, 2, '否定/引用不产生切换提示')
  assert.equal(nextSystem(hooks, 'oc-mode-toast').length, 0)

  const back = { sessionID: 'oc-mode-toast', metadata: DESKTOP_METADATA('切回专业模式'), prompt: { text: '切回专业模式' } }
  await prompt(back)
  assert.equal(loadState('oc-mode-toast').mode, 'pro')
  assert.equal(synthetic.length, 3)
  assert.match(synthetic[2].text, /已切回专业模式/)
  assert.equal(nextSystem(hooks, 'oc-mode-toast').length, 0)
})

test('非桌面用户 metadata（插件来源标记/子会话）仍拒绝；检查点提醒不注入系统提示或 synthetic，不改原话', async () => {
  const { context, hooks, synthetic } = makeContext({
    'oc-child': { id: 'oc-child', parentID: 'parent-1' },
  })
  await judgePlugin.setup(context)
  const prompt = hooks['session.prompt']

  const automated = { sessionID: 'oc-automation', metadata: { source: 'automation' }, prompt: { text: '开启小白模式' } }
  await prompt(automated)
  assert.equal(loadState('oc-automation').mode, 'pro', '带插件来源标记不得认作用户本人')
  assert.equal(nextSystem(hooks, 'oc-automation').length, 0)

  const child = { sessionID: 'oc-child', metadata: { displayText: '开启小白模式' }, prompt: { text: '开启小白模式' } }
  await prompt(child)
  assert.equal(loadState('oc-child').mode, 'pro', '子会话不得认作用户本人')
  assert.equal(nextSystem(hooks, 'oc-child').length, 0)

  const st = S.loadSession('oc-reminder', process.env)
  st.session.unresolved = true
  assert.equal(S.saveSession(st, process.env), true)
  const remindEv = { sessionID: 'oc-reminder', metadata: DESKTOP_METADATA('继续处理'), prompt: { text: '继续处理' } }
  await prompt(remindEv)
  assert.equal(remindEv.prompt.text, '继续处理', '提醒不得拼进用户原话')
  assert.equal(nextSystem(hooks, 'oc-reminder').length, 0)
  assert.equal(synthetic.length, 0, '未处理提醒只留在状态里，不再临时注入模型上下文')
})

test('自动激活成功后通过 synthetic 提示 Carlos 已启用，不改写原话也不改系统提示', async () => {
  const { context, hooks, synthetic } = makeContext()
  await triggerPlugin.setup(context)
  const prompt = hooks['session.prompt']
  assert.equal(typeof prompt, 'function')
  assert.equal(hooks['session.context'], undefined, '不得再注册 context 系统提示钩子')
  const text = '实现工作流门禁功能，修改代码并运行测试验证，修复bug和重构模块'
  const ev = { sessionID: 'oc-trigger-toast', metadata: DESKTOP_METADATA(text), prompt: { text } }
  await prompt(ev)
  assert.equal(ev.prompt.text, text)
  assert.equal(loadState('oc-trigger-toast').has_card || !!loadState('oc-trigger-toast').card, true)
  assert.equal(synthetic.length, 1, '激活提示走 synthetic')
  assert.match(synthetic[0].text, /Carlos 已启用/)
  assert.doesNotMatch(synthetic[0].text, /carlos_manage\(action:"status"\)|补齐 scope|占位任务卡/, '开卡提示只保留已启用确认，不追加流程/字段说明')
  assert.equal(nextSystem(hooks, 'oc-trigger-toast').length, 0)
})


test('OpenCode 子会话不自动激活占位卡，也不注入“Carlos 已启用”提示', async () => {
  const proj = path.join(TMP, 'child-skip-proj')
  fs.mkdirSync(proj, { recursive: true })
  const sid = 'oc-child-trigger'
  const { context, hooks, synthetic } = makeContext({ [sid]: { id: sid, parentID: 'parent-root' } }, proj)
  await triggerPlugin.setup(context)
  await hooks['session.prompt']({
    sessionID: sid,
    prompt: { text: '实现工作流门禁功能，修改代码并运行测试验证，修复bug和重构模块' },
  })
  const st = loadState(sid)
  assert.equal(!!st.card || st.has_card === true, false, '子会话不得自动新建占位任务卡')
  assert.equal(synthetic.length, 0, '子会话不得收到 Carlos 已启用提示')
  assert.equal(nextSystem(hooks, sid).length, 0)
})

test('OpenCode 多轮上下文：会话历史随触发检查传入，方案选择与承接短句可激活，无方案短句不误触', async () => {
  const proj = path.join(TMP, 'followup-plan-proj')
  fs.mkdirSync(proj, { recursive: true })
  const sid = 'oc-followup-plan'
  const { context, hooks, synthetic } = makeContext({
    [sid]: {
      id: sid,
      messages: [
        { type: 'user', text: '把旧的自动化脚本改成新的驱动' },
        { type: 'assistant', content: [{ type: 'text', text: '改造方案：方案 A 平滑替换 driver.py；方案 B 重写 driver.py 并同步测试。需要你确认。' }] },
        { type: 'user', text: '方案怎么选' },
      ],
    },
  }, proj)
  await triggerPlugin.setup(context)
  const prompt = hooks['session.prompt']
  await prompt({ sessionID: sid, metadata: DESKTOP_METADATA('用方案 B 吧'), prompt: { text: '用方案 B 吧' } })
  const st = loadState(sid)
  assert.equal(!!st.card || st.has_card === true, true, '有方案语境时的方案选择应激活占位卡')
  assert.ok(synthetic.some((s) => /Carlos 已启用/.test(s.text)), '激活提示通过 synthetic 送达')
  assert.equal(nextSystem(hooks, sid).length, 0)

  const noPlanProj = path.join(TMP, 'followup-noplan-proj')
  fs.mkdirSync(noPlanProj, { recursive: true })
  const noPlanSid = 'oc-followup-noplan'
  const noPlan = makeContext({
    [noPlanSid]: {
      id: noPlanSid,
      messages: [
        { type: 'user', text: '你好' },
        { type: 'assistant', content: [{ type: 'text', text: '你好，请问需要什么帮助？' }] },
      ],
    },
  }, noPlanProj)
  await triggerPlugin.setup(noPlan.context)
  await noPlan.hooks['session.prompt']({ sessionID: noPlanSid, prompt: { text: '改下' } })
  assert.equal(loadState(noPlanSid).card, null, '无方案语境的“改下”不得仅凭短句自动开卡')
})

test('检查点：仅信息性 audit_incomplete 不注入 synthetic、不改系统提示，只留待审清单；真实失败仍注入且去重', async () => {
  const proj = path.join(JUDGE_WORKSPACE, `oc-checkpoint-${process.pid}`)
  fs.rmSync(proj, { recursive: true, force: true })
  fs.mkdirSync(proj, { recursive: true })
  const { context, hooks, synthetic } = makeContext({}, proj)
  await judgePlugin.setup(context)
  const sid = 'oc-checkpoint-advisory'
  const prompt = hooks['session.prompt']
  const idle = hooks['session.experimental.idle']
  const before = hooks['tool.execute.before']
  assert.equal(typeof idle, 'function', '必须注册回合末钩子')
  assert.equal(typeof before, 'function', '必须注册工具写前钩子')
  await prompt({ sessionID: sid, metadata: DESKTOP_METADATA('改一下'), prompt: { text: '改一下' } })
  for (let i = 0; i < 55; i++) {
    const f = path.join(proj, `file_${i}.js`)
    fs.writeFileSync(f, 'const a = 1\n')
    await before({ sessionID: sid, agent: 'build', tool: 'write', input: { path: f, content: 'const a = 1\n' } })
  }
  await idle({ sessionID: sid, background: [] })
  assert.equal(synthetic.length, 0, '仅 audit_incomplete 不得新开 synthetic 轮')
  assert.equal(nextSystem(hooks, sid).length, 0, '也不得改系统提示')
  const pending = core.sessionSummary(sid, process.env).session.pendingWarnings
  assert.ok(pending.some((w) => w.code === 'audit_incomplete'), '信息性提醒应留在待审清单供状态查询')

  // 真实失败（新引入语法错误）仍走 synthetic 并保持去重；新写入后允许再提示。
  const proj2 = path.join(JUDGE_WORKSPACE, `oc-checkpoint-fail-${process.pid}`)
  fs.rmSync(proj2, { recursive: true, force: true })
  fs.mkdirSync(proj2, { recursive: true })
  const c2 = makeContext({}, proj2)
  await judgePlugin.setup(c2.context)
  const sid2 = 'oc-checkpoint-dedupe'
  const prompt2 = c2.hooks['session.prompt']
  const idle2 = c2.hooks['session.experimental.idle']
  const before2 = c2.hooks['tool.execute.before']
  await prompt2({ sessionID: sid2, metadata: DESKTOP_METADATA('改一下'), prompt: { text: '改一下' } })
  const bad = path.join(proj2, 'bad.js')
  await before2({ sessionID: sid2, agent: 'build', tool: 'write', input: { path: bad, content: 'const a = 1\n' } })
  fs.writeFileSync(bad, 'function (')
  await idle2({ sessionID: sid2, background: [] })
  assert.equal(c2.synthetic.length, 1, '首次检查点应注入一次反馈')
  assert.match(c2.synthetic[0].text, /\[Carlos 检查点\]/)
  await idle2({ sessionID: sid2, background: [] })
  assert.equal(c2.synthetic.length, 1, '相同检查点文本不得因 synthetic 新轮重复注入')

  const bad2 = path.join(proj2, 'bad2.js')
  await before2({ sessionID: sid2, agent: 'build', tool: 'write', input: { path: bad2, content: 'const b = 2\n' } })
  fs.writeFileSync(bad2, 'function (')
  await idle2({ sessionID: sid2, background: [] })
  assert.equal(c2.synthetic.length, 2, '有新写入后允许重新提示检查点')
})

test('carlos_manage 说明列出 mode 与会话绑定要求，避免模型猜参数或读错 unknown 旧卡', async () => {
  const { createFacadeTools } = await import('../src/handlers/facade.js')
  const TOOLS = createFacadeTools(() => ({}))
  const manage = TOOLS.find((t) => t.name === 'carlos_manage')
  assert.match(manage.description, /\bmode\b/, '说明应列出 mode 动作')
  assert.match(manage.description, /sessionId/, '说明应提示查/改当前会话需传 sessionId')
  for (const name of ['carlos_task', 'carlos_verify', 'carlos_review', 'carlos_manage']) {
    const t = TOOLS.find((x) => x.name === name)
    assert.match(t.inputSchema.properties.sessionId.description, /OpenCode.*sessionID|sessionId/, `${name} 的 sessionId 说明应提示 OpenCode 显式传值`)
  }
})

test('触发引擎真实对话复盘：方案选择/承接短句带上下文可触发，无方案短句不误触', async () => {
  const { TriggerEngine } = await import('../src/trigger.js')
  const cases = [
    ['用 uiautomation + 方案 B', [
      '帮我改造旧自动化脚本',
      '改造方案：方案 A 平滑替换 driver.py；方案 B 重写 driver.py 并同步测试。需要你确认。',
      '方案怎么选',
    ]],
    ['用方案1吧', [
      '我发现当前驱动读不到组织列表，方案 1 是局部截图 OCR（改 uia_ocr.py），方案 2 是模板匹配。你更倾向哪个？',
    ]],
    ['改下', [
      '改造方案：把读取逻辑改成纯 UI 树并同步更新 uia_client.py 与测试，切回 Build 模式后我立刻落代码。',
    ]],
    ['你你全部测试下', [
      '下一步实机联调准备（需要你确认）：新方案用 Python uiautomation 调整探测深度，可以把真实采集和 OA 回填加进 menu.py 并测试。',
    ]],
    ['在试试', [
      '优化方案：修改 prepare_batch，在 uia_client.py 中增加对话框等待并更新测试；已更新代码逻辑。',
    ]],
    ['修复这个 bug，不要提交', [
      '改造方案：修改 src/a.js 修复登录接口并运行测试。',
    ]],
    ['不要修改 README，只改 src/a.js 并运行测试', [
      '改造方案：修改 src/a.js 修复登录接口并运行测试。',
    ]],
    ['那跑一个全流程不要发送试试看', [
      '已把实机核实出的路径写进 uia_client.py 并完成测试；后续可做首条真实发送验收。还需要我帮你调整配置日期、或者做其他测试吗？',
    ]],
  ]
  for (const [text, recentMessages] of cases) {
    const res = TriggerEngine.processUserMessage(text, { sessionId: 'oc-replay-' + Math.random().toString(36).slice(2), recentMessages })
    assert.equal(res.decision, 'trigger', `带方案上下文应触发：${text}（实际 ${res.decision}/${res.score}）`)
  }
  for (const [text, recentMessages] of [
    ['改下', ['你好，请问需要什么帮助？']],
    ['用方案 B 吧', ['今天天气不错']],
    ['在试试', []],
    ['直接改吧', []],
    ['先别改代码，给我一个改造方案', []],
    ['那跑一个全流程不要发送试试看', []],
  ]) {
    const res = TriggerEngine.processUserMessage(text, { sessionId: 'oc-replay-neg-' + Math.random().toString(36).slice(2), recentMessages })
    assert.notEqual(res.decision, 'trigger', `无方案上下文不得自动触发：${text}（实际 ${res.decision}/${res.score}）`)
  }
})

test('四类故障统一三段提示：OpenCode 越界/敏感文件拦截与小白、专业两种说法', () => {
  fs.writeFileSync(path.join(PROJ, '.env'), 'SECRET=test\n')
  const card = { goal: '测试提示', quote: '用户原话', scope: ['app.js'], acceptance: ['通过'], verify: { cmd: 'node -e 0' }, env: { project: PROJ } }
  const st = { ...defaultState(), mode: 'guide', card, card_ts: Date.now(), last_user_ts: Date.now(), claimed: true }
  saveState('oc-guidance', st)

  for (const scene of ['verify_failed', 'scope_violation', 'sensitive_file', 'activation_pending']) {
    for (const mode of ['guide', 'pro']) {
      const text = friendlyGuidance(scene, { mode, file: '.env', files: ['.env'], missing: ['scope'] })
      assert.match(text, /【发生了什么】/, scene + '/' + mode)
      assert.match(text, /【为什么】/, scene + '/' + mode)
      assert.match(text, /【你现在该怎么做】/, scene + '/' + mode)
    }
  }

  const cred = core.onPermissionEvaluate({
    env: process.env, sid: 'oc-guidance', platform: 'test', agent: 'build', cwd: PROJ, mode: 'guide',
    action: 'edit', resources: ['.env'],
  })
  assert.equal(cred.action, 'nag')
  assert.equal(cred.code, 'credential_write')
  assert.match(cred.message, /【发生了什么】/, '小白模式也必须有三段提示')
  assert.ok(cred.message.includes('确认 ' + cred.confirmation.code), '确认方式仍必须交给用户')

  const scope = core.onPermissionEvaluate({
    env: process.env, sid: 'oc-guidance', platform: 'test', agent: 'build', cwd: PROJ, mode: 'guide',
    action: 'edit', resources: ['other.js'],
  })
  assert.equal(scope.action, 'nag')
  assert.equal(scope.code, 'scope_violation')
  assert.match(scope.message, /【你现在该怎么做】/)

  const allowed = core.onPermissionEvaluate({
    env: process.env, sid: 'oc-guidance', platform: 'test', agent: 'build', cwd: PROJ, mode: 'guide',
    action: 'edit', resources: ['app.js'],
  })
  assert.equal(allowed.action, 'allow', '授权范围内的文件仍正常放行')

  const auto = autoRuleDecision({ paths: ['.env'], root: PROJ, mode: 'guide' })
  assert.equal(auto.ok, false)
  assert.match(auto.reason, /【发生了什么】/)
  assert.match(auto.reason, /【你现在该怎么做】/)

  const actGuide = guideError({ mode: 'guide', card, activation_pending: ['acceptance', 'verify.cmd'] }, '激活占位卡尚未补齐（待补：acceptance、verify.cmd）')
  assert.match(actGuide.message, /【发生了什么】/)
  assert.match(actGuide.message, /【为什么】/)
  const actPro = guideError({ mode: 'pro', card, activation_pending: ['acceptance', 'verify.cmd'] }, '激活占位卡尚未补齐（待补：acceptance、verify.cmd）')
  assert.match(actPro, /【发生了什么】/)
  assert.match(actPro, /激活占位卡尚未补齐/)
})


const { TOOLS: infraTools } = await import('../src/handlers/infra-trigger.js')
const STRONG_TRIGGER_PROMPT = '实现工作流门禁功能，修改代码并运行测试验证，修复bug和重构模块'

function bindCard(sid, proj, goal, scope, ts, extra = {}) {
  saveState(sid, {
    ...defaultState(), mode: 'pro',
    card: { goal, quote: '测试', scope, acceptance: ['具体结果'], verify: { cmd: 'node -e "process.exit(0)"' }, env: { project: proj } },
    card_ts: ts, last_user_ts: ts, claimed: true,
    ...extra,
  })
}

// ---- OpenCode 写前 scope 解析（自有有效卡 → 唯一活跃卡；无快捷选择、无绑定） ----

test('自己的卡优先：当前会话已有可写有效任务卡时按自己的卡判定', () => {
  const proj = path.join(TMP, 'own-priority-proj')
  fs.mkdirSync(proj, { recursive: true })
  const now = Date.now()
  bindCard('oc-own', proj, '自己的卡', ['own.js'], now - 1000)
  bindCard('oc-other-active', proj, '另一张活跃卡', ['report.js'], now - 500)

  const denied = core.onPermissionEvaluate({
    sid: 'oc-own', platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['report.js'],
  })
  assert.equal(denied.action, 'nag', '应按自己的卡判定：report.js 不在 own.js 范围内')
  assert.equal(denied.code, 'scope_violation')
  const allowed = core.onPermissionEvaluate({
    sid: 'oc-own', platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['own.js'],
  })
  assert.equal(allowed.action, 'allow', '自己的卡范围内应放行')
})

test('只读兜底：唯一活跃卡自动补 sessionId；多卡返回歧义提示不猜卡；写操作仍拒绝', async () => {
  const roProj = path.join(TMP, 'ro-proj')
  fs.mkdirSync(roProj, { recursive: true })
  const now = Date.now()
  bindCard('ro-card-a', roProj, '只读兜底任务A', ['a.js'], now - 2000)
  const client = startMcpClient({
    entry: path.join(ROOT, 'src', 'index.js'),
    cwd: roProj,
    env: { CARLOS_FLOW_HOME: FLOW_HOME, CARLOS_FLOW_STATE_DIR: '' },
  })
  try {
    await client.initialize()
    const call = async (name, args) => {
      const rpc = await client.request('tools/call', { name, arguments: args }, 30000)
      assert.equal(rpc.error, undefined)
      return rpc.result
    }
    const one = await call('flow_status', {})
    assert.notEqual(one.structuredContent && one.structuredContent.code, 'SESSION_REQUIRED', '只读调用不得被要求 sessionId')
    assert.match(one.content[0].text, /只读兜底任务A/, '唯一活跃卡应自动补 sessionId 并返回该卡状态')

    bindCard('ro-card-b', roProj, '只读兜底任务B', ['b.js'], now - 1000)
    const two = await call('flow_status', {})
    assert.equal(two.isError, true, '多张活跃卡时只读兜底不得猜卡')
    assert.equal(two.structuredContent.code, 'SESSION_AMBIGUOUS')
    assert.match(two.content[0].text, /只读兜底任务A/)
    assert.match(two.content[0].text, /只读兜底任务B/)

    const write = await call('flow_add_user_msg', { text: '你好' })
    assert.equal(write.isError, true, '写操作缺 sessionId 必须继续拒绝')
    assert.equal(write.structuredContent.code, 'SESSION_REQUIRED')

    const explicit = await call('flow_status', { sessionId: 'ro-card-b' })
    assert.notEqual(explicit.isError, true, '显式 sessionId 优先，不受歧义影响')
    assert.match(explicit.content[0].text, /只读兜底任务B/)
  } finally {
    await client.close()
  }
})

test('活跃卡列表口径：stale / 完成 / PASS / 占位待补 / 空范围 / 超时均排除，按最近活跃倒序', () => {
  const listProj = path.join(TMP, 'bind-list-proj')
  fs.mkdirSync(listProj, { recursive: true })
  const now = Date.now()
  bindCard('list-active-old', listProj, '较早活跃', ['a.js'], now - 5000)
  bindCard('list-active-new', listProj, '最近活跃', ['b.js'], now - 1000)
  bindCard('list-stale', listProj, '过期卡', ['c.js'], now - 1000, { stale: true })
  bindCard('list-done', listProj, '完成卡', ['d.js'], now - 1000, { completed_ok: true })
  bindCard('list-pass', listProj, '通过卡', ['e.js'], now - 1000, { verdict: 'PASS' })
  bindCard('list-pending', listProj, '占位卡', ['f.js'], now - 1000, { activation_pending: ['acceptance'] })
  bindCard('list-empty', listProj, '空范围卡', [], now - 1000)
  bindCard('list-old', listProj, '超时卡', ['g.js'], now - 5 * 60 * 60 * 1000)
  bindCard('list-other', path.join(TMP, 'bind-list-other'), '别的项目', ['h.js'], now - 1000)
  const got = listActiveCardsForCwd(listProj, process.env, now)
  assert.deepEqual(got.map((c) => c.sid), ['list-active-new', 'list-active-old'])
})

test('单活跃卡解析：OpenCode 写前按唯一活跃卡 scope 判定；自有占位卡不阻断解析', () => {
  const proj = path.join(TMP, 'single-active-proj')
  fs.mkdirSync(proj, { recursive: true })
  const now = Date.now()
  bindCard('single-active-card', proj, '唯一活跃任务', ['allowed.js'], now - 1000)
  const sid = 'oc-single-unbound'

  assert.equal(core.resolveOpenCodeScopeCard(sid, proj, process.env, now)?.cardSid, 'single-active-card')
  const inside = core.onPermissionEvaluate({
    sid, platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['allowed.js'],
  })
  assert.equal(inside.action, 'allow', '唯一活跃卡授权范围内的写入应放行')
  const outside = core.onPermissionEvaluate({
    sid, platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['outside.js'],
  })
  assert.equal(outside.action, 'nag', '唯一活跃卡范围外的写入应被拦截')
  assert.equal(outside.code, 'scope_violation')

  // 自己的卡是待补齐占位卡（无可写范围）时，不得挡住唯一活跃卡的解析与拦截。
  saveState('oc-own-placeholder', {
    ...defaultState(), mode: 'pro',
    card: { goal: '待补占位卡', quote: '测试', scope: [], acceptance: [], verify: {}, env: { project: proj } },
    card_ts: now - 1000, last_user_ts: now - 1000, claimed: true,
    activation_pending: ['scope', 'acceptance', 'verify.cmd'],
  })
  assert.equal(core.resolveOpenCodeScopeCard('oc-own-placeholder', proj, process.env, now)?.cardSid, 'single-active-card')
  const phInside = core.onPermissionEvaluate({
    sid: 'oc-own-placeholder', platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['allowed.js'],
  })
  assert.equal(phInside.action, 'allow', '占位卡持有者仍应按项目唯一活跃卡放行授权文件')
  const phOutside = core.onPermissionEvaluate({
    sid: 'oc-own-placeholder', platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['outside.js'],
  })
  assert.equal(phOutside.action, 'nag', '占位卡不得让唯一活跃卡的越界拦截失效')
  assert.equal(phOutside.code, 'scope_violation')
})

test('多活跃卡未选：不猜卡，写前行为保持原样', () => {
  const proj = path.join(TMP, 'multi-active-proj')
  fs.mkdirSync(proj, { recursive: true })
  const now = Date.now()
  bindCard('multi-active-a', proj, '多卡任务A', ['a.js'], now - 2000)
  bindCard('multi-active-b', proj, '多卡任务B', ['b.js'], now - 1000)
  const sid = 'oc-multi-unselected'

  assert.equal(core.resolveOpenCodeScopeCard(sid, proj, process.env, now), null)
  for (const file of ['a.js', 'b.js', 'outside.js']) {
    const r = core.onPermissionEvaluate({
      sid, platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: [file],
    })
    assert.equal(r.action, 'allow', `多活跃卡未选择时不得擅自选卡：${file}`)
  }
})

test('有效期口径一致：card_ts 超 4 小时时 last_user_ts 新也不得作为候选或写前依据', () => {
  const proj = path.join(TMP, 'ttl-card-proj')
  fs.mkdirSync(proj, { recursive: true })
  const now = Date.now()
  bindCard('ttl-old-card', proj, '旧卡但最近有消息', ['a.js'], now - 5 * 60 * 60 * 1000, {
    last_user_ts: now - 1000,
  })

  assert.equal(listActiveCardsForCwd(proj, process.env, now).some((c) => c.sid === 'ttl-old-card'), false,
    'card_ts 超 4 小时的卡不得进入活跃候选')
  assert.equal(core.resolveOpenCodeScopeCard('oc-ttl-old', proj, process.env, now), null)
  const r = core.onPermissionEvaluate({
    sid: 'oc-ttl-old', platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['outside.js'],
  })
  assert.equal(r.action, 'allow', '失效卡不能继续作为唯一活跃卡生效')
})

test('单活跃卡已解析但目标解析不到 scope：按越界拦截，不静默跳过', () => {
  const proj = path.join(TMP, 'strict-single-proj')
  const other = path.join(TMP, 'strict-single-other')
  fs.mkdirSync(proj, { recursive: true })
  fs.mkdirSync(other, { recursive: true })
  const now = Date.now()
  bindCard('strict-single-card', proj, '唯一活跃卡', ['allowed.js'], now - 1000)

  const outsideTarget = path.join(other, 'outside.js')
  const r = core.onPermissionEvaluate({
    sid: 'oc-strict-single', platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: [outsideTarget],
  })
  assert.equal(r.action, 'nag', '唯一活跃卡已解析成功但目标在卡所属项目外时不得静默放行')
  assert.equal(r.code, 'scope_violation')
  const allowed = core.onPermissionEvaluate({
    sid: 'oc-strict-single', platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['allowed.js'],
  })
  assert.equal(allowed.action, 'allow')
})

test('兼容性：缺 goal/card_ts 的旧卡可用于写前 scope，但不得进入活跃候选', () => {
  const proj = path.join(TMP, 'legacy-opencode-proj')
  fs.mkdirSync(proj, { recursive: true })
  const runs = path.join(FLOW_HOME, 'gate-state', 'runs', 'legacy-opencode-card')
  fs.mkdirSync(runs, { recursive: true })
  fs.writeFileSync(path.join(runs, 'state.json'), JSON.stringify({
    card: { scope: ['allowed.js'], env: { project: proj } },
  }))
  const now = Date.now()
  assert.equal(listActiveCardsForCwd(proj, process.env, now).some((c) => c.sid === 'legacy-opencode-card'), false,
    '旧卡不得进入活跃候选列表')
  const ok = core.onPermissionEvaluate({
    sid: 'legacy-opencode-card', platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['allowed.js'],
  })
  assert.equal(ok.action, 'allow', '旧卡写前 scope 查找仍按 mtime 兜底识别授权文件')
  const bad = core.onPermissionEvaluate({
    sid: 'legacy-opencode-card', platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['outside.js'],
  })
  assert.equal(bad.action, 'nag', '旧卡越界写入仍应拦截')
  assert.equal(bad.code, 'scope_violation')
})

// ---- 移除快捷选择/绑定后的行为 ----

test('移除快捷选择：回复 1 不改写原话，不产生绑定表也没有快捷选择提示', async () => {
  const { context, hooks } = makeContext({}, PROJ)
  await judgePlugin.setup(context)
  const sid = 'oc-no-quick-choice'
  const bindingFile = path.join(FLOW_HOME, 'judge', 'opencode-bindings.json')
  const existed = fs.existsSync(bindingFile)
  const before = existed ? fs.readFileSync(bindingFile, 'utf8') : null

  for (const text of ['1', '2', '请继续检查并修复任务']) {
    const ev = { sessionID: sid, metadata: DESKTOP_METADATA(text), prompt: { text } }
    await hooks['session.prompt'](ev)
    assert.equal(ev.prompt.text, text, `用户消息不得被快捷选择改写：${text}`)
    assert.equal(nextSystem(hooks, sid).length, 0, '不得再出现快捷选择提示')
  }
  if (existed) assert.equal(fs.readFileSync(bindingFile, 'utf8'), before, '不读写遗留绑定表')
  else assert.equal(fs.existsSync(bindingFile), false, '不得新建绑定表')
})

test('遗留绑定表被忽略：存在 opencode-bindings.json 也不影响多卡写前判定', () => {
  const proj = path.join(TMP, 'legacy-binding-ignore-proj')
  fs.mkdirSync(proj, { recursive: true })
  const now = Date.now()
  bindCard('legacy-binding-card-a', proj, '旧绑定目标卡', ['target.js'], now - 1000)
  bindCard('legacy-binding-card-b', proj, '另一活跃卡', ['other.js'], now - 500)
  const judgeDir = path.join(FLOW_HOME, 'judge')
  fs.mkdirSync(judgeDir, { recursive: true })
  const bindingFile = path.join(judgeDir, 'opencode-bindings.json')
  const legacyContent = JSON.stringify({
    v: 1,
    bindings: { 'oc-legacy-binding': { cardSid: 'legacy-binding-card-a', ts: now } },
  })
  fs.writeFileSync(bindingFile, legacyContent)
  try {
    const r = core.onPermissionEvaluate({
      sid: 'oc-legacy-binding', platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['outside.js'],
    })
    assert.equal(r.action, 'allow', '旧绑定表不得再影响 OpenCode 写前判定')
    assert.equal(fs.readFileSync(bindingFile, 'utf8'), legacyContent, '不得读写或改写旧绑定表')
  } finally {
    fs.rmSync(bindingFile, { force: true })
  }
})

test('OpenCode 触发：项目已有 1 张活跃卡时不自动新建占位卡，提示候选且写前仍按该卡拦截', async () => {
  const proj = path.join(TMP, 'trigger-single-active-proj')
  fs.mkdirSync(proj, { recursive: true })
  const now = Date.now()
  bindCard('trigger-active-single-card', proj, '已有活跃卡任务', ['allowed.js'], now - 1000)
  const sid = 'oc-trigger-skip-single'
  const { context, hooks, synthetic } = makeContext({}, proj)
  await triggerPlugin.setup(context)
  const prompt = hooks['session.prompt']
  const ev = { sessionID: sid, metadata: DESKTOP_METADATA(STRONG_TRIGGER_PROMPT), prompt: { text: STRONG_TRIGGER_PROMPT } }
  await prompt(ev)
  assert.equal(Boolean(loadState(sid).card), false, '项目已有活跃卡时不得自动新建占位卡')
  const notice = synthetic.map((p) => p.text).join('\n')
  assert.equal(nextSystem(hooks, sid).length, 0, '不得改系统提示')
  assert.match(notice, /项目已有 1 张进行中的任务卡/)
  assert.match(notice, /已有活跃卡任务/)
  assert.match(notice, /trigger-active-single-card/)
  assert.match(notice, /allowed\.js/)
  assert.match(notice, /请在回复中简短告知用户/)
  assert.match(notice, /已有 1 张进行中的任务卡/)
  assert.match(notice, /本次没有自动新建占位卡/)
  assert.match(notice, /不要要求用户回复序号/)
  assert.doesNotMatch(notice, /回复数字|回复\s*[12]/)

  const blocked = core.onPermissionEvaluate({
    sid, platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['outside.js'],
  })
  assert.equal(blocked.action, 'nag')
  assert.equal(blocked.code, 'scope_violation')
  const allowed = core.onPermissionEvaluate({
    sid, platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['allowed.js'],
  })
  assert.equal(allowed.action, 'allow')
})

test('OpenCode 触发：项目已有多张活跃卡时不新建占位卡，提示全部候选且不猜卡', async () => {
  const proj = path.join(TMP, 'trigger-multi-active-proj')
  fs.mkdirSync(proj, { recursive: true })
  const now = Date.now()
  bindCard('trigger-active-card-a', proj, '活跃任务甲', ['a.js'], now - 2000)
  bindCard('trigger-active-card-b', proj, '活跃任务乙', ['b.js'], now - 1000)
  const sid = 'oc-trigger-skip-multi'
  const { context, hooks, synthetic } = makeContext({}, proj)
  await triggerPlugin.setup(context)
  const prompt = hooks['session.prompt']
  const ev = { sessionID: sid, metadata: DESKTOP_METADATA(STRONG_TRIGGER_PROMPT), prompt: { text: STRONG_TRIGGER_PROMPT } }
  await prompt(ev)
  assert.equal(Boolean(loadState(sid).card), false, '项目已有活跃卡时不得自动新建占位卡')
  const notice = synthetic.map((p) => p.text).join('\n')
  assert.equal(nextSystem(hooks, sid).length, 0, '不得改系统提示')
  assert.match(notice, /项目已有 2 张进行中的任务卡/)
  assert.match(notice, /活跃任务甲/)
  assert.match(notice, /活跃任务乙/)
  assert.match(notice, /trigger-active-card-a/)
  assert.match(notice, /trigger-active-card-b/)
  assert.match(notice, /请在回复中简短告知用户/)
  assert.match(notice, /已有 2 张进行中的任务卡/)
  assert.match(notice, /本次没有自动新建占位卡/)
  assert.match(notice, /不要要求用户回复序号/)
  assert.doesNotMatch(notice, /回复数字|回复\s*[12]/)
  assert.equal(core.resolveOpenCodeScopeCard(sid, proj, process.env, now), null, '多卡时不得猜卡')
  const r = core.onPermissionEvaluate({
    sid, platform: 'opencode', agent: 'build', cwd: proj, action: 'edit', resources: ['a.js'],
  })
  assert.equal(r.action, 'allow', '多卡未选择时不按任意一张卡拦截')
})

test('其它宿主调用 flow_trigger_check 不带 OpenCode 标记：项目已有活跃卡时仍按原行为自动开占位卡', async () => {
  const proj = path.join(TMP, 'trigger-other-host-proj')
  fs.mkdirSync(proj, { recursive: true })
  const now = Date.now()
  bindCard('other-host-active-card', proj, '其它宿主项目活跃卡', ['a.js'], now - 1000)
  const sid = 'other-host-trigger-check'
  const tool = infraTools.find((t) => t.name === 'flow_trigger_check')
  assert.ok(tool, '必须存在 flow_trigger_check')
  const out = await tool.handler({
    sessionId: sid, message: STRONG_TRIGGER_PROMPT, cwd: proj, execute: true,
  }, {})
  const data = JSON.parse(out.content[0].text)
  assert.equal(data.activated, true, '不带 OpenCode 标记时保持原有自动激活行为')
  assert.ok(loadState(sid).card, '应正常创建占位卡')
})

// ---- 性能：mtime 预筛与单活跃卡解析 ----

test('性能：listActiveCardsForCwd 按 mtime 预筛历史状态，只解析近期活跃文件', () => {
  const perfHome = path.join(TMP, 'perf-home')
  const perfProj = path.join(TMP, 'perf-proj')
  const perfRuns = path.join(perfHome, 'gate-state', 'runs')
  fs.mkdirSync(perfRuns, { recursive: true })
  fs.mkdirSync(perfProj, { recursive: true })
  const env = { ...process.env, CARLOS_FLOW_HOME: perfHome, CARLOS_FLOW_STATE_DIR: '' }
  const now = Date.now()
  const writeState = (sid, cardTs) => {
    const dir = path.join(perfRuns, sid)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      ...defaultState(), mode: 'pro',
      card: { goal: '性能任务-' + sid, scope: ['a.js'], env: { project: perfProj } },
      card_ts: cardTs, last_user_ts: cardTs, claimed: true,
    }))
    return path.join(dir, 'state.json')
  }
  const oldTime = new Date(now - 6 * 60 * 60 * 1000)
  for (let i = 0; i < 600; i++) {
    const file = writeState('perf-old-' + i, now - 6 * 60 * 60 * 1000)
    fs.utimesSync(file, oldTime, oldTime)
  }
  writeState('perf-active-old', now - 3000)
  writeState('perf-active-new', now - 1000)

  const origRead = fs.readFileSync
  const reads = []
  fs.readFileSync = function patchedReadFileSync(file, ...args) {
    reads.push(path.resolve(String(file)))
    return origRead.call(this, file, ...args)
  }
  let got
  const t0 = performance.now()
  try {
    got = listActiveCardsForCwd(perfProj, env, now)
  } finally {
    fs.readFileSync = origRead
  }
  const elapsed = performance.now() - t0
  assert.deepEqual(got.map((c) => c.sid), ['perf-active-new', 'perf-active-old'], '预筛后仍应准确识别全部近期活跃卡')
  const runReads = reads.filter((f) => f.startsWith(path.resolve(perfRuns) + path.sep))
  assert.equal(runReads.length, 2, '600 个陈旧状态应被 mtime 预筛跳过，只解析 2 个近期 state.json')
  assert.ok(!runReads.some((f) => f.includes('perf-old-')), '历史旧状态不得进入 JSON 解析')
  assert.ok(elapsed < 800, `跳过历史状态后应保持快速，实际 ${elapsed.toFixed(1)}ms`)
})

test('性能：OpenCode 单活跃卡解析不重复读取会话状态', () => {
  const dupHome = path.join(TMP, 'dup-perf-home')
  const dupProj = path.join(TMP, 'dup-perf-proj')
  const dupRuns = path.join(dupHome, 'gate-state', 'runs')
  const activeDir = path.join(dupRuns, 'dup-active-card')
  fs.mkdirSync(activeDir, { recursive: true })
  fs.mkdirSync(dupProj, { recursive: true })
  const env = { ...process.env, CARLOS_FLOW_HOME: dupHome, CARLOS_FLOW_STATE_DIR: '' }
  const now = Date.now()
  fs.writeFileSync(path.join(activeDir, 'state.json'), JSON.stringify({
    ...defaultState(), mode: 'pro',
    card: { goal: '重复读取测试', scope: ['a.js'], env: { project: dupProj } },
    card_ts: now - 1000, last_user_ts: now - 1000, claimed: true,
  }))

  const origRead = fs.readFileSync
  const reads = []
  fs.readFileSync = function patchedReadFileSync(file, ...args) {
    reads.push(path.resolve(String(file)))
    return origRead.call(this, file, ...args)
  }
  let resolved
  const t0 = performance.now()
  try {
    resolved = core.resolveOpenCodeScopeCard('oc-dup-unbound', dupProj, env, now)
  } finally {
    fs.readFileSync = origRead
  }
  const elapsed = performance.now() - t0
  assert.deepEqual(resolved, { cardSid: 'dup-active-card', source: 'single' })
  const count = (suffix) => reads.filter((f) => f.replace(/\\/g, '/').endsWith(suffix)).length
  assert.equal(count('/oc-dup-unbound/state.json'), 1, '当前会话状态只读取一次')
  assert.equal(count('/dup-active-card/state.json'), 1, '活跃卡状态只读取一次')
  assert.equal(count('/judge/opencode-bindings.json'), 0, '不再读取绑定表')
  assert.equal(reads.length, 2, '自有卡检查 + 唯一活跃卡解析共两次文件读取')
  assert.ok(elapsed < 500, `单次解析应保持快速，实际 ${elapsed.toFixed(1)}ms`)
})

test('边界：mtime 预筛安全余量覆盖 4h+5m 内偏差，超出余量则跳过', () => {
  const home = path.join(TMP, 'boundary-grace-home')
  const proj = path.join(TMP, 'boundary-grace-proj')
  const runs = path.join(home, 'gate-state', 'runs')
  fs.mkdirSync(runs, { recursive: true })
  fs.mkdirSync(proj, { recursive: true })
  const env = { ...process.env, CARLOS_FLOW_HOME: home, CARLOS_FLOW_STATE_DIR: '' }
  const now = Date.now()
  const write = (sid, ageMs) => {
    const dir = path.join(runs, sid)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'state.json')
    fs.writeFileSync(file, JSON.stringify({
      ...defaultState(), mode: 'pro',
      card: { goal: '时间边界任务-' + sid, scope: ['a.js'], env: { project: proj } },
      card_ts: now - 30_000, last_user_ts: now - 30_000, claimed: true,
    }))
    const mtime = new Date(now - ageMs)
    fs.utimesSync(file, mtime, mtime)
  }
  write('mtime-within-grace', CARD_TTL_MS + 60_000)
  write('mtime-beyond-grace', CARD_TTL_MS + 10 * 60_000)
  const got = listActiveCardsForCwd(proj, env, now)
  assert.deepEqual(got.map((c) => c.sid), ['mtime-within-grace'],
    '4h+5m 内应进入解析并由 card_ts 判定有效；超出余量按 mtime 预筛跳过')
})

test('边界：时钟回拨导致 mtime 在未来时仍应识别有效卡', () => {
  const home = path.join(TMP, 'boundary-future-home')
  const proj = path.join(TMP, 'boundary-future-proj')
  const runs = path.join(home, 'gate-state', 'runs')
  const activeDir = path.join(runs, 'mtime-future-card')
  fs.mkdirSync(activeDir, { recursive: true })
  fs.mkdirSync(proj, { recursive: true })
  const env = { ...process.env, CARLOS_FLOW_HOME: home, CARLOS_FLOW_STATE_DIR: '' }
  const now = Date.now()
  const file = path.join(activeDir, 'state.json')
  fs.writeFileSync(file, JSON.stringify({
    ...defaultState(), mode: 'pro',
    card: { goal: '未来 mtime 任务', scope: ['a.js'], env: { project: proj } },
    card_ts: now - 1000, last_user_ts: now - 1000, claimed: true,
  }))
  const future = new Date(now + 60 * 60 * 1000)
  fs.utimesSync(file, future, future)
  const got = listActiveCardsForCwd(proj, env, now)
  assert.deepEqual(got.map((c) => c.sid), ['mtime-future-card'],
    'mtime 在未来（now - mtime < 0）时不得被预筛跳过')
})

test('边界：旧状态经 saveState 续期刷新 mtime 后重新入选；仅更新 last_user_ts 不续期旧 card_ts', () => {
  const proj = path.join(TMP, 'boundary-renew-proj')
  fs.mkdirSync(proj, { recursive: true })
  const now = Date.now()
  const makeState = (goal, cardTs, lastUserTs) => ({
    ...defaultState(), mode: 'pro',
    card: { goal, scope: ['a.js'], env: { project: proj } },
    card_ts: cardTs, last_user_ts: lastUserTs, claimed: true,
  })
  const fileOf = (sid) => path.join(FLOW_HOME, 'gate-state', 'runs', sid, 'state.json')
  const oldMtime = new Date(now - 6 * 60 * 60 * 1000)
  const sidRenew = 'boundary-renew-via-save'
  const sidLastUser = 'boundary-last-user-only'

  // 1) 新 card_ts 续期：saveState 原子替换刷新 mtime 后应重新进入候选
  saveState(sidRenew, makeState('待续期旧状态', now - 5 * 60 * 60 * 1000, now - 5 * 60 * 60 * 1000))
  fs.utimesSync(fileOf(sidRenew), oldMtime, oldMtime)
  assert.equal(listActiveCardsForCwd(proj, process.env, now).some((c) => c.sid === sidRenew), false,
    '旧 mtime 的旧状态在续期前不入候选')
  saveState(sidRenew, makeState('已续期任务', now - 1000, now - 1000))
  assert.ok(fs.statSync(fileOf(sidRenew)).mtimeMs > oldMtime.getTime(), 'saveState 续期必须刷新 state.json mtime')
  assert.equal(listActiveCardsForCwd(proj, process.env, now).some((c) => c.sid === sidRenew), true,
    'card_ts 续期且 mtime 刷新后应重新进入候选')

  // 2) 仅 last_user_ts 更新：mtime 虽刷新可进入解析，但旧 card_ts 超 4h 仍应失效
  const oldCardTs = now - 5 * 60 * 60 * 1000
  saveState(sidLastUser, makeState('仅更新活跃时间', oldCardTs, oldCardTs))
  fs.utimesSync(fileOf(sidLastUser), oldMtime, oldMtime)
  saveState(sidLastUser, makeState('仅更新活跃时间', oldCardTs, now - 1000))
  assert.ok(fs.statSync(fileOf(sidLastUser)).mtimeMs > oldMtime.getTime(),
    '仅更新 last_user_ts 同样会刷新 mtime，确保会经过 card_ts 校验')
  assert.equal(listActiveCardsForCwd(proj, process.env, now).some((c) => c.sid === sidLastUser), false,
    'last_user_ts 不延长 card_ts 有效期，超过 4 小时仍应判定失效')
})

test('OpenCode 权限拒绝写入对应 block_kind；非工具权限动作不产生 unknown 观察', async () => {
  const { context, hooks } = makeContext({}, PROJ, { permission: true })
  await judgePlugin.setup(context)
  const evaluate = hooks['permission.evaluate']
  assert.equal(typeof evaluate, 'function')
  const envFile = path.join(PROJ, '.env')
  if (!fs.existsSync(envFile)) fs.writeFileSync(envFile, 'SECRET=test\n')
  const ev = { sessionID: 'oc-usage-kind', action: 'edit', resources: ['.env'], agent: 'build', effect: 'ask' }
  await evaluate(ev)
  assert.equal(ev.effect, 'deny')
  const usageDir = path.join(FLOW_HOME, 'gate-usage')
  const latestFile = () => {
    const files = fs.readdirSync(usageDir).filter((f) => f.endsWith('.jsonl')).sort()
    return path.join(usageDir, files[files.length - 1])
  }
  const readUsage = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  let rows = readUsage(latestFile())
  const denied = rows.find((e) => e.tool === 'edit' && e.outcome === 'deny' && e.platform === 'opencode')
  assert.ok(denied, '必须记录 edit deny 观察')
  assert.equal(denied.block_kind, 'system_protected', '凭证写入拒绝应映射为 system_protected')

  const shell = { sessionID: 'oc-usage-kind', action: 'shell', resources: ['git push origin main'], agent: 'build', effect: 'ask' }
  await evaluate(shell)
  assert.equal(shell.effect, 'deny')
  rows = readUsage(latestFile())
  const deniedShell = rows.find((e) => e.tool === 'shell' && e.outcome === 'deny' && e.platform === 'opencode')
  assert.equal(deniedShell?.block_kind, 'dangerous_shell')

  const before = readUsage(latestFile()).length
  const other = { sessionID: 'oc-usage-other', action: 'webfetch', resources: ['https://example.invalid'], agent: 'build', effect: 'ask' }
  await evaluate(other)
  assert.equal(readUsage(latestFile()).length, before, '非工具权限事件不得写入 unknown 观察')
})

test('OpenCode JSONC 配置：judge 读取 CARLOS_FLOW_HOME；trigger 在插件进程设置 opencode 平台槽', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-oc-jsonc-'))
  try {
    const xdg = path.join(tmp, 'xdg')
    const ocDir = path.join(xdg, 'opencode')
    const homeDir = path.join(tmp, 'flow-home')
    fs.mkdirSync(ocDir, { recursive: true })
    const cfg = `{
      // 用户 JSONC 注释
      "mcp": {
        "carlos-flow": {
          "command": ["node", ${JSON.stringify(path.join(ROOT, 'src', 'index.js'))}],
          "environment": { "CARLOS_FLOW_HOME": ${JSON.stringify(homeDir)} },
        },
      },
    }`
    fs.writeFileSync(path.join(ocDir, 'opencode.jsonc'), cfg)
    const script = `
      import { pathToFileURL } from 'node:url'
      const judge = (await import(pathToFileURL(${JSON.stringify(path.join(ROOT, 'plugins', 'carlos-flow-judge.js'))}))).default
      const trigger = (await import(pathToFileURL(${JSON.stringify(path.join(ROOT, 'plugins', 'carlos-flow-trigger.js'))}))).default
      const ctx = {
        location: { directory: ${JSON.stringify(PROJ)} },
        tool: { hook() {} },
        session: { hook() {}, get() {} },
        permission: { hook() {} },
      }
      await judge.setup(ctx)
      const homeAfterJudge = process.env.CARLOS_FLOW_HOME
      await trigger.setup(ctx)
      console.log(JSON.stringify({ homeAfterJudge, platform: globalThis[Symbol.for('carlos-flow.platform')] || null }))
    `
    const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, XDG_CONFIG_HOME: xdg, CARLOS_FLOW_ROOT: ROOT, CARLOS_JUDGE: '' }
    delete env.CARLOS_FLOW_HOME
    delete env.CARLOS_FLOW_STATE_DIR
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT, env, encoding: 'utf8', windowsHide: true, timeout: 30000,
    })
    assert.equal(res.status, 0, res.stderr)
    const out = JSON.parse(res.stdout.trim().split('\n').pop())
    assert.equal(out.homeAfterJudge, homeDir, 'judge 必须从 opencode.jsonc 读取 FLOW_HOME')
    assert.equal(out.platform, 'opencode', 'trigger 必须在插件进程设置平台槽')
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
})

test('OpenCode 触发插件调用自动开卡时，审计事件带 platform=opencode', async () => {
  const platformProj = path.join(TMP, 'proj-platform-audit')
  fs.mkdirSync(platformProj, { recursive: true })
  const { context, hooks } = makeContext({}, platformProj)
  await triggerPlugin.setup(context)
  const prompt = hooks['session.prompt']
  const text = '实现工作流门禁功能，修改代码并运行测试验证，修复bug和重构模块'
  await prompt({ sessionID: 'oc-platform-audit', metadata: DESKTOP_METADATA(text), prompt: { text } })
  const auditDir = path.join(FLOW_HOME, 'gate-audit')
  const files = fs.readdirSync(auditDir).filter((f) => f.endsWith('.jsonl')).sort()
  const rows = files.flatMap((f) => fs.readFileSync(path.join(auditDir, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)))
  const activation = rows.find((r) => r.type === 'run' && r.kind === 'activation' && r.sessionID === 'oc-platform-audit')
  assert.ok(activation, '必须有自动开卡审计记录')
  assert.equal(activation.platform, 'opencode', '触发调用必须把 OpenCode 平台归属写入审计')
})

test('OpenCode MCP 工具调用补全 sessionId 并记录 hook/agent；permission.evaluate 记录 decision_ms 且不重复', async () => {
  const proj = path.join(TMP, 'mcp-sid-proj')
  fs.mkdirSync(proj, { recursive: true })
  fs.writeFileSync(path.join(proj, 'normal.js'), 'export const v = 1\n')
  const { context, hooks } = makeContext({}, proj, { permission: true })
  await judgePlugin.setup(context)
  const before = hooks['tool.execute.before']
  const evaluate = hooks['permission.evaluate']
  assert.equal(typeof before, 'function')
  assert.equal(typeof evaluate, 'function')

  const usageDir = path.join(FLOW_HOME, 'gate-usage')
  const allRows = () => {
    const files = fs.readdirSync(usageDir).filter((f) => /\.jsonl$/.test(f)).sort()
    return files.flatMap((f) => fs.readFileSync(path.join(usageDir, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)))
  }
  const { createHmac } = await import('node:crypto')
  const refOf = (sid) => createHmac('sha256', fs.readFileSync(path.join(FLOW_HOME, 'usage-session.key'))).update(sid).digest('hex').slice(0, 12)

  const sid = 'oc-mcp-sid-binding'
  const payload = { sessionID: sid, agent: 'build', tool: 'carlos_task', input: { action: 'status' } }
  await before(payload)
  assert.equal(payload.input.sessionId, sid, 'execute.before 必须为 Carlos MCP 调用补全 sessionId')

  const prefixed = { sessionID: sid, agent: 'build', tool: 'carlos-flow_carlos_verify', input: { action: 'judge' } }
  await before(prefixed)
  assert.equal(prefixed.input.sessionId, sid, '带 MCP 前缀的 Carlos 工具名也要补全 sessionId')

  const explicit = { sessionID: sid, agent: 'build', tool: 'mcp__carlos-flow__carlos_manage', input: { action: 'status', sessionId: 'other-card-sid' } }
  await before(explicit)
  assert.equal(explicit.input.sessionId, 'other-card-sid', '显式传入的 sessionId 不得被覆盖')

  const frozenInput = Object.freeze({ action: 'status' })
  const frozenPayload = { sessionID: sid, agent: 'build', tool: 'carlos_manage', input: frozenInput }
  await before(frozenPayload)
  assert.notEqual(frozenPayload.input, frozenInput, '冻结参数时改用替换 payload.input 的方式绑定')
  assert.equal(frozenPayload.input.sessionId, sid, '替换后的参数仍应绑定 host sessionID')

  const ev = { sessionID: sid, action: 'read', resources: ['normal.js'], agent: 'build', effect: 'allow' }
  await evaluate(ev)
  assert.equal(ev.effect, 'allow')

  const rows = allRows()
  const ref = refOf(sid)
  const mcpRows = rows.filter((r) => r.platform === 'opencode' && r.hook === 'execute.before' && r.tool === 'carlos_task')
  assert.equal(mcpRows.length >= 1, true, 'MCP 调用必须写入 usage 观察')
  const taskRow = mcpRows[mcpRows.length - 1]
  assert.equal(taskRow.session_ref, ref, 'sessionId 必须绑定到 OpenCode host sessionID 的匿名编号')
  assert.equal(taskRow.agent, 'build')
  assert.equal(Number.isInteger(taskRow.decision_ms) && taskRow.decision_ms >= 0, true, '钩子必须记录 decision_ms')
  assert.equal(rows.filter((r) => r.tool === 'carlos_task' && r.session_ref === ref && r.hook === 'execute.before').length, 1, '同一次 MCP 调用只记一条（permission.evaluate 不重复记）')
  assert.equal(rows.some((r) => r.tool === 'carlos_verify' && r.session_ref === ref && r.hook === 'execute.before'), true, '带前缀工具名要归一为白名单工具')
  const readRow = rows.find((r) => r.tool === 'read' && r.hook === 'permission.evaluate' && r.session_ref === ref)
  assert.ok(readRow, 'permission.evaluate 的 read 记录必须带 hook/agent/decision_ms')
  assert.equal(readRow.agent, 'build')
  assert.equal(Number.isInteger(readRow.decision_ms) && readRow.decision_ms >= 0, true, 'permission.evaluate 必须写入 decision_ms')

  const placeholder = { sessionID: sid, agent: 'build', tool: 'carlos_task', input: { action: 'status', sessionId: '<当前会话ID>' } }
  await before(placeholder)
  assert.equal(placeholder.input.sessionId, sid, '技能占位符 sessionId 必须被覆盖为 host sessionID')
  const unknownSid = { sessionID: sid, agent: 'build', tool: 'carlos_task', input: { action: 'status', sessionId: 'unknown' } }
  await before(unknownSid)
  assert.equal(unknownSid.input.sessionId, sid, 'unknown/default 等占位词也必须被覆盖')
  const realOther = { sessionID: sid, agent: 'build', tool: 'carlos_task', input: { action: 'status', sessionId: 'ses_other_card' } }
  await before(realOther)
  assert.equal(realOther.input.sessionId, 'ses_other_card', '真实的其他任务卡 sessionId 必须保留')
})

test('OpenCode 权限 deny 兜底固定枚举 blocked，不再落 unknown', async () => {
  const { context, hooks } = makeContext({}, PROJ, { permission: true })
  await judgePlugin.setup(context)
  const evaluate = hooks['permission.evaluate']
  const sid = 'oc-usage-blocked-fallback'
  const ev = { sessionID: sid, action: 'read', resources: ['normal.js'], agent: 'build', effect: 'deny' }
  await evaluate(ev)
  assert.equal(ev.effect, 'deny')
  const usageDir = path.join(FLOW_HOME, 'gate-usage')
  const files = fs.readdirSync(usageDir).filter((f) => /\.jsonl$/.test(f)).sort()
  const rows = fs.readFileSync(path.join(usageDir, files[files.length - 1]), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const { createHmac } = await import('node:crypto')
  const ref = createHmac('sha256', fs.readFileSync(path.join(FLOW_HOME, 'usage-session.key'))).update(sid).digest('hex').slice(0, 12)
  const denyRow = rows.find((r) => r.tool === 'read' && r.outcome === 'deny' && r.platform === 'opencode' && r.session_ref === ref)
  assert.ok(denyRow, '宿主策略拒绝也必须写入 deny 观察')
  assert.equal(denyRow.block_kind, 'blocked', '未映射拒绝码必须以固定枚举 blocked 兜底')
  assert.notEqual(denyRow.block_kind, 'unknown', '拒绝原因不得再落 unknown')
})

test('公共出口：usage-events 统一导出 Carlos 工具名单/MCP 前缀解析与 block_kind 映射，插件不再复制', async () => {
  const imported = await import('../src/usage-events.cjs')
  const api = imported.default || imported
  assert.equal(api.CARLOS_MCP_TOOLS instanceof Set, true, '应导出公共工具名单集合')
  for (const name of ['carlos_task', 'carlos_verify', 'carlos_review', 'carlos_manage', 'flow_status', 'flow_advisory_guard']) {
    assert.equal(api.CARLOS_MCP_TOOLS.has(name), true, `公共名单应包含 ${name}`)
  }
  assert.equal(api.carlosMcpToolName('carlos-flow_carlos_task'), 'carlos_task')
  assert.equal(api.carlosMcpToolName('mcp__carlos-flow__carlos_manage'), 'carlos_manage')
  assert.equal(api.carlosMcpToolName('write'), null)
  assert.equal(api.BLOCK_KINDS instanceof Set, true, '应导出公共拦截类别集合')
  assert.equal(api.blockKindFor('credential_write'), 'system_protected')
  assert.equal(api.blockKindFor('gate_state_write'), 'system_tamper')
  assert.equal(api.blockKindFor('scope_violation'), 'scope_violation')
  assert.equal(api.blockKindFor('danger_shell'), 'dangerous_shell')
  assert.equal(api.blockKindFor('scale_escalation'), 'no_card_blocked')
  assert.equal(api.blockKindFor('not_mapped_code'), 'blocked')
  assert.equal(api.blockKindFor(undefined), 'blocked')
  assert.equal(api.blockKindFor('toString'), 'blocked', '原型链键不得泄漏函数/对象，必须兜底 blocked')
  assert.equal(api.blockKindFor('constructor'), 'blocked')
  assert.equal(api.blockKindFor('__proto__'), 'blocked')
  assert.equal(api.blockKindFor('hasOwnProperty'), 'blocked')

  const judgeSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'carlos-flow-judge.js'), 'utf8')
  assert.equal(judgeSrc.includes('const CARLOS_MCP_TOOLS'), false, '插件不得再复制工具名单')
  assert.equal(judgeSrc.includes('flow_advisory_guard'), false, '插件不得再内联 flow 工具名称清单')
  assert.equal(judgeSrc.includes('function blockKindFor(code) {'), true, '插件保留 blockKindFor 包装入口')
  assert.equal(judgeSrc.includes('usage-events.cjs'), true, '插件通过公共 usage-events 模块复用实现')
})
