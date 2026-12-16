#!/usr/bin/env node
// 仅核实际 PR job 的 run 内容，并递归展开 npm 脚本；拒绝不支持的 YAML 结构，不扫描注释冒充接线。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TEST_SUITES, CHECK_SUITES } from './test-plan.mjs'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
function allowedCondition(line) {
  const value = line.replace(/^\s*(?:if:)\s*/, '').trim().replace(/^\$\{\{\s*|\s*\}\}$/g, '')
  return ['success()', 'always()', "github.event_name == 'pull_request'", 'github.event_name == "pull_request"', "github.event_name != 'workflow_dispatch'"].includes(value)
}
function maskQuotedShell(text) {
  let out = '', quote = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) { if (c === '\\') { out += '  '; i++; continue } if (c === quote) quote = null; out += ' '; continue }
    if (c === "'" || c === '"') { quote = c; out += ' '; continue }
    out += c
  }
  return out
}

export function parseWorkflowRuns(text, { pullRequestOnly = true } = {}) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/)
  if (pullRequestOnly && !lines.some((line) => /^\s{2}pull_request\s*:/.test(line))) return []
  if (lines.some((line) => /^\s*(?:<<:|[^#\n]*:\s*[&*][\w-]+)/.test(line))) throw new Error('CI 覆盖暂不支持 YAML 锚点，不能猜测执行内容')
  const runs = []
  let inJobs = false, excludedJob = false, excludedStep = false, stepStart = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^jobs:\s*$/.test(line)) { inJobs = true; continue }
    if (!inJobs) continue
    if (/^[^\s#]/.test(line)) { inJobs = false; continue }
    if (/^  [\w-]+:\s*$/.test(line)) {
      const job = []
      for (let j = i + 1; j < lines.length && !/^  [\w-]+:\s*$/.test(lines[j]); j++) job.push(lines[j])
      const cond = job.find((value) => /^    if:/.test(value))
      excludedJob = Boolean(cond && !allowedCondition(cond))
      continue
    }
    if (/^\s{6}-\s/.test(line)) {
      stepStart = i
      const step = [line]
      for (let j = i + 1; j < lines.length && !/^\s{6}-\s/.test(lines[j]) && !/^  [\w-]+:\s*$/.test(lines[j]); j++) step.push(lines[j])
      const cond = step.find((value) => /^\s{8}if:/.test(value))
      excludedStep = Boolean(cond && !allowedCondition(cond))
    }
    const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line)
    if (!m || excludedJob || excludedStep || i < stepStart) continue
    const value = m[2].trim()
    if (value === '|' || value === '>' || value === '|-' || value === '>-') {
      const body = []
      let j = i + 1
      const base = m[1].length + (line.trimStart().startsWith('-') ? 2 : 0)
      for (; j < lines.length; j++) {
        const next = lines[j]
        if (next.trim() && next.match(/^\s*/)[0].length <= base) break
        if (!/^\s*#/.test(next)) body.push(next.trim())
      }
      runs.push(body.join('\n')); i = j - 1
    } else if (value && !value.startsWith('#')) runs.push(value.replace(/^(['"])(.*)\1$/, '$2'))
  }
  return runs
}

export function expandCommands(commands, scripts, { stack = new Set(), found = new Set() } = {}) {
  for (const command of commands) {
    const clean = maskQuotedShell(command.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n'))
    for (const hit of clean.matchAll(/(?:^|\n|&&|;|\|\|)\s*\(?\s*npm\s+(?:run\s+)?(?:-s\s+)?([\w:-]+)/g)) {
      const name = hit[1]
      found.add(name)
      if (!scripts[name] || stack.has(name)) continue
      const next = new Set(stack); next.add(name)
      expandCommands([scripts[name]], scripts, { stack: next, found })
    }
    for (const hit of clean.matchAll(/(?:^|\n|&&|;|\|\|)\s*\(?\s*node\s+(?:--test\s+)?([^\s'"|&;]+\.(?:mjs|js))/g)) found.add(hit[1])
    if (/(?:^|\n|&&|;)\s*node\s+scripts\/test-plan\.mjs\b/.test(clean)) {
      const group = /--checks\b/.test(clean) ? CHECK_SUITES : /--package\b/.test(clean) ? ['test:package', 'bench:tokens'] : TEST_SUITES
      for (const name of group) {
        found.add(name)
        if (!stack.has(name) && scripts[name]) {
          const next = new Set(stack); next.add(name)
          expandCommands([scripts[name]], scripts, { stack: next, found })
        }
      }
    }
  }
  return found
}
export function readWorkflowCommands({ root = ROOT, scripts } = {}) {
  const pkgScripts = scripts || JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts
  const texts = fs.readdirSync(path.join(root, '.github', 'workflows')).filter((file) => /\.ya?ml$/.test(file)).map((file) => fs.readFileSync(path.join(root, '.github', 'workflows', file), 'utf8'))
  const runs = texts.flatMap((text) => parseWorkflowRuns(text))
  return { cmds: expandCommands(runs, pkgScripts), text: runs.join('\n'), runs }
}
export function auditCoverage({ root = ROOT } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const required = expandCommands([pkg.scripts['test:all'] || '', pkg.scripts['check:all'] || '', 'node scripts/test-plan.mjs --package'], pkg.scripts)
  required.delete('test:all')
  required.add('bench:tokens')
  const { cmds } = readWorkflowCommands({ root, scripts: pkg.scripts })
  const missing = [...required].filter((name) => !cmds.has(name))
  return { total: required.size, covered: required.size - missing.length, missing }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = auditCoverage()
    console.log(process.argv.includes('--json') ? JSON.stringify(result) : `PR CI 实际执行覆盖 ${result.covered}/${result.total}；缺口：${result.missing.join('、') || '无'}`)
    if (process.argv.includes('--check') && result.missing.length) process.exitCode = 1
  } catch (error) { console.error('CI 覆盖无法确认：' + error.message); process.exitCode = 1 }
}
