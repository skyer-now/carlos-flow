// 输出截断单测：大输出必须头尾保留并标记截断，小输出原样返回（对应变异体 M25）。
import './_isolate-home.mjs' // 必须是第一个 import：测试永不写真实 ~/.carlos-flow
import { test } from 'node:test'
import assert from 'node:assert/strict'
const { truncateOutput, OUTPUT_KEEP_BYTES } = await import('../src/dispatch.js')

test('小输出原样返回且不标截断', () => {
  const r = truncateOutput('hello', 16)
  assert.equal(r.truncated, false)
  assert.equal(r.text, 'hello')
})

test('超过两倍保留量必须截断并保留头尾', () => {
  const big = 'A'.repeat(100) + 'MID'.repeat(100) + 'Z'.repeat(100)
  const r = truncateOutput(big, 50)
  assert.equal(r.truncated, true)
  assert.equal(r.text.startsWith('A'.repeat(50)), true)
  assert.equal(r.text.endsWith('Z'.repeat(50)), true)
  assert.equal(r.omitted_bytes, Buffer.byteLength(big) - 100)
  assert.equal(r.text.length < big.length, true)
})

test('默认保留量下的大输出同样被截断', () => {
  const r = truncateOutput('x'.repeat(OUTPUT_KEEP_BYTES * 3))
  assert.equal(r.truncated, true)
})
