import test from 'node:test'
import assert from 'node:assert/strict'
import {
  findDuplicateBlocks,
  detectBreakingApiChanges,
  extractPublicApiSignatures,
  classifyBuildArtifactResidue,
  scanSourceFacts,
} from '../src/insights-evidence.js'
import { extractInsights, INSIGHT_SCENARIOS } from '../src/insights.js'

function state(extra = {}) {
  return {
    sessionId: 'sid-v2',
    card_ts: 20261216,
    mode: 'pro',
    card: {
      goal: 'v2 验收',
      scope: ['src/a.js', 'src/b.js'],
      acceptance: ['通过'],
      verify: { cmd: 'npm test' },
    },
    last_verify: { cmd: 'npm test', ok: true, exitCode: 0, output_hash: 'h', fingerprint: { diff_sha256: 'd' } },
    last_falsify: null,
    audit_axes: { standards: null, spec: null },
    verdict: 'PASS',
    verdict_role: 'auditor',
    ...extra,
  }
}

const repeated = [
  'export function normalizeOrder(raw) {',
  '  const id = String(raw.id || "").trim()',
  '  const amount = Number(raw.amount || 0)',
  '  if (!id || Number.isNaN(amount)) {',
  '    throw new Error("invalid order")',
  '  }',
  '  return { id, amount }',
  '}',
].join('\n')

test('第二版场景总数扩展到 10 类', () => {
  assert.equal(Object.keys(INSIGHT_SCENARIOS).length, 10)
  for (const key of ['duplicate_implementation', 'breaking_api_change', 'build_artifact_residue']) {
    assert.ok(INSIGHT_SCENARIOS[key], key)
  }
})

test('重复实现：跨文件规范化块比较返回两处文件与起止行号', () => {
  const blocks = findDuplicateBlocks({
    'src/a.js': 'const header = 1\n' + repeated + '\nconst tailA = 2',
    'src/b.js': '\n\n' + repeated + '\nconst tailB = 3',
  })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].file, 'src/a.js')
  assert.equal(blocks[0].startLine, 3)
  assert.equal(blocks[0].endLine, 8)
  assert.equal(blocks[0].otherFile, 'src/b.js')
  assert.equal(blocks[0].otherStart, 4)
  assert.equal(blocks[0].otherEnd, 9)
  assert.equal(blocks[0].lines, 5)
})

test('重复实现：单文件重复、短块与仅 import 样板不误报', () => {
  assert.deepEqual(findDuplicateBlocks({
    'src/a.js': repeated + '\n' + repeated,
    'src/b.js': 'import fs from "node:fs"\nimport path from "node:path"',
  }), [])
  assert.deepEqual(findDuplicateBlocks({
    'src/a.js': 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4',
    'src/b.js': 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4',
  }), [])
})

test('重复实现：接入洞察引擎并生成双模完整 Prompt', () => {
  const blocks = findDuplicateBlocks({ 'src/a.js': repeated, 'src/b.js': repeated })
  const pro = extractInsights(state(), { duplicate_blocks: blocks })[0]
  assert.equal(pro.key, 'duplicate_implementation')
  assert.match(pro.fact, /src\/a\.js:2-7/)
  assert.match(pro.fact, /src\/b\.js:2-7/)
  assert.match(pro.prompt, /src\/a\.js:2-7/)
  assert.match(pro.prompt, /src\/b\.js:2-7/)
  const guide = extractInsights(state({ mode: 'guide' }), { duplicate_blocks: blocks })[0]
  assert.notEqual(guide.tag, pro.tag)
  assert.match(guide.prompt, /src\/a\.js/)
})

const apiBefore = `export function loadOrder(id, options = {}) {
  return id
}
export function parseOrder({ id, amount }) {
  return { id, amount }
}
export const stable = (x) => x
`
const apiAfter = `export function loadOrder(id, context) {
  return id
}
export function parseOrder({ id }) {
  return { id }
}
export const stable = (x, extra = 1) => x
`
test('破坏性接口变更：识别删除导出、增加必填参数与移除解构键', () => {
  const before = extractPublicApiSignatures(apiBefore)
  assert.equal(before.get('loadOrder').minRequired, 1)
  assert.equal(before.get('parseOrder').destructuredKeys.has('amount'), true)
  const changes = detectBreakingApiChanges({ 'src/a.js': apiBefore }, { 'src/a.js': apiAfter })
  const kinds = changes.map((c) => c.kind).sort()
  assert.deepEqual(kinds, ['added_required_param', 'removed_destructured_key'])
  const removed = detectBreakingApiChanges(
    { 'src/a.js': 'export function kept(a) { return a }\nexport function gone() {}' },
    { 'src/a.js': 'export function kept(a) { return a }' },
  )
  assert.equal(removed.length, 1)
  assert.equal(removed[0].kind, 'removed_export')
  assert.equal(removed[0].name, 'gone')
})

test('破坏性接口变更：兼容扩展与无变化不误报，接入洞察 Prompt', () => {
  const compatible = detectBreakingApiChanges(
    { 'src/a.js': 'export function f(a) { return a }' },
    { 'src/a.js': 'export function f(a, b = 1) { return a + b }' },
  )
  assert.deepEqual(compatible, [])
  assert.deepEqual(detectBreakingApiChanges({ 'src/a.js': apiBefore }, { 'src/a.js': apiBefore }), [])
  const facts = scanSourceFacts({
    fileContents: { 'src/a.js': apiAfter },
    packageJson: {},
    apiBefore: { 'src/a.js': apiBefore },
    apiAfter: { 'src/a.js': apiAfter },
  })
  assert.equal(facts.breaking_api_changes.length, 2)
  const out = extractInsights(state(), facts)
  assert.equal(out.length, 2)
  assert.equal(out[0].key, 'breaking_api_change')
  assert.match(out[0].prompt, /loadOrder|parseOrder/)
  assert.match(out[0].prompt, /src\/a\.js/)
})

test('构建产物残留：基于前后文件清单、授权新文件与输出目录排除', () => {
  const before = ['src/a.js', 'dist/old.js']
  const after = [
    'src/a.js',
    'dist/old.js',
    'dist/new.js',
    'coverage/lcov.info',
    'src/new-feature.js',
    'dist/authorized.js',
    'node_modules/pkg/dist/x.js',
  ]
  const hits = classifyBuildArtifactResidue({
    beforeFiles: before,
    afterFiles: after,
    authorizedNewFiles: ['dist/authorized.js'],
  })
  assert.deepEqual(hits.map((h) => h.file), ['dist/new.js', 'coverage/lcov.info'])
  const empty = classifyBuildArtifactResidue({
    beforeFiles: ['dist/old.js'],
    afterFiles: ['dist/old.js', 'src/new-feature.js', 'docs/readme.md'],
  })
  assert.deepEqual(empty, [])
})

test('构建产物残留：接入洞察引擎，不把普通未跟踪源码当垃圾', () => {
  const hits = classifyBuildArtifactResidue({
    beforeFiles: ['src/a.js'],
    afterFiles: ['src/a.js', 'dist/bundle.js', 'src/new.js'],
  })
  const out = extractInsights(state(), { build_artifact_residue: hits })
  assert.equal(out.length, 1)
  assert.equal(out[0].key, 'build_artifact_residue')
  assert.match(out[0].prompt, /dist\/bundle\.js/)
  const onlySource = extractInsights(state(), {
    build_artifact_residue: classifyBuildArtifactResidue({
      beforeFiles: ['src/a.js'],
      afterFiles: ['src/a.js', 'src/new.js'],
    }),
  })
  assert.deepEqual(onlySource, [])
})

test('三类 v2 同时命中时按严重度取 Top 2', () => {
  const out = extractInsights(state(), {
    breaking_api_changes: [{ file: 'src/a.js', name: 'gone', line: 1, message: '移除公开导出 gone' }],
    duplicate_blocks: [{ file: 'src/a.js', startLine: 1, endLine: 8, otherFile: 'src/b.js', otherStart: 1, otherEnd: 8, lines: 5 }],
    build_artifact_residue: [{ file: 'dist/x.js', dir: 'dist', reason: '新出现' }],
  })
  assert.deepEqual(out.map((o) => o.key), ['breaking_api_change', 'duplicate_implementation'])
})
