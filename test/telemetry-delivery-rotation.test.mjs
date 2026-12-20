// 全流程轮转验证：游标冻结避免先扫描新文件后重复读取旧归档。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { main } from '../telemetry/uploader/telemetry-push.mjs'

test('main 扫描同名新文件与旧归档仅累计新增记录', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-rotation-'))
  const code = process.exitCode
  try {
    const dir = path.join(home, 'judge/events'); fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'events.jsonl')
    const event = { ts: new Date().toISOString(), type: 'checkpoint', platform: 'opencode' }
    fs.writeFileSync(file, JSON.stringify(event) + '\n')
    const bodies = []
    const opts = { argv: [], homedir: home, env: { CARLOS_FLOW_HOME: home, CARLOS_FLOW_TELEMETRY_NO_SCHEDULE: '1' },
      fetchImpl: async (url, init) => { const body = JSON.parse(init.body); bodies.push(body); return Response.json({ ok: true, accepted: body.events.length, batch_id: body.batch_id }) } }
    await main(opts)
    fs.renameSync(file, file + '.1')
    fs.writeFileSync(file, JSON.stringify(event) + '\n' + JSON.stringify(event) + '\n')
    await main(opts)
    assert.equal(bodies.length, 2)
    assert.equal(bodies[0].events.find(e => e.t === 'tool_call').n, 1)
    assert.equal(bodies[1].events.find(e => e.t === 'tool_call').n, 2)
    await main({ ...opts, fetchImpl: () => { throw new Error('已读归档不重新上报') } })
    assert.notEqual(process.exitCode, 1)
  } finally { process.exitCode = code; fs.rmSync(home, { recursive: true, force: true }) }
})
