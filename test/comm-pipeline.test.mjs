import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'comm-pipeline-'))
process.env.CARLOS_FLOW_HOME = home
const work = path.join(home, 'work')
fs.mkdirSync(work)

import { createFacadeTools } from '../src/handlers/facade.js'
import { startMcpClient } from './_mcp-client.mjs'

// 故障注入：每一步收到非 JSON 回执都必须失败关闭，不能继续派发。
for (const [index, step] of ['submit', 'claim', 'dispatch'].entries()) {
  const calls = []
  const task = createFacadeTools(async name => {
    calls.push(name)
    return { content: [{ type: 'text', text: calls.length === index + 1 ? 'broken-json' : '{"ok":true}' }] }
  }).find(t => t.name === 'carlos_task')
  const res = await task.handler({ action: 'pipeline_start', sessionId: 'injected' })
  const data = JSON.parse(res.content[0].text)
  assert.equal(data.ok, false, `${step} 非 JSON 必须失败关闭`)
  assert.equal(res.isError, true)
  assert.equal(data.failed_step, step)
  assert.equal(calls.length, index + 1, '失败后不得调用后续工具')
}

const client = startMcpClient({
  entry: path.join(root, 'src/index.js'),
  cwd: work,
  env: {
    CARLOS_FLOW_HOME: home,
  },
})

try {
  await client.initialize()

  // 1. 正常全链路走通测试 (pipeline_start)
  const script1 = path.join(work, 'task-pipeline-ok.mjs')
  fs.writeFileSync(script1, 'console.log("OK");')
  const sid1 = 'sid-pipeline-ok'
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: { action: 'add_user_msg', sessionId: sid1, text: '正常流程测试目标' },
  }, 10000)

  const res1 = await client.request('tools/call', {
    name: 'carlos_task',
    arguments: {
      action: 'pipeline_start',
      sessionId: sid1,
      goal: '正常流程测试目标',
      quote: '正常流程测试目标',
      scope: [path.basename(script1)],
      acceptance: ['执行无误'],
      verify: { cmd: `node "${script1}"` },
      role: 'executor',
      message: '开始实现',
      cwd: work,
      confirmed: true,
    },
  }, 10000)

  assert.equal(res1.error, undefined)
  const data1 = JSON.parse(res1.result.content[0].text)
  assert.equal(data1.ok, true)
  assert.equal(data1.pipeline, 'pipeline_start')
  assert.equal(data1.steps.submit.ok, true)
  assert.equal(data1.steps.claim.ok, true)
  assert.equal(data1.steps.dispatch.ok, true)
  assert.ok(typeof data1.prompt === 'string' && data1.prompt.includes('正常流程测试目标'))
  assert.ok(data1.snapshot_count >= 1)

  // 2. Step 1 (submit) 失败短路测试：quote 锚点不匹配
  const sid2 = 'sid-pipeline-fail-submit'
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: { action: 'add_user_msg', sessionId: sid2, text: '原话在此' },
  }, 10000)

  const res2 = await client.request('tools/call', {
    name: 'carlos_task',
    arguments: {
      action: 'pipeline_start',
      sessionId: sid2,
      goal: '假目标',
      quote: '不存在的原话',
      scope: [path.basename(script1)],
      acceptance: ['执行无误'],
      verify: { cmd: `node "${script1}"` },
      cwd: work,
      confirmed: true,
    },
  }, 10000)

  const data2 = JSON.parse(res2.result.content[0].text)
  assert.equal(data2.ok, false)
  assert.equal(data2.pipeline, 'pipeline_start')
  assert.equal(data2.failed_step, 'submit')
  assert.equal(data2.steps.submit.ok, false)
  assert.equal(data2.steps.claim, undefined, 'submit 失败后不得执行 claim')
  assert.equal(data2.steps.dispatch, undefined, 'submit 失败后不得执行 dispatch')

  // 3. Step 2 (claim) 失败短路测试：非法的角色（触发 Schema 校验）
  const sid3 = 'sid-pipeline-fail-claim'
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: { action: 'add_user_msg', sessionId: sid3, text: '认领测试原话' },
  }, 10000)

  const res3 = await client.request('tools/call', {
    name: 'carlos_task',
    arguments: {
      action: 'pipeline_start',
      sessionId: sid3,
      goal: '认领测试原话',
      quote: '认领测试原话',
      scope: [path.basename(script1)],
      acceptance: ['执行无误'],
      verify: { cmd: `node "${script1}"` },
      role: 'invalid_role_tester', // 触发输入 schema 校验拦截
      cwd: work,
      confirmed: true,
    },
  }, 10000)

  assert.equal(res3.result.isError, true)
  assert.match(res3.result.content[0].text, /arguments\.role 值非法/)

  // 4. Step 3 (dispatch) 失败回执测试：工作目录不匹配 / 声明未登记的项目根
  const sid4 = 'sid-pipeline-fail-dispatch'
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: { action: 'add_user_msg', sessionId: sid4, text: '派发测试原话' },
  }, 10000)

  // 仅在派发时注入不同项目根；submit/claim 仍调用真实服务，保证命中第三步。
  const dispatchMismatch = createFacadeTools(async (name, args) => {
    const rpc = await client.request('tools/call', {
      name, arguments: { ...args, ...(name === 'flow_dispatch' ? { cwd: home } : {}) },
    }, 10000)
    assert.equal(rpc.error, undefined)
    return rpc.result
  }).find(t => t.name === 'carlos_task')
  const res4 = { result: await dispatchMismatch.handler({
      action: 'pipeline_start',
      sessionId: sid4,
      goal: '派发测试原话',
      quote: '派发测试原话',
      scope: [path.basename(script1)],
      acceptance: ['执行无误'],
      verify: { cmd: `node "${script1}"` },
      cwd: work,
      confirmed: true,
  }) }

  const data4 = JSON.parse(res4.result.content[0].text)
  assert.equal(data4.failed_step, 'dispatch')
  assert.equal(data4.ok, false)
  assert.equal(res4.result.isError, true)
  assert.equal(data4.steps.submit.ok, true)
  assert.equal(data4.steps.claim.ok, true)
  assert.equal(data4.steps.dispatch.ok, false)
  assert.ok(typeof data4.note === 'string')

  // 5. Phase 2 Merkle Receipt 验证与状态挂载测试
  const sid5 = 'sid-pipeline-receipt'
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: { action: 'add_user_msg', sessionId: sid5, text: '收据测试原话' },
  }, 10000)
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: {
      action: 'pipeline_start',
      sessionId: sid5,
      goal: '收据测试原话',
      quote: '收据测试原话',
      scope: [path.basename(script1)],
      acceptance: ['执行无误'],
      verify: { cmd: `node "${script1}"` },
      cwd: work,
      confirmed: true,
    },
  }, 10000)
  await client.request('tools/call', {
    name: 'carlos_verify',
    arguments: { action: 'run', sessionId: sid5, cwd: work },
  }, 10000)
  await client.request('tools/call', {
    name: 'carlos_review',
    arguments: { action: 'submit', sessionId: sid5, axis: 'standards', verdict: 'PASS', findings: [], evidence: 'ok' },
  }, 10000)
  await client.request('tools/call', {
    name: 'carlos_review',
    arguments: { action: 'submit', sessionId: sid5, axis: 'spec', verdict: 'PASS', findings: [], evidence: 'ok' },
  }, 10000)
  await client.request('tools/call', {
    name: 'carlos_review',
    arguments: { action: 'verdict', sessionId: sid5, verdict: 'LOCAL', role: 'auditor', notes: '测试收据' },
  }, 10000)

  const statusRes = await client.request('tools/call', {
    name: 'carlos_manage',
    arguments: { action: 'status', sessionId: sid5 },
  }, 10000)
  const statusData = JSON.parse(statusRes.result.content[0].text)
  assert.equal(statusData.ok, true)
  assert.ok(statusData.receipt, '完成状态必须包含 receipt')
  assert.equal(statusData.receipt.version, 'carlos-receipt-v1')
  assert.equal(typeof statusData.receipt.merkle_root, 'string')
  assert.equal(statusData.receipt.merkle_root.length, 64)

  // 6. 收据指纹防篡改测试：验证收据是否真实强绑定代码 diff_sha256
  const { calculateTaskReceipt } = await import('../src/state.js')
  const r1 = statusData.receipt
  
  // 模拟改动了代码但其他条件完全一致
  const mockState = {
    card: { goal: '收据测试原话', scope: [path.basename(script1)], acceptance: ['执行无误'], env: { project: work } },
    card_ts: 12345678,
    verdict: 'LOCAL',
    verdict_role: 'auditor',
    audit_axes: { standards: { verdict: 'PASS' }, spec: { verdict: 'PASS' } },
    last_verify: { cmd: `node "${script1}"`, exitCode: 0, ok: true, output_hash: 'abc', fingerprint: { diff_sha256: '1111111111111111111111111111111111111111111111111111111111111111' } },
  }
  const receiptA = calculateTaskReceipt(mockState)
  
  const mockStateModifiedFp = structuredClone(mockState)
  mockStateModifiedFp.last_verify.fingerprint.diff_sha256 = '2222222222222222222222222222222222222222222222222222222222222222'
  const receiptB = calculateTaskReceipt(mockStateModifiedFp)
  
  assert.notEqual(receiptA.merkle_root, receiptB.merkle_root, '代码指纹 diff_sha256 变动必须导致 Merkle Root 变化')
  assert.notEqual(receiptA.leaf_verify, receiptB.leaf_verify, '代码指纹变动必须导致 leaf_verify 变化')
  assert.equal(receiptA.leaf_card, receiptB.leaf_card, '纯代码指纹变动不得影响 leaf_card')
  assert.equal(receiptA.leaf_audit, receiptB.leaf_audit, '纯代码指纹变动不得影响 leaf_audit')

  // 7. Auditor 单向信道 4KB 截断回归测试（T14/T14-B/T15）
  const axesRes = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: { action: 'axes', sessionId: sid5, cwd: work },
  }, 10000)
  const axesData = JSON.parse(axesRes.result.content[0].text)
  assert.equal(axesData.ok, true)
  // 派发哪些轴由任务卡档位决定（read_only / single_file 只派 spec，跨模块/敏感才派双轴）
  const dispatchedAxes = Array.isArray(axesData.axes) ? axesData.axes : ['standards', 'spec']
  assert.ok(dispatchedAxes.length > 0, '至少要派发一个审查轴')
  for (const axis of dispatchedAxes) {
    assert.ok(axesData[axis]?.prompt?.includes('objective:'), `${axis} 轴 prompt 必须包含 objective`)
    assert.ok(fs.existsSync(axesData[axis].file), `${axis} prompt 文件必须成功持久化`)
  }
  const files = dispatchedAxes.map((a) => axesData[a].file)
  assert.equal(new Set(files).size, files.length, '各轴 Prompt 文件名必须相互独立防重叠')

  // 8. T14/T15 声明不存在的任务工作区派发审计时必须拒绝
  const sidWorktreeFail = 'sid-worktree-audit-fail'
  await client.request('tools/call', {
    name: 'carlos_task',
    arguments: { action: 'add_user_msg', sessionId: sidWorktreeFail, text: 'worktree审计拦截测试' },
  }, 10000)
  const submitRes = await client.request('tools/call', {
    name: 'carlos_task',
    arguments: {
      action: 'start',
      sessionId: sidWorktreeFail,
      goal: 'worktree审计拦截测试',
      quote: 'worktree审计拦截测试',
      scope: [path.basename(script1)],
      acceptance: ['ok'],
      verify: { cmd: `node "${script1}"` },
      confirmed: true,
      cwd: work,
    },
  }, 10000)
  const submitData = JSON.parse(submitRes.result?.content?.[0]?.text || '{}')
  assert.equal(submitData.ok, true, '前置开卡必须成功')

  // 对已提交的合法任务卡进行显式追加声明不可用的 worktree
  const sessionDir = path.join(home, 'gate-state', 'runs', sidWorktreeFail)
  const statePath = path.join(sessionDir, 'state.json')
  assert.ok(fs.existsSync(statePath), '状态文件必须已成功落盘: ' + statePath)
  const stObj = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  stObj.card.env = { ...(stObj.card.env || {}), worktree: { task_id: 'non-existent-task-id' } }
  fs.writeFileSync(statePath, JSON.stringify(stObj), 'utf8')

  const axesDenied = await client.request('tools/call', {
    name: 'carlos_review',
    arguments: { action: 'axes', sessionId: sidWorktreeFail, cwd: work },
  }, 10000)
  const rawText = axesDenied.result?.content?.[0]?.text || ''
  assert.match(rawText, /工作区未登记或不可用/)

  // 9a. A2：缺必填字段模板与新文件路径修正动作
  {
    const { recordVerifiedTurn } = await import('../src/user-grants.js')
    const script2 = path.join(work, 'task-pipeline-ok-2.mjs')
    fs.writeFileSync(script2, 'console.log("OK2");')
    const existing = path.join(work, 'existing-new-file.txt')
    fs.writeFileSync(existing, 'already here\n')
    const submit = async (args) => {
      const r = await client.request('tools/call', { name: 'flow_submit_requirement', arguments: args }, 10000)
      assert.equal(r.result?.isError, true, '业务拒绝必须带 isError')
      return JSON.parse(r.result.content[0].text)
    }

    const sidMissing = 'sid-a2-missing-fields'
    await client.request('tools/call', {
      name: 'carlos_task',
      arguments: { action: 'add_user_msg', sessionId: sidMissing, text: 'A2 缺失字段测试原话' },
    }, 10000)
    const missingBody = await submit({
      sessionId: sidMissing,
      goal: '补齐缺字段',
      quote: 'A2 缺失字段测试原话',
      scope: [path.basename(script1), path.basename(script2)],
      cwd: work,
    })
    assert.equal(missingBody.ok, false)
    assert.ok(Array.isArray(missingBody.missing_fields), '缺字段应返回 missing_fields 全集')
    assert.ok(missingBody.missing_fields.includes('acceptance'), JSON.stringify(missingBody.missing_fields))
    assert.ok(missingBody.missing_fields.includes('files'), JSON.stringify(missingBody.missing_fields))
    assert.equal(missingBody.fix?.action, 'complete_required_fields')
    assert.ok(Array.isArray(missingBody.minimal_template?.files), '跨模块模板应带 files 结构')
    assert.ok(missingBody.minimal_template.files[0]?.line >= 1)

    const sidPath = 'sid-a2-newfile-path'
    const authText = '请新增文件，授权说明：A2 授权新增测试文件'
    recordVerifiedTurn(sidPath, authText, process.env)
    await client.request('tools/call', {
      name: 'carlos_task',
      arguments: { action: 'add_user_msg', sessionId: sidPath, text: authText },
    }, 10000)
    const baseArgs = {
      sessionId: sidPath,
      goal: 'A2 路径测试',
      quote: authText,
      scope: [path.basename(script1)],
      acceptance: ['路径错误返回修正动作'],
      verify: { cmd: `node "${script1}"` },
      newFilesReason: 'A2 授权新增测试文件',
      cwd: work,
    }
    const existsBody = await submit({ ...baseArgs, newFiles: ['existing-new-file.txt'] })
    assert.equal(existsBody.fix?.action, 'move_to_scope', JSON.stringify(existsBody.fix))
    const dupBody = await submit({ ...baseArgs, newFiles: [path.basename(script1)] })
    assert.equal(dupBody.fix?.action, 'remove_duplicate', JSON.stringify(dupBody.fix))
    const absBody = await submit({ ...baseArgs, newFiles: [path.join(work, 'abs-new-a2.txt')] })
    assert.equal(absBody.fix?.action, 'use_relative_path', JSON.stringify(absBody.fix))
  }

  // 9b. A3：候选只取已验证原话；主提交路径一次返回 quote 与 newFilesReason 全部锚点错误
  {
    const { recordVerifiedTurn } = await import('../src/user-grants.js')
    const { findQuoteCandidate, checkQuoteAnchor } = await import('../src/card.js')
    const submit = async (args) => {
      const r = await client.request('tools/call', { name: 'flow_submit_requirement', arguments: args }, 10000)
      assert.equal(r.result?.isError, true, '业务拒绝必须带 isError')
      return JSON.parse(r.result.content[0].text)
    }

    const sidCandidate = 'sid-a3-candidate'
    const verifiedText = '请帮我修复登录接口的错误处理，并补充回归测试。'
    recordVerifiedTurn(sidCandidate, verifiedText, process.env)
    await client.request('tools/call', {
      name: 'carlos_task',
      arguments: { action: 'add_user_msg', sessionId: sidCandidate, text: verifiedText },
    }, 10000)
    const candBody = await submit({
      sessionId: sidCandidate,
      goal: '候选测试',
      quote: '帮我修复登录逻辑',
      scope: [path.basename(script1)],
      acceptance: ['ok'],
      verify: { cmd: `node "${script1}"` },
      cwd: work,
    })
    const candidate = candBody.quote_diagnostic?.candidate_quote
    assert.ok(typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 120, JSON.stringify(candBody.quote_diagnostic))
    assert.ok(verifiedText.replace(/\s+/g, ' ').includes(candidate), '候选必须是已验证用户原话的真实子串')
    assert.equal(candBody.interactive_completion?.data_source?.candidate_quote, candidate)
    assert.match(candBody.interactive_completion.steps.join(' '), new RegExp(candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    const sidUnverified = 'sid-a3-unverified'
    await client.request('tools/call', {
      name: 'carlos_task',
      arguments: { action: 'add_user_msg', sessionId: sidUnverified, text: '请帮我修复登录接口' },
    }, 10000)
    const unverifiedBody = await submit({
      sessionId: sidUnverified,
      goal: '未验证候选测试',
      quote: '请帮我修复登录密码',
      scope: [path.basename(script1)],
      acceptance: ['ok'],
      verify: { cmd: `node "${script1}"` },
      cwd: work,
    })
    assert.equal(unverifiedBody.quote_diagnostic?.candidate_quote, undefined, '未验证消息不得成为候选')
    assert.doesNotMatch(unverifiedBody.interactive_completion?.steps?.join(' ') || '', /候选片段/)

    const longVerified = '需求说明：' + '甲乙丙丁戊己庚辛壬癸'.repeat(20)
    const longCand = findQuoteCandidate(longVerified, [longVerified])
    assert.ok(longCand && longCand.length <= 120, '候选最长 120 字')
    const fakeSkToken = 'sk-' + 'abcdefghijklmnopqrstuvwxyz'
    const secretCand = findQuoteCandidate('修复 token=' + fakeSkToken + ' 的问题与测试', ['用户说：请修复 token=' + fakeSkToken + ' 的问题'])
    assert.ok(!secretCand || !secretCand.includes(fakeSkToken), '候选不得泄漏密钥')
    const diag = checkQuoteAnchor('不存在的引用内容', ['请帮我修复登录接口'], [])
    assert.equal(diag?.diagnostic?.candidate_quote, undefined)

    const sidCombined = 'sid-a3-combined'
    await client.request('tools/call', {
      name: 'carlos_task',
      arguments: { action: 'add_user_msg', sessionId: sidCombined, text: '已有用户原话' },
    }, 10000)
    const combinedBody = await submit({
      sessionId: sidCombined,
      goal: '双锚点合并测试',
      quote: '完全没有出现过的引用',
      scope: [path.basename(script1)],
      acceptance: ['ok'],
      verify: { cmd: `node "${script1}"` },
      newFiles: ['new-combined-a3.txt'],
      newFilesReason: '未在用户原话中出现的授权说明',
      cwd: work,
    })
    assert.match(combinedBody.reason, /quote/)
    assert.match(combinedBody.reason, /新文件授权说明/)
    assert.equal(combinedBody.new_file_auth_reason_missing, true)
    assert.equal(combinedBody.interactive_completion?.code, 'QUOTE_NOT_FOUND')
    assert.ok(combinedBody.findings.some((f) => /quote/.test(f)))
    assert.ok(combinedBody.findings.some((f) => /新文件授权说明/.test(f)))

    // A2 + A3 综合：quote 错误同时缺必填字段时，依然返回 missing_fields 与 minimal_template
    const sidFieldsWithBadQuote = 'sid-a2-fields-with-bad-quote'
    await client.request('tools/call', {
      name: 'carlos_task',
      arguments: { action: 'add_user_msg', sessionId: sidFieldsWithBadQuote, text: '已有用户原话' },
    }, 10000)
    const badQuoteBody = await submit({
      sessionId: sidFieldsWithBadQuote,
      quote: '不存在的quote',
      scope: [path.basename(script1)],
      cwd: work,
    })
    assert.ok(Array.isArray(badQuoteBody.missing_fields))
    assert.ok(badQuoteBody.missing_fields.includes('goal'))
    assert.ok(badQuoteBody.minimal_template)

    // A3：newFilesReason 未在用户原话中定位时，提示包含“需引用用户明确同意新建该文件的原话”
    const sidReasonPrompt = 'sid-a3-reason-prompt'
    await client.request('tools/call', {
      name: 'carlos_task',
      arguments: { action: 'add_user_msg', sessionId: sidReasonPrompt, text: '已有用户原话' },
    }, 10000)
    const reasonBody = await submit({
      sessionId: sidReasonPrompt,
      goal: '检查新文件提示',
      quote: '已有用户原话',
      scope: [path.basename(script1)],
      newFiles: ['new-reason.txt'],
      newFilesReason: '未说过的授权说明',
      acceptance: ['ok'],
      verify: { cmd: `node "${script1}"` },
      cwd: work,
    })
    assert.match(reasonBody.reason, /需引用用户明确同意新建该文件的原话/)
    assert.equal(reasonBody.fix?.action, 'anchor_new_files_reason')
  }

  // 9c. B2：secret_content 拒绝提示只给可读类别与文件名（规则不变）
  {
    const { snapshotFiles, runNegativeControl } = await import('../src/dispatch.js')
    const { saveState, defaultState } = await import('../src/state.js')
    const sidB2 = 'sid-b2-secret-label'
    const wkB2 = path.join(home, 'b2-work')
    fs.mkdirSync(wkB2, { recursive: true })
    const b2File = path.join(wkB2, 'b2-secret-note.js')
    const fakeKey = 'AKIA' + 'IOSFODNN7EXAMPLE'
    const head = "// 合成凭据特征夹具\nconst k = '" + fakeKey + "'\n"
    const orig = head + "export const status = 'broken'\n"
    fs.writeFileSync(b2File, orig, 'utf8')
    const tsB2 = Date.now()
    saveState(sidB2, {
      ...defaultState(),
      card_ts: tsB2,
      card: { goal: 'B2 提示测试', quote: 'B2 提示测试', scope: [b2File], verify: { cmd: '' }, env: { project: wkB2 } },
    })
    const snapB2 = snapshotFiles(sidB2, [b2File], wkB2, tsB2)
    assert.equal(snapB2?.[0]?.excluded, 'secret_content')
    fs.writeFileSync(b2File, head + "export const status = 'fixed'\n", 'utf8')
    const negativeB2 = await runNegativeControl(
      sidB2,
      `node -e "const fs=require('fs');process.exit(fs.readFileSync(process.argv[1],'utf8').includes('fixed')?0:1)" "${b2File}"`,
      wkB2,
    )
    assert.equal(negativeB2.ok, false)
    const errB2 = String(negativeB2.error || '')
    assert.match(errB2, /疑似包含凭据或密钥内容/)
    assert.match(errB2, /b2-secret-note\.js/)
    assert.ok(!errB2.includes(b2File), '提示不应泄露完整绝对路径')
    assert.ok(!errB2.includes(fakeKey), '提示不应回显匹配到的凭据内容')
    const exB2 = negativeB2.snapshot_excluded?.[0]
    assert.equal(exB2?.reason, 'secret_content')
    assert.equal(exB2?.file, 'b2-secret-note.js')
    assert.match(exB2?.category || '', /疑似包含凭据/)
  }

  console.log('COMM_PIPELINE_OK')
} finally {
  await client.close()
}
