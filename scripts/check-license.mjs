#!/usr/bin/env node
// 许可策略校验（零外部依赖，fail-closed）。
//
// 校验内容：
//   1. LICENSE 必须是完整的 MIT + NO CLAUDE License (MITNC-1.0)，正文指纹固定；
//   2. NOTICE 必须逐字内嵌 LICENSE 全文，并声明非 OSI、无额外商业使用限制；
//   3. LICENSE / NOTICE 的许可正文不得包含任何商业使用限制条款；
//   4. package / README / 注册表元数据必须统一指向 MITNC-1.0 或 LICENSE 文件；
//   5. 除 NOTICE 的明文排除声明外，仓库文本中不得再次出现该条款名称；
//   6. AI-USAGE-POLICY.md 必须存在、非空且登记在 package.json files。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DEFAULT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

export const EXPECTED_LICENSE_SHA256 = 'c56a598dd5f9966aa3fc3ca5724c4354b3b6cb837e504754a31fdf3f9d09eab6'
export const LICENSE_TITLE = 'MIT + NO CLAUDE License (MITNC-1.0)'
export const LICENSE_SPDX = 'SPDX-License-Identifier: LicenseRef-MITNC-1.0'
export const NOTICE_MARKER = '\n--- NOTICE ---\n\n'
export const NOTICE_LICENSE_LABEL = 'LicenseRef-MITNC-1.0'
export const AI_USAGE_POLICY_FILE = 'AI-USAGE-POLICY.md'

const README_FILES = ['README.md', 'README.zh.md', 'README.en.md', 'README.ja.md', 'README.ru.md']
const COMMERCIAL_RIDER_RE = new RegExp('Commons' + '\\s+' + 'Clause', 'i')
const SKIP_DIRS = new Set(['.git', 'node_modules', '.plugin-build', 'coverage'])
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.pdf', '.zip', '.gz', '.tgz',
  '.whl', '.exe', '.dll', '.so', '.dylib', '.node', '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.mp4',
])
const MAX_SCAN_BYTES = 2 * 1024 * 1024

export function normalizeText(value) {
  return String(value ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function rel(root, file) {
  return path.relative(root, file).split(path.sep).join('/')
}

function readText(root, relative, errors) {
  const file = path.join(root, ...relative.split('/'))
  try {
    return normalizeText(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    errors.push(`${relative} 不可读：${error && error.code ? error.code : 'UNKNOWN'}`)
    return null
  }
}

function readJson(root, relative, errors) {
  const text = readText(root, relative, errors)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    errors.push(`${relative} 不是合法 JSON`)
    return null
  }
}

function listTextFiles(dir, errors, base = dir, out = []) {
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    errors.push(`${rel(base, dir)} 目录不可读：${error && error.code ? error.code : 'UNKNOWN'}`)
    return out
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      listTextFiles(full, errors, base, out)
      continue
    }
    if (!entry.isFile()) continue
    if (BINARY_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue
    try {
      const stat = fs.statSync(full)
      if (stat.size > MAX_SCAN_BYTES) continue
      out.push(full)
    } catch (error) {
      errors.push(`${rel(base, full)} 无法读取文件状态：${error && error.code ? error.code : 'UNKNOWN'}`)
    }
  }
  return out
}

function scanTextOccurrences(root, errors) {
  const files = listTextFiles(root, errors)
  let checked = 0
  let allowedNotice = 0
  for (const file of files) {
    const relative = rel(root, file)
    let text
    try {
      const buf = fs.readFileSync(file)
      if (buf.subarray(0, 8192).includes(0)) continue
      text = normalizeText(buf.toString('utf8'))
    } catch (error) {
      errors.push(`${relative} 不可读：${error && error.code ? error.code : 'UNKNOWN'}`)
      continue
    }
    checked += 1
    const matches = text.match(new RegExp(COMMERCIAL_RIDER_RE.source, 'gi')) || []
    if (matches.length === 0) continue
    if (relative === 'NOTICE') {
      allowedNotice += matches.length
      continue
    }
    errors.push(`${relative} 出现被排除的商业限制条款名称（MITNC-1.0 不应引入该条款）`)
  }
  if (allowedNotice === 0) {
    errors.push('NOTICE 缺少对商业限制条款的明文排除声明')
  }
  return { checked, allowedNotice }
}

export function checkLicensePolicy(root = DEFAULT_ROOT) {
  const base = path.resolve(root)
  const errors = []

  const license = readText(base, 'LICENSE', errors)
  const notice = readText(base, 'NOTICE', errors)
  const aiUsagePolicy = readText(base, AI_USAGE_POLICY_FILE, errors)
  if (aiUsagePolicy !== null && aiUsagePolicy.trim().length === 0) {
    errors.push(`${AI_USAGE_POLICY_FILE} 不得为空`)
  }
  if (license !== null) {
    const lines = license.split('\n')
    if (lines[0] !== LICENSE_TITLE) {
      errors.push(`LICENSE 首行必须是 "${LICENSE_TITLE}"`)
    }
    if (!lines.includes(LICENSE_SPDX)) {
      errors.push(`LICENSE 缺少 ${LICENSE_SPDX}`)
    }
    if (!license.includes('Copyright (c) 2026 Carlos Flow Contributors')) {
      errors.push('LICENSE 缺少版权行 Copyright (c) 2026 Carlos Flow Contributors')
    }
    if (!license.includes('NOTICE AND FLOW-DOWN') || !license.includes('NO CLAUDE EXCLUSION AND RESERVATION OF RIGHTS')) {
      errors.push('LICENSE 缺少 MITNC-1.0 的第 1 节或第 2 节标题')
    }
    if (!license.includes('Excluded Party') || !license.includes('Anthropic')) {
      errors.push('LICENSE 缺少 Excluded Party / Anthropic 排除条款')
    }
    if (!license.includes('rights to use, copy, modify, merge, publish, distribute, sublicense')) {
      errors.push('LICENSE 缺少 MIT 基础授权（使用、复制、修改、合并、发布、分发、再许可）')
    }
    if (COMMERCIAL_RIDER_RE.test(license)) {
      errors.push('LICENSE 正文包含被排除的商业限制条款，MITNC-1.0 不得附加该限制')
    }
    const actualHash = sha256(license)
    if (actualHash !== EXPECTED_LICENSE_SHA256) {
      errors.push(`LICENSE 全文指纹不匹配：期望 ${EXPECTED_LICENSE_SHA256}，实际 ${actualHash}`)
    }
    if (notice !== null) {
      if (!notice.startsWith(license)) {
        errors.push('NOTICE 必须逐字复现 LICENSE 全文（归一化换行后完全一致）')
      } else {
        const suffix = notice.slice(license.length)
        if (!suffix.startsWith(NOTICE_MARKER)) {
          errors.push('NOTICE 应在 LICENSE 全文后以 "--- NOTICE ---" 分隔补充声明')
        }
        const tail = suffix.slice(suffix.startsWith(NOTICE_MARKER) ? NOTICE_MARKER.length : 0)
        if (!tail.includes(NOTICE_LICENSE_LABEL)) {
          errors.push(`NOTICE 补充声明缺少 ${NOTICE_LICENSE_LABEL}`)
        }
        const flatTail = tail.replace(/\s+/g, ' ').trim()
        if (!/source-available/i.test(flatTail) || !/not an OSI-approved open source license/i.test(flatTail)) {
          errors.push('NOTICE 补充声明必须说明 source-available 且非 OSI 认可的开源许可')
        }
        if (!/No additional condition or commercial-use restriction/i.test(flatTail) || !/Section 2/i.test(flatTail)) {
          errors.push('NOTICE 补充声明必须明确不附加第 2 节以外的条件或商业使用限制')
        }
        const exclusion = new RegExp(COMMERCIAL_RIDER_RE.source + '[^.]*not part of this license', 'i')
        if (!exclusion.test(flatTail)) {
          errors.push('NOTICE 补充声明必须明示被排除的商业限制条款不属于本许可')
        }
      }
    }
  }

  const pkg = readJson(base, 'package.json', errors)
  if (pkg) {
    if (pkg.license !== 'SEE LICENSE IN LICENSE') {
      errors.push('package.json license 必须是 "SEE LICENSE IN LICENSE"')
    }
    const files = Array.isArray(pkg.files) ? pkg.files : []
    for (const name of ['LICENSE', 'NOTICE', AI_USAGE_POLICY_FILE]) {
      if (!files.includes(name)) errors.push(`package.json files 缺少 ${name}`)
    }
  }
  const lock = readJson(base, 'package-lock.json', errors)
  if (lock) {
    const rootPkg = lock.packages && lock.packages['']
    if (!rootPkg || rootPkg.license !== 'SEE LICENSE IN LICENSE') {
      errors.push('package-lock.json 根包 license 必须是 "SEE LICENSE IN LICENSE"')
    }
  }
  const glama = readJson(base, 'glama.json', errors)
  if (glama && glama.license !== NOTICE_LICENSE_LABEL) {
    errors.push(`glama.json license 必须是 "${NOTICE_LICENSE_LABEL}"`)
  }
  const smithery = readText(base, 'smithery.yaml', errors)
  if (smithery !== null && !/^\s*license:\s*LicenseRef-MITNC-1\.0\s*$/m.test(smithery)) {
    errors.push(`smithery.yaml license 必须是 ${NOTICE_LICENSE_LABEL}`)
  }
  const registryGuide = readText(base, 'docs/MCP_REGISTRIES_GUIDE.md', errors)
  if (registryGuide !== null) {
    if (!/license:\s*LicenseRef-MITNC-1\.0/.test(registryGuide) || !/"license"\s*:\s*"LicenseRef-MITNC-1\.0"/.test(registryGuide)) {
      errors.push('docs/MCP_REGISTRIES_GUIDE.md 必须同时保留 YAML 与 JSON 两种 LicenseRef-MITNC-1.0 元数据示例')
    }
  }
  for (const relative of ['.cursor-plugin/plugin.json', 'adapters/workbuddy/plugin/.codebuddy-plugin/plugin.json']) {
    const pluginMeta = readJson(base, relative, errors)
    if (pluginMeta && pluginMeta.license !== 'SEE LICENSE IN LICENSE') {
      errors.push(`${relative} license 必须是 "SEE LICENSE IN LICENSE"`)
    }
  }
  for (const relative of README_FILES) {
    const readme = readText(base, relative, errors)
    if (readme === null) continue
    const badge = /\[!\[License: MITNC-1\.0\]\(https:\/\/img\.shields\.io\/badge\/License-MITNC--1\.0-red\.svg\)\]\((?:\.\/)?LICENSE\)/
    if (!badge.test(readme)) {
      errors.push(`${relative} 缺少指向 LICENSE 的 MITNC-1.0 徽章`)
    }
  }

  const scan = scanTextOccurrences(base, errors)
  return {
    ok: errors.length === 0,
    errors,
    licenseSha256: license === null ? null : sha256(license),
    noticeBytes: notice === null ? 0 : Buffer.byteLength(notice, 'utf8'),
    scannedFiles: scan.checked,
    allowedNoticeMentions: scan.allowedNotice,
  }
}

function main(argv = process.argv.slice(2)) {
  const rootIndex = argv.indexOf('--root')
  const root = rootIndex >= 0 && argv[rootIndex + 1] ? path.resolve(argv[rootIndex + 1]) : DEFAULT_ROOT
  const result = checkLicensePolicy(root)
  const payload = { root, ...result }
  if (argv.includes('--json')) {
    console.log(JSON.stringify(payload, null, 2))
  } else if (result.ok) {
    console.log(`许可策略通过：LICENSE ${result.licenseSha256}；扫描 ${result.scannedFiles} 个文本文件；NOTICE 排除声明 ${result.allowedNoticeMentions} 处`)
  } else {
    console.error(`许可策略失败（${result.errors.length} 项）：`)
    for (const error of result.errors) console.error(`- ${error}`)
  }
  return result.ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main()
}
