// B8/B9：发布工作流的预发布 dist-tag 与可选 OIDC 认证契约。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const workflow = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8')
const verifyScript = fs.readFileSync(path.join(root, 'scripts/verify-npm-publish.mjs'), 'utf8')

test('release 工作流默认 latest/token，并支持 next 预发布与 OIDC 认证', () => {
  assert.match(workflow, /npm_tag:/)
  assert.match(workflow, /options: \[latest, next\]/)
  assert.match(workflow, /publish_auth:/)
  assert.match(workflow, /options: \[token, oidc\]/)
  assert.match(workflow, /NPM_TAG: \$\{\{ inputs\.npm_tag \|\| 'latest' \}\}/)
  assert.match(workflow, /PUBLISH_AUTH: \$\{\{ inputs\.publish_auth \|\| 'token' \}\}/)
  assert.match(workflow, /npm publish --access public --provenance --tag "\$NPM_TAG"/)
  assert.match(workflow, /NPM_DIST_TAG="\$NPM_TAG" node scripts\/verify-npm-publish\.mjs/)
  assert.match(workflow, /case "\$NPM_TAG" in latest\|next\)/)
  assert.match(workflow, /prerelease: \$\{\{ inputs\.npm_tag == 'next' \}\}/)
  const privacyIdx = workflow.indexOf('node scripts/check-private-data.mjs')
  const publishIdx = workflow.indexOf('npm publish --access public --provenance')
  assert.ok(privacyIdx > 0 && publishIdx > privacyIdx, '隐私过滤必须在 npm publish 之前')
})

test('registry 核验按目标 dist-tag 检查本轮版本', () => {
  assert.match(verifyScript, /NPM_DIST_TAG/)
  assert.match(verifyScript, /dist-tags/)
  assert.match(verifyScript, /resolvedTag === version/)
})
