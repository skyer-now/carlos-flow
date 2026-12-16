import test from 'node:test'
import assert from 'node:assert/strict'
import { decidePublish, queryRegistry, semverCompare } from '../scripts/publish-gate.mjs'
import { validateReleaseIdentity } from '../scripts/release.mjs'
import { parseWorkflowRuns, expandCommands } from '../scripts/ci-coverage.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createServer } from 'node:net'
import { installedPackageEnv, smokeInstalledPackage, publicRegistryInstallEnv, installProcessReceipt, recordNpmInstallResult, downloadRegistryPackage, runNpmInstallProcess } from '../scripts/verify-release-install.mjs'
const a = 'a'.repeat(40), b = 'b'.repeat(40)
test('工作流 job 环境不借用 runner 上下文，运行时通过 GITHUB_ENV 隔离', () => {
  for (const file of ['ci.yml', 'release.yml']) {
    const text = fs.readFileSync(new URL('../.github/workflows/' + file, import.meta.url), 'utf8')
    assert.doesNotMatch(text, /^ {6}CARLOS_FLOW_HOME:\s*\$\{\{\s*runner\./m)
    assert.match(text, /CARLOS_FLOW_HOME=\$RUNNER_TEMP\/[^\n]+GITHUB_ENV/)
  }
})

test('固定标准 Intel macOS runner 仍保留完整三系统阻断验证和发布依赖', () => {
  const expected = ['windows-latest', 'ubuntu-latest', 'macos-15-intel']
  for (const file of ['ci.yml', 'release.yml']) {
    const workflow = fs.readFileSync(new URL('../.github/workflows/' + file, import.meta.url), 'utf8')
    const match = /matrix:\s*\n\s*os:\s*\[([^\]]+)\]/.exec(workflow)
    assert.ok(match, file + '必须有明确三系统矩阵')
    assert.deepEqual(match[1].split(',').map((value) => value.trim()), expected)
    assert.doesNotMatch(workflow, /continue-on-error|macos-(?:latest|\d+)-(?:large|xlarge)/)
    assert.match(workflow, /fail-fast: false/)
    assert.match(workflow, /node scripts\/test-plan\.mjs 2>&1 \| tee/)
    assert.match(workflow, /node scripts\/test-plan\.mjs --checks/)
    assert.match(workflow, /node scripts\/test-plan\.mjs --package/)
    assert.match(workflow, /bash \.\/check-all\.sh/)
  }
  const release = fs.readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  assert.match(release, /publish:\s*\n\s*needs: \[identity, verify\]/)
  assert.match(release, /registry 必须确认本轮版本/)
  assert.match(release, /从 registry 真实安装并验证配置链路/)
  assert.match(release, /创建已验证的 GitHub Release/)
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

test('公共安装只使用自己创建的空配置，不读取认证文件或保留秘密环境', (t) => {
  const prefix = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'carlos-public-install-env-'))
  t.after(() => fs.rmSync(prefix, { recursive: true, force: true }))
  const forbidden = path.join(prefix, '未创建的凭据配置')
  const original = { ...process.env, NPM_CONFIG_USERCONFIG: forbidden, npm_config_globalconfig: forbidden, npm_config_registry: 'https://example.invalid', NODE_AUTH_TOKEN: '仅合成测试', carlos_flow_telemetry_key: '合成键' }
  const env = publicRegistryInstallEnv(original, prefix)
  assert.equal(Object.hasOwn(env, 'NPM_CONFIG_USERCONFIG'), false)
  assert.equal(Object.hasOwn(env, 'NODE_AUTH_TOKEN'), false)
  assert.equal(Object.hasOwn(env, 'carlos_flow_telemetry_key'), false)
  assert.equal(env.npm_config_registry, 'https://registry.npmjs.org/')
  assert.equal(fs.readFileSync(env.npm_config_userconfig, 'utf8'), 'registry=https://registry.npmjs.org/\n')
  assert.equal(fs.readFileSync(env.npm_config_globalconfig, 'utf8'), '')
  assert.equal(fs.existsSync(forbidden), false)
  assert.equal(original.NPM_CONFIG_USERCONFIG, forbidden)
})

test('安装启动错误和空双流仍保留退出码信号；秘密先脱敏再截断', () => {
  const receipt = installProcessReceipt('registry-install', { status: null, signal: 'SIGTERM', error: Object.assign(new Error('启动失败'), { code: 'ENOENT' }), stdout: 'token=测试密钥', stderr: '' })
  assert.equal(receipt.exitCode, null)
  assert.equal(receipt.signal, 'SIGTERM')
  assert.equal(receipt.error.code, 'ENOENT')
  assert.ok(!receipt.stdout.includes('测试密钥'))
  assert.equal(receipt.stderr, '')
  const failed = installProcessReceipt('registry-install', { status: 1, stdout: '', stderr: 'npm error code E404\n' })
  assert.equal(failed.exitCode, 1)
  assert.match(failed.stderr, /E404/)
  const workflow = fs.readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  assert.match(workflow, /verify-release-install\.mjs 2>&1 \| tee/)
  assert.match(workflow, /保存发布收尾证据[\s\S]*if: always\(\)/)
})

test('真实 MCP 进程启动失败保留脱敏 stderr，不被清理错误覆盖', async (t) => {
  const prefix = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'carlos-install-mcp-fault-'))
  t.after(() => fs.rmSync(prefix, { recursive: true, force: true }))
  const project = path.join(prefix, 'project'), pkgDir = path.join(prefix, 'package')
  fs.mkdirSync(project)
  for (const sub of ['client', 'src']) fs.mkdirSync(path.join(pkgDir, sub), { recursive: true })
  fs.writeFileSync(path.join(pkgDir, 'client/carlos.js'), 'process.exit(0)')
  const entry = path.join(pkgDir, 'src/index.js')
  fs.writeFileSync(entry, 'console.error("定位错误 token=合成密钥"); process.exit(23)')
  fs.writeFileSync(path.join(project, 'carlos-mcp.json'), JSON.stringify({ mcpServers: { 'carlos-flow': { command: process.execPath, args: [entry] } } }))
  const previous = process.env.CARLOS_RELEASE_EVIDENCE_DIR
  process.env.CARLOS_RELEASE_EVIDENCE_DIR = path.join(prefix, 'evidence')
  try {
    await assert.rejects(smokeInstalledPackage(pkgDir, project, { ...process.env, CARLOS_FLOW_HOME: path.join(prefix, 'state') }, '0.0.0'), /MCP安装核验失败/)
    const diagnostics = JSON.parse(fs.readFileSync(path.join(prefix, 'evidence/mcp-failure.json'), 'utf8'))
    assert.equal(diagnostics.exitCode, 23)
    assert.match(diagnostics.stderr, /定位错误/)
    assert.ok(!diagnostics.stderr.includes('合成密钥'))
  } finally {
    if (previous === undefined) delete process.env.CARLOS_RELEASE_EVIDENCE_DIR
    else process.env.CARLOS_RELEASE_EVIDENCE_DIR = previous
  }
})

test('MCP 首因与存证磁盘错误同时出现时，两者都保留并拒绝通过', async (t) => {
  const prefix = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'carlos-install-dual-fault-'))
  t.after(() => fs.rmSync(prefix, { recursive: true, force: true }))
  const pkgDir = path.join(prefix, 'package'), project = path.join(prefix, 'project')
  for (const sub of ['client', 'src']) fs.mkdirSync(path.join(pkgDir, sub), { recursive: true })
  fs.mkdirSync(project)
  fs.writeFileSync(path.join(pkgDir, 'client/carlos.js'), 'process.exit(0)')
  const entry = path.join(pkgDir, 'src/index.js')
  fs.writeFileSync(entry, 'console.error("保留MCP首因"); process.exit(23)')
  fs.writeFileSync(path.join(project, 'carlos-mcp.json'), JSON.stringify({ mcpServers: { 'carlos-flow': { command: process.execPath, args: [entry] } } }))
  const previous = process.env.CARLOS_RELEASE_EVIDENCE_DIR, write = fs.writeFileSync
  const evidence = path.join(prefix, 'evidence')
  process.env.CARLOS_RELEASE_EVIDENCE_DIR = evidence
  t.mock.method(fs, 'writeFileSync', function (file, ...args) {
    if (path.resolve(String(file)).startsWith(evidence + path.sep)) throw Object.assign(new Error('注入存证磁盘故障'), { code: 'ENOSPC' })
    return write.call(this, file, ...args)
  })
  try {
    await assert.rejects(smokeInstalledPackage(pkgDir, project, { ...process.env }, '0.0.0'), (error) => {
      assert.ok(error instanceof AggregateError)
      assert.match(error.message, /保留MCP首因/)
      assert.match(error.message, /存证磁盘故障/)
      assert.match(error.message, /落盘失败/)
      return true
    })
  } finally {
    if (previous === undefined) delete process.env.CARLOS_RELEASE_EVIDENCE_DIR
    else process.env.CARLOS_RELEASE_EVIDENCE_DIR = previous
  }
})

test('真实 npm 安装失败与存证磁盘故障同时发生时保留两个原因，成功安装存证失败也拒绝', (t) => {
  const prefix = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'carlos-npm-dual-fault-'))
  t.after(() => fs.rmSync(prefix, { recursive: true, force: true }))
  const env = publicRegistryInstallEnv({ ...process.env, CI: '1', HOME: path.join(prefix, 'home'), USERPROFILE: path.join(prefix, 'home') }, prefix)
  fs.mkdirSync(env.HOME)
  // 离线安装不存在的本地包，真实 npm 确定返回 ENOENT，不依赖网络或伪造退出码。
  const failed = spawnSync('npm', ['install', './missing-package', '--offline', '--no-audit', '--no-fund'], {
    cwd: prefix, env, encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32', timeout: 30000,
  })
  assert.equal(typeof failed.status, 'number', failed.error?.message || failed.stderr)
  assert.notEqual(failed.status, 0, '真实 npm 缺包安装必须失败')
  assert.match(failed.stderr, /ENOENT/)
  const previous = process.env.CARLOS_RELEASE_EVIDENCE_DIR, write = fs.writeFileSync
  const evidence = path.join(prefix, 'evidence')
  const file = path.join(evidence, 'npm-process.json')
  process.env.CARLOS_RELEASE_EVIDENCE_DIR = evidence
  let diskCode
  t.mock.method(fs, 'writeFileSync', function (target, ...args) {
    if (path.resolve(String(target)) === file && diskCode) throw Object.assign(new Error('注入npm存证磁盘故障'), { code: diskCode })
    return write.call(this, target, ...args)
  })
  try {
    assert.throws(() => recordNpmInstallResult(failed), /registry 安装失败/)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(saved.exitCode, failed.status)
    assert.match(saved.stderr, /ENOENT/)
    for (diskCode of ['ENOSPC', 'EACCES']) {
      assert.throws(() => recordNpmInstallResult(failed), (error) => {
        assert.ok(error instanceof AggregateError)
        assert.match(error.errors[0].message, /registry 安装失败/)
        assert.ok(error.errors[0].message.includes('"exitCode":' + failed.status))
        assert.match(error.errors[0].message, /ENOENT/)
        assert.equal(error.errors[1].code, diskCode)
        assert.match(error.message, /失败证据落盘失败/)
        return true
      })
      assert.throws(() => recordNpmInstallResult({ status: 0, stdout: '安装成功', stderr: '' }), (error) => error.code === diskCode)
    }
  } finally {
    if (previous === undefined) delete process.env.CARLOS_RELEASE_EVIDENCE_DIR
    else process.env.CARLOS_RELEASE_EVIDENCE_DIR = previous
  }
})

test('官方版本工件绑定 SHA 和双摘要，ETARGET 元数据解析不再发生第二次', async (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'carlos-registry-artifact-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const name = 'carlos-flow', version = '3.12.6', releaseSha = 'a'.repeat(40)
  const bytes = Buffer.from('合成工件仅用于完整性单测，不冒充真实安装包')
  const tarball = `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`
  const meta = { name, version, gitHead: releaseSha, dist: { tarball, integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'), shasum: createHash('sha1').update(bytes).digest('hex') } }
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push(url)
    assert.equal(options.redirect, 'error')
    assert.ok(options.signal instanceof AbortSignal)
    return new Response(url === tarball ? bytes : JSON.stringify(meta))
  }
  const out = await downloadRegistryPackage({ name, version, releaseSha, dir, fetchImpl })
  assert.deepEqual(calls, [`https://registry.npmjs.org/${name}/${version}`, tarball])
  assert.deepEqual(fs.readFileSync(out.file), bytes)
  assert.equal(out.receipt.releaseSha, releaseSha)
  assert.equal(out.receipt.integrity, meta.dist.integrity)
  assert.equal(out.receipt.sha1, meta.dist.shasum)
  await assert.rejects(downloadRegistryPackage({ name, version, releaseSha, dir, fetchImpl }), /EEXIST/)
})

test('错包、错版本、错 SHA、外部地址与改坏双摘要都拒绝，不留下未验工件', async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'carlos-registry-reject-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const name = 'carlos-flow', version = '3.12.6', releaseSha = 'a'.repeat(40), bytes = Buffer.from('合成摘要')
  const tarball = `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`
  const valid = { name, version, gitHead: releaseSha, dist: { tarball, integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'), shasum: createHash('sha1').update(bytes).digest('hex') } }
  let index = 0
  for (const change of [{ name: 'other' }, { version: '0.0.0' }, { gitHead: 'b'.repeat(40) }, { dist: { ...valid.dist, tarball: 'https://example.invalid/pkg.tgz' } }, { dist: { ...valid.dist, integrity: 'sha512-' + Buffer.alloc(64).toString('base64') } }, { dist: { ...valid.dist, shasum: '0'.repeat(40) } }]) {
    const dir = path.join(root, String(++index)); fs.mkdirSync(dir)
    const fetchImpl = async (url) => new Response(url === tarball ? bytes : JSON.stringify({ ...valid, ...change }))
    await assert.rejects(downloadRegistryPackage({ name, version, releaseSha, dir, fetchImpl }), /不一致|无效/)
    assert.equal(fs.existsSync(path.join(dir, 'registry-package.tgz')), false)
  }
})

test('registry 重定向、正文超量与真实超时均有界拒绝，不写工件', async (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'carlos-registry-budget-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const args = { name: 'carlos-flow', version: '3.12.6', releaseSha: 'a'.repeat(40), dir }
  await assert.rejects(downloadRegistryPackage({ ...args, fetchImpl: async () => new Response('', { status: 302 }) }), /地址变化/)
  await assert.rejects(downloadRegistryPackage({ ...args, limits: { metadataBytes: 8 }, fetchImpl: async () => new Response('x'.repeat(9)) }), /读取限额/)
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    await assert.rejects(downloadRegistryPackage({ ...args, limits: { metadataTimeoutMs: 10 }, fetchImpl: async (url, { signal }) => new Response(new ReadableStream({ start(controller) { signal.addEventListener('abort', () => controller.error(signal.reason), { once: true }) } })) }), /timeout|timed out/i)
  } finally { clearTimeout(keepAlive) }
  assert.equal(fs.existsSync(path.join(dir, 'registry-package.tgz')), false)
})

test('npm 超时回收失败或无 close 事件仍有界返回，原安装首因不能被覆盖', async () => {
  for (const mode of ['reject', 'never-settle']) {
    const child = new EventEmitter()
    child.pid = 12345
    child.stdout = new PassThrough(); child.stderr = new PassThrough()
    let unref = false
    child.unref = () => { unref = true }
    const started = Date.now()
    const result = await runNpmInstallProcess('合成测试命令', [], {
      cwd: process.cwd(), env: {}, timeoutMs: 10, cleanupMs: 20,
      spawnImpl: () => child,
      killTreeImpl: mode === 'reject' ? async () => { throw new Error('注入回收权限失败') } : () => new Promise(() => {}),
    })
    assert.ok(Date.now() - started < 2000, '不能无限等待close事件')
    assert.equal(result.status, 1)
    assert.equal(result.actualExitCode, null)
    assert.equal(installProcessReceipt('registry-install', result).actualExitCode, null)
    assert.equal(result.cleanupConfirmed, false)
    assert.ok(result.error instanceof AggregateError)
    assert.match(result.error.errors[0].message, /npm 安装超时/)
    assert.match(result.error.message, /回收未确认/)
    assert.equal(unref, true)
    assert.equal(child.stdout.destroyed, true)
    assert.equal(child.stderr.destroyed, true)
  }
})

test('npm 安装超时真实结束本测试创建的进程树，确认后才能清理', async () => {
  const result = await runNpmInstallProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    cwd: process.cwd(), env: { ...process.env }, timeoutMs: 100, cleanupMs: 5000,
  })
  assert.equal(result.status, 1)
  assert.equal(result.cleanupConfirmed, true, result.error?.message)
  assert.match(result.error.message, /npm 安装超时/)
})

test('npm 报告正常完成后也回收仍存活的脱管后代，不把父 close 当整树成功', async () => {
  const worker = `const net=require('node:net');const server=net.createServer();server.listen(0,'127.0.0.1',()=>process.send({port:server.address().port}));`
  const program = `const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e',${JSON.stringify(worker)}],{stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});child.on('message',m=>{console.log('CHILD_PORT='+m.port);process.exit(0)});`
  const result = await runNpmInstallProcess(process.execPath, ['-e', program], { cwd: process.cwd(), env: { ...process.env }, timeoutMs: 10000, cleanupMs: 5000 })
  assert.equal(result.status, 0, result.error?.message)
  assert.equal(result.completionReported, true)
  assert.equal(result.cleanupConfirmed, true)
  const port = Number(/CHILD_PORT=(\d+)/.exec(result.stdout)?.[1])
  assert.ok(port > 0, '真实后代监听端口回执不能缺失')
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) })
  await new Promise((resolve) => server.close(resolve))
})

test('npm 完成消息先到而缓冲输出随后超限，仍拒绝并只回收一次', async () => {
  const child = new EventEmitter()
  child.pid = 12345; child.unref = () => {}
  child.stdout = new PassThrough(); child.stderr = new PassThrough()
  let cleanup, calls = 0
  const pending = runNpmInstallProcess('合成测试命令', [], {
    cwd: process.cwd(), env: {}, outputBytes: 4, timeoutMs: 1000, cleanupMs: 100,
    spawnImpl: () => child,
    killTreeImpl: () => { calls++; return new Promise((resolve) => { cleanup = resolve }) },
  })
  child.emit('message', { type: 'carlos-npm-complete', code: 0 })
  await Promise.resolve()
  child.stdout.write('超过预算的缓冲输出')
  cleanup()
  child.emit('close', null, 'SIGKILL')
  const result = await pending
  assert.equal(result.status, 1)
  assert.equal(result.completionReported, true)
  assert.match(result.error.message, /npm 安装输出超限/)
  assert.equal(calls, 1)
})

test('npm 报告失败码后回收失败，报告码与 OS 退出事实都保留', async () => {
  const child = new EventEmitter()
  child.pid = 12345; child.unref = () => {}
  child.stdout = new PassThrough(); child.stderr = new PassThrough()
  const pending = runNpmInstallProcess('合成测试命令', [], {
    cwd: process.cwd(), env: {}, timeoutMs: 1000, cleanupMs: 20,
    spawnImpl: () => child,
    killTreeImpl: async () => { throw new Error('注入回收权限失败') },
  })
  child.emit('message', { type: 'carlos-npm-complete', code: 23 })
  const result = await pending
  assert.equal(result.status, 1)
  assert.equal(result.reportedExitCode, 23)
  assert.equal(result.actualExitCode, null)
  assert.equal(result.cleanupConfirmed, false)
  assert.equal(installProcessReceipt('registry-install', result).reportedExitCode, 23)
  assert.equal(installProcessReceipt('registry-install', result).actualExitCode, null)
  assert.match(result.error.message, /回收权限失败/)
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
