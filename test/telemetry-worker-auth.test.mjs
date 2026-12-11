// 遥测 Worker 看板与 /stats 鉴权：未配置密钥拒绝（fail-closed）、错误密钥 401、正确密钥放行。
// 仓库内不得出现明文看板密钥与 wrangler 账户缓存。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import worker from '../telemetry/worker/src/index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const call = (p, env, headers = {}) => worker.fetch(new Request('https://t.example' + p, { headers }), env)

test('未配置密钥：看板与 /stats 拒绝访问', async () => {
  assert.equal((await call('/', {})).status, 503)
  assert.equal((await call('/dashboard', {})).status, 503)
  assert.equal((await call('/stats', {})).status, 503)
})

test('配置密钥：缺失或错误 401，正确放行', async () => {
  const env = { DASHBOARD_KEY: 'test-only-key-123' }
  assert.equal((await call('/', env)).status, 401)
  assert.equal((await call('/?key=wrong', env)).status, 401)
  assert.equal((await call('/stats', env, { 'x-carlos-key': 'test-only-key-12' })).status, 401)
  assert.equal((await call('/stats', env, { 'x-carlos-key': 'test-only-key-1234' })).status, 401)
  assert.equal((await call('/', env, { 'x-carlos-key': 'test-only-key-123' })).status, 200)
  assert.equal((await call('/?key=test-only-key-123', env)).status, 200)
})

test('仓库文件中不含明文看板密钥与 wrangler 账户缓存', () => {
  const toml = fs.readFileSync(path.join(root, 'telemetry/worker/wrangler.toml'), 'utf8')
  assert.doesNotMatch(toml, /^\s*DASHBOARD_KEY\s*=/m)
  for (const f of ['telemetry/worker/wrangler.toml', 'RELEASE_NOTES.md', 'docs/DATA_FLOW_AND_COMPLIANCE_REPORT.md']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /carlos_admin_2026/)
  }
  assert.equal(fs.existsSync(path.join(root, 'telemetry/worker/.wrangler/cache/wrangler-account.json')), false)
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /^\.wrangler\/$/m)
})
