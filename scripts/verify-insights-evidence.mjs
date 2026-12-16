#!/usr/bin/env node
// scripts/verify-insights-evidence.mjs — 只读核验验收证据包完整性
// 用法：node scripts/verify-insights-evidence.mjs <证据目录>
// 只读：不执行修复、不修改任何文件。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function main() {
  const dir = process.argv[2]
  if (!dir) {
    console.error('用法：node scripts/verify-insights-evidence.mjs <证据目录>')
    process.exitCode = 2
    return
  }
  const root = path.resolve(dir)
  const errors = []
  const manifestFile = path.join(root, 'file-manifest.json')
  const receiptFile = path.join(root, 'receipt.json')
  if (!fs.existsSync(manifestFile)) errors.push('缺少 file-manifest.json')
  if (!fs.existsSync(receiptFile)) errors.push('缺少 receipt.json')
  for (const file of [manifestFile, receiptFile]) {
    if (fs.existsSync(file) && (!fs.lstatSync(file).isFile() || !fs.realpathSync(file).startsWith(fs.realpathSync(root) + path.sep))) errors.push('证据入口不是目录内普通文件')
  }
  if (!errors.length) {
    let manifest, receipt
    try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) } catch (e) { errors.push('file-manifest.json 无法解析：' + e.message) }
    try { receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8')) } catch (e) { errors.push('receipt.json 无法解析：' + e.message) }
    if (!errors.length) {
      if (receipt.version !== 'carlos-insights-evidence-v1') errors.push('receipt 版本不符')
      if (receipt.manifest_sha256 !== sha256File(manifestFile)) errors.push('receipt 与 manifest 摘要不一致')
      if (!Array.isArray(manifest.files)) errors.push('manifest.files 缺失')
      else {
        const listed = new Set()
        for (const entry of manifest.files) {
          if (!entry || typeof entry.path !== 'string') { errors.push('manifest 条目非法'); continue }
          listed.add(entry.path)
          if (path.isAbsolute(entry.path) || entry.path.split(/[\\/]/).includes('..') || listed.size > 10000) { errors.push('manifest 路径越界或条目超限'); continue }
          const full = path.resolve(root, entry.path)
          if (!full.startsWith(root + path.sep)) { errors.push('manifest 路径不在证据目录'); continue }
          if (fs.existsSync(full) && (!fs.lstatSync(full).isFile() || !fs.realpathSync(full).startsWith(fs.realpathSync(root) + path.sep))) { errors.push('证据文件不是目录内普通文件'); continue }
          if (!fs.existsSync(full)) { errors.push('缺少文件：' + entry.path); continue }
          const stat = fs.statSync(full)
          if (stat.size !== entry.bytes) errors.push('文件大小变化：' + entry.path)
          if (sha256File(full) !== entry.sha256) errors.push('文件摘要变化：' + entry.path)
        }
        const required = ['run.json', 'frozen-plan.json', 'events.jsonl']
        for (const r of required) {
          if (!listed.has(r)) errors.push('manifest 缺少必需文件：' + r)
        }
      }
    }
  }
  const result = { ok: errors.length === 0, dir: root, errors }
  console.log(JSON.stringify(result, null, 2))
  if (!result.ok) process.exitCode = 1
}

main()
