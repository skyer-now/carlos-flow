// verify 领域：真实工具实现与原始契约。
import path from 'node:path'
import {
  audit,
  readAuditState,
  ok,
  fail,
  fingerprintFailed,
  fingerprintError,
  evidenceIdentity,
  hardDenyFalsifyInvalidation,
  clearHardDenyFalsifyInvalidation,
  clearFalsifyInvalidationFailure,
  invalidateLastFalsify,
  checkCommandRules,
  withStateLock,
  commitState,
  workspaceFingerprintAsync,
  runVerifyCommand,
  runNegativeControl,
  computeOutputHash,
  claimStaleOffer,
  staleCaseIdentity,
  FLOW_HOME,
} from './shared.js'
import { presentVerifyOutput, resolveArtifactForRead } from '../verify-output.js'
import { collectVerifyFailure } from '../failure-memory.js'
import { resolveTaskWorkdir, markTaskRunning, clearTaskRunning } from '../worktree.js'

/**
 * 从测试失败日志中提取结构化 findings: [{ file, line, message }]
 * 针对 Node.js / TAP / Jest / Pytest / Go / Cargo / 典型堆栈进行提取
 */
export function extractVerifyFindings(stdout = '', stderr = '') {
  const combined = `${stderr}\n${stdout}`
  const lines = combined.split(/\r?\n/)
  const findings = []
  const seen = new Set()

  const add = (file, line, msg) => {
    const cleanFile = file ? String(file).replace(/^file:\/\/\/?/, '').replace(/\\/g, '/') : null
    const lineNum = Number(line) > 0 ? Number(line) : null
    const cleanMsg = String(msg || '').trim().slice(0, 300)
    if (!cleanMsg) return
    const key = `${cleanFile || ''}:${lineNum || ''}:${cleanMsg}`
    if (seen.has(key)) return
    seen.add(key)
    findings.push({ file: cleanFile, line: lineNum, message: cleanMsg })
  }

  for (let i = 0; i < lines.length && findings.length < 20; i++) {
    const l = lines[i]

    // 1. 匹配 Node 堆栈：括号内路径或裸路径
    const stackMatch = l.match(/\bat\s+(?:[^(]+?\(([^)]+?):(\d+):(\d+)\)|([^(\s]+?):(\d+):(\d+))\s*$/)
    if (stackMatch) {
      const file = stackMatch[1] || stackMatch[4]
      const line = stackMatch[2] || stackMatch[5]
      // 避免把 node 内部代码当成主要源码问题，但仍记录普通源码
      if (file && !file.startsWith('node:')) {
        const prev = lines[i - 1] && !/^\s*at\b/.test(lines[i - 1]) ? lines[i - 1].trim() : ''
        add(file, line, prev || l.trim())
      }
      continue
    }

    // 2. 匹配 TAP 或 Mocha 失败用例标题
    const tapMatch = l.match(/^(?:not ok\s+\d+\s+-\s+|[✗✕×]\s+)(.+)$/)
    if (tapMatch) {
      const desc = tapMatch[1].trim()
      let foundLoc = false
      // 向下探测 5 行看是否有位置信息
      for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
        const locMatch = lines[j].match(/(?:at:?\s+|location:?\s+['"]?)([A-Za-z0-9_./\\-]+\.[a-zA-Z0-9]+):(\d+)/)
        if (locMatch) {
          add(locMatch[1], locMatch[2], desc)
          foundLoc = true
          break
        }
      }
      if (!foundLoc) {
        // 未探测到准确文件位置时如实置空，绝不编造虚拟位置
        add(null, null, desc)
      }
      continue
    }

    // 3. 匹配编译器或静态检查诊断输出
    const diagMatch = l.match(/^([a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9]+)[:(](\d+)(?:[:,\s]\d+)?\)?[:\s]+(.*)$/)
    if (diagMatch) {
      add(diagMatch[1], diagMatch[2], diagMatch[3])
      continue
    }
  }

  return findings
}

const TOOLS = [
{
    name: 'flow_run_verify',
    description:
      '执行卡片中指定的验证命令，返回执行结果（退出码、stdout、stderr）。' +
      '用于在派发 executor 后验证其工作成果，或手动触发验证。',
    inputSchema: {
      type: 'object',
      properties: {
        expected: { type: 'object', description: '可选向导领取身份；无效绝不回退手动执行', properties: { caseKey: { type: 'string' } }, required: ['caseKey'], additionalProperties: false },
        force: { type: 'boolean', description: '是否强制重新执行验证命令，不复用缓存' },
        isolateHome: { type: 'boolean', default: false },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
        sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
        cwd: { type: 'string', description: '工作目录，默认 process.cwd()' },
      },
    },
    handler: async (args, context, runtime) => {
      try {
        const a = args || {}
        const sessionId = a.sessionId || 'unknown'
        const state = readAuditState(sessionId)
        if (!state.card) return fail('没有留痕，无法执行验证。')
        if (!state.card.verify || !state.card.verify.cmd)
          return fail('卡片未指定验证命令。')

        // 工作目录优先级：显式 cwd > 卡片提交时的项目目录 > server 进程 cwd。
        // 不能只拿 process.cwd() —— MCP server 是常驻进程，
        // 它的 cwd 是**启动时**的目录（可能是几个月前的某个旧仓库），
        // 于是 verify.cmd 会在错误的目录里跑，测试脚本找不到、路径全错，
        // 而门禁把这种失败当成了「验证不通过」（真 PASS 被误杀）。
        const cardProject =
          state.card.env && typeof state.card.env.project === 'string'
            ? state.card.env.project
            : ''
        // 任务卡声明了工作区就必须在它里面执行：
        // 登记缺失/不 ready/路径不符时 fail-closed，绝不悄悄回落到主目录后还报 PASS。
        const declaresWorktree = !!(state.card.env && state.card.env.worktree)
        const taskWorktree = resolveTaskWorkdir(state.card, { flowHome: FLOW_HOME })
        if (declaresWorktree && !taskWorktree) {
          return fail('任务卡声明的任务工作区未登记或不可用；拒绝回落到主目录执行。')
        }
        if (taskWorktree && a.cwd && path.resolve(a.cwd) !== path.resolve(taskWorktree.path)) {
          return fail('显式 cwd 与任务卡绑定的工作区不一致；拒绝在错误目录执行。')
        }
        let workdir = a.cwd || (taskWorktree ? taskWorktree.path : null) || cardProject || undefined
        // 记住「这次验证针对哪张卡」：命令跑完再写状态时，卡片可能已被替换。
        const verifiedIdentity = evidenceIdentity(state)
        const verifiedCardTs = state.card_ts
        let verifiedCmd = state.card.verify.cmd
        const hasExpected = Object.prototype.hasOwnProperty.call(a, 'expected')
        let receipt
        if (hasExpected) {
          if (!a.expected || typeof a.expected !== 'object' || Array.isArray(a.expected) ||
              Object.keys(a.expected).some(key => key !== 'caseKey') ||
              context?.session_id !== sessionId || context.workdir_is_local !== true || context.workdir_is_read_only !== false)
            return fail('向导领取身份或本地会话位置无效；不会自动重试或回退执行。')
          receipt = await claimStaleOffer(sessionId, a.expected, a.cwd, context.workdir)
          if (staleCaseIdentity(sessionId, state) !== receipt.caseKey)
            return fail('领取期间卡片或原验证已变化；领取已消耗，未执行命令，不会自动重放。')
          verifiedCmd = receipt.cmd
          workdir = receipt.cwd
        }

        // 15条通用防撞规则：R7/R8 危险命令与全局盲杀前置拦截
        const cmdRulesCheck = checkCommandRules(verifiedCmd)
        if (!cmdRulesCheck.ok) {
          const failViolation = cmdRulesCheck.violations.find((v) => v.level === 'FAIL')
          if (failViolation) {
            audit('decision', sessionId, {
              kind: 'command_denied',
              rule: failViolation.rule,
              reason: failViolation.message,
            })
            return fail(`${failViolation.message}\n💡 提示：${failViolation.hint}`)
          }
        }

        // 短路复用检查（防重复过度执行）：
        // 若当前卡片未变、命令一致、工作目录一致且代码 Diff 指纹未变，且未显式 force: true，
        // 且执行上下文（如 isolateHome）完全匹配时，
        // 则直接复用已有成功的 last_verify 结果，避免重复运行测试导致死循环或上下文浪费。
        const isForce = a.force === true
        const reqIsolateHome = a.isolateHome === true
        if (!isForce && !hasExpected && state.last_verify && state.last_verify.ok === true &&
            Number(state.last_verify.card_ts) === Number(verifiedCardTs) &&
            state.last_verify.cmd === verifiedCmd &&
            (state.last_verify.isolateHome === true) === reqIsolateHome &&
            path.resolve(state.last_verify.cwd || process.cwd()) === path.resolve(workdir || process.cwd())) {
          const currentFp = await workspaceFingerprintAsync(workdir || process.cwd(), runtime)
          if (!fingerprintFailed(currentFp) && currentFp.diff_sha256 &&
              currentFp.diff_sha256 === state.last_verify.fingerprint?.diff_sha256 &&
              currentFp.head === state.last_verify.fingerprint?.head) {
            // 异步采样完成后，只在短锁内核对原完整证据；不能把缓存 A 给新卡/新验证 B。
            let cacheCurrent = false
            await withStateLock(sessionId, () => {
              cacheCurrent = evidenceIdentity(readAuditState(sessionId)) === verifiedIdentity
            })
            if (!cacheCurrent) return fail('采样期间卡或原验证已变化；未复用旧缓存，也未执行旧命令。')
            return ok({
              ok: true,
              exitCode: state.last_verify.exitCode ?? 0,
              cached: true,
              reused: true,
              note: '工作区代码与上次验证完全一致且已通过，直接复用验证结果（如需强制重跑请传 force: true）。',
              output_hash: state.last_verify.output_hash,
              cwd: workdir || process.cwd(),
            })
          }
        }

        // ⚠️ 命令必须在**锁外**跑（最长 120s）。若把整段包进 withStateLock，
        // 持锁超过 staleMs（30s）就会被判陈旧并回收，另一个进程随即拿到同一把锁
        // → 两个进程同时写，比不加锁更难复现。
        //
        // 命令启动前采样工作区指纹（preFingerprint）：
        // 防竞态——若命令在运行期间代码被修改，而测试读取了修改前的旧文件/内存并返回 0，
        // 命令结束后采样的 postFingerprint 会与 preFingerprint 不一致。
        // 此类跨运行期改动必须被判为证据失效（STALE），绝不能把绿灯绑定给跑完后的新代码。
        const preFingerprint = await workspaceFingerprintAsync(workdir || process.cwd(), runtime)
        if (fingerprintFailed(preFingerprint)) return fail(fingerprintError(preFingerprint))

        // 连续相同失败死循环熔断检测（防无效重试空耗）：
        // 若在当前任务卡下，命令一致、工作区代码无变动（diff_sha256 相同），
        // 且此前已经连续 3 次验证失败，直接熔断拦截并提示调整思路。
        const currentDiffSha = preFingerprint?.diff_sha256 || ''
        const loopState = state.verify_loop_tracker
        if (!isForce && loopState &&
            loopState.cmd === verifiedCmd &&
            loopState.card_ts === verifiedCardTs &&
            loopState.diff_sha256 === currentDiffSha &&
            typeof loopState.fail_count === 'number' &&
            loopState.fail_count >= 3) {
          audit('decision', sessionId, {
            kind: 'verify_loop_blocked',
            cmd: verifiedCmd,
            fail_count: loopState.fail_count,
            diff_sha256: currentDiffSha,
            reason: '工作区代码无任何变动且验证已连续失败 3 次，触发死循环熔断拦截',
          })
          return fail(
            `[Carlos 熔断] 检测到工作区代码没有任何修改且已连续 ${loopState.fail_count} 次运行同一验证失败。` +
            '为避免死循环空耗 Token，当前验证已被熔断拦截。请先检查错误日志并调整代码后再重新执行验证（如确需强制重跑请传 force: true）。'
          )
        }

        // 缓存未命中与普通验证也须核命令前身份；换卡不能沿旧命令继续执行。
        let executionCurrent = false
        await withStateLock(sessionId, () => {
          const latest = readAuditState(sessionId)
          executionCurrent = evidenceIdentity(latest) === verifiedIdentity &&
            (!receipt || staleCaseIdentity(sessionId, latest) === receipt.caseKey)
        })
        if (!executionCurrent) return fail('采样期间卡或原验证已变化；未执行旧命令，不会自动重放。')

        // 执行后的异常出口也须保真：只作废对应旧记录，不覆盖新卡或后来验证。
        const persistUnavailable = async (execution, reason, observedFingerprint) => {
          let merged = false
          await commitState(sessionId, latest => {
            if (evidenceIdentity(latest) !== verifiedIdentity) return
            if (receipt && staleCaseIdentity(sessionId, latest) !== receipt.caseKey) return
            merged = true
            const knownExit = Number.isInteger(execution?.exitCode) && execution.exitCode >= 0
            latest.last_verify = {
              ts: new Date().toISOString(), cmd: verifiedCmd, cwd: workdir || process.cwd(),
              card_ts: verifiedCardTs, isolateHome: reqIsolateHome,
              ok: false, exitCode: execution?.exitCode ?? null,
              execution_state: knownExit ? 'exited' : 'unknown',
              execution_ok: knownExit ? execution.ok === true : null,
              evidence_state: 'unavailable', evidence_reason: reason,
              output_hash: execution ? computeOutputHash(execution.exitCode, execution.stdout, execution.stderr) : null,
              fingerprint: observedFingerprint || { ok: false, reason: 'verify_evidence_unavailable' },
            }
            latest.completed_ok = false
            latest.verdict = null
            latest.verdict_role = null
            latest.verdict_ts = 0
          })
          return merged
        }

        let markedRunning = false
        if (taskWorktree) {
          const marked = markTaskRunning(taskWorktree.task_id, { flowHome: FLOW_HOME })
          if (!marked.ok) return fail('任务工作区运行标记写入失败：' + marked.reason)
          markedRunning = true
        }
        let result
        try {
          result = await runVerifyCommand(verifiedCmd, workdir, {
            timeoutMs: a.timeoutMs,
            isolateHome: a.isolateHome,
            sendProgress: context?.sendProgress,
            progressToken: context?.progressToken,
          })
        } catch (error) {
          // 隔离清理可在命令结束后抛错；保留已知结果，不把清理故障冒充命令未执行。
          const merged = await persistUnavailable(error?.verifyResult, 'execution_or_cleanup_error')
          return fail(merged
            ? '执行或清理异常，原验证证据已置不可用；结果未知时先核状态，不自动重放。'
            : '执行或清理异常，但卡或原验证已变化；旧异常未覆盖新证据，不自动重放。')
        } finally {
          // 失败或异常不保留“运行中”，否则一次失败就会把工作区永久锁死。
          if (markedRunning && (!result || !result.ok)) {
            clearTaskRunning(taskWorktree.task_id, { flowHome: FLOW_HOME })
          }
        }
        let fingerprint
        try {
          fingerprint = await workspaceFingerprintAsync(workdir || process.cwd(), runtime)
        } catch {
          fingerprint = { ok: false, reason: 'verify_evidence_unavailable', errorCode: 'POST_SAMPLE_FAILED' }
        }
        if (fingerprintFailed(fingerprint)) {
          const merged = await persistUnavailable(result, 'post_fingerprint_failed', fingerprint)
          return fail(merged
            ? '命令已执行，但结束指纹不可用；对应旧成功已作废，请先核对状态，不自动重放。'
            : '命令已执行，但结束指纹不可用且卡或原验证已变化；未覆盖新证据，不自动重放。')
        }

        // 双指纹竞态断言：启动前 vs 结束后指纹必须完全一致
        const raceDetected =
          fingerprint.diff_sha256 !== preFingerprint.diff_sha256 ||
          fingerprint.head !== preFingerprint.head
        if (raceDetected) {
          // 先持久化证据不可用；审计追加异常不能把对应旧成功留绿。
          const merged = await persistUnavailable(result, 'workspace_changed_during_run', fingerprint)
          if (!merged) return fail('命令已执行，期间工作区及原证据身份已变化；未覆盖新证据，不自动重放。')
          audit('decision', sessionId, {
            kind: 'verify_race_detected',
            reason: '验证命令执行期间工作区代码发生变动，当前验证结果作废',
            pre_diff_sha256: preFingerprint.diff_sha256,
            post_diff_sha256: fingerprint.diff_sha256,
          })
          return fail(
            '验证命令执行期间检测到工作区代码被改动（验证竞态），该次验证结果已自动作废。' +
              '请确保代码不再变动后重新执行 flow_run_verify。',
          )
        }

        const outputHash = computeOutputHash(
          result.exitCode,
          result.stdout,
          result.stderr,
        )

        // 短锁内重新读最新状态，只合并 last_verify（不覆盖别人写的其它字段）。
        let merged = false
        await commitState(sessionId, (state2) => {
          if (evidenceIdentity(state2) !== verifiedIdentity) return
          if (receipt && staleCaseIdentity(sessionId, state2) !== receipt.caseKey) return
          merged = true
          state2.last_verify = {
            ts: new Date().toISOString(),
            cmd: verifiedCmd,
            cwd: workdir || process.cwd(),
            exitCode: result.exitCode,
            ok: result.ok && !fingerprintFailed(fingerprint),
            isolateHome: reqIsolateHome,
            // card_ts：把证据绑定到**当前这张卡**，防止「旧卡的验证结果」被新卡复用
            // （新卡即使写了同一条命令，也不该继承上一张卡的绿灯）。
            card_ts: receipt ? receipt.cardTs : verifiedCardTs,
            // 输出指纹：把「验证通过」绑定到一次可复现的运行，而不是「我说过了」。
            output_hash: outputHash,
            // 代码状态指纹：把「验证通过」绑定到**当时的代码状态**。
            // 没有它，验证通过后再改坏代码，flow_verdict(PASS) 仍会放行（见 A1）。
            fingerprint,
          }
          // 验证失败意味着旧裁定失效：不能让 flow_status.completed_ok 继续报绿。
          // 只清裁定字段，不碰卡、快照与审计；重新验证通过后可重新走双轴。
          if (!state2.last_verify.ok) {
            state2.completed_ok = false
            state2.verdict = null
            state2.verdict_role = null
            state2.verdict_ts = 0

            // 维护连续验证失败死循环计数器
            const prevLoop = state2.verify_loop_tracker
            const currentDiff = fingerprint?.diff_sha256 || ''
            if (prevLoop && prevLoop.cmd === verifiedCmd && prevLoop.card_ts === verifiedCardTs && prevLoop.diff_sha256 === currentDiff) {
              state2.verify_loop_tracker = {
                cmd: verifiedCmd,
                card_ts: verifiedCardTs,
                diff_sha256: currentDiff,
                fail_count: (prevLoop.fail_count || 0) + 1,
              }
            } else {
              state2.verify_loop_tracker = {
                cmd: verifiedCmd,
                card_ts: verifiedCardTs,
                diff_sha256: currentDiff,
                fail_count: 1,
              }
            }
          } else {
            // 验证通过时重置死循环计数器
            state2.verify_loop_tracker = null
          }
        })

        if (!merged) return fail('命令已执行，但卡或原验证已变化；旧结果未覆盖新证据，禁止重放。')
        if (fingerprintFailed(fingerprint)) return fail(fingerprintError(fingerprint))
        // 阶段二接线：只把明确的业务断言失败采集为“待核实经验”。
        // 语法/缺模块/权限/超时/未知 IO 一律不入库（分类函数内部拒绝）。
        // 采集失败不影响验证结果，也不向调用方谎报保存成功。
        if (!result.ok) {
          try {
            collectVerifyFailure(
              { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, timedOut: result.timedOut },
              {
                flowHome: FLOW_HOME,
                cwd: workdir || process.cwd(),
                sessionId,
                cardTs: receipt ? receipt.cardTs : verifiedCardTs,
                cmd: verifiedCmd,
              },
            )
          } catch {}
        }
        const presented = await presentVerifyOutput(result, { flowHome: FLOW_HOME, sessionId, outputHash })
        const findings = !result.ok ? extractVerifyFindings(result.stdout, result.stderr) : []
        return ok({
          ...presented,
          findings,
          cwd: workdir || process.cwd(),
        })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
{
    name: 'flow_falsify',
    description:
      '负对照（negative control）：把工作区还原到派发时的「改动前」状态跑同一 verify.cmd，要求它**失败**；' +
      '再还原「改动后」状态跑一次，要求它**通过**。只有「改动前失败 + 改动后通过」才证明这个测试真的在测本次改动' +
      '（而不是 `|| true` / `echo ok` 这类空测试）。记 PASS 裁定前必须先做负对照。',
    inputSchema: {
      type: 'object',
      properties: {
        isolateHome: { type: 'boolean', default: false },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
        sessionId: { type: 'string', description: '会话 ID，默认 unknown' },
        cwd: { type: 'string', description: '工作目录，默认 process.cwd()' },
      },
    },
    handler: async (args, context, runtime) => {
      try {
        const a = args || {}
        const sessionId = a.sessionId || 'unknown'
        if (sessionId === 'unknown') {
          return fail('拒绝在 unknown 会话执行负对照（防止跨会话备份与还原串扰），请提供明确的 sessionId。')
        }
        const state = readAuditState(sessionId)
        if (!state.card) return fail('没有留痕，无法做负对照。')
        if (!state.card.verify || !state.card.verify.cmd)
          return fail('卡片未指定验证命令，无法做负对照。')

        const cardProject =
          state.card.env && typeof state.card.env.project === 'string'
            ? state.card.env.project
            : ''
        const workdir = a.cwd || cardProject || undefined

        const falsifiedIdentity = evidenceIdentity(state, true)
        const activeCardTs =
          (typeof state.card_ts === 'number' && Number.isSafeInteger(state.card_ts) && state.card_ts > 0)
            ? state.card_ts
            : null
        if (!activeCardTs) {
          return fail('当前任务卡缺少有效的服务端状态卡号（state.card_ts），拒绝执行负对照。')
        }

        // 15条通用防撞规则：R7/R8/R16 危险命令与全局盲杀、不可逆外部副作用前置拦截
        const cmdRulesCheck = checkCommandRules(state.card.verify.cmd)
        if (!cmdRulesCheck.ok) {
          const failViolation = cmdRulesCheck.violations.find((v) => v.level === 'FAIL')
          if (failViolation) {
            const reason = `负对照命令规则拦截：${failViolation.message}`
            const invalidated = await invalidateLastFalsify(
              sessionId,
              state.card_ts,
              reason,
              falsifiedIdentity,
            )
            audit('decision', sessionId, {
              kind: 'command_denied',
              rule: failViolation.rule,
              reason: failViolation.message,
            })
            if (!invalidated.ok) {
              return fail(`${failViolation.message}\n💡 提示：${failViolation.hint}（既有负对照结论未能作废：${invalidated.reason}）`)
            }
            return fail(`${failViolation.message}\n💡 提示：${failViolation.hint}`)
          }
        }
        let r
        try {
          r = await runNegativeControl(
            sessionId,
            state.card.verify.cmd,
            workdir,
            {
              timeoutMs: a.timeoutMs,
              isolateHome: a.isolateHome,
              sendProgress: context?.sendProgress,
              progressToken: context?.progressToken,
              cardTs: activeCardTs,
            },
          )
        } catch (e) {
          // 负对照**抛异常**（如参数非法、工作区不可读）同样必须作废既有 last_falsify。
          // 否则上一次「meaningful」的旧结论会继续支撑 PASS —— 门禁就变成了
          // 「只要历史上通过过一次就永远通过」。
          const reason =
            '负对照执行异常：' + (e && e.message ? e.message : String(e));
          const invalidated = await invalidateLastFalsify(
            sessionId,
            state.card_ts,
            reason,
            falsifiedIdentity,
          )
          audit('run', sessionId, {
            kind: 'falsify_denied',
            reason: reason,
            card_ts: state.card_ts,
          })
          if (!invalidated.ok) {
            return fail(
              reason +
                '（既有负对照结论**未能作废**：' +
                invalidated.reason +
                '；' +
                (invalidated.marker === 'not_written'
                  ? '「不可 PASS」标记也写不进去，本进程内已硬拒 PASS（跨进程持久化需先修复状态存储），请修复状态存储后重新做负对照'
                  : '本会话已被标记为不可 PASS，请修复状态存储后重新做负对照') +
                '）',
            )
          }
          return fail(reason + '（既有负对照结论已作废，请修复后重新做负对照）');
        }
        if (!r.ok) {
          // 先作废，再审计；审计抛错不能保留既有 meaningful。
          const invalidated = await invalidateLastFalsify(
            sessionId,
            state.card_ts,
            r.error || '负对照无法执行',
            falsifiedIdentity,
          )
          audit('run', sessionId, {
            kind: 'falsify_denied',
            reason: r.error || '负对照无法执行',
            card_ts: state.card_ts,
          })
          if (!invalidated.ok) {
            return fail(
              (r.error || '负对照无法执行') +
                '（既有负对照结论**未能作废**：' +
                invalidated.reason +
                '；' +
                (invalidated.marker === 'not_written'
                  ? '「不可 PASS」标记也写不进去，本进程内已硬拒 PASS（跨进程持久化需先修复状态存储），请修复状态存储后重新做负对照'
                  : '本会话已被标记为不可 PASS，请修复状态存储后重新做负对照') +
                '）',
            )
          }
          return fail(r.error || '负对照无法执行')
        }

        const falsifiedCardTs = state.card_ts
        const falsifiedCmd = state.card.verify.cmd
        // 指纹要 spawn 一次 git，属于「慢操作」，必须在拿锁之前算好。
        const falsifiedFingerprint = await workspaceFingerprintAsync(
          workdir || process.cwd(), runtime,
        )

        // 负对照本身跑了两次命令（最长 240s），同样只能在锁外跑；写入段用短锁合并，
        // 只覆盖 last_falsify / last_verify 两个字段，不碰别人写的其它字段。
        let merged = false
        await commitState(sessionId, (state2) => {
          if (evidenceIdentity(state2, true) !== falsifiedIdentity) return
          merged = true
          state2.last_falsify = {
            ts: new Date().toISOString(),
            cmd: falsifiedCmd,
            cwd: workdir || process.cwd(),
            verdict: r.verdict,
            reason: r.reason,
            // 证据必须属于**当前卡片**（与 last_verify 同口径）：
            // 旧卡的负对照结论不得冒充新卡的证据。
            card_ts: falsifiedCardTs,
            before: {
              exitCode: r.before.exitCode,
              ok: r.before.ok,
              hash: r.before.hash,
            },
            after: {
              exitCode: r.after.exitCode,
              ok: r.after.ok,
              hash: r.after.hash,
            },
            // 工作区还原是否被核对通过（ok=false 表示负对照过程中改动可能没被完整写回）。
            // 还原核对结果随裁定一起暴露 —— 免得「改动消失」只留在 stderr 里。
            // 裁定闸另外独立核一次 restore.ok（还原没核对通过就不给 PASS）。
            restore: r.restore
              ? {
                  ok: r.restore.ok,
                  checked: r.restore.checked,
                  mismatched: r.restore.mismatched,
                }
              : null,
          }
          // 把「改动后」的运行写为 last_verify —— 裁定的证据绑定到这一次运行。
          state2.last_verify = {
            ts: new Date().toISOString(),
            cmd: falsifiedCmd,
            cwd: workdir || process.cwd(),
            exitCode: r.after.exitCode,
            ok: r.after.ok && !fingerprintFailed(falsifiedFingerprint),
            output_hash: r.after.hash,
            card_ts: falsifiedCardTs,
            // 代码状态指纹：负对照同样是一次「验证通过」，
            // 必须与 flow_run_verify 一样绑定代码状态，
            // 否则「先负对照、再改代码、再记 PASS」这条路径会绕过 STALE 闸门。
            fingerprint: falsifiedFingerprint,
          }
        })

        if (!merged) return fail('负对照已还原，但卡或证据已变化；旧结果未覆盖新证据，禁止重放。')
        // 本次负对照的结论已经写进状态：之前「作废旧结论失败」留下的不可 PASS 标记
        // 可以撤销（新的结论属于当前卡，且已通过证据一致性校验）。
        // 撤不掉必须**如实报告**：标记留着就一直挡着 PASS，而用户重跑负对照也清不掉。
        const clearedMarker = clearFalsifyInvalidationFailure(sessionId)
        if (!clearedMarker.ok) {
          hardDenyFalsifyInvalidation(
            sessionId,
            falsifiedCardTs,
            '旧的「不可 PASS」标记清除失败：' + clearedMarker.error,
          )
        } else {
          clearHardDenyFalsifyInvalidation(sessionId)
        }
        audit('run', sessionId, {
          kind: 'falsify',
          verdict: r.verdict,
          before_exit: r.before.exitCode,
          after_exit: r.after.exitCode,
          before_hash: r.before.hash,
          after_hash: r.after.hash,
          restore_ok: r.restore ? r.restore.ok : null,
          restore_mismatched: r.restore ? r.restore.mismatched : [],
          recovered_files: r.recovered ? r.recovered.files : 0,
        })

        if (fingerprintFailed(falsifiedFingerprint))
          return fail(fingerprintError(falsifiedFingerprint))
        const trunc = (s) =>
          typeof s === 'string' && s.length > 2000 ? s.slice(0, 2000) + '…' : s
        return ok({
          ok: true,
          verdict: r.verdict,
          reason: r.reason,
          before: {
            exitCode: r.before.exitCode,
            ok: r.before.ok,
            hash: r.before.hash,
            stdout: trunc(r.before.stdout),
            stderr: trunc(r.before.stderr),
          },
          after: {
            exitCode: r.after.exitCode,
            ok: r.after.ok,
            hash: r.after.hash,
            stdout: trunc(r.after.stdout),
            stderr: trunc(r.after.stderr),
          },
          // 工作区还原的核对结果（失败时备份已保留，下次调用会先尝试恢复）
          restore: r.restore || null,
          // 本次调用开始时恢复掉的「上一次被中断的负对照」残留
          recovered: r.recovered || null,
          note:
            (r.verdict === 'meaningful'
              ? '负对照通过：测试有判别力，可以记 PASS。'
              : '负对照未通过：不能记 PASS。' + r.reason) +
            (r.restore && r.restore.ok === false
              ? ' ⚠️ 但工作区还原未通过核对，以下文件与进入负对照前不一致：' +
                (r.restore.mismatched || []).join(', ') +
                '（备份已保留，请人工确认后修复）'
              : '') +
            (!clearedMarker.ok
              ? ' ⚠️ 旧的「不可 PASS」标记清除失败（' +
                clearedMarker.error +
                '）：标记仍在，裁定闸会继续拒 PASS，请人工删除该文件后重试。'
              : ''),
        })
      } catch (e) {
        return fail(e && e.message ? e.message : String(e))
      }
    },
  },
  {
    name: 'flow_read_artifact',
    description:
      '读取已句柄化落盘的工件日志切片（如 verify 输出或超大测试日志）。' +
      '用于 Agent 按需 range fetch 局部日志，避免全量大对象撑爆上下文。' +
      '只能读本会话自己生成的工件：需要宿主注入的会话上下文（carlosContext.session_id）；' +
      'CLI 直连没有可信会话身份，不支持读取。',
    inputSchema: {
      type: 'object',
      properties: {
        artifact_uri: {
          type: 'string',
          description: '工件句柄路径或 URI（如 output_metadata.artifact.path 或 carlos:// 句柄）',
        },
        stream: {
          type: 'string',
          enum: ['stdout', 'stderr', 'both', 'raw'],
          description: '可选输出流（默认按 stdout/stderr/raw 顺序自动匹配第一非空流；传 stderr 可读取错误输出）',
        },
        maxBytes: {
          type: 'integer',
          description: '单次读取响应的最大字节预算（默认 64KB，最高 512KB）',
        },
        byteOffset: {
          type: 'integer',
          description: '在单行超长时从该字节偏移量续读（0-indexed）',
        },
        offset: {
          type: 'integer',
          description: '从第几行开始读取（0-indexed，默认 0）',
        },
        limit: {
          type: 'integer',
          description: '最多读取多少行（默认 100）',
        },
      },
      required: ['artifact_uri'],
    },
    handler: async (args, context) => {
      try {
        const a = args || {}
        if (!String(a.artifact_uri || '').trim()) return fail('未指定 artifact_uri')
        // 会话身份只取宿主注入的 context.session_id（传输位置可信，非加密认证）。
        // 不回退入参：CLI 直连没有 carlosContext，因此不能读工件，宁可拒绝也不猜身份。
        const trustedSessionId =
          context && typeof context.session_id === 'string' && context.session_id.trim()
            ? context.session_id
            : null
        if (!trustedSessionId) {
          return fail(
            '缺少可信会话身份：本工具只允许经宿主调用（carlosContext.session_id）时读取工件；' +
              'CLI 直连没有可信身份，不支持读取工件。',
          )
        }
        // 显式 sessionId 优先是全局既有策略，这里不改它；但与本工具的可信身份不一致即拒，
        // 否则调用方可以自报别人的会话 id 越权读取。
        if (a.sessionId !== undefined && a.sessionId !== null && a.sessionId !== trustedSessionId) {
          return fail('会话身份与调用上下文不一致，拒绝读取工件')
        }
        // 安全边界：只允许读本插件为本会话生成的工件；目录外/跨会话/链接一律拒。
        const resolved = resolveArtifactForRead({
          uri: a.artifact_uri,
          flowHome: FLOW_HOME,
          sessionId: trustedSessionId,
        })
        if (resolved.ok !== true) return fail('读取工件被拒绝：' + resolved.error)
        const filePath = resolved.path
        const fsMod = await import('node:fs')
        const content = fsMod.readFileSync(filePath, 'utf8')
        let parsed
        try {
          parsed = JSON.parse(content)
        } catch {
          parsed = { raw: content }
        }

        const chosenStream = String(a.stream || '').trim().toLowerCase()
        let textToSlice = ''
        if (chosenStream === 'stderr') {
          textToSlice = parsed.stderr || ''
        } else if (chosenStream === 'stdout') {
          textToSlice = parsed.stdout || ''
        } else if (chosenStream === 'both') {
          textToSlice = [parsed.stdout, parsed.stderr].filter(Boolean).join('\n')
        } else if (chosenStream === 'raw') {
          textToSlice = parsed.raw || content
        } else {
          // 默认兼容旧行为：按 stdout -> stderr -> raw -> content 降级
          textToSlice = parsed.stdout || parsed.stderr || parsed.raw || content
        }

        const lines = String(textToSlice).split(/\r?\n/)
        const offset = Number.isInteger(a.offset) && a.offset >= 0 ? a.offset : 0
        const limit = Number.isInteger(a.limit) && a.limit > 0 ? a.limit : 100
        const maxBytesBudget = Number.isInteger(a.maxBytes) && a.maxBytes > 0
          ? Math.min(a.maxBytes, 512 * 1024)
          : 64 * 1024 // 默认单次响应预算 64KB
        const byteOffset = Number.isInteger(a.byteOffset) && a.byteOffset >= 0 ? a.byteOffset : 0

        const slice = []
        let currentBytes = 0
        let nextByteOffset = null
        let reachedBudget = false
        let returnedLinesCount = 0

        for (let i = offset; i < lines.length && returnedLinesCount < limit; i++) {
          let line = lines[i]
          let lineBuf = Buffer.from(line, 'utf8')

          // 若指定了行内起始字节偏移量（通常针对超长单行）
          if (slice.length === 0 && byteOffset > 0 && byteOffset < lineBuf.length) {
            lineBuf = lineBuf.subarray(byteOffset)
            line = lineBuf.toString('utf8')
          }

          if (currentBytes + lineBuf.length > maxBytesBudget) {
            reachedBudget = true
            // 如果这一行塞不完，按安全字节截断并提供续读 byteOffset
            const remainingBudget = maxBytesBudget - currentBytes
            if (remainingBudget > 64) {
              const safeBuf = lineBuf.subarray(0, remainingBudget)
              const safeText = safeBuf.toString('utf8')
              slice.push(safeText)
              nextByteOffset = (slice.length === 1 && byteOffset > 0 ? byteOffset : 0) + safeBuf.length
              returnedLinesCount++
            } else if (slice.length === 0) {
              // 单行第一段至少返回少量字符并标明续读点
              const safeBuf = lineBuf.subarray(0, Math.min(lineBuf.length, 512))
              slice.push(safeBuf.toString('utf8'))
              nextByteOffset = (byteOffset || 0) + safeBuf.length
              returnedLinesCount++
            }
            break
          }

          slice.push(line)
          currentBytes += lineBuf.length + 1 // +1 计入换行
          returnedLinesCount++
        }

        const hasMore = (offset + returnedLinesCount < lines.length) || reachedBudget

        return ok({
          ok: true,
          artifact_uri: a.artifact_uri,
          stream: chosenStream || 'default',
          total_lines: lines.length,
          offset,
          limit,
          returned_lines: slice.length,
          has_more: hasMore,
          lines: slice,
          bytes: currentBytes,
          ...(nextByteOffset !== null ? { next_byte_offset: nextByteOffset, next_offset: offset + returnedLinesCount - 1 } : {}),
          exitCode: parsed.exitCode ?? null,
          output_hash: parsed.output_hash ?? null,
        })
      } catch (e) {
        return fail('读取工件失败：' + (e?.message || String(e)))
      }
    },
  },
]
export { TOOLS }
