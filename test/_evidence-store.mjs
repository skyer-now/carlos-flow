// test/_evidence-store.mjs — 验收证据可靠落盘与回读核验（仅测试/验收使用）
//
// 说明：SHA-256 只证明材料一致性，不单独证明来源真实；仍需冻结断言与独立复核。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { writeFileAtomic } from '../src/fs-atomic.js'
import { redact } from '../src/redact.js'

export function sha256Text(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

export function sha256File(file) {
  const buf = fs.readFileSync(file)
  return createHash('sha256').update(buf).digest('hex')
}

export function sanitizeText(text) {
  const raw = String(text == null ? '' : text)
  try {
    return redact(raw)
  } catch {
    return raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
  }
}

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n')
  return file
}

export function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  writeFileAtomic(file, sanitizeText(text))
  return file
}

export function createEvidenceRun(rootDir, meta = {}) {
  fs.mkdirSync(rootDir, { recursive: true })
  const run = {
    version: 1,
    batchId: meta.batchId || path.basename(rootDir),
    createdAt: new Date().toISOString(),
    host: meta.host || 'node-test',
    platform: process.platform,
    node: process.version,
    cwd: meta.cwd || process.cwd(),
    ...meta,
  }
  writeJsonAtomic(path.join(rootDir, 'run.json'), run)
  fs.writeFileSync(path.join(rootDir, 'events.jsonl'), '')
  return run
}

export function appendEvent(rootDir, event) {
  const file = path.join(rootDir, 'events.jsonl')
  const line = JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, sanitizeText(line), 'utf8')
}

export function listFilesRecursive(rootDir, baseDir = rootDir) {
  const out = []
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name)
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, baseDir))
    else if (entry.isFile()) out.push(path.relative(baseDir, full).split(path.sep).join('/'))
  }
  return out.sort()
}

export function finalizeEvidenceRun(rootDir) {
  const excluded = new Set(['file-manifest.json', 'receipt.json'])
  const files = []
  for (const rel of listFilesRecursive(rootDir)) {
    if (excluded.has(rel)) continue
    const full = path.join(rootDir, rel)
    const stat = fs.statSync(full)
    files.push({ path: rel, bytes: stat.size, sha256: sha256File(full) })
  }
  const manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    fileCount: files.length,
    totalBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    files,
  }
  const manifestFile = path.join(rootDir, 'file-manifest.json')
  writeJsonAtomic(manifestFile, manifest)
  const manifestSha = sha256File(manifestFile)
  const receipt = {
    version: 'carlos-insights-evidence-v1',
    generatedAt: new Date().toISOString(),
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    manifest_sha256: manifestSha,
  }
  writeJsonAtomic(path.join(rootDir, 'receipt.json'), receipt)
  return { manifest, receipt }
}

export function verifyEvidenceRun(rootDir) {
  const errors = []
  const manifestFile = path.join(rootDir, 'file-manifest.json')
  const receiptFile = path.join(rootDir, 'receipt.json')
  if (!fs.existsSync(manifestFile)) errors.push('缺少 file-manifest.json')
  if (!fs.existsSync(receiptFile)) errors.push('缺少 receipt.json')
  if (errors.length) return { ok: false, errors }
  const realRoot = fs.realpathSync(rootDir)
  for (const file of [manifestFile, receiptFile]) {
    if (!fs.lstatSync(file).isFile() || !fs.realpathSync(file).startsWith(realRoot + path.sep)) errors.push('证据入口不是目录内普通文件')
  }
  if (errors.length) return { ok: false, errors }
  let manifest, receipt
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) } catch (e) { errors.push('file-manifest.json 无法解析：' + e.message) }
  try { receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8')) } catch (e) { errors.push('receipt.json 无法解析：' + e.message) }
  if (errors.length) return { ok: false, errors }
  const actualManifestSha = sha256File(manifestFile)
  if (receipt.manifest_sha256 !== actualManifestSha) errors.push('receipt.json 与 file-manifest.json 摘要不一致')
  for (const entry of manifest.files || []) {
    if (typeof entry.path !== 'string' || path.isAbsolute(entry.path) || entry.path.split(/[\\/]/).includes('..')) { errors.push('清单路径越界'); continue }
    const root = fs.realpathSync(rootDir)
    const full = path.resolve(root, entry.path)
    if (!full.startsWith(root + path.sep)) { errors.push('清单路径越界'); continue }
    if (fs.existsSync(full) && (!fs.lstatSync(full).isFile() || !fs.realpathSync(full).startsWith(root + path.sep))) { errors.push('证据文件不是目录内普通文件'); continue }
    if (!fs.existsSync(full)) { errors.push('缺少文件：' + entry.path); continue }
    const stat = fs.statSync(full)
    if (stat.size !== entry.bytes) errors.push('文件大小变化：' + entry.path)
    if (sha256File(full) !== entry.sha256) errors.push('文件摘要变化：' + entry.path)
  }
  return { ok: errors.length === 0, errors, manifest, receipt }
}
