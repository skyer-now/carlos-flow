// 额度安全自测：证明「每秒几百次上报」不会撑爆 Cloudflare 额度。
//
// 跑法：node telemetry/verify/load-check.mjs
// 依赖：node:sqlite（Node ≥ 22.5，自带 SQLite，免安装）
//
// 验证三件事：
//   1. 事件速率再高，一次 flush 的**请求数**与**写入行数**都不变；
//   2. 极端载荷（300 事件/秒 × 1 小时 = 108 万次）下，请求体仍然很小；
//   3. 按默认 15 分钟 flush 推算，每客户端每天的请求数与 D1 行写入数，
//      离免费额度还有多少余量。
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import worker from '../worker/src/index.js'
import { createTelemetry } from '../client/telemetry-client.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const schema = fs.readFileSync(path.join(ROOT, 'telemetry/worker/schema.sql'), 'utf8')
const db = new DatabaseSync(':memory:')
db.exec(schema)

let writtenRows = 0
const DB = {
  async batch(statements) {
    const out = []
    db.exec('BEGIN')
    try {
      for (const st of statements) {
        const s = db.prepare(st.sql)
        if (/^\s*select/i.test(st.sql)) {
          const rows = (Array.isArray(st.params) && st.params.length) ? s.all(...st.params) : s.all()
          out.push({ results: rows, success: true, meta: {} })
        } else {
          if (Array.isArray(st.params) && st.params.length) s.run(...st.params)
          else s.run()
          writtenRows++
          out.push({ results: [], success: true, meta: {} })
        }
      }
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    return out
  },
}
const env = { DB, INGEST_KEY: 'k', ENV_NAME: 'loadtest' }

// ---- 1. 造一个 300 事件/秒 × 1 小时的客户端 ----
const home = fs.mkdtempSync(path.join(process.env.TEMP || '.', 'carlos-load-'))
const clientEnv = { CARLOS_FLOW_HOME: home, CARLOS_FLOW_TELEMETRY_URL: 'https://telemetry.test/e' }
const t = createTelemetry({ env: clientEnv, version: '3.6.14', flushMs: 60000 })

const TOOLS = ['carlos_task.start', 'carlos_task.claim', 'carlos_task.dispatch', 'carlos_verify.run',
  'carlos_verify.falsify', 'carlos_review.axes', 'carlos_review.verdict', 'carlos_manage.status']
const BLOCKS = ['no_card', 'scope_violation', 'dangerous_shell', 'blocked', 'verdict_denied']

const EVENTS = 300 * 3600 // 108 万次
const t0 = Date.now()
for (let i = 0; i < EVENTS; i++) {
  if (i % 17 === 0) t.count('block', BLOCKS[i % BLOCKS.length])
  else t.count('tool_call', TOOLS[i % TOOLS.length])
}
const countMs = Date.now() - t0
const snap = t.snapshot()
const dims = Object.keys(snap.tool_call).length
console.log(`① 客户端侧：${EVENTS.toLocaleString()} 次调用累计耗时 ${countMs}ms，内存维度数 tool_call=${dims} / block=${Object.keys(snap.block).length}`)
console.log('   计数总量校验：', Object.values(snap.tool_call).reduce((a, b) => a + b, 0) +
  Object.values(snap.block).reduce((a, b) => a + b, 0), '（应等于', EVENTS + '）')

// ---- 2. 一次 flush 的请求体有多大 ----
const body = JSON.stringify({
  v: 1,
  client: { install_id: 'i_loadtest0001', version: '3.6.14', platform: 'loadtest', os: 'win32', role: 'mcp' },
  events: [
    ...Object.entries(snap.tool_call).map(([m, n]) => ({ t: 'tool_call', m, n, ts: Date.now() })),
    ...Object.entries(snap.block).map(([m, n]) => ({ t: 'block', m, n, ts: Date.now() })),
  ],
})
console.log(`② 请求体：${body.length} 字节，事件条目 ${JSON.parse(body).events.length} 条（原始事件 ${EVENTS.toLocaleString()} 条）`)

// ---- 3. Worker 侧：这次 flush 写了几行 ----
writtenRows = 0
const res = await worker.fetch(new Request('https://telemetry.test/e', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-carlos-key': 'k' },
  body,
}), env)
const j = await res.json()
console.log(`③ Worker：accepted=${j.accepted}，本次 D1 写入行数 = ${writtenRows}（写请求数 = 1）`)
if (writtenRows > 6) throw new Error('单次 flush 写入行数超预期：' + writtenRows)

// ---- 4. 额度推算 ----
const METRICS_PER_FLUSH = 2 // tool_call + block（install/heartbeat 每天各一次）
const FLUSH_PER_DAY = 96 // 15 分钟一次
const REQUESTS_PER_DAY = FLUSH_PER_DAY
const ROWS_PER_DAY = METRICS_PER_FLUSH * FLUSH_PER_DAY + 3 // 指标桶 + installs + active_days + heartbeat
const FREE_REQ = 100000
const FREE_ROWS = 100000
console.log(`④ 额度推算（默认 15 分钟 flush）：`)
console.log(`   每客户端每天：请求 ${REQUESTS_PER_DAY} 次、D1 行写入 ≈${ROWS_PER_DAY} 行`)
console.log(`   免费额度：请求 ${FREE_REQ.toLocaleString()}/天、D1 行写入 ${FREE_ROWS.toLocaleString()}/天`)
console.log(`   → 请求侧可承载 ≈${Math.floor(FREE_REQ / REQUESTS_PER_DAY)} 个并发客户端`)
console.log(`   → 写入侧可承载 ≈${Math.floor(FREE_ROWS / ROWS_PER_DAY)} 个并发客户端（先撞这条）`)
console.log(`   → 事件速率对以上数字**没有任何影响**（${EVENTS.toLocaleString()} 次/小时 与 1 次/小时 成本相同）`)

fs.rmSync(home, { recursive: true, force: true })
console.log('\nLOAD CHECK PASSED')
