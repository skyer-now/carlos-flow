// CI 覆盖与吞错口径的元测试。
//
// 存在意义：这两类问题都「不会红，只会悄悄退化」——
//   · 套件只在 test:all 里、CI 不跑 → 本地绿、远端没人守（2026-12-13 实测有 7 个）
//   · `catch {}` 完全空吞 → 出错就静默放行，与 fail-closed 相反
// 所以把它们变成会红的断言，而不是文档里的口头约定。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { auditCoverage, parseWorkflowRuns, expandCommands } from '../scripts/ci-coverage.mjs'
import { auditAll } from '../scripts/audit-catch.mjs'

test('总测试清单里的每个套件都被实际 PR CI 执行', () => {
  const r = auditCoverage()
  assert.ok(r.total > 0, '没读到 test:all 链条')
  assert.deepEqual(
    r.missing,
    [],
    `以下套件只在本地跑，CI 与发布流水线都没有：${r.missing.join('、')}。` +
      '请接进 .github/workflows，或从 test:all 移除。',
  )
})

test('上下文基准脚本已接进流水线（README 数字不能无人复跑）', () => {
  const r = auditCoverage()
  assert.ok(!r.missing.includes('bench:tokens'), 'bench:tokens 未被任何 workflow 执行')
})

test('不存在完全空的 catch 块（吞错必须有说明或真实处理）', () => {
  const r = auditAll()
  assert.equal(
    r.empty,
    0,
    `发现 ${r.empty} 个 catch {} 完全空块：` + r.top.map((t) => t.file).join('、') +
      '。请补注释说明为什么可以吞，或改成真实处理。',
  )
})

test('每一处有意吞错都带「可吞：理由」标记（逐处复核，不是看比例）', () => {
  const r = auditAll()
  assert.ok(r.total > 0, '没统计到 catch 块')
  assert.equal(
    r.unmarked,
    0,
    `有 ${r.unmarked} 处仅注释 catch 未复核（缺「可吞：理由」）：` +
      r.top.filter((t) => t.unmarked).map((t) => `${t.file}(${t.unmarked})`).join('、') +
      '。每处都要在注释里写清为什么可以吞，或在 docs/SWALLOW_AUDIT.md 登记。',
  )
  assert.equal(r.commentOnly, r.marked, `仅注释 ${r.commentOnly} 处，已标记 ${r.marked} 处，数量不一致`)
})

test('吞错规模仍在可复核范围内（仅注释 catch 不超过 catch 总数的 15%）', () => {
  const r = auditAll()
  const ratio = r.commentOnly / r.total
  assert.ok(
    ratio <= 0.15,
    `仅注释 catch ${r.commentOnly}/${r.total} = ${(ratio * 100).toFixed(1)}%，超过 15% 阈值：吞错在扩散`,
  )
})
