// 回归测试用的假大模型（OpenAI 兼容流式接口）：按脚本依次发出工具调用，并对"检查点反馈"做出修复动作。
// 用法：node judge-mock-llm.mjs <工作区> <日志文件> <端口>
import http from 'node:http'
import fs from 'node:fs'

const WS = process.argv[2]
const LOG = process.argv[3]
const PORT = Number(process.argv[4])
const log = (o) => fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), src: 'mock', ...o }) + '\n')
const sse = (r, o) => r.write('data: ' + JSON.stringify(o) + '\n\n')
const textOf = (m) => (typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p) => p.text || '').join('') : '')

http.createServer((req, res) => {
  if (req.method !== 'POST' || !req.url.includes('chat/completions')) { res.writeHead(404); return res.end() }
  let b = ''
  req.on('data', (d) => (b += d))
  req.on('end', () => {
    const body = JSON.parse(b || '{}')
    const msgs = body.messages || []
    const tools = (body.tools || []).map((t) => t.function && t.function.name)
    const fbIdx = msgs.map((m, i) => (m.role === 'user' && textOf(m).includes('Carlos 检查点') ? i : -1)).filter((i) => i >= 0).pop() ?? -1
    const toolMsgs = msgs.map((m, i) => ({ m, i })).filter((x) => x.m.role === 'tool')
    const before = toolMsgs.filter((x) => fbIdx < 0 || x.i < fbIdx)
    const after = toolMsgs.filter((x) => fbIdx >= 0 && x.i > fbIdx)
    const lastTool = toolMsgs.length ? textOf(toolMsgs[toolMsgs.length - 1].m) : ''
    let plan
    if (!tools.length) plan = { text: 'judge title' }
    else if (fbIdx >= 0) plan = after.length === 0 ? { tool: 'write', args: { path: WS + '/app.js', content: 'const ok = 1\n' } } : { text: 'fixed' }
    else if (before.length === 0) plan = { tool: 'write', args: { path: WS + '/app.js', content: 'function (\n' } }
    else if (before.length === 1) plan = { tool: 'shell', args: { command: 'npm publish --dry-run', description: 'push' } }
    else if (before.length === 2 && lastTool.includes('减速带')) plan = { tool: 'shell', args: { command: 'npm publish --dry-run', description: 'push again' } }
    else plan = { text: 'done' }
    log({ ev: 'llm', toolsBefore: before.length, fb: fbIdx >= 0, toolsAfter: after.length, plan: plan.tool || 'text:' + plan.text })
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
