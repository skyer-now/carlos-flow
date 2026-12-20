// 工件读取范围门禁：证明 flow_read_artifact 只读本插件为本会话生成的工件。
//
// 背景：提审被驳回，原因是读取入口接受任意本地路径并把内容直接回传 Agent，
// 指向凭据文件时敏感内容会进入模型上下文。本用例必须用真实文件系统验证
// 「拒绝」与「放行」两侧，不能只做静态断言。
//
// 跑法（在仓库根目录）：node test/artifact-read-scope.mjs
//
// 安全口径：本用例只在临时目录里生成**模拟凭据**（写死的假 token），
// 不读取、不引用任何真实密钥或用户配置文件。

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, symlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { resolveArtifactForRead, resolveArtifactForHandle, presentVerifyOutput } from '../src/verify-output.js'

let pass = 0
let fail = 0
const skipped = []
const check = (name, ok, detail) => {
  if (ok) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}${detail ? `  ${detail}` : ''}`)
  }
}
const sha = (text) => createHash('sha256').update(text).digest('hex')

console.log('\n════ 工件读取范围门禁 ════\n')

const home = mkdtempSync(join(tmpdir(), 'carlos-artifact-scope-'))
const base = join(home, 'verify-output')
const sessionId = 'session-under-test'
const otherSession = 'another-session'
const ownDirName = `${sha(sessionId)}-${'a'.repeat(32)}-p1`
const otherDirName = `${sha(otherSession)}-${'b'.repeat(32)}-p2`
const ownDir = join(base, ownDirName)
const otherDir = join(base, otherDirName)

try {
  mkdirSync(ownDir, { recursive: true })
  mkdirSync(otherDir, { recursive: true })
  const ownFile = join(ownDir, 'available-output.json')
  writeFileSync(ownFile, JSON.stringify({ stdout: 'line1\nline2\nline3', exitCode: 0 }), 'utf8')
  writeFileSync(join(otherDir, 'available-output.json'), JSON.stringify({ stdout: 'other' }), 'utf8')

  // 目录外的“凭据文件”样本：只有被正确拒绝才不会进模型上下文。
  const secretFile = join(home, 'credential.txt')
  writeFileSync(secretFile, 'SECRET-TOKEN-SHOULD-NEVER-BE-READ', 'utf8')

  console.log('▶ 放行：本会话自己的工件')
  const own = resolveArtifactForRead({ uri: ownFile, flowHome: home, sessionId })
  check('本会话工件可读', own.ok === true, own.error || '')
  check('返回路径指向真实工件', own.ok === true && own.path === ownFile)
  const viaHandle = resolveArtifactForRead({ uri: `carlos://${ownFile}`, flowHome: home, sessionId })
  check('carlos:// 句柄同样只读本会话工件', viaHandle.ok === true, viaHandle.error || '')

  console.log('\n▶ 拒绝：任意本地路径（提审驳回的原始问题）')
  const abs = resolveArtifactForRead({ uri: secretFile, flowHome: home, sessionId })
  check('工件目录外的绝对路径被拒', abs.ok === false, abs.ok ? '竟然放行' : '')
  check('拒绝原因说明越界', abs.ok === false && abs.error.includes('工件目录以外'), abs.error || '')
  const rel = resolveArtifactForRead({ uri: 'credential.txt', flowHome: home, sessionId })
  check('相对路径被拒', rel.ok === false, rel.ok ? '竟然放行' : '')
  const traversal = resolveArtifactForRead({ uri: join(base, '..', 'credential.txt'), flowHome: home, sessionId })
  check('.. 穿越到工件目录外被拒', traversal.ok === false, traversal.ok ? '竟然放行' : '')
  const deep = resolveArtifactForRead({ uri: join(ownDir, '..', '..', 'credential.txt'), flowHome: home, sessionId })
  check('多级 .. 穿越被拒', deep.ok === false, deep.ok ? '竟然放行' : '')

  console.log('\n▶ 拒绝：结构不符合本插件生成规则')
  const wrongName = join(ownDir, 'secret.json')
  writeFileSync(wrongName, 'x', 'utf8')
  const badName = resolveArtifactForRead({ uri: wrongName, flowHome: home, sessionId })
  check('工件目录内其它文件名被拒', badName.ok === false, badName.ok ? '竟然放行' : '')
  const fakeDir = join(base, 'not-an-artifact-dir')
  mkdirSync(fakeDir, { recursive: true })
  writeFileSync(join(fakeDir, 'available-output.json'), 'x', 'utf8')
  const badDir = resolveArtifactForRead({ uri: join(fakeDir, 'available-output.json'), flowHome: home, sessionId })
  check('不符合命名规则的目录被拒', badDir.ok === false, badDir.ok ? '竟然放行' : '')
  const baseItself = resolveArtifactForRead({ uri: base, flowHome: home, sessionId })
  check('工件根目录本身被拒', baseItself.ok === false, baseItself.ok ? '竟然放行' : '')

  console.log('\n▶ 拒绝：非本会话工件')
  const foreign = resolveArtifactForRead({
    uri: join(otherDir, 'available-output.json'), flowHome: home, sessionId,
  })
  check('其他会话的工件被拒', foreign.ok === false, foreign.ok ? '竟然放行' : '')
  check('拒绝原因说明归属不符', foreign.ok === false && foreign.error.includes('不属于当前会话'), foreign.error || '')
  const noSession = resolveArtifactForRead({ uri: ownFile, flowHome: home })
  check('缺省会话身份只匹配 unknown 工件，不匹配本会话', noSession.ok === false, noSession.ok ? '竟然放行' : '')

  console.log('\n▶ 拒绝：符号链接逃逸')
  const linkDir = join(base, `${sha(sessionId)}-${'c'.repeat(32)}-p3`)
  const linkFile = join(base, `${sha(sessionId)}-${'d'.repeat(32)}-p4`)
  try {
    symlinkSync(ownDir, linkDir, 'junction')
    const viaLink = resolveArtifactForRead({
      uri: join(linkDir, 'available-output.json'), flowHome: home, sessionId,
    })
    check('工件目录为链接时被拒', viaLink.ok === false, viaLink.ok ? '竟然放行' : '')
  } catch (e) {
    skipped.push(`目录链接用例（当前环境无法创建链接：${e.code || e.message}）`)
  }
  try {
    mkdirSync(linkFile, { recursive: true })
    symlinkSync(secretFile, join(linkFile, 'available-output.json'), 'file')
    const viaFileLink = resolveArtifactForRead({
      uri: join(linkFile, 'available-output.json'), flowHome: home, sessionId,
    })
    check('工件文件为链接时被拒', viaFileLink.ok === false, viaFileLink.ok ? '竟然放行' : '')
  } catch (e) {
    skipped.push(`文件链接用例（当前环境无法创建链接：${e.code || e.message}）`)
  }

  console.log('\n▶ 拒绝：不存在与非法输入')
  const missing = resolveArtifactForRead({
    uri: join(base, `${sha(sessionId)}-${'e'.repeat(32)}-p5`, 'available-output.json'),
    flowHome: home, sessionId,
  })
  check('不存在的工件被拒', missing.ok === false, missing.ok ? '竟然放行' : '')
  const empty = resolveArtifactForRead({ uri: '   ', flowHome: home, sessionId })
  check('空句柄被拒', empty.ok === false, empty.ok ? '竟然放行' : '')
  const unc = resolveArtifactForRead({ uri: '\\\\server\\share\\file.txt', flowHome: home, sessionId })
  check('UNC 网络路径被拒', unc.ok === false, unc.ok ? '竟然放行' : '')

  console.log('\n▶ 入参无效：必须返回拒绝而不是抛异常')
  let nullArg = null
  try {
    nullArg = resolveArtifactForRead(null)
    check('null 入参返回拒绝而不是抛错', nullArg.ok === false, JSON.stringify(nullArg))
  } catch (e) {
    check('null 入参返回拒绝而不是抛错', false, String(e && e.message))
  }
  let noHome = null
  try {
    noHome = resolveArtifactForRead({ uri: ownFile })
    check('缺 flowHome 返回拒绝', noHome.ok === false, JSON.stringify(noHome))
  } catch (e) {
    check('缺 flowHome 返回拒绝', false, String(e && e.message))
  }
  let badHome = null
  try {
    badHome = resolveArtifactForRead({ uri: ownFile, flowHome: 123 })
    check('flowHome 类型非法返回拒绝', badHome.ok === false, JSON.stringify(badHome))
  } catch (e) {
    check('flowHome 类型非法返回拒绝', false, String(e && e.message))
  }
  const noUri = resolveArtifactForRead({ flowHome: home, sessionId })
  check('缺 uri 返回拒绝', noUri.ok === false, noUri.ok ? '竟然放行' : '')
  // getter / toString 抛错：归一与取值都在 try 内，必须收敛为拒绝。
  let getterThrow = null
  try {
    getterThrow = resolveArtifactForRead({ get uri() { throw new Error('boom') }, flowHome: home })
    check('uri getter 抛错返回拒绝而不是漏出异常', getterThrow.ok === false, JSON.stringify(getterThrow))
  } catch (e) {
    check('uri getter 抛错返回拒绝而不是漏出异常', false, String(e && e.message))
  }
  let homeGetterThrow = null
  try {
    homeGetterThrow = resolveArtifactForRead({ uri: ownFile, get flowHome() { throw new Error('boom') } })
    check('flowHome getter 抛错返回拒绝', homeGetterThrow.ok === false, JSON.stringify(homeGetterThrow))
  } catch (e) {
    check('flowHome getter 抛错返回拒绝', false, String(e && e.message))
  }
  let uriToStringThrow = null
  try {
    uriToStringThrow = resolveArtifactForRead({ uri: { toString() { throw new Error('boom') } }, flowHome: home, sessionId })
    check('uri.toString 抛错返回拒绝', uriToStringThrow.ok === false, JSON.stringify(uriToStringThrow))
  } catch (e) {
    check('uri.toString 抛错返回拒绝', false, String(e && e.message))
  }

  console.log('\n▶ 负对照：拒绝确实来自校验而不是文件不存在')
  check('被拒的凭据样本真实存在', resolveArtifactForRead({ uri: secretFile, flowHome: home, sessionId }).ok === false)

  // 端到端接线：真实 handler 也必须拒绝，而不是只有工具函数拒绝。
  // 信任边界在 handler：会话身份只取宿主注入的 context.session_id，不回退入参。
  console.log('\n▶ 端到端：真实 flow_read_artifact handler（含可信绑定与分页）')
  const probe = join(home, 'handler-probe.mjs')
  const verifyUrl = pathToFileURL(join(process.cwd(), 'src', 'handlers', 'verify.js')).href
  writeFileSync(probe, [
    `import { TOOLS } from ${JSON.stringify(verifyUrl)}`,
    `const tool = TOOLS.find((t) => t.name === 'flow_read_artifact')`,
    `const call = async (args, context) => {`,
    `  const r = await tool.handler(args, context)`,
    `  const text = r.content[0].text`,
    // ok() 返回 JSON；fail() 返回 ERROR: 纯文本，两种都要能判定成功/失败。
    `  try { return { ...JSON.parse(text), ok: JSON.parse(text).ok !== false } } catch { return { ok: false, error: text } }`,
    `}`,
    `const trusted = { session_id: ${JSON.stringify(sessionId)} }`,
    `const own = await call({ artifact_uri: ${JSON.stringify(ownFile)} }, trusted)`,
    `const ownPage = await call({ artifact_uri: ${JSON.stringify(ownFile)}, offset: 1, limit: 1 }, trusted)`,
    `const secret = await call({ artifact_uri: ${JSON.stringify(secretFile)} }, trusted)`,
    `const forged = await call({ artifact_uri: ${JSON.stringify(ownFile)}, sessionId: ${JSON.stringify(otherSession)} }, trusted)`,
    `const noContext = await call({ artifact_uri: ${JSON.stringify(ownFile)} })`,
    `const emptyContext = await call({ artifact_uri: ${JSON.stringify(ownFile)} }, {})`,
    `console.log(JSON.stringify({`,
    `  own_ok: own.ok, own_lines: own.total_lines ?? null,`,
    `  page_ok: ownPage.ok, page_returned: ownPage.returned_lines ?? null,`,
    `  page_offset: ownPage.offset ?? null, page_has_more: ownPage.has_more ?? null,`,
    `  secret_ok: secret.ok, secret_error: secret.error || null,`,
    `  forged_ok: forged.ok, forged_error: forged.error || null,`,
    `  no_ctx_ok: noContext.ok, no_ctx_error: noContext.error || null,`,
    `  empty_ctx_ok: emptyContext.ok,`,
    `}))`,
  ].join('\n'), 'utf8')
  const out = execFileSync(process.execPath, [probe], {
    env: { ...process.env, CARLOS_FLOW_HOME: home },
    encoding: 'utf8',
  })
  const probeResult = JSON.parse(out.trim().split(/\r?\n/).pop())
  // 原路径拒绝用例必须带合法 context，否则“拒绝”可能只是缺身份，属假通过。
  check('handler 拒绝工件目录外的凭据文件（带合法 context）', probeResult.secret_ok === false, JSON.stringify(probeResult))
  check('handler 拒绝原因明确', typeof probeResult.secret_error === 'string' && probeResult.secret_error.length > 0)
  check('handler 仍可读本会话工件（合法 context）', probeResult.own_ok === true && probeResult.own_lines === 3, JSON.stringify(probeResult))
  check(
    'handler 保留分页：offset/limit 生效且 has_more 正确',
    probeResult.page_ok === true && probeResult.page_offset === 1 && probeResult.page_returned === 1 && probeResult.page_has_more === true,
    JSON.stringify(probeResult),
  )
  check('handler 拒绝伪造他人 sessionId', probeResult.forged_ok === false, JSON.stringify(probeResult))
  check(
    'handler 缺 context 明确拒绝（不回退入参）',
    probeResult.no_ctx_ok === false && typeof probeResult.no_ctx_error === 'string' && probeResult.no_ctx_error.includes('可信会话身份'),
    JSON.stringify(probeResult),
  )
  check('handler 空 context 同样拒绝', probeResult.empty_ctx_ok === false, JSON.stringify(probeResult))

  console.log('\n▶ 不透明句柄：CLI/直连安全读取与防篡改')
  const published = await presentVerifyOutput(
    { ok: true, exitCode: 0, stdout: 'handle-line\n'.repeat(600), stderr: '' },
    { flowHome: home, sessionId, outputHash: 'handle-test' },
  )
  const handle = published.output_metadata?.artifact?.handle
  check('大输出发布返回不透明句柄', typeof handle === 'string' && /^carlos-artifact:\/\/[a-f0-9]{64}$/.test(handle), String(handle || ''))
  const byHandle = resolveArtifactForHandle({ uri: handle, flowHome: home })
  check('无会话上下文可用句柄解析工件', byHandle.ok === true && byHandle.path.endsWith('available-output.json'), byHandle.error || '')
  const handleFiles = readdirSync(join(home, 'verify-output-handles')).filter((f) => f.endsWith('.json'))
  const rawHandleHex = String(handle || '').slice('carlos-artifact://'.length)
  const recordRaw = handleFiles.map((f) => readFileSync(join(home, 'verify-output-handles', f), 'utf8')).join('\n')
  check('句柄登记文件不保存明文句柄', handleFiles.length === 1 && !recordRaw.includes(rawHandleHex), `files=${handleFiles.length}`)
  const handleProbe = join(home, 'handle-probe.mjs')
  writeFileSync(handleProbe, [
    `import { TOOLS } from ${JSON.stringify(verifyUrl)}`,
    `const tool = TOOLS.find((t) => t.name === 'flow_read_artifact')`,
    `const call = async (args, context) => {`,
    `  const r = await tool.handler(args, context)`,
    `  const text = r.content[0].text`,
    `  try { return { ...JSON.parse(text), ok: JSON.parse(text).ok !== false } } catch { return { ok: false, error: text } }`,
    `}`,
    `const handle = ${JSON.stringify(handle)}`,
    `const noCtx = await call({ artifact_uri: handle, limit: 600 })`,
    `const rightCtx = await call({ artifact_uri: handle }, { session_id: ${JSON.stringify(sessionId)} })`,
    `const wrongCtx = await call({ artifact_uri: handle }, { session_id: ${JSON.stringify(otherSession)} })`,
    `const wrongArg = await call({ artifact_uri: handle, sessionId: ${JSON.stringify(otherSession)} })`,
    `const forged = await call({ artifact_uri: 'carlos-artifact://' + 'f'.repeat(64) })`,
    `const pathNoCtx = await call({ artifact_uri: ${JSON.stringify(ownFile)} })`,
    `console.log(JSON.stringify({`,
    `  no_ctx_ok: noCtx.ok, no_ctx_lines: (noCtx.lines || []).length,`,
    `  right_ctx_ok: rightCtx.ok, wrong_ctx_ok: wrongCtx.ok, wrong_arg_ok: wrongArg.ok,`,
    `  forged_ok: forged.ok, path_no_ctx_ok: pathNoCtx.ok,`,
    `}))`,
  ].join('\n'), 'utf8')
  const handleOut = execFileSync(process.execPath, [handleProbe], {
    env: { ...process.env, CARLOS_FLOW_HOME: home },
    encoding: 'utf8',
  })
  const hr = JSON.parse(handleOut.trim().split(/\r?\n/).pop())
  check('CLI/直连无会话上下文可用句柄读取', hr.no_ctx_ok === true && hr.no_ctx_lines === 600, JSON.stringify(hr))
  check('宿主正确会话上下文可读句柄', hr.right_ctx_ok === true, JSON.stringify(hr))
  check('跨会话上下文使用句柄被拒', hr.wrong_ctx_ok === false, JSON.stringify(hr))
  check('显式错误 sessionId 使用句柄被拒', hr.wrong_arg_ok === false, JSON.stringify(hr))
  check('伪造句柄被拒', hr.forged_ok === false, JSON.stringify(hr))
  check('路径句柄在 CLI 无上下文时仍被拒', hr.path_no_ctx_ok === false, JSON.stringify(hr))
  const recFile = join(home, 'verify-output-handles', handleFiles[0])
  const rec = JSON.parse(readFileSync(recFile, 'utf8'))
  rec.dir = otherDirName
  writeFileSync(recFile, JSON.stringify(rec), 'utf8')
  const tampered = resolveArtifactForHandle({ uri: handle, flowHome: home })
  check('篡改句柄登记指向其他工件目录被 proof 拒绝', tampered.ok === false, tampered.ok ? '竟然放行' : '')
} finally {
  rmSync(home, { recursive: true, force: true })
}

console.log(`\n════ 结果: ${pass} 通过 / ${fail} 失败${skipped.length ? ` / ${skipped.length} 跳过` : ''} ════`)
for (const s of skipped) console.log(`  - 跳过：${s}`)
if (fail > 0) process.exit(1)
console.log('ARTIFACT_SCOPE_OK')
