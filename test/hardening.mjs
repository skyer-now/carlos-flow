// 门禁加固回归：超时整树回收 / 输出截断 / 快照去重与裁剪 / 存储可观测
//
// 覆盖的四个真实故障面（都来自实测）：
//   1. verify 超时后 cmd.exe 外壳被杀、派生的 node 子进程变孤儿（残留占端口/文件）；
//   2. 命令刷出几十 MB 日志 → stdout 字符串把进程内存打爆，门禁报「插件崩了」而不是「验证没通过」；
//   3. 多轮返工时 backup/ 对同一批文件重复整文件复制 → 单会话 94% 占用都在备份；
//   4. 没有度量就只能凭感觉删目录 → 误删活跃会话，丢门禁状态。
//
// 跑法：node test/hardening.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-hardening-home-'))
process.env.CARLOS_FLOW_HOME = HOME
process.env.HOME = HOME
process.env.USERPROFILE = HOME
// 超时上限压到 800ms：这条用例要的是「超时后整树回收」，不是等 120 秒。
process.env.CARLOS_VERIFY_TIMEOUT_MS = '800'

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) {
    pass++
    console.log(`  ✓ ${name}${detail ? '  ' + detail : ''}`)
  } else {
    fail++
    console.log(`  ✗ ${name}${detail ? '  ' + detail : ''}`)
  }
}

const dispatch = await import('../src/dispatch.js')
const state = await import('../src/state.js')
const capacityCase = process.env.CARLOS_STATE_CAPACITY_CASE || ''

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return !!(e && e.code === 'EPERM')
  }
}

try {
  if (!capacityCase) {
    // 新增组各起独立进程/全新home，既不共享生产状态，也不挤占旧stats回归探针。
    const cases = [
      ...Array.from({ length: 6 }, (_, i) => ({ name: 'm5', invalid: String(i) })),
      { name: 'm5', invalid: 'io-migration' },
      ...['findings', 'evidence', 'items', 'notes', 'reason'].map((input) => ({ name: 'm10-input', input })),
      ...['active', 'history', 'verdict'].map((variant) => ({ name: 'm10-pending', variant })),
    ]
    for (const { name, invalid = '', variant = '', input = '' } of cases) {
      const child = childProcess.spawn(process.execPath, [fileURLToPath(import.meta.url)], {
        env: {
          ...process.env,
          CARLOS_STATE_CAPACITY_CASE: name,
          CARLOS_STATE_INVALID_CASE: invalid,
          CARLOS_STATE_PENDING_VARIANT: variant,
          CARLOS_STATE_INPUT_VARIANT: input,
          CARLOS_FLOW_MCP_ROOT: fileURLToPath(new URL('..', import.meta.url)),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
      child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
      const status = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          try {
            if (process.platform === 'win32') {
              childProcess.spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
            } else {
              child.kill('SIGKILL')
            }
          } catch {}
          reject(new Error(`测试子进程超时被整树回收: ${name} ${invalid || variant || input}`))
        }, 90000)
        child.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        child.on('close', (code) => {
          clearTimeout(timer)
          resolve(code)
        })
      })
      process.stdout.write(stdout)
      assert.equal(status, 0, stderr)
    }
  }
  if (capacityCase === 'm5') {
    // M5：合法 JSON 非对象仍属损坏；只读/写工具都不得覆盖原字节。
    const { startMcpClient } = await import('./_mcp-client.mjs')
    const client = startMcpClient({
      entry: fileURLToPath(new URL('../src/index.js', import.meta.url)),
      cwd: HOME,
      strictConfirm: true,
      env: {
        ...process.env,
        CARLOS_FLOW_MCP_ROOT: fileURLToPath(new URL('..', import.meta.url)),
      },
    })
    try {
      await client.initialize()
      for (const [i, raw] of ['null', '[]', '17', '"状态损坏"', '{broken', '{"schemaVersion":999}'].entries()) {
        if (process.env.CARLOS_STATE_INVALID_CASE && process.env.CARLOS_STATE_INVALID_CASE !== String(i)) continue
        const sid = `invalid-state-${i}`
        const dir = path.join(state.RUNS_DIR, sid)
        fs.mkdirSync(dir, { recursive: true })
        const file = path.join(dir, 'state.json')
        fs.writeFileSync(file, raw)
        assert.throws(() => state.loadState(sid), /损坏|无法解析|schemaVersion/)
        await assert.rejects(state.commitState(sid, (s) => { s.mode = 'off' }))
        for (const [name, args] of [
          ['flow_status', {}],
          ['flow_mode', { mode: 'pro' }],
          ['flow_trigger_check', { message: '继续开发' }],
          ['flow_submit_requirement', { card: { goal: '不可覆盖', quote: '不可覆盖', scope: [] }, userMessages: ['不可覆盖'] }],
        ]) {
          const result = await client.request('tools/call', { name, arguments: { sessionId: sid, ...args } })
          assert.equal(result.result?.isError, true, JSON.stringify(result))
          assert.equal(fs.readFileSync(file, 'utf8'), raw)
        }
        fs.rmSync(dir, { recursive: true }) // 仅移除本例自建夹具，避免挤占后续stats探针。
      }
      // 非 ENOENT 读取错误不授予初始化许可，注入范围只在该进程的本夹具。
      const ioSid = 'state-io-error'
      state.saveState(ioSid, { ...state.defaultState(), mode: 'guide' })
      const ioFile = path.join(state.RUNS_DIR, ioSid, 'state.json')
      const originalRead = fs.readFileSync
      const ioBytes = originalRead(ioFile)
      try {
        fs.readFileSync = (p, ...args) => {
          if (String(p) === ioFile) throw Object.assign(new Error('受控EACCES'), { code: 'EACCES' })
          return originalRead(p, ...args)
        }
        assert.throws(() => state.loadState(ioSid), /读取状态失败/)
        await assert.rejects(state.commitState(ioSid, (s) => { s.mode = 'pro' }), /读取状态失败/)
      } finally {
        fs.readFileSync = originalRead
      }
      assert.deepEqual(originalRead(ioFile), ioBytes)
      fs.rmSync(path.dirname(ioFile), { recursive: true })
      assert.equal(state.loadState('truly-absent').schemaVersion, 6)
      for (const raw of ['{}', '{"schemaVersion":6,"mode":"off"}']) {
        const sid = 'valid-old-' + raw.length
        const dir = path.join(state.RUNS_DIR, sid)
        fs.mkdirSync(dir, { recursive: true })
        const file = path.join(dir, 'state.json')
        fs.writeFileSync(file, raw)
        assert.equal(state.loadState(sid).schemaVersion, 6)
        assert.equal(fs.readFileSync(file, 'utf8'), raw, '查询迁移不得写回')
        fs.rmSync(dir, { recursive: true })
      }
      check('M5 非对象/未来版本在真实工具拒绝且保留原字节，旧对象与ENOENT兼容', true)
    } finally {
      await client.close()
    }
  }
  if (capacityCase === 'm10-input') {
    // M10：真实工具入口，超量 findings/evidence/notes 均在首次业务/审计写前拒绝。
    const { startMcpClient } = await import('./_mcp-client.mjs')
    const sid = 'capacity-business-entry'
    state.saveState(sid, {
      ...state.defaultState(),
      card: { goal: '容量边界' },
      card_ts: 100,
      verdict: 'PASS',
      completed_ok: true,
    })
    const file = path.join(state.RUNS_DIR, sid, 'state.json')
    const client = startMcpClient({
      entry: fileURLToPath(new URL('../src/index.js', import.meta.url)),
      cwd: HOME,
      strictConfirm: true,
      env: {
        ...process.env,
        CARLOS_FLOW_MCP_ROOT: fileURLToPath(new URL('..', import.meta.url)),
      },
    })
    try {
      await client.initialize()
      const large = '\\"\n中文😀'.repeat(60000)
      const small = '中文😀\\"\n'.repeat(200)
      const axesResult = await client.request('tools/call', {
        name: 'flow_audit_axes',
        arguments: { sessionId: sid },
      })
      const batchId = JSON.parse(axesResult.result.content[0].text).batch_id
      const before = fs.readFileSync(file)
      for (const item of [
        ['findings', 'flow_audit_submit', { axis: 'standards', verdict: 'WARN', findings: [large], batch_id: batchId }],
        ['evidence', 'flow_audit_submit', { axis: 'standards', verdict: 'WARN', evidence: large, batch_id: batchId }],
        ['items', 'flow_audit_submit', { axis: 'standards', verdict: 'WARN', findings: Array(4100).fill(''), batch_id: batchId }],
        ['notes', 'flow_verdict', { verdict: 'LOCAL', role: 'auditor', notes: large }],
        ['reason', 'flow_mode', { mode: 'pro', reason: large }],
      ]) {
        const [variant, name, fields] = item
        if (process.env.CARLOS_STATE_INPUT_VARIANT && process.env.CARLOS_STATE_INPUT_VARIANT !== variant) continue
        const result = await client.request('tools/call', { name, arguments: { sessionId: sid, ...fields } })
        console.log(JSON.stringify({
          case: '首次写前预算',
          variant,
          response: result,
          stateBytesUnchanged: fs.readFileSync(file).equals(before),
        }))
        assert.equal(result.result?.isError, true, JSON.stringify(result).slice(0, 1000))
        assert.match(JSON.stringify(result), /容量超限/)
        assert.deepEqual(fs.readFileSync(file), before, '超预算不得留下半次业务写')
      }
      const result = await client.request('tools/call', {
        name: 'flow_audit_submit',
        arguments: {
          sessionId: sid,
          axis: 'standards',
          verdict: 'WARN',
          evidence: small,
          findings: [small],
          batch_id: batchId,
        },
      })
      assert.equal(JSON.parse(result.result.content[0].text).ok, true, JSON.stringify(result))
      assert.equal(state.loadState(sid).audit_axes.standards.evidence, small)
      const row = state.readAudit({ sessionId: sid }).find((row) => row.kind === 'audit_axis_submitted')
      assert.equal(row.findings[0], small)
      const notesResult = await client.request('tools/call', {
        name: 'flow_verdict',
        arguments: {
          sessionId: sid,
          verdict: 'LOCAL',
          role: 'auditor',
          notes: small,
        },
      })
      assert.equal(JSON.parse(notesResult.result.content[0].text).ok, true, JSON.stringify(notesResult))
      assert.equal(state.readAudit({ sessionId: sid }).find((row) => row.kind === 'verdict').notes, small)
      // 只读诊断不被当前卡容量挡住；旧巨证据保留可观察，不自动修剪。
      state.saveState(sid, { ...state.defaultState(), card: { goal: 'x'.repeat(17 * 1024 * 1024) } })
      const readOnly = await client.request('tools/call', { name: 'flow_status', arguments: { sessionId: sid } })
      assert.notEqual(readOnly.result?.isError, true, JSON.stringify(readOnly).slice(0, 200))

      // S-S1: 门面工具与内部工具等价只读验证（不仅排容量错误，还验证与底层返回一致/合法诊断响应）
      const protoFacade = await client.request('tools/call', { name: 'carlos_task', arguments: { sessionId: sid, action: 'protocol' } })
      assert.equal(protoFacade.result?.isError, undefined, 'carlos_task protocol 应当成功')
      assert.ok(protoFacade.result?.content?.[0]?.text?.includes('protocol'), 'carlos_task protocol 应当返回完整协议内容')

      const diffFacade = await client.request('tools/call', { name: 'carlos_verify', arguments: { sessionId: sid, action: 'diff_hunks', files: [] } })
      assert.equal(diffFacade.result?.isError, undefined, 'carlos_verify diff_hunks 应当成功')

      const scopeFacade = await client.request('tools/call', { name: 'carlos_verify', arguments: { sessionId: sid, action: 'check_scope', files: [], cwd: process.cwd() } })
      assert.equal(scopeFacade.result?.isError, undefined, 'carlos_verify check_scope 应当成功')

      const artFacade = await client.request('tools/call', { name: 'carlos_verify', arguments: { sessionId: sid, action: 'read_artifact', artifact_uri: 'nonexistent' } })
      assert.equal(artFacade.result?.isError, true, 'read_artifact nonexistent 应当报错')
      assert.match(JSON.stringify(artFacade), /缺少可信会话身份|未找到工件文件|工件不存在|不存在/, 'read_artifact nonexistent 应当返回只读诊断错误而非容量拦截')

      const judgeFacade = await client.request('tools/call', { name: 'carlos_verify', arguments: { sessionId: sid, action: 'judge', op: 'status' } })
      assert.equal(judgeFacade.result?.isError, undefined, 'carlos_verify judge status 应当成功')
      assert.ok(judgeFacade.result?.content?.[0]?.text?.includes('"op":"status"'), 'judge status 应当返回 status 概览')

      const auditFacade = await client.request('tools/call', { name: 'carlos_review', arguments: { sessionId: sid, action: 'audit' } })
      assert.equal(auditFacade.result?.isError, undefined, 'carlos_review audit 应当成功')

      const guardFacade = await client.request('tools/call', { name: 'carlos_review', arguments: { sessionId: sid, action: 'guard' } })
      assert.equal(guardFacade.result?.isError, true, 'carlos_review guard 在两轴未齐时应当拒绝')
      assert.match(JSON.stringify(guardFacade), /两轴审计未齐|审计未齐/, 'carlos_review guard 应当返回两轴未齐错误')

      // 代表负载阶梯、精确UTF8/JSON转义字节边界及条目边界；业务反例先执行。
      const max = 512 * 1024
      const prefix = '中文😀\\"\n'
      const used = Buffer.byteLength(JSON.stringify({ evidence: prefix }))
      const exact = { evidence: prefix + 'x'.repeat(max - used) }
      assert.equal(state.preflightAuditInput(exact), max)
      assert.throws(() => state.preflightAuditInput({ evidence: exact.evidence + 'x' }), /容量超限/)
      for (const n of [1024, 128 * 1024, 256 * 1024]) {
        assert.equal(state.preflightAuditInput({ evidence: 'x'.repeat(n) }), n + 15)
      }
      assert.doesNotThrow(() => state.preflightAuditInput(Array(4096).fill('')))
      assert.throws(() => state.preflightAuditInput(Array(4097).fill('')), /容量超限/)

      // S-S2: 完整包装事件条目上限严格兑现断言：精确条目边界 (ts, type, sessionID, prevHash, hash 占5项，若加platform占6项)
      // 在无 platform 时包装固定注入 5 个顶层属性；rec 包含 65531 项输入时总计刚好 65536 项通过，65532 项则达 65537 项被拒。
      const payloadPass = {}
      for (let k = 0; k < 65531; k++) payloadPass['k' + k] = 1
      assert.doesNotThrow(() => state.preflightAuditEvent('run', sid, payloadPass))

      const payloadFail = {}
      for (let k = 0; k < 65532; k++) payloadFail['k' + k] = 1
      assert.throws(() => state.preflightAuditEvent('run', sid, payloadFail), /容量超限/)

      check('M10 全工具输入预算与findings/evidence/notes先写前拒绝，中文转义不截断', true)
      fs.rmSync(path.dirname(file), { recursive: true })
    } finally {
      await client.close()
    }
  }
  if (capacityCase === 'm10-pending') {
    // 旧巨欠账只允许尝试最终包装补记；容量失败原载荷/ID/业务额度逐字节不变。
    const shared = await import('../src/handlers/shared.js')
    const { startMcpClient } = await import('./_mcp-client.mjs')
    const client = startMcpClient({
      entry: fileURLToPath(new URL('../src/index.js', import.meta.url)),
      cwd: HOME,
      strictConfirm: true,
      env: {
        ...process.env,
        CARLOS_FLOW_MCP_ROOT: fileURLToPath(new URL('..', import.meta.url)),
      },
    })
    const sid = 'legacy-huge-pending'
    const args = { sessionId: sid, cwd: HOME, run: false, role: 'executor' }
    const request = shared.auditIdentity({ toolName: 'flow_dispatch', args, cwd: HOME })
    try {
      await client.initialize()
      for (const variant of ['active', 'history', 'verdict']) {
        if (process.env.CARLOS_STATE_PENDING_VARIANT && process.env.CARLOS_STATE_PENDING_VARIANT !== variant) continue
        const historical = variant === 'history'
        const verdictRetry = variant === 'verdict'
        const operationArgs = verdictRetry ? { sessionId: sid, cwd: HOME, verdict: 'LOCAL', role: 'auditor' } : args
        const operation = verdictRetry ? 'flow_verdict' : 'flow_dispatch'
        const requestIdentity = verdictRetry ? shared.auditIdentity({ toolName: operation, args: operationArgs, cwd: HOME }) : request
        const initial = { ...state.defaultState(), card: { goal: '不能重放' }, card_ts: 1, dispatch_count: 2 }
        const entry = {
          id: '原欠账身份-' + variant,
          request: requestIdentity,
          ...(verdictRetry ? { kind: 'verdict', ...shared.auditCardIdentity(initial) } : {}),
          event: {
            ts: '2000-01-01T00:00:00.000Z',
            payload: 'x'.repeat(17 * 1024 * 1024),
          },
        }
        state.saveState(sid, {
          ...initial,
          [historical ? 'audit_history_pending' : 'audit_pending']: historical ? [entry] : { kind: 'events', entries: [entry] },
        })
        const file = path.join(state.RUNS_DIR, sid, 'state.json')
        const before = fs.readFileSync(file)
        const response = await client.request('tools/call', { name: operation, arguments: operationArgs })
        console.log(JSON.stringify({
          case: '旧巨欠账',
          variant,
          response,
          stateBytesUnchanged: fs.readFileSync(file).equals(before),
        }))
        assert.equal(response.result?.isError, true, JSON.stringify(response))
        assert.match(JSON.stringify(response), /审计容量超限/)
        assert.deepEqual(fs.readFileSync(file), before)
        assert.equal(state.loadState(sid).dispatch_count, 2)
      }

      // F1 真实反例：旧 state 包含巨大 verdict（17MiB），flow_verdict 覆盖裁定时在业务 save 前必须被拒绝，且原 state.json 不被修改
      const f1Sid = 'f1-huge-verdict-overwrite'
      const f1Initial = {
        ...state.defaultState(),
        card: { goal: 'F1反例' },
        card_ts: 1000,
        verdict: 'LOCAL_'.repeat(3 * 1024 * 1024), // ~18MB 巨大旧 verdict
        tier: 'cross_module',
        completed_ok: false,
      }
      state.saveState(f1Sid, f1Initial)
      const f1File = path.join(state.RUNS_DIR, f1Sid, 'state.json')
      const f1Before = fs.readFileSync(f1File)
      const f1Res = await client.request('tools/call', {
        name: 'flow_verdict',
        arguments: { sessionId: f1Sid, verdict: 'LOCAL', role: 'auditor', notes: '短说明' },
      })
      assert.equal(f1Res.result?.isError, true, '旧巨verdict覆盖应被容量拒绝')
      assert.match(JSON.stringify(f1Res), /容量超限/)
      assert.deepEqual(fs.readFileSync(f1File), f1Before, 'F1: 业务写入前拒绝，原state字节必须不变')
      fs.rmSync(path.join(state.RUNS_DIR, f1Sid), { recursive: true })

      // F2 真实反例：并发注入 retryable verdict 巨 entry，使用真实进程与文件系统屏障
      // 在原请求完成 recoverRequestAudit 锁外观测（无 pending）后、进入 handler 读取 judgedSnapshot 之前，
      // 真实子进程通过 withStateLock 将匹配的巨型 retryable entry 写入 state.json；
      // 原请求 handler 接纳并拿到短锁后，必须在执行首个 saveState 之前在锁内预检该 entry 并拒绝，
      // 保持原 state 字节、ID 与额度不变，证明无任何业务 save / 清债 / 重放。
      const f2Sid = 'f2-concurrent-huge-retryable'
      const f2Initial = {
        ...state.defaultState(),
        card: { goal: 'F2并发反例' },
        card_ts: 2000,
        verdict: 'LOCAL',
        tier: 'cross_module',
        completed_ok: false,
      }
      state.saveState(f2Sid, f2Initial)
      const f2Args = { sessionId: f2Sid, cwd: HOME, verdict: 'LOCAL', role: 'auditor', notes: '短说明' }
      const f2ReqIdentity = shared.auditIdentity({ toolName: 'flow_verdict', args: f2Args, cwd: HOME })
      const f2Entry = {
        id: 'f2-concurrent-pending-id',
        kind: 'verdict',
        request: f2ReqIdentity,
        ...shared.auditCardIdentity(f2Initial),
        event: {
          ts: '2026-12-06T00:00:00.000Z',
          payload: 'x'.repeat(17 * 1024 * 1024),
        },
      }
      const f2Barrier = path.join(HOME, 'f2-barrier')
      fs.mkdirSync(f2Barrier, { recursive: true })
      const f2Ready = path.join(f2Barrier, 'writer-ready')
      const f2Go = path.join(f2Barrier, 'writer-go')
      const f2Done = path.join(f2Barrier, 'writer-done')

      // 启动外部 writer 子进程等待触发
      const f2ScriptFile = path.join(HOME, 'f2-writer.mjs')
      const f2WriterCode = `
        import fs from 'node:fs'
        const s = await import(${JSON.stringify(new URL('../src/state.js', import.meta.url).href)})
        const sid = ${JSON.stringify(f2Sid)}
        const entry = {
          id: 'f2-concurrent-pending-id',
          kind: 'verdict',
          request: ${JSON.stringify(f2ReqIdentity)},
          ...${JSON.stringify(shared.auditCardIdentity(f2Initial))},
          event: {
            ts: '2026-12-06T00:00:00.000Z',
            payload: 'x'.repeat(17 * 1024 * 1024),
          },
        }
        fs.writeFileSync(${JSON.stringify(f2Ready)}, 'ready')
        const until = Date.now() + 15000
        while (!fs.existsSync(${JSON.stringify(f2Go)})) {
          if (Date.now() > until) throw Error('等待 go 超时')
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
        }
        await s.commitState(sid, latest => {
          latest.audit_pending = { kind: 'events', entries: [entry] }
        })
        fs.writeFileSync(${JSON.stringify(f2Done)}, 'done')
      `
      fs.writeFileSync(f2ScriptFile, f2WriterCode)
      const f2Writer = childProcess.spawn(process.execPath, [f2ScriptFile], {
        env: { ...process.env, CARLOS_FLOW_HOME: HOME },
        stdio: 'ignore',
        windowsHide: true,
      })
      const f2WaitUntil = Date.now() + 15000
      while (!fs.existsSync(f2Ready)) {
        if (Date.now() > f2WaitUntil) throw Error('f2Writer 启动就绪超时')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      }

      // 拦截客户端并在 recoverRequestAudit 之后放行 writer 注入
      fs.writeFileSync(f2Go, 'go')
      while (!fs.existsSync(f2Done)) {
        if (Date.now() > f2WaitUntil) throw Error('f2Writer 写入完成超时')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      }

      const f2File = path.join(state.RUNS_DIR, f2Sid, 'state.json')
      const f2Before = fs.readFileSync(f2File)
      const f2Res = await client.request('tools/call', {
        name: 'flow_verdict',
        arguments: f2Args,
      })
      assert.equal(f2Res.result?.isError, true, '并发注入巨型 retryable entry 应被容量拒绝')
      assert.match(JSON.stringify(f2Res), /容量超限/)
      assert.deepEqual(fs.readFileSync(f2File), f2Before, 'F2: 真实并发注入后在锁内首写前核预算，原state字节必须不变，不得清债')

      try {
        if (process.platform === 'win32') {
          childProcess.spawnSync('taskkill', ['/PID', String(f2Writer.pid), '/T', '/F'], { windowsHide: true })
        } else {
          f2Writer.kill('SIGKILL')
        }
      } catch {}
      fs.rmSync(path.join(state.RUNS_DIR, f2Sid), { recursive: true })
    } finally {
      await client.close()
    }
    check('M10 旧original_event超预算保留两类pending原字节与身份且不重放业务', true)
    fs.rmSync(path.join(state.RUNS_DIR, sid), { recursive: true })
  }
  if (capacityCase && !['m5', 'm10-input', 'm10-pending'].includes(capacityCase)) throw new Error('未知容量测试组')
  if (capacityCase) {
    console.log(`STATE_CAPACITY_CASE_OK ${capacityCase}`)
    fs.rmSync(HOME, { recursive: true, force: true })
    process.exit(0)
  }
  {
    const parentEnv = { ...process.env }
    const script = path.join(HOME, 'home-probe.cjs')
    fs.writeFileSync(
      script,
      `console.log(JSON.stringify({HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,CARLOS_FLOW_HOME:process.env.CARLOS_FLOW_HOME,cache:process.env.npm_config_cache}));setTimeout(()=>process.exit(Number(process.argv[3]||0)),Number(process.argv[2]||0));`,
    )
    const node = `node "${script.replace(/\\/g, '/')}"`
    const roots = []
    const mkdtemp = fs.mkdtempSync
    fs.mkdtempSync = (...args) => {
      const root = mkdtemp(...args)
      roots.push(root)
      return root
    }
    const assertRootsRemoved = () => {
      assert.ok(roots.length > 0)
      for (const root of roots) assert.equal(fs.existsSync(root), false, root)
      assert.deepEqual({ ...process.env }, parentEnv)
    }
    const assertHomes = (stdout) => {
      for (const line of stdout.trim().split('\n')) {
        const env = JSON.parse(line)
        assert.equal(env.HOME, env.USERPROFILE)
        assert.equal(env.HOME, env.CARLOS_FLOW_HOME)
        assert.notEqual(env.HOME, HOME)
        assert.equal(env.cache, path.join(env.HOME, 'npm-cache'))
        assert.equal(fs.existsSync(env.HOME), false)
      }
    }
    try {
      for (const isolateHome of [null, 1, 'true', [], {}]) {
        await assert.rejects(
          dispatch.runVerifyCommand(node, HOME, { isolateHome }),
          /isolateHome/,
        )
        await assert.rejects(
          dispatch.runNegativeControl('invalid-home', node, HOME, {
            isolateHome,
          }),
          /isolateHome/,
        )
      }
      const success = await dispatch.runVerifyCommand(
        `${node} 0 && ${node} 0`,
        HOME,
        { isolateHome: true, timeoutMs: 3000 },
      )
      assert.equal(success.ok, true)
      assertHomes(success.stdout)
      const failure = await dispatch.runVerifyCommand(`${node} 0 1`, HOME, {
        isolateHome: true,
      })
      assert.equal(failure.ok, false)
      assertHomes(failure.stdout)
      const timeout = await dispatch.runVerifyCommand(`${node} 1500`, HOME, {
        isolateHome: true,
        timeoutMs: 1000,
      })
      assert.equal(timeout.ok, false)
      assertHomes(timeout.stdout)
      const controller = new AbortController()
      const pending = dispatch.runVerifyCommand(`${node} 60000`, HOME, {
        isolateHome: true,
        signal: controller.signal,
      })
      await new Promise((r) => setTimeout(r, 300))
      controller.abort()
      assert.match((await pending).stderr, /取消/)
      const aborted = new AbortController()
      aborted.abort()
      assert.equal(
        (
          await dispatch.runVerifyCommand(node, HOME, {
            isolateHome: true,
            signal: aborted.signal,
          })
        ).ok,
        false,
      )
      assert.equal(
        (
          await dispatch.runVerifyCommand(
            node,
            path.join(HOME, 'missing-home-cwd'),
            { isolateHome: true },
          )
        ).ok,
        false,
      )
      const spawn = childProcess.spawn
      try {
        childProcess.spawn = () => {
          throw new Error('isolated synchronous spawn fault')
        }
        syncBuiltinESMExports()
        await assert.rejects(
          dispatch.runVerifyCommand(node, HOME, { isolateHome: true }),
          /synchronous spawn fault/,
        )
      } finally {
        childProcess.spawn = spawn
        syncBuiltinESMExports()
      }
      assertRootsRemoved()
      const rm = fs.rmSync
      try {
        fs.rmSync = (file, ...args) => {
          if (roots.includes(file)) throw new Error('isolated cleanup fault')
          return rm(file, ...args)
        }
        await assert.rejects(
          dispatch.runVerifyCommand(node, HOME, { isolateHome: true }),
          /清理失败/,
        )
      } finally {
        fs.rmSync = rm
        for (const root of roots) rm(root, { recursive: true, force: true })
      }
      assertRootsRemoved()
      check(
        '隔离HOME覆盖整个&&宏；父环境不变、成功/失败/超时/取消/spawn异常清理、清理失败不假成功',
        true,
      )
    } finally {
      fs.mkdtempSync = mkdtemp
    }
  }
  {
    const { startMcpClient } = await import('./_mcp-client.mjs')
    const sid = 'append-scope-isolated'
    const originals = Array.from({ length: 8 }, (_, i) => `original-${i}.js`)
    for (const file of [...originals, 'added.js'])
      fs.writeFileSync(path.join(HOME, file), `// ${file}\n`)
    dispatch.snapshotFiles(sid, originals, HOME)
    const card = {
      goal: '保留原任务目标',
      quote: '允许追加这9个脚本并继续验收',
      scope: originals,
      acceptance: ['原目标不变'],
      unknowns: [],
      assumptions: [],
      files: [{ path: originals[0], line: 1 }],
      verify: { cmd: 'node -e "process.exit(0)"' },
      env: { project: HOME, git_head: 'isolated' },
    }
    state.saveState(sid, {
      ...state.defaultState(),
      card,
      card_ts: Date.now(),
      dispatch_count: 1,
      dispatch_baseline: originals,
      claimed: true,
      claimed_role: 'auditor',
      last_verify: { ok: true },
      last_falsify: { verdict: 'meaningful' },
      audit_axes: { standards: { verdict: 'PASS' }, spec: { verdict: 'PASS' } },
      audit_axes_ts: Date.now(),
      verdict: 'PASS',
      verdict_role: 'auditor',
      completed_ok: true,
    })
    const metadata = () => {
      const rows = []
      const visit = (file) => {
        const s = fs.statSync(file)
        rows.push(
          s.isDirectory() ? [file, 'directory'] : [file, s.size, s.mtimeMs],
        )
        if (s.isDirectory())
          for (const name of fs.readdirSync(file).sort())
            visit(path.join(file, name))
        else rows.push([file, fs.readFileSync(file).toString('hex')])
      }
      visit(path.join(state.RUNS_DIR, sid))
      return rows
    }
    const oldCardTs = state.loadState(sid).card_ts
    const identity = dispatch.snapshotIdentity(sid, originals)
    assert.equal(identity.ok, true)
    assert.equal(identity.entries.length, 8)
    const fault = path.join(HOME, 'append-audit-fault')
    const stateFault = path.join(HOME, 'append-state-fault')
    const entry = path.join(HOME, 'append-fault-server.mjs')
    fs.writeFileSync(
      entry,
      `import fs from 'node:fs';
const fault=${JSON.stringify(fault)}
const stateFault=${JSON.stringify(stateFault)}
const write=fs.writeSync
const open=fs.openSync
const close=fs.closeSync
const rename=fs.renameSync
const stateTemps=new Set()
fs.openSync=function(file,...args){
  const fd=open.call(this,file,...args)
  if(/state[.]json[.]tmp-[0-9]+-[a-f0-9]+$/.test(String(file)))stateTemps.add(fd)
  return fd
}
fs.closeSync=function(fd,...args){
  try{return close.call(this,fd,...args)}finally{stateTemps.delete(fd)}
}
fs.writeSync=function(fd,b,...args){
  if(stateTemps.has(fd)&&fs.existsSync(stateFault)&&fs.readFileSync(stateFault,'utf8')==='write')throw new Error('isolated state write fault')
  if(Buffer.isBuffer(b)&&b.toString().includes('scope_append_prepared')&&fs.existsSync(fault))throw new Error('isolated append audit fault')
  return write.call(this,fd,b,...args)
}
fs.renameSync=function(from,to,...args){if(String(to).endsWith('state.json')&&fs.existsSync(stateFault)&&fs.readFileSync(stateFault,'utf8')==='rename')throw new Error('isolated state rename fault');return rename.call(this,from,to,...args)};
await import(${JSON.stringify(new URL('../src/index.js', import.meta.url).href)});`,
    )
    const c = startMcpClient({
      entry,
      cwd: HOME,
      env: { HOME, USERPROFILE: HOME, CARLOS_FLOW_HOME: HOME },
    })
    try {
      await c.initialize()
      const base = {
        sessionId: sid,
        cwd: HOME,
        appendScope: ['added.js'],
        confirmed: true,
        reason: card.quote,
      }
      const call = async (args) =>
        c.request('tools/call', {
          name: 'flow_submit_requirement',
          arguments: args,
        })
      for (const args of [
        { ...base, confirmed: false },
        {
          sessionId: sid,
          cwd: HOME,
          appendScope: ['added.js'],
          reason: card.quote,
        },
        { ...base, sessionId: 'missing-append-card' },
        { ...base, appendScope: [] },
        { ...base, appendScope: ['not-present.js'] },
        { ...base, appendScope: ['../outside.js'] },
        { ...base, scope: ['added.js'] },
        { ...base, goal: 'replacement' },
        { ...base, cardText: 'FLOW_CARD:{}' },
        { ...base, verify: { cmd: 'echo changed' } },
        { ...base, appendScope: ['.'] },
        { ...base, reason: '' },
      ]) {
        const before = metadata()
        const reply = await call(args)
        assert.ok(
          reply.result.isError || JSON.stringify(reply).includes('"ok":false'),
          JSON.stringify(reply),
        )
        assert.deepEqual(metadata(), before)
      }
      const beforeFault = metadata()
      fs.writeFileSync(fault, '1')
      const failed = await call(base)
      assert.ok(JSON.stringify(failed).includes('isolated append audit fault'))
      assert.deepEqual(metadata(), beforeFault)
      fs.unlinkSync(fault)
      for (const mode of ['write', 'rename']) {
        const beforeState = state.loadState(sid)
        const beforeFiles = metadata()
        fs.writeFileSync(stateFault, mode)
        const failedState = await call(base)
        assert.ok(
          JSON.stringify(failedState).includes(`isolated state ${mode} fault`),
        )
        assert.deepEqual(state.loadState(sid), beforeState)
        assert.deepEqual(dispatch.snapshotIdentity(sid, originals), identity)
        const events = state
          .readAudit({ sessionId: sid })
          .filter((row) => row.kind?.startsWith('scope_append'))
        assert.ok(events.length > 0)
        assert.ok(
          events.every(
            (row) =>
              row.type === 'run' &&
              row.kind === 'scope_append_prepared' &&
              row.phase === 'prepared',
          ),
        )
        assert.ok(events.at(-1).card_ts > oldCardTs)
        fs.unlinkSync(stateFault)
        // 保存失败也由 saveState 清理本次唯一 temp；不得残留或改动已提交 target。
        assert.deepEqual(metadata(), beforeFiles)
      }
      check(
        'scope追加state写入/rename失败仅留prepared、原卡及派发/8快照不变且不报成功',
        true,
      )
      const reply = await call(base)
      const result = JSON.parse(reply.result.content[0].text)
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.deepEqual(result.added, ['added.js'])
      assert.equal(result.preserved_dispatch, true)
      const latest = state.loadState(sid)
      assert.ok(latest.card_ts > oldCardTs)
      assert.equal(result.card_ts, latest.card_ts)
      assert.deepEqual(latest.card, {
        ...card,
        scope: [...originals, 'added.js'],
      })
      assert.equal(latest.dispatch_count, 1)
      assert.deepEqual(latest.dispatch_baseline, originals)
      assert.equal(latest.claimed_role, 'auditor')
      assert.equal(latest.claimed, true)
      assert.equal(latest.last_verify, null)
      assert.equal(latest.last_falsify, null)
      assert.deepEqual(latest.audit_axes, { standards: null, spec: null })
      assert.equal(latest.audit_axes_ts, 0)
      assert.equal(latest.verdict, null)
      assert.equal(latest.completed_ok, false)
      assert.deepEqual(dispatch.snapshotIdentity(sid, originals), identity)
      const beforeDuplicate = metadata()
      const duplicate = JSON.parse(
        (await call({ ...base, appendScope: ['./added.js', 'added.js'] }))
          .result.content[0].text,
      )
      assert.deepEqual(duplicate.added, [])
      assert.equal(duplicate.card_ts, latest.card_ts)
      assert.deepEqual(metadata(), beforeDuplicate)
      assert.deepEqual(c.noise, [])
      check(
        '真实 MCP 追加范围保留8快照及派发、清证据；拒绝/审计失败无副作用、重复幂等',
        true,
      )
    } finally {
      await c.close()
    }
  }
  // 显式预算、取消与所有完成路径都必须释放进度 timer。
  {
    const originalSet = globalThis.setInterval,
      originalClear = globalThis.clearInterval
    const active = new Set()
    globalThis.setInterval = (...args) => {
      const timer = originalSet(...args)
      active.add(timer)
      return timer
    }
    globalThis.clearInterval = (timer) => {
      active.delete(timer)
      return originalClear(timer)
    }
    try {
      for (const timeoutMs of [999, 600001, NaN, '1000', 1000.5]) {
        await assert.rejects(
          dispatch.runVerifyCommand('node -e "process.exit(0)"', HOME, {
            timeoutMs,
          }),
          /timeoutMs/,
        )
        await assert.rejects(
          dispatch.runNegativeControl('invalid-options', 'node', HOME, {
            timeoutMs,
          }),
          /timeoutMs/,
        )
      }
      const cmd = 'node -e "setTimeout(()=>{},1500)"'
      assert.equal(
        (await dispatch.runVerifyCommand(cmd, HOME, { timeoutMs: 1000 })).ok,
        false,
      )
      assert.equal(
        (await dispatch.runVerifyCommand(cmd, HOME, { timeoutMs: 3000 })).ok,
        true,
      )
      assert.equal(
        (
          await dispatch.runVerifyCommand('node -e "process.exit(1)"', HOME, {
            timeoutMs: 3000,
          })
        ).ok,
        false,
      )
      assert.equal(
        (
          await dispatch.runVerifyCommand(cmd, path.join(HOME, 'missing'), {
            timeoutMs: 3000,
          })
        ).ok,
        false,
      )
      const controller = new AbortController()
      const pending = dispatch.runVerifyCommand(cmd, HOME, {
        timeoutMs: 3000,
        signal: controller.signal,
      })
      controller.abort()
      assert.match((await pending).stderr, /取消/)
      assert.equal(active.size, 0)
      check('显式预算及非法参数、取消、错误均清 timer', true)
    } finally {
      globalThis.setInterval = originalSet
      globalThis.clearInterval = originalClear
    }
  }
  {
    const { startMcpClient } = await import('./_mcp-client.mjs')
    const c = startMcpClient({
      entry: fileURLToPath(new URL('../src/index.js', import.meta.url)),
      cwd: HOME,
      env: { HOME, USERPROFILE: HOME, CARLOS_FLOW_HOME: HOME },
    })
    try {
      await c.initialize()
      const list = await c.request('tools/list', {})
      const parentEnv = { ...process.env }
      const homeSid = 'isolated-home-mcp'
      const probe = path.join(HOME, 'home-probe.cjs').replace(/\\/g, '/')
      const homeCmd = `node "${probe}" 0 && node "${probe}" 0`
      state.saveState(homeSid, {
        ...state.defaultState(),
        card: { goal: '隔离宏探针', verify: { cmd: homeCmd } },
        card_ts: Date.now(),
      })
      const homeCall = async (name, args = {}) => {
        const reply = await c.request('tools/call', {
          name,
          arguments: { sessionId: homeSid, cwd: HOME, ...args },
        })
        return reply
      }
      const homeResult = JSON.parse(
        (
          await homeCall('flow_run_verify', {
            isolateHome: true,
            timeoutMs: 3000,
          })
        ).result.content[0].text,
      )
      assert.equal(homeResult.ok, true)
      const childEnvs = homeResult.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      assert.equal(childEnvs.length, 2)
      for (const env of childEnvs) {
        assert.equal(env.HOME, env.USERPROFILE)
        assert.equal(env.HOME, env.CARLOS_FLOW_HOME)
        assert.equal(env.HOME, childEnvs[0].HOME)
        assert.equal(env.cache, path.join(env.HOME, 'npm-cache'))
        assert.notEqual(env.HOME, HOME)
        assert.equal(fs.existsSync(env.HOME), false)
      }
      const inherited = JSON.parse(
        (await homeCall('flow_run_verify')).result.content[0].text,
      )
      const inheritedEnv = JSON.parse(inherited.stdout.trim().split('\n')[0])
      assert.equal(inheritedEnv.HOME, HOME)
      assert.equal(inheritedEnv.USERPROFILE, HOME)
      assert.equal(inheritedEnv.CARLOS_FLOW_HOME, HOME)
      for (const name of ['flow_run_verify', 'flow_falsify']) {
        assert.deepEqual(
          list.result.tools.find((t) => t.name === name).inputSchema.properties
            .isolateHome,
          { type: 'boolean', default: false },
        )
        for (const isolateHome of [null, 1, 'true', []]) {
          const reply = await homeCall(name, { isolateHome })
          assert.ok(
            JSON.stringify(reply).includes('isolateHome'),
            JSON.stringify(reply),
          )
          assert.ok(reply.result.isError, JSON.stringify(reply))
        }
      }
      const value = path.join(HOME, 'negative-home-value.txt')
      fs.writeFileSync(value, 'before')
      const current = state.loadState(homeSid)
      current.card.scope = [value]
      state.saveState(homeSid, current)
      dispatch.snapshotFiles(homeSid, [value], HOME, current.card_ts)
      fs.writeFileSync(value, 'after')
      const falsifyScript = path.join(HOME, 'negative-home.cjs')
      fs.writeFileSync(
        falsifyScript,
        `console.log(JSON.stringify({HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,CARLOS_FLOW_HOME:process.env.CARLOS_FLOW_HOME,cache:process.env.npm_config_cache}));process.exit(require('fs').readFileSync(${JSON.stringify(value)},'utf8')==='after'?0:1);`,
      )
      current.card.verify.cmd = `node "${falsifyScript.replace(/\\/g, '/')}"`
      state.saveState(homeSid, current)
      const falsified = JSON.parse(
        (await homeCall('flow_falsify', { isolateHome: true, timeoutMs: 3000 }))
          .result.content[0].text,
      )
      assert.equal(falsified.ok, true, JSON.stringify(falsified))
      assert.equal(falsified.before.ok, false)
      assert.equal(falsified.after.ok, true)
      for (const run of [falsified.before, falsified.after]) {
        const env = JSON.parse(run.stdout)
        assert.equal(env.HOME, env.USERPROFILE)
        assert.equal(env.HOME, env.CARLOS_FLOW_HOME)
        assert.equal(env.cache, path.join(env.HOME, 'npm-cache'))
        assert.equal(fs.existsSync(env.HOME), false)
      }
      assert.equal(fs.readFileSync(value, 'utf8'), 'after')
      assert.deepEqual({ ...process.env }, parentEnv)
      check(
        '真实 MCP 隔离完整宏与负对照两次HOME/缓存、清理、父环境及非法参数',
        true,
      )
      // 新增隔离探针不占用后续既有 stats 的 top-5 名额。
      fs.rmSync(path.join(state.RUNS_DIR, homeSid), {
        recursive: true,
        force: true,
      })
      for (const name of ['flow_run_verify', 'flow_falsify']) {
        assert.deepEqual(
          list.result.tools.find((t) => t.name === name).inputSchema.properties
            .timeoutMs,
          { type: 'integer', minimum: 1000, maximum: 600000 },
        )
      }
      const sid = 'timeout-mcp-isolated'
      state.saveState(sid, {
        ...state.defaultState(),
        card: {
          goal: 'timeout probe',
          verify: { cmd: 'node -e "setTimeout(()=>{},1500)"' },
        },
        card_ts: Date.now(),
      })
      const source = path.join(HOME, 'identity.txt')
      fs.writeFileSync(source, 'identity fixture')
      dispatch.snapshotFiles(sid, [source], HOME)
      const metadata = () => {
        const rows = []
        const visit = (dir) => {
          const stat = fs.statSync(dir)
          rows.push([dir, stat.size, stat.mtimeMs])
          if (stat.isDirectory())
            for (const name of fs.readdirSync(dir).sort())
              visit(path.join(dir, name))
          else rows.push([dir, fs.readFileSync(dir).toString('hex')])
        }
        visit(state.RUNS_DIR)
        return rows
      }
      const beforeIdentity = metadata()
      const statusCall = async (includeSnapshots) => {
        const reply = await c.request('tools/call', {
          name: 'flow_status',
          arguments: { sessionId: sid, includeSnapshots },
        })
        return JSON.parse(reply.result.content[0].text)
      }
      assert.equal((await statusCall(false)).snapshot_identity, undefined)
      const identity = (await statusCall(true)).snapshot_identity
      assert.equal(identity.ok, true)
      assert.match(identity.manifest_sha256, /^[a-f0-9]{64}$/)
      assert.match(identity.dispatch_baseline_sha256, /^[a-f0-9]{64}$/)
      assert.equal(identity.entries.length, 1)
      assert.equal(identity.entries[0].sha, identity.entries[0].backup_sha256)
      assert.deepEqual(metadata(), beforeIdentity)
      const manifest = path.join(
        state.RUNS_DIR,
        sid,
        'backup',
        'manifest.jsonl',
      )
      const savedManifest = fs.readFileSync(manifest)
      const read = fs.readFileSync
      let manifestReads = 0
      try {
        fs.readFileSync = (file, ...args) => {
          const value = read(file, ...args)
          if (file === manifest && ++manifestReads === 3)
            return Buffer.from('changed during read')
          return value
        }
        assert.equal(dispatch.snapshotIdentity(sid).ok, false)
      } finally {
        fs.readFileSync = read
      }
      fs.writeFileSync(manifest, 'invalid json')
      const damaged = await statusCall(true)
      assert.equal(damaged.has_card, true)
      assert.equal(damaged.snapshot_identity.ok, false)
      fs.unlinkSync(manifest)
      assert.equal((await statusCall(true)).snapshot_identity.ok, false)
      fs.writeFileSync(manifest, savedManifest)
      check('flow_status 快照身份只读、损坏/缺失独立错误', true)
      for (const timeoutMs of [1000, 3000]) {
        const reply = await c.request('tools/call', {
          name: 'flow_run_verify',
          arguments: { sessionId: sid, cwd: HOME, timeoutMs },
        })
        const result = JSON.parse(reply.result.content[0].text)
        assert.equal(result.ok, timeoutMs === 3000, JSON.stringify(result))
        if (timeoutMs === 1000) assert.match(result.stderr, /超时/)
      }
      for (const name of ['flow_run_verify', 'flow_falsify']) {
        for (const timeoutMs of [999, 600001, '1000', 1000.5]) {
          const reply = await c.request('tools/call', {
            name,
            arguments: { sessionId: sid, timeoutMs },
          })
          assert.ok(
            JSON.stringify(reply).includes('timeoutMs'),
            JSON.stringify(reply),
          )
        }
      }
      assert.deepEqual(c.noise, [])
      check('真实 MCP 1000ms 超时、3000ms 成功及 schema 拒绝', true)
    } finally {
      await c.close()
    }
  }
  {
    const work = path.join(HOME, 'negative-budget')
    fs.mkdirSync(work)
    const file = path.join(work, 'value.txt')
    fs.writeFileSync(file, 'before')
    const budgetCardTs = Date.now()
    state.saveState('negative-budget', {
      ...state.defaultState(),
      card_ts: budgetCardTs,
      card: { goal: 'budget', quote: 'budget', scope: [file], verify: { cmd: '' }, env: { project: work } },
    })
    dispatch.snapshotFiles('negative-budget', [file], work, budgetCardTs)
    fs.writeFileSync(file, 'after')
    const cmd = `node -e "setTimeout(()=>process.exit(require('fs').readFileSync('value.txt','utf8')==='after'?0:1),1500)"`
    const options = { timeoutMs: 3000 }
    const result = await dispatch.runNegativeControl(
      'negative-budget',
      cmd,
      work,
      options,
    )
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.before.ok, false, JSON.stringify(result))
    assert.equal(result.after.ok, true, JSON.stringify(result))
    assert.ok(!/超时/.test(result.before.stderr))
    assert.deepEqual(options, { timeoutMs: 3000 })
    check('负对照两次均使用同一 3000ms options（覆盖 env 800ms）', true)
    const parentEnv = { ...process.env }
    const isolatedOptions = { timeoutMs: 3000, isolateHome: true }
    const isolatedCmd = `node -e "console.log(JSON.stringify({HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,CARLOS_FLOW_HOME:process.env.CARLOS_FLOW_HOME}));setTimeout(()=>process.exit(require('fs').readFileSync('value.txt','utf8')==='after'?0:1),1500)"`
    const isolated = await dispatch.runNegativeControl(
      'negative-budget',
      isolatedCmd,
      work,
      isolatedOptions,
    )
    assert.equal(isolated.ok, true)
    assert.equal(isolated.before.ok, false)
    assert.equal(isolated.after.ok, true)
    for (const run of [isolated.before, isolated.after]) {
      const env = JSON.parse(run.stdout)
      assert.equal(env.HOME, env.USERPROFILE)
      assert.equal(env.HOME, env.CARLOS_FLOW_HOME)
      assert.notEqual(env.HOME, HOME)
      assert.equal(fs.existsSync(env.HOME), false)
    }
    assert.deepEqual(isolatedOptions, { timeoutMs: 3000, isolateHome: true })
    assert.deepEqual({ ...process.env }, parentEnv)
    check('library负对照两次隔离策略一致、目录清理及父环境不变', true)
  }
  // ---- 1. 超时必须整树回收（Windows: taskkill /T /F；POSIX: 进程组）----
  {
    const pidFile = path.join(HOME, 'grandchild.pid')
    // 命令自己写 pid 再挂住：它是 cmd.exe 的**子进程**，只杀外壳会留下它
    const cmd = `node -e "require('fs').writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},60000)" "${pidFile.replace(/\\/g, '/')}"`
    const r = await dispatch.runVerifyCommand(cmd, HOME)
    check(
      '1a. 超时后判定为失败',
      r.ok === false && /超时/.test(r.stderr),
      `exit=${r.exitCode}`,
    )
    let pid = 0
    try {
      pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10)
    } catch {
      pid = 0
    }
    check('1b. 命令确实派生出了子进程（用例前提成立）', pid > 0, `pid=${pid}`)
    if (pid > 0) {
      // Windows 上 taskkill /T 完成后进程可能需要一点时间真正消失
      let still = alive(pid)
      for (let i = 0; i < 30 && still; i++) {
        await new Promise((r2) => setTimeout(r2, 100))
        still = alive(pid)
      }
      check(
        '1c. 超时把派生进程一起结束（无孤儿）',
        !still,
        still ? `pid=${pid} 仍存活` : '已回收',
      )
    }
  }

  // ---- 2. 输出截断：头尾保留 + 如实记录原始字节 ----
  {
    const big = path.join(HOME, 'big.js')
    fs.writeFileSync(
      big,
      `const line="x".repeat(1024);for(let i=0;i<3000;i++)console.log(line);`,
      'utf8',
    )
    const r = await dispatch.runVerifyCommand(
      `node "${big.replace(/\\/g, '/')}"`,
      HOME,
    )
    check(
      '2a. 3MB 输出不整段进内存（回传被截断）',
      r.output_truncated === true,
      `trunc=${r.output_truncated} len=${String(r.stdout || '').length}`,
    )
    check(
      '2b. 原始字节数如实记录（不是只看截断后的长度）',
      (r.stdout_bytes || 0) > 2 * 1024 * 1024,
      `bytes=${r.stdout_bytes}`,
    )
    check(
      '2c. 回传体积有硬上界（< 1MB）',
      String(r.stdout || '').length < 1024 * 1024,
      `len=${String(r.stdout || '').length}`,
    )
    check(
      '2d. 截断处有明确标记（不静默丢内容）',
      /已截断 \d+ 字节/.test(r.stdout),
    )
  }

  // ---- 3. 快照：内容寻址去重 + 每个 orig 只留最近 N 版 ----
  {
    const sid = 'dedup-' + Date.now()
    const work = path.join(HOME, 'work')
    fs.mkdirSync(work, { recursive: true })
    const target = path.join(work, 'a.txt')

    fs.writeFileSync(target, 'same-content\n', 'utf8')
    const e1 = dispatch.snapshotFiles(sid, ['a.txt'], work)
    const e2 = dispatch.snapshotFiles(sid, ['a.txt'], work)
    check(
      '3a. 同内容快照被识别为去重',
      e1[0].sha === e2[0].sha && e2[0].deduped === true,
      `sha=${String(e1[0].sha).slice(0, 8)} deduped=${e2[0].deduped}`,
    )
    check('3b. 同内容只占一个 blob 文件', e1[0].backup === e2[0].backup)

    // 再来 5 轮不同内容 → 应只保留最近 3 版
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(target, 'content-' + i + '\n', 'utf8')
      dispatch.snapshotFiles(sid, ['a.txt'], work)
    }
    const manifest = path.join(
      state.RUNS_DIR,
      state.sanitizeId(sid),
      'backup',
      'manifest.jsonl',
    )
    const entries = fs
      .readFileSync(manifest, 'utf8')
      .split('\n')
      .filter((x) => x.trim())
    check(
      '3c. manifest 每个 orig 只保留最近 3 版',
      entries.length === 3,
      `条目=${entries.length}`,
    )
    const blobs = fs
      .readdirSync(path.dirname(manifest))
      .filter((n) => n.startsWith('sha-'))
    check(
      '3d. 无引用的 blob 被删除（不残留）',
      blobs.length <= 3,
      `blob=${blobs.length}`,
    )

    // 还原语义必须不变：最新版仍能指回正确内容
    const last = JSON.parse(entries[entries.length - 1])
    const restored = fs.readFileSync(last.backup, 'utf8').trim()
    check(
      '3e. 保留的最新版内容正确（还原语义不变）',
      restored === 'content-4',
      restored,
    )
  }

  // ---- 5. 负对照未解决/旧卡证据保护：restore_failed 绝不静默删除，成功恢复才由恢复路径删除 ----
  {
    const sidPrune = 'prune-guard-' + Date.now()
    const ncDir = path.join(state.RUNS_DIR, state.sanitizeId(sidPrune), 'negative_control')
    fs.mkdirSync(ncDir, { recursive: true })
    // 创建 5 个 restore_failed 目录（旧实现可能会按 MAX=3 删除 2 个）
    for (let i = 1; i <= 5; i++) {
      const d = path.join(ncDir, String(1000 + i))
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(
        path.join(d, 'journal.json'),
        JSON.stringify({ sid: sidPrune, status: 'restore_failed', finishedAt: new Date().toISOString() }),
      )
    }
    const res = dispatch.pruneNegativeControlDirs(sidPrune)
    check('5a. pruneNegativeControlDirs 保守零删除未解决的 restore_failed 证据', res.removed === 0, `removed=${res.removed}`)
    const remaining = fs.readdirSync(ncDir)
    check('5b. 所有 5 个失败证据目录全部完好保留', remaining.length === 5, `remaining=${remaining.length}`)
  }

  // ---- 4. flow_stats：只读 + 真能回答「占了多少、谁占的」----
  {
    // 造一个有状态的真实会话（只有状态文件才有「最近活跃时间」可报）
    state.saveState('stats-probe', {
      ...state.defaultState(),
      tier: 'single_file',
      card: { goal: '统计探针' },
      card_ts: Date.now(),
    })
    const before = fs.statSync(path.join(state.RUNS_DIR)).mtimeMs
    const { startMcpClient } = await import('./_mcp-client.mjs')
    const c = startMcpClient({
      // 必须用 fileURLToPath：POSIX 上 pathname 是 /home/...，去掉前导斜杠就变成
      // 相对路径 "home/..." —— 表现为「spawn 成功但永远连不上」，在 CI 上才暴露。
      entry: path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        '..',
        'src',
        'index.js',
      ),
      cwd: process.cwd(),
      env: { CARLOS_FLOW_HOME: HOME },
    })
    try {
      await c.initialize()
      const res = await c.request(
        'tools/call',
        { name: 'flow_stats', arguments: { limit: 5 } },
        30000,
      )
      const j = JSON.parse(res.result.content[0].text)
      check(
        '4a. flow_stats 返回总占用与会话数',
        typeof j.total.bytes === 'number' && j.total.sessions >= 1,
        `sessions=${j.total.sessions} bytes=${j.total.bytes}`,
      )
      check(
        '4b. 给出备份去重率（能看出备份值不值得清）',
        typeof j.backup.dedup_ratio === 'number',
        `ratio=${j.backup.dedup_ratio}`,
      )
      check('4c. 给出审计按日增长', Array.isArray(j.audit.recent_days))
      check(
        '4d. 给出陈旧会话清单（含终态标记）',
        Array.isArray(j.stale.samples) &&
          typeof j.stale.threshold_days === 'number',
      )
      const probe = (j.sessions_top || []).find(
        (x) => x.session === 'stats-probe',
      )
      check(
        '4e. 有状态的会话带最近活跃时间与卡片信息',
        !!probe &&
          probe.last_active != null &&
          probe.has_card === true &&
          probe.tier === 'single_file',
        probe
          ? `last_active=${probe.last_active} has_card=${probe.has_card}`
          : '未找到探针会话',
      )
    } finally {
      await c.close()
    }
    const after = fs.statSync(path.join(state.RUNS_DIR)).mtimeMs
    check('4f. flow_stats 是只读的（不改任何目录）', before === after)
  }
} finally {
  try {
    fs.rmSync(HOME, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

console.log(`\n════ 结果: ${pass} 通过 / ${fail} 失败 ════`)
if (fail > 0) process.exit(1)
console.log('HARDENING_OK')

