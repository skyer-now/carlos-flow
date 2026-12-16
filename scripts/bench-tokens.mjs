// 上下文成本基准（可复跑）——把 README 里的「省上下文」数字变成能自己跑出来的证据。
//
// 为什么需要它：
//   README 首页曾引用 97.1% / 89.9% 这类降幅，但仓库里没有对应脚本，
//   读者无法复核，维护者也无法在改动后确认数字是否还成立。
//
// 度量口径（两种都给，避免只给一个说不清来源的数字）：
//   1. 字节数：对工具**真实回执**做 Buffer.byteLength(JSON.stringify(response))，完全确定。
//   2. 分词估算：CJK 字符按 1 token、其余按 4 字符 1 token 估算。
//      这是近似值（各家分词器不同，误差约 ±10%~20%），只用于同一脚本内的相对比较。
//
// 三个场景全部走真实 MCP 协议调用（spawn src/index.js，stdio），不是拼字符串：
//   A 工件切片：500 行日志「整段内联返回」 vs 「工件句柄 + 按行切片 50 行」
//   B 字段投影：状态接口「全字段」 vs 「fields 投影」
//   C 渐进 Schema：完整协议 vs 单个动作的 schema_detail
//
// 用法：
//   node scripts/bench-tokens.mjs          # 人读表格
//   node scripts/bench-tokens.mjs --json   # 机器读（CI / 发布核验）
//
// 退出码：任一场景失败即 1（不静默跳过）。
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMcpClient } from './runtime-mcp-client.mjs'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const JSON_OUT = process.argv.includes('--json')
// 日志行数：默认 5000 行（约 80KB），接近「几万行日志」的真实量级；
// 500 行这种小体量不足以摊薄折叠摘要（单流上限 4KB），降幅会接近 0，属于预期。
const LINES = (() => {
  const i = process.argv.indexOf('--lines')
  const n = i >= 0 ? Number(process.argv[i + 1]) : NaN
  return Number.isInteger(n) && n > 0 ? n : 5000
})()

// ---------- 度量 ----------

/** 估算 token 数：CJK 逐字 1，其余按 4 字符 1。只用于同脚本内相对比较。 */
export function estimateTokens(text) {
  const s = String(text || '')
  let cjk = 0
  let ascii = 0
  for (const ch of s) {
    const code = ch.codePointAt(0)
    // 中日韩统一表意文字 + 全角标点
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++
    } else {
      ascii++
    }
  }
  return cjk + Math.ceil(ascii / 4)
}

function measure(text) {
  const s = String(text || '')
  return {
    bytes: Buffer.byteLength(s, 'utf8'),
    tokens: estimateTokens(s),
  }
}

/** 降幅百分比，保留一位小数。 */
function drop(before, after) {
  if (!before) return 0
  return Math.round((1 - after / before) * 1000) / 10
}

// ---------- 环境 ----------

// 临时目录先折真实路径：macOS 的 /var 是 /private/var 的符号链接，
// 门禁的路径守卫对链接祖先按安全策略处理，直接用 tmpdir() 会在 macOS 上误判。
const TMP_BASE = fs.realpathSync(os.tmpdir())

function makeWorkspace() {
  const base = fs.mkdtempSync(path.join(TMP_BASE, 'carlos-bench-'))
  const flowHome = path.join(base, 'flow')
  const project = path.join(base, 'project')
  fs.mkdirSync(flowHome, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  // 每行 ~60 字节；行数由 --lines 决定（默认 5000，约 80KB，属于「必须落盘」的量级）
  fs.writeFileSync(
    path.join(project, 'emit.js'),
    `for (let i = 0; i < ${LINES}; i++) console.log('[' + String(i).padStart(5, '0') + '] ' + 'payload-line-content-'.repeat(2) + i)\n`,
    'utf8',
  )
  fs.writeFileSync(path.join(project, 'target.txt'), 'before\n', 'utf8')
  return { base, flowHome, project }
}

async function call(client, name, args) {
  const res = await client.request('tools/call', { name, arguments: args })
  const text = (res && res.result && res.result.content && res.result.content[0] && res.result.content[0].text) || ''
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  return { res, text, parsed, isError: !!(res && res.result && res.result.isError) }
}

// ---------- 场景 ----------

/** A：500 行日志的「整段内联」 vs 「工件句柄 + 切片 50 行」 */
async function scenarioArtifact(client, project, sid) {
  const quote = '基准：验证输出治理'
  await call(client, 'flow_add_user_msg', { sessionId: sid, text: quote })
  const card = await call(client, 'flow_submit_requirement', {
    sessionId: sid,
    goal: '基准：500 行验证输出',
    quote,
    scope: ['target.txt'],
    acceptance: ['能跑起来'],
    verify: { cmd: 'node emit.js' },
    cwd: project,
    confirmed: true,
  })
  if (card.isError) throw new Error('提交任务卡失败：' + card.text.slice(0, 200))
  await call(client, 'flow_claim', { sessionId: sid, role: 'executor' })
  const dispatched = await call(client, 'flow_dispatch', { sessionId: sid, role: 'executor', run: false, cwd: project })
  if (dispatched.isError) throw new Error('派发失败：' + dispatched.text.slice(0, 200))
  fs.writeFileSync(path.join(project, 'target.txt'), 'after\n', 'utf8')

  const run = await call(client, 'flow_run_verify', { sessionId: sid, cwd: project })
  if (run.isError) throw new Error('验证失败：' + run.text.slice(0, 300))

  const artifact = run.parsed && run.parsed.output_metadata && run.parsed.output_metadata.artifact
  if (!artifact || !artifact.available || !artifact.path) {
    throw new Error('未生成工件句柄：' + JSON.stringify(run.parsed && run.parsed.output_metadata).slice(0, 300))
  }
  // 基线：如果把这 500 行原样内联返回，模型要吃的就是原始 stdout 文本
  const stored = JSON.parse(fs.readFileSync(artifact.path, 'utf8'))
  const fullText = String(stored.stdout || '')

  // 切片一步走同一个 handler 的进程内直调：MCP 传输层不改变载荷形状，
  // 而 flow_read_artifact 只接受宿主注入的可信会话身份（stdio 直连拿不到）。
  const { TOOLS } = await import('../src/handlers/verify.js')
  const reader = TOOLS.find((t) => t.name === 'flow_read_artifact')
  if (!reader) throw new Error('找不到 flow_read_artifact')
  const sliceRes = await reader.handler(
    { artifact_uri: artifact.path, offset: 0, limit: 50 },
    { session_id: sid },
    undefined,
  )
  const sliceText = (sliceRes && sliceRes.content && sliceRes.content[0] && sliceRes.content[0].text) || ''
  if (!sliceText || /^ERROR:/.test(sliceText)) throw new Error('切片读取失败：' + sliceText.slice(0, 200))

  // 原始命令输出体量：真实跑一遍 emit.js，这就是「不做治理时模型要吃的量」
  const raw = spawnSync(process.execPath, ['emit.js'], { cwd: project, encoding: 'utf8', windowsHide: true })
  const rawText = String(raw.stdout || '')

  const inlineBefore = measure(rawText)
  const inlineAfter = measure(run.text)
  const sliceBefore = measure(fullText)
  const sliceAfter = measure(sliceText)
  return [
    {
      key: 'artifact-inline',
      title: `A1 大输出首屏（${LINES} 行原始输出 → 折叠回执）`,
      before: inlineBefore,
      after: inlineAfter,
      dropBytes: drop(inlineBefore.bytes, inlineAfter.bytes),
      dropTokens: drop(inlineBefore.tokens, inlineAfter.tokens),
      note: `原始 stdout ${inlineBefore.bytes} 字节；折叠回执 ${inlineAfter.bytes} 字节（工件 ${artifact.bytes} 字节另存）`,
    },
    {
      key: 'artifact-slice',
      title: 'A2 工件切片（工件全文 → 按行读 50 行）',
      before: sliceBefore,
      after: sliceAfter,
      dropBytes: drop(sliceBefore.bytes, sliceAfter.bytes),
      dropTokens: drop(sliceBefore.tokens, sliceAfter.tokens),
      note: `工件内文本 ${sliceBefore.bytes} 字节；50 行切片回执 ${sliceAfter.bytes} 字节`,
    },
  ]
}

/** B：状态接口全字段 vs 字段投影 */
async function scenarioProjection(client, project, sid) {
  const full = await call(client, 'carlos_manage', {
    action: 'status',
    detail: 'full',
    sessionId: sid,
    cwd: project,
    includeSnapshots: true,
  })
  if (full.isError) throw new Error('状态查询失败：' + full.text.slice(0, 200))
  const projected = await call(client, 'carlos_manage', {
    action: 'status',
    detail: 'full',
    sessionId: sid,
    cwd: project,
    includeSnapshots: true,
    fields: ['ok', 'sessionId', 'verdict', 'card_ts', 'dispatch_count', 'completed_ok', 'last_verify'],
  })
  if (projected.isError) throw new Error('字段投影失败：' + projected.text.slice(0, 200))

  const before = measure(full.text)
  const after = measure(projected.text)
  return {
    key: 'projection',
    title: 'B 字段投影（status 全字段 → 7 个字段）',
    before,
    after,
    dropBytes: drop(before.bytes, after.bytes),
    dropTokens: drop(before.tokens, after.tokens),
    note: `全字段 ${before.bytes} 字节 / 投影 ${after.bytes} 字节`,
  }
}

/** C：完整协议 vs 单动作 schema_detail */
async function scenarioSchema(client, project, sid) {
  const proto = await call(client, 'flow_protocol', { sessionId: sid, cwd: project })
  if (proto.isError) throw new Error('协议读取失败：' + proto.text.slice(0, 200))
  const detail = await call(client, 'carlos_task', {
    action: 'schema_detail',
    target_action: 'submit',
    sessionId: sid,
    cwd: project,
  })
  if (detail.isError) throw new Error('schema_detail 失败：' + detail.text.slice(0, 200))

  const before = measure(proto.text)
  const after = measure(detail.text)
  return {
    key: 'schema',
    title: 'C 渐进 Schema（完整协议 → 单动作 schema_detail）',
    before,
    after,
    dropBytes: drop(before.bytes, after.bytes),
    dropTokens: drop(before.tokens, after.tokens),
    note: `协议 ${before.bytes} 字节 / 单动作 ${after.bytes} 字节`,
  }
}

// ---------- 主流程 ----------

async function main() {
  const { base, flowHome, project } = makeWorkspace()
  // 进程内直调 handler 时，FLOW_HOME 在模块导入时从环境变量解析——必须在 import 之前设好。
  process.env.CARLOS_FLOW_HOME = flowHome
  const sid = 'bench-' + Date.now()
  const client = startMcpClient({
    entry: path.join(ROOT, 'src', 'index.js'),
    cwd: ROOT,
    env: { CARLOS_FLOW_HOME: flowHome },
  })
  const rows = []
  try {
    await client.initialize()
    rows.push(...(await scenarioArtifact(client, project, sid)))
    rows.push(await scenarioProjection(client, project, sid))
    rows.push(await scenarioSchema(client, project, sid))
  } finally {
    try {
      await client.close()
    } catch {
      /* 可吞：已退出 */
    }
    fs.rmSync(base, { recursive: true, force: true })
  }

  const report = {
    measured_at: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    estimator: 'CJK=1 token/字，其余 4 字符=1 token（近似值，仅用于同脚本相对比较）',
    rows,
  }

  if (JSON_OUT) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    return
  }

  const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - String(s).length))
  console.log('\n上下文成本基准（真实 MCP 调用，非模拟）')
  console.log('口径：字节数确定可复现；分词为近似估算，仅用于同脚本相对比较\n')
  console.log(pad('场景', 44) + pad('整段', 12) + pad('治理后', 12) + pad('字节降幅', 10) + '估算降幅')
  console.log('-'.repeat(92))
  for (const r of rows) {
    console.log(
      pad(r.title, 44) +
        pad(r.before.bytes + ' B', 12) +
        pad(r.after.bytes + ' B', 12) +
        pad(r.dropBytes + '%', 10) +
        r.dropTokens + '%',
    )
  }
  console.log('-'.repeat(92))
  for (const r of rows) console.log(`${r.title}\n  ${r.note}`)
  console.log('')
}

main().catch((e) => {
  console.error('基准失败：' + (e && e.message ? e.message : String(e)))
  process.exit(1)
})