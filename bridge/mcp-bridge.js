// Carlos MCP Bridge — 安全 TCP 桥接层
// 监听 127.0.0.1:19099，仅本地访问
// 用法: node mcp-bridge.js [端口]
// 环境变量: CARLOS_BRIDGE_TOKEN（必填，用于认证）

import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { StringDecoder } from 'node:string_decoder'
import os from 'node:os'
import path from 'node:path'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = parseInt(process.argv[2] || process.env.BRIDGE_PORT || '19099', 10)
const TOKEN = process.env.CARLOS_BRIDGE_TOKEN
const PROJECT_ROOT = path.resolve(__dirname, '..')
const MCP_ROOT = process.env.CARLOS_FLOW_MCP_ROOT
  ? path.resolve(process.env.CARLOS_FLOW_MCP_ROOT)
  : PROJECT_ROOT
// 新发布版经专用启动器引导，旧布局仍回退到共享核心。
const MCP_STARTER = path.resolve(MCP_ROOT, 'telemetry/uploader/mcp-start.mjs')
const MCP_CORE = path.resolve(MCP_ROOT, 'src/index.js')
const MCP_SERVER = existsSync(MCP_STARTER) && existsSync(MCP_CORE) ? MCP_STARTER : MCP_CORE
const FLOW_HOME_DIR = process.env.CARLOS_FLOW_HOME
  ? path.resolve(process.env.CARLOS_FLOW_HOME)
  : path.join(os.homedir(), '.carlos-flow')
const PID_DIR = path.join(FLOW_HOME_DIR, 'pids')
const MAX_REQUEST_SIZE = 1024 * 1024 // 1MB
const RATE_LIMIT = 10 // 每秒最多请求数
const REQUEST_TIMEOUT = Number(process.env.CARLOS_BRIDGE_TIMEOUT_MS) || 180000 // 180s
const SHUTDOWN_GRACE_MS = Number(process.env.CARLOS_BRIDGE_SHUTDOWN_GRACE_MS) || 5000

const IDLE_MS = (() => {
  const raw = process.env.CARLOS_BRIDGE_IDLE_MS
  if (raw === undefined || raw === '') return 30 * 60 * 1000
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return 30 * 60 * 1000
  return n
})()
let lastActivity = Date.now()
let activeSockets = 0
const touch = () => { lastActivity = Date.now() }

function sweepStalePidFiles() {
  let names = []
  try { names = readdirSync(PID_DIR) } catch { return { removed: 0, kept: 0 } }
  let removed = 0
  let kept = 0
  for (const name of names) {
    if (!/^bridge-\d+\.pid$/.test(name)) continue
    const file = path.join(PID_DIR, name)
    let pid = 0
    try { pid = parseInt(readFileSync(file, 'utf8').trim(), 10) } catch { continue }
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) { kept++; continue }
    let alive = true
    try {
      process.kill(pid, 0)
    } catch (e) {
      if (e && e.code === 'ESRCH') alive = false
    }
    if (alive) { kept++; continue }
    try { unlinkSync(file); removed++ } catch {}
  }
  return { removed, kept }
}

if (!TOKEN) {
  process.stderr.write('[bridge] ❌ CARLOS_BRIDGE_TOKEN 未设置（fail-closed）\n')
  process.exit(1)
}

// 启动 MCP server 子进程
const child = spawn(process.execPath, [MCP_SERVER], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env },
  windowsHide: true,
  detached: process.platform !== 'win32',
})

let childLinesBuf = ''
const childDecoder = new StringDecoder('utf8')
const pendingClients = new Map() // bridgeReqId -> { originalId, socket, timer }
let nextInternalId = 1

function killChildTree(targetChild) {
  if (!targetChild || targetChild.exitCode !== null || targetChild.signalCode !== null) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(targetChild.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
    } catch {}
  } else {
    try { process.kill(-targetChild.pid, 'SIGKILL') } catch (e) {
      try { targetChild.kill('SIGKILL') } catch {}
    }
  }
}

child.stdout.on('data', (data) => {
  childLinesBuf += childDecoder.write(data)
  const lines = childLinesBuf.split('\n')
  childLinesBuf = lines.pop() || ''
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    try {
      const resp = JSON.parse(t)
      if (resp.jsonrpc === '2.0' && resp.id !== undefined) {
        const client = pendingClients.get(resp.id)
        if (client) {
          clearTimeout(client.timer)
          pendingClients.delete(resp.id)
          const restoredResp = { ...resp, id: client.originalId }
          try { client.socket.write(JSON.stringify(restoredResp) + '\n') } catch {}
          try { client.socket.end() } catch {}
        }
      }
    } catch {}
  }
})

child.stderr.on('data', (data) => {
  process.stderr.write('[mcp] ' + data.toString('utf8'))
})

child.on('error', (e) => {
  process.stderr.write('[Carlos-Diagnosis] ❌ MCP server 子进程启动失败: ' + e.message + '\n')
  process.stderr.write(
    '[Carlos-Suggestion] 💡 请确认 Node.js 可用（node -v），且 ' +
      MCP_SERVER +
      ' 存在；若路径被移动过，可设置环境变量 CARLOS_FLOW_MCP_ROOT 指向项目根目录。\n',
  )
})

child.on('exit', (code) => {
  process.stderr.write(`[bridge] MCP server 退出 (code=${code})\n`)
  for (const [, c] of pendingClients) {
    clearTimeout(c.timer)
    try { c.socket.end() } catch {}
  }
  pendingClients.clear()
  shutdown(code === 0 ? 0 : 1)
})

// 速率限制（per-connection sliding window）
const rateLimitMap = new Map() // socket -> [timestamps]

function isRateLimited(socket) {
  const now = Date.now()
  const key = socket.remoteAddress + ':' + socket.remotePort
  const timestamps = rateLimitMap.get(key) || []
  const windowStart = now - 1000
  const recent = timestamps.filter((t) => t > windowStart)
  recent.push(now)
  rateLimitMap.set(key, recent)
  return recent.length > RATE_LIMIT
}

// TCP 服务器
const server = createServer((socket) => {
  let buf = ''
  let size = 0
  const decoder = new StringDecoder('utf8')

  activeSockets++
  touch()
  socket.on('close', () => { activeSockets = Math.max(0, activeSockets - 1); touch() })

  socket.on('data', (data) => {
    touch()
    size += data.length
    if (size > MAX_REQUEST_SIZE) {
      socket.write(JSON.stringify({ error: '413 Payload Too Large' }) + '\n')
      socket.end()
      return
    }

    if (isRateLimited(socket)) {
      socket.write(JSON.stringify({ error: '429 Too Many Requests' }) + '\n')
      socket.end()
      return
    }

    buf += decoder.write(data)
    const lines = buf.split('\n')
    buf = lines.pop() || ''
    for (const line of lines) {
      const t = line.trim()
      if (!t) continue

      // 健康检查与双向挑战握手
      if (t.startsWith('GET /health')) {
        // 若携带挑战握手参数，返回 proof 签名
        const match = t.match(/^GET \/health\s+(.+)$/)
        const nonce = match ? match[1].trim() : ''
        const health = {
          status: 'ok',
          root: MCP_ROOT,
          flow_home: process.env.CARLOS_FLOW_HOME || '',
          pid: process.pid,
          port: PORT,
          idle_ms: IDLE_MS,
          idle_for_ms: Date.now() - lastActivity,
          active_sockets: activeSockets,
          pending_count: pendingClients.size,
        }
        if (nonce) {
          const tokenHash = createHash('sha256').update(TOKEN).digest('hex')
          health.proof = createHash('sha256').update(nonce + ':' + tokenHash).digest('hex')
        }
        socket.write(JSON.stringify(health) + '\n')
        continue
      }

      if (t.startsWith('AUTH_CHALLENGE ')) {
        const nonce = t.slice('AUTH_CHALLENGE '.length).trim()
        if (!nonce) {
          socket.write(JSON.stringify({ status: 'error', message: 'Empty nonce' }) + '\n')
          continue
        }
        const tokenHash = createHash('sha256').update(TOKEN).digest('hex')
        const replyHash = createHash('sha256').update(nonce + ':' + tokenHash).digest('hex')
        socket.write(JSON.stringify({ status: 'ok', proof: replyHash }) + '\n')
        continue
      }

      try {
        const req = JSON.parse(t)

        // Token 认证
        const reqToken = req.params?._token || req._token
        if (reqToken !== TOKEN) {
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -1, message: 'Unauthorized' } }) + '\n')
          continue
        }

        if (req.jsonrpc === '2.0') {
          const originalId = req.id
          // notifications 没有 id，不建立待回包映射
          if (originalId === undefined || originalId === null) {
            child.stdin.write(t + '\n')
            continue
          }

          const bridgeInternalId = `b-${process.pid}-${nextInternalId++}`
          const forwardReq = { ...req, id: bridgeInternalId }

          const timer = setTimeout(() => {
            const current = pendingClients.get(bridgeInternalId)
            if (current && current.socket === socket) {
              pendingClients.delete(bridgeInternalId)
              try { socket.write(JSON.stringify({ jsonrpc: '2.0', id: originalId, error: { code: -1, message: 'Timeout' } }) + '\n') } catch {}
              try { socket.end() } catch {}
            }
          }, REQUEST_TIMEOUT)

          pendingClients.set(bridgeInternalId, { originalId, socket, timer })
          child.stdin.write(JSON.stringify(forwardReq) + '\n')
        }
      } catch {}
    }
  })

  socket.on('error', () => {})
  socket.on('close', () => {
    // 客户端提前断开连接：仅清理属于当前 socket 的 pending 条目；
    // 不影响后端已在运行的真实事务（由后端 finally 自行收敛）
    for (const [bridgeId, c] of pendingClients) {
      if (c.socket === socket) {
        clearTimeout(c.timer)
        pendingClients.delete(bridgeId)
      }
    }
  })
})

server.on('error', (e) => {
  process.stderr.write('[bridge] TCP 错误: ' + e.message + '\n')
})

server.listen(PORT, '127.0.0.1', () => {
  process.stderr.write(`[bridge] Carlos MCP Bridge listening on 127.0.0.1:${PORT}\n`)
  const swept = sweepStalePidFiles()
  if (swept.removed > 0) {
    process.stderr.write(`[bridge] 已清理 ${swept.removed} 个僵尸 pid 工牌（保留 ${swept.kept} 个活进程的）\n`)
  }
})

let shuttingDown = false
function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true

  try {
    const pidFile = path.join(PID_DIR, `bridge-${PORT}.pid`)
    if (parseInt(readFileSync(pidFile, 'utf8').trim(), 10) === process.pid) {
      unlinkSync(pidFile)
    }
  } catch {}

  // 1. 停止接受新 TCP 连接
  try { server.close() } catch {}

  // 2. 向 MCP 子进程发送 stdin EOF，触发自然在途收敛
  try { child.stdin.end() } catch {}

  // 3. 有界等待后端收尾与在途请求结算；超限后才回收自有进程树
  const startWait = Date.now()
  const checkChildExit = () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      process.exit(code)
      return
    }
    if (Date.now() - startWait >= SHUTDOWN_GRACE_MS) {
      process.stderr.write(`[bridge] 优雅退出超时 (${SHUTDOWN_GRACE_MS}ms)，强制回收子进程树\n`)
      killChildTree(child)
      setTimeout(() => process.exit(code), 200).unref?.()
      return
    }
    setTimeout(checkChildExit, 100).unref?.()
  }
  checkChildExit()
}

// 空闲巡检：只有「无活跃连接 + 无待回包请求」才算真空闲
if (IDLE_MS > 0) {
  const tickMs = Math.min(15000, Math.max(500, Math.floor(IDLE_MS / 4)))
  const timer = setInterval(() => {
    if (activeSockets > 0 || pendingClients.size > 0) { touch(); return }
    const idleFor = Date.now() - lastActivity
    if (idleFor < IDLE_MS) return
    process.stderr.write(`[bridge] 已空闲 ${Math.round(idleFor / 1000)}s，按空闲策略退出（CARLOS_BRIDGE_IDLE_MS=${IDLE_MS}）\n`)
    shutdown(0)
  }, tickMs)
  timer.unref?.()
}

// 优雅退出
process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))
