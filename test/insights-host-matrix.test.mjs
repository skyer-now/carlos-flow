import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  INSIGHTS_HOST_CAPABILITY,
  INSIGHTS_KNOWN_HOSTS,
  getHostInsightCapability,
  renderInsightsForHost,
} from '../ui/insights-renderer.js'
import { createQuickFillController } from '../ui/quick-fill-core.js'
import { extractInsights } from '../src/insights.js'
import { evaluateCorpus, collectCorpusFiles } from './insights-blind-eval.mjs'

function sampleState() {
  return {

    card_ts: 20261216,
    mode: 'pro',
    card: { goal: '矩阵测试', scope: ['src/a.js'], acceptance: ['通过'], verify: { cmd: 'npm test' } },
  }
}

test('宿主能力矩阵覆盖公版公开宿主，且只把 Cindy 标为交互卡片', () => {
  for (const host of ['cindy', 'opencode', 'claude-code', 'kimi', 'codex', 'cursor', 'cline', 'vscode', 'kilo', 'generic']) {
    assert.ok(INSIGHTS_KNOWN_HOSTS.includes(host), `缺少宿主 ${host}`)
  }
  for (const host of INSIGHTS_KNOWN_HOSTS) {
    const cap = INSIGHTS_HOST_CAPABILITY[host]
    assert.equal(typeof cap.label, 'string')
    assert.ok(cap.basis, `${host} 缺少能力依据`)
    assert.ok(['verified', 'unverified', 'unsupported'].includes(cap.nativeQuickFill))
    if (cap.card) {
      assert.equal(cap.display, 'cindy-ui')
      assert.equal(cap.clickSend, true)
      assert.equal(host, 'cindy')
    } else {
      assert.equal(cap.display, 'plain-text')
      assert.equal(cap.clickSend, false)
    }
  }
})

test('渲染输出与能力矩阵逐宿主一致，非卡片宿主不出现 cindy-ui', () => {
  const insights = extractInsights(sampleState(), { sessionId: 'sid-host-matrix', silent_catches: [{ file: 'src/a.js', line: 3 }] })
  for (const host of INSIGHTS_KNOWN_HOSTS) {
    const cap = INSIGHTS_HOST_CAPABILITY[host]
    const out = renderInsightsForHost(insights, { host })
    if (cap.card) {
      assert.match(out, /```cindy-ui/)
      assert.match(out, /"kind":"button"/)
      assert.match(out, /"send":/)
    } else {
      assert.ok(!out.includes('cindy-ui'), `${host} 不应输出 cindy-ui`)
      assert.match(out, /快捷填入状态：未接入/)
      assert.match(out, /仅供用户决定，AI 不得自行执行/)
    }
  }
})

test('未知宿主保守降级为纯文本，快捷填入能力不被虚报', async () => {
  const cap = getHostInsightCapability('future-host')
  assert.equal(cap.card, false)
  assert.equal(cap.nativeQuickFill, 'unsupported')
  const insights = extractInsights(sampleState(), { sessionId: 'sid-host-matrix', silent_catches: [{ file: 'src/a.js', line: 1 }] })
  const out = renderInsightsForHost(insights, { host: 'future-host' })
  assert.ok(!out.includes('cindy-ui'))
  assert.match(out, /快捷填入状态：未接入/)
  const c = createQuickFillController({ host: {} })
  assert.equal(c.supported, false)
})

test('盲验统计工具在临时真实源码上输出稳定基线统计', () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), 'test', '.tmp-blind-eval-'))
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), [
      'export function alpha(a) { return a }',
      'const x = 1',
      'const y = 2',
      'const z = 3',
      'const w = 4',
      'const q = 5',
    ].join('\n'))
    fs.writeFileSync(path.join(dir, 'b.js'), [
      'const x = 1',
      'const y = 2',
      'const z = 3',
      'const w = 4',
      'const q = 5',
    ].join('\n'))
    fs.writeFileSync(path.join(dir, 'c.js'), 'try { run() } catch {}\ntry { run() } catch { /* 可吞：允许 */ }\nmodule.exports = {}\n')
    const { contents } = collectCorpusFiles(dir)
    const stats = evaluateCorpus(contents, { packageJson: {} })
    assert.equal(stats.corpusFiles, 3)
    assert.equal(stats.duplicateCandidateCount, 1)
    assert.equal(stats.silentCatchHitCount, 1)
    assert.equal(stats.esmExportSignatureCount, 1)
    assert.equal(stats.esmFilesWithExports, 1)
    assert.equal(stats.commonJsFiles, 1)
    assert.equal(stats.apiSelfFalsePositives, 0)
    assert.equal(stats.artifactBaselineFalsePositives, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
