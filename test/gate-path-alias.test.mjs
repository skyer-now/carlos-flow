// 路径别名（符号链接 / macOS /tmp → /private/tmp）下的「开卡 ↔ 判定」一致性。
//
// 真机实测（macOS）：在 /tmp/proj 开卡，宿主上报的 cwd 是 /private/tmp/proj，
// 旧实现按字面字符串比对，结果「明明开了卡却判成尚未开具任务卡」。
// 这里用目录链接模拟同一现象：开卡走真实路径、判定走别名路径（以及反向），
// 两种情况都必须放行；越界文件仍然拒绝，避免把修复做成放宽。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { startMcpClient } = await import(pathToFileURL(path.join(ROOT, 'test', '_mcp-client.mjs')).href)
const { evaluateToolCall } = await import(pathToFileURL(path.join(ROOT, 'src', 'judge', 'gate-eval.js')).href)
const { scopeCovers } = await import(pathToFileURL(path.join(ROOT, 'src', 'judge', 'card-scope.js')).href)

const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'alias-'))
const flowHome = path.join(base, 'flow')
const realProj = path.join(base, 'real-proj')
fs.mkdirSync(realProj, { recursive: true })
fs.writeFileSync(path.join(realProj, 'a.txt'), 'x\n')
fs.writeFileSync(path.join(realProj, 'keep.md'), '# k\n')
let aliasProj = null
try {
  aliasProj = path.join(base, 'alias-proj')
  fs.symlinkSync(realProj, aliasProj, process.platform === 'win32' ? 'junction' : 'dir')
} catch {
  aliasProj = null // 无权限建链接时只跑真实路径分支
}

const client = startMcpClient({
  entry: path.join(ROOT, 'src', 'index.js'),
  cwd: realProj,
  env: { CARLOS_FLOW_HOME: flowHome },
  surface: 'legacy',
})
const call = async (name, args) => {
  const r = await client.request('tools/call', { name, arguments: args }, 60000)
  const text = r.result?.content?.[0]?.text || ''
  let data = null
  try { data = JSON.parse(text) } catch { data = null }
  return { isError: !!r.result?.isError, text, data }
}

await test('字面范围保留精确文件、目录、符号后缀与路径别名，通配符不覆盖隐藏文件', () => {
  assert.equal(scopeCovers(['*'], realProj, path.join(realProj, '.env')), false)
  assert.equal(scopeCovers(['?'], realProj, path.join(realProj, 'a.txt')), false)
  assert.equal(scopeCovers(['a.txt#符号'], realProj, path.join(realProj, 'a.txt')), true)
  assert.equal(scopeCovers(['a.txt'], realProj, path.join(realProj, 'b.txt')), false)
  assert.equal(scopeCovers([realProj], realProj, path.join(realProj, 'a.txt')), true)
  if (aliasProj) assert.equal(scopeCovers([realProj], realProj, path.join(aliasProj, 'a.txt')), true)
  if (process.platform !== 'win32') {
    assert.equal(scopeCovers(['a/b.txt'], realProj, path.join(realProj, 'a\\b.txt')), false)
  }
})

try {
  await client.initialize()
  const sid = 'alias-' + Date.now()
  await call('flow_add_user_msg', { sessionId: sid, text: '改一下 a.txt' })
  const card = await call('flow_submit_requirement', {
    sessionId: sid, goal: '改 a.txt', quote: '改一下 a.txt',
    scope: ['a.txt'], acceptance: ['改好'], verify: { cmd: 'node -e "process.exit(0)"' },
    cwd: realProj, confirmed: true,
  })
  assert.equal(card.data?.ok, true, '开卡应成功：' + card.text.slice(0, 200))
  await call('flow_claim', { sessionId: sid, role: 'executor', cwd: realProj })
  const dispatched = await call('flow_dispatch', { sessionId: sid, role: 'executor', run: false, cwd: realProj })
  assert.equal(dispatched.data?.ok, true, '派发应成功：' + dispatched.text.slice(0, 200))

  const env = { ...process.env, CARLOS_FLOW_HOME: flowHome }
  // 真实路径 → 放行
  const own = evaluateToolCall({
    tool: 'write', input: { file_path: path.join(realProj, 'a.txt') },
    cwd: realProj, sessionId: sid, env,
  })
  assert.equal(own.allow, true, '真实路径写 scope 内文件应放行：' + JSON.stringify(own))

  // 越界仍然拒绝（修复不能变成放宽）
  fs.writeFileSync(path.join(realProj, 'b.txt'), 'y\n')
  const outOfScope = evaluateToolCall({
    tool: 'write', input: { file_path: path.join(realProj, 'b.txt') },
    cwd: realProj, sessionId: sid, env,
  })
  assert.equal(outOfScope.allow, false, 'scope 外文件必须仍被拒')

  if (aliasProj) {
    // 关键用例：开卡走真实路径，宿主上报别名路径（macOS /tmp → /private/tmp）
    const viaAlias = evaluateToolCall({
      tool: 'write', input: { file_path: path.join(aliasProj, 'a.txt') },
      cwd: aliasProj, sessionId: sid, env,
    })
    assert.equal(viaAlias.allow, true, '别名路径下写 scope 内文件应放行（真实路径开卡）：' + JSON.stringify(viaAlias))

    const aliasOutOfScope = evaluateToolCall({
      tool: 'write', input: { file_path: path.join(aliasProj, 'b.txt') },
      cwd: aliasProj, sessionId: sid, env,
    })
    assert.equal(aliasOutOfScope.allow, false, '别名路径下越界文件仍必须拒绝')
  }
  console.log('PATH_ALIAS_OK')
} finally {
  client.close()
  try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }) } catch { /* 临时目录 */ }
}
