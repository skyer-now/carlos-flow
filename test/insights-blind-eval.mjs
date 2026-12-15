// test/insights-blind-eval.mjs — 外部真实源码语料盲验统计工具
//
// 用法：
//   node test/insights-blind-eval.mjs
//   node test/insights-blind-eval.mjs --corpus <目录> --out <stats.json>
//
// 默认优先使用 Node 发行版自带 npm 源码（第三方真实代码，不是本仓构造样本）；
// 找不到时退回本仓 src/ 并明确标注 corpusKind=repository-source。
// 只读取文件并输出统计，不修改语料，不执行语料代码。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  findDuplicateBlocks,
  scanSourceFacts,
  extractPublicApiSignatures,
  detectBreakingApiChanges,
  classifyBuildArtifactResidue,
} from '../src/insights-evidence.js'

export function collectCorpusFiles(dir, options = {}) {
  const maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : 120
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : 300000
  const root = path.resolve(dir)
  const files = []
  const walk = (d) => {
    if (files.length >= maxFiles) return
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (files.length >= maxFiles) break
      const full = path.join(d, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        walk(full)
      } else if (entry.isFile() && /\.(?:js|mjs|cjs)$/.test(entry.name)) {
        const stat = fs.statSync(full)
        if (stat.size > maxBytes) continue
        files.push({ full, rel: path.relative(root, full).replace(/\\/g, '/'), bytes: stat.size })
      }
    }
  }
  walk(root)
  files.sort((a, b) => a.rel.localeCompare(b.rel))
  const contents = {}
  for (const f of files) contents[f.rel] = fs.readFileSync(f.full, 'utf8')
  return { root, contents }
}

export function locateDefaultCorpus() {
  const nodeDir = path.dirname(process.execPath)
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'lib'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'lib'),
  ]
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isDirectory()) return { dir: c, kind: 'external-node-npm-source' }
  }
  const fallback = path.resolve('src')
  return { dir: fallback, kind: 'repository-source' }
}

function readPackageJsonForCorpus(corpusDir) {
  let current = path.resolve(corpusDir)
  for (let i = 0; i < 4; i++) {
    const candidate = path.join(current, 'package.json')
    if (fs.existsSync(candidate)) {
      try { return JSON.parse(fs.readFileSync(candidate, 'utf8')) } catch { return null }
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

export function evaluateCorpus(fileContents, { packageJson = null } = {}) {
  const files = Object.keys(fileContents || {})
  const bytesScanned = files.reduce((sum, f) => sum + Buffer.byteLength(String(fileContents[f] || ''), 'utf8'), 0)
  const facts = scanSourceFacts({ fileContents, packageJson: packageJson || {} })
  const signatures = []
  let filesWithExports = 0
  let commonJsFiles = 0
  for (const [file, code] of Object.entries(fileContents || {})) {
    const api = extractPublicApiSignatures(code)
    if (api.size > 0) filesWithExports++
    for (const sig of api.values()) signatures.push({ file, name: sig.name, line: sig.line, minRequired: sig.minRequired, maxArgs: sig.maxArgs })
    if (/\bmodule\.exports\b|\bexports\.[A-Za-z_$]/.test(code)) commonJsFiles++
  }
  let apiSelfFalsePositives = 0
  for (const [file, code] of Object.entries(fileContents || {})) {
    apiSelfFalsePositives += detectBreakingApiChanges({ [file]: code }, { [file]: code }).length
  }
  const artifactBaselineFalsePositives = classifyBuildArtifactResidue({
    beforeFiles: files,
    afterFiles: files,
  }).length
  return {
    corpusFiles: files.length,
    bytesScanned,
    duplicateCandidateCount: facts.duplicate_blocks.length,
    duplicateCandidates: facts.duplicate_blocks,
    silentCatchHitCount: facts.silent_catches.length,
    silentCatchHits: facts.silent_catches,
    undeclaredDependencyHitCount: facts.undeclared_dependencies.length,
    undeclaredDependencyHits: facts.undeclared_dependencies,
    esmExportSignatureCount: signatures.length,
    esmFilesWithExports: filesWithExports,
    commonJsFiles,
    apiSelfFalsePositives,
    artifactBaselineFalsePositives,
  }
}

export function runBlindEval({ corpusDir, corpusKind, outFile } = {}) {
  const picked = corpusDir ? { dir: path.resolve(corpusDir), kind: corpusKind || 'explicit-corpus' } : locateDefaultCorpus()
  const { root, contents } = collectCorpusFiles(picked.dir)
  const packageJson = readPackageJsonForCorpus(root)
  const stats = evaluateCorpus(contents, { packageJson })
  const result = {
    version: 1,
    generatedAt: new Date().toISOString(),
    corpusKind: picked.kind,
    corpusRoot: root,
    packageJsonFound: Boolean(packageJson),
    externalBlind: picked.kind === 'external-node-npm-source',
    ...stats,
  }
  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true })
    fs.writeFileSync(path.resolve(outFile), JSON.stringify(result, null, 2) + '\n', 'utf8')
  }
  return result
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--corpus') out.corpusDir = argv[++i]
    else if (argv[i] === '--out') out.outFile = argv[++i]
    else if (argv[i] === '--kind') out.corpusKind = argv[++i]
  }
  return out
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const result = runBlindEval(parseArgs(process.argv.slice(2)))
  console.log(JSON.stringify({
    corpusKind: result.corpusKind,
    corpusRoot: result.corpusRoot,
    packageJsonFound: result.packageJsonFound,
    externalBlind: result.externalBlind,
    corpusFiles: result.corpusFiles,
    bytesScanned: result.bytesScanned,
    duplicateCandidateCount: result.duplicateCandidateCount,
    silentCatchHitCount: result.silentCatchHitCount,
    undeclaredDependencyHitCount: result.undeclaredDependencyHitCount,
    esmExportSignatureCount: result.esmExportSignatureCount,
    esmFilesWithExports: result.esmFilesWithExports,
    commonJsFiles: result.commonJsFiles,
    apiSelfFalsePositives: result.apiSelfFalsePositives,
    artifactBaselineFalsePositives: result.artifactBaselineFalsePositives,
  }, null, 2))
}
