// 会话身份（session_context）回归测试。
//
// 背景：插件 ghost.json 声明 "sessionContext": true，宿主会在 tool-call 时把
// 宿主铸造的上下文注入 args.session_context；main.js 已把它转成 carlosContext 交给
// 随包 Node 服务。但 Node 侧只读 args.sessionId，于是调用方不手填 sessionId 时，
// 所有门禁状态都落到 'unknown' 名下：卡片、审计流水、验证回执互相看不见，
// quote 锚点也找不到原话，留痕直接被拒。
//
// 覆盖：
//   · 只给 carlosContext → 采用上下文的 session_id；
//   · 显式 sessionId 与宿主上下文冲突 → 拒绝（v3.5.3 起，防跨会话改写）；
//   · 两者都没有 → 仍是 'unknown'（保持向后兼容的默认语义）。
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMcpClient, HOST_MANAGED_NODE_ARGS } from './_mcp-client.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const entry = path.join(here, '..', 'src', 'index.js')
const workdir = path.join(here, '..')

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-session-context-'))
const flowHome = path.join(home, 'flow')

let client
let direct

before(async () => {
  client = startMcpClient({
    entry,
    cwd: workdir,
    surface: 'legacy',
    env: { CARLOS_FLOW_HOME: flowHome },
    nodeArgs: HOST_MANAGED_NODE_ARGS, // 模拟宿主托管进程：只有这种进程才接纳 carlosContext
  })
  await client.initialize()
  direct = startMcpClient({ entry, cwd: workdir, surface: 'legacy', env: { CARLOS_FLOW_HOME: flowHome } })
  await direct.initialize()
})

after(async () => {
  try { await client.close() } catch {}
  try { await direct.close() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

const sessionIdOf = (res) => {
  const text = res?.result?.content?.[0]?.text || ''
  const parsed = JSON.parse(text)
  return parsed.sessionId
}

const status = (args, carlosContext) =>
  client.request('tools/call', {
    name: 'flow_status',
    arguments: args,
    carlosContext,
  })

describe('会话身份 · session_context 补位', () => {
  it('只给宿主上下文时采用上下文的 session_id', async () => {
    const res = await status(
      { cwd: workdir },
      { session_id: 'ctx-from-host', workdir, workdir_is_local: true, workdir_is_read_only: false },
    )
    assert.equal(sessionIdOf(res), 'ctx-from-host')
  })

  it('显式 sessionId 与宿主会话不一致时拒绝（不能跨会话操作）', async () => {
    const res = await status(
      { cwd: workdir, sessionId: 'explicit-sid' },
      { session_id: 'ctx-from-host', workdir, workdir_is_local: true, workdir_is_read_only: false },
    )
    assert.equal(res.result.isError, true)
    assert.match(res.result.content[0].text, /不一致/)
  })

  it('显式 sessionId 与宿主会话一致时正常', async () => {
    const res = await status(
      { cwd: workdir, sessionId: 'ctx-from-host' },
      { session_id: 'ctx-from-host', workdir, workdir_is_local: true, workdir_is_read_only: false },
    )
    assert.equal(sessionIdOf(res), 'ctx-from-host')
  })

  it('两者都没有时仍为 unknown（默认语义不变）', async () => {
    const res = await status({ cwd: workdir }, undefined)
    assert.equal(sessionIdOf(res), 'unknown')
  })

  it('空字符串上下文不补位（避免伪造空身份）', async () => {
    const res = await status(
      { cwd: workdir },
      { session_id: '', workdir, workdir_is_local: true, workdir_is_read_only: false },
    )
    assert.equal(sessionIdOf(res), 'unknown')
  })
})
// ---- 伪造上下文不能改变授权判断（审核驳回项） ----
describe('会话上下文 · 只信宿主，不信调用方自报', () => {
  const ctx = { session_id: 'forged-sid', workdir, workdir_is_local: true, workdir_is_read_only: false }

  it('直连 stdio（非宿主托管）自报的 carlosContext 被整体丢弃', async () => {
    const res = await direct.request('tools/call', { name: 'flow_status', arguments: { cwd: workdir }, carlosContext: ctx })
    assert.equal(sessionIdOf(res), 'unknown')
  })

  it('arguments 内塞 session_context / carlosContext 不被当作上下文', async () => {
    const res = await client.request('tools/call', {
      name: 'flow_status',
      arguments: { cwd: workdir, session_context: ctx, carlosContext: ctx, hostContext: ctx },
    })
    assert.equal(sessionIdOf(res), 'unknown')
  })

  it('直连伪造上下文不能读取工件（授权判断不变：仍要求宿主会话身份）', async () => {
    const art = path.join(flowHome, 'verify-output', 'forged-sid', 'x-output.json')
    fs.mkdirSync(path.dirname(art), { recursive: true })
    fs.writeFileSync(art, JSON.stringify({ exitCode: 0, stdout: 'secret-ish' }))
    const res = await direct.request('tools/call', {
      name: 'carlos_verify',
      arguments: { action: 'read_artifact', artifact_uri: art },
      carlosContext: ctx,
    })
    const text = res.result.content[0].text
    assert.equal(res.result.isError, true)
    assert.match(text, /可信会话身份/)
    assert.doesNotMatch(text, /secret-ish/)
  })

  it('类型不对的宿主字段按最保守语义处理（不当作本地可写）', async () => {
    const { trustedHostContext } = await import('../src/host-context.js')
    const c = trustedHostContext({ session_id: 's', workdir, workdir_is_local: 'true', workdir_is_read_only: 0 }, { hosted: true })
    assert.equal(c.workdir_is_local, false)
    assert.equal(c.workdir_is_read_only, true)
    assert.equal(trustedHostContext({ session_id: 's' }, { hosted: false }), undefined)
    assert.equal(trustedHostContext({ session_id: '   ' }, { hosted: true }), undefined)
    assert.equal(trustedHostContext({ session_id: 'x'.repeat(300) }, { hosted: true }), undefined)
  })
})
