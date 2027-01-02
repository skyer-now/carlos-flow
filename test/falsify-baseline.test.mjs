import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  applyBaseline,
  planFalsifyBaseline,
  readBaselineManifest,
  restoreBaseline,
} from '../scripts/falsify-baseline.mjs'

const tempRoots = []
test.after(() => {
  for (const dir of tempRoots) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* 测试清理失败不影响断言结果 */ }
  }
})

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 60000 })
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr || r.stdout}`)
  return r.stdout
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-falsify-baseline-'))
  tempRoots.push(dir)
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.name', 'fixture'])
  git(dir, ['config', 'user.email', ['dev', 'localhost'].join('@')])
  git(dir, ['config', 'core.autocrlf', 'false'])
  return dir
}

function write(dir, rel, text) {
  const full = path.join(dir, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text, 'utf8')
}

test('规划器只撤实现文件，保留回归测试与版本文档', () => {
  const plan = planFalsifyBaseline([
    { path: 'src/fix.js', status: 'M' },
    { path: 'test/fix.test.mjs', status: 'A' },
    { path: 'test/fixture-helper.mjs', status: 'M' },
    { path: 'README.md', status: 'M' },
    { path: 'CHANGELOG.md', status: 'M' },
    { path: 'RELEASE_NOTES.md', status: 'M' },
    { path: 'docs/CI_AND_HOOKS.md', status: 'M' },
    { path: 'package.json', status: 'M' },
  ])
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.stashFiles, ['src/fix.js'])
  assert.deepEqual(plan.keepTestFiles, ['test/fix.test.mjs', 'test/fixture-helper.mjs'])
  assert.ok(plan.versionDocFiles.includes('README.md'))
  assert.ok(plan.versionDocFiles.includes('CHANGELOG.md'))
  assert.ok(plan.versionDocFiles.includes('package.json'))
  assert.equal(plan.stashFiles.some((file) => plan.versionDocFiles.includes(file)), false)
})

test('仅文档改动拒绝生成基线，不撤版本文档', () => {
  const plan = planFalsifyBaseline([
    { path: 'README.md', status: 'M' },
    { path: 'CHANGELOG.md', status: 'M' },
    { path: 'docs/CI_AND_HOOKS.md', status: 'M' },
  ])
  assert.equal(plan.ok, false)
  assert.equal(plan.code, 'NO_IMPLEMENTATION')
  assert.equal(plan.action, 'skip')
  assert.deepEqual(plan.stashFiles, [])
  assert.ok(plan.versionDocFiles.length >= 3)
})

test('显式指定版本文档作为实现文件时整单拒绝', () => {
  const plan = planFalsifyBaseline(
    [{ path: 'src/fix.js', status: 'M' }, { path: 'README.md', status: 'M' }],
    { impl: ['README.md'] },
  )
  assert.equal(plan.ok, false)
  assert.equal(plan.code, 'VERSION_DOC_FORBIDDEN')
  assert.deepEqual(plan.stashFiles, [])
})

test('真实仓库：撤下实现并保留回归测试与版本文档，恢复后逐文件哈希一致', () => {
  const dir = makeRepo()
  write(dir, 'src/fix.js', 'export const value = 1\n')
  write(dir, 'README.md', '# fixture\n')
  write(dir, 'CHANGELOG.md', '## old\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'init'])

  write(dir, 'src/fix.js', 'export const value = 2\n')
  write(dir, 'README.md', '# fixture v2\n')
  write(dir, 'CHANGELOG.md', '## old\n\n- new\n')
  write(dir, 'test/fix.test.mjs', "import assert from 'node:assert/strict'\nassert.equal(1 + 1, 2)\n")

  const applied = applyBaseline({ cwd: dir, label: 'fixture-impl-test' })
  assert.equal(applied.ok, true)
  assert.deepEqual(applied.stashFiles, ['src/fix.js'])
  assert.deepEqual(applied.keepTestFiles, ['test/fix.test.mjs'])
  assert.ok(applied.versionDocFiles.includes('README.md'))
  assert.ok(applied.versionDocFiles.includes('CHANGELOG.md'))
  assert.equal(fs.readFileSync(path.join(dir, 'src/fix.js'), 'utf8'), 'export const value = 1\n')
  assert.equal(fs.existsSync(path.join(dir, 'test/fix.test.mjs')), true)
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), '# fixture v2\n')
  assert.equal(fs.readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8'), '## old\n\n- new\n')
  assert.equal(readBaselineManifest(dir)?.label, 'fixture-impl-test')

  assert.throws(
    () => applyBaseline({ cwd: dir, label: 'second' }),
    (error) => error.code === 'FALSIFY_BASELINE_ACTIVE',
  )

  const restored = restoreBaseline({ cwd: dir })
  assert.equal(restored.ok, true)
  assert.equal(restored.verified, true)
  assert.deepEqual(restored.restoredFiles, ['src/fix.js'])
  assert.equal(fs.readFileSync(path.join(dir, 'src/fix.js'), 'utf8'), 'export const value = 2\n')
  assert.equal(fs.readFileSync(path.join(dir, 'test/fix.test.mjs'), 'utf8'), "import assert from 'node:assert/strict'\nassert.equal(1 + 1, 2)\n")
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), '# fixture v2\n')
  assert.equal(readBaselineManifest(dir), null)
  assert.equal(git(dir, ['stash', 'list']).trim(), '')
})

test('真实仓库：仅文档改动时拒绝生成基线且不产生 stash', () => {
  const dir = makeRepo()
  write(dir, 'README.md', '# fixture\n')
  write(dir, 'docs/CI_AND_HOOKS.md', 'old\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'init'])

  write(dir, 'README.md', '# fixture v2\n')
  write(dir, 'docs/CI_AND_HOOKS.md', 'new\n')
  assert.throws(
    () => applyBaseline({ cwd: dir, label: 'docs-only' }),
    (error) => error.code === 'FALSIFY_BASELINE_NO_IMPLEMENTATION',
  )
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), '# fixture v2\n')
  assert.equal(fs.readFileSync(path.join(dir, 'docs/CI_AND_HOOKS.md'), 'utf8'), 'new\n')
  assert.equal(git(dir, ['stash', 'list']).trim(), '')
  assert.equal(readBaselineManifest(dir), null)
})

test('真实仓库：未跟踪的新实现与回归测试，基线只撤实现并完整恢复', () => {
  const dir = makeRepo()
  write(dir, 'README.md', '# fixture\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'init'])

  write(dir, 'scripts/new-helper.mjs', 'export const helper = true\n')
  write(dir, 'test/new-helper.test.mjs', "import assert from 'node:assert/strict'\nassert.equal(1, 1)\n")

  const applied = applyBaseline({ cwd: dir, label: 'untracked-impl' })
  assert.equal(applied.ok, true)
  assert.deepEqual(applied.stashFiles, ['scripts/new-helper.mjs'])
  assert.deepEqual(applied.keepTestFiles, ['test/new-helper.test.mjs'])
  assert.equal(fs.existsSync(path.join(dir, 'scripts/new-helper.mjs')), false)
  assert.equal(fs.existsSync(path.join(dir, 'test/new-helper.test.mjs')), true)

  const restored = restoreBaseline({ cwd: dir })
  assert.equal(restored.ok, true)
  assert.equal(restored.verified, true)
  assert.equal(fs.readFileSync(path.join(dir, 'scripts/new-helper.mjs'), 'utf8'), 'export const helper = true\n')
  assert.equal(fs.readFileSync(path.join(dir, 'test/new-helper.test.mjs'), 'utf8'), "import assert from 'node:assert/strict'\nassert.equal(1, 1)\n")
  assert.equal(git(dir, ['stash', 'list']).trim(), '')
  assert.equal(readBaselineManifest(dir), null)

  const scriptSource = fs.readFileSync(new URL('../scripts/falsify-baseline.mjs', import.meta.url))
  const selfDir = makeRepo()
  write(selfDir, 'README.md', '# fixture\n')
  git(selfDir, ['add', '-A'])
  git(selfDir, ['commit', '-qm', 'init'])
  const scriptPath = path.join(selfDir, 'scripts', 'falsify-baseline.mjs')
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true })
  fs.writeFileSync(scriptPath, scriptSource)
  const push = spawnSync(process.execPath, [scriptPath, 'push', '--label', 'self-untracked'], {
    cwd: selfDir, encoding: 'utf8', windowsHide: true, timeout: 60000,
  })
  assert.equal(push.status, 0, `自撤基线 push 失败：${push.stderr || push.stdout}`)
  const selfApplied = JSON.parse(push.stdout)
  assert.equal(fs.existsSync(scriptPath), false)
  assert.ok(selfApplied.runnerPath, '自撤时未生成恢复入口')
  assert.equal(fs.existsSync(selfApplied.runnerPath), true)
  const pop = spawnSync(process.execPath, [selfApplied.runnerPath, 'pop'], {
    cwd: selfDir, encoding: 'utf8', windowsHide: true, timeout: 60000,
  })
  assert.equal(pop.status, 0, `自撤基线 pop 失败：${pop.stderr || pop.stdout}`)
  const selfRestored = JSON.parse(pop.stdout)
  assert.equal(selfRestored.verified, true)
  assert.equal(fs.readFileSync(scriptPath).equals(scriptSource), true)
  assert.equal(fs.existsSync(selfApplied.runnerPath), false)
  assert.equal(readBaselineManifest(selfDir), null)
  assert.equal(git(selfDir, ['stash', 'list']).trim(), '')
})

test('真实仓库：脚本经符号链接别名运行时仍生成自撤恢复入口', () => {
  const selfDir = makeRepo()
  write(selfDir, 'README.md', '# fixture\n')
  git(selfDir, ['add', '-A'])
  git(selfDir, ['commit', '-qm', 'init'])
  const scriptSource = fs.readFileSync(new URL('../scripts/falsify-baseline.mjs', import.meta.url))
  const scriptPath = path.join(selfDir, 'scripts', 'falsify-baseline.mjs')
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true })
  fs.writeFileSync(scriptPath, scriptSource)

  const aliasBase = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-falsify-alias-'))
  tempRoots.push(aliasBase)
  const aliasDir = path.join(aliasBase, 'alias')
  fs.symlinkSync(selfDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir')
  const aliasScript = path.join(aliasDir, 'scripts', 'falsify-baseline.mjs')

  const push = spawnSync(process.execPath, ['--preserve-symlinks-main', aliasScript, 'push', '--label', 'alias-self'], {
    cwd: selfDir, encoding: 'utf8', windowsHide: true, timeout: 60000,
  })
  assert.equal(push.status, 0, `别名运行基线 push 失败：${push.stderr || push.stdout}`)
  const selfApplied = JSON.parse(push.stdout)
  assert.ok(selfApplied.runnerPath, '符号链接别名下未生成恢复入口')
  assert.equal(fs.existsSync(selfApplied.runnerPath), true)

  const pop = spawnSync(process.execPath, [selfApplied.runnerPath, 'pop'], {
    cwd: selfDir, encoding: 'utf8', windowsHide: true, timeout: 60000,
  })
  assert.equal(pop.status, 0, `别名运行基线 pop 失败：${pop.stderr || pop.stdout}`)
  assert.equal(JSON.parse(pop.stdout).verified, true)
  assert.equal(fs.readFileSync(scriptPath).equals(scriptSource), true)
  assert.equal(fs.existsSync(selfApplied.runnerPath), false)
  assert.equal(readBaselineManifest(selfDir), null)
  assert.equal(git(selfDir, ['stash', 'list']).trim(), '')
  fs.unlinkSync(aliasDir)
})
