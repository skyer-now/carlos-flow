// B10：权威 PASS 后的任务手册确定性导出（不调用模型、不采集、脱敏、累计去重、落 FLOW_HOME）。
import './_isolate-home.mjs' // 必须是第一个 import：测试永不写真实 ~/.carlos-flow
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { exportTaskHandbook, TASK_HANDBOOK_SCHEMA_VERSION } from '../src/task-handbook.js'
import { isAuthoritativePassState } from '../src/acceptance-map.js'
import { TOOLS as HANDBOOK_TOOLS } from '../src/handlers/task-handbook.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-handbook-'))
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} })

function git(cwd, ...args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
}

function makeRepo() {
  const cwd = path.join(tmp, 'repo-' + Math.random().toString(16).slice(2))
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true })
  git(cwd, 'init', '-q')
  git(cwd, 'config', 'user.email', 't@example.test')
  git(cwd, 'config', 'user.name', 'tester')
  fs.writeFileSync(path.join(cwd, 'src/a.js'), 'export const a = 1\n')
  fs.writeFileSync(path.join(cwd, 'docs/guide.md'), '# guide\n')
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', 'baseline')
  const head = git(cwd, 'rev-parse', 'HEAD').stdout.trim()
  return { cwd, head }
}

function passState(cwd, overrides = {}) {
  const now = Date.now()
  const cmd = 'node -e "process.exit(0)"'
  const hash = 'a'.repeat(64)
  const state = {
    card_ts: now - 1000,
    completed_ok: true,
    verdict: 'PASS',
    verdict_role: 'auditor',
    dispatch_count: 1,
    card: {
      goal: '实现任务手册 token=sk-' + 'b'.repeat(32),
      quote: '请导出任务手册 ghp_' + 'c'.repeat(30),
      scope: ['src/a.js', 'docs/guide.md', '.github/notes.md'],
      new_files: ['docs/new.md'],
      acceptance: ['真实测试通过'],
      verify: { cmd },
      env: { project: cwd },
    },
    last_verify: { ok: true, card_ts: now - 1000, cmd, exitCode: 0, output_hash: hash, ts: new Date(now - 500).toISOString() },
    last_falsify: {
      verdict: 'meaningful',
      cmd,
      before: { ok: false, exitCode: 1 },
      after: { ok: true, exitCode: 0, hash },
      restore: { ok: true, checked: 2 },
      ts: new Date(now - 100).toISOString(),
    },
    audit_axes: {
      standards: { card_ts: now - 1000, verdict: 'PASS', evidence: '标准复核证据' },
      spec: { card_ts: now - 1000, verdict: 'PASS', evidence: '验收复核证据' },
    },
    ...overrides,
  }
  return state
}

test('导出权威 PASS 手册：落 FLOW_HOME、脱敏、角色/提交/退出码齐备且不写项目根', () => {
  const { cwd, head } = makeRepo()
  const flowHome = path.join(tmp, 'flow-home-1')
  const state = passState(cwd)
  assert.equal(isAuthoritativePassState(state), true, '夹具必须是权威 PASS')
  const res = exportTaskHandbook(state, { flowHome, sessionId: 'sid-handbook-1', cwd })
  assert.equal(res.ok, true, res.reason)
  assert.equal(res.sequence, 1)
  assert.equal(res.schema_version, TASK_HANDBOOK_SCHEMA_VERSION)
  assert.ok(res.path.startsWith(path.join(flowHome, 'task-handbooks') + path.sep), res.path)
  assert.equal(fs.existsSync(path.join(cwd, 'carlos-handbook')), false)
  const text = fs.readFileSync(res.path, 'utf8')
  assert.match(text, /schema_version=1/)
  assert.match(text, /## 条目 #1/)
  assert.match(text, new RegExp(`基线提交\\*\\*：${head}`))
  assert.match(text, /退出码\*\*：0/)
  assert.match(text, /改动前退出码\*\*：1/)
  assert.match(text, /还原核对\*\*：通过/)
  assert.match(text, /`src\/a\.js` — 角色：code/)
  assert.match(text, /`docs\/guide\.md` — 角色：doc/)
  assert.match(text, /`docs\/new\.md` — 角色：doc（获授权新建）/)
  assert.match(text, /`\.github\/notes\.md` — 角色：config/)
  assert.ok(!text.includes('sk-' + 'b'.repeat(32)), 'goal 中的密钥必须脱敏')
  assert.ok(!text.includes('ghp_' + 'c'.repeat(30)), 'quote 中的密钥必须脱敏')
  assert.match(text, /<REDACTED|REDACTED|已脱敏|\[.*\]/i)
})

test('重复导出按指纹幂等；证据变化后追加编号条目，累计文件去重且历史保留', () => {
  const { cwd } = makeRepo()
  const flowHome = path.join(tmp, 'flow-home-2')
  const state = passState(cwd)
  const a = exportTaskHandbook(state, { flowHome, sessionId: 'sid-handbook-2', cwd })
  assert.equal(a.ok, true, a.reason)
  const bodyA = fs.readFileSync(a.path, 'utf8')
  const again = exportTaskHandbook(structuredClone(state), { flowHome, sessionId: 'sid-handbook-2', cwd })
  assert.equal(again.ok, true, again.reason)
  assert.equal(again.unchanged, true)
  assert.equal(again.sequence, 1)
  assert.equal(fs.readFileSync(a.path, 'utf8'), bodyA, '相同证据不得重写正文')

  const changed = passState(cwd)
  changed.last_verify.exitCode = 0
  changed.last_verify.output_hash = 'd'.repeat(64)
  changed.last_verify.ts = new Date().toISOString()
  changed.last_falsify.after.hash = 'd'.repeat(64)
  const b = exportTaskHandbook(changed, { flowHome, sessionId: 'sid-handbook-2', cwd })
  assert.equal(b.ok, true, b.reason)
  assert.equal(b.unchanged, false)
  assert.equal(b.sequence, 2)
  assert.deepEqual(b.new_files, [], '文件未变化时累计 diff 不再重复列出')
  const bodyB = fs.readFileSync(b.path, 'utf8')
  assert.ok(bodyB.startsWith(bodyA), '必须增量追加而不是覆盖历史')
  assert.match(bodyB, /## 条目 #2/)
  assert.match(bodyB, /本次新增于手册的文件\*\*：无/)
  assert.deepEqual(b.path, a.path)
})

test('新增文件在下一条目累计列出；.git 目录段拒绝，.github 不误伤', () => {
  const { cwd } = makeRepo()
  const flowHome = path.join(tmp, 'flow-home-3')
  const s1 = passState(cwd)
  const r1 = exportTaskHandbook(s1, { flowHome, sessionId: 'sid-handbook-3', cwd })
  assert.equal(r1.ok, true, r1.reason)
  const s2 = passState(cwd)
  s2.card.new_files = ['docs/new.md', 'src/b.js']
  s2.card.scope = [...s2.card.scope, 'src/b.js']
  const r2 = exportTaskHandbook(s2, { flowHome, sessionId: 'sid-handbook-3', cwd })
  assert.equal(r2.ok, true, r2.reason)
  assert.deepEqual(r2.new_files, ['src/b.js'])
  assert.match(fs.readFileSync(r2.path, 'utf8'), /本次新增于手册的文件\*\*：`src\/b\.js`/)

  const bad = passState(cwd)
  bad.card.scope = ['.git/config']
  const rb = exportTaskHandbook(bad, { flowHome, sessionId: 'sid-handbook-bad', cwd })
  assert.equal(rb.ok, false)
  assert.match(rb.reason, /\.git/)

  const hidden = passState(cwd)
  hidden.card.scope = ['.github/notes.md']
  hidden.card.new_files = []
  const rg = exportTaskHandbook(hidden, { flowHome, sessionId: 'sid-handbook-github', cwd })
  assert.equal(rg.ok, true, rg.reason)
})

test('非权威 PASS、过期或缺少真实 sessionId 拒绝导出；工具入口同样拒绝', async () => {
  const { cwd } = makeRepo()
  const flowHome = path.join(tmp, 'flow-home-4')
  const notPass = passState(cwd, { verdict: 'WARN' })
  assert.equal(exportTaskHandbook(notPass, { flowHome, sessionId: 'sid-1', cwd }).ok, false)
  const stale = passState(cwd)
  stale.card_ts = Date.now() - 5 * 60 * 60 * 1000
  assert.equal(exportTaskHandbook(stale, { flowHome, sessionId: 'sid-2', cwd }).ok, false)
  assert.equal(exportTaskHandbook(passState(cwd), { flowHome, sessionId: 'unknown', cwd }).ok, false)
  const tool = HANDBOOK_TOOLS.find((t) => t.name === 'flow_task_handbook')
  assert.ok(tool)
  const res = await tool.handler({ sessionId: 'unknown' })
  assert.equal(res.isError, true)
})
