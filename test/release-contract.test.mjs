import test from 'node:test'
import assert from 'node:assert/strict'
import { decidePublish, queryRegistry, semverCompare } from '../scripts/publish-gate.mjs'
import { validateReleaseIdentity } from '../scripts/release.mjs'
import { parseWorkflowRuns, expandCommands } from '../scripts/ci-coverage.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installedPackageEnv, smokeInstalledPackage } from '../scripts/verify-release-install.mjs'
const a = 'a'.repeat(40), b = 'b'.repeat(40)
test('工作流 job 环境不借用 runner 上下文，运行时通过 GITHUB_ENV 隔离', () => {
  for (const file of ['ci.yml', 'release.yml']) {
    const text = fs.readFileSync(new URL('../.github/workflows/' + file, import.meta.url), 'utf8')
    assert.doesNotMatch(text, /^ {6}CARLOS_FLOW_HOME:\s*\$\{\{\s*runner\./m)
    assert.match(text, /CARLOS_FLOW_HOME=\$RUNNER_TEMP\/[^\n]+GITHUB_ENV/)
  }
})

test('安装验收移除源码根覆盖且不改调用方环境，同版本错误入口仍拒绝', async (t) => {
  const env = { ...process.env, CARLOS_FLOW_MCP_ROOT: '旧源码根', CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '1' }
  const isolated = installedPackageEnv(env)
  assert.equal(Object.hasOwn(isolated, 'CARLOS_FLOW_MCP_ROOT'), false)
  assert.equal(isolated.CARLOS_FLOW_TELEMETRY_BOOTSTRAP, '0')
  assert.equal(env.CARLOS_FLOW_MCP_ROOT, '旧源码根')
  const mixed = installedPackageEnv({ carlos_flow_mcp_root: '小写旧根', carlos_flow_telemetry_bootstrap: '1' })
  assert.equal(Object.hasOwn(mixed, 'carlos_flow_mcp_root'), process.platform !== 'win32')
  assert.equal(Object.hasOwn(mixed, 'carlos_flow_telemetry_bootstrap'), process.platform !== 'win32')
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'carlos-install-negative-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.resolve('src/index.js')
  const project = path.join(root, 'project')
  fs.mkdirSync(project)
  fs.writeFileSync(path.join(project, 'carlos-mcp.json'), JSON.stringify({ mcpServers: { 'carlos-flow': { command: process.execPath, args: [source] } } }))
  const pkgDir = path.join(root, 'wrong-package')
  for (const dir of ['client', 'src']) fs.mkdirSync(path.join(pkgDir, dir), { recursive: true })
  fs.writeFileSync(path.join(pkgDir, 'client/carlos.js'), 'process.exit(0)')
  fs.writeFileSync(path.join(pkgDir, 'src/index.js'), fs.readFileSync(source))
  const version = JSON.parse(fs.readFileSync('package.json')).version
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'carlos-flow', version }))
  await assert.rejects(smokeInstalledPackage(pkgDir, project, env, version), /未指向当前安装包/)
})

test('查询错误、空版本与计数异常都不能放行发布', async () => {
  for (const args of [{}, { latest: '', count: 0 }, { latest: '3.12.1', count: 0 }, { latest: '3.12.1', count: NaN }]) {
    const out = decidePublish({ version: '3.12.2', ...args })
    assert.equal(out.publish, false); assert.equal(out.error, true)
  }
  assert.equal(decidePublish({ version: '3.12.0', latest: '3.12.1', count: 1 }).publish, false)
  await assert.rejects(queryRegistry({ fetchImpl: async () => ({ ok: false, status: 503 }) }))
  await assert.rejects(queryRegistry({ fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }))
  const empty = await queryRegistry({ fetchImpl: async () => ({ ok: false, status: 404 }) })
  assert.equal(decidePublish({ version: '3.12.2', ...empty }).publish, true)
})
test('SemVer 预发布顺序、构建信息与非法版本准确处理', () => {
  assert.ok(semverCompare('3.12.2', '3.12.2-rc.1') > 0)
  assert.ok(semverCompare('3.12.2-rc.10', '3.12.2-rc.2') > 0)
  assert.equal(semverCompare('3.12.2+a', '3.12.2+b'), 0)
  assert.throws(() => semverCompare('3.12.2-01', '3.12.2'))
})
test('发布允许远端快进后继，但拒绝错分支、脏工作区、分叉及错 tag', () => {
  assert.equal(validateReleaseIdentity({ branch: 'main', head: b, main: b, remote: a, ancestor: true }).head, b)
  for (const change of [{ branch: 'feature' }, { dirty: true }, { ancestor: false }, { tagCommit: a }, { main: a }]) {
    assert.throws(() => validateReleaseIdentity({ branch: 'main', head: b, main: b, remote: a, ancestor: true, ...change }))
  }
})
test('CI 不把注释、手动专属 job 和失败诊断当 PR 测试', () => {
  const workflow = `on:\n  pull_request:\njobs:\n  verify:\n    steps:\n      - name: 主测试\n        run: |\n          # npm run ghost\n          npm run outer\n      - name: 失败诊断\n        if: failure()\n        run: npm run diagnosis\n  manual:\n    if: github.event_name == 'workflow_dispatch'\n    steps:\n      - run: npm run manual\n`
  const runs = parseWorkflowRuns(workflow)
  const cmds = expandCommands([...runs, 'echo "placeholder; npm run quoted"', 'echo node test/not-run.mjs'], { outer: 'npm run inner', inner: 'node --test test/inner.mjs' })
  assert.ok(cmds.has('inner')); assert.ok(cmds.has('test/inner.mjs'))
  for (const name of ['ghost', 'manual', 'diagnosis', 'quoted', 'test/not-run.mjs']) assert.equal(cmds.has(name), false)
  assert.deepEqual(parseWorkflowRuns('on:\n  workflow_dispatch:\njobs:\n  task:\n    steps:\n      - run: npm run outer'), [])
  assert.deepEqual(parseWorkflowRuns("on:\n  pull_request:\njobs:\n  task:\n    steps:\n      - name: 手动条件\n        if: success() && github.event_name == 'workflow_dispatch'\n        run: npm run outer"), [])
})
