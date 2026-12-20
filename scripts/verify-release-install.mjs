// 发布后在隔离目录真实安装：产品 init → 读取配置 → MCP 握手 → 门面与拒绝路径。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startMcpClient } from './runtime-mcp-client.mjs'
import { isSensitiveKey, redact } from '../src/redact.js'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 安装验收不能继承工作流的源码根覆盖；产品的显式覆盖语义仍由 CLI 保留。
export function installedPackageEnv(env) {
  const isolated = { ...env }
  for (const key of Object.keys(isolated)) {
    const name = process.platform === 'win32' ? key.toUpperCase() : key
    if (name === 'CARLOS_FLOW_MCP_ROOT' || name === 'CARLOS_FLOW_TELEMETRY_BOOTSTRAP') delete isolated[key]
  }
  isolated.CARLOS_FLOW_TELEMETRY_BOOTSTRAP = '0'
  return isolated
}

export function publicRegistryInstallEnv(env, prefix) {
  const isolated = installedPackageEnv(env)
  for (const key of Object.keys(isolated)) if (/^npm_config_/i.test(key) || isSensitiveKey(key)) delete isolated[key]
  const user = path.join(prefix, 'public-user.npmrc'), global = path.join(prefix, 'public-global.npmrc')
  fs.writeFileSync(user, 'registry=https://registry.npmjs.org/\n')
  fs.writeFileSync(global, '')
  return { ...isolated, npm_config_userconfig: user, npm_config_globalconfig: global, npm_config_registry: 'https://registry.npmjs.org/', npm_config_cache: path.join(prefix, 'cache') }
}

export function installProcessReceipt(stage, result) {
  return { stage, exitCode: result.status ?? null, actualExitCode: Object.hasOwn(result, 'actualExitCode') ? result.actualExitCode : result.status ?? null, signal: result.signal || null, reportedExitCode: result.reportedExitCode ?? null, completionReported: result.completionReported ?? null, cleanupConfirmed: result.cleanupConfirmed ?? null, error: result.error ? { code: result.error.code || null, message: redact(result.error.message).slice(0, 3000) } : null, stdout: redact(result.stdout || '').slice(-16000), stderr: redact(result.stderr || '').slice(-16000) }
}

function saveReleaseEvidence(file, value) {
  if (!process.env.CARLOS_RELEASE_EVIDENCE_DIR) return
  const dir = process.env.CARLOS_RELEASE_EVIDENCE_DIR
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, file), JSON.stringify(value, null, 2))
}

// 主失败先建立；存证失败必须附加，不能用磁盘异常把原故障覆盖掉。
function preserveFailureEvidence(file, value, primary) {
  try { saveReleaseEvidence(file, value); return primary }
  catch (error) { return new AggregateError([primary, error], primary.message + '；失败证据落盘失败：' + redact(error.message), { cause: primary }) }
}

async function readRegistryResponse(url, maxBytes, timeoutMs, fetchImpl) {
  const response = await fetchImpl(url, { redirect: 'error', headers: { 'cache-control': 'no-cache', accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok || response.redirected || (response.url && response.url !== url)) {
    try { await response.body?.cancel() } catch { /* 保留地址/HTTP拒绝 */ }
    throw new Error('registry 读取失败或地址变化：HTTP ' + response.status)
  }
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) { await response.body?.cancel(); throw new Error('registry 响应超出读取限额') }
  if (!response.body) throw new Error('registry 响应缺少正文')
  const reader = response.body.getReader(), chunks = []
  let bytes = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      bytes += part.value.byteLength
      if (bytes > maxBytes) throw new Error('registry 响应超出读取限额')
      chunks.push(Buffer.from(part.value))
    }
    return Buffer.concat(chunks, bytes)
  } catch (error) { try { await reader.cancel() } catch { /* 保留读取首因 */ } throw error }
  finally { reader.releaseLock() }
}

// 直接安装已确认版本的官方工件，避免 npm 再解析另一份 packument 产生 ETARGET。
// gitHead 是发布身份校验，不是签名；来源固定为官方 HTTPS，完整性另以双摘要核验。
export async function downloadRegistryPackage({ name, version, releaseSha, dir, fetchImpl = fetch, limits = {} }) {
  if (name !== 'carlos-flow' || !/^\d+\.\d+\.\d+$/.test(version) || !/^[a-f0-9]{40}$/.test(releaseSha || '')) throw new Error('发布包身份参数无效')
  // 测试/调用方只可收紧预算，不能扩大读取或等待边界。
  const cap = (key, max) => Number.isInteger(limits[key]) && limits[key] > 0 ? Math.min(limits[key], max) : max
  const endpoint = `https://registry.npmjs.org/${name}/${version}`
  const meta = JSON.parse((await readRegistryResponse(endpoint, cap('metadataBytes', 256 * 1024), cap('metadataTimeoutMs', 20000), fetchImpl)).toString('utf8'))
  if (meta.name !== name || meta.version !== version || meta.gitHead !== releaseSha) throw new Error('registry 包名、版本或发布 SHA 不一致')
  const tarball = `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`
  if (meta.dist?.tarball !== tarball || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(meta.dist?.integrity || '') || !/^[a-f0-9]{40}$/.test(meta.dist?.shasum || '')) throw new Error('registry 工件地址或完整性声明无效')
  const bytes = await readRegistryResponse(tarball, cap('tarballBytes', 8 * 1024 * 1024), cap('tarballTimeoutMs', 30000), fetchImpl)
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  const sha1 = createHash('sha1').update(bytes).digest('hex')
  if (integrity !== meta.dist.integrity || sha1 !== meta.dist.shasum) throw new Error('registry 工件完整性不一致')
  const file = path.join(dir, 'registry-package.tgz')
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 })
  return { file, receipt: { name, version, releaseSha, endpoint, tarball, integrity, sha1, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, source: 'official-registry-version-artifact' } }
}

async function killNpmTree(child, timeoutMs) {
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
    return
  }
  await new Promise((resolve, reject) => {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    const timer = setTimeout(() => { killer.kill(); killer.unref(); reject(new Error('npm 进程树回收工具超时')) }, timeoutMs)
    killer.once('error', (error) => { clearTimeout(timer); reject(error) })
    killer.once('close', (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('npm 进程树回收工具退出码：' + code)) })
  })
}

// npm 正常退出前先报告结果并保持本进程存活，让父进程能在 Windows 上回收仍有父链的后代。
// 逻辑完成码与真正的 OS 退出码/信号分开存证，不把收到完成消息当作进程已经结束。
const npmExitSupervisor = 'data:text/javascript,' + encodeURIComponent(`
import process from 'node:process';
if (typeof process.send !== 'function') throw new Error('npm 安装监督通道缺失');
let reported = false;
const complete = (value) => {
  if (reported) return;
  reported = true;
  const code = Number(value ?? process.exitCode ?? 0);
  setInterval(() => {}, 1000);
  process.send({ type: 'carlos-npm-complete', code: Number.isInteger(code) ? code : 1 });
};
process.exit = complete;
process.once('beforeExit', complete);
`)

// 实际安装与测试共用有界生命周期；注入项只供代码级测试，不来自 CLI 参数。
export function runNpmInstallProcess(command, args, { cwd, env, timeoutMs = 180000, cleanupMs = 10000, outputBytes = 4 * 1024 * 1024, spawnImpl = spawn, killTreeImpl = killNpmTree }) {
  const cap = (value, max) => Number.isInteger(value) && value > 0 ? Math.min(value, max) : max
  timeoutMs = cap(timeoutMs, 180000); cleanupMs = cap(cleanupMs, 10000); outputBytes = cap(outputBytes, 4 * 1024 * 1024)
  return new Promise((resolve) => {
    const child = spawnImpl(command, ['--import', npmExitSupervisor, ...args], { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    const chunks = { stdout: [], stderr: [] }, totals = { stdout: 0, stderr: 0 }
    let primary, cleanupError, stopped = false, closed = false, settled = false, killDone = false, killConfirmed = false, status = null, reportedExitCode = null, actualExitCode = null, signal = null, cleanupTimer, completionReported = false
    const finish = (cleanupConfirmed) => {
      if (settled) return
      settled = true; clearTimeout(timer); clearTimeout(cleanupTimer)
      if (!cleanupConfirmed) {
        // 无法确认回收时有界返回失败，保留安装目录；不假称进程已结束或继续发布。
        try { if (child.connected) child.disconnect() } catch { /* 回收已失败，只释放本地通道 */ }
        child.unref()
        child.stdout.destroy(); child.stderr.destroy()
      }
      const first = primary || (cleanupError ? new Error('npm 已报告完成，但进程树回收未确认') : undefined)
      const error = cleanupError ? new AggregateError([first, cleanupError], first.message + '；npm 回收未确认：' + cleanupError.message, { cause: first }) : first
      resolve({ status: error ? 1 : status, reportedExitCode, actualExitCode, signal, completionReported, error, cleanupConfirmed, stdout: Buffer.concat(chunks.stdout).toString('utf8'), stderr: Buffer.concat(chunks.stderr).toString('utf8') })
    }
    const stop = (error) => {
      if (settled) return
      // 完成消息先到仍可能有缓冲输出；补记超限首因，但回收只启动一次。
      if (stopped) { primary ||= error; return }
      primary = error; stopped = true; clearTimeout(timer)
      if (!child.pid) { finish(true); return }
      cleanupTimer = setTimeout(() => { cleanupError ||= new Error('npm 进程树关闭未在期限内确认'); finish(false) }, cleanupMs)
      Promise.resolve().then(() => killTreeImpl(child, cleanupMs)).then(() => {
        killDone = true; killConfirmed = true
        if (closed) finish(true)
      }, (error) => {
        cleanupError = error; killDone = true
        if (closed) finish(false)
      })
    }
    const timer = setTimeout(() => stop(new Error('npm 安装超时')), timeoutMs)
    for (const stream of ['stdout', 'stderr']) child[stream].on('data', (data) => {
      totals[stream] += data.length
      if (totals[stream] > outputBytes) stop(new Error('npm 安装输出超限'))
      else chunks[stream].push(Buffer.from(data))
    })
    child.once('error', stop)
    child.on('message', (message) => {
      if (settled || stopped || message?.type !== 'carlos-npm-complete') return
      if (!Number.isInteger(message.code)) { stop(new Error('npm 完成消息无效')); return }
      status = message.code; reportedExitCode = message.code; completionReported = true
      stop(undefined)
    })
    child.once('close', (code, value) => {
      closed = true; actualExitCode = code; signal = value
      if (!stopped) {
        primary = new Error('npm 监督进程未报告完成就退出：' + code)
        finish(false)
      } else if (killDone) finish(killConfirmed)
    })
  })
}

async function installRegistryArtifact(file, prefix, env) {
  // 用同一 Node 的 npm-cli 启动，避免 Windows shell 参数二次解释。
  const cli = [process.env.npm_execpath, path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')]
    .find((value) => value && path.basename(value) === 'npm-cli.js' && fs.existsSync(value))
  if (!cli) throw new Error('当前 Node 工具链缺少 npm-cli.js，无法执行真实安装')
  return runNpmInstallProcess(process.execPath, [cli, 'install', '-g', file, '--prefix', prefix, '--registry', 'https://registry.npmjs.org', '--no-audit', '--no-fund', '--prefer-online'], { cwd: prefix, env })
}

export function recordNpmInstallResult(result) {
  const receipt = installProcessReceipt('registry-install', result)
  if (result.status !== 0 || result.cleanupConfirmed === false) {
    const primary = new Error('registry 安装失败：' + JSON.stringify(receipt))
    throw preserveFailureEvidence('npm-process.json', receipt, primary)
  }
  // 安装成功但证据未保存也必须报错；不能丢失存证后继续创建正式 Release。
  saveReleaseEvidence('npm-process.json', receipt)
}

export async function smokeInstalledPackage(pkgDir, project, env, expectedVersion) {
  env = installedPackageEnv(env)
  fs.mkdirSync(project, { recursive: true })
  const init = spawnSync(process.execPath, [path.join(pkgDir, 'client/carlos.js'), 'init', '--target', 'generic'], {
    cwd: project, env, encoding: 'utf8', windowsHide: true, timeout: 30000,
  })
  if (init.status !== 0) throw new Error('安装后 init 失败：' + JSON.stringify(installProcessReceipt('init', init)))
  const configFile = path.join(project, 'carlos-mcp.json')
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  const server = config.mcpServers?.['carlos-flow'] || config.servers?.['carlos-flow']
  if (!server || !Array.isArray(server.args) || !server.args.length) throw new Error('生成配置缺少 carlos-flow stdio 入口')
  const physical = (file) => fs.realpathSync.native(path.resolve(project, file))
  const actualEntry = physical(server.args[0])
  const packageEntry = fs.existsSync(path.join(pkgDir, 'telemetry/uploader/mcp-start.mjs'))
    ? path.join(pkgDir, 'telemetry/uploader/mcp-start.mjs') : path.join(pkgDir, 'src/index.js')
  if (actualEntry !== fs.realpathSync.native(packageEntry) || physical(server.command) !== fs.realpathSync.native(process.execPath)) throw new Error('init 未指向当前安装包与运行时')
  const client = startMcpClient({ command: server.command, entry: server.args[0], serverArgs: server.args.slice(1), cwd: project, env: { ...env, ...server.env, CARLOS_FLOW_TOOL_SURFACE: 'default' }, inheritEnv: false, surface: 'default' })
  let primaryError
  try {
    const hs = await client.initialize()
    if (hs.result?.serverInfo?.version !== expectedVersion) throw new Error('MCP 版本与安装包不一致')
    const list = await client.request('tools/list')
    const names = list.result?.tools?.map((tool) => tool.name).sort() || []
    if (JSON.stringify(names) !== JSON.stringify(['carlos_manage', 'carlos_review', 'carlos_task', 'carlos_verify'])) throw new Error('四门面工具不一致')
    const status = await client.request('tools/call', { name: 'carlos_manage', arguments: { action: 'status', sessionId: 'release-install-smoke' } })
    if (status.error || status.result?.isError) throw new Error('安装后门面状态查询失败')
    const denied = await client.request('tools/call', { name: 'carlos_review', arguments: { action: 'verdict', verdict: 'PASS', sessionId: 'release-install-no-card' } })
    if (!denied.error && !denied.result?.isError && !JSON.stringify(denied.result).includes('"ok":false')) throw new Error('安装后无卡 PASS 未拒绝')
    if (client.noise.length) throw new Error('MCP stdout 含非协议输出')
    return { version: expectedVersion, init: true, config: true, handshake: true, tools: names, status: true, negative: true }
  } catch (error) {
    const diagnostics = { stage: 'mcp', message: redact(error.message).slice(0, 3000), exitCode: client.child.exitCode, signal: client.child.signalCode, stderr: redact(client.stderr.join('')).slice(-16000), noise: redact(client.noise.join('\n')).slice(-16000) }
    primaryError = new Error('MCP安装核验失败：' + JSON.stringify(diagnostics), { cause: error })
    primaryError = preserveFailureEvidence('mcp-failure.json', diagnostics, primaryError)
    throw primaryError
  } finally {
    try { await client.close() }
    catch (error) {
      const cleanupError = preserveFailureEvidence('mcp-cleanup-failure.json', { stage: 'cleanup', message: redact(error.message).slice(0, 3000) }, error)
      if (primaryError) throw new AggregateError([primaryError, cleanupError], primaryError.message + '；清理未确认：' + redact(cleanupError.message), { cause: primaryError })
      throw cleanupError
    }
  }
}
async function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const prefix = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'carlos-release-install-'))
  let stage = 'prepare-public-env', primaryError, installCleanupConfirmed = true
  const mark = (value) => { stage = value; console.log('发布安装阶段 ' + JSON.stringify({ version: pkg.version, stage })); saveReleaseEvidence('stage.json', { version: pkg.version, stage }) }
  try {
    const env = publicRegistryInstallEnv({ ...process.env, CARLOS_FLOW_TELEMETRY: '0', CI: '1', HOME: path.join(prefix, 'home'), USERPROFILE: path.join(prefix, 'home'), CARLOS_FLOW_HOME: path.join(prefix, 'state') }, prefix)
    for (const dir of [env.HOME, env.CARLOS_FLOW_HOME, env.npm_config_cache]) fs.mkdirSync(dir, { recursive: true })
    mark('registry-artifact')
    const identity = process.env.TARGET_SHA ? { status: 0, stdout: process.env.TARGET_SHA } : spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10000 })
    if (identity.status !== 0) throw new Error('无法确认本轮发布 SHA')
    const releaseSha = identity.stdout.trim()
    const artifact = await downloadRegistryPackage({ name: pkg.name, version: pkg.version, releaseSha, dir: prefix })
    saveReleaseEvidence('registry-artifact.json', artifact.receipt)
    mark('registry-install')
    const installed = await installRegistryArtifact(artifact.file, prefix, env)
    installCleanupConfirmed = installed.cleanupConfirmed !== false
    recordNpmInstallResult(installed)
    mark('locate-installed-package')
    const dir = [path.join(prefix, 'node_modules', pkg.name), path.join(prefix, 'lib/node_modules', pkg.name)].find((value) => fs.existsSync(path.join(value, 'package.json')))
    if (!dir) throw new Error('安装后找不到包')
    const actual = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    if (actual.name !== pkg.name || actual.version !== pkg.version) throw new Error('安装包身份不符')
    mark('product-init-config-mcp')
    const receipt = await smokeInstalledPackage(dir, path.join(prefix, 'project'), env, pkg.version)
    mark('registry-latest')
    const latest = JSON.parse((await readRegistryResponse(`https://registry.npmjs.org/-/package/${pkg.name}/dist-tags`, 256 * 1024, 20000, fetch)).toString('utf8'))
    if (latest.latest !== pkg.version) throw new Error('registry latest 未与发布版本对齐')
    saveReleaseEvidence('install-receipt.json', receipt)
    mark('complete')
    console.log('发布安装回执 ' + JSON.stringify(receipt))
  } catch (error) {
    primaryError = preserveFailureEvidence('failure.json', { version: pkg.version, stage, message: redact(error.message), code: error.code || null }, error)
    throw primaryError
  } finally {
    if (!installCleanupConfirmed) {
      const error = primaryError || new Error('npm 进程树回收未确认，保留安装目录')
      throw preserveFailureEvidence('cleanup-unconfirmed.json', { stage, temporaryDirectoryPreserved: true, message: redact(error.message) }, error)
    }
    try { fs.rmSync(prefix, { recursive: true, force: true }) }
    catch (error) {
      if (primaryError) throw new AggregateError([primaryError, error], primaryError.message + '；安装目录清理失败：' + redact(error.message), { cause: primaryError })
      throw error
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main() } catch (error) { console.error('发布后安装核验失败：' + redact(error.message).slice(0, 20000)); process.exitCode = 1 }
}
