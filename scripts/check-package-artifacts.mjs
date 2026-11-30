#!/usr/bin/env node
// check-package-artifacts.mjs — 打包产物卫生检查（零外部依赖）。
//
// 为什么需要它：
//   Cindy Forge 打包 `.cindy` 时**不读 .gitignore**。
//   实测 carlos-flow-3.3.3.cindy 里混进了 21 个 `bridge-*.pid`——
//   这些是 Bridge 的运行时进程号工牌，属于临时产物，不该出现在发布包里。
//
// 两种模式：
//   1) 默认（打包前）：扫描仓库树，禁止运行时产物出现在待打包目录里；
//   2) `--artifact <file.cindy>`：直接打开已有 .cindy（ZIP），检查包内成员。
//
// 跑法：
//   node scripts/check-package-artifacts.mjs
//   node scripts/check-package-artifacts.mjs --artifact carlos-flow-3.3.3.cindy
//   node scripts/check-package-artifacts.mjs --artifact a.cindy b.cindy   （可多个）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 不参与扫描的目录：要么本来就不打包，要么体积大且与产物无关
const TREE_SKIP_DIRS = new Set(['node_modules', '.git', '.cindy-worktrees'])

// 禁止进入发布包的文件/目录规则。每条都写明「为什么」，避免以后被当成多余删掉。
const FORBIDDEN = [
  { name: 'pid 工牌（*.pid）', test: (p) => /\.pid$/i.test(p), why: '运行时进程号，进程退出即失效' },
  { name: '日志文件（*.log）', test: (p) => /\.log$/i.test(p), why: '本地运行日志，可能含绝对路径与用户数据' },
  { name: '环境变量文件（.env*）', test: (p) => /(^|\/)\.env(\.|$)/i.test(p) && !/\.(example|sample|template)$/i.test(p), why: '可能含密钥，绝不能随包分发' },
  { name: 'node_modules', test: (p) => p.includes('node_modules/'), why: '插件要求自带依赖，node_modules 不参与打包' },
  { name: 'Git 内部目录（.git/）', test: (p) => p.includes('.git/'), why: '版本库元数据' },
  { name: 'worktree 副本（.cindy-worktrees/）', test: (p) => p.includes('.cindy-worktrees/'), why: 'Cindy 其他任务的 git worktree 副本' },
  { name: '操作系统垃圾文件', test: (p) => /(^|\/)(\.DS_Store|Thumbs\.db)$/i.test(p), why: '操作系统生成，与产品无关' },
  // 本机运维脚本会往仓库根写这些状态文件，它们同样会被 Forge 打进包
  // （实测 3.3.3 包内确实带了 sync/ 与本机运维残留）。
  { name: '本机运维状态文件', test: (p) => /(^|\/)(\.syncd\.(lock|pid)|\.pending-update\.json|bridge-token)$/i.test(p), why: '本机运维状态，属于运行期数据' },
]

// 只告警不阻断：Forge 打包时会自己排除 *.cindy（实测 3.3.3 包内无嵌套包），
// 但仓库根堆着历史产物仍然会误导人，所以提示一下。
const WARN_ONLY = [
  { name: '嵌套的 .cindy 包', test: (p) => /\.cindy$/i.test(p), why: '历史打包产物，建议清理' },
  { name: '本机运维脚本目录（sync/）', test: (p) => /^sync\//.test(p), why: 'gitignore 里的本机运维脚本，但 Forge 不读 .gitignore 会把它打进包（实测 3.3.3 已发生）' },
]

// 发布包必须包含的文件（缺任何一个都说明打包选文件出了问题）
const REQUIRED = ['ghost.json', 'main.js', 'package.json', 'src/index.js', 'vendor/acorn.mjs']

let failed = 0
let warned = 0
const bad = (msg) => { failed++; console.log(`  ✗ ${msg}`) }
const warn = (msg) => { warned++; console.log(`  ! ${msg}`) }
const good = (msg) => console.log(`  ✓ ${msg}`)

const classify = (rel) => FORBIDDEN.filter((r) => r.test(rel))
const classifyWarn = (rel) => WARN_ONLY.filter((r) => r.test(rel))

function report(rel) {
  for (const rule of classify(rel)) bad(`${rel}  ← 命中「${rule.name}」：${rule.why}`)
  for (const rule of classifyWarn(rel)) warn(`${rel}  ← 命中「${rule.name}」：${rule.why}`)
}

// ---- 模式 1：扫描待打包树 ----
function walkTree(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    const rel = path.relative(ROOT, full).split(path.sep).join('/')
    if (e.isDirectory()) {
      if (TREE_SKIP_DIRS.has(e.name)) continue
      walkTree(full, out)
    } else {
      out.push(rel)
    }
  }
  return out
}

function checkTree() {
  console.log('=== 待打包树检查（仓库根）===')
  const files = walkTree(ROOT, [])
  console.log(`  扫描到 ${files.length} 个文件`)

  const before = failed
  for (const rel of files) report(rel)
  if (failed === before) good('没有运行时产物混在待打包目录里')

  const missing = REQUIRED.filter((r) => !fs.existsSync(path.join(ROOT, r)))
  for (const m of missing) bad(`缺少必需文件：${m}`)
  if (missing.length === 0) good(`必需文件齐全（${REQUIRED.join('、')}）`)
}

// ---- 模式 2：检查已生成的 .cindy（ZIP）----
// 自带最小 ZIP 中央目录解析，避免引入第三方依赖（插件要求零运行时依赖）。
function listZipEntries(buf) {
  let eocd = -1
  const floor = Math.max(0, buf.length - 66000)
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP：找不到中央目录结束记录')
  const total = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (total === 0xffff) throw new Error('ZIP64 包暂不支持检查')
  const names = []
  let p = cdOffset
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP 中央目录结构损坏')
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    // 统一成 POSIX 分隔符：部分 Windows 打包器会把路径写成反斜杠
    names.push(buf.subarray(p + 46, p + 46 + nameLen).toString('utf8').replace(/\\/g, '/'))
    p += 46 + nameLen + extraLen + commentLen
  }
  return names
}

function checkArtifact(file) {
  const abs = path.resolve(ROOT, file)
  console.log(`\n=== 包内检查：${path.basename(abs)} ===`)
  if (!fs.existsSync(abs)) { bad(`文件不存在：${abs}`); return }

  let names
  try {
    names = listZipEntries(fs.readFileSync(abs))
  } catch (e) {
    bad(`解析失败：${e.message}`)
    return
  }
  const files = names.filter((n) => !n.endsWith('/'))
  console.log(`  包内 ${files.length} 个文件`)

  const before = failed
  for (const rel of files) report(rel)
  if (failed === before) good('包内没有任何运行时产物')

  const set = new Set(files)
  const missing = REQUIRED.filter((r) => !set.has(r))
  for (const m of missing) bad(`包内缺少必需文件：${m}`)
  if (missing.length === 0) good('必需文件齐全')
}

// ---- 入口 ----
const argv = process.argv.slice(2)
const idx = argv.indexOf('--artifact')
if (idx >= 0) {
  const targets = argv.slice(idx + 1).filter((a) => !a.startsWith('--'))
  if (targets.length === 0) {
    console.error('用法：node scripts/check-package-artifacts.mjs --artifact <file.cindy> [...]')
    process.exit(2)
  }
  for (const t of targets) checkArtifact(t)
} else {
  checkTree()
}

console.log('')
if (warned > 0) console.log(`ℹ️  另有 ${warned} 项仅告警（不阻断）`)
if (failed > 0) {
  console.log(`❌ 打包产物卫生检查未通过：${failed} 项`)
  process.exit(1)
}
console.log('✅ 打包产物卫生检查通过')