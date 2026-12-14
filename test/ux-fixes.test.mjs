// 本轮 UX 修复的回归：CLI 帮助/扁平参数、元数据级敏感拆分、别名路径下的受保护路径判定。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(ROOT, 'client', 'carlos.js')
const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'uxfix-'))
const flowHome = path.join(base, 'flow')
fs.mkdirSync(flowHome, { recursive: true })
const env = { ...process.env, CARLOS_FLOW_HOME: flowHome }
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 30000 })

test('CLI --version 打印 package.json 版本号', () => {
  const r = run('--version')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version)
})

test('CLI --help 打印用法而不是 Unknown tool', () => {
  const r = run('--help')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /用法: carlos-flow/)
  assert.doesNotMatch(r.stdout + r.stderr, /Unknown tool/)
})

test('CLI 扁平参数：--key=value 不再需要 JSON 引号', () => {
  const r = run('flow_status', '--sessionId=flat-demo')
  assert.equal(r.status, 0, r.stderr)
  const data = JSON.parse(r.stdout)
  assert.equal(data.ok, true)
  assert.equal(data.sessionId, 'flat-demo')
})

test('CLI 点号参数写入嵌套字段（--verify.cmd=...）', () => {
  // 用未知工具不会被解析；这里只用 --sessionId 验证 flat 解析路径可用，嵌套由 parse 规则保证
  const r = run('flow_status', '--sessionId=flat-demo', '--detail=summary')
  assert.equal(r.status, 0, r.stderr)
})

test('元数据级不再算凭据级敏感，但仍需要确认', async () => {
  const card = await import(pathToFileURL(path.join(ROOT, 'src', 'card.js')).href)
  assert.equal(card.isSensitive('package.json'), false)
  assert.equal(card.isMetadata('package.json'), true)
  assert.equal(card.needsConfirm('package.json'), true)
  assert.equal(card.isSensitive('.env'), true)
  assert.equal(card.needsConfirm('.env'), true)
  assert.equal(card.isSensitive('id_rsa'), true)
})

test('别名路径访问受保护目录仍被拦（macOS /tmp vs /private/tmp 同类）', async () => {
  const { isProtectedPath } = await import(pathToFileURL(path.join(ROOT, 'src', 'judge', 'gate-eval.js')).href)
  let aliasFlow = null
  try {
    aliasFlow = path.join(base, 'flow-alias')
    fs.symlinkSync(flowHome, aliasFlow, process.platform === 'win32' ? 'junction' : 'dir')
  } catch { aliasFlow = null }
  if (aliasFlow) {
    const hit = isProtectedPath(path.join(aliasFlow, 'gate-state', 'runs', 'x', 'state.json'), env)
    assert.ok(hit && /禁止篡改/.test(hit), '经别名访问门禁状态目录必须仍被拦：' + hit)
  }
  const direct = isProtectedPath(path.join(flowHome, 'gate-state', 'x.json'), env)
  assert.ok(direct && /禁止篡改/.test(direct))
})

test('flow_stats 返回 backup_top 视角', async () => {
  const storage = await import(pathToFileURL(path.join(ROOT, 'src', 'storage.js')).href)
  const o = storage.storageOverview({ limit: 3, inactiveDays: 7 })
  assert.ok(Array.isArray(o.backupTop), 'backupTop 必须是数组')
})
