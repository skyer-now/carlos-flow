// runtime-health.js — 运行时只读体检（doctor --runtime）
//
// 设计边界：
//   · 只读：不写文件、不建目录、不删锁、不修复任何状态；发现的问题只报告。
//   · 只查明确列出的 Carlos 路径：gate-audit、gate-state/runs 下的 state.json /
//     negative_control/*/journal.json / state.json.tmp-*、projects 下当前项目的失败记忆。
//     不遍历整个 FLOW_HOME，避免碰到用户私有文件或把无关内容带进报告。
//   · 复用现有校验：审计链走 verifyAuditChain()，失败记忆走 inspectFailureMemory()；
//     状态文件按 loadState() 同一套解析/结构/schemaVersion 规则只读校验。
//   · 输出不包含本机绝对路径：findings.path 一律相对 FLOW_HOME，错误文案只给固定原因。
import fs from 'node:fs'
import path from 'node:path'
import { FLOW_HOME, verifyAuditChain, defaultState } from './state.js'
import { inspectFailureMemory } from './failure-memory.js'

function relPosix(flowHome, file) {
  const rel = path.relative(flowHome, file)
  return rel.split(path.sep).join('/')
}

function safeText(text, flowHome) {
  let out = String(text == null ? '' : text)
  const roots = [flowHome, path.resolve(flowHome), process.env.HOME, process.env.USERPROFILE]
    .filter((x) => typeof x === 'string' && x.length > 1)
    .sort((a, b) => b.length - a.length)
  for (const root of roots) {
    if (out.includes(root)) out = out.split(root).join('<FLOW_HOME>')
  }
  return out
}

function statusOf(findings, codePrefix) {
  const own = findings.filter((f) => f.code.startsWith(codePrefix))
  if (own.some((f) => f.severity === 'error')) return 'error'
  if (own.length > 0) return 'warning'
  return 'ok'
}

function readStateFile(file) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (e) {
    return { ok: false, reason: `读取失败（${e && e.code ? e.code : 'UNKNOWN'}）` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'JSON 解析失败（文件损坏）' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: '顶层必须为对象' }
  }
  if (
    Object.hasOwn(parsed, 'schemaVersion') &&
    (!Number.isInteger(parsed.schemaVersion) ||
      parsed.schemaVersion < 0 ||
      parsed.schemaVersion > defaultState().schemaVersion)
  ) {
    return { ok: false, reason: 'schemaVersion 无效或来自未来版本' }
  }
  return { ok: true }
}

function inspectAudit(flowHome, findings, injected) {
  let result
  try {
    const verifier = typeof injected === 'function' ? injected : verifyAuditChain
    result = verifier({ fullChain: true })
  } catch (e) {
    findings.push({
      code: 'AUDIT_CHECK_FAILED',
      severity: 'error',
      message: '审计链校验执行失败：' + safeText(e && e.message ? e.message : e, flowHome),
      hint: '先确认 CARLOS_FLOW_HOME 下的 gate-audit 可读；doctor 不会改写或修复审计链。',
    })
    return { status: 'error', ok: false, total: 0, broken: 0, invalid_lines: 0, legacy: 0, mode: null }
  }
  const broken = Number(result.broken) || 0
  const invalidLines = Number(result.invalidLines) || 0
  const readErrors = Array.isArray(result.readErrors) ? result.readErrors.length : 0
  if (broken > 0) {
    findings.push({
      code: 'AUDIT_CHAIN_BROKEN',
      severity: 'error',
      message: `审计链校验失败：发现 ${broken} 条记录哈希或前驱不匹配。`,
      hint: '保留现场并用 verifyAuditChain 复核；doctor 不会自动截断或重写审计链。',
    })
  }
  if (invalidLines > 0) {
    findings.push({
      code: 'AUDIT_INVALID_LINES',
      severity: 'error',
      message: `审计文件中存在 ${invalidLines} 行无法解析的内容。`,
      hint: '检查审计尾行诊断与损坏行来源；doctor 不会自动删除损坏行。',
    })
  }
  if (readErrors > 0) {
    findings.push({
      code: 'AUDIT_READ_ERRORS',
      severity: 'error',
      message: `审计链校验有 ${readErrors} 个读取错误。`,
      hint: '确认审计文件权限与占用情况后重试；doctor 只报告不修复。',
    })
  }
  const ok = result.ok === true && broken === 0 && invalidLines === 0 && readErrors === 0
  return {
    status: ok ? 'ok' : 'error',
    ok,
    total: Number(result.total) || 0,
    broken,
    invalid_lines: invalidLines,
    legacy: Number(result.legacy) || 0,
    mode: result.mode || null,
  }
}

function inspectStateFiles(flowHome, findings) {
  const runsDir = path.join(flowHome, 'gate-state', 'runs')
  let entries = []
  try {
    entries = fs.readdirSync(runsDir, { withFileTypes: true })
  } catch (e) {
    if (e && e.code !== 'ENOENT') {
      findings.push({
        code: 'STATE_DIR_UNREADABLE',
        severity: 'warning',
        message: `无法读取会话状态目录（${e.code || 'UNKNOWN'}）。`,
        path: 'gate-state/runs',
        hint: '确认 CARLOS_FLOW_HOME 权限；doctor 只报告不修改。',
      })
    }
    return { status: e && e.code !== 'ENOENT' ? 'warning' : 'ok', scanned: 0, invalid: 0, orphan_temps: 0 }
  }
  let scanned = 0
  let invalid = 0
  let orphanTemps = 0
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const sessionDir = path.join(runsDir, entry.name)
    let names = []
    try {
      names = fs.readdirSync(sessionDir)
    } catch {
      continue
    }
    for (const name of names) {
      if (name === 'state.json') {
        const file = path.join(sessionDir, name)
        let stat
        try { stat = fs.lstatSync(file) } catch { continue }
        if (stat.isSymbolicLink() || !stat.isFile()) {
          findings.push({
            code: 'STATE_FILE_NOT_REGULAR',
            severity: 'warning',
            message: '会话状态文件不是普通文件（符号链接或特殊文件），未按状态读取。',
            path: relPosix(flowHome, file),
            hint: '人工确认该路径来源；doctor 不跟随链接也不修改。',
          })
          continue
        }
        scanned++
        const checked = readStateFile(file)
        if (!checked.ok) {
          invalid++
          findings.push({
            code: 'STATE_FILE_CORRUPT',
            severity: 'error',
            message: `会话状态文件无法使用：${checked.reason}。`,
            path: relPosix(flowHome, file),
            hint: '保留原文件并人工确认是否可丢弃该会话状态；doctor 不会自动重写或删除。',
          })
        }
      } else if (/^state\.json\.tmp-/.test(name)) {
        orphanTemps++
        findings.push({
          code: 'STATE_TMP_ORPHAN',
          severity: 'warning',
          message: '发现遗留的状态临时文件（上次写入未完成清理）。',
          path: relPosix(flowHome, path.join(sessionDir, name)),
          hint: '先确认没有进程正在写入；doctor 不会自动删除临时文件。',
        })
      }
    }
  }
  const status = statusOf(findings, 'STATE_')
  return { status, scanned, invalid, orphan_temps: orphanTemps }
}

function inspectNegativeControl(flowHome, findings) {
  const runsDir = path.join(flowHome, 'gate-state', 'runs')
  let sessions = []
  try {
    sessions = fs.readdirSync(runsDir, { withFileTypes: true })
  } catch {
    return { status: 'ok', scanned: 0, pending: 0, restore_failed: 0, missing_journals: 0 }
  }
  let scanned = 0
  let pending = 0
  let restoreFailed = 0
  let missingJournals = 0
  for (const session of sessions) {
    if (!session.isDirectory()) continue
    const ncRoot = path.join(runsDir, session.name, 'negative_control')
    let dirs = []
    try {
      dirs = fs.readdirSync(ncRoot, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue
      const txDir = path.join(ncRoot, dir.name)
      const journalFile = path.join(txDir, 'journal.json')
      const rel = relPosix(flowHome, journalFile)
      let stat
      try { stat = fs.lstatSync(journalFile) } catch (e) {
        if (e && e.code === 'ENOENT') {
          scanned++
          missingJournals++
          findings.push({
            code: 'NEGATIVE_CONTROL_JOURNAL_MISSING',
            severity: 'error',
            message: '负对照事务目录缺少 journal.json，无法确认工作区是否已还原。',
            path: relPosix(flowHome, txDir),
            hint: '保留该目录并人工核对工作区；doctor 不会删除或重建恢复日志。',
          })
        }
        continue
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        scanned++
        findings.push({
          code: 'NEGATIVE_CONTROL_JOURNAL_NOT_REGULAR',
          severity: 'error',
          message: '负对照恢复日志不是普通文件。',
          path: rel,
          hint: '人工确认该路径来源；doctor 不跟随链接也不修改。',
        })
        continue
      }
      scanned++
      let journal
      try {
        journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'))
      } catch {
        findings.push({
          code: 'NEGATIVE_CONTROL_JOURNAL_CORRUPT',
          severity: 'error',
          message: '负对照恢复日志无法解析（journal.json 损坏）。',
          path: rel,
          hint: '保留该日志并人工确认工作区一致性；doctor 不会覆盖或清理。',
        })
        continue
      }
      const status = journal && typeof journal.status === 'string' ? journal.status : 'unknown'
      const unresolved = Array.isArray(journal && journal.unresolved) ? journal.unresolved.length : 0
      if (status === 'pending' || status === 'restoring') {
        pending++
        findings.push({
          code: 'NEGATIVE_CONTROL_UNFINISHED',
          severity: 'error',
          message: `负对照事务处于未完成状态（${status}），工作区可能尚未还原。`,
          path: rel,
          status,
          hint: '先人工确认并完成还原，再开始新的负对照；doctor 不会自动恢复或删除。',
        })
      } else if (status === 'restore_failed' || unresolved > 0) {
        restoreFailed++
        findings.push({
          code: 'NEGATIVE_CONTROL_RESTORE_FAILED',
          severity: 'warning',
          message: `负对照还原失败证据尚未解决${unresolved > 0 ? `（未解决文件 ${unresolved} 项）` : ''}。`,
          path: rel,
          status,
          unresolved,
          hint: '人工核对工作区文件是否已还原；该证据需保留，doctor 不会自动删除或重写。',
        })
      }
    }
  }
  const status = statusOf(findings, 'NEGATIVE_CONTROL_')
  return { status, scanned, pending, restore_failed: restoreFailed, missing_journals: missingJournals }
}

function inspectFailureMemoryCheck(flowHome, cwd, findings, injected) {
  let result
  try {
    const inspector = typeof injected === 'function' ? injected : inspectFailureMemory
    result = inspector({ flowHome, cwd })
  } catch (e) {
    findings.push({
      code: 'FAILURE_MEMORY_CHECK_FAILED',
      severity: 'warning',
      message: '失败记忆体检执行失败：' + safeText(e && e.message ? e.message : e, flowHome),
      hint: '确认当前目录可读；doctor 只报告不修复。',
    })
    return { status: 'warning', ok: false, degraded: false, rules: 0, candidates: 0, project_key: null }
  }
  const degraded = result.degraded === true
  const candidatesError = result.candidates_error || null
  if (degraded) {
    findings.push({
      code: 'FAILURE_MEMORY_DEGRADED',
      severity: 'warning',
      message: '当前项目失败记忆处于降级状态：' + safeText(result.degraded_reason || '未知原因', flowHome),
      hint: '按降级原因人工处理；doctor 不会自动覆盖或删除记忆文件。',
    })
  }
  if (candidatesError) {
    findings.push({
      code: 'FAILURE_MEMORY_CANDIDATES_CORRUPT',
      severity: 'warning',
      message: '当前项目失败候选文件无法使用：' + safeText(candidatesError, flowHome),
      hint: '保留损坏文件并人工确认；doctor 不会自动重建或覆盖。',
    })
  }
  const ok = result.ok === true && !degraded && !candidatesError
  return {
    status: ok ? 'ok' : 'warning',
    ok,
    degraded,
    rules: Array.isArray(result.rules) ? result.rules.length : 0,
    candidates: Array.isArray(result.candidates) ? result.candidates.length : 0,
    project_key: result.project && result.project.key ? String(result.project.key) : null,
  }
}

/**
 * 运行时只读体检。
 * options: { flowHome?, cwd?, verifyAuditChain?, inspectFailureMemory? }
 * 返回结构化报告；调用方不得把本函数结果当作修复动作。
 */
export function inspectRuntimeHealth(options = {}) {
  const flowHome = path.resolve(options.flowHome || FLOW_HOME)
  const cwd = options.cwd || process.cwd()
  const findings = []
  const audit = inspectAudit(flowHome, findings, options.verifyAuditChain)
  const stateFiles = inspectStateFiles(flowHome, findings)
  const negativeControl = inspectNegativeControl(flowHome, findings)
  const failureMemory = inspectFailureMemoryCheck(flowHome, cwd, findings, options.inspectFailureMemory)
  const errors = findings.filter((f) => f.severity === 'error').length
  const warnings = findings.filter((f) => f.severity === 'warning').length
  return {
    ok: errors === 0,
    summary: { errors, warnings, findings: findings.length },
    checks: {
      audit_chain: audit,
      state_files: stateFiles,
      negative_control: negativeControl,
      failure_memory: failureMemory,
    },
    findings,
  }
}
