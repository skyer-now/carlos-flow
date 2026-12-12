import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMcpClient } from './_mcp-client.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-tier-depth-'))
process.env.CARLOS_FLOW_HOME = home
const work = path.join(home, 'work')
fs.mkdirSync(work)

const client = startMcpClient({
  entry: path.join(root, 'src/index.js'),
  cwd: work,
  env: {
    CARLOS_FLOW_HOME: home,
  },
})

try {
  await client.initialize()

  // 1. single_file 档位（修改单文件） -> 只派 spec 轴，standards 为 null
  const sidSingle = 'sid-single-' + Date.now()
  fs.writeFileSync(path.join(work, 'file1.js'), 'console.log(1)\n')
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: { action: 'add_user_msg', sessionId: sidSingle, text: '单文件改动' },
  }, 10000)

  const cardSingle = await client.request('tools/call', {
    name: 'carlos_task',
    arguments: {
      action: 'start',
      sessionId: sidSingle,
      goal: '单文件改动',
      quote: '单文件改动',
      scope: ['file1.js'],
      acceptance: ['ok'],
      verify: { cmd: 'node -e 0' },
      confirmed: true,
      cwd: work,
    },
  }, 10000)
  assert.equal(JSON.parse(cardSingle.result.content[0].text).ok, true)

  const axesSingle = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: { action: 'axes', sessionId: sidSingle, cwd: work },
  }, 10000)
  const dataSingle = JSON.parse(axesSingle.result.content[0].text)
  assert.equal(dataSingle.ok, true)
  assert.deepEqual(dataSingle.axes, ['spec'])
  assert.equal(dataSingle.standards, null, 'single_file 档位不应派发 standards 轴')
  assert.ok(dataSingle.spec?.file, 'single_file 档位必须派发 spec 轴')

  // 2. cross_module 档位（修改多文件） -> 双轴 (standards, spec)
  const sidCross = 'sid-cross-' + Date.now()
  fs.writeFileSync(path.join(work, 'file1.js'), 'console.log(1)\n')
  fs.writeFileSync(path.join(work, 'file2.js'), 'console.log(2)\n')
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: { action: 'add_user_msg', sessionId: sidCross, text: '跨模块改动' },
  }, 10000)

  const cardCross = await client.request('tools/call', {
    name: 'carlos_task',
    arguments: {
      action: 'start',
      sessionId: sidCross,
      goal: '跨模块改动',
      quote: '跨模块改动',
      scope: ['file1.js', 'file2.js'],
      files: [{ path: 'file1.js', line: 1 }, { path: 'file2.js', line: 1 }],
      acceptance: ['ok'],
      verify: { cmd: 'node -e 0' },
      confirmed: true,
      cwd: work,
    },
  }, 10000)
  assert.equal(JSON.parse(cardCross.result.content[0].text).ok, true)

  const axesCross = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: { action: 'axes', sessionId: sidCross, cwd: work },
  }, 10000)
  const dataCross = JSON.parse(axesCross.result.content[0].text)
  assert.equal(dataCross.ok, true)
  assert.deepEqual(dataCross.axes, ['standards', 'spec'])
  assert.ok(dataCross.standards?.file, 'cross_module 档位必须派发 standards 轴')
  assert.ok(dataCross.spec?.file, 'cross_module 档位必须派发 spec 轴')

  // 3. sensitive 档位改动 + 无 coverage_disposition -> submit 被拒
  const sidSensitive = 'sid-sens-' + Date.now()
  fs.writeFileSync(path.join(work, 'package.json'), '{"name":"test"}\n')
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: { action: 'add_user_msg', sessionId: sidSensitive, text: '敏感配置改动' },
  }, 10000)

  const cardSens = await client.request('tools/call', {
    name: 'carlos_task',
    arguments: {
      action: 'start',
      sessionId: sidSensitive,
      goal: '敏感配置改动',
      quote: '敏感配置改动',
      scope: ['package.json'],
      files: [{ path: 'package.json', line: 1 }],
      acceptance: ['ok'],
      verify: { cmd: 'node -e 0' },
      confirmed: true,
      cwd: work,
    },
  }, 10000)
  assert.equal(JSON.parse(cardSens.result.content[0].text).ok, true)

  const axesSens = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: { action: 'axes', sessionId: sidSensitive, cwd: work },
  }, 10000)
  const dataSens = JSON.parse(axesSens.result.content[0].text)
  assert.equal(dataSens.ok, true)

  const submitSensNoDisp = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: {
      action: 'submit',
      sessionId: sidSensitive,
      axis: 'spec',
      batch_id: dataSens.batch_id,
      verdict: 'PASS',
      findings: ['ok'],
      evidence: 'exit code 0 passed in 12ms',
    },
  }, 10000)
  const noDispErr = submitSensNoDisp.result?.content?.[0]?.text || ''
  assert.match(noDispErr, /sensitive 档位改动必须提交 coverage_disposition/)

  // 4. sensitive + 有 coverage_disposition -> 通过
  const submitSensWithDisp = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: {
      action: 'submit',
      sessionId: sidSensitive,
      axis: 'spec',
      batch_id: dataSens.batch_id,
      coverage_disposition: { files: { f1: 'reviewed' } },
      verdict: 'PASS',
      findings: ['ok'],
      evidence: 'exit code 0 passed in 12ms',
    },
  }, 10000)
  const withDispData = JSON.parse(submitSensWithDisp.result.content[0].text)
  assert.equal(withDispData.ok, true)

  console.log('AUDIT_TIER_DEPTH_OK')
} finally {
  await client.close()
}
