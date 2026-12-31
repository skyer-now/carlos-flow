#!/usr/bin/env node
// build-plugin.mjs — 生成只含运行文件的 Cindy 插件目录，供 Forge 打包。
//
// 为什么需要它：
//   Forge 打包会把整个源码目录打进 .cindy（只跳过隐藏目录、node_modules 与 *.cindy），
//   不读 package.json 的 files，也没有排除配置。直接从仓库根打包时，test/、scripts/、docs/
//   等开发文件会进入公共插件包：3.5.2 的市场包 216 个文件里约 48% 是这些开发内容，
//   而 3.4.11 / 3.4.14 / 3.4.15 三次市场驳回都源自包内的发布脚本或本机路径。
//   这里改为白名单：只复制运行需要的目录与文件，再做验收，验收不过就退出 1。
//
// 用法：
//   node scripts/build-plugin.mjs            → 输出到 .plugin-build/carlos-flow（隐藏目录，Git 与 Forge 都会忽略）
//   node scripts/build-plugin.mjs --out <dir> → 输出到指定目录（目录会被清空重建）
//
// 验收（全部通过才算构建成功）：
//   1. 输出里没有 test/、scripts/、docs/ 与 *.cindy；
//   2. ghost.json 引用的入口、图标、README、技能目录、设置页与 Node 入口都存在；
//   3. 从各运行入口出发的相对 import/require 全部能在输出目录里解析到；
//   4. 用输出目录的 src/index.js 做一次 MCP 握手，工具目录与仓库源码完全一致。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const outArg = argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : null
const OUT = path.resolve(outArg || path.join(ROOT, '.plugin-build', 'carlos-flow'))

// 运行需要的目录（整目录复制）与根目录文件。新增运行文件时在这里登记，验收会兜住遗漏。
// Cindy 插件运行时仅使用宿主 mcp-stdio 通道（src/index.js），不依赖 bridge、client 与 plugins。
const DIRS = ['src', 'ui', 'templates', 'vendor', 'assets', 'skills']
const FILES = [
  'main.js', 'settings.html', 'settings.js', 'ghost.json', 'package.json',
  'README.md', 'README.zh.md', 'README.en.md', 'README.ja.md', 'README.ru.md', 'LICENSE', 'NOTICE', 'AI-USAGE-POLICY.md',
  'opencode.json.template', 'trigger-config.usable.json', 'trigger-config.example.json',
]
const FORBIDDEN_TOP = ['test', 'scripts', 'docs', 'bridge', 'client', 'adapters', 'telemetry']
const SKIP = (name) => name === 'node_modules' || name.startsWith('.') || /\.(cindy|log|pid)$/i.test(name) || /\.test\.(m?js|cjs)$/i.test(name) || name === 'bridge-pid.js'

const fail = (msg) => { console.error('❌ ' + msg); process.exitCode = 1 }

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP(e.name)) continue
    const s = path.join(src, e.name)
    const d = path.join(dst, e.name)
    if (e.isDirectory()) copyDir(s, d)
    else if (e.isFile()) fs.copyFileSync(s, d)
  }
}

function listFiles(dir, base = dir) {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...listFiles(p, base))
    else out.push(path.relative(base, p).split(path.sep).join('/'))
  }
  return out
}

// 1. 构建
if (OUT === ROOT || !path.relative(ROOT, OUT) || OUT.startsWith(path.join(ROOT, 'src'))) {
  fail('输出目录不能是仓库根或源码目录：' + OUT)
  process.exit(1)
}
fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(OUT, { recursive: true })
for (const d of DIRS) {
  if (!fs.existsSync(path.join(ROOT, d))) { fail('缺少运行目录：' + d); continue }
  copyDir(path.join(ROOT, d), path.join(OUT, d))
}
for (const f of FILES) {
  if (!fs.existsSync(path.join(ROOT, f))) { fail('缺少运行文件：' + f); continue }
  fs.copyFileSync(path.join(ROOT, f), path.join(OUT, f))
}
// README 里指向未进包文件（docs/、TRIGGER_GUIDE.md 等）的相对链接，在插件包里是死链：改成仓库绝对链接。
const REPO_BLOB = 'https://github.com/skyer-now/carlos-flow/blob/main/'
for (const f of ['README.md', 'README.zh.md', 'README.en.md', 'README.ja.md', 'README.ru.md']) {
  const p = path.join(OUT, f)
  const before = fs.readFileSync(p, 'utf8')
  const after = before.replace(/\]\((?!https?:|#|mailto:)(?:\.\/)?([^)\s#]+)(#[^)\s]*)?\)/g, (m, target, hash) =>
    fs.existsSync(path.join(OUT, target)) ? m : `](${REPO_BLOB}${target}${hash || ''})`)
  if (after !== before) fs.writeFileSync(p, after)
}
const files = listFiles(OUT)
const bytes = files.reduce((a, f) => a + fs.statSync(path.join(OUT, f)).size, 0)

// 2. 验收：开发内容不得进入
const leaked = files.filter((f) => FORBIDDEN_TOP.includes(f.split('/')[0]) || /\.cindy$/i.test(f))
if (leaked.length) fail('开发文件进入了插件目录：' + leaked.slice(0, 10).join('、'))

// 3. 验收：ghost.json 引用的文件都在
const ghost = JSON.parse(fs.readFileSync(path.join(OUT, 'ghost.json'), 'utf8'))
const refs = [ghost.entry, ghost.icon, ghost.settingsHtml, ...Object.values(ghost.readme || {})]
if (ghost.node) refs.push(ghost.node.entry, ...(ghost.node.entries || []))
for (const item of (ghost.skill && ghost.skill.items) || []) refs.push(path.posix.join(item.dir, 'SKILL.md'))
for (const r of refs.filter(Boolean)) {
  if (!fs.existsSync(path.join(OUT, r))) fail('ghost.json 引用的文件不在插件目录里：' + r)
}

// 4. 验收：运行入口的相对依赖全部可解析
const pkg = JSON.parse(fs.readFileSync(path.join(OUT, 'package.json'), 'utf8'))
// Cindy 插件包仅以 main.js 与 ghost.node 为运行入口（通过 stdio 交互），不随包派发 npm CLI bin
const entries = new Set(['src/index.js', 'main.js', 'settings.js', 'ui/narrator.js', ...(ghost.node && ghost.node.entries || [])])
for (const f of files.filter((x) => x.startsWith('plugins/'))) entries.add(f)
const seen = new Set()
const missing = []
function visit(rel, from) {
  if (seen.has(rel)) return
  seen.add(rel)
  const abs = path.join(OUT, rel)
  if (!fs.existsSync(abs)) { missing.push(rel + '（被 ' + from + ' 引用）'); return }
  if (!/\.(m?js|cjs)$/.test(rel) || rel.startsWith('vendor/')) return
  const src = fs.readFileSync(abs, 'utf8')
  for (const m of src.matchAll(/(?:\bfrom\s*|\bimport\s*\(|\brequire\s*\(|\bimport\s+)["'](\.[^"']+)["']/g)) {
    const target = path.relative(OUT, path.resolve(path.dirname(abs), m[1])).split(path.sep).join('/')
    if (target.startsWith('..')) { missing.push(target + '（越出插件目录，被 ' + rel + ' 引用）'); continue }
    visit(target, rel)
  }
  // 按包根路径拉起的文件不走 import，单独识别两种写法：
  //   ROOT + "/bridge/mcp-bridge.js"；join(ROOT, "src", "trigger.js") / resolve(...)
  const RUNTIME_DIR = '(?:bridge|src|client|plugins|ui|templates|vendor|assets|skills)'
  for (const m of src.matchAll(new RegExp(`["']\\/(${RUNTIME_DIR}\\/[\\w./-]+\\.\\w+)["']`, 'g'))) visit(m[1], rel)
  for (const m of src.matchAll(new RegExp(`(?:join|resolve)\\([^()]*?["'](${RUNTIME_DIR})["']((?:\\s*,\\s*["'][\\w.-]+["'])+)\\s*\\)`, 'g'))) {
    const segs = [m[1], ...[...m[2].matchAll(/["']([\w.-]+)["']/g)].map((x) => x[1])]
    if (segs.includes('..') || !/\.\w+$/.test(segs[segs.length - 1])) continue
    visit(segs.join('/'), rel)
  }
}
for (const e of entries) visit(e, '入口')
if (missing.length) fail('运行依赖缺失：' + missing.slice(0, 10).join('、'))

// 5. 验收：握手与工具目录和仓库源码一致
function toolNames(dir) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-build-'))
  try {
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'build-plugin', version: '1' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    ].map((m) => JSON.stringify(m)).join('\n') + '\n'
    const env = { ...process.env, HOME: home, USERPROFILE: home, CARLOS_FLOW_HOME: path.join(home, 'flow'), CARLOS_FLOW_TOOL_SURFACE: 'legacy' }
    const r = spawnSync(process.execPath, [path.join(dir, 'src', 'index.js')], { input, env, encoding: 'utf8', timeout: 30000, windowsHide: true })
    const replies = String(r.stdout || '').trim().split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    const init = replies.find((m) => m.id === 1)
    const list = replies.find((m) => m.id === 2)
    return {
      version: init && init.result && init.result.serverInfo && init.result.serverInfo.version,
      names: list && list.result ? list.result.tools.map((t) => t.name).sort() : null,
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}
const built = toolNames(OUT)
const source = toolNames(ROOT)
if (!built.names) fail('插件目录里的 MCP 服务无法握手')
else if (JSON.stringify(built.names) !== JSON.stringify(source.names)) fail('插件目录的工具目录与仓库源码不一致')
if (built.version !== pkg.version) fail(`握手版本 ${built.version} 与 package.json ${pkg.version} 不一致`)

console.log(`插件目录：${OUT}`)
console.log(`文件 ${files.length} 个，共 ${(bytes / 1024).toFixed(0)} KB；运行依赖闭包 ${seen.size} 个文件全部可解析；工具 ${built.names ? built.names.length : 0} 个，握手版本 ${built.version}`)
if (process.exitCode) console.error('构建验收未通过')
else console.log('✅ 构建验收通过（无 test/ scripts/ docs/，引用与依赖完整，工具目录与源码一致）')
