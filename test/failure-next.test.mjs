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
