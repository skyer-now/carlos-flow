#!/usr/bin/env node
// CI 覆盖检查：`test:all` 里跑到的每个套件，CI 或发布流水线里也必须跑到。
//
// 为什么需要它：
//   2026-12-13 实测发现 7 个套件（platform-init / sentiment / activation-eval /
//   comm-output / comm-progress / comm-pipeline / check:test-isolation）只在
//   `test:all` 里，CI 与发布流水线都不跑——等于「本地绿、远端没人守」。
//   其中 comm-output 恰好是被改过断言的套件，最容易悄悄退化。
//
// 用法：
//   node scripts/ci-coverage.mjs          人读表格
//   node scripts/ci-coverage.mjs --check  有缺口退出 1（CI 用）
//   node scripts/ci-coverage.mjs --json   机器读
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
// 必须进 CI 的额外命令（不在 test:all 里，但同样属于对外承诺）
const EXTRA_REQUIRED = ['bench:tokens']

export function readWorkflowCommands() {
  const dir = path.join(ROOT, '.github', 'workflows')
  const text = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('\n')
  const cmds = new Set()
  // npm run [ -s ] <name> / npm <name>（npm test）
  for (const m of text.matchAll(/npm\s+(?:run\s+)?(?:-s\s+)?([a-z0-9:-]+)/gi)) cmds.add(m[1])
  // node scripts/xxx.mjs 与 node test/xxx.mjs 也算接线（部分套件在 workflow 里直接写 node）
  for (const m of text.matchAll(/node\s+(?:--test\s+)?([^\s"'|&;]+\.(?:mjs|js))/gi)) cmds.add(m[1])
  return { cmds, text }
}

export function auditCoverage() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const chain = String(pkg.scripts['test:all'] || '')
    .split('&&')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.replace(/^npm run (?:-s )?/, ''))
  const { cmds, text } = readWorkflowCommands()

  const covered = (name) => {
    if (cmds.has(name)) return true
    // 直接写着 node test/... 的也认（脚本名无法从 node 路径反推，按脚本定义里的路径匹配）
    const script = String(pkg.scripts[name] || '')
    for (const m of script.matchAll(/(test\/[^\s&|;]+\.(?:mjs|js))/g)) {
      if (text.includes(m[1])) return true
    }
    return false
  }

  const missing = [...chain, ...EXTRA_REQUIRED].filter((n) => !covered(n))
  const all = [...chain, ...EXTRA_REQUIRED]
  return { total: all.length, covered: all.length - missing.length, missing }
}

if (process.argv[1] && process.argv[1].endsWith('ci-coverage.mjs')) {
  const result = auditCoverage()
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  } else {
    console.log(`test:all 与必跑命令共 ${result.total} 条，CI/发布流水线覆盖 ${result.covered} 条`)
    if (result.missing.length) {
      console.log('\n未被任何 workflow 执行：')
      for (const m of result.missing) console.log('  · ' + m)
    }
  }
  if (process.argv.includes('--check') && result.missing.length) {
    console.error(
      '\n❌ CI 覆盖存在缺口：' +
        result.missing.join('、') +
        '\n   要么接进 .github/workflows，要么从 test:all 里移除（不能只在本机跑）',
    )
    process.exit(1)
  }
  if (process.argv.includes('--check')) console.log('✅ 所有套件都已被 CI 或发布流水线覆盖')
}
