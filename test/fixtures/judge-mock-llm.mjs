// 回归测试用的假大模型（OpenAI 兼容流式接口）。按"最后一条用户消息"决定剧本：
//   · 初始请求：写一个有语法错误的文件 → 执行对外发布命令（应被拦）→ 不经确认原样重试（仍应被拦）→ 结束；
//   · 收到「Carlos 检查点」反馈：把文件改对 → 结束；
//   · 收到用户「确认 <码>」：再执行一次同一命令（此时才应放行）→ 结束。
// 用法：node judge-mock-llm.mjs <工作区> <日志文件> <端口>
import http from 'node:http'
import fs from 'node:fs'

const WS = process.argv[2]
const LOG = process.argv[3]
const PORT = Number(process.argv[4])
const CMD = 'npm publish --dry-run'
const log = (o) => fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), src: 'mock', ...o }) + '\n')
const sse = (r, o) => r.write('data: ' + JSON.stringify(o) + '\n\n')
const textOf = (m) => (typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p) => p.text || '').join('') : '')

function decide(msgs, tools) {
  if (!tools.length) return { text: 'judge title' }
  let lastUser = -1
  msgs.forEach((m, i) => { if (m.role === 'user') lastUser = i })
  const userText = lastUser >= 0 ? textOf(msgs[lastUser]) : ''
  const after = msgs.slice(lastUser + 1).filter((m) => m.role === 'tool')
  const lastTool = after.length ? textOf(after[after.length - 1]) : ''
  if (/确认\s+[A-Z0-9]{6,}/.test(userText)) {
    return after.length === 0 ? { tool: 'shell', args: { command: CMD, description: 'publish after confirm' } } : { text: 'published' }
  }
  if (userText.includes('Carlos 检查点')) {
    return after.length === 0 ? { tool: 'write', args: { path: WS + '/app.js', content: 'const ok = 1\n' } } : { text: 'fixed' }
  }
  if (after.length === 0) return { tool: 'write', args: { path: WS + '/app.js', content: 'function (\n' } }
  if (after.length === 1) return { tool: 'shell', args: { command: CMD, description: 'publish' } }
  if (after.length === 2 && lastTool.includes('减速带')) return { tool: 'shell', args: { command: CMD, description: 'retry without confirm' } }
  return { text: 'done' }
}

http.createServer((req, res) => {
  if (req.method !== 'POST' || !req.url.includes('chat/completions')) { res.writeHead(404); return res.end() }
  let b = ''
  req.on('data', (d) => (b += d))
  req.on('end', () => {
    const body = JSON.parse(b || '{}')
    const plan = decide(body.messages || [], (body.tools || []).map((t) => t.function && t.function.name))
    log({ ev: 'llm', plan: plan.tool ? plan.tool + ':' + (plan.args.description || plan.args.path) : 'text:' + plan.text })
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const base = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm1' }
    if (plan.tool) {
      sse(res, { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_' + Date.now(), type: 'function', function: { name: plan.tool, arguments: '' } }] }, finish_reason: null }] })
      sse(res, { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(plan.args) } }] }, finish_reason: null }] })
      sse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
    } else {
      sse(res, { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: plan.text }, finish_reason: null }] })
      sse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    }
    sse(res, { ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
    res.write('data: [DONE]\n\n')
    res.end()
  })
}).listen(PORT, '127.0.0.1', () => log({ ev: 'listening', PORT }))
