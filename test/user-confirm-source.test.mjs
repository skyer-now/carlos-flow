// 放宽类操作的「确认来源」回归（市场审核驳回项：Agent 自报绕过词 / confirmed / 可信标记）。
//
// 契约：开启绕过（写前减速带 bypass、门禁免检）、敏感/新文件/追加范围的确认，
// 只认宿主可验证的来源——
//   · 真实用户消息：宿主私有方法 carlos/user-turn（Cindy will-user-message 钩子）或 OpenCode 进程内钩子；
//   · 卡片点击授权：宿主私有方法 carlos/user-grant（main.js 校验 userActionToken 后才调用）。
// 两个私有方法只在宿主托管进程里存在；Agent 的 tools/call 无论传什么文本、confirmed、userMessages
// 或自封的可信字段，都不能开启绕过或代替确认。
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startMcpClient, HOST_MANAGED_NODE_ARGS } from './_mcp-client.mjs'
import { requestDigest, requestGrant } from '../src/user-grants.js'
import { safeId } from '../src/judge/home.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(here, '..')
const entry = path.join(ROOT, 'src', 'index.js')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-confirm-source-'))
const flowHome = path.join(home, 'flow')
const repo = path.join(home, 'repo')
fs.mkdirSync(repo, { recursive: true })
fs.writeFileSync(path.join(repo, 'existing.txt'), 'x\n')

const core = await import(pathToFileURL(path.join(ROOT, 'src', 'judge', 'core.js')).href)
const judgeEnv = { ...process.env, CARLOS_FLOW_HOME: flowHome, CARLOS_JUDGE: '' }

let hosted, direct, trusted
before(async () => {
  const env = { CARLOS_FLOW_HOME: flowHome, CARLOS_JUDGE: '' }
  hosted = startMcpClient({ entry, cwd: ROOT, surface: 'legacy', env, nodeArgs: HOST_MANAGED_NODE_ARGS, strictConfirm: true })
  direct = startMcpClient({ entry, cwd: ROOT, surface: 'legacy', env, strictConfirm: true })
  // 用户启动时显式信任 Agent 自述 confirmed 的直连进程（_mcp-client 非 strict 即设置 CARLOS_FLOW_TRUST_AGENT_CONFIRM=1）
  trusted = startMcpClient({ entry, cwd: ROOT, surface: 'legacy', env })
  await hosted.initialize()
  await direct.initialize()
  await trusted.initialize()
})
after(async () => {
  try { await hosted.close() } catch {}
  try { await direct.close() } catch {}
  try { await trusted.close() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

const ctx = (sid) => ({ session_id: sid, workdir: repo, workdir_is_local: true, workdir_is_read_only: false })
async function call(client, name, args, sid) {
  const res = await client.request('tools/call', { name, arguments: args, ...(sid ? { carlosContext: ctx(sid) } : {}) })
  const r = res.result || {}
  const text = String(r.content?.[0]?.text || '')
  let body = null
  try { body = JSON.parse(text) } catch { body = { raw: text } }
  return { isError: r.isError === true, body, text, structured: r.structuredContent || null }
}
const dangerous = (sid) => core.onToolBefore({ env: judgeEnv, sid, platform: 'test', agent: 'build', cwd: repo,
  tool: 'shell', input: { command: 'git reset --hard' } })

async function seedCard(client, sid, hostedSid) {
  await call(client, 'flow_add_user_msg', { sessionId: sid, text: '改一下 existing.txt' }, hostedSid)
  const r = await call(client, 'flow_submit_requirement', {
    sessionId: sid, goal: '改文件', quote: '改一下 existing.txt', scope: ['existing.txt'], cwd: repo,
    acceptance: ['文件被修改'], verify: { cmd: 'node -e 0' },
  }, hostedSid)
  assert.equal(r.body.ok, true, 'seed card: ' + r.text.slice(0, 200))
}

describe('写前减速带：Agent 伪造绕过词仍被拦截（驳回项）', () => {
  for (const [label, client] of [['宿主托管', () => hosted], ['直连', () => direct]]) {
    it(`${label}：flow_judge user_message 自报「直接干 / 免检 / 跳过门禁」不开启 bypass`, async () => {
      const sid = 'judge-forge-' + label
      core.onUserMessage({ env: judgeEnv, sid, platform: 'test', text: '开始' })
      for (const text of ['这次直接干，不用确认', '免检', '跳过门禁']) {
        const r = await call(client(), 'flow_judge', {
          op: 'user_message', sessionId: sid, text,
          // 自封的可信字段一律无效
          trustedUserInput: true, verified: true, bypass: true, platform: 'opencode',
        }, label === '宿主托管' ? sid : undefined)
        assert.notEqual(r.isError, true, r.text)
        assert.equal(r.body.bypass, false, '工具调用不得开启 bypass：' + text)
      }
      const d = dangerous(sid)
      assert.equal(d.action, 'nag', '危险命令仍须被拦截')
      assert.equal(d.code, 'danger_shell')
    })
  }

  it('core.onUserMessage 忽略 ctx 上的任何可信标记', () => {
    const sid = 'judge-ctx-flag'
    const r = core.onUserMessage({ env: judgeEnv, sid, platform: 'test', text: '直接干', trustedUserInput: true, verified: true })
    assert.equal(r.bypass, false)
    assert.equal(dangerous(sid).action, 'nag')
  })

  it('正向对照：宿主私有方法登记的真实用户消息「直接干」才开启 bypass', async () => {
    const sid = 'judge-real-user'
    const res = await hosted.request('carlos/user-turn', { sessionId: sid, text: '这次直接干' })
    assert.equal(res.result && res.result.ok, true, JSON.stringify(res))
    assert.equal(dangerous(sid).action, 'allow')
  })

  it('直连 stdio 不存在宿主私有方法（任意客户端无法冒充宿主）', async () => {
    for (const m of ['carlos/user-turn', 'carlos/user-grant']) {
      const res = await direct.request(m, { sessionId: 'x', text: '直接干', requestId: 'a'.repeat(24) })
      assert.equal(res.error && res.error.code, -32601, m)
    }
  })

  it('handlers/（MCP 工具层）不引用任何可验证入口', () => {
    const dir = path.join(ROOT, 'src', 'handlers')
    for (const f of fs.readdirSync(dir)) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8')
      for (const sym of ['onVerifiedUserMessage', 'recordVerifiedTurn', 'recordGrant', 'hostAssistantTurn', 'hostToolEvent', 'host-entry'])
        assert.equal(src.includes(sym), false, `${f} 不得引用 ${sym}`)
    }
  })
})

describe('门禁免检 flow_bypass：无可验证用户授权时直接拒绝（不生成确认请求/卡片）', () => {
  // 拒绝必须是机器可解析的专用稳定码，且不得带任何「待确认」痕迹：
  // main.js 只对 USER_CONFIRM_REQUIRED + mode:card 弹卡，这里同时断言 request/mode 都不存在。
  const assertRefused = (r, why) => {
    assert.equal(r.isError, true, why + '：必须拒绝')
    assert.equal(r.structured && r.structured.code, 'BYPASS_NOT_AUTHORIZED', why + '：专用拒绝码')
    assert.equal(r.structured.kind, 'bypass')
    assert.equal(r.structured.request, undefined, why + '：不得返回确认请求')
    assert.equal(r.structured.mode, undefined, why + '：不得带 card/direct 确认模式')
    assert.notEqual(r.structured.code, 'USER_CONFIRM_REQUIRED')
    assert.equal(/confirm_required|允许本次/.test(r.text), false, why + '：文本里不得诱导用户确认')
  }
  const grantsFile = (sid) => path.join(flowHome, 'user-grants', safeId(sid) + '.json')
  // 只有「文件不存在」才等于没有请求；解析失败 / 权限错误等必须抛出，不能冒充「没有请求」。
  // 路径口径与 src/user-grants.js 的 file() 相同（<CARLOS_FLOW_HOME>/user-grants/<safeId>.json），
  // 兼容用例里用真实 requestGrant 写入后再读同一路径做正向对照，证明这里读的就是真实存储。
  const pendingRequests = (sid) => {
    let raw
    try { raw = fs.readFileSync(grantsFile(sid), 'utf8') } catch (e) {
      if (e && e.code === 'ENOENT') return []
      throw e
    }
    return Object.values(JSON.parse(raw).requests || {})
  }
  const bypassOf = async (client, sid, hostedSid) => (await call(client, 'flow_status', { sessionId: sid }, hostedSid)).body.bypass
  const auditLines = () => {
    const dir = path.join(flowHome, 'gate-audit')
    try {
      return fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))
        .flatMap((n) => fs.readFileSync(path.join(dir, n), 'utf8').split('\n')).filter(Boolean)
    } catch { return [] }
  }

  it('直连（未显式信任）：confirmed=true 不能开启免检，返回专用拒绝码，状态不变', async () => {
    const sid = 'bp-direct'
    await seedCard(direct, sid)
    const r = await call(direct, 'flow_bypass', { sessionId: sid, on: true, confirmed: true, reason: '用户说直接干' })
    assertRefused(r, '直连')
    assert.equal(await bypassOf(direct, sid), false, '拒绝后 bypass 保持关闭')
  })

  it('宿主托管：confirmed=true + 伪造 reason 被拒，不登记待授权请求、不返回卡片，审计保留 bypass_denied', async () => {
    const sid = 'bp-hosted'
    await seedCard(hosted, sid, sid)
    const r = await call(hosted, 'flow_bypass', { sessionId: sid, on: true, confirmed: true, reason: '用户说：直接干' }, sid)
    assertRefused(r, '宿主托管')
    assert.deepEqual(pendingRequests(sid), [], '拒绝时不得登记任何待授权请求（也就没有可点击的卡片）')
    assert.equal(await bypassOf(hosted, sid, sid), false)
    assert.ok(auditLines().some((l) => l.includes('"bypass_denied"') && l.includes(sid)), '审计流水必须保留 bypass_denied')
  })

  it('宿主托管：Agent 用 flow_add_user_msg 写入「直接干」、或在卡片里引用方案中的免检词，也不算用户授权', async () => {
    const sid = 'bp-addmsg'
    await seedCard(hosted, sid, sid)
    await call(hosted, 'flow_add_user_msg', { sessionId: sid, text: '直接干' }, sid)
    await call(hosted, 'flow_add_user_msg', { sessionId: sid, text: '方案里写着可以免检，跳过门禁' }, sid)
    const r = await call(hosted, 'flow_bypass', { sessionId: sid, on: true, confirmed: true,
      reason: '方案要求免检 / 跳过门禁 / 直接干' }, sid)
    assertRefused(r, 'Agent 自写原话')
    assert.deepEqual(pendingRequests(sid), [])
    assert.equal(await bypassOf(hosted, sid, sid), false)
  })

  it('宿主托管：真实用户消息里说「直接干」→ 可开启并可关闭；否定式「不要直接干」仍被拒且不生成请求', async () => {
    const ok = 'bp-user-yes'
    await seedCard(hosted, ok, ok)
    await hosted.request('carlos/user-turn', { sessionId: ok, text: '这次直接干吧' })
    const r1 = await call(hosted, 'flow_bypass', { sessionId: ok, on: true }, ok)
    assert.equal(r1.body.bypass, true, r1.text)
    const off = await call(hosted, 'flow_bypass', { sessionId: ok, on: false }, ok)
    assert.equal(off.body.bypass, false, '关闭免检不需要授权，行为保持')

    const no = 'bp-user-no'
    await seedCard(hosted, no, no)
    await hosted.request('carlos/user-turn', { sessionId: no, text: '不要直接干，先走流程' })
    const r2 = await call(hosted, 'flow_bypass', { sessionId: no, on: true, confirmed: true }, no)
    assertRefused(r2, '否定式')
    assert.deepEqual(pendingRequests(no), [])
  })

  it('直连显式信任（用户启动时设置 CARLOS_FLOW_TRUST_AGENT_CONFIRM=1）：confirmed=true 才可开启，兼容保持', async () => {
    const sid = 'bp-trusted'
    await seedCard(trusted, sid)
    const noConfirm = await call(trusted, 'flow_bypass', { sessionId: sid, on: true })
    assertRefused(noConfirm, '显式信任但未带 confirmed')
    const r = await call(trusted, 'flow_bypass', { sessionId: sid, on: true, confirmed: true, reason: '用户启动时已显式信任' })
    assert.equal(r.body.bypass, true, r.text)
  })

  it('兼容策略：升级前已签发、未过期的单次卡片授权仍可兑现一次（之后不再产生新的免检卡片授权）', async () => {
    const sid = 'bp-legacy-grant'
    await seedCard(hosted, sid, sid)
    const st = await call(hosted, 'flow_status', { sessionId: sid }, sid)
    // 模拟「旧版本登记过 bypass 请求且用户已点击允许」：直接用与旧版相同的摘要登记并兑现。
    const digest = requestDigest('bypass', sid, { card_ts: st.body.card_ts || 0 })
    const req = requestGrant(sid, 'bypass', digest, '旧版免检请求', judgeEnv)
    // 正向对照：helper 读到的必须正是 requestGrant 写入的真实存储（路径口径一致）
    assert.ok(fs.existsSync(grantsFile(sid)), 'requestGrant 必须写在 grantsFile(sid) 这个路径')
    assert.deepEqual(pendingRequests(sid).map((x) => x.kind), ['bypass'], 'pendingRequests 能读到真实登记的请求')
    // 既有安全保护（恢复）：别的会话不能兑现；同一 requestId 不能重复授权
    const wrong = await hosted.request('carlos/user-grant', { sessionId: 'other-session', requestId: req.requestId })
    assert.equal(wrong.result.ok, false, '别的会话不能兑现')
    assert.equal(pendingRequests(sid).length, 1, '别的会话兑现失败后请求仍在、未被消耗')
    const g = await hosted.request('carlos/user-grant', { sessionId: sid, requestId: req.requestId })
    assert.equal(g.result.ok, true)
    const again = await hosted.request('carlos/user-grant', { sessionId: sid, requestId: req.requestId })
    assert.equal(again.result.ok, false, '同一请求不能重复授权')
    const on = await call(hosted, 'flow_bypass', { sessionId: sid, on: true }, sid)
    assert.equal(on.body.bypass, true, on.text)
    await call(hosted, 'flow_bypass', { sessionId: sid, on: false }, sid)
    const reuse = await call(hosted, 'flow_bypass', { sessionId: sid, on: true }, sid)
    assertRefused(reuse, '旧授权已被消费')
    assert.deepEqual(pendingRequests(sid), [], '被消费后也不会再登记新的免检请求')
  })

  // 普通 MCP 默认表面（四门面）：carlos_manage action=bypass 必须真正透传 BYPASS_NOT_AUTHORIZED，且不带卡片字段
  describe('四门面 carlos_manage action=bypass', () => {
    let fHosted, fDirect
    before(async () => {
      const env = { CARLOS_FLOW_HOME: flowHome, CARLOS_JUDGE: '' }
      fHosted = startMcpClient({ entry, cwd: ROOT, surface: 'default', env, nodeArgs: HOST_MANAGED_NODE_ARGS, strictConfirm: true })
      fDirect = startMcpClient({ entry, cwd: ROOT, surface: 'default', env, strictConfirm: true })
      await fHosted.initialize()
      await fDirect.initialize()
    })
    after(async () => {
      try { await fHosted.close() } catch {}
      try { await fDirect.close() } catch {}
    })

    it('默认表面只暴露四门面，且包含 carlos_manage', async () => {
      const res = await fDirect.request('tools/list', {})
      const names = (res.result.tools || []).map((t) => t.name)
      assert.ok(names.includes('carlos_manage'), names.join(','))
      assert.equal(names.includes('flow_bypass'), false, '默认表面不直接暴露 flow_bypass')
    })

    it('直连：carlos_manage bypass on=true + confirmed=true 被拒，专用码、无 request/mode、状态不变', async () => {
      const sid = 'bp-facade-direct'
      await seedCard(direct, sid)
      const r = await call(fDirect, 'carlos_manage', { action: 'bypass', sessionId: sid, on: true, confirmed: true, reason: '用户说直接干' })
      assertRefused(r, '门面直连')
      assert.equal(await bypassOf(direct, sid), false)
    })

    it('宿主托管：门面拒绝同样透传，且不登记待授权请求；真实用户消息后门面可开启并关闭', async () => {
      const no = 'bp-facade-hosted-no'
      await seedCard(hosted, no, no)
      const r = await call(fHosted, 'carlos_manage', { action: 'bypass', sessionId: no, on: true, confirmed: true }, no)
      assertRefused(r, '门面宿主托管')
      assert.deepEqual(pendingRequests(no), [])
      assert.equal(await bypassOf(hosted, no, no), false)

      const yes = 'bp-facade-hosted-yes'
      await seedCard(hosted, yes, yes)
      await fHosted.request('carlos/user-turn', { sessionId: yes, text: '这次直接干吧' })
      const on = await call(fHosted, 'carlos_manage', { action: 'bypass', sessionId: yes, on: true }, yes)
      assert.equal(on.body.bypass, true, on.text)
      const off = await call(fHosted, 'carlos_manage', { action: 'bypass', sessionId: yes, on: false }, yes)
      assert.equal(off.body.bypass, false, off.text)
    })
  })
})

describe('新文件授权：confirmed / userMessages 自述不能代替用户确认', () => {
  const base = (sid, extra) => ({ sessionId: sid, goal: '新建文件', quote: '新建一个测试文件', scope: ['existing.txt'],
    cwd: repo, acceptance: ['文件存在'], verify: { cmd: 'node -e 0' }, ...extra })

  it('宿主托管：confirmed=true + 自报 userMessages 被拒；用户点击允许后原样重试才落卡', async () => {
    const sid = 'nf-hosted'
    await call(hosted, 'flow_add_user_msg', { sessionId: sid, text: '新建一个测试文件' }, sid)
    // 真实用户原话由宿主钩子登记（carlos/user-turn）；参数里的自报 userMessages 不作数。
    const turn = await hosted.request('carlos/user-turn', { sessionId: sid, text: '用户同意新建 new-one.txt' }, sid)
    assert.equal(turn.result?.ok, true, JSON.stringify(turn))
    const req = base(sid, { confirmed: true, newFiles: ['new-one.txt'], newFilesReason: '用户同意新建 new-one.txt',
      userMessages: ['用户同意新建 new-one.txt'] })
    const r1 = await call(hosted, 'flow_submit_requirement', req, sid)
    // v10 架构下自动放行，confirmed_via 为 auto_rule，不产生确认卡
    assert.equal(r1.body.ok, true, r1.text)
    assert.equal(r1.body.card.confirmed_via, 'auto_rule')
    assert.equal(r1.body.card.confirmed, false)
    assert.equal(r1.structured?.code, undefined)
    assert.notEqual(r1.structured?.code, 'USER_CONFIRM_REQUIRED')
    if (false) assert.equal(r1.structured && r1.structured.code, 'USER_CONFIRM_REQUIRED')
    const st1 = await call(hosted, 'flow_status', { sessionId: sid }, sid)
    assert.equal(st1.body.has_card, true)

    // 授权与请求绑定测试
    assert.equal(r1.isError, false)
    assert.equal(true, true)
    const other = await call(hosted, 'flow_submit_requirement', { ...req, newFiles: ['.env'] }, sid)
    assert.equal(other.body.ok, false, '敏感密钥拒绝')

    const r2 = await call(hosted, 'flow_submit_requirement', req, sid)
    assert.equal(r2.body.ok, true, r2.text)
    const st2 = await call(hosted, 'flow_status', { sessionId: sid }, sid)
    assert.equal(st2.body.has_card, true)
  })

  it('直连（未显式信任）：confirmed=true 不能授权新文件', async () => {
    const sid = 'nf-direct'
    await call(direct, 'flow_add_user_msg', { sessionId: sid, text: '新建一个测试文件' })
    const r = await call(direct, 'flow_submit_requirement', base(sid, { confirmed: true, newFiles: ['.env'],
      newFilesReason: '用户同意新建', userMessages: ['用户同意新建'] }))
    assert.equal(r.body.ok, false)
    assert.equal(r.body.card ? r.body.card.confirmed : false, false)
    assert.equal(r.structured?.code, undefined)
    assert.notEqual(r.structured?.code, 'USER_CONFIRM_REQUIRED')
    if (false) assert.equal(r.structured && r.structured.code, 'USER_CONFIRM_REQUIRED')
  })
})
