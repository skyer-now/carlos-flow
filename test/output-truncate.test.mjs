// 输出截断单测：大输出必须头尾保留并标记截断，小输出原样返回（对应变异体 M25）。
import './_isolate-home.mjs' // 必须是第一个 import：测试永不写真实 ~/.carlos-flow
import { test } from 'node:test'
import assert from 'node:assert/strict'
const { truncateOutput, BoundedStreamCollector, OUTPUT_KEEP_BYTES } = await import('../src/dispatch.js')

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

test('T15-B: BoundedStreamCollector 单块超长与多块折叠不丢尾', () => {
  // 1. 单块写入且长度在 keepBytes ~ 2*keepBytes 之间（不应发生折叠丢尾或重复）
  const c1 = new BoundedStreamCollector(64)
  const text1 = 'A'.repeat(50) + 'B'.repeat(40) // 90 bytes <= 128
  c1.write(Buffer.from(text1))
  const r1 = c1.toTruncatedString()
  assert.equal(r1.truncated, false)
  assert.equal(r1.text, text1)
  assert.equal(r1.bytes, 90)

  // 2. 多块写入未超 2*keepBytes
  const c2 = new BoundedStreamCollector(64)
  c2.write(Buffer.from('A'.repeat(40)))
  c2.write(Buffer.from('B'.repeat(50)))
  const r2 = c2.toTruncatedString()
  assert.equal(r2.truncated, false)
  assert.equal(r2.text, 'A'.repeat(40) + 'B'.repeat(50))

  // 3. 超长多块写入触发折叠，严格保留 head 与 tail
  const c3 = new BoundedStreamCollector(64)
  c3.write(Buffer.from('HEAD_START_' + 'A'.repeat(100)))
  c3.write(Buffer.from('MIDDLE_CONTENT_' + 'M'.repeat(200)))
  c3.write(Buffer.from('B'.repeat(100) + '_TAIL_END'))
  const r3 = c3.toTruncatedString()
  assert.equal(r3.truncated, true)
  assert.equal(r3.text.startsWith('HEAD_START_'), true)
  assert.equal(r3.text.endsWith('_TAIL_END'), true)
})
