// scripts/presubmit-workbuddy.mjs — WorkBuddy 插件包结构与契约严格预检
//
// 预检项（v3.7.25-wb.2 扩充，任何一项失败都判不可提交）：
//  1. .codebuddy-plugin/plugin.json、.mcp.json、hooks/hooks.json、marketplace.json 必须存在且可解析
//  2. 必须是带点的 .mcp.json；出现裸 mcp.json 直接失败（实测会导致加载 0 个 server）
//  3. 清单里的路径占位符只允许 ${CODEBUDDY_PLUGIN_ROOT}；其它 ${...} 变量一律判非法
//  4. hooks / mcp 声明的入口文件必须真实存在
//  5. hooks 必须覆盖 PreToolUse（含 MCP 门面名前缀）+ UserPromptSubmit + Stop，
//     且 matcher 能匹配到 canonical 工具名（Write/Edit/Bash/PowerShell/carlos_task/mcp__*__carlos_task）
//  5b. 每条 command 钩子必须声明 1~300 秒的数值 timeout（宿主默认 60s，卡死钩子会拖住工具调用；缺 type 字段不能绕过）
//  5c. 每个事件注册的钩子必须真的指向 hook.mjs（防 Stop / UserPromptSubmit 被改成 echo 后静默失效），且事件与 hooks 必须是数组
//  6. 版本号三处一致：package.json、.codebuddy-plugin/plugin.json、marketplace.json
//  7. 开发机绝对路径硬编码扫描（盘符 + Users/AppData、POSIX 家目录、UNC、本机项目根）
//  8. 私有/本地依赖扫描（file:/link:/workspace: 等无法分发的依赖）
//  9. 包内严禁 *.test.*、ghost.json、main.js、ui/、client/、bridge/、plugins/ 等 Cindy 专属物
// 10. 包内不含 __CINDY_NODE__ 宿主私有接口依赖
import fs from 'node:fs'
import path from 'node:path'

const ALLOWED_VAR = 'CODEBUDDY_PLUGIN_ROOT'
/** 钩子超时允许区间（秒）：与 hooks.json 的 timeout 字段同口径，测试从这里取值避免两处硬编码。 */
export const HOOK_TIMEOUT_MIN = 1
export const HOOK_TIMEOUT_MAX = 300
const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.json', '.md', '.txt', '.yml', '.yaml', '.html', '.css'])

// 开发机绝对路径：只拦“真实机器/真实用户”的形态，放过文档里的 C:/xxx、C:\Users\... 占位符。
// UNC 规则跳过“\server\share”这类文档占位符（真实机器多数带域名或具体共享名）。
const UNC_PLACEHOLDER_HOSTS = new Set(['server', 'host', 'example', 'myhost', 'share', 'fileserver'])
const UNC_RE = /\\\\([A-Za-z0-9._-]+)\\([A-Za-z0-9$._-]+)/g
const ABSOLUTE_PATH_RULES = [
  { name: 'windows-profile', re: /[A-Za-z]:[\\/]Users[\\/](?!\.\.\.)[^\\/\s"']+/i },
  { name: 'windows-appdata', re: /[A-Za-z]:[\\/](?:Users[\\/][^\\/\s"']+[\\/])?AppData[\\/]/i },
  { name: 'posix-home', re: /\/(?:Users|home)\/(?!\.\.\.)[A-Za-z0-9._-]+\// },
  { name: 'dev-root', re: /[A-Za-z]:[\\/](?:cindy|publish-output|task-worktrees|dev|projects|workspace)[\\/]/i },
]

// 需要扫描文本内容的扩展名；二进制跳过
function isTextFile(name) {
  return TEXT_EXT.has(path.extname(name).toLowerCase())
}

function walk(root) {
  const out = []
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) stack.push(full)
      else if (e.isFile()) out.push(full)
    }
  }
  return out
}

/**
 * 逐项预检，返回 [{ name, ok, detail }]；不抛错，便于单测逐条断言。
 */
export function runPresubmitChecks(pluginDir) {
  const root = path.resolve(pluginDir)
  const checks = []
  const add = (name, ok, detail = '') => checks.push({ name, ok, detail })
  const fail = (name, detail) => add(name, false, detail)

  if (!fs.existsSync(root)) {
    fail('root-exists', `目标插件目录不存在: ${root}`)
    return checks
  }

  // ---- 1. 清单文件存在且可解析 ----
  const pluginJsonPath = path.join(root, '.codebuddy-plugin', 'plugin.json')
  const dotMcpPath = path.join(root, '.mcp.json')
  const hooksPath = path.join(root, 'hooks', 'hooks.json')
  const marketPath = path.join(root, 'marketplace.json')
  const pkgPath = path.join(root, 'package.json')

  const readJson = (p, name) => {
    if (!fs.existsSync(p)) { fail(name, `缺少 ${path.relative(root, p)}`); return null }
    try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch (e) { fail(name, `${path.relative(root, p)} 不是合法 JSON: ${e.message}`); return null }
  }

  const pluginJson = readJson(pluginJsonPath, 'plugin-json')
  const mcpConfig = readJson(dotMcpPath, 'mcp-json')
  const hooksConfig = readJson(hooksPath, 'hooks-json')
  const market = readJson(marketPath, 'marketplace-json')
  const pkg = readJson(pkgPath, 'package-json')
  if (pluginJson) add('plugin-json', true)
  if (mcpConfig) add('mcp-json', true)
  if (hooksConfig) add('hooks-json', true)
  if (market) add('marketplace-json', true)
  if (pkg) add('package-json', true)

  // ---- 2. 必须是带点的 .mcp.json ----
  const bareMcp = path.join(root, 'mcp.json')
  add('dot-mcp-only', !fs.existsSync(bareMcp),
    fs.existsSync(bareMcp) ? '严禁使用不带点的 mcp.json（实测导致 WorkBuddy 加载 0 个 server）' : '')

  // ---- 3. 占位符只允许 ${CODEBUDDY_PLUGIN_ROOT} ----
  const badVars = []
  for (const file of [dotMcpPath, hooksPath]) {
    if (!fs.existsSync(file)) continue
    const text = fs.readFileSync(file, 'utf8')
    for (const m of text.matchAll(/\$\{([^}]+)\}/g)) {
      if (m[1] !== ALLOWED_VAR) badVars.push(`${path.relative(root, file)}: \${${m[1]}}`)
    }
  }
  add('env-placeholders', badVars.length === 0,
    badVars.length ? `只允许 \${${ALLOWED_VAR}}，发现非法变量: ${badVars.join(', ')}` : '')

  // ---- 4. 入口文件真实存在 ----
  const serverArgs = mcpConfig?.mcpServers?.['carlos-flow']?.args || []
  const entryArg = serverArgs.find((a) => String(a).includes('src/index.js'))
  if (!entryArg) fail('mcp-entry-declared', '.mcp.json 未正确声明 src/index.js 入口')
  else {
    const realEntry = path.join(root, 'src', 'index.js')
    add('mcp-entry-exists', fs.existsSync(realEntry), fs.existsSync(realEntry) ? '' : `入口文件不存在: ${realEntry}`)
  }

  const hookCommand = hooksConfig?.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command || ''
  const hookDeclared = String(hookCommand).includes('hook.mjs')
  add('hook-entry-declared', hookDeclared, hookDeclared ? '' : 'hooks.json 未正确声明 hook.mjs 入口')
  if (hookDeclared) {
    const realHook = path.join(root, 'adapters', 'workbuddy', 'hook.mjs')
    add('hook-entry-exists', fs.existsSync(realHook), fs.existsSync(realHook) ? '' : `Hook 入口文件不存在: ${realHook}`)
  }

  // ---- 5. 事件覆盖 + matcher 覆盖 ----
  const hooks = hooksConfig?.hooks || {}
  for (const evt of ['PreToolUse', 'UserPromptSubmit', 'Stop']) {
    add(`event-${evt}`, Array.isArray(hooks[evt]) && hooks[evt].length > 0, `hooks.json 缺少 ${evt} 事件注册`)
  }
  const matcher = String(hooks?.PreToolUse?.[0]?.matcher || '')
  const requiredToolNames = [
    'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'ApplyPatch', 'Bash', 'PowerShell',
    'carlos_task', 'carlos_verify', 'carlos_review', 'carlos_manage',
    'mcp__carlos-flow__carlos_task', 'mcp__carlos-flow__carlos_verify',
  ]
  let matchOk = false
  let matchDetail = ''
  try {
    const re = new RegExp(matcher)
    const missing = requiredToolNames.filter((n) => !re.test(n))
    matchOk = matcher.trim() !== '' && missing.length === 0
    matchDetail = matchOk ? '' : `matcher 未覆盖: ${missing.join(', ')}`
  } catch (e) {
    matchDetail = `matcher 不是合法正则: ${e.message}`
  }
  add('matcher-coverage', matchOk, matchDetail)

  // ---- 5b. 每条 command 钩子必须带数值 timeout ----
  // 宿主默许的钩子超时很长（观测为 60000ms），一个卡死的 hook 会拖住整轮工具调用；
  // WorkBuddy 内置插件均显式声明 timeout，这里按同一约定强制要求。
  // 判据取“type=command 或带 command 字段”的**并集**，只收紧不放宽：
  //   · 删掉 type 不能绕过（仍按 command 字段检查）
  //   · 声明了 type=command 却把 command 删了也不能绕过（仍按命令钩子检查）
  const timeoutProblems = []
  const structureProblems = []
  for (const [evt, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) { structureProblems.push(`${evt} 不是数组`); continue }
    entries.forEach((entry, i) => {
      const list = entry?.hooks
      if (!Array.isArray(list)) { structureProblems.push(`${evt}[${i}].hooks 不是数组`); return }
      for (const h of list) {
        const hasCommand = typeof h?.command === 'string' && h.command.trim() !== ''
        const isCommandHook = h?.type === 'command' || hasCommand
        if (!isCommandHook) continue
        const t = h?.timeout
        if (typeof t !== 'number' || !Number.isFinite(t) || t < HOOK_TIMEOUT_MIN || t > HOOK_TIMEOUT_MAX) {
          timeoutProblems.push(`${evt}[${i}] timeout=${JSON.stringify(t)}`)
        }
      }
    })
  }
  add('hook-timeouts', timeoutProblems.length === 0,
    timeoutProblems.length
      ? `钩子必须声明 ${HOOK_TIMEOUT_MIN}~${HOOK_TIMEOUT_MAX} 秒的数值 timeout（缺 type 或缺 command 都不能绕过）: ${timeoutProblems.join(', ')}`
      : '')
  add('hooks-structure', structureProblems.length === 0,
    structureProblems.length ? `hooks.json 结构非法: ${structureProblems.join(', ')}` : '')

  // ---- 5c. 每个事件注册的钩子必须真的指向 hook.mjs ----
  // hook-entry-declared 只看 PreToolUse[0]；Stop / UserPromptSubmit 的 command 被换成 `echo ok`
  // 或删掉，都会让对应的门禁静默失效，所以逐个事件逐个钩子核对入口文件。
  const badCommands = []
  for (const [evt, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue
    entries.forEach((entry, i) => {
      const list = entry?.hooks
      if (!Array.isArray(list)) return
      if (list.length === 0) badCommands.push(`${evt}[${i}] 空钩子列表`)
      list.forEach((h, j) => {
        const cmd = typeof h?.command === 'string' ? h.command : ''
        if (cmd.trim() === '') badCommands.push(`${evt}[${i}].hooks[${j}] 缺 command`)
        else if (!cmd.includes('hook.mjs')) badCommands.push(`${evt}[${i}].hooks[${j}] 未指向 hook.mjs: ${cmd.slice(0, 40)}`)
      })
    })
  }
  add('hook-commands-declared', badCommands.length === 0,
    badCommands.length ? `事件注册的钩子入口不合法: ${badCommands.join(', ')}` : '')

  // ---- 6. 版本号三处一致 ----
  // 产物里的 package.json 已经是通道版本（核心 + -wb.N），所以核心版本要从它身上去掉后缀再比。
  const pkgVersion = String(pkg?.version || '')
  const coreVersion = pkgVersion.replace(/-wb\.\d+$/, '')
  const pluginVersion = String(pluginJson?.version || '')
  const marketVersion = String(market?.plugins?.[0]?.version || '')
  const versionOk = /^\d+\.\d+\.\d+-wb\.\d+$/.test(pkgVersion) &&
    pluginVersion === pkgVersion &&
    marketVersion === pkgVersion &&
    pluginVersion.startsWith(coreVersion + '-wb.')
  add('version-consistent', versionOk,
    versionOk ? '' : `版本不一致（package=${pkgVersion} plugin=${pluginVersion} marketplace=${marketVersion}，应同为核心版本 + -wb.N）`)

  // ---- 7. 绝对路径硬编码 ----
  const pathHits = []
  for (const file of walk(root)) {
    if (!isTextFile(file)) continue
    let text
    try { text = fs.readFileSync(file, 'utf8') } catch { continue }
    for (const rule of ABSOLUTE_PATH_RULES) {
      const m = rule.re.exec(text)
      if (m) pathHits.push(`${path.relative(root, file)} [${rule.name}] ${m[0]}`)
    }
    // UNC：逐个匹配，跳过文档占位符 host/share
    for (const m of text.matchAll(UNC_RE)) {
      const host = String(m[1] || '').toLowerCase()
      const share = String(m[2] || '').toLowerCase()
      if (UNC_PLACEHOLDER_HOSTS.has(host) || UNC_PLACEHOLDER_HOSTS.has(share)) continue
      pathHits.push(`${path.relative(root, file)} [unc] ${m[0]}`)
    }
  }
  add('no-absolute-paths', pathHits.length === 0,
    pathHits.length ? `发现开发机绝对路径硬编码: ${pathHits.slice(0, 5).join(' | ')}` : '')

  // ---- 8. 私有/本地依赖 ----
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}), ...(pkg?.optionalDependencies || {}) }
  const badDeps = Object.entries(deps).filter(([, v]) =>
    /^(?:file:|link:|portal:|workspace:|git\+|ssh:)/i.test(String(v)) || String(v).includes('localhost'))
  add('no-private-deps', badDeps.length === 0,
    badDeps.length ? `存在无法分发的私有依赖: ${badDeps.map(([k, v]) => `${k}@${v}`).join(', ')}` : '')

  // ---- 9. 包内非法文件/目录 ----
  // ui/ 只允许 narrator.js（纯文本投影，无宿主 API）；其它 ui 内容、client/bridge/plugins 一律非法。
  const ILLEGAL_DIRS = new Set(['bridge', 'client', 'plugins', '.git', 'node_modules'])
  const ALLOWED_UI = new Set(['ui/narrator.js'])
  const badEntries = []
  for (const file of walk(root)) {
    const rel = path.relative(root, file).replace(/\\/g, '/')
    const parts = rel.split('/')
    if (parts.some((p) => ILLEGAL_DIRS.has(p))) badEntries.push(rel)
    else if (parts[0] === 'ui' && !ALLOWED_UI.has(rel)) badEntries.push(rel)
    else if (file.includes('.test.') || file.endsWith('.bak')) badEntries.push(rel)
    else if (['ghost.json', 'main.js', 'settings.html'].includes(path.basename(file))) badEntries.push(rel)
  }
  add('no-illegal-entries', badEntries.length === 0,
    badEntries.length ? `包内含非法文件/目录: ${badEntries.slice(0, 5).join(', ')}` : '')

  // ---- 10. 不含 Cindy 宿主私有接口（有条件）----
  // 事实：共享核心里有两处**防御式**引用 __CINDY_NODE__：
  //   · src/host-context.js —— 平台探测（判断自己是不是被 Cindy 托管启动）本身；
  //   · src/state.js —— 指纹子进程的宿主 launch 上下文，拿不到时回退 git 指纹。
  // 它们在 WorkBuddy（无该全局）下都是“探测不到就退回通用路径”，不存在硬依赖。
  // 所以这里只拦“其它文件也去摸这个全局”，并另由 test/workbuddy-adapter.test.mjs 做
  // **无全局时的真实 MCP 握手**，用行为证明不依赖它。
  const CINDY_GLOBAL_ALLOWED = new Set(['src/host-context.js', 'src/state.js'])
  const cindyHits = []
  for (const file of walk(root)) {
    if (!isTextFile(file)) continue
    const rel = path.relative(root, file).replace(/\\/g, '/')
    let text
    try { text = fs.readFileSync(file, 'utf8') } catch { continue }
    if (text.includes('__CINDY_NODE__') && !CINDY_GLOBAL_ALLOWED.has(rel)) cindyHits.push(rel)
  }
  add('no-cindy-private-api', cindyHits.length === 0,
    cindyHits.length
      ? `除平台探测模块外仍依赖 __CINDY_NODE__: ${cindyHits.join(', ')}`
      : '仅 src/host-context.js 与 src/state.js 防御式引用（已由无全局 MCP 握手测试证明可用）')

  // ---- 11. WorkBuddy 默认拦写（不得按 .git 放行无卡写入）----
  // 实测事故：WorkBuddy 会话 cwd 是 WorkBuddy/<时间戳>，永远没有 .git，
  // 旧逻辑把无卡写入一律放行，门禁在真实客户端等于没装（carlos-write-test.txt 真被写入）。
  const preflightPath = path.join(root, 'adapters', 'workbuddy', 'preflight.mjs')
  const preflightText = fs.existsSync(preflightPath) ? fs.readFileSync(preflightPath, 'utf8') : ''
  const defaultDenyOk = preflightText.includes('尚未开立 Carlos 任务卡')
    && !preflightText.includes('放行日常写入')
    && preflightText.includes('isBypassed')
  add('wb-default-deny-write', defaultDenyOk,
    defaultDenyOk ? '无卡写入默认阻断，仅显式免检放行' : 'preflight 仍存在按 .git 放行的旧分支（无卡写入会被放过）')

  // ---- 12. 钩子层可观测：UPS/PreToolUse 必须写独立审计文件 ----
  const hookPath = path.join(root, 'adapters', 'workbuddy', 'hook.mjs')
  const hookText = fs.existsSync(hookPath) ? fs.readFileSync(hookPath, 'utf8') : ''
  const auditPath = path.join(root, 'adapters', 'workbuddy', 'audit.mjs')
  const auditText = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8') : ''
  const auditOk = hookText.includes("from './audit.mjs'")
    && hookText.includes('recordHookAudit(')
    && auditText.includes('wb-hook-')
  add('wb-hook-audit', auditOk,
    auditOk ? '钩子判定写 wb-hook-*.jsonl（不污染 gate-audit 哈希链）' : '缺少钩子层审计：allow/deny 将无迹可查')

  // ---- 13. 归档真实可执行（不得只靠 setTimeout 后台）----
  const maintPath = path.join(root, 'adapters', 'workbuddy', 'maintenance.mjs')
  const maintText = fs.existsSync(maintPath) ? fs.readFileSync(maintPath, 'utf8') : ''
  const maintOk = hookText.includes("from './maintenance.mjs'")
    && hookText.includes('maybeRunMaintenance(')
    && maintText.includes('pruneOldRuns')
    && maintText.includes("path.join(home, 'archive', 'runs')")
  add('wb-maintenance-prune', maintOk,
    maintOk ? '钩子内同步节流归档 gate-state/runs（不动 gate-audit）' : '归档未接入钩子或实现缺失')

  // ---- 14. 免检开关必须聊天可用（工具被 strictMcpConfig 挡住时的唯一出口）----
  const sessionPath = path.join(root, 'adapters', 'workbuddy', 'session.mjs')
  const sessionText = fs.existsSync(sessionPath) ? fs.readFileSync(sessionPath, 'utf8') : ''
  const bypassOk = sessionText.includes('detectBypassCommand')
    && hookText.includes('detectBypassCommand')
    && sessionText.includes('开启免检')
  add('wb-bypass-command', bypassOk,
    bypassOk ? '支持会话内「开启/关闭免检」并落盘留痕' : '缺少聊天层免检开关：默认拦写会形成死锁')

  return checks
}

export function presubmitWorkbuddy(pluginDir) {
  const root = path.resolve(pluginDir)
  console.log(`[presubmit] 开始严格预检 WorkBuddy 插件包: ${root}`)
  const checks = runPresubmitChecks(root)
  const failed = checks.filter((c) => !c.ok)
  for (const c of checks) {
    if (!c.ok) console.error(`❌ [presubmit] ${c.name}: ${c.detail}`)
  }
  if (failed.length > 0) {
    throw new Error(`[presubmit] ${failed.length}/${checks.length} 项未通过: ${failed.map((c) => c.name).join(', ')}`)
  }
  console.log(`✅ [presubmit] ${checks.length} 项硬规则预检全部通过！`)
  return checks
}

if (process.argv[1] && process.argv[1].endsWith('presubmit-workbuddy.mjs')) {
  const target = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve('dist/workbuddy')
  try {
    presubmitWorkbuddy(target)
  } catch (err) {
    console.error(`❌ ${err.message}`)
    process.exit(1)
  }
}