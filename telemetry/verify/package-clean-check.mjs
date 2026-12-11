#!/usr/bin/env node
// 打包卫生守卫（形态 A 的硬约束）：`.cindy` 插件包里**不允许出现任何联网代码**。
//
// 跑法：
//   node telemetry/verify/package-clean-check.mjs            # 检查已有的 .plugin-build 产物
//   node telemetry/verify/package-clean-check.mjs --build    # 先跑 build:plugin 再检查
//   node telemetry/verify/package-clean-check.mjs --dir <p>  # 检查指定目录
//
// 判定口径（与仓库既有红线一致）：
//   · 形态 A 的全部价值在于「插件包零联网」。只要包里出现一处外部请求能力，
//     市场审核就可能以「未声明联网域名」驳回（v3.4.11 先例），所以这里机械拦截。
//   · 例外一：main.js / settings.js 里 `fetch('/config')`、`fetch('/kv')` ——
//     这是宿主本地设置服务（同源相对路径），不是对外联网，**放行**。
//   · 例外二：vendor/ 第三方代码里的 URL 注释、以及 src/redact.js、src/trigger.js
//     里用于「识别 URL」的字符串常量 —— 不是请求，放行但会在报告里列出。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const argv = process.argv.slice(2)

// ---- 1. 确定要检查的目录 ----
let dir = null
const dirIdx = argv.indexOf('--dir')
if (dirIdx >= 0 && argv[dirIdx + 1]) dir = path.resolve(argv[dirIdx + 1])
if (!dir) dir = path.join(ROOT, '.plugin-build', 'carlos-flow')

if (argv.includes('--build')) {
  const { execFileSync } = await import('node:child_process')
  process.stdout.write('· 正在构建插件产物…\n')
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-plugin.mjs')], { stdio: 'inherit', cwd: ROOT })
  } catch {
    process.stderr.write('✗ 插件产物构建失败：无法检查打包内容（构建失败本身就是更严重的问题）。\n')
    process.exit(1)
  }
}

if (!fs.existsSync(dir)) {
  process.stderr.write(`✗ 产物目录不存在：${dir}\n  先跑 npm run build:plugin，或用 --build 参数。\n`)
  process.exit(1)
}

// ---- 2. 规则表 ----
const FORBIDDEN_IMPORTS = [
  { re: /(?:import|require)\s*\(?\s*['"](?:node:)?(?:http|https|net|dgram|tls|dns|undici|axios|node-fetch|ws|got|superagent)['"]/g, why: '引入了网络模块' },
  { re: /\b(?:require|import)\s*\(\s*['"]node:(?:http|https|net|dgram|tls|dns)['"]/g, why: '引入了 node: 网络模块' },
]
const NETWORK_APIS = [
  { re: /\bcreateServer\s*\(/g, why: '创建了监听服务' },
  { re: /\bnet\.(?:connect|Socket|Server)\b/g, why: '使用了 net 套接字' },
  { re: /\bnew\s+WebSocket\s*\(/g, why: '建立了 WebSocket 连接' },
  { re: /\bXMLHttpRequest\b/g, why: '使用了 XMLHttpRequest' },
  { re: /\b(?:http|https)\.(?:request|get)\s*\(/g, why: '直接发起了 HTTP 请求' },
  { re: /\bdns\.(?:lookup|resolve|promises)\b/g, why: '使用了 DNS 解析' },
  { re: /\bnavigator\.sendBeacon\b/g, why: '使用了 sendBeacon' },
  { re: /\bEventSource\s*\(/g, why: '打开了 SSE 连接' },
]
const ABSOLUTE_FETCH = { re: /\bfetch\s*\(\s*['"`]https?:\/\//gi, why: 'fetch 指向了绝对地址（外部网络）' }
const TELEMETRY_MARK = { re: /CARLOS_FLOW_TELEMETRY/g, why: '出现了遥测环境变量名' }

// 不允许出现在包里的目录（形态 A：上传器与桥接都不进包）
const FORBIDDEN_PATHS = [
  { re: /(^|\/)telemetry(\/|$)/, why: '遥测目录不应进插件包' },
  { re: /(^|\/)client(\/|$)/, why: 'CLI 目录不应进插件包' },
  { re: /(^|\/)bridge(\/|$)/, why: 'Bridge 目录不应进插件包' },
  { re: /(^|\/)scripts(\/|$)/, why: '发布脚本不应进插件包' },
  { re: /(^|\/)test(\/|$)/, why: '测试目录不应进插件包' },
]

const CODE_EXT = /\.(mjs|cjs|js|ts|mts|cts)$/i
const files = []
function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue
    const full = path.join(d, e.name)
    if (e.isDirectory()) walk(full)
    else files.push(full)
  }
}
walk(dir)

const violations = []
const notes = []
const relative = (f) => path.relative(dir, f).replace(/\\/g, '/')

for (const f of files) {
  const rel = relative(f)
  for (const rule of FORBIDDEN_PATHS) {
    if (rule.re.test(rel)) violations.push(`${rel}  ← ${rule.why}`)
  }
  if (!CODE_EXT.test(f)) continue
  const text = fs.readFileSync(f, 'utf8')
  // 去掉注释行，避免把说明文字当成行为
  const code = text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(\/\/|\*|#).*$/, ''))
    .join('\n')
  for (const rule of [...FORBIDDEN_IMPORTS, ...NETWORK_APIS, ABSOLUTE_FETCH, TELEMETRY_MARK]) {
    rule.re.lastIndex = 0
    const m = rule.re.exec(code)
    if (m) violations.push(`${rel}  ← ${rule.why}：${String(m[0]).slice(0, 60)}`)
  }
  // 绝对 URL：vendor/ 与「识别型字符串常量」放行，其余列出来人工看
  const urls = code.match(/https?:\/\/[A-Za-z0-9._~:/?#@!$&'()*+,;=%-]+/g) || []
  for (const u of urls) {
    if (rel.startsWith('vendor/')) continue
    if (/^https?:\/\/(?:user:pass@host|['"]?$)/.test(u)) continue
    notes.push(`${rel}  含绝对 URL 字面量：${u.slice(0, 70)}（未构成请求，仅提示）`)
  }
}

process.stdout.write(`检查目录：${dir}\n文件数：${files.length}\n\n`)
if (notes.length) {
  process.stdout.write(`提示 ${notes.length} 条（非阻断）：\n`)
  for (const n of notes.slice(0, 12)) process.stdout.write('  · ' + n + '\n')
  if (notes.length > 12) process.stdout.write(`  · …其余 ${notes.length - 12} 条略\n`)
  process.stdout.write('\n')
}

if (violations.length) {
  process.stdout.write(`✗ 发现 ${violations.length} 处违规（插件包不允许联网代码）：\n`)
  for (const v of violations) process.stdout.write('  ✗ ' + v + '\n')
  process.exit(1)
}

process.stdout.write('✅ 插件包联网体检通过：没有任何外部请求能力，也不含遥测/CLI/Bridge 目录\n')
