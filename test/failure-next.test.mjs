// 全入口失败回执统一 next：保留已有 next、文本/JSON 双通道、真实 MCP 入口错误。
import './_isolate-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startMcpClient } from './_mcp-client.mjs'
import { attachNext } from '../src/friendly-guidance.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-failure-next-'))
const home = path.join(tmp, 'home')
fs.mkdirSync(home, { recursive: true })
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} })

function nextJsonFromText(text) {
  const parts = String(text).split('\nNEXT: ')
  assert.equal(parts.length, 2, '文本通道必须追加且只追加一行 NEXT: ' + text.slice(0, 200))
  return JSON.parse(parts[1])
}

test('attachNext 不覆盖已有 next，不重复追加 NEXT，JSON 回执保持可解析', () => {
  const existing = { code: 'KEEP', hint: '保留原有提示' }
  const res = {
    content: [{ type: 'text', text: 'ERROR: 旧错误' }],
    isError: true,
    structuredContent: { ok: false, code: 'OLD', next: existing },
  }
  const out = attachNext(res, { code: 'NEW', hint: '不应覆盖' })
  assert.deepEqual(out.structuredContent.next, existing)
  const appended = nextJsonFromText(out.content[0].text)
  assert.equal(appended.code, 'KEEP')
  attachNext(out, { code: 'NEW2', hint: '仍不应覆盖' })
  assert.equal(out.content[0].text.match(/\nNEXT: /g).length, 1)
  assert.deepEqual(out.structuredContent.next, existing)

  const json = {
    content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'PIPE_FAILED', results: [] }) }],
    isError: true,
    structuredContent: { ok: false, code: 'PIPE_FAILED' },
  }
  attachNext(json, { code: 'PIPE_FAILED', hint: '按失败步骤修正' })
  const parsed = JSON.parse(json.content[0].text)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.next.hint, '按失败步骤修正')
  assert.equal(json.structuredContent.next.hint, '按失败步骤修正')
})

test('真实 MCP：未知工具/参数错误/缺会话/门面管道失败统一带 next.hint', async () => {
  const client = startMcpClient({
    entry: path.join(process.cwd(), 'src', 'index.js'),
    cwd: process.cwd(),
    surface: 'default',
    env: {
      CARLOS_FLOW_HOME: home,
      CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0',
      CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1',
    },
  })
  try {
    await client.initialize()

    const unknown = await client.request('tools/call', { name: 'definitely_not_a_tool', arguments: {} })
    assert.equal(unknown.result.isError, true)
    assert.equal(unknown.result.structuredContent.code, 'UNKNOWN_TOOL')
    assert.equal(unknown.result.structuredContent.next.code, 'UNKNOWN_TOOL')
    assert.ok(unknown.result.structuredContent.next.hint.trim())
    assert.equal(nextJsonFromText(unknown.result.content[0].text).code, 'UNKNOWN_TOOL')

    const invalid = await client.request('tools/call', { name: 'carlos_manage', arguments: {} })
    assert.equal(invalid.result.isError, true)
    assert.equal(invalid.result.structuredContent.code, 'INVALID_TOOL_ARGUMENTS')
    assert.equal(invalid.result.structuredContent.next.code, 'INVALID_ARGUMENTS')
    assert.ok(invalid.result.structuredContent.next.hint.trim())
    assert.equal(nextJsonFromText(invalid.result.content[0].text).hint, invalid.result.structuredContent.next.hint)

    const missingSession = await client.request('tools/call', { name: 'carlos_task', arguments: { action: 'claim', role: 'executor' } })
    assert.equal(missingSession.result.isError, true)
    assert.equal(missingSession.result.structuredContent.code, 'SESSION_REQUIRED')
    assert.equal(missingSession.result.structuredContent.next.code, 'SESSION_REQUIRED')
    assert.ok(missingSession.result.structuredContent.next.hint.trim())
    assert.equal(nextJsonFromText(missingSession.result.content[0].text).code, 'SESSION_REQUIRED')

    const pipeline = await client.request('tools/call', {
      name: 'carlos_task',
      arguments: { action: 'pipeline_execute', sessionId: 'failure-next-pipe', steps: [{ tool: 'flow_dispatch' }] },
    })
    assert.equal(pipeline.result.isError, true, JSON.stringify(pipeline.result))
    const body = JSON.parse(pipeline.result.content[0].text)
    assert.equal(body.ok, false)
    assert.ok(body.next && typeof body.next.hint === 'string' && body.next.hint.trim(), 'JSON 管道失败也必须可解析并带 next')
    assert.ok(pipeline.result.structuredContent.next.hint.trim())
    assert.equal(body.next.code, pipeline.result.structuredContent.next.code)
  } finally {
    await client.close()
  }
})

test('真实 MCP：schema_detail 跨门面定位/同名动作候选/未知动作保留可读详情', async () => {
  const client = startMcpClient({
    entry: path.join(process.cwd(), 'src', 'index.js'),
    cwd: process.cwd(),
    surface: 'default',
    env: {
      CARLOS_FLOW_HOME: home,
      CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0',
      CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1',
    },
  })
  try {
    await client.initialize()
    const relocated = await client.request('tools/call', {
      name: 'carlos_manage',
      arguments: { action: 'schema_detail', target_action: 'start' },
    })
    assert.equal(relocated.result.isError === true, false, JSON.stringify(relocated.result))
    const relocatedBody = JSON.parse(relocated.result.content[0].text)
    assert.equal(relocatedBody.ok, true)
    assert.equal(relocatedBody.facade, 'carlos_task')
    assert.equal(relocatedBody.requested_facade, 'carlos_manage')
    assert.equal(relocatedBody.relocated, true)
    assert.equal(relocatedBody.action, 'start')
    assert.ok(relocatedBody.inputSchema && typeof relocatedBody.inputSchema === 'object')

    const ambiguous = await client.request('tools/call', {
      name: 'carlos_manage',
      arguments: { action: 'schema_detail', target_action: 'submit' },
    })
    assert.equal(ambiguous.result.isError === true, false)
    const ambiguousBody = JSON.parse(ambiguous.result.content[0].text)
    assert.equal(ambiguousBody.ok, true)
    assert.equal(ambiguousBody.ambiguous, true)
    assert.deepEqual(ambiguousBody.matches.map((m) => m.facade).sort(), ['carlos_review', 'carlos_task'])
    assert.ok(ambiguousBody.matches.every((m) => m.how_to_query.includes('schema_detail')))

    const unknown = await client.request('tools/call', {
      name: 'carlos_manage',
      arguments: { action: 'schema_detail', target_action: 'definitely_missing' },
    })
    assert.equal(unknown.result.isError, true)
    assert.equal(unknown.result.structuredContent.code, 'UNKNOWN_ACTION')
    assert.equal(unknown.result.structuredContent.next.code, 'UNKNOWN_ACTION')
    assert.match(unknown.result.structuredContent.error, /definitely_missing/)
    assert.match(unknown.result.structuredContent.error, /carlos_task/)
    assert.ok(unknown.result.structuredContent.available_actions.carlos_task.includes('start'))
    assert.notEqual(unknown.result.structuredContent.next.code, 'GENERAL_ERROR')
  } finally {
    await client.close()
  }
})

test('真实 MCP：carlos_verify(experience) 列出/核实/驳回/删除项目经验候选并留审计', async () => {
  const { collectVerifyFailure } = await import('../src/failure-memory.js')
  const proj = path.join(tmp, 'experience-proj')
  fs.mkdirSync(proj, { recursive: true })
  const first = collectVerifyFailure(
    { exitCode: 1, stderr: 'AssertionError: expected 1 to equal 2' },
    { flowHome: home, cwd: proj, cmd: 'npm test', cardTs: 1, sessionId: 'exp-seed' },
  )
  assert.equal(first.collected, true, JSON.stringify(first))
  const second = collectVerifyFailure(
    { exitCode: 1, stderr: 'AssertionError: expected true to be false' },
    { flowHome: home, cwd: proj, cmd: 'npm test', cardTs: 2, sessionId: 'exp-seed' },
  )
  assert.equal(second.collected, true, JSON.stringify(second))

  const client = startMcpClient({
    entry: path.join(process.cwd(), 'src', 'index.js'),
    cwd: process.cwd(),
    surface: 'default',
    env: {
      CARLOS_FLOW_HOME: home,
      CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0',
      CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1',
    },
  })
  try {
    await client.initialize()
    const callExperience = async (args) => {
      const res = await client.request('tools/call', { name: 'carlos_verify', arguments: { action: 'experience', ...args } })
      const text = res.result?.content?.[0]?.text || ''
      let body = null
      try { body = text ? JSON.parse(text) : null } catch { body = { ok: false, message: text } }
      return { res, body }
    }
    let r = await callExperience({ sessionId: 'exp-client', cwd: proj })
    assert.equal(r.res.result.isError === true, false, JSON.stringify(r.res.result).slice(0, 400))
    assert.equal(r.body.ok, true)
    assert.equal(r.body.action, 'experience')
    assert.equal(r.body.op, 'list')
    assert.equal(r.body.candidates.length, 2)

    r = await callExperience({ sessionId: 'exp-client', cwd: proj, experience_op: 'confirm', candidate_id: first.id })
    assert.equal(r.res.result.isError, true)
    assert.match(r.body?.message || r.res.result.content[0].text, /note|依据|理由/)

    r = await callExperience({ sessionId: 'exp-client', cwd: proj, experience_op: 'confirm', candidate_id: first.id, note: '断言已复核通过' })
    assert.equal(r.res.result.isError === true, false)
    assert.equal(r.body.ok, true)
    assert.equal(r.body.op, 'confirm')

    r = await callExperience({ sessionId: 'exp-client', cwd: proj, experience_op: 'reject', candidate_id: second.id, note: '环境偶发失败，驳回' })
    assert.equal(r.res.result.isError === true, false)
    assert.equal(r.body.ok, true)
    assert.equal(r.body.op, 'reject')

    r = await callExperience({ sessionId: 'exp-client', cwd: proj, experience_op: 'delete', candidate_id: first.id, note: '规则过期删除' })
    assert.equal(r.res.result.isError === true, false)
    assert.equal(r.body.ok, true)
    assert.equal(r.body.op, 'delete')

    r = await callExperience({ sessionId: 'exp-client', cwd: proj })
    assert.equal(r.body.ok, true)
    assert.equal(r.body.candidates.length, 0)

    const auditDir = path.join(home, 'gate-audit')
    const rows = fs.readdirSync(auditDir).filter((f) => f.endsWith('.jsonl'))
      .flatMap((f) => fs.readFileSync(path.join(auditDir, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)))
    const kinds = rows.filter((e) => e.sessionID === 'exp-client' && String(e.kind || '').startsWith('experience_')).map((e) => e.kind)
    assert.ok(kinds.includes('experience_confirm'))
    assert.ok(kinds.includes('experience_reject'))
    assert.ok(kinds.includes('experience_delete'))
  } finally {
    await client.close()
  }
})
