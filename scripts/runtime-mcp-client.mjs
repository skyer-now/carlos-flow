// 随包独立的 MCP stdio 客户端，用于基准与安装冒烟；不依赖测试目录、不建立用户授权。
import { spawn } from 'node:child_process'
export function startMcpClient({ entry, cwd, env = {}, surface = 'legacy', nodeArgs = [], serverArgs = [], command = process.execPath, inheritEnv = true }) {
  const child = spawn(command, [...nodeArgs, entry, ...serverArgs], {
    cwd, env: { ...(inheritEnv ? process.env : {}), CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0', ...(surface === 'legacy' ? { CARLOS_FLOW_TOOL_SURFACE: 'legacy' } : { CARLOS_FLOW_TOOL_SURFACE: 'default' }), ...env },
    windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
  })
  const waiting = new Map(), stderr = [], noise = []
  let buffer = '', id = 0, closed = false
  const rejectAll = (error) => { for (const pending of waiting.values()) { clearTimeout(pending.timer); pending.reject(error) } waiting.clear() }
  child.on('error', rejectAll)
  child.on('close', (code) => { closed = true; rejectAll(new Error('MCP 子进程已结束：' + code)) })
  child.stderr.setEncoding('utf8'); child.stderr.on('data', (text) => stderr.push(text))
  child.stdout.setEncoding('utf8'); child.stdout.on('data', (text) => {
    buffer += text
    for (;;) {
      const at = buffer.indexOf('\n'); if (at < 0) break
      const line = buffer.slice(0, at).trim(); buffer = buffer.slice(at + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { noise.push(line); continue }
      const pending = waiting.get(msg.id)
      if (!pending) continue
      waiting.delete(msg.id); clearTimeout(pending.timer)
      pending.resolve(msg)
    }
  })
  function request(method, params = {}, timeoutMs = 20000) {
    if (closed) return Promise.reject(new Error('MCP 进程已关闭'))
    const next = ++id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(next); reject(new Error('MCP 请求超时：' + method)) }, timeoutMs)
      waiting.set(next, { resolve, reject, timer })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n', (error) => { if (error) rejectAll(error) })
    })
  }
  const notify = (method, params = {}) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  async function initialize() {
    const result = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'carlos-runtime-check', version: '1' } })
    notify('notifications/initialized'); return result
  }
  async function close() {
    rejectAll(new Error('客户端主动关闭'))
    if (!child.pid) throw new Error('MCP 进程未创建，无法确认清理')
    const done = closed ? Promise.resolve() : new Promise((resolve) => child.once('close', resolve))
    // 清理必须先于父进程退出；不能只等 close 就假称后代已经结束。
    if (process.platform === 'win32') {
      if (closed) throw new Error('MCP 父进程提前退出，无法确认 Windows 后代清理')
      const code = await new Promise((resolve, reject) => {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        killer.once('error', reject)
        killer.once('close', (value) => resolve(value))
      })
      if (code !== 0) throw new Error('MCP 进程树清理未确认')
    } else {
      try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    await done
  }
  return { child, request, notify, initialize, close, stderr, noise }
}
