// adapters/workbuddy/preflight.mjs — 写前判定与宿主 ask 降级对接
//
// 职责（v3.7.25-wb.4 加固）：
// 1. 复用共享核心（src/state.js, src/card.js, src/dispatch.js）读取当前会话状态与卡片定义
// 2. 检查写文件操作：
//    - 无卡/卡未生效：**一律阻断（deny）**，不再按「是否 Git 仓库」放行。
//      原因（2026-12-09 真实桌面实测）：WorkBuddy 每个会话的 cwd 是 `WorkBuddy/<时间戳>`，
//      天然没有 .git；旧逻辑于是把所有写操作判成「非受控临时目录」直接放行，
//      门禁在真实客户端等于没装（实测 carlos-write-test.txt 被成功写入）。
//      现在唯一解除方式是显式免检（state.bypass 严格布尔 + 会话内说「开启免检」）。
//    - 有卡：写入目标必须严格落在 card.scope + card.new_files 内，越界即 deny
// 3. 检查 Shell 命令：
//    - 解析重定向（>、>>、tee、Out-File/Set-Content/Add-Content/New-Item）的写目标，
//      与写工具走**同一套** scope + new_files 校验（以前一条 `echo x > f` 就能绕过范围）
//    - 危险命令走 WorkBuddy 原生 ask 单次确认
// 4. 敏感配置写入（.workbuddy/ .claude/ .git/ .codebuddy/ .env 等）**任何情况下都不直接放行**：
//    即使没有任务卡、即使不是 Git 仓库，也返回 ask 触发原生确认。
// 5. fail-closed：状态读取异常、路径无法解析、范围校验自身失败、命令无法解析/分类失败，
//    一律 deny —— 绝不因为“没看懂”而放行。

import path from 'node:path'
import fs from 'node:fs'
import { loadState, isBypassed } from '../../src/state.js'
import { realTargetPath } from '../../src/card.js'
import { enforceScope } from '../../src/dispatch.js'
import { classifyImpact, decideAction } from '../../src/judge/impact-decision.js'
import { hostConfigPath, ruleVerdict } from '../../src/judge/rule-verdict.js'
import { isSecretForWrite } from '../../src/secret-write.js'
import { IGNORED_REDIRECT_TARGETS } from '../../src/judge/gate-eval.js'
import {
  isWriteTool,
  isShellTool,
  extractWriteTargets,
  extractShellCommand,
  extractShellWriteTargets,
} from './host.mjs'

const deny = (reason) => ({ allowed: false, permissionDecision: 'deny', reason })
const allow = (reason) => ({ allowed: true, permissionDecision: 'allow', reason })

/**
 * 判断路径是否落在敏感配置位置（按 hostConfigPath 与 isSecretForWrite 统一口径）。
 */
export function isSensitiveConfigPath(p, { cwd } = {}) {
  try {
    // 相对路径（多见于 shell 重定向：echo x > main.py）必须按宿主上报的工作目录解析。
    // 以前直接交给真实路径解析：它按钩子进程自己的目录理解相对路径，
    // 对尚不存在的单段文件名（新建文件）又找不到已存在祖先 → 一律按敏感拦截，
    // 导致在任务卡范围内用 shell 新建文件也被误拦；已存在的相对路径则可能判到别处的同名文件上。
    const raw = String(p === null || p === undefined ? '' : p)
    const abs = raw && !path.isAbsolute(raw) ? path.resolve(cwd || process.cwd(), raw) : raw
    return hostConfigPath(abs, { repoRoot: cwd }) || isSecretForWrite(abs)
  } catch {
    return true
  }
}

/**
 * 判断指定目录是否为 Git 仓库（受控目录）。
 * 返回三态：true=受控 / false=确认非受控 / null=无法判定（IO 异常 → 调用方按 deny 处理）。
 */
export function isControlledWorkspace(cwd) {
  try {
    let cur = path.resolve(cwd || process.cwd())
    for (let i = 0; i < 10; i++) {
      if (fs.existsSync(path.join(cur, '.git'))) return true
      const parent = path.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
    return false
  } catch {
    return null
  }
}

/** 把任意写目标解析成「项目根相对路径」；越界/无法解析时返回 { error }。 */
function resolveTargets(targets, cwd, scopeRoot) {
  const rootReal = realTargetPath(scopeRoot)
  if (rootReal.error) return { error: `项目根无法解析真实路径: ${rootReal.error}` }
  const rels = []
  for (const rawTarget of targets) {
    const absTarget = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(cwd, rawTarget)
    const targetReal = realTargetPath(absTarget)
    if (targetReal.error) return { error: `目标路径无法解析真实路径: ${rawTarget} (${targetReal.error})` }
    const rel = path.relative(rootReal.path, targetReal.path)
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      return { error: `目标路径超出任务卡登记的项目根范围: ${rawTarget}` }
    }
    rels.push(rel.replace(/\\/g, '/'))
  }
  return { rels }
}

/** 对一组「项目根相对路径」执行 scope + new_files 校验；任何不确定都返回 deny 结果。 */
function checkScope(card, scopeRoot, rels, rawTargets) {
  const allowedSet = [
    ...(Array.isArray(card.scope) ? card.scope : []),
    ...(Array.isArray(card.new_files) ? card.new_files : []),
  ]
  let res
  try {
    res = enforceScope(allowedSet, scopeRoot, rels)
  } catch (e) {
    return deny(`[Carlos 阻断] 范围校验自身异常 (${e?.message || e})，fail-closed 拦截。`)
  }
  if (!res || res.ok !== true) {
    const violations = Array.isArray(res?.violations) ? res.violations : []
    if (violations.length > 0) {
      return deny(`[Carlos 越界拦截] 拟修改文件超出任务卡范围: ${violations.join(', ')}`)
    }
    // ok!==true 但没有逐条 violations：这是「校验没完成」，不是「没有越界」
    return deny(`[Carlos 阻断] 范围校验未完成（${res?.message || 'unknown'}），fail-closed 拦截: ${rawTargets.join(', ')}`)
  }
  return null
}

/** 写目标统一判定（写工具与 shell 重定向共用）。 */
function judgeWriteTargets(ctx, targets, label) {
  const { sessionId, cwd } = ctx
  const sensitive = targets.filter((t) => isSensitiveConfigPath(t, { cwd }))
  if (sensitive.length > 0) {
    return deny(`[Carlos 阻断] ${label}命中核心受保护或凭据路径（${sensitive.join(', ')}），门禁已自动阻断。这是敏感文件，请您自行修改。`)
  }

  let state
  try {
    state = loadState(sessionId)
  } catch (e) {
    return deny(`[Carlos 阻断] 会话状态读取失败 (${e?.message || e})，fail-closed 拦截写入。`)
  }

  const card = state && state.card
  const isControlled = isControlledWorkspace(cwd)
  if (isControlled === null) return deny('[Carlos 阻断] 无法判定工作区是否受控（IO 异常），fail-closed 拦截写入。')

  // 「有卡」= 卡上登记过任一授权路径：已存在文件（scope）或获授权新建的文件（new_files）。
  // 纯新项目（空目录）只有 new_files、scope 为空，以前这里只看 scope，
  // 会把已开卡、已派发的会话误判成「尚未开卡」并拦下授权过的新文件。
  // 只放宽「是否开过卡」的判定；具体能写哪些文件仍由下方 checkScope 按 scope + new_files 逐项精确校验，
  // 卡外文件照旧越界拦截。
  const hasAuthorizedPaths = !!(card && (
    (Array.isArray(card.scope) && card.scope.length > 0) ||
    (Array.isArray(card.new_files) && card.new_files.length > 0)
  ))
  if (!hasAuthorizedPaths) {
    // 显式免检（会话内说「开启免检」由 UserPromptSubmit 钩子落盘）才允许无卡写入。
    // 免检是**可见**的：钩子层会写审计，理由里也会标出来。
    let bypassed = false
    try {
      bypassed = isBypassed(state)
    } catch {
      bypassed = false
    }
    if (bypassed) {
      return allow(`[Carlos 免检] 用户已显式开启免检通道（${isControlled ? '受控项目' : '非受控工作区'}），无卡写入放行。`)
    }
    return deny(
      `[Carlos 阻断] 本会话尚未开立 Carlos 任务卡，禁止写入${isControlled ? '受控项目' : '工作区'}文件（${targets.join(', ')}）。` +
      '解除方式二选一：① 用 carlos_task 开卡并把目标纳入 scope；② 若本宿主没有 carlos_task 工具，在本会话消息里明确说「开启免检」临时放行（会被记录到钩子审计）。'
    )
  }

  const scopeRoot = path.resolve(card.env?.project || cwd)
  const resolved = resolveTargets(targets, cwd, scopeRoot)
  if (resolved.error) return deny(`[Carlos 阻断] ${resolved.error}`)
  const violation = checkScope(card, scopeRoot, resolved.rels, targets)
  if (violation) return violation
  return allow('在任务卡合法授权范围内，放行写入')
}

/**
 * 执行写前校验逻辑（永不抛错：顶层异常一律 deny）。
 */
export async function evaluatePreflight(ctx) {
  try {
    return await evaluatePreflightInner(ctx || {})
  } catch (e) {
    return deny(`[Carlos 阻断] 写前判定内部异常 (${e?.message || e})，fail-closed 拦截。`)
  }
}

async function evaluatePreflightInner(ctx) {
  const { toolName, toolInput } = ctx

  // 1. 写文件操作
  if (isWriteTool(toolName)) {
    const targets = extractWriteTargets(toolName, toolInput)
    if (targets.length === 0) {
      return deny(`[Carlos 阻断] 未能从 ${toolName} 解析出合法写入目标路径，按安全门禁拦截。`)
    }
    return judgeWriteTargets(ctx, targets, `写工具 ${toolName} `)
  }

  // 2. Shell 执行操作
  if (isShellTool(toolName)) {
    const cmd = extractShellCommand(toolName, toolInput)
    if (typeof cmd !== 'string' || cmd.trim() === '') {
      return deny(`[Carlos 阻断] 无法从 ${toolName} 解析出可判定命令文本，fail-closed 拦截。`)
    }

    // 2a. 先看这条命令会不会写文件（重定向 / tee / 写 cmdlet）
    let shellTargets
    try {
      shellTargets = extractShellWriteTargets(cmd)
    } catch (e) {
      return deny(`[Carlos 阻断] 命令写入目标解析异常 (${e?.message || e})，fail-closed 拦截。`)
    }
    if (shellTargets.length > 0) {
      // 过滤掉重定向到 /dev/null、nul、/dev/stdout 等不会真正落盘写入的目标
      const realTargets = shellTargets.filter(t => !IGNORED_REDIRECT_TARGETS.has(String(t).toLowerCase()))
      if (realTargets.length > 0) {
        const verdict = judgeWriteTargets(ctx, realTargets, '命令写入目标')
        if (!verdict.allowed) {
          return {
            ...verdict,
            reason: `${verdict.reason}（命令: ${cmd}）`,
          }
        }
        // 注意：写目标检查通过后，绝不能提前 return 放行！整条命令仍须继续流转到 2b 执行破坏性命令安全判定
      }
    }

    // 2b. 命令安全性：按 ruleVerdict 判定规则自动处理（包含危险命令/不可逆操作检查）
    const v = ruleVerdict({
      type: 'shell',
      tool: toolName,
      input: toolInput,
      command: cmd,
      cwd: ctx.cwd,
    })
    if (!v.allow) {
      return deny(v.reason || '[Carlos 阻断] 命令未通过安全规则判定，已自动拦截。')
    }

    return allow('命令安全评级通过，放行执行')
  }

  // 3. 其它工具：扫描参数中的路径是否敏感
  const v = ruleVerdict({
    type: 'tool',
    tool: toolName,
    input: toolInput,
    cwd: ctx.cwd,
  })
  if (!v.allow) {
    return deny(v.reason || '[Carlos 阻断] 工具参数命中受保护路径，已自动拦截。')
  }
  return allow('工具安全校验通过，放行')
}