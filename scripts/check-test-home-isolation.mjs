#!/usr/bin/env node
// 测试零写入真实家目录检查（v3.6.0）。
//
// 背景：v3.5.x 时三份触发测试没有隔离家目录，本机 ~/.carlos-flow 的判定记录约 92% 是测试写入的，
// 测试句式还混进了真实的学习规则。这里用「伪家目录」证明：即使调用方完全没设置 CARLOS_FLOW_HOME，
// 测试也只写自己的临时目录。
//
// 做法：把 HOME / USERPROFILE 指向一个新建的哨兵目录、删掉 CARLOS_FLOW_HOME / CARLOS_FLOW_ROOT，
// 跑一遍会触及 Carlos 状态的单元测试，结束后断言哨兵目录下**没有**出现 .carlos-flow。
// 同时检查写入边界与子进程结果；未执行、超时和测试失败均不能报告通过。
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FILES = [
  'trigger-sentiment.test.mjs',
  'trigger-semantic.test.mjs',
  'trigger-learning.test.mjs',
  'judge-trust.test.mjs',
  'judge-confirm-gate.test.mjs',
  'user-confirm-source.test.mjs',
  'session-context.test.mjs',
  'proactive-guidelines.test.mjs',
  'state-patch.test.mjs',
  'storage-cas.test.mjs',
  'auto-prune.test.mjs',
  'rules-engine.test.mjs',
  'rules-gray-eval.test.mjs',
  'task-handbook.test.mjs',
  'facade.test.mjs',
  'activation-eval.test.mjs',
].filter((f) => fs.existsSync(path.join(ROOT, 'test', f)))

const sentinel = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-sentinel-home-'))
const env = { ...process.env, HOME: sentinel, USERPROFILE: sentinel }
delete env.CARLOS_FLOW_HOME
delete env.CARLOS_FLOW_ROOT
delete env.CARLOS_FLOW_STATE_DIR

const r = spawnSync(process.execPath, ['--test', ...FILES.map((f) => path.join('test', f))], {
  cwd: ROOT, env, encoding: 'utf8', timeout: 300000, windowsHide: true,
})
const leaked = fs.existsSync(path.join(sentinel, '.carlos-flow'))
let detail = []
if (leaked) {
  const walk = (d, pre = '') => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = pre + e.name
      if (e.isDirectory()) walk(path.join(d, e.name), rel + '/')
      else detail.push(rel)
    }
  }
  walk(path.join(sentinel, '.carlos-flow'))
}
try { fs.rmSync(sentinel, { recursive: true, force: true }) } catch { /* 忽略 */ }

console.log(`测试家目录隔离检查：${FILES.length} 个测试文件，测试进程退出码 ${r.status}`)
if (leaked) {
  console.error('❌ 测试在未设置 CARLOS_FLOW_HOME 时写入了家目录下的 .carlos-flow：')
  for (const f of detail.slice(0, 30)) console.error('   - ' + f)
  process.exit(1)
}
if (r.error || r.signal || r.status !== 0) {
  console.error('❌ 隔离子进程未成功完成：' + (r.error?.message || r.signal || `退出码 ${r.status}`))
  console.error(String(r.stderr || '') + '\n' + String(r.stdout || ''))
  process.exit(1)
}
console.log('✅ 测试通过且零写入：未在（伪）家目录下创建 .carlos-flow')
