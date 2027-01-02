#!/usr/bin/env node
/**
 * 仓库内部负对照基线辅助（不是公共 CLI，也不在 npm 发布文件清单中）。
 *
 * 目标：把“dispatch 前撤下被修实现文件、保留新增回归测试、dispatch 后恢复并核对”
 * 固化成可复用流程，避免人工 git stash 时漏撤实现、误撤回归测试或误撤版本文档。
 *
 * 边界：
 * - 只撤下实现文件；回归测试文件始终保留；
 * - README / CHANGELOG / RELEASE_NOTES / TRIGGER_GUIDE / docs / package 元数据等
 *   版本文档永不撤下；
 * - 仅文档改动时没有可撤下的实现，明确拒绝生成基线，不制造空负对照；
 * - push 前记录文件哈希，pop 后逐项核对，恢复不一致时返回非零。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const VERSION_DOC_EXACT = new Set([
  'README.md', 'README.zh.md', 'README.en.md', 'README.ja.md', 'README.ru.md',
  'CHANGELOG.md', 'RELEASE_NOTES.md', 'TRIGGER_GUIDE.md', 'MIGRATION.md',
  'AI-USAGE-POLICY.md', 'NOTICE', 'LICENSE', 'AGENTS.md', 'INSTALL.md',
  'ghost.json', 'package.json', 'package-lock.json',
])
const IMPL_PREFIXES = ['src/', 'bridge/', 'plugins/', 'client/', 'ui/', 'telemetry/', 'scripts/', 'templates/']
const IMPL_ROOT_FILES = new Set(['settings.js', 'settings.html', 'main.js'])
const MANIFEST_NAME = 'carlos-falsify-baseline.json'
const RUNNER_NAME = 'carlos-falsify-baseline-runner.mjs'

export function normalizeRepoPath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '').trim()
}

function canonicalPath(p) {
  try { return fs.realpathSync.native(p) } catch { return p }
}

export function isVersionDoc(file) {
  const p = normalizeRepoPath(file)
  if (p.startsWith('docs/')) return true
  return VERSION_DOC_EXACT.has(p)
}

export function isTestFile(file) {
  const p = normalizeRepoPath(file)
  if (p.startsWith('test/')) return true
  return /\.(test|spec)\.(mjs|js|cjs)$/.test(p)
}

export function isImplementationFile(file) {
  const p = normalizeRepoPath(file)
  if (IMPL_ROOT_FILES.has(p)) return true
  return IMPL_PREFIXES.some((prefix) => p.startsWith(prefix))
}

function normalizeEntry(entry) {
  if (typeof entry === 'string') return { path: normalizeRepoPath(entry), status: 'M' }
  return {
    path: normalizeRepoPath(entry?.path),
    status: String(entry?.status || 'M').toUpperCase(),
    untracked: Boolean(entry?.untracked),
  }
}

/**
 * 纯规划函数：按改动类型决定要临时撤下的实现文件与保留的回归测试。
 * 不访问文件系统，不执行 git。
 */
export function planFalsifyBaseline(entries, options = {}) {
  const changed = (Array.isArray(entries) ? entries : [])
    .map(normalizeEntry)
    .filter((entry) => entry.path)
  const implOverride = new Set((options.impl || []).map(normalizeRepoPath).filter(Boolean))
  const keepOverride = new Set((options.keep || []).map(normalizeRepoPath).filter(Boolean))

  const forbidden = [...implOverride].filter((file) => isVersionDoc(file))
  if (forbidden.length > 0) {
    return {
      ok: false,
      code: 'VERSION_DOC_FORBIDDEN',
      reason: `拒绝撤下版本文档：${forbidden.join(', ')}`,
      stashFiles: [],
      keepTestFiles: [],
      versionDocFiles: forbidden,
      keptFiles: [],
      otherFiles: [],
    }
  }

  const stashFiles = []
  const keepTestFiles = []
  const versionDocFiles = []
  const keptFiles = []
  const otherFiles = []
  for (const entry of changed) {
    const file = entry.path
    if (keepOverride.has(file)) {
      keptFiles.push(file)
    } else if (implOverride.has(file)) {
      stashFiles.push(file)
    } else if (isVersionDoc(file)) {
      versionDocFiles.push(file)
    } else if (isTestFile(file)) {
      keepTestFiles.push(file)
    } else if (isImplementationFile(file)) {
      stashFiles.push(file)
    } else {
      otherFiles.push(file)
    }
  }

  const unique = (list) => [...new Set(list)].sort()
  const result = {
    ok: true,
    action: 'stash_implementation',
    code: 'OK',
    stashFiles: unique(stashFiles),
    keepTestFiles: unique(keepTestFiles),
    versionDocFiles: unique(versionDocFiles),
    keptFiles: unique(keptFiles),
    otherFiles: unique(otherFiles),
    warnings: [],
  }

  if (result.stashFiles.length === 0) {
    return {
      ...result,
      ok: false,
      action: 'skip',
      code: 'NO_IMPLEMENTATION',
      reason: result.versionDocFiles.length > 0 && result.keepTestFiles.length === 0
        ? '仅版本文档改动，没有可撤下的实现文件；不撤版本文档，也不制造空负对照'
        : '没有可撤下的实现文件；请补充实现改动或通过 --impl 显式指定实现文件，不要撤版本文档',
    }
  }
  if (result.keepTestFiles.length === 0) result.warnings.push('no_test_files_changed')
  return result
}

function git(cwd, args) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
    maxBuffer: 10 * 1024 * 1024,
  })
  return { ok: r.status === 0, status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' }
}

function gitError(code, message, extra = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, extra)
  return error
}

export function listChangedFiles(cwd = process.cwd()) {
  const diff = git(cwd, ['diff', '--name-status', '-M', 'HEAD', '--'])
  if (!diff.ok) {
    throw gitError('FALSIFY_BASELINE_GIT_FAILED', `无法读取 git diff：${diff.stderr.trim() || '未知错误'}`)
  }
  const entries = []
  for (const line of diff.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    const status = (parts[0] || 'M').trim()
    const file = normalizeRepoPath(status.startsWith('R') || status.startsWith('C') ? parts[2] || parts[1] : parts[1])
    if (file) entries.push({ path: file, status: status[0] || 'M', untracked: false })
  }
  const untracked = git(cwd, ['ls-files', '--others', '--exclude-standard'])
  if (!untracked.ok) {
    throw gitError('FALSIFY_BASELINE_GIT_FAILED', `无法读取未跟踪文件：${untracked.stderr.trim() || '未知错误'}`)
  }
  for (const line of untracked.stdout.split(/\r?\n/)) {
    const file = normalizeRepoPath(line)
    if (file) entries.push({ path: file, status: 'A', untracked: true })
  }
  return entries
}

function resolveGitDir(cwd) {
  const r = git(cwd, ['rev-parse', '--absolute-git-dir'])
  if (!r.ok || !r.stdout.trim()) {
    throw gitError('FALSIFY_BASELINE_NOT_GIT', `当前目录不是 Git 仓库：${cwd}`)
  }
  return r.stdout.trim()
}

function manifestPath(cwd) {
  return path.join(resolveGitDir(cwd), MANIFEST_NAME)
}

export function readBaselineManifest(cwd = process.cwd()) {
  const file = manifestPath(cwd)
  if (!fs.existsSync(file)) return null
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    throw gitError('FALSIFY_BASELINE_MANIFEST_CORRUPT', `基线清单损坏：${e.message}`)
  }
}

function hashFile(cwd, file) {
  const full = path.join(cwd, file)
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')
  } catch (e) {
    if (e && e.code === 'ENOENT') return 'missing'
    throw e
  }
}

function hashFiles(cwd, files) {
  const out = {}
  for (const file of files) out[file] = hashFile(cwd, file)
  return out
}

function findStashBySha(cwd, sha) {
  const r = git(cwd, ['stash', 'list', '--format=%H%x09%gd'])
  if (!r.ok) return null
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [entrySha, ref] = line.split('\t')
    if (entrySha === sha) return { sha: entrySha, ref }
  }
  return null
}

export function applyBaseline({ cwd = process.cwd(), label = '', entries = null, impl = [], keep = [] } = {}) {
  const cleanLabel = String(label || '').trim()
  if (!cleanLabel || /[\r\n\t]/.test(cleanLabel)) {
    throw gitError('FALSIFY_BASELINE_LABEL_INVALID', '必须提供非空且不含换行/制表的基线标签')
  }
  const existing = readBaselineManifest(cwd)
  if (existing) {
    throw gitError('FALSIFY_BASELINE_ACTIVE', `已有活动基线（${existing.label}），请先执行 pop 恢复`)
  }
  const changed = Array.isArray(entries) ? entries : listChangedFiles(cwd)
  const plan = planFalsifyBaseline(changed, { impl, keep })
  if (!plan.ok) {
    throw gitError(`FALSIFY_BASELINE_${plan.code}`, plan.reason || '当前改动无法生成负对照基线', { plan })
  }
  const message = `carlos-falsify-baseline:${cleanLabel}:${Date.now()}`
  const beforeHashes = hashFiles(cwd, plan.stashFiles)
  const keepHashes = hashFiles(cwd, plan.keepTestFiles)
  // 辅助脚本自身可能也被列为实现文件：撤下后仓库里就没有 pop 入口，
  // 因此 stash 前把当前脚本复制到 gitdir，作为恢复入口。
  let runnerPath = null
  const top = git(cwd, ['rev-parse', '--show-toplevel'])
  if (top.ok && top.stdout.trim()) {
    const selfAbs = fileURLToPath(import.meta.url)
    // macOS 的 /var 与 /private/var、Windows 的短路径/大小写差异会让 git 输出的顶层目录
    // 与当前脚本路径前缀不一致；两侧都取 realpath 再算相对路径，避免自撤时漏生成恢复入口。
    const selfRel = normalizeRepoPath(path.relative(canonicalPath(top.stdout.trim()), canonicalPath(selfAbs)))
    if (selfRel && !selfRel.startsWith('..') && plan.stashFiles.includes(selfRel)) {
      runnerPath = path.join(canonicalPath(resolveGitDir(cwd)), RUNNER_NAME)
      fs.copyFileSync(selfAbs, runnerPath)
    }
  }
  const cleanupRunner = () => {
    if (!runnerPath) return
    try { fs.unlinkSync(runnerPath) } catch { /* gitdir 清理失败不影响恢复结果 */ }
  }
  const pushed = git(cwd, ['stash', 'push', '--include-untracked', '-m', message, '--', ...plan.stashFiles])
  if (!pushed.ok) {
    cleanupRunner()
    throw gitError('FALSIFY_BASELINE_STASH_FAILED', `git stash push 失败：${pushed.stderr.trim() || '未知错误'}`)
  }
  const stashSha = git(cwd, ['rev-parse', 'refs/stash']).stdout.trim()
  const stash = stashSha ? findStashBySha(cwd, stashSha) : null
  if (!stash) {
    throw gitError('FALSIFY_BASELINE_STASH_UNKNOWN', 'git stash 成功但无法定位新建的基线记录')
  }
  const rollback = (code, detail) => {
    const pop = git(cwd, ['stash', 'pop', stash.ref])
    if (pop.ok) cleanupRunner()
    return gitError(code, `${detail}${pop.ok ? '（已自动恢复）' : `（自动恢复失败：${pop.stderr.trim()}，请手动执行 git stash pop ${stash.ref}）`}`)
  }
  for (const file of plan.stashFiles) {
    if (hashFile(cwd, file) === beforeHashes[file]) {
      throw rollback('FALSIFY_BASELINE_NOT_WITHDRAWN', `实现文件撤下后内容未变化：${file}`)
    }
  }
  for (const file of plan.keepTestFiles) {
    if (hashFile(cwd, file) !== keepHashes[file]) {
      throw rollback('FALSIFY_BASELINE_TEST_CHANGED', `回归测试在撤下实现时被意外改动：${file}`)
    }
  }
  const manifest = {
    version: 1,
    label: cleanLabel,
    message,
    stashSha: stash.sha,
    createdAt: new Date().toISOString(),
    stashFiles: plan.stashFiles,
    keepTestFiles: plan.keepTestFiles,
    versionDocFiles: plan.versionDocFiles,
    warnings: plan.warnings,
    hashes: beforeHashes,
    keepHashes,
  }
  fs.writeFileSync(manifestPath(cwd), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return {
    ok: true,
    label: cleanLabel,
    stashSha: stash.sha,
    stashRef: stash.ref,
    stashFiles: plan.stashFiles,
    keepTestFiles: plan.keepTestFiles,
    versionDocFiles: plan.versionDocFiles,
    warnings: plan.warnings,
    ...(runnerPath ? { runnerPath } : {}),
  }
}

export function restoreBaseline({ cwd = process.cwd() } = {}) {
  const manifest = readBaselineManifest(cwd)
  if (!manifest) {
    throw gitError('FALSIFY_BASELINE_NONE', '没有活动的负对照基线可恢复')
  }
  const stash = findStashBySha(cwd, manifest.stashSha)
  if (!stash) {
    throw gitError('FALSIFY_BASELINE_STASH_MISSING', `找不到基线 stash（${manifest.stashSha}），请人工核对 git stash list 与工作区`)
  }
  const popped = git(cwd, ['stash', 'pop', stash.ref])
  if (!popped.ok) {
    throw gitError('FALSIFY_BASELINE_POP_FAILED', `git stash pop 失败：${popped.stderr.trim() || '未知错误'}`, { stashRef: stash.ref })
  }
  const mismatched = []
  for (const file of manifest.stashFiles || []) {
    if (hashFile(cwd, file) !== manifest.hashes?.[file]) mismatched.push(file)
  }
  for (const file of manifest.keepTestFiles || []) {
    if (hashFile(cwd, file) !== manifest.keepHashes?.[file]) mismatched.push(file)
  }
  if (mismatched.length > 0) {
    throw gitError('FALSIFY_BASELINE_RESTORE_MISMATCH', `恢复后文件哈希不一致：${mismatched.join(', ')}`, { mismatched })
  }
  fs.unlinkSync(manifestPath(cwd))
  const runnerPath = path.join(resolveGitDir(cwd), RUNNER_NAME)
  if (fs.existsSync(runnerPath)) {
    try { fs.unlinkSync(runnerPath) } catch { /* 不影响恢复与哈希核对结果 */ }
  }
  return {
    ok: true,
    label: manifest.label,
    stashSha: manifest.stashSha,
    restoredFiles: manifest.stashFiles || [],
    preservedTests: manifest.keepTestFiles || [],
    verified: true,
  }
}

function parseCli(argv) {
  const out = { command: '', label: '', impl: [], keep: [], json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!out.command && !arg.startsWith('-')) out.command = arg
    else if (arg === '--label') out.label = argv[++i] || ''
    else if (arg === '--impl') out.impl.push(argv[++i] || '')
    else if (arg === '--keep') out.keep.push(argv[++i] || '')
    else if (arg === '--json') out.json = true
    else throw gitError('FALSIFY_BASELINE_ARG_INVALID', `未知参数：${arg}`)
  }
  return out
}

export function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  let args
  try {
    args = parseCli(argv)
    if (!args.command || args.command === 'help' || args.command === '--help') {
      console.log('用法：node scripts/falsify-baseline.mjs <plan|push|pop|status> [--label <标签>] [--impl <路径>] [--keep <路径>] [--json]')
      return 0
    }
    if (args.command === 'plan') {
      const entries = listChangedFiles(cwd)
      const plan = planFalsifyBaseline(entries, { impl: args.impl, keep: args.keep })
      console.log(JSON.stringify(plan, null, 2))
      return plan.ok ? 0 : 2
    }
    if (args.command === 'push') {
      const result = applyBaseline({ cwd, label: args.label, impl: args.impl, keep: args.keep })
      console.log(JSON.stringify(result, null, 2))
      return 0
    }
    if (args.command === 'pop') {
      const result = restoreBaseline({ cwd })
      console.log(JSON.stringify(result, null, 2))
      return 0
    }
    if (args.command === 'status') {
      const manifest = readBaselineManifest(cwd)
      console.log(JSON.stringify(manifest ? { active: true, ...manifest } : { active: false }, null, 2))
      return 0
    }
    throw gitError('FALSIFY_BASELINE_CMD_INVALID', `未知命令：${args.command}`)
  } catch (e) {
    const payload = { ok: false, error: { code: e.code || 'FALSIFY_BASELINE_ERROR', message: e.message } }
    if (e.plan) payload.plan = e.plan
    console.error(JSON.stringify(payload, null, 2))
    if (e.code === 'FALSIFY_BASELINE_NO_IMPLEMENTATION' || e.code === 'FALSIFY_BASELINE_VERSION_DOC_FORBIDDEN') return 2
    return 1
  }
}

// macOS 临时目录等路径常带符号链接（/var → /private/var），Node 可能把 import.meta.url
// 解析为真实路径而 process.argv[1] 保持调用路径；入口判断同样先做 realpath 归一化。
const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (entryPath && canonicalPath(entryPath) === canonicalPath(fileURLToPath(import.meta.url))) {
  process.exitCode = main()
}
