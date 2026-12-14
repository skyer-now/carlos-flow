// 「无法机器验证」声明与交付单扩展的回归测试。
//
// 覆盖三件事：
//   1. 声明本身必须是卡上真实存在的验收项、必须写原因，凭空造项/空原因/重复/超限一律拒绝；
//   2. 声明只能随 PASS 裁定提交，且不放宽任何门禁（这里只验证「不合规就拒」的入口顺序）；
//   3. 交付单会投影 findings、无法验证项与具体的还原入口。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMcpClient } from './_mcp-client.mjs'
import {
  normalizeUnverifiable,
  readUnverifiable,
  UNVERIFIABLE_MAX_ITEMS,
} from '../src/unverifiable.js'
import { generateQASheet } from '../ui/narrator.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// macOS 的 tmpdir 在 /var（符号链接）下，门禁会拒绝链接祖先；统一折真实路径。
const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'unverifiable-'))
process.env.CARLOS_FLOW_HOME = home
const work = path.join(home, 'work')
fs.mkdirSync(work)

let pass = 0
const failures = []
function check(name, ok, detail) {
  if (ok) {
    pass++
    console.log('  ✓ ' + name)
  } else {
    failures.push(name + (detail ? ' :: ' + String(detail).slice(0, 300) : ''))
    console.log('  ✗ ' + name + (detail ? '  ' + String(detail).slice(0, 300) : ''))
  }
}

// ---------- 1. 纯函数校验 ----------
const ACC = ['代码能跑通', '界面在真机上不卡顿']

const SUBJECTIVE = ['界面在真机上不卡顿']
check('合法声明归一化通过', (() => {
  const r = normalizeUnverifiable([{ item: '界面在真机上不卡顿', reason: '需要真机手感判断' }], ACC, SUBJECTIVE)
  return Array.isArray(r) && r.length === 1 && r[0].item === '界面在真机上不卡顿'
})())

check('未声明返回 null', normalizeUnverifiable(undefined, ACC, SUBJECTIVE) === null && normalizeUnverifiable([], ACC, SUBJECTIVE) === null)

for (const [name, raw, kw] of [
  ['凭空造项被拒', [{ item: '我没说过这项', reason: 'x' }], '不是卡上的验收项'],
  ['缺原因被拒', [{ item: '代码能跑通', reason: '   ' }], '缺少 reason'],
  ['缺 item 被拒', [{ item: '', reason: 'x' }], '缺少 item'],
  ['重复项被拒', [{ item: '代码能跑通', reason: 'a' }, { item: '代码能跑通', reason: 'b' }], '重复声明'],
  ['非数组被拒', '代码能跑通', '必须是数组'],
  ['超过上限被拒', Array.from({ length: UNVERIFIABLE_MAX_ITEMS + 1 }, () => ({ item: '代码能跑通', reason: 'x' })), '最多'],
]) {
  let msg = ''
  try {
    normalizeUnverifiable(raw, ACC, ['代码能跑通'])
  } catch (e) {
    msg = e && e.message ? e.message : String(e)
  }
  check(name, msg.includes(kw), msg || '未抛错')
}

check('卡上没有验收项时任何声明都被拒', (() => {
  try {
    normalizeUnverifiable([{ item: '任意', reason: 'x' }], [])
    return false
  } catch (e) {
    return /不是卡上的验收项/.test(e.message)
  }
})())

check('普通可验证项未在开卡时标记为无法机器验证必须被拒', (() => {
  try {
    normalizeUnverifiable([{ item: '代码能跑通', reason: '懒得跑测试' }], ACC, SUBJECTIVE)
    return false
  } catch (e) {
    return /未在开卡时标记为无法机器验证/.test(e.message)
  }
})())

check('未传白名单时默认任何声明都被拒（fail-closed）', (() => {
  try {
    normalizeUnverifiable([{ item: '界面在真机上不卡顿', reason: '需要真机' }], ACC)
    return false
  } catch (e) {
    return /未在开卡时标记为无法机器验证/.test(e.message)
  }
})())

check('已落盘声明在卡不一致时视为无效', readUnverifiable({ card_ts: 2, unverifiable: { card_ts: 1, items: [{ item: 'a', reason: 'b' }] } }).length === 0)
check('已落盘声明在卡一致时可读', readUnverifiable({ card_ts: 1, unverifiable: { card_ts: 1, items: [{ item: 'a', reason: 'b' }] } }).length === 1)

// ---------- 2. 真实 MCP：声明只随 PASS 且必须合规 ----------
// legacy 面直接用 flow_verdict，避免再被测一层门面参数校验。
const client = startMcpClient({ entry: path.join(root, 'src/index.js'), cwd: work, env: { CARLOS_FLOW_HOME: home }, surface: 'legacy' })
const call = async (name, args) => {
  const r = await client.request('tools/call', { name, arguments: args }, 30000)
  return { ok: !r.result?.isError, text: r.result?.content?.[0]?.text || '' }
}

try {
  await client.initialize()
  const sid = 'sid-unverifiable-' + Date.now()
  fs.writeFileSync(path.join(work, 'app.js'), 'console.log(1)\n')
  await call('carlos_task', { action: 'add_user_msg', sessionId: sid, text: '无法验证项测试' })
  const card = await call('carlos_task', {
    action: 'start',
    sessionId: sid,
    goal: '无法验证项测试',
    quote: '无法验证项测试',
    scope: ['app.js'],
    acceptance: ACC,
    unverifiableAcceptance: SUBJECTIVE,
    verify: { cmd: 'node -e "process.exit(0)"' },
    cwd: work,
    confirmed: true,
  })
  check('任务卡提交成功（前提）', card.ok, card.text)

  const bogus = await call('flow_verdict', {
    sessionId: sid,
    verdict: 'PASS',
    role: 'auditor',
    unverifiable: [{ item: '凭空加的验收项', reason: '想绕过' }],
    cwd: work,
  })
  check('凭空声明被真实工具拒绝', !bogus.ok && /不是卡上的验收项/.test(bogus.text), bogus.text)

  const notMarked = await call('flow_verdict', {
    sessionId: sid,
    verdict: 'PASS',
    role: 'auditor',
    unverifiable: [{ item: '代码能跑通', reason: '懒得跑测试' }],
    cwd: work,
  })
  check('普通可验证项未在卡上标记时被拒', !notMarked.ok && /未在开卡时标记为无法机器验证/.test(notMarked.text), notMarked.text)

  const noReason = await call('flow_verdict', {
    sessionId: sid,
    verdict: 'PASS',
    role: 'auditor',
    unverifiable: [{ item: '界面在真机上不卡顿', reason: '' }],
    cwd: work,
  })
  check('空原因被真实工具拒绝', !noReason.ok && /缺少 reason|必填字段/.test(noReason.text), noReason.text)

  // 门面转发：carlos_review(verdict) 必须把 unverifiable 传给底层，否则声明会被静默丢弃。
  const viaFacade = await call('carlos_review', {
    action: 'verdict',
    sessionId: sid,
    verdict: 'PASS',
    role: 'auditor',
    unverifiable: [{ item: '门面透传用不到的项', reason: '测试转发' }],
    cwd: work,
  })
  check('门面 carlos_review 会转发 unverifiable（不是静默丢弃）', !viaFacade.ok && /不是卡上的验收项/.test(viaFacade.text), viaFacade.text)

  const notPass = await call('flow_verdict', {
    sessionId: sid,
    verdict: 'DIRECTION',
    role: 'auditor',
    unverifiable: [{ item: '界面在真机上不卡顿', reason: '需要真机' }],
    cwd: work,
  })
  check('非 PASS 裁定不接受该声明', !notPass.ok && /只能随 PASS/.test(notPass.text), notPass.text)

  // 开卡阶段：unverifiableAcceptance 必须引用 acceptance 原文，不能标记卡外项
  const sidBad = 'sid-unverifiable-badcard-' + Date.now()
  await call('carlos_task', { action: 'add_user_msg', sessionId: sidBad, text: '白名单校验测试' })
  const badCard = await call('carlos_task', {
    action: 'start',
    sessionId: sidBad,
    goal: '白名单校验测试',
    quote: '白名单校验测试',
    scope: ['app.js'],
    acceptance: ['可验证项'],
    unverifiableAcceptance: ['卡上没有的项'],
    verify: { cmd: 'node -e "process.exit(0)"' },
    cwd: work,
    confirmed: true,
  })
  check('开卡时 unverifiableAcceptance 引用卡外项被拒', !badCard.ok && /unverifiable_acceptance/.test(badCard.text), badCard.text)
} finally {
  client.close()
}

// ---------- 2b. 真实 PASS 全链路：声明必须真的落盘 ----------
const fullHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'unverifiable-pass-'))
process.env.CARLOS_FLOW_HOME = fullHome
const proj = path.join(fullHome, 'proj')
fs.mkdirSync(proj)
fs.writeFileSync(path.join(proj, 'a.txt'), 'before\n')
fs.writeFileSync(
  path.join(proj, 'check.js'),
  "const c = require('fs').readFileSync('a.txt','utf8'); process.exit(c.includes('changed') ? 0 : 1)\n",
)
const client2 = startMcpClient({ entry: path.join(root, 'src/index.js'), cwd: proj, env: { CARLOS_FLOW_HOME: fullHome }, surface: 'legacy' })
const call2 = async (name, args) => {
  const r = await client2.request('tools/call', { name, arguments: args }, 60000)
  const text = r.result?.content?.[0]?.text || ''
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  return { ok: !r.result?.isError, text, parsed }
}

try {
  await client2.initialize()
  const sid = 'sid-pass-' + Date.now()
  await call2('flow_add_user_msg', { sessionId: sid, text: '无法验证项落盘测试' })
  const submitted = await call2('flow_submit_requirement', {
    sessionId: sid,
    goal: '无法验证项落盘测试',
    quote: '无法验证项落盘测试',
    scope: ['a.txt'],
    acceptance: ['代码能跑通', '界面在真机上不卡顿'],
    unverifiableAcceptance: ['界面在真机上不卡顿'],
    verify: { cmd: 'node check.js' },
    cwd: proj,
    confirmed: true,
  })
  check('全链路：任务卡提交成功', submitted.ok, submitted.text)
  await call2('flow_claim', { sessionId: sid, role: 'executor' })
  await call2('flow_dispatch', { sessionId: sid, role: 'executor', run: false, cwd: proj })
  fs.writeFileSync(path.join(proj, 'a.txt'), 'changed\n')
  const verified = await call2('flow_run_verify', { sessionId: sid, cwd: proj })
  check('全链路：真实验证通过', verified.ok && verified.parsed && verified.parsed.ok === true, verified.text)
  const falsified = await call2('flow_falsify', { sessionId: sid, cwd: proj })
  check('全链路：负对照有效', falsified.ok && falsified.parsed && falsified.parsed.verdict === 'meaningful', falsified.text)
  await call2('flow_claim', { sessionId: sid, role: 'auditor' })
  const axes = await call2('flow_audit_axes', { sessionId: sid, cwd: proj })
  const batchId = axes.parsed && axes.parsed.batch_id
  await call2('flow_audit_submit', {
    sessionId: sid, axis: 'standards', verdict: 'PASS', findings: ['符合规范'],
    evidence: '真实命令实测：exit 0，断言通过', batch_id: batchId, cwd: proj,
  })
  await call2('flow_audit_submit', {
    sessionId: sid, axis: 'spec', verdict: 'PASS', findings: ['验收满足'],
    evidence: '真实命令实测：exit 0，断言通过', batch_id: batchId, cwd: proj,
  })
  const notMarkedPass = await call2('flow_verdict', {
    sessionId: sid, verdict: 'PASS', role: 'auditor', notes: '未标记项尝试',
    unverifiable: [{ item: '代码能跑通', reason: '想省测试' }],
    cwd: proj,
  })
  check('全链路：未标记的普通可验证项不能随 PASS 记账', !notMarkedPass.ok && /未在开卡时标记为无法机器验证/.test(notMarkedPass.text), notMarkedPass.text)
  const verdict = await call2('flow_verdict', {
    sessionId: sid, verdict: 'PASS', role: 'auditor', notes: '全链路',
    unverifiable: [{ item: '界面在真机上不卡顿', reason: '需要真机手感判断，无法用命令证明' }],
    cwd: proj,
  })
  check('全链路：带声明的 PASS 被接受', verdict.ok && verdict.parsed && verdict.parsed.completed_ok === true, verdict.text)
  check('全链路：回执带出无法验证项', verdict.parsed && verdict.parsed.unverifiable_count === 1, verdict.text)
  const { loadState, sanitizeId } = await import('../src/state.js')
  const persisted = loadState(sid, proj)
  check(
    '全链路：声明已落盘且绑定当前卡',
    persisted.unverifiable && Array.isArray(persisted.unverifiable.items) &&
      persisted.unverifiable.items.length === 1 &&
      persisted.unverifiable.card_ts === persisted.card_ts &&
      persisted.unverifiable.items[0].item === '界面在真机上不卡顿',
    JSON.stringify(persisted.unverifiable || null),
  )
  const sheet2 = generateQASheet(persisted, '', { sessionId: sid })
  check('全链路：交付单如实列出该声明', sheet2.includes('界面在真机上不卡顿') && sheet2.includes('需要真机手感判断'), sheet2.slice(0, 160))
} finally {
  client2.close()
  // Windows 上子进程可能仍持有目录句柄：重试几次，失败就留给系统临时目录清理。
  try {
    fs.rmSync(fullHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  } catch {
    /* 临时目录，清理失败不影响测试结论 */
  }
}

// ---------- 3. 交付单扩展 ----------
const sheet = generateQASheet(
  {
    card: { goal: '交付单扩展', quote: '交付单扩展', scope: ['app.js'], acceptance: ACC },
    card_ts: 7,
    last_verify: {
      ok: true,
      exitCode: 0,
      cmd: 'node test.js',
      output_hash: 'b'.repeat(64),
      card_ts: 7,
      ts: '2026-12-13T00:00:02.000Z',
      findings: [{ file: 'src/app.js', line: 12, message: '断言失败：期望 1 得到 2' }],
    },
    last_falsify: {
      verdict: 'meaningful',
      cmd: 'node test.js',
      card_ts: 7,
      ts: '2026-12-13T00:00:03.000Z',
      before: { ok: false, exitCode: 1 },
      after: { ok: true, hash: 'b'.repeat(64) },
      restore: { ok: true, checked: 1 },
    },
    audit_axes: {
      standards: { verdict: 'PASS', card_ts: 7, evidence: '规范轴：真实命令实测通过，无越界' },
      spec: { verdict: 'PASS', card_ts: 7, evidence: '验收轴：逐条核对 acceptance 通过' },
    },
    unverifiable: { card_ts: 7, items: [{ item: '界面在真机上不卡顿', reason: '需要真机手感判断' }] },
    verdict: 'PASS',
    verdict_role: 'auditor',
    completed_ok: true,
  },
  '',
  { sessionId: 'sid-sheet-1' },
)

check('交付单投影验证失败的定位（findings）', /失败定位（findings/.test(sheet) && sheet.includes('src/app.js:12'), sheet.slice(0, 200))
check('交付单有独立的「无法机器验证」小节', sheet.includes('4b. 无法机器验证') && sheet.includes('需要真机手感判断'))
check('无法验证项在 PASS 头条被计数', /另有 1 项验收无法机器验证/.test(sheet))
check('交付单给出可直接复制执行的还原入口', sheet.includes('flow_revert_plan({ sessionId: "sid-sheet-1" })'))
check('声明属于旧卡时不进交付单', !generateQASheet({
  card: { goal: 'g', quote: 'q', scope: ['a'], acceptance: ACC },
  card_ts: 9,
  unverifiable: { card_ts: 7, items: [{ item: '界面在真机上不卡顿', reason: '旧卡' }] },
}).includes('4b. 无法机器验证'))

console.log(`\n════ 结果: ${pass} 通过 / ${failures.length} 失败 ════`)
if (failures.length) {
  for (const f of failures) console.log('  ✗ ' + f)
  process.exit(1)
}
console.log('UNVERIFIABLE_OK')
