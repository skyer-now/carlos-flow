// privacy-guard: synthetic-fixtures（仅使用合成测试数据，不是真实凭据）
// 隐私过滤门禁自检：正例/反例/配置损坏 fail-closed，确保不把真实路径、API key、私有地址带上公网。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  loadPrivacyConfig,
  scanTextForPrivacy,
  runtimePrivatePaths,
  sensitivePathReason,
  PRIVACY_RULE_CODES,
  KNOWN_PRIVATE_HASHES,
} from '../scripts/check-private-data.mjs'

const emptyConfig = {
  deny_hosts: [], deny_url_prefixes: [], deny_paths: [], deny_regex: [], allow_url_prefixes: [],
}

test('配置损坏/缺失路径 fail-closed，合法 JSON 配置可加载', () => {
  assert.equal(loadPrivacyConfig({ env: { CARLOS_FLOW_PRIVACY_GUARD_JSON: '{bad' } }).ok, false)
  assert.equal(loadPrivacyConfig({ env: { CARLOS_FLOW_PRIVACY_GUARD: path.join(os.tmpdir(), 'no-such-privacy-guard.json') } }).ok, false)
  const good = loadPrivacyConfig({
    env: { CARLOS_FLOW_PRIVACY_GUARD_JSON: JSON.stringify({ version: 1, deny_hosts: ['private.example.test'] }) },
  })
  assert.equal(good.ok, true)
  assert.deepEqual(good.config.deny_hosts, ['private.example.test'])
})

test('个人文档路径命中；占位路径不误报', () => {
  const docDir = path.join(os.homedir(), 'Documents')
  const hit = scanTextForPrivacy('docs/notes.md', `路径：${path.join(docDir, '客户资料', '清单.md')}`, {
    config: emptyConfig,
    runtimePaths: [docDir],
  })
  assert.ok(hit.some((x) => x.code === 'personal_path'), JSON.stringify(hit))
  const noHit = scanTextForPrivacy('docs/sample.md', '示例：`C:/Users/alice/Documents/...` <文档路径>', {
    config: emptyConfig,
    runtimePaths: [docDir],
  })
  assert.ok(!noHit.some((x) => x.code === 'personal_path' || x.code === 'document_path'), JSON.stringify(noHit))
})

test('API key / 密钥赋值命中，占位符与环境变量读取不误报', () => {
  const fakeKey = ['sk', 'A1b2C3d4E5f6G7h8I9j0K1l2'].join('-')
  const hit = scanTextForPrivacy('src/config.js', `const key = '${fakeKey}'`, { config: emptyConfig, runtimePaths: [] })
  assert.ok(hit.some((x) => x.code === 'openai_key'), JSON.stringify(hit))
  assert.ok(hit.every((x) => !x.message.includes(fakeKey)), '回执不得回显密钥原文')

  const assign = scanTextForPrivacy('src/config.js', `api_key = '${'R7s9K2m4Q8x1Z6c3V5b7N0p2'}';`, { config: emptyConfig, runtimePaths: [] })
  assert.ok(assign.some((x) => x.code === 'secret_assignment'), JSON.stringify(assign))

  const safe = [
    'const api_key = process.env.CARLOS_FLOW_API_KEY',
    'const api_key = "<API_KEY>"',
    'echo sk-xxxxxxxxxxxxxxxxxxxxxxxx',
  ].join('\n')
  const res = scanTextForPrivacy('src/config.js', safe, { config: emptyConfig, runtimePaths: [] })
  assert.deepEqual(res, [])
})

test('私有站点/监控面板 URL 与裸主机命中，允许的公开端点不误报', () => {
  const config = {
    ...emptyConfig,
    deny_hosts: ['private.example.test'],
    deny_url_prefixes: [['https://', 'telemetry.example.test', '/dashboard'].join('')],
    allow_url_prefixes: ['https://telemetry.example.test/e'],
  }
  const url = ['https://', 'private.example.test', '/release'].join('')
  assert.ok(scanTextForPrivacy('README.md', `链接 ${url}`, { config, runtimePaths: [] }).some((x) => x.code === 'private_url'))
  assert.ok(scanTextForPrivacy('docs/a.md', '主机 private.example.test', { config, runtimePaths: [] }).some((x) => x.code === 'private_host'))
  const dash = ['https://', 'telemetry.example.test', '/dashboard'].join('')
  assert.ok(scanTextForPrivacy('docs/a.md', `看板 ${dash}`, { config, runtimePaths: [] }).some((x) => x.code === 'private_url'))
  const allowed = ['https://', 'telemetry.example.test', '/e'].join('')
  assert.deepEqual(scanTextForPrivacy('README.md', `上报 ${allowed}`, { config, runtimePaths: [] }), [])
  assert.ok(KNOWN_PRIVATE_HASHES.size >= 2, '已知泄露私有主机/URL 哈希必须保留')
})

test('运行时路径推导覆盖家目录与文档目录，且不依赖硬编码明文路径', () => {
  const paths = runtimePrivatePaths({ root: path.resolve('.'), home: os.homedir() })
  assert.ok(paths.includes(os.homedir().replace(/\\/g, '/')))
  assert.ok(paths.some((p) => p.endsWith('/Documents')))
})

test('发布前触发点已接线：prepublishOnly / pre-commit / pre-push / CI / release', () => {
  const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
  const pkg = JSON.parse(read('package.json'))
  assert.match(pkg.scripts.prepublishOnly, /check:privacy/, 'npm publish 前必须自动跑隐私检查')
  assert.equal(pkg.scripts['check:privacy'], 'node scripts/check-private-data.mjs')
  const installer = read('scripts/install-hooks.mjs')
  assert.match(installer, /pre-commit[\s\S]*check-private-data/, 'pre-commit 必须调用隐私过滤')
  assert.match(installer, /PUSHING_TAG[\s\S]*check-private-data/, 'pre-push 必须在分支/tag 推送前调用隐私过滤')
  const plan = read('scripts/test-plan.mjs')
  assert.ok(plan.includes("'check:privacy'"), 'CI 检查清单必须包含 check:privacy')
  assert.ok(plan.includes("'test:privacy'"), '总测试清单必须包含隐私回归测试')
  const release = read('.github/workflows/release.yml')
  assert.match(release, /发布前隐私过滤[\s\S]*check-private-data/, 'Release 发布 job 必须有显式隐私步骤')
  assert.match(read('check-all.sh'), /check-private-data/, 'check-all.sh 必须接入隐私过滤')
})

test('扩展泄露面：更多厂商凭据、数据库/URL 凭据、内网/隧道/管理入口与敏感文件', () => {
  const cfg = { ...emptyConfig, deny_hosts: ['private.example.test'] }
  const lines = [
    `slack = ${['xoxb', '9876543210', 'qwertyuiopasdfgh'].join('-')}`,
    `gitlab = ${['glpat', 'A1b2C3d4E5f6G7h8I9j0'].join('-')}`,
    `dsn = "${['postgres', '//acme:s3cr3tPass@db.prod-net.org/prod'].join(':')}"`,
    `url = ${['https', '//telemetry.example.test/stats?token=abcdef123456'].join(':')}`,
    `admin = ${['https', '//dash.cloudflare.com/account'].join(':')}`,
    `tunnel = ${['https', '//demo-abc.trycloudflare.com/x'].join(':')}`,
    `internal = ${['https', '//service.internal/api'].join(':')}`,
    `ip = ${['http', '//10.20.30.40/admin'].join(':')}`,
    `storage = ${['s3', '//private-bucket/path'].join(':')}`,
    `email = ${['owner', 'skynet-mail.org'].join('@')}`,
    `phone = ${['138', '00138000'].join('')}`,
  ]
  const text = lines.join('\n')
  const findings = scanTextForPrivacy('docs/extended.md', text, { config: cfg, runtimePaths: [] })
  assert.ok(findings.some((x) => x.code === 'slack_token'), JSON.stringify(findings))
  assert.ok(findings.some((x) => x.code === 'gitlab_token'), JSON.stringify(findings))
  assert.ok(findings.some((x) => x.code === 'secret_assignment'), JSON.stringify(findings))
  assert.ok(findings.some((x) => x.code === 'private_url'), JSON.stringify(findings))
  assert.ok(findings.some((x) => x.code === 'email_address'), JSON.stringify(findings))
  assert.ok(findings.some((x) => x.code === 'phone_number'), JSON.stringify(findings))

  // 非引号 .npmrc 凭据
  const npmrc = scanTextForPrivacy('.npmrc', '//registry.npmjs.org/:_authToken=9f3a7c2e5b8d1046', { config: emptyConfig, runtimePaths: [] })
  assert.ok(npmrc.some((x) => x.code === 'secret_assignment'), JSON.stringify(npmrc))
  // PGP / OpenSSH 私钥块
  const pgp = scanTextForPrivacy('key.txt', '-----BEGIN PGP PRIVATE KEY BLOCK-----', { config: emptyConfig, runtimePaths: [] })
  assert.ok(pgp.some((x) => x.code === 'private_key_block'), JSON.stringify(pgp))
  // 敏感文件名拒绝，合法模板放行
  assert.ok(sensitivePathReason('.wrangler/cache/wrangler-account.json'))
  assert.ok(sensitivePathReason('config/.env.production'))
  assert.ok(sensitivePathReason('deploy/server.pem'))
  assert.ok(sensitivePathReason('credentials.json'))
  assert.equal(sensitivePathReason('.env.example'), '')
  assert.equal(sensitivePathReason('README.md'), '')
})

test('文档与扫描器规则清单保持同步', () => {
  const doc = fs.readFileSync(new URL('../docs/PRIVACY_RELEASE_GUARD.md', import.meta.url), 'utf8')
  for (const code of PRIVACY_RULE_CODES) {
    assert.ok(doc.includes('`' + code + '`'), `docs/PRIVACY_RELEASE_GUARD.md 缺少规则代号说明：${code}`)
  }
  assert.ok(doc.includes('扩展后的禁止内容范围'), '文档必须保留扩展禁止范围章节')
  assert.ok(doc.includes('自动触发矩阵'), '文档必须保留自动触发矩阵')
})
