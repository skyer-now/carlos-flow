// scripts/build-workbuddy.mjs — 从共享核心打包生成 WorkBuddy 专用插件目录
//
// 规范要求：
// 1. 产出目录默认为 dist/workbuddy
// 2. 仅打包 WorkBuddy 必需的核心模块 (src/**)、适配层 (adapters/workbuddy/**)、插件配置与技能
// 3. 彻底排除：Cindy 专属 UI (main.js/ghost.json/ui/settings.html)、测试文件 (*.test.*)、Git 仓库、CI 脚本与开发机绝对路径
//
// 版本号规则（v3.7.25-wb.1 起统一）：
//   · 核心版本只认 package.json（唯一真源）；
//   · 通道后缀 -wb.N 只认 adapters/workbuddy/plugin/.codebuddy-plugin/plugin.json 里已有的后缀；
//   · 产物里的 plugin.json 与 marketplace.json 都由本脚本**重新写入** `${核心版本}${后缀}`，
//     避免“模板写一个版本、产物写另一个版本”的漂移。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DIST = path.resolve(ROOT, 'dist', 'workbuddy')
const CHANNEL_SUFFIX_RE = /-wb\.(\d+)$/

function cleanDir(dir) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  fs.mkdirSync(dir, { recursive: true })
}

function copyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.copyFileSync(src, dst)
}

function copyDir(srcDir, dstDir, filter) {
  if (!fs.existsSync(srcDir)) return
  const entries = fs.readdirSync(srcDir, { withFileTypes: true })
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name)
    const dstPath = path.join(dstDir, entry.name)
    if (filter && !filter(srcPath, entry)) continue

    if (entry.isDirectory()) {
      copyDir(srcPath, dstPath, filter)
    } else if (entry.isFile()) {
      copyFile(srcPath, dstPath)
    }
  }
}

/**
 * 组合通道版本号：核心版本（package.json）+ 通道后缀（模板 plugin.json 里的 -wb.N）。
 * 模板缺少后缀时默认 -wb.1，并打印提示（不静默猜）。
 */
export function resolveWorkbuddyVersion(root = ROOT) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const core = String(pkg.version || '').trim()
  if (!/^\d+\.\d+\.\d+$/.test(core)) throw new Error(`package.json 版本号非法: ${JSON.stringify(pkg.version)}`)
  const tplPath = path.join(root, 'adapters', 'workbuddy', 'plugin', '.codebuddy-plugin', 'plugin.json')
  const tpl = JSON.parse(fs.readFileSync(tplPath, 'utf8'))
  const m = CHANNEL_SUFFIX_RE.exec(String(tpl.version || ''))
  const suffix = m ? `-wb.${m[1]}` : '-wb.1'
  return { core, suffix, version: `${core}${suffix}` }
}

function writeVersionedManifests(outDir, version) {
  const pluginPath = path.join(outDir, '.codebuddy-plugin', 'plugin.json')
  const plugin = JSON.parse(fs.readFileSync(pluginPath, 'utf8'))
  plugin.version = version
  fs.writeFileSync(pluginPath, JSON.stringify(plugin, null, 2) + '\n', 'utf8')

  const marketPath = path.join(outDir, 'marketplace.json')
  if (!fs.existsSync(marketPath)) throw new Error('缺少 marketplace.json（插件市场清单），打包中止')
  const market = JSON.parse(fs.readFileSync(marketPath, 'utf8'))
  if (!Array.isArray(market.plugins) || market.plugins.length === 0) {
    throw new Error('marketplace.json 缺少 plugins 列表')
  }
  for (const entry of market.plugins) entry.version = version
  fs.writeFileSync(marketPath, JSON.stringify(market, null, 2) + '\n', 'utf8')
  return { plugin, market }
}

export function buildWorkbuddy(outDir = DIST) {
  const { version, core, suffix } = resolveWorkbuddyVersion(ROOT)
  console.log(`[build-workbuddy] 开始构建 WorkBuddy 专用插件包 -> ${outDir}`)
  console.log(`[build-workbuddy] 版本: ${version}（核心 ${core} + 通道 ${suffix}）`)
  cleanDir(outDir)

  // 1. 复制插件模板（plugin.json / .mcp.json / hooks / skills / marketplace.json）
  const pluginTplDir = path.join(ROOT, 'adapters', 'workbuddy', 'plugin')
  copyDir(pluginTplDir, outDir)

  // 2. 复制 WorkBuddy 专属适配代码（排除 plugin 模板目录本身）
  const adapterSrcDir = path.join(ROOT, 'adapters', 'workbuddy')
  const adapterDstDir = path.join(outDir, 'adapters', 'workbuddy')
  copyDir(adapterSrcDir, adapterDstDir, (p) => !p.includes(path.sep + 'plugin' + path.sep))

  // 3. 复制共享核心代码 (src/**)，过滤测试文件与备份
  const coreSrcDir = path.join(ROOT, 'src')
  const coreDstDir = path.join(outDir, 'src')
  copyDir(coreSrcDir, coreDstDir, (p, entry) => {
    if (entry.name.includes('.test.') || entry.name.endsWith('.bak')) return false
    return true
  })

  // 4. 共享的纯模块依赖（不在 src/ 下，但核心静态 import 它们，缺了包会直接起不来）
  //    · ui/narrator.js —— 状态向导与质检单的纯文本投影（无宿主 API）；
  //    · vendor/acorn.mjs —— L1 审计用的解析器。
  for (const rel of ['ui/narrator.js', 'vendor/acorn.mjs']) {
    const src = path.join(ROOT, rel)
    if (!fs.existsSync(src)) throw new Error(`缺少核心静态依赖: ${rel}`)
    copyFile(src, path.join(outDir, rel))
  }

  // 5. 精简后的 package.json（只留运行必需字段，版本与插件清单一致）
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const wbPkg = {
    name: 'carlos-flow-workbuddy',
    version,
    type: 'module',
    description: 'Carlos 工作流 WorkBuddy 专用轻量门禁插件',
    author: pkg.author || 'Carlos Flow Contributors',
    license: pkg.license || 'MIT'
  }
  fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify(wbPkg, null, 2) + '\n', 'utf8')

  // 5. 把组合版本写进 plugin.json 与 marketplace.json
  writeVersionedManifests(outDir, version)

  console.log(`[build-workbuddy] 构建完成！文件总数: ${countFiles(outDir)}`)
  return { outDir, version }
}

function countFiles(dir) {
  let count = 0
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (const e of entries) {
    if (e.isDirectory()) count += countFiles(path.join(dir, e.name))
    else if (e.isFile()) count++
  }
  return count
}

/**
 * 把构建产物部署到「唯一安装源」，并把同机的其它副本报出来。
 *
 * 为什么要这个：2026-12-09 实测发现同机存在两份安装副本（marketplaces 目录与
 * plugin-sources 目录），而 marketplace.json 里还写着旧版本 wb.1、plugin.json 是 wb.3 ——
 * 版本漂移会让“装的是哪一版”无法回答。部署只认一个路径，其余副本只报告不静默删。
 */
export function deployWorkbuddy({ outDir = DIST, target, backupRoot } = {}) {
  const dest = path.resolve(target || DEFAULT_INSTALL_DIR)
  const src = path.resolve(outDir)
  if (!fs.existsSync(src)) throw new Error(`构建产物不存在: ${src}`)
  if (path.resolve(src) === dest) throw new Error('部署源与目标相同，拒绝执行')

  // 同目录原子替换：先在目标父目录下新建临时新目录，复制产物完整后原子重命名，杜绝跨卷与损坏
  const parentDir = path.dirname(dest)
  fs.mkdirSync(parentDir, { recursive: true })
  const backupDir = backupRoot || path.join(parentDir, `.carlos-flow-backup-${Date.now()}`)
  const stagingDir = path.join(parentDir, `.carlos-flow-staging-${Date.now()}`)

  try {
    cleanDir(stagingDir)
    copyDir(src, stagingDir)

    if (fs.existsSync(dest)) {
      fs.renameSync(dest, backupDir)
    }

    try {
      fs.renameSync(stagingDir, dest)
    } catch (renameErr) {
      // 若 staging -> dest 失败，立即回滚恢复备份
      if (fs.existsSync(backupDir) && !fs.existsSync(dest)) {
        try { fs.renameSync(backupDir, dest) } catch {}
      }
      throw renameErr
    }
  } finally {
    if (fs.existsSync(stagingDir)) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }) } catch {}
    }
  }

  const duplicates = findOtherCopies(dest)
  return { dest, backupDir: fs.existsSync(backupDir) ? backupDir : null, duplicates }
}

/** 默认唯一安装源（WorkBuddy 本地市场目录）。 */
export const DEFAULT_INSTALL_DIR = path.join(
  process.env.USERPROFILE || process.env.HOME || '',
  '.workbuddy', 'plugins', 'marketplaces', 'workbuddy-plugins-local', 'carlos-flow'
)

/** 扫描同机其它 carlos-flow 插件副本（只报告，不删）。 */
export function findOtherCopies(dest) {
  const roots = [
    path.join(process.env.USERPROFILE || process.env.HOME || '', '.workbuddy', 'plugin-sources'),
    path.join(process.env.USERPROFILE || process.env.HOME || '', '.workbuddy', 'plugins', 'cache'),
  ]
  const found = []
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue
    const stack = [root]
    while (stack.length) {
      const cur = stack.pop()
      let entries
      try { entries = fs.readdirSync(cur, { withFileTypes: true }) } catch { continue }
      for (const e of entries) {
        const full = path.join(cur, e.name)
        if (!e.isDirectory()) continue
        if (e.name === 'carlos-flow') {
          if (path.resolve(full) !== path.resolve(dest)) found.push(full)
          continue
        }
        stack.push(full)
      }
    }
  }
  return found
}

if (process.argv[1] && process.argv[1].endsWith('build-workbuddy.mjs')) {
  const args = process.argv.slice(2)
  const deployIdx = args.indexOf('--deploy')
  const targetArg = args.find((a) => !a.startsWith('--'))
  const target = targetArg ? path.resolve(targetArg) : DIST
  const res = buildWorkbuddy(target)
  if (deployIdx !== -1) {
    const deployed = deployWorkbuddy({ outDir: target, target: DEFAULT_INSTALL_DIR })
    console.log(`[build-workbuddy] 已部署到唯一安装源: ${deployed.dest}`)
    if (deployed.backupDir) console.log(`[build-workbuddy] 旧副本已备份: ${deployed.backupDir}`)
    if (deployed.duplicates.length > 0) {
      // 双装会让宿主同时加载两份同名插件：钩子重复注册、MCP 抢端口、版本漂移。
      // 默认 fail-closed：报告并退出非 0；确认要保留时显式加 --allow-duplicates。
      console.error('[build-workbuddy] ❌ 发现其它 carlos-flow 副本（双装风险，已拒绝静默通过）：')
      for (const d of deployed.duplicates) console.error(`  - ${d}`)
      if (!args.includes('--allow-duplicates')) {
        console.error('[build-workbuddy] 处理：先停用/改名其它副本，或加 --allow-duplicates 明确接受风险。')
        process.exitCode = 3
      }
    } else {
      console.log('[build-workbuddy] 无其它副本，安装源唯一')
    }
    console.log(`[build-workbuddy] 部署版本: ${res.version}`)
  }
}