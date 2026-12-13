#!/usr/bin/env node
// 共用真实注入函数：锚点必须唯一，临时副本必须通过 Node 语法检查。
// 不用 eval，不执行注入源码，不读取宿主部署配置；证据保留在独占目录。
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MUTANTS, REPO_ROOT, inject, checkSyntax, freshWorkspace } from './mutation-check.mjs'

const work = freshWorkspace('anchors-')
const results = []
// gate 领域已按工具拆成多个文件（v3.10.2）：锚点可能落在其中任意一个，
// 因此按「候选文件并集」解析，仍要求注入点整体唯一（跨文件也只许命中一次）。
const GATE_FAMILY = [
  'src/handlers/gate.js',
  'src/handlers/gate-submit.js',
  'src/handlers/gate-claim.js',
  'src/handlers/gate-dispatch.js',
  'src/handlers/gate-verdict.js',
]
const candidatesFor = (file) => (file === 'src/handlers/gate.js' ? GATE_FAMILY : [file])
for (const [i, m] of MUTANTS.entries()) {
  try {
    const sources = candidatesFor(m.file).map((f) => ({ file: f, text: readFileSync(join(REPO_ROOT, f), 'utf8') }))
    const hits = sources.filter((s) => {
      try {
        inject(m, s.text)
        return true
      } catch {
        return false
      }
    })
    if (hits.length !== 1) throw new Error(`${m.id}: 锚点命中 ${hits.length} 个文件（要求恰好 1 个）`)
    const mutated = inject(m, hits[0].text)
    const target = join(work, `mutant-${i + 1}.mjs`)
    writeFileSync(target, mutated)
    checkSyntax(target)
    results.push({ id: m.id, unique: true, syntax: true })
    console.log(`✅ ${m.id} 唯一锚点 / 注入语法有效`)
  } catch (error) {
    results.push({ id: m.id, error: error.message })
    console.error(`❌ ${m.id}：${error.message}`)
  }
}
writeFileSync(join(work, 'anchors.json'), JSON.stringify(results, null, 2))
const good = results.filter((r) => r.unique && r.syntax).length
console.log(`${good}/${MUTANTS.length} 唯一锚点及语法有效；证据：${work}`)
process.exitCode = good === MUTANTS.length ? 0 : 1
