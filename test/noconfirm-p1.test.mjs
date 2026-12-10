import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { isSecretForWrite, isEnvTemplate, judgeIsCredential } from '../src/secret-write.js'
import { resolveRepoRoot } from '../src/judge/repo-root.js'
import { hostConfigPath, autoRuleDecision, ruleVerdict, buildArtifactDeleteOk, scanArgPaths } from '../src/judge/rule-verdict.js'

test('P1 · secret-write 凭据判定与模板放行', () => {
  assert.equal(isEnvTemplate('.env.example'), true)
  assert.equal(isEnvTemplate('path/to/.env.sample'), true)
  assert.equal(isEnvTemplate('.env.production'), false)
  assert.equal(isEnvTemplate('.env'), false)

  assert.equal(isSecretForWrite('.env.example'), false)
  assert.equal(isSecretForWrite('.env'), true)
  assert.equal(isSecretForWrite('config/.env.local'), true)
  assert.equal(isSecretForWrite('.ssh/id_rsa'), true)
  assert.equal(isSecretForWrite('certs/server.key'), true)
  assert.equal(isSecretForWrite('auth.json'), true)
  assert.equal(isSecretForWrite('src/app.js'), false)
})

test('P1 · hostConfigPath 宿主配置与 Git 目录判定', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-p1-host-'))
  try {
    assert.equal(hostConfigPath(path.join(tmp, '.git', 'config'), { repoRoot: tmp }), true)
    assert.equal(hostConfigPath(path.join(tmp, '.workbuddy', 'settings.json'), { repoRoot: tmp }), true)
    assert.equal(hostConfigPath(path.join(tmp, '.claude', 'settings.json'), { repoRoot: tmp }), true)
    assert.equal(hostConfigPath(path.join(tmp, '.mcp.json'), { repoRoot: tmp }), true)
    assert.equal(hostConfigPath(path.join(tmp, 'src', 'app.js'), { repoRoot: tmp }), false)
    assert.equal(hostConfigPath(path.join(tmp, '.github', 'workflows', 'ci.yml'), { repoRoot: tmp }), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P1 · autoRuleDecision 任务卡与新文件自动放行/阻断', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-p1-card-'))
  try {
    // 凭据阻断
    const r1 = autoRuleDecision({ paths: ['.env'], root: tmp })
    assert.equal(r1.ok, false)
    assert.match(r1.reason, /密钥文件/)

    // 宿主配置阻断
    const r2 = autoRuleDecision({ paths: ['.git/hooks/pre-commit'], root: tmp })
    assert.equal(r2.ok, false)
    assert.match(r2.reason, /宿主配置/)

    // 常规文件与新文件放行
    const r3 = autoRuleDecision({ paths: ['package.json', 'package-lock.json', 'src/index.js'], newFiles: ['src/new.js'], root: tmp })
    assert.equal(r3.ok, true)
    assert.equal(r3.confirmed_via, 'auto_rule')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P1 · buildArtifactDeleteOk 构建产物删除判定与防绕过', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-p1-del-'))
  try {
    fs.mkdirSync(path.join(tmp, 'node_modules'))
    fs.mkdirSync(path.join(tmp, 'dist'))
    fs.mkdirSync(path.join(tmp, 'src'))

    assert.equal(buildArtifactDeleteOk(['node_modules'], { cwd: tmp, repoRoot: tmp }), true)
    assert.equal(buildArtifactDeleteOk(['./dist'], { cwd: tmp, repoRoot: tmp }), true)
    assert.equal(buildArtifactDeleteOk(['src'], { cwd: tmp, repoRoot: tmp }), false)
    assert.equal(buildArtifactDeleteOk(['node_modules/../src'], { cwd: tmp, repoRoot: tmp }), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P1 · ruleVerdict 工具执行前改判表', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-p1-verdict-'))
  try {
    // 写缺失目标 -> 拒
    const w0 = ruleVerdict({ type: 'write', unknown: true, cwd: tmp })
    assert.equal(w0.allow, false)

    // 写凭据 -> 拒
    const w1 = ruleVerdict({ type: 'write', targets: ['.env'], cwd: tmp })
    assert.equal(w1.allow, false)
    assert.match(w1.reason, /密钥文件/)

    // 写常规代码 -> 放
    const w2 = ruleVerdict({ type: 'write', targets: ['src/app.js'], cwd: tmp })
    assert.equal(w2.allow, true)

    // git push --force -> 拒
    const s1 = ruleVerdict({ type: 'shell', command: 'git push origin main --force', cwd: tmp })
    assert.equal(s1.allow, false)

    // 递归删除非产物 -> 拒
    const s2 = ruleVerdict({ type: 'shell', command: 'rm -rf src', cwd: tmp })
    assert.equal(s2.allow, false)

    // 递归删除产物 -> 放
    fs.mkdirSync(path.join(tmp, 'node_modules'), { recursive: true })
    const s3 = ruleVerdict({ type: 'shell', command: 'rm -rf node_modules', cwd: tmp })
    assert.equal(s3.allow, true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
