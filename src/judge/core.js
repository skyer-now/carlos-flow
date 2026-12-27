// 判定核心：把"工具 + 目标 + 规模 + 风险 + 用户姿态"收敛成三类动作。
//
//   写前（onToolBefore）  ：放行 / 拦一次（减速带）。对所有非 bypass/observe 的 agent 生效；
//                           受管 agent（carlos / executor）不再绕过凭证、门禁状态、越界与危险命令检查。
//   回合末（onIdle）      ：对本轮改动跑 L1 检查，通过静默，失败才给出反馈文本。
//   会话姿态（onUserMessage）：情绪与明确审核请求只会把姿态收紧，永远不会放宽。
//
// 红线（由 test/judge-core.test.mjs 的单调性用例守着）：
//   1. 姿态变严格 / 风险类别变高，决策只会更严，不会更松；
//   2. 配置缺失、损坏、字段非法一律退回默认，不会因此放宽；
//   3. 减速带是"拦一次要求确认"，不是硬拒绝——不该审的场景不能把日常开发拖慢。
//
// 所有函数都不抛错：内部异常按"放行 + 记降级事件"处理，判定核心自己出问题不能阻塞用户。
import { toolClass, extractWriteTargets, classifyPath, countsTowardScale, pathKey, normalizePath } from './paths.js'
import { classifyShell } from './shell.js'
import { classifyEmotion } from './emotion.js'
import { loadConfig, projectSettings } from './config.js'
import { findCardScope, scopeCovers, runsDir, isValidWritableCardState, listActiveCardsForCwd } from './card-scope.js'
import fs from 'node:fs'
import path from 'node:path'
import { friendlyGuidance } from '../friendly-guidance.js'
import { preImage } from './snapshot.js'
import { runL1, fileItemIdentity } from './audit-l1.js'
import { appendLedger, emitEvent, pruneOld } from './ledger.js'
import * as S from './session-state.js'
import { createHash } from 'node:crypto'

const STALE_TURN_MS = 30 * 60 * 1000

// ---- OpenCode 写前 scope 解析（不做跨会话选卡绑定） ---------------------------
//
// OpenCode 的写前拦截按「当前会话自己的有效任务卡 → 当前项目唯一活跃卡」解析；
// 多张活跃卡时不猜卡，也不写入/读取跨会话绑定表。

const CARD_SID_RE = /^[A-Za-z0-9._-]{1,96}$/

function readSessionCardState(cardSid, env) {
  if (typeof cardSid !== 'string' || !CARD_SID_RE.test(cardSid)) return null
  try {
    const st = JSON.parse(fs.readFileSync(path.join(runsDir(env), cardSid, 'state.json'), 'utf8'))
    return st && typeof st === 'object' && !Array.isArray(st) ? st : null
  } catch {
    return null
  }
}

/**
 * OpenCode 写前判定应解析到哪张任务卡：
 *   · 当前会话自己的任务卡可写有效 → 用自己的卡；
 *   · 否则当前项目恰好只有 1 张活跃卡 → 临时解析到这张卡；
 *   · 自己的卡失效/占位待补、多张活跃卡或没有卡 → 返回 null，不猜卡。
 */
export function resolveOpenCodeScopeCard(sid, cwd, env = process.env, now = Date.now()) {
  if (typeof sid !== 'string' || !sid) return null
  const own = readSessionCardState(sid, env)
  if (own && own.card && typeof own.card === 'object' && isValidWritableCardState(own, now)) {
    return { cardSid: sid, source: 'own' }
  }
  const cards = listActiveCardsForCwd(cwd, env, now)
  if (cards.length === 1) return { cardSid: cards[0].sid, source: 'single' }
  return null
}

function short(file, cwd) {
  const f = String(file || '').replace(/\\/g, '/')
  if (cwd) {
    const c = String(cwd).replace(/\\/g, '/').replace(/\/$/, '')
    if (pathKey(f).startsWith(pathKey(c) + '/')) return f.slice(c.length + 1)
  }
  return f.split('/').slice(-3).join('/')
}

function hash8(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 8)
}

/**
 * 调用方身份是否可信（v3.6.0）。
 *
 * 只有宿主适配层（OpenCode 进程内插件、Cindy 宿主私有 RPC、Claude Code 钩子脚本）带来的
 * agent / platform / cwd 才能影响判定；经 MCP 工具（Agent 可达）进来的上下文一律标 untrusted:true，
 * 其自报的 agent / platform 既不参与“跳过 / 受管放行 / 降级 / 结束本轮”，也不写进会话状态。
 */
export function identityOf(ctx) {
  if (ctx && ctx.untrusted === true) return { agent: '', platform: 'mcp', cwd: ctx.hostCwd || '', persist: {} }
  const agent = String((ctx && ctx.agent) || '')
  return { agent, platform: ctx && ctx.platform, cwd: ctx && ctx.cwd, persist: { platform: ctx && ctx.platform, agent: ctx && ctx.agent, cwd: ctx && ctx.cwd } }
}

/** 该 agent 是否由原有闸门管辖（carlos / executor）。保留导出与配置字段兼容；不再作为跳过检查的依据。 */
export function isGoverned(cfg, agent) {
  return cfg.governedAgents.includes(String(agent || ''))
}

// 绕过词只在肯定语境下生效："不要直接干 / 别免检" 这类否定不算（否则会把减速带关掉，违背只收紧）。
const NEGATION_BEFORE = /(不要|别|勿|不能|不可|不许|禁止|不准|没让|不是)\s*$/
function hasAffirmative(text, word) {
  let i = text.indexOf(word)
  while (i >= 0) {
    if (!NEGATION_BEFORE.test(text.slice(Math.max(0, i - 4), i))) return true
    i = text.indexOf(word, i + word.length)
  }
  return false
}

function degrade(env, where, e, ctx) {
  emitEvent('degraded', { where, reason: String((e && e.message) || e).slice(0, 120), platform: ctx && ctx.platform, sid: ctx && ctx.sid }, env)
}

// ---- 用户消息：姿态、绕过词、遗留提醒 ----------------------------------------

/**
 * 处理一条用户消息：开启新一轮、识别绕过词、分类情绪并更新姿态。
 * 返回 { kind, strict, auditRequest, selfVerify, bypass, reminder }。
 * reminder 是"上一轮有未处理的检查点问题"的一次性提醒文本（调用方可附到消息末尾）。
 */
export function onUserMessage(ctx) {
  // Agent 可达入口（flow_judge user_message 经 MCP 工具到这里）：只能收紧，不能放宽。
  // 绕过词与确认码在这里一律不生效，ctx 上的任何「可信」字段也被忽略。
  return processUserMessage(ctx, false)
}

/**
 * 可验证的真实用户消息入口：只供 OpenCode 插件的 prompt/chat.message 钩子（进程内）与
 * Cindy will-user-message 宿主钩子经私有 RPC（carlos/user-turn，仅宿主托管进程存在）调用。
 * 它不是 MCP 工具，handlers/ 下没有任何代码引用它（由 test/user-confirm-source.test.mjs 守护）。
 */
export function onVerifiedUserMessage(ctx) {
  return processUserMessage(ctx, true)
}

function processUserMessage(ctx, verified) {
  const env = ctx.env || process.env
  const out = { kind: 'neutral', strict: false, auditRequest: false, selfVerify: false, bypass: false, reminder: null, confirmed: 0 }
  try {
    const cfg = ctx.cfg || loadConfig({ env })
    const id = identityOf(ctx)
    const st = S.loadSession(ctx.sid, env, id.persist)
    const now = Date.now()
    const text = String(ctx.text || '')

    if (st.turn.active && now - st.turn.startedAt > STALE_TURN_MS) S.endTurn(st)
    S.beginTurn(st, now)

    // 确认码兑换：只在可验证的真实用户消息入口生效。
    if (verified) {
      const redeemed = S.redeemFromUserText(st, text, now)
      if (redeemed.length) {
        out.confirmed = redeemed.length
        emitEvent('confirm_redeemed', { sid: st.sid, platform: identityOf(ctx).platform, count: redeemed.length }, env)
      }
    }

    // 绕过词：同样只在可验证入口生效；普通工具调用传入的文本不得开启 bypass。
    if (verified && cfg.bypassWords.some((w) => hasAffirmative(text, w))) {
      S.activateBypass(st, cfg.bypassTtlMs, now)
      out.bypass = true
      emitEvent('bypass_on', { sid: st.sid, platform: identityOf(ctx).platform, ttlMs: cfg.bypassTtlMs }, env)
    }

    if (cfg.features.emotion !== 'off') {
      const e = classifyEmotion(text, { prevTurnWrote: st.session.lastTurnWrote })
      Object.assign(out, { kind: e.kind, strict: e.strict, auditRequest: e.auditRequest, selfVerify: e.selfVerify })
      if (e.kind !== 'neutral') {
        emitEvent('emotion', { sid: st.sid, platform: identityOf(ctx).platform, kind: e.kind, strict: e.strict, auditRequest: e.auditRequest, mode: cfg.features.emotion }, env)
      }
      if (cfg.features.emotion === 'enforce') {
        if (e.strict) S.setStrict(st, e.kind, cfg.postureTurns, now)
        if (e.auditRequest) st.turn.userAuditRequest = true
      }
    }

    if (st.session.unresolved) {
      out.reminder = '[Carlos 提醒] 上一轮检查点发现的问题尚未处理，请先确认并处理后再继续新的改动。'
      st.session.unresolved = false
    }
    S.saveSession(st, env)
  } catch (e) {
    degrade(env, 'onUserMessage', e, ctx)
  }
  return out
}

// ---- 写前 -------------------------------------------------------------------

function nagMessage(code, detail, confirmCode, ttlMs, mode) {
  const how = confirmCode
    ? `需要用户本人在对话里回复「确认 ${confirmCode}」（${Math.round((ttlMs || 600000) / 60000)} 分钟内有效，仅放行原操作一次）；收到确认后再原样重试。Agent 无法代替用户确认，未确认前直接重试仍会被拦截。`
    : ''
  if (code === 'credential_write') {
    const legacy = `[Carlos 减速带] 即将写入凭证类文件：${detail}。请先向用户说明这次写入的目的，${how}`
    return friendlyGuidance('sensitive_file', {
      mode,
      file: detail,
      confirmCode,
      ttlMs,
      technicalMessage: legacy,
    })
  }
  if (code === 'scope_violation') {
    const legacy = `[Carlos 减速带] 即将修改任务卡 scope 范围外的文件（越界写入）：${detail}。请先向用户说明原因，${how}`
    return friendlyGuidance('scope_violation', {
      mode,
      files: detail ? [detail] : [],
      confirmCode,
      ttlMs,
      technicalMessage: legacy,
    })
  }
  if (code === 'gate_state_write') {
    return `[Carlos 减速带] 即将改写 Carlos 门禁状态文件：${detail}（授权台账、确认码与判定配置都在这里，改动会影响门禁判断）。请先向用户说明原因，${how}`
  }
  if (code === 'danger_shell') {
    return `[Carlos 减速带] 该命令有破坏性或对外发布效果：${detail}。请先向用户说明命令及影响，${how}`
  }
  return `[Carlos 减速带] ${detail}`
}

/**
 * 工具调用前判定。
 * 返回 { action: 'allow'|'nag', mode, code?, message?, targets, unknownTarget }
 *   · action='nag' 且 mode='enforce'：调用方应拦下这次调用并把 message 回给模型；
 *   · mode='shadow'：只记录事件，调用方照常放行；
 *   · observe=true 时只记账不拦截；bypass 时按用户本人已确认的免检放行。
 *   · 受管 agent（carlos / executor）不再跳过凭证、门禁状态、越界与危险命令检查。
 */
export function onToolBefore(ctx) {
  const env = ctx.env || process.env
  const result = { action: 'allow', mode: 'enforce', targets: [], unknownTarget: false }
  try {
    const cfg = ctx.cfg || loadConfig({ env })
    const id = identityOf(ctx)
    const agent = id.agent
    if (agent && cfg.skipAgents.includes(agent)) return result
    const tclass = toolClass(ctx.tool)
    if (tclass === 'read' || tclass === 'other') return result

    pruneOld(env)
    const st = S.loadSession(ctx.sid, env, id.persist)
    const now = Date.now()
    // observe=true：宿主只旁听（事件发生在工具执行之后），不判定、不拦、也拿不到改动前快照，只记账。
    const observe = ctx.observe === true
    const bypass = S.bypassActive(st, now)
    const proj = projectSettings(cfg, ctx.cwd)
    let nag = null // { code, mode, detail }

    if (tclass === 'write') {
      // onPermissionEvaluate 已经拿到了宿主解析好的目标列表（相对 cwd），不再从入参里猜。
      const ex = Array.isArray(ctx.targets)
        ? { targets: ctx.targets.map((p) => ({ path: p, op: 'write' })), unknown: false }
        : extractWriteTargets(ctx.tool, ctx.input, ctx.cwd)
      result.unknownTarget = ex.unknown
      const targets = ex.targets.map((t) => ({ ...t, cls: classifyPath(t.path, env) }))
      result.targets = targets
      if (ex.unknown) st.turn.gap = true

      if (!observe && !bypass) {
        const cred = targets.find((t) => t.cls === 'credential')
        const gate = targets.find((t) => t.cls === 'gate_state')
        if (cred && cfg.features.preWrite !== 'off') {
          nag = { code: 'credential_write', hard: true, mode: cfg.features.preWrite, detail: short(cred.path, ctx.cwd), key: 'cred|' + pathKey(cred.path) }
        } else if (gate && cfg.features.preWrite !== 'off') {
          nag = { code: 'gate_state_write', hard: true, mode: cfg.features.preWrite, detail: short(gate.path, ctx.cwd), key: 'gate|' + pathKey(gate.path) }
        }
        if (!nag && cfg.features.preWrite !== 'off') {
          // OpenCode：优先当前会话可写有效的自有卡，其次当前项目唯一活跃卡；
          // 其它宿主仍只认自己的会话卡。
          let cardSid = ctx.sid
          let strictResolvedCard = false
          if (ctx.platform === 'opencode') {
            const resolved = resolveOpenCodeScopeCard(ctx.sid, ctx.cwd, env, now)
            if (resolved) {
              cardSid = resolved.cardSid
              strictResolvedCard = resolved.source === 'single'
            }
          }
          for (const t of targets) {
            const card = findCardScope(t.path, env, now, cardSid)
            // 唯一活跃卡已解析成功但目标无法归属该卡（跨项目/状态刚失效/无法解析范围）时，
            // 不能静默跳过 scope 检查，按越界拒绝。
            if ((strictResolvedCard && !card) || (card && !scopeCovers(card.scope, card.base, t.path))) {
              nag = { code: 'scope_violation', hard: true, mode: cfg.features.preWrite, detail: short(t.path, ctx.cwd), key: 'scope|' + pathKey(t.path) }
              break
            }
          }
        }
        if (!nag && cfg.features.scale !== 'off') {
          const known = new Set(st.session.distinct.map(pathKey))
          const adds = targets.filter((t) => countsTowardScale(t.cls) && !known.has(pathKey(t.path)))
          const total = known.size + new Set(adds.map((t) => pathKey(t.path))).size
          const N = Math.min(S.isStrict(st) ? cfg.strictScaleN : cfg.scaleN, proj.scaleN || Infinity)
          if (adds.length && total >= N && !findCardScope(adds[0].path, env, now)) {
            nag = {
              code: 'scale_escalation', mode: cfg.features.scale, key: 'scale|' + Math.floor(total / N),
              detail: `本会话已改到 ${total} 个代码文件（阈值 ${N}），改动规模较大且没有任务卡。请先向用户简述改动范围；需要留痕与交叉复核时调用 carlos_task 提交任务卡；若不需要，原样重试即可继续（仅提示一次）。`,
            }
          }
        }
      }
    } else if (tclass === 'shell') {
      const c = classifyShell(ctx.input && (ctx.input.command ?? ctx.input.cmd), { cwd: ctx.cwd, env })
      if (!observe && !bypass && c.danger.length && cfg.features.preWrite !== 'off') {
        nag = {
          code: 'danger_shell', hard: true, mode: cfg.features.preWrite,
          detail: c.danger.map((d) => d.why).join('；'),
          key: 'shell|' + hash8(ctx.input && (ctx.input.command ?? ctx.input.cmd)),
        }
      }
      if (c.writes) S.recordShellWrite(st)
    } else if (tclass === 'code') {
      // 代码模式 execute：沙箱里的 Bun.write 不经 write 工具名触发钩子——只能记缺口，无法逐文件核对。
      const code = String(ctx.input && ctx.input.code || '')
      if (/\bBun\.write\b|\bBun\.file\s*\(/.test(code)) {
        st.turn.gap = true
        emitEvent('codemode_write_unknown', { sid: st.sid, platform: identityOf(ctx).platform, agent }, env)
      }
    }

    if (nag) {
      if (nag.hard) {
        // 硬门禁：只有"本会话 + 本操作 key"的确认记录能放行；确认单次有效。
        // M1：消费状态必须明确持久化写入成功才允许放行（enforce 模式）；
        // 失败（如 write/rename 失败）绝不得降级为敏感放行。
        const memoryConsumed = S.consumeConfirm(st, nag.key, now)
        if (memoryConsumed) {
          const persisted = S.saveSession(st, env)
          if (persisted) {
            // 标记「这一次是用户确认后放行」：原生 evaluate 出口据此把配置层兜底的 ask 改回 allow。
            result.confirmed = true
            emitEvent('nag_confirmed', { sid: st.sid, platform: identityOf(ctx).platform, agent, code: nag.code, mode: nag.mode, tool: ctx.tool }, env)
          } else {
            // 状态保存失败：回写确认信息以防丢失，且在 enforce 模式下拒绝放行
            emitEvent('nag_consume_failed', { sid: st.sid, platform: identityOf(ctx).platform, agent, code: nag.code, mode: nag.mode, tool: ctx.tool }, env)
            if (nag.mode === 'enforce') {
              const issued = S.issueConfirm(st, nag.key, cfg.nagTtlMs, now)
              Object.assign(result, {
                action: 'nag',
                mode: 'enforce',
                code: nag.code,
                message: nagMessage(nag.code, nag.detail + '（确认消费状态持久化失败，请重试）', issued.code, cfg.nagTtlMs, ctx.mode),
                confirmation: {
                  code: issued.code,
                  expires_at: new Date(issued.expiresAt).toISOString(),
                  ttl_ms: cfg.nagTtlMs,
                  how_to_confirm: `请用户本人在对话中回复「确认 ${issued.code}」；收到后原样重试同一操作，仅放行一次`,
                },
              })
              S.saveSession(st, env)
              return result
            }
          }
        } else {
          emitEvent('nag', { sid: st.sid, platform: identityOf(ctx).platform, agent, code: nag.code, mode: nag.mode, tool: ctx.tool }, env)
          if (nag.mode === 'enforce') {
            const issued = S.issueConfirm(st, nag.key, cfg.nagTtlMs, now)
            Object.assign(result, {
              action: 'nag',
              mode: 'enforce',
              code: nag.code,
              message: nagMessage(nag.code, nag.detail, issued.code, cfg.nagTtlMs, ctx.mode),
              confirmation: {
                code: issued.code,
                expires_at: new Date(issued.expiresAt).toISOString(),
                ttl_ms: cfg.nagTtlMs,
                how_to_confirm: `请用户本人在对话中回复「确认 ${issued.code}」；收到后原样重试同一操作，仅放行一次`,
              },
            })
            S.saveSession(st, env) // 被拦的写入没有发生：不记入账本与快照
            return result
          }
          if (nag.mode === 'shadow') result.mode = 'shadow'
        }
      } else {
        // 纯提示（如规模升级）：只提示一次，不拦截、不需要确认。
        const already = S.seenNag(st, nag.key, cfg.nagTtlMs, now)
        emitEvent(already ? 'nag_passed' : 'nag', { sid: st.sid, platform: identityOf(ctx).platform, agent, code: nag.code, mode: nag.mode, tool: ctx.tool }, env)
        if (!already && nag.mode === 'shadow') result.mode = 'shadow'
        if (!already && nag.mode === 'enforce') {
          Object.assign(result, { action: 'nag', mode: 'enforce', code: nag.code, message: nagMessage(nag.code, nag.detail, null, null, ctx.mode), advisory: true })
          S.saveSession(st, env)
          return result
        }
      }
    }

    if (tclass === 'write' && result.targets.length) {
      for (const t of result.targets) {
        // 凭证类绝不做快照：否则会把密钥副本存进快照目录。scratch 也不值得留。
        if (!observe && t.cls !== 'credential' && t.cls !== 'gate_state' && t.cls !== 'scratch' && cfg.features.checkpoint !== 'off') {
          preImage(st.sid, t.path, { turn: st.turn.n, env })
        }
        S.recordWrite(st, { path: t.path, op: t.op, cls: t.cls, tool: ctx.tool, ts: now })
        if (!appendLedger(st.sid, { kind: 'write', platform: identityOf(ctx).platform, agent, tool: ctx.tool, path: t.path, op: t.op, cls: t.cls, turn: st.turn.n }, env)) {
          st.turn.gap = true
        }
      }
    }
    S.saveSession(st, env)
  } catch (e) {
    degrade(env, 'onToolBefore', e, ctx)
    return { action: 'allow', mode: 'enforce', targets: [], unknownTarget: false }
  }
  return result
}

/**
 * 原生权限出口（OpenCode permission.evaluate）。
 *
 * 宿主给的是 action（edit/shell/read…）与 resources（写类=相对路径，shell=命令字符串），
 * 没有工具名和原始入参。这里把它们还原成判定核心认识的形状：
 *   · shell → 命令分类；edit → 目标路径分类；其余（read/other）一律放行。
 * 与 onToolBefore 共用同一套决策，避免两条出口行为不一致。
 */
export function onPermissionEvaluate(ctx) {
  const action = String((ctx && ctx.action) || '')
  const resources = Array.isArray(ctx && ctx.resources)
    ? ctx.resources.filter((r) => typeof r === 'string' && r.trim())
    : []
  if (action === 'shell') {
    return onToolBefore({ ...ctx, tool: 'shell', input: { command: resources[0] || '' } })
  }
  if (action === 'edit') {
    const targets = resources.map((r) => normalizePath(r, ctx && ctx.cwd)).filter(Boolean)
    return onToolBefore({ ...ctx, tool: 'write', targets })
  }
  return { action: 'allow', mode: 'enforce', targets: [], unknownTarget: false }
}

// ---- 回合末检查点 ------------------------------------------------------------

/** 把检查结果整理成给模型 / 用户看的反馈文本（最多 5 条）。 */
export function buildFeedback(findings) {
  const items = findings.filter((f) => f.level !== 'info').slice(0, 5)
  if (!items.length) return null
  const lines = items.map((f, i) => `${i + 1}. ${f.message}`)
  const hasFail = items.some((f) => f.level === 'fail')
  return [
    `[Carlos 检查点] 本轮改动检查发现 ${items.length} 个${hasFail ? '需要处理的' : '需要留意的'}问题：`,
    ...lines,
    hasFail ? '请先修复，修复后再继续；若确属有意为之，请在回复里说明原因。' : '请确认这些是否符合预期；符合预期可直接继续。',
  ].join('\n')
}

/**
 * 回合末：判断是否需要检查、跑 L1、结束本轮。
 * 返回 { ran, ok, findings, text, capped, reasons }。text 非空表示需要把反馈交给模型 / 用户。
 */
export async function onIdle(ctx) {
  const env = ctx.env || process.env
  const out = { ran: false, ok: true, findings: [], text: null, capped: false, reasons: [] }
  try {
    const cfg = ctx.cfg || loadConfig({ env })
    const id = identityOf(ctx)
    let st = S.loadSession(ctx.sid, env, id.persist)
    // ctx.mode 由入口合成：Cindy 出口钩子要改写用户可见回复，两个开关都启用才算 enforce（取较弱者）。
    // 不可信调用方（MCP 工具）不得自带 mode 降级，也不得凭自报 agent 跳过检查。
    const mode = (ctx.untrusted === true ? null : ctx.mode) || cfg.features.checkpoint
    const skipBy = ctx.untrusted === true ? String(st.agent || '') : String(id.agent || st.agent || '')
    if (mode === 'off' || (skipBy && cfg.skipAgents.includes(skipBy))) {
      S.endTurn(st)
      S.saveSession(st, env)
      return out
    }

    const riskClass = (c) => c === 'code' || c === 'config' || c === 'credential'
    const turnFiles = st.turn.writes.filter((w) => riskClass(w.cls))
    const carry = st.turn.userAuditRequest || S.isStrict(st) ? st.session.unaudited.map((p) => ({ path: p, op: 'update' })) : []
    const files = [...turnFiles.map((w) => ({ path: w.path, op: w.op })), ...carry]
    const proj = projectSettings(cfg, id.cwd || st.cwd)
    const touched = st.turn.writes.length > 0 || st.turn.shellWrites > 0

    if (files.length) out.reasons.push('code_writes')
    if (st.turn.userAuditRequest) out.reasons.push('user_audit_request')
    if (S.isStrict(st)) out.reasons.push('strict_posture')
    if (st.turn.gap) out.reasons.push('ledger_gap')
    // 账本缺口（解析不到写入目标等）按“需要审”处理：即使没有可检查的文件也要走一遍并给出提示。
    const run = files.length > 0 || (!!proj.verifyCmd && touched) || st.turn.gap
    if (!run) {
      S.endTurn(st)
      S.saveSession(st, env)
      return out
    }

    const card = files.length ? findCardScope(files[0].path, env) : null
    const turnNumberAtStart = st.turn.n
    const writeGenAtStart = st.writeGen || 0
    const writeCountAtStart = Array.isArray(st.turn.writes) ? st.turn.writes.length : 0
    const postureAtStart = st.posture.level
    const l1 = await runL1({
      sid: st.sid, turn: st.turn.n, files, cwd: id.cwd || st.cwd, card,
      verifyCmd: proj.verifyCmd, verifyTimeoutMs: cfg.verifyTimeoutMs, env,
    })
    // 验证命令运行期间用户可能又发了消息（姿态被收紧）或产生了新一轮写入：重读状态再写。
    const hadGap = st.turn.gap
    st = S.loadSession(ctx.sid, env, id.persist)
    if (hadGap) {
      l1.findings.push({ level: 'warn', code: 'ledger_gap', path: '', message: '本轮有无法逐文件核对的写入（例如解析不到目标路径或沙箱内直接写文件），请人工确认改动范围。' })
    }
    // M2：超限、不可读、过大或不支持的文件明确保留在 incomplete，不掩盖为静默全清
    if (l1.skippedFiles && l1.skippedFiles.length > 0) {
      const skippedNames = l1.skippedFiles.map((s) => s.path)
      l1.findings.push({
        level: 'warn',
        code: 'audit_incomplete',
        path: skippedNames[0] || '',
        message: `本轮有 ${skippedNames.length} 个文件因超限/过大/格式不支持/不可读跳过深度检查（${skippedNames.slice(0, 5).join('、')}），已保留在待审清单中。`,
      })
    }
    out.ran = true
    out.ok = l1.ok
    out.findings = l1.findings

    // 只有需要模型处理/确认的发现才注入 synthetic 新轮（会重新读取整段上下文）；
    // audit_incomplete 只是“有文件因超限/格式不支持跳过深度检查”的信息性提醒，模型无法在
    // 当前回合修复。既不 synthetic 新开一轮，也不改系统提示（会导致整段提示缓存失效），
    // 只保留在会话待审清单，由 flow_judge status 查询时带出。
    const visibleFindings = l1.findings.filter((f) => f.level !== 'info')
    const advisoryOnly = visibleFindings.length > 0 && visibleFindings.every((f) => f.code === 'audit_incomplete')
    const injectable = visibleFindings.some((f) => f.level === 'fail' || f.code !== 'audit_incomplete')
    emitEvent('checkpoint', {
      sid: st.sid, platform: identityOf(ctx).platform, agent: id.agent || st.agent, mode, ok: l1.ok, injectable,
      advisory_only: advisoryOnly,
      files: l1.filesChecked, ms: l1.durationMs, reasons: out.reasons,
      codes: l1.findings.map((f) => f.code), posture: postureAtStart,
      turn: turnNumberAtStart,
      write_count: writeCountAtStart,
      skipped: Array.isArray(l1.skippedFiles) ? l1.skippedFiles.length : 0,
    }, env)

    if (!injectable) {
      st.session.lastInjectSignature = ''
      // M2：只清除在 L1 运行期间“真实已检查通过且内容未发生变化”的文件。
      // 若在 L1 异步运行期间开启了新轮次、或同路径文件被再次写入（writeGen 变化），绝不得跨轮误清。
      if (st.session && Array.isArray(st.session.unaudited)) {
        const clearedKeySet = new Set()
        for (const item of (l1.clearedFiles || [])) {
          const key = pathKey(item.fullPath || item.path)
          // 重新比对最新文件身份与检查时身份：只有身份一致且本轮代数匹配时才确认清除
          const currentIdent = fileItemIdentity(item.fullPath || item.path)
          const identMatched = item.identity && currentIdent &&
            item.identity.ok === true && currentIdent.ok === true &&
            item.identity.mtimeMs === currentIdent.mtimeMs &&
            item.identity.size === currentIdent.size &&
            item.identity.headHash === currentIdent.headHash &&
            (st.writeGen || 0) === writeGenAtStart
          if (identMatched || (item.identity && item.identity.ok === false && currentIdent && currentIdent.ok === false && (st.writeGen || 0) === writeGenAtStart)) {
            clearedKeySet.add(key)
          }
        }
        st.session.unaudited = st.session.unaudited.filter((p) => !clearedKeySet.has(pathKey(p)))
      }
      if (advisoryOnly) {
        st.session.pendingWarnings = visibleFindings.slice(0, 5).map((f) => ({
          code: String(f.code || ''),
          path: String(f.path || '').slice(0, 200),
          message: String(f.message || '').slice(0, 300),
        }))
        st.session.auditsFail += 1
      } else {
        st.session.pendingWarnings = []
        st.session.auditsOk += 1
      }
    } else {
      st.session.pendingWarnings = []
      st.session.auditsFail += 1
      const feedbackText = mode === 'enforce' ? buildFeedback(l1.findings) : null
      // 同一写代数下相同反馈文本只注入一次：synthetic 反馈会开启新轮并再次触发 idle，
      // 不按 writeGen + 文本指纹去重会反复注入同一检查点（真实使用中曾刷屏 5 次）。
      // 新一轮真实写入会改变 writeGen，从而允许重新提示；不会放宽检查或减少审计计数。
      const injectSig = feedbackText
        ? `${st.writeGen || 0}:${createHash('sha256').update(feedbackText).digest('hex').slice(0, 24)}`
        : ''
      const duplicate = !!injectSig && injectSig === st.session.lastInjectSignature
      const room = st.turn.injected < cfg.maxInjectPerTurn && st.session.injected < cfg.maxInjectPerSession
      if (duplicate) {
        // 相同反馈不重复占用注入配额；但若配额已耗尽，仍按原有上限语义标记未解决并等待下一条用户消息提醒。
        if (mode === 'enforce' && !room) {
          out.capped = true
          st.session.unresolved = true
          emitEvent('inject_capped', { sid: st.sid, platform: identityOf(ctx).platform }, env)
        }
      } else if (feedbackText) {
        if (mode === 'enforce' && room) {
          out.text = feedbackText
          st.session.lastInjectSignature = injectSig
          st.turn.injected += 1
          st.session.injected += 1
        } else if (mode === 'enforce') {
          out.capped = true
          st.session.unresolved = true // 注入已达上限：下一条用户消息时再提醒一次
          emitEvent('inject_capped', { sid: st.sid, platform: identityOf(ctx).platform }, env)
        }
      }
    }
    // 回合要等模型处理完注入反馈才算结束；宿主没有第二次 idle（ctx.finalize，如 Cindy 出口钩子）时当场收尾。
    // M2：如果当前已经进入新轮次（st.turn.n !== turnNumberAtStart），禁止结束新轮次。
    if ((!out.text || (ctx.finalize && ctx.untrusted !== true)) && st.turn.n === turnNumberAtStart) {
      S.endTurn(st)
    }
    S.saveSession(st, env)
  } catch (e) {
    degrade(env, 'onIdle', e, ctx)
    return { ran: false, ok: true, findings: [], text: null, capped: false, reasons: [] }
  }
  return out
}

// ---- 只读状态（供 flow_judge status 与对账使用）-------------------------------

export function sessionSummary(sid, env = process.env) {
  const st = S.loadSession(sid, env)
  const pendingWarnings = Array.isArray(st.session.pendingWarnings)
    ? st.session.pendingWarnings.slice(0, 5).map((w) => ({
        code: String(w && w.code || '').slice(0, 40),
        path: String(w && w.path || '').slice(0, 200),
        message: String(w && w.message || '').slice(0, 300),
      }))
    : []
  return {
    sid: st.sid,
    platform: st.platform,
    posture: st.posture,
    turn: { n: st.turn.n, active: st.turn.active, writes: st.turn.writes.length, gap: st.turn.gap },
    session: {
      distinctFiles: st.session.distinct.length,
      unaudited: st.session.unaudited.length,
      pendingWarnings,
      unresolved: st.session.unresolved === true,
      injected: st.session.injected,
      auditsOk: st.session.auditsOk,
      auditsFail: st.session.auditsFail,
      lastTurnWrote: st.session.lastTurnWrote,
    },
  }
}
