#!/usr/bin/env node
/**
 * 断言敏感性门禁（阶段三）：对**本次改动过的测试文件**做 AST 前后比对。
 *
 * 为什么需要独立门禁：`test:all` 只能证明“测试通过”。把关键断言删掉后
 * 测试往往仍然通过，所以需要比较 HEAD 与工作区的断言结构。
 *
 * 判定口径：
 * - 新增文件没有基线 → 跳过；
 * - 测试文件被整体删除 → 判为退化（断言全部消失）；
 * - 重命名/修改 → 与 HEAD 的旧内容比较；
 * - 基线没有可比较断言（纯辅助文件）→ 跳过；
 * - 解析失败/超预算/找不到基线 → 无法判断，退出 2（不当作通过）；
 * - 删除断言、改期望值、新增 skip/todo → 退出 1。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { analyzeFiles } from '../src/ast-assertions.js'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

// 仅此版本经独立逐项复核的契约迁移；精确双摘要不匹配时仍执行原退化拒绝。
// 回执收紧为“完整性通过但点击未证”；Worker改为显式摄取且保留旧安全、分类、空态覆盖。
// 已有卡接续提示改为后台静默放行：断言由“已有卡必定追加提示”迁移为“必须 allow 且不携带提示文本，原状态不变”，首次激活仍须 rewrite。
export const REVIEWED_MIGRATIONS = Object.freeze({
  'test/cindy-activation-resume.mjs': { before: 'c6645cd28d108324261f660af3a5a1b83eabad39a750fc03fa32fec7538bff52', after: 'd674534df82ccc3707ac16de313ad78f8d953a2b9349f45e1ebb4490c1f9c27a' },
  'test/insights-host-receipt.test.mjs': { before: '532a9b0c58cce05ccff675bcf15072470dfdd8fbd5b1e7d09afee0324b46a3c7', after: 'fa5d1e13f5b11eec51d87ca7aea1398b807a1e45e68f9cecaf59e1a2ce907111' },
  'test/telemetry-worker-auth.test.mjs': { before: 'bc95f4f5bacbda9e49c3fc79e93de96145650c7b16688cd49635bbf093ab8702', after: 'cf192dabad4c6d2a57603688edf0b4ba672f988101b77f45a43c8c15dd4c7230' },
  // v3.15.0：审查移除 OpenCode 快捷选择/跨会话绑定测试，替换为纯文本提示、占位卡不阻断唯一活跃卡、活跃项目不建占位卡与旧绑定表忽略回归（上面其余断言保留）。
  'test/opencode-notice.test.mjs': { before: 'eaae95fbf47d7598626524030a7fd5e297c97563ab48768806c7094b48c3b004', after: '6083bede9e8d6bb9a222888920c3e26fed8f0437bf01fc46511397e8e2207a53' },
})
export function matchesReviewedMigration(rule, before, after, result) {
  const sha = (text) => createHash('sha256').update(String(text).replace(/\r\n/g, '\n')).digest('hex')
  return Boolean(rule && result?.ok && !(result.skips?.length) && sha(before) === rule.before && sha(after) === rule.after)
}
export function reviewedMigration(file, before, after, result) {
  return matchesReviewedMigration(REVIEWED_MIGRATIONS[file], before, after, result)
}

const NL = String.fromCharCode(10)
const EOL = new RegExp('\\r?\\n')

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 60000 })
  return { ok: r.status === 0, out: r.stdout || '', err: r.stderr || '' }
}

function isTestFile(p) {
  return typeof p === 'string' && /\.(mjs|js)$/.test(p)
}

function main() {
  const cwd = process.cwd()
  const root = git(['rev-parse', '--show-toplevel'], cwd)
  if (!root.ok) {
    // 不是 Git 仓库（例如解包后的插件目录）：没有基线可比，明确说明而不是假装通过。
    process.stdout.write('SKIP: 不在 Git 仓库内，没有基线可比（未验证，不算通过）' + NL)
    return 0
  }
  const repo = root.out.trim()
  const changed = git(['diff', '--name-status', '-M', 'HEAD', '--', 'test'], repo)
  if (!changed.ok) {
    process.stdout.write('ERROR: 无法读取 git diff' + NL)
    return 2
  }
  const entries = changed.out.split(EOL).map((line) => line.trim()).filter(Boolean).map((line) => {
    const parts = line.split('\t')
    return { status: parts[0], from: parts[1], to: parts[2] || parts[1] }
  }).filter((e) => isTestFile(e.to) || isTestFile(e.from))

  if (entries.length === 0) {
    process.stdout.write('OK: 本次没有改动测试文件，无需断言比对' + NL)
    return 0
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-ast-gate-'))
  let failures = 0
  let unknown = 0
  let skipped = 0
  const lines = []
  try {
    for (const entry of entries) {
      const kind = entry.status[0]
      if (kind === 'A') { skipped++; continue }
      if (kind === 'D') {
        failures++
        lines.push(`  ✗ ${entry.from}: 测试文件被整体删除（断言全部消失）`)
        continue
      }
      const basePath = (kind === 'R' || kind === 'C') ? entry.from : entry.to
      const show = git(['show', `HEAD:${basePath}`], repo)
      const current = path.join(repo, entry.to)
      if (!show.ok || !fs.existsSync(current)) {
        unknown++
        lines.push(`  ? ${entry.to}: 没有可用基线（${show.ok ? '当前文件缺失' : 'HEAD 中找不到'}），无法判断`)
        continue
      }
      const base = path.join(tmp, `${basePath.replace(/[\\/]/g, '__')}.baseline`)
      fs.writeFileSync(base, show.out, 'utf8')
      const res = analyzeFiles(base, current)
      if (!res.ok) {
        if (/未找到可比较的断言/.test(res.reason || '')) { skipped++; continue }
        unknown++
        lines.push(`  ? ${entry.to}: 无法判断（${res.reason || res.verdict}）`)
        continue
      }
      if (res.verdict === 'assertion-regression' && reviewedMigration(entry.to, show.out, fs.readFileSync(current, 'utf8'), res)) {
        lines.push(`  ✓ ${entry.to}: 已复核契约迁移，双 SHA 匹配（非 skip）`)
      } else if (res.verdict === 'assertion-regression') {
        failures++
        const detail = (res.removed || []).slice(0, 5).map((x) => `${x.kind}:${x.method}@${x.line}`).join(', ')
        lines.push(`  ✗ ${entry.to}: 断言退化 ${detail}`)
      }
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }

  if (lines.length) process.stdout.write(lines.join(NL) + NL)
  process.stdout.write(`检查 ${entries.length} 个改动测试文件：退化 ${failures}，无法判断 ${unknown}，跳过 ${skipped}` + NL)
  if (failures > 0) return 1
  if (unknown > 0) return 2
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main())