// storage.js — 存储度量与清理（flow_stats / carlos prune / 测试共用同一套口径）
//
// 为什么单独一个模块：度量与清理必须用**同一份**口径。分散在 index.js 与 CLI 里各写一遍，
// 迟早出现「flow_stats 说 4MB、prune 删了 6MB」这种对不上账的情况，而磁盘清理最怕对不上账。
//
// 三条红线（本模块自身不越界，也不给调用方留越界口子）：
//   1. **绝不碰 gate-audit**：审计是逐日哈希链，删一天就断链，追溯能力永久丢失；
//   2. 「归档」= 移出 FLOW_HOME（不是删除），随时能搬回来；
//   3. 只归档**终态且无审计欠账**的会话；状态未知或计划后变化一律保留。
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { FLOW_HOME, AUDIT_DIR, RUNS_DIR, sanitizeId, archiveStateSession } from './state.js'
import { isTestSessionId } from './test-sessions.js'
import {
  withBackupTransaction,
  backupManifestEntries,
  commitBackupManifest,
  prepareBackupBlob,
} from './dispatch.js'

// ---- 基础度量 -------------------------------------------------------------

export function dirUsage(dir, budget = { files: 20000 }) {
  const out = { bytes: 0, files: 0, truncated: false }
  const walk = (d, depth) => {
    if (depth > 6 || out.truncated) return
    let names = []
    try {
      names = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of names) {
      if (out.files >= budget.files) {
        out.truncated = true
        return
      }
      const full = path.join(d, ent.name)
      if (ent.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      try {
        const st = fs.statSync(full)
        out.bytes += st.size
        out.files++
      } catch {
        /* 可吞：并发删除导致的 ENOENT 忽略，仅影响统计口径 */
      }
    }
  }
  walk(dir, 0)
  return out
}

export function listSessions(limit = 300) {
  let names = []
  try {
    names = fs.readdirSync(RUNS_DIR, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const ent of names) {
    if (!ent.isDirectory()) continue
    if (out.length >= limit) break
    out.push(ent.name)
  }
  return out
}

// 不借 loadState 的默认值推断归档资格；保留完整状态摘要及精确物理身份。
function pruneState(dirName) {
  if (sanitizeId(dirName) !== dirName) throw new Error('归档 session 身份无效')
  const dir = path.join(RUNS_DIR, dirName)
  const directory = fs.lstatSync(dir, { bigint: true })
  const file = path.join(dir, 'state.json')
  const before = fs.lstatSync(file, { bigint: true })
  if (!directory.isDirectory() || !directory.ino || !before.isFile() || !before.ino)
    throw new Error('归档物理身份未知或路径为链接')
  const raw = fs.readFileSync(file, 'utf8')
  const after = fs.lstatSync(file, { bigint: true })
  const identity = stat => [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs, stat.size].map(String)
  if (JSON.stringify(identity(before)) !== JSON.stringify(identity(after)))
    throw new Error('读取归档状态期间发生变化')
  const state = JSON.parse(raw)
  const object = state && typeof state === 'object' && !Array.isArray(state)
  // 非空/旧式/未知活动标记保守保留；历史队列只有缺省/null 或空数组可确认无欠账。
  const active = state?.audit_pending
  const history = state?.audit_history_pending
  const noActive = active == null || (typeof active === 'object' && !Array.isArray(active) &&
    Array.isArray(active.entries) && active.entries.length === 0 &&
    Object.keys(active).every(key => ['kind', 'entries'].includes(key)) &&
    (active.kind === undefined || active.kind === 'events'))
  const noHistory = history == null || (Array.isArray(history) && history.length === 0)
  return {
    state,
    mtime: Number(after.mtimeMs),
    safe: !!object && ['PASS', 'DIRECTION', 'LOCAL', 'WARN', 'FAIL'].includes(state.verdict) && noActive && noHistory,
    no_verdict_safe: !!object && state.verdict == null && noActive && noHistory,
    identity: {
      directory: [directory.dev, directory.ino, directory.birthtimeNs].map(String),
      file: identity(after),
      sha256: createHash('sha256').update(raw).digest('hex'),
    },
  }
}

export function sessionSummary(dirName) {
  const dir = path.join(RUNS_DIR, dirName)
  const usage = dirUsage(dir)
  let state = null
  let mtime = 0
  let prune = null
  try {
    prune = pruneState(dirName)
    mtime = prune.mtime
    state = prune.state
  } catch {
    /* 可吞：状态不可读时按「未知」返回，不做任何断言 */
  }
  const backup = dirUsage(path.join(dir, 'backup'))
  return {
    session: dirName,
    is_test_session: isTestSessionId(dirName) || state?.is_test_session === true || state?.test_session === true,
    bytes: usage.bytes,
    files: usage.files,
    backup_bytes: backup.bytes,
    last_active: mtime ? new Date(mtime).toISOString() : null,
    inactive_days: mtime ? Math.floor((Date.now() - mtime) / 86400000) : null,
    tier: state && state.tier ? state.tier : null,
    verdict: state && state.verdict ? state.verdict : null,
    completed_ok: !!(state && state.completed_ok),
    has_card: !!(state && state.card),
    prune_safe: !!prune?.safe,
    prune_no_verdict_safe: !!prune?.no_verdict_safe,
    prune_identity: prune?.identity || null,
  }
}

/** 备份去重率：manifest 记录的总字节 vs 实际占用（内容寻址后同内容只存一份） */
export function backupDedup(sessions) {
  let referencedBytes = 0
  let referencedEntries = 0
  let uniqueBytes = 0
  let uniqueBlobs = 0
  for (const sid of sessions) {
    const dir = path.join(RUNS_DIR, sid, 'backup')
    const blobs = new Map()
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith('sha-')) continue
        const st = fs.statSync(path.join(dir, name))
        blobs.set(name, st.size)
        uniqueBytes += st.size
        uniqueBlobs++
      }
    } catch {
      /* 可吞：没有 backup 目录即视为零备份 */
    }
    let lines = []
    try {
      lines = fs
        .readFileSync(path.join(dir, 'manifest.jsonl'), 'utf8')
        .split('\n')
        .filter((x) => x.trim())
    } catch {
      lines = []
    }
    for (const line of lines) {
      try {
        const e = JSON.parse(line)
        if (e && e.backup) {
          referencedEntries++
          referencedBytes +=
            Number(e.bytes) || blobs.get(path.basename(e.backup)) || 0
        }
      } catch {
        /* 可吞：坏行跳过，统计明确不宣称完整 */
      }
    }
  }
  const saved = Math.max(0, referencedBytes - uniqueBytes)
  return {
    references: referencedEntries,
    referenced_bytes: referencedBytes,
    unique_blobs: uniqueBlobs,
    unique_bytes: uniqueBytes,
    saved_bytes: saved,
    dedup_ratio:
      referencedBytes > 0 ? Number((saved / referencedBytes).toFixed(4)) : 0,
  }
}

export function auditDayStats() {
  let names = []
  try {
    names = fs.readdirSync(AUDIT_DIR)
  } catch {
    return []
  }
  const byDay = new Map()
  for (const name of names) {
    const m = /^(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.jsonl$/.exec(name)
    if (!m) continue
    let size = 0
    try {
      size = fs.statSync(path.join(AUDIT_DIR, name)).size
    } catch {
      continue
    }
    const cur = byDay.get(m[1]) || { date: m[1], bytes: 0, shards: 0 }
    cur.bytes += size
    cur.shards++
    byDay.set(m[1], cur)
  }
  return Array.from(byDay.values()).sort((a, b) => (a.date < b.date ? 1 : -1))
}

/** 一次汇总（flow_stats 用），避免调用方各拼一遍。 */
export function storageOverview({ limit = 10, inactiveDays = 7 } = {}) {
  const sessions = listSessions(300)
  const summaries = sessions.map(sessionSummary)
  const totalBytes = summaries.reduce((n, x) => n + x.bytes, 0)
  const backupBytes = summaries.reduce((n, x) => n + x.backup_bytes, 0)
  const top = summaries
    .slice()
    .sort((x, y) => y.bytes - x.bytes)
    .slice(0, limit)
  // 备份占用 Top N：单会话备份过大时（实测有 94MB / 2841 文件）必须能一眼定位到是谁。
  const backupTop = summaries
    .slice()
    .filter((x) => x.backup_bytes > 0)
    .sort((x, y) => y.backup_bytes - x.backup_bytes)
    .slice(0, limit)
  const staleCandidates = summaries
    .filter((x) => x.inactive_days !== null && x.inactive_days >= inactiveDays)
    .sort((x, y) => y.inactive_days - x.inactive_days)
  const terminal = staleCandidates.filter((x) => x.prune_safe)

  const testSummaries = summaries.filter((x) => x.is_test_session === true)
  const testBytes = testSummaries.reduce((n, x) => n + x.bytes, 0)
  const sessionBytes = summaries.reduce((n, x) => n + x.bytes, 0)
  const auditDays = auditDayStats()
  const auditBytes = auditDays.reduce((n, x) => n + x.bytes, 0)
  const triggerUsage = dirUsage(path.join(FLOW_HOME, 'trigger-state'))
  const reportUsage = dirUsage(path.join(FLOW_HOME, 'reports'))

  return {
    sessions,
    summaries,
    totalBytes: totalBytes + reportUsage.bytes,
    // 分类仅用于解释占用；totalBytes 始终保留真实磁盘总占用，不让过滤掩盖文件存在。
    testSessions: testSummaries.length,
    testBytes,
    businessSessions: summaries.length - testSummaries.length,
    businessBytes: sessionBytes - testBytes,
    backupBytes,
    top,
    backupTop,
    staleCandidates,
    terminal,
    auditDays,
    auditBytes,
    triggerUsage,
    reportUsage,
    dedup: backupDedup(sessions),
  }
}

// ---- 备份迁移（历史时间戳命名 → 内容寻址） ---------------------------------
//
// 老版本把备份按 `<ts>_<rand>_<name>` 命名，多轮返工就是 N 份同样的字节。
// 这里把它们原地迁移成 `sha-<hash>_<name>`：同内容只留一份，manifest 里的 backup 指针同步改写。
// 只动 backup/ 目录里**被 manifest 引用**的文件，其它文件（after_state_<ts>/ 等）一概不碰。
export function migrateSessionBackups(sid, { dryRun = true } = {}) {
  const dir = path.join(RUNS_DIR, sanitizeId(sid), 'backup')
  // 已归档或不存在的会话不能仅为获取锁而重新创建。
  try {
    fs.statSync(dir)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    return { session: sid, converted: 0, deduped: 0, savedBytes: 0, skipped: 0 }
  }
  if (!dryRun)
    return withBackupTransaction(sid, (dir) =>
      migrateBackupsLocked(sid, dir, false),
    )
  return migrateBackupsLocked(
    sid,
    path.join(RUNS_DIR, sanitizeId(sid), 'backup'),
    true,
  )
}
function migrateBackupsLocked(sid, dir, dryRun) {
  const lines = backupManifestEntries(dir, { allowMissingSha: true, strict: true }).map((e) => JSON.stringify(e))
  const garbage = new Set()
  let converted = 0
  let deduped = 0
  let savedBytes = 0
  let skipped = 0
  const out = []
  const shaByFile = new Map()

  for (const line of lines) {
    let e
    try {
      e = JSON.parse(line)
    } catch {
      out.push(line) // 坏行原样保留（不要静默丢数据）
      continue
    }
    if (!e || !e.backup || typeof e.backup !== 'string') {
      out.push(JSON.stringify(e))
      continue
    }
    const base = path.basename(e.backup)
    if (base.startsWith('sha-')) {
      out.push(JSON.stringify(e))
      continue
    }
    const src = path.join(dir, base)
    const buf = fs.readFileSync(src)
    let sha = shaByFile.get(base)
    if (!sha) {
      sha = createHash('sha256').update(buf).digest('hex')
      shaByFile.set(base, sha)
    }
    const targetName = `sha-${sha.slice(0, 32)}${path.extname(e.orig || '').toLowerCase()}`
    const target = path.join(dir, targetName)
    const exists = fs.existsSync(target)
    if (exists) {
      if (
        createHash('sha256').update(fs.readFileSync(target)).digest('hex') !==
        sha
      )
        throw new Error('Migration target hash mismatch')
      deduped++
      savedBytes += buf.length
    } else {
      converted++
      if (!dryRun) {
        prepareBackupBlob(dir, target, buf)
      }
    }
    garbage.add(src)
    out.push(
      JSON.stringify({
        ...e,
        backup: target,
        sha,
        bytes: buf.length,
        deduped: exists,
      }),
    )
  }

  if (!dryRun && (converted > 0 || deduped > 0)) {
    commitBackupManifest(
      dir,
      out.map((l) => JSON.parse(l)),
      [...garbage],
    )
  }
  return { session: sid, converted, deduped, savedBytes, skipped }
}

// ---- 清理计划与执行 -------------------------------------------------------

/**
 * 生成清理计划（**只读，不改任何文件**）。
 *
 * - stale：超过 inactiveDays 天没有活动的会话
 * - archivable：其中已是终态、状态可确认且两类审计队列均无欠账的会话
 * - backups：可迁移去重的备份（历史时间戳命名）
 */
export function planPrune({ inactiveDays = 30, noVerdictDays = 30, limit = 500 } = {}) {
  const sessions = listSessions(limit)
  const summaries = sessions.map(sessionSummary)
  const stale = summaries
    .filter((x) => x.inactive_days !== null && x.inactive_days >= inactiveDays)
    .sort((x, y) => y.bytes - x.bytes)
  const terminalArchivable = stale.filter((x) => x.prune_safe)
  // 长期没有结论的会话：只归档、不删除；阈值不早于 inactiveDays 且默认不短于 30 天。
  const noVerdictCutoff = Math.max(inactiveDays, Number.isFinite(noVerdictDays) ? noVerdictDays : 30)
  const noVerdictArchivable = summaries
    .filter((x) => x.verdict === null && x.inactive_days !== null && x.inactive_days >= noVerdictCutoff && x.prune_no_verdict_safe)
    .sort((x, y) => y.bytes - x.bytes)
    .map((x) => ({ ...x, no_verdict: true }))
  const archivable = [...terminalArchivable, ...noVerdictArchivable]

  // 待迁移的备份 = **manifest 里被当作 backup 指针引用**、且还不是内容寻址命名的文件。
  //
  // 不能简单「目录里所有带扩展名的文件」：manifest.jsonl、after_state.jsonl 也都带扩展名，
  // 会被算成「30 个历史文件待迁移」，实际一个都迁不了（它们不是备份指针）——
  // 这种假数字会让使用者以为清理器没干活。
  const backupConversion = []
  for (const s of summaries) {
    const dir = path.join(RUNS_DIR, s.session, 'backup')
    let legacy = 0
    let bytes = 0
    try {
      const lines = fs
        .readFileSync(path.join(dir, 'manifest.jsonl'), 'utf8')
        .split('\n')
      for (const line of lines) {
        if (!line.trim()) continue
        let e
        try {
          e = JSON.parse(line)
        } catch {
          continue
        }
        if (!e || typeof e.backup !== 'string' || e.backup === '') continue
        if (path.basename(e.backup).startsWith('sha-')) continue
        legacy++
        try {
          bytes += fs.statSync(e.backup).size
        } catch {
          /* 可吞：备份指针悬空时不计字节，避免把错误当容量 */
        }
      }
    } catch {
      /* 可吞：没有 manifest 视为没有可迁移的备份指针 */
    }
    if (legacy > 0)
      backupConversion.push({
        session: s.session,
        legacy_files: legacy,
        legacy_bytes: bytes,
      })
  }

  return {
    inactiveDays,
    noVerdictDays: noVerdictCutoff,
    sessions: summaries.length,
    archivable,
    archivableNoVerdict: noVerdictArchivable.length,
    archivableBytes: archivable.reduce((n, x) => n + x.bytes, 0),
    staleBytes: stale.reduce((n, x) => n + x.bytes, 0),
    keepActive: summaries.filter((x) => x.verdict === null && !noVerdictArchivable.some((y) => y.session === x.session)).length,
    backupConversion,
    backupLegacyBytes: backupConversion.reduce((n, x) => n + x.legacy_bytes, 0),
  }
}

function archiveDestination(root, stamp, sid) {
  // 真实路径核对包含 junction；归档必须在 FLOW_HOME 外，不覆盖任何已有归档。
  fs.mkdirSync(root, { recursive: true })
  const home = fs.realpathSync.native(FLOW_HOME)
  const archiveRoot = fs.realpathSync.native(root)
  const runs = fs.realpathSync.native(RUNS_DIR)
  for (const protectedRoot of [home, runs]) {
    const relative = path.relative(protectedRoot, archiveRoot)
    if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)))
      throw new Error('归档根必须位于 FLOW_HOME 与物理 RUNS_DIR 外')
  }
  const parent = path.join(archiveRoot, stamp, 'runs')
  fs.mkdirSync(parent, { recursive: true })
  return path.join(parent, sid)
}

/**
 * 执行清理计划：归档陈旧终态会话 + 迁移备份去重。
 *
 * @param {object} plan planPrune() 的返回值
 * @param {{ apply?: boolean, archiveRoot?: string }} opts
 */
export async function applyPrune(plan, { apply = false, archiveRoot } = {}) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '-' + randomBytes(12).toString('hex')
  const root =
    archiveRoot ||
    path.join(path.dirname(FLOW_HOME), path.basename(FLOW_HOME) + '-archive')
  const archiveDir = path.join(root, stamp)
  const result = {
    apply,
    archiveDir: apply ? archiveDir : null,
    archived: [],
    archiveFailed: [],
    archiveErrors: [],
    archiveBytes: 0,
    backup: [],
    backupSavedBytes: 0,
  }

  // ① 归档陈旧终态会话（移动，不删除；审计目录绝不参与）
  for (const s of plan.archivable) {
    const src = path.join(RUNS_DIR, s.session)
    if (!apply) {
      result.archived.push({ session: s.session, bytes: s.bytes })
      result.archiveBytes += s.bytes
      continue
    }
    let moved = false
    try {
      if (sanitizeId(s.session) !== s.session || !s.prune_identity || !(s.prune_safe || (s.no_verdict === true && s.prune_no_verdict_safe)))
        throw new Error('旧计划缺少可确认的归档身份')
      // archiveStateSession 也只读定位，不为归档取得锁而重建 session。
      fs.lstatSync(src)
      const dest = archiveDestination(root, stamp, s.session)
      const validate = () => {
        const current = pruneState(s.session)
        const eligible = s.no_verdict === true ? current.no_verdict_safe === true : current.safe === true
        const minDays = s.no_verdict === true ? Math.max(plan.inactiveDays, plan.noVerdictDays ?? 30) : plan.inactiveDays
        return eligible && Number.isFinite(minDays) && minDays >= 0 &&
          Date.now() - current.mtime >= minDays * 86400000 &&
          JSON.stringify(current.identity) === JSON.stringify(s.prune_identity)
      }
      moved = await archiveStateSession(s.session, validate, () => {
        // owner 已退出，转换 gate 仍持有；此处重验到 rename 之间没有 writer 窗口。
        if (!validate()) return false
        if (fs.existsSync(dest)) throw new Error('归档目标已存在，拒绝覆盖')
        fs.renameSync(src, dest) // EXDEV/占用/未知失败传播；绝不复制后删源或盲目重试。
        return true
      })
    } catch (error) {
      result.archiveErrors.push({ session: s.session, error: error.message })
    }
    if (moved) {
      result.archived.push({ session: s.session, bytes: s.bytes, ...(s.no_verdict === true ? { no_verdict: true } : {}) })
      result.archiveBytes += s.bytes
    } else {
      result.archiveFailed.push(s.session)
    }
  }

  // ② 备份去重迁移（只处理历史时间戳命名；已在 manifest 里的指针同步改写）
  for (const b of plan.backupConversion) {
    const r = migrateSessionBackups(b.session, { dryRun: !apply })
    if (r.converted > 0 || r.deduped > 0) {
      result.backup.push(r)
      result.backupSavedBytes += r.savedBytes
    }
  }

  return result
}

/**
 * 把已归档的会话目录搬回 RUNS_DIR（先预检，默认需要 apply:true，不覆盖已有会话）。
 * 成功/预览返回 { ok, apply, session, from, to }；任何不满足前提都抛错。
 */
export function restoreArchivedSession(archivedSessionDir, { apply = false } = {}) {
  if (typeof archivedSessionDir !== 'string' || !archivedSessionDir.trim()) throw new Error('缺少归档会话目录')
  const from = path.resolve(archivedSessionDir)
  const st = fs.lstatSync(from)
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('归档会话不是普通目录')
  const session = path.basename(from)
  if (sanitizeId(session) !== session) throw new Error('归档会话目录名不是合法会话 ID')
  if (!fs.existsSync(path.join(from, 'state.json'))) throw new Error('归档会话缺少 state.json，拒绝恢复')
  const to = path.join(RUNS_DIR, session)
  if (fs.existsSync(to)) throw new Error('目标会话已存在，拒绝覆盖：' + session)
  if (!apply) return { ok: true, apply: false, session, from, to }
  fs.mkdirSync(RUNS_DIR, { recursive: true })
  try {
    fs.renameSync(from, to)
  } catch (error) {
    if (!error || error.code !== 'EXDEV') throw error
    fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false })
    fs.rmSync(from, { recursive: true, force: true })
  }
  if (!fs.existsSync(path.join(to, 'state.json'))) throw new Error('恢复后未找到 state.json：' + to)
  return { ok: true, apply: true, session, from, to }
}

/**
 * 异步非阻塞自动归档调度器 (Auto Prune in Background)
 * 仅在空闲时执行：自动扫描 7 天以上终态已完工会话并安全移至 archive 目录。
 * 铁律：gate-audit 审计流水绝不参与归档或删除。
 */
let lastAutoPruneTime = 0
export function scheduleAutoPrune({ olderThanDays = 7, archiveRoot, force = false } = {}) {
  const now = Date.now()
  // 最小调度间隔：24小时内最多执行一次自动归档（除非 force=true）
  if (!force && (now - lastAutoPruneTime < 24 * 60 * 60 * 1000)) return
  lastAutoPruneTime = now

  // 非阻塞异步执行
  const timer = setTimeout(async () => {
    try {
      const plan = planPrune({ inactiveDays: olderThanDays })
      if (plan && Array.isArray(plan.archivable) && plan.archivable.length > 0) {
        await applyPrune(plan, { apply: true, archiveRoot })
      }
    } catch {
      /* 可吞：归档异常绝不影响主流程 */
    }
  }, 100)
  timer.unref?.()
  return timer
}


