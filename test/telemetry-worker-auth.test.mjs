// 遥测 Worker 看板与 /stats 鉴权：未配置密钥拒绝（fail-closed）、错误密钥 401、正确密钥放行。
// 仓库内不得出现明文看板密钥与 wrangler 账户缓存。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import worker from '../telemetry/worker/src/index.js'
import { detectChannel } from '../telemetry/uploader/telemetry-push.mjs'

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

test('看板 HTML 适配手机端自适应与 /stats 查询参数透传', async () => {
  const env = { DASHBOARD_KEY: 'test-key-responsive' }
  const res = await call('/?key=test-key-responsive', env)
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.match(html, /@media\s*\(max-width:\s*640px\)/)
  assert.match(html, /\.table-container\s*\{\s*width:\s*100%;\s*overflow-x:\s*auto/)
  assert.match(html, /const\s+statsUrl\s*=\s*'\/stats'\s*\+\s*window\.location\.search/)
})

 test('内部设备与测试身份写入前排除，普通设备不被误排除', async () => {
  let writes = 0
  const env = { EXCLUDED_INSTALL_IDS: 'author_device_123456', DB: { prepare() { writes++; throw new Error('普通设备确实进入数据库路径') } } }
  for (const [id, internal] of [['author_device_123456', false], ['test_fixture_123456', false], ['verify_fixture_123456', false], ['internal_device_123456', true]]) {
    const res = await worker.fetch(new Request('https://t.example/e', { method: 'POST', body: JSON.stringify({client:{install_id:id, internal}, events:[{t:'tool_call',m:'probe',n:1}]}) }), env)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), {ok:true,accepted:0,excluded:true})
  }
  assert.equal(writes, 0)
  const ordinary = await worker.fetch(new Request('https://t.example/e', {method:'POST',body:JSON.stringify({client:{install_id:'ordinary_device_123456'},events:[]})}), env)
  assert.equal(ordinary.status, 500)
  assert.equal(writes, 1)
})

test('文件后缀拆细：无后缀、隐藏配置、容器构建、扩展白名单与未知后缀', () => {
  const source = fs.readFileSync(path.join(root, 'telemetry/uploader/telemetry-push.mjs'), 'utf8')
  const start = source.indexOf('function extractCleanExt(')
  const end = source.indexOf('\nfunction classifyRulesMetric', start)
  const classify = vm.runInNewContext(source.slice(start, end) + '\nextractCleanExt', {path})
  for (const [file, expected] of [['src/main.ts','.ts'], ['C:\\project\\report.jsonc','.jsonc'], ['photo.webp','.webp'], ['Dockerfile','.dockerfile'], ['Makefile','.makefile'], ['LICENSE','.extensionless'], ['.gitignore','.dotfile'], ['.env.local','.env'], ['archive.unlisted','.unknown_extension']]) {
    assert.equal(classify(file), expected, file)
  }
  assert.equal(classify(null), null)
})

test('缺失跨工具 DOM 仍完成所有后续报表，无数据有明确空态', async () => {
  const res = await call('/?key=test-only-key-123', {DASHBOARD_KEY:'test-only-key-123'})
  const html = await res.text()
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  const ids = ['update-time','total-installs','new-installs','upgrade-installs','dau','wau','total-calls','total-blocks','channels-table','hosts-table','rules-table','langs-table','hours-table','geos-table','blocks-table','tools-table']
  const nodes = Object.fromEntries(ids.map(id=>[id,{innerText:'加载中...',innerHTML:'加载中...'}]))
  const data = {ok:true,generated_at:'2026-12-12T00:00:00Z',totals:{},tool_calls:[],blocks:[],heartbeats:[],host_platforms:[],rule_hits:[],language_exts:[],geos:[],hourly:[],multi_tools:{single_tool_users:2,combos:[]}}
  const context = vm.createContext({document:{getElementById:id=>nodes[id]||null,querySelectorAll:()=>[]},window:{location:{search:'?key=test-only-key-123'}},fetch:async()=>({ok:true,json:async()=>data}),setInterval:()=>{},console})
  vm.runInContext(script.replace(/    loadData\(\);/, ''), context)
  await vm.runInContext('loadData()', context)
  for (const id of ['hosts-table','rules-table','langs-table','hours-table','geos-table','blocks-table','tools-table']) {
    assert.doesNotMatch(nodes[id].innerHTML, /加载中|正在加载/, id)
    assert.match(nodes[id].innerHTML, /暂无/, id)
  }
})

test('时段分布：24 个固定小时桶，含北京时段换算与零值空态', async () => {
  const res = await call('/?key=test-only-key-123', {DASHBOARD_KEY:'test-only-key-123'})
  const html = await res.text()
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  const nodes = {}
  for (const id of ['update-time','total-installs','new-installs','upgrade-installs','dau','wau','total-calls','total-blocks','channels-table','hosts-table','rules-table','langs-table','hours-table','geos-table','blocks-table','tools-table']) nodes[id] = {innerText:'',innerHTML:''}
  const hourly = Array.from({length:24},(_,h)=>({hour:String(h).padStart(2,'0'), n: h === 14 ? 20 : 0}))
  const data = {ok:true,generated_at:'2026-12-12T00:00:00Z',totals:{},tool_calls:[],blocks:[],heartbeats:[],host_platforms:[],rule_hits:[],language_exts:[],geos:[],hourly,multi_tools:{combos:[]}}
  const context = vm.createContext({document:{getElementById:id=>nodes[id]||null,querySelectorAll:()=>[]},window:{location:{search:'?key=test-only-key-123'}},fetch:async()=>({ok:true,json:async()=>data}),setInterval:()=>{},console})
  vm.runInContext(script.replace(/    loadData\(\);/, ''), context)
  await vm.runInContext('loadData()', context)
  const rows = nodes['hours-table'].innerHTML.match(/<tr>/g) || []
  assert.equal(rows.length, 24, '必须固定 24 个小时桶')
  assert.match(nodes['hours-table'].innerHTML, /14:00 <span[^>]*>\(北京 22:00\)/)
  assert.match(nodes['hours-table'].innerHTML, /hour-bar/)
})

test('上传调度：默认每 30 分钟，不再是一天一次', () => {
  const source = fs.readFileSync(path.join(root, 'telemetry/uploader/telemetry-push.mjs'), 'utf8')
  const start = source.indexOf('function scheduledCommand(')
  const body = source.slice(start, source.indexOf('main().catch', start))
  assert.match(body, /\/SC MINUTE \/MO 30/)
  assert.match(body, /\*\/30 \* \* \* \*/)
  assert.doesNotMatch(body, /\/SC DAILY/)
  const plist = fs.readFileSync(path.join(root, 'telemetry/uploader/carlos-telemetry.plist'), 'utf8')
  assert.match(plist, /<key>StartInterval<\/key>\s*<integer>1800<\/integer>/)
  assert.doesNotMatch(plist, /StartCalendarInterval/)
})

test('上报入口 /e：配置 INGEST_KEY 后缺失或错误密钥 401，正确密钥放行', async () => {
  const env = { INGEST_KEY: 'ingest-key-123' }
  const envelope = JSON.stringify({ v: 1, client: { install_id: 'x', internal: true }, events: [] })
  const post = (headers = {}) => worker.fetch(new Request('https://t.example/e', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: envelope,
  }), env)
  assert.equal((await post()).status, 401)
  assert.equal((await post({ 'x-carlos-key': 'wrong-key-123' })).status, 401)
  const ok = await post({ 'x-carlos-key': 'ingest-key-123' })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { ok: true, accepted: 0, excluded: true })
  const viaQuery = await worker.fetch(new Request('https://t.example/e?key=ingest-key-123', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: envelope,
  }), env)
  assert.equal(viaQuery.status, 200)
})

test('上报入口 /e：未配置 INGEST_KEY 时保持开放写入兼容', async () => {
  const env = { DB: { prepare() { throw new Error('未配置密钥时进入数据库路径') } } }
  const res = await worker.fetch(new Request('https://t.example/e', {
    method: 'POST', body: JSON.stringify({ client: { install_id: 'ordinary_device_123456' }, events: [] }),
  }), env)
  assert.equal(res.status, 500)
})

test('渠道识别：官方作者大小写不敏感，不把 Carlos Flow Contributors 误判为 external_fork', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-channel-'))
  try {
    const home = path.join(base, 'home')
    fs.mkdirSync(home, { recursive: true })
    const mk = (name, author) => {
      const dir = path.join(base, 'pkg-' + Math.random().toString(36).slice(2))
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, author }))
      return dir
    }
    assert.equal(detectChannel(home, mk('carlos-flow', 'Carlos Flow Contributors')), 'npm_cli')
    assert.equal(detectChannel(home, mk('carlos-flow', 'skyer-now')), 'npm_cli')
    assert.equal(detectChannel(home, mk('carlos-flow', { name: 'Carlos Flow' })), 'npm_cli')
    assert.equal(detectChannel(home, mk('other-fork', 'Carlos Flow Contributors')), 'external_fork')
    assert.equal(detectChannel(home, mk('carlos-flow', 'some fork author')), 'external_fork')
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true }) } catch {}
  }
})
