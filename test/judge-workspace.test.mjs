// 真实短 suite 退出时，另一个仍活着的测试进程的 55 文件目录必须保留。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { JUDGE_WORKSPACE, createJudgeWorkspace, cleanupJudgeWorkspace } from './_judge-workspace.mjs'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('独占测试目录只清理自身，拒绝删除共有父目录和其它进程目录', () => {
  const first = createJudgeWorkspace(), second = createJudgeWorkspace()
  const sentinel = path.join(second, 'sentinel.txt')
  fs.writeFileSync(sentinel, '另一测试的证据')
  assert.notEqual(first, second)
  assert.throws(() => cleanupJudgeWorkspace(path.dirname(first)), /不得清理/)
  cleanupJudgeWorkspace(first)
  assert.equal(fs.existsSync(first), false)
  assert.equal(fs.readFileSync(sentinel, 'utf8'), '另一测试的证据')
  cleanupJudgeWorkspace(second)
})

test('真实 judge-handler 并行进程退出不能删除仍在运行的 55 文件项目', () => {
  const project = path.join(JUDGE_WORKSPACE, 'live-project')
  fs.mkdirSync(project)
  for (let i = 1; i <= 10; i++) fs.writeFileSync(path.join(project, `file_${i}.js`), 'const a = 1\n')
  const env = { ...process.env, CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0' }
  // 父级 node --test 标记不能使新的独立测试进程提前退出；必须真的执行 handler suite。
  delete env.NODE_TEST_CONTEXT
  const child = spawnSync(process.execPath, ['--test', path.join(repo, 'test/judge-handler.test.mjs')], {
    cwd: repo, env,
    encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024,
  })
  assert.equal(child.status, 0, child.error?.message || child.stderr || child.stdout)
  assert.match(child.stdout, /# fail 0/)
  assert.equal(fs.existsSync(project), true, '真实子进程退出后不能删除父测试项目')
  assert.equal(fs.readFileSync(path.join(project, 'file_10.js'), 'utf8'), 'const a = 1\n')
  // 不重建被删目录；缺失即失败，不能用 mkdir 把竞争掩盖掉。
  for (let i = 11; i <= 55; i++) fs.writeFileSync(path.join(project, `file_${i}.js`), 'const a = 1\n')
  assert.equal(fs.readdirSync(project).length, 55)
})
