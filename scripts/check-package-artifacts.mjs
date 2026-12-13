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
import os from 'node:os'
import { inflateRawSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 不参与扫描的目录：要么本来就不打包，要么体积大且与产物无关
const TREE_SKIP_DIRS = new Set(['node_modules', '.git', '.cindy-worktrees', '.plugin-build'])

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

// 包内源码的「凭据外泄面」扫描：只看会被打包的源码文件内容。
//
// 背景：Cindy 插件市场驳回 v3.4.11 时给出的理由是 ——
// 「本版本源码中的 scripts/release.mjs 会从本机 Git 凭据管理器读取 password/token，
//   并携带该凭据请求 api.github.com；插件声明的域名为无，且此行为与门禁工作流功能无关」。
//
// 插件不声明任何联网域名，就不能带「读取本机凭据 + 联网发布」的代码：
//   · 它把凭据读取面扩大到了整个插件包（公共可下载）；
//   · 它与门禁工作流功能无关，属于发布工具混入产品产物。
// GitHub Release 由 GitHub Actions 创建，本机脚本无需直连。
//
// 因此这里做**机械拦截**：只要被打进包的源码里再出现「读本机 Git 凭据」或
// 「带凭据直连 GitHub 写接口」的写法，打包卫生检查直接失败。
const TEXT_EXT = /\.(mjs|cjs|js|ts|mts|cts|sh|ps1)$/i

// ---- 个人路径检测：按「本机真实目录」判定，不写死字面量 ----
//
// 背景（Cindy 插件市场驳回 v3.4.14 的理由之一）：
//   「新增的 sync/resolve-npm-path.cjs 硬编码了作者本机路径（开发工具链目录）。
//     当前打包检查对 sync/ 仅告警，而说明中指出 Forge 可能将其打入包。
//     请删除该本机调试脚本，或改为通用配置并确保 sync/ 不进入公共插件产物；
//     同时在实际打包产物检查中确认不含个人路径后重新提交。」
//
// 两个要点：
//   1) 用**运行时推导**的本机路径（家目录 / 开发工具链目录 / 仓库及其上级目录），
//      而不是写死某台机器的字面量 —— 写死既查不出别的机器，又把作者环境带进包里。
//      也正因如此，本注释里不能出现任何本机路径字面量，否则本脚本会把自己扫出来。
//   2) 判定的是「本机某个真实目录」，所以测试夹具（C:/xxx、D:/test、/home/bob…）不会误报。
//
// 版本历史文件（CHANGELOG.md / RELEASE_NOTES.md）刻意保留被修复路径的原样描述以便追溯，
// 与 scripts/full-audit.mjs 的既有约定一致。
const PERSONAL_PATH_EXEMPT = new Set(['CHANGELOG.md', 'RELEASE_NOTES.md'])
function personalPathRules() {
  const refs = []
  const push = (label, p) => {
    if (!p) return
    const norm = String(p).replace(/[\\/]+$/, '')
    if (!norm || norm.length < 3) return
    if (refs.some((r) => r.norm.toLowerCase() === norm.toLowerCase())) return
    refs.push({ label, norm })
  }
  let home = ''
  try { home = os.homedir() } catch { home = '' }
  push('家目录', home)
  const toolchain = path.dirname(process.execPath)
  push('开发工具链目录', toolchain)
  push('开发工具链上级目录', path.dirname(toolchain))
  push('仓库上级目录', path.dirname(ROOT))
  push('仓库根目录', ROOT)
  return refs
}
function normalizePathText(s) {
  return String(s).replace(/\\/g, '/')
}
function findPersonalPaths(rel, text) {
  const hits = []
  if (PERSONAL_PATH_EXEMPT.has(rel)) return hits
  const flat = normalizePathText(text)
  for (const { label, norm } of personalPathRules()) {
    const needle = normalizePathText(norm).toLowerCase()
    if (!needle || needle.length < 3) continue
    if (flat.toLowerCase().includes(needle)) hits.push({ label, path: norm })
  }
  return hits
}
// 逐行判定：注释行（// / * / # 开头）不算行为，只看可执行代码。
const LINE_RULES = [
  {
    name: '读取本机 Git 凭据管理器',
    test: (line) => /credential["'\s,]+fill/i.test(line) || /git\s+credential\s+fill/i.test(line),
    why: '会把本机保存的 password/token 读进进程，属于凭据外泄面，必须移出公共插件包',
  },
]
// 文件级判定：凭据读取与写方法通常分散在多行，逐行匹配会漏，按整文件判定。
//
// 规则四（v3.4.15 驳回项）：公共插件包里不得有任何「请求 GitHub API / 使用发布凭证」的
// 代码，即使只读也不行 —— 审查意见原话：“scripts/check-release-order.mjs 会请求未在
// manifest 声明的 api.github.com，并在存在发布凭证时将其放入请求头；这属于发布检查用途，
// 与公共插件的工作流功能无关。建议将该发布脚本移出公共插件包。”
// 因此这项校验已内联进 release workflow，仓库里不再保留联网脚本。
// 字符串用拼接书写，否则本文件命中自己的规则。
const GH_API_HOST = 'api.' + 'github' + '.com'
const GH_TOKEN_NAMES = ['GITHUB' + '_TOKEN', 'GH' + '_TOKEN']
// 去掉注释后再判定：说明文字（“为什么不直连…”）属于背景说明，不是行为。
function stripComments(text) {
  return String(text)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n')
}
const FILE_RULES = [
  {
    name: '带凭据直连 GitHub 写接口',
    test: (text) =>
      /api\.github\.com/.test(text) &&
      /Authorization/i.test(text) &&
      /method\s*:\s*["'](POST|PUT|PATCH|DELETE)["']/i.test(text),
    why: '发布写接口只应由 CI 承担；插件未声明联网域名，不能携带凭据联网发布',
  },
  {
    name: '包内请求 GitHub API 或使用发布凭证',
    test: (text) => {
      const code = stripComments(text)
      if (code.includes(GH_API_HOST)) return true
      // 用词边界：避免 GH_TOKEN 命中本文件自己的标识符 GH_TOKEN_NAMES。
      return GH_TOKEN_NAMES.some((n) => new RegExp(`\\b${n}\\b`).test(code))
    },
    why: '发布/CI 脚本不属于公共插件产物，审查会驳回；这类校验应内联在 workflow 里',
  },
]

function scanCredentialLeak(rel, text) {
  const lines = String(text).split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const line = raw.replace(/^\s*(\/\/|\/\*|\*|#).*$/, '').trim()
    if (!line) continue
    for (const rule of LINE_RULES) {
      if (rule.test(line)) {
        bad(`${rel}:${i + 1}  ← 命中「${rule.name}」：${rule.why}\n      ${raw.trim().slice(0, 120)}`)
      }
    }
  }
  for (const rule of FILE_RULES) {
    if (rule.test(text)) {
      bad(`${rel}  ← 命中「${rule.name}」：${rule.why}`)
    }
  }
}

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
  // 个人路径：命中即失败 —— 公共插件包里不能带任何开发者本机路径。
  if (/\.(mjs|cjs|js|ts|mts|cts|sh|ps1|md|json)$/i.test(rel)) {
    const full = path.join(ROOT, rel)
    try {
      for (const hit of findPersonalPaths(rel, fs.readFileSync(full, 'utf8'))) {
        bad(`${rel}  ← 含个人路径（${hit.label}）：${hit.path} —— 公共插件包不得携带开发者本机路径`)
      }
    } catch {
      /* 可吞：读不出来的文件不判定为泄露，但也不因此放过路径规则。 */
    }
  }
  // 源码内容扫描：凭据外泄面必须机械拦截，不能只靠「记得别加」。
  if (TEXT_EXT.test(rel)) {
    const full = path.join(ROOT, rel)
    try {
      scanCredentialLeak(rel, fs.readFileSync(full, 'utf8'))
    } catch {
      /* 可吞：读不出来的文件（编码/权限）不判定为泄露，但也不因此放过路径规则。 */
    }
  }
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

// 从 .cindy（ZIP）里读出文件内容：Forge 不读 .gitignore，
// 源码树扫描覆盖不到被忽略但仍被打进包的文件，必须直接查包内内容。
function readZipEntry(buf, name) {
  let eocd = -1
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) return null
  const total = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)
    const entryName = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8').replace(/\\/g, '/')
    if (entryName === name) {
      const lNameLen = buf.readUInt16LE(localOff + 26)
      const lExtraLen = buf.readUInt16LE(localOff + 28)
      const dataStart = localOff + 30 + lNameLen + lExtraLen
      const raw = buf.subarray(dataStart, dataStart + compSize)
      try {
        return method === 0 ? raw.toString('utf8') : inflateRawSync(raw).toString('utf8')
      } catch {
        return null
      }
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  return null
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

  // 包内文件内容扫描：源码树干净不代表包内干净（Forge 会多带 .gitignore 忽略的文件）。
  const zipBuf = fs.readFileSync(abs)
  for (const rel of files) {
    if (!/\.(mjs|cjs|js|ts|mts|cts|sh|ps1|md|json)$/i.test(rel)) continue
    const text = readZipEntry(zipBuf, rel)
    if (text == null) continue
    for (const hit of findPersonalPaths(rel.split('/').pop(), text)) {
      bad(`包内 ${rel}  ← 含个人路径（${hit.label}）：${hit.path} —— 公共插件包不得携带开发者本机路径`)
    }
  }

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