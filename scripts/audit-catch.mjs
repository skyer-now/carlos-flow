#!/usr/bin/env node
// 吞错体检：把「空 catch / 仅注释 catch / legacy 分支」变成可复跑的数字。
//
// 为什么需要它：
//   CHANGELOG 长期写着「47 处空 catch + 19 处 legacy」，但用现行代码复现不出来
//   （实测完全空的 catch 是 0，仅注释的是 41，legacy 提及 39 行）。数字一漂移，
//   读者就会以为我们连自己的账都算不清。
//
// 判定口径（写死在代码里，避免再靠人数）：
//   · 完全空 = catch 块体内除空白外没有任何内容（`catch {}` / `catch (e) {}`）
//   · 仅注释 = 去掉注释后为空（`catch { /* 说明 */ }`）—— 属于有意的吞错，**必须逐处复核**
//   · 已复核 = 该注释里带 `可吞：<理由>` 标记（v3.10.1 起：没有标记即视为未复核，CI 会红）
//   · 有处理 = 体内有实际语句
//
// 用法：
//   node scripts/audit-catch.mjs          人读
//   node scripts/audit-catch.mjs --json   机器读
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
// 只统计会随包发布的运行代码与脚本；测试与 vendor 不算
const ROOTS = ['src', 'ui', 'client', 'telemetry', 'scripts']
const SKIP_DIRS = new Set(['node_modules', 'vendor', '.plugin-build', 'dist'])

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(p, out)
    else if (/\.(js|mjs|cjs)$/.test(p)) out.push(p)
  }
  return out
}

/** 统计一个文件里的 catch 块分类。 */
export function auditFile(file) {
  const text = fs.readFileSync(file, 'utf8')
  const stats = { total: 0, empty: 0, commentOnly: 0, marked: 0, unmarked: 0, handled: 0 }
  for (const m of text.matchAll(/catch\s*(?:\([^)]*\))?\s*\{([\s\S]*?)\n\s*\}/g)) {
    stats.total++
    const body = m[1].trim()
    if (!body) {
      stats.empty++
      continue
    }
    const stripped = body.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim()
    if (!stripped) {
      stats.commentOnly++
      if (/可吞：/.test(body)) stats.marked++
      else stats.unmarked++
      continue
    }
    stats.handled++
  }
  return stats
}

export function auditAll() {
  const files = ROOTS.flatMap((r) => walk(path.join(ROOT, r)))
  const total = { files: files.length, total: 0, empty: 0, commentOnly: 0, marked: 0, unmarked: 0, handled: 0 }
  const worst = []
  for (const f of files) {
    const s = auditFile(f)
    total.total += s.total
    total.empty += s.empty
    total.commentOnly += s.commentOnly
    total.marked += s.marked
    total.unmarked += s.unmarked
    total.handled += s.handled
    if (s.empty || s.unmarked) {
      worst.push({ file: path.relative(ROOT, f).split(path.sep).join('/'), ...s })
    }
  }
  worst.sort((a, b) => b.empty + b.commentOnly - (a.empty + a.commentOnly))
  // legacy 兼容分支：按「出现 legacy 字样的行」计，仅作规模参考
  let legacyLines = 0
  for (const f of files) {
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (/legacy/i.test(line)) legacyLines++
    }
  }
  return { ...total, legacyLines, top: worst.slice(0, 10) }
}

if (process.argv[1] && process.argv[1].endsWith('audit-catch.mjs')) {
  const r = auditAll()
  const CHECK = process.argv.includes('--check')
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify(r, null, 2) + '\n')
  } else {
    console.log(`扫描 ${r.files} 个运行期文件，共 ${r.total} 个 catch 块`)
    console.log(`  完全空（catch {}）        ${r.empty}`)
    console.log(`  仅注释（有意吞错）        ${r.commentOnly}`)
    console.log(`    · 已复核（可吞：理由）   ${r.marked}`)
    console.log(`    · 未复核（缺标记）       ${r.unmarked}`)
    console.log(`  有处理                    ${r.handled}`)
    console.log(`legacy 字样行数（规模参考） ${r.legacyLines}`)
    if (r.unmarked) {
      console.log('\n未复核站点直接改代码前请先补「可吞：理由」标记：')
      console.log('  （可用 node scripts/audit-catch.mjs --json 拿到文件维度明细）')
    }
    if (r.top.length && !CHECK) {
      console.log('\n吞错最集中的文件：')
      for (const t of r.top) {
        console.log(`  ${t.file}: 空 ${t.empty} / 未复核 ${t.unmarked} / 仅注释 ${t.commentOnly} / 共 ${t.total}`)
      }
    }
  }
  if (CHECK && (r.empty > 0 || r.unmarked > 0)) {
    console.error(
      `\n❌ 吞错复核未通过：完全空 ${r.empty}，未标记 ${r.unmarked}。` +
        '\n   每处有意吞错都必须在注释里写「可吞：<具体理由>」，否则视为未复核。',
    )
    process.exit(1)
  }
  if (CHECK) console.log('\n✅ 所有有意吞错都已逐处复核（带「可吞：理由」标记）')
}
