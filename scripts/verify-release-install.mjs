// 发布后在隔离目录真实安装：产品 init → 读取配置 → MCP 握手 → 门面与拒绝路径。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startMcpClient } from './runtime-mcp-client.mjs'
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

export async function smokeInstalledPackage(pkgDir, project, env, expectedVersion) {
  env = installedPackageEnv(env)
  fs.mkdirSync(project, { recursive: true })
  const init = spawnSync(process.execPath, [path.join(pkgDir, 'client/carlos.js'), 'init', '--target', 'generic'], {
    cwd: project, env, encoding: 'utf8', windowsHide: true, timeout: 30000,
  })
  if (init.status !== 0) throw new Error('安装后 init 失败：' + (init.stderr || init.stdout))
  const configFile = path.join(project, 'carlos-mcp.json')
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  const server = config.mcpServers?.['carlos-flow'] || config.servers?.['carlos-flow']
  if (!server || !Array.isArray(server.args) || !server.args.length) throw new Error('生成配置缺少 carlos-flow stdio 入口')
  const physical = (file) => fs.realpathSync.native(path.resolve(project, file))
  const actualEntry = physical(server.args[0])
  if (actualEntry !== fs.realpathSync.native(path.join(pkgDir, 'src/index.js')) || physical(server.command) !== fs.realpathSync.native(process.execPath)) throw new Error('init 未指向当前安装包与运行时')
  const client = startMcpClient({ command: server.command, entry: server.args[0], serverArgs: server.args.slice(1), cwd: project, env: { ...env, ...server.env, CARLOS_FLOW_TOOL_SURFACE: 'default' }, inheritEnv: false, surface: 'default' })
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
  } finally { await client.close() }
}
async function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const prefix = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'carlos-release-install-'))
  const env = installedPackageEnv({ ...process.env, CARLOS_FLOW_TELEMETRY: '0', CI: '1', HOME: path.join(prefix, 'home'), USERPROFILE: path.join(prefix, 'home'), CARLOS_FLOW_HOME: path.join(prefix, 'state'), npm_config_cache: path.join(prefix, 'cache') })
  for (const dir of [env.HOME, env.CARLOS_FLOW_HOME, env.npm_config_cache]) fs.mkdirSync(dir, { recursive: true })
  const installed = spawnSync('npm', ['install', '-g', `${pkg.name}@${pkg.version}`, '--prefix', prefix, '--no-audit', '--no-fund', '--prefer-online'], {
    encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32', timeout: 180000, env,
  })
  if (installed.status !== 0) throw new Error('registry 安装失败：' + String(installed.stderr || installed.stdout).slice(-3000))
  const dir = [path.join(prefix, 'node_modules', pkg.name), path.join(prefix, 'lib/node_modules', pkg.name)].find((value) => fs.existsSync(path.join(value, 'package.json')))
  if (!dir) throw new Error('安装后找不到包')
  const actual = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  if (actual.version !== pkg.version) throw new Error('安装版本不符')
  const receipt = await smokeInstalledPackage(dir, path.join(prefix, 'project'), env, pkg.version)
  const latest = await fetch(`https://registry.npmjs.org/-/package/${pkg.name}/dist-tags`, { signal: AbortSignal.timeout(20000) })
  if (!latest.ok || (await latest.json()).latest !== pkg.version) throw new Error('registry latest 未与发布版本对齐')
  console.log('发布安装回执 ' + JSON.stringify(receipt))
  if (process.env.CARLOS_RELEASE_EVIDENCE_DIR) {
    fs.mkdirSync(process.env.CARLOS_RELEASE_EVIDENCE_DIR, { recursive: true })
    fs.writeFileSync(path.join(process.env.CARLOS_RELEASE_EVIDENCE_DIR, 'install-receipt.json'), JSON.stringify(receipt, null, 2))
  }
  fs.rmSync(prefix, { recursive: true, force: true })
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main() } catch (error) { console.error('发布后安装核验失败：' + error.message); process.exitCode = 1 }
}
