// 任务手册确定性导出（原 B10）：
// - 仅用户主动触发，不调用大模型、不自动采集、不修改任务状态与门禁结论；
// - 只接受当前权威 PASS 且未过期的任务卡；
// - 输出放在 CARLOS_FLOW_HOME 下的项目分区，不写项目根；
// - 所有动态文本先脱敏再落盘；重复导出按指纹幂等，内容变化时追加新条目并累计文件去重。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { redact, resolveProjectIdentity } from './failure-memory.js'
import { classifyPath } from './judge/paths.js'
import { isAuthoritativePassState } from './acceptance-map.js'
import { gitHead, isStale } from './state.js'
import { writeFileAtomic } from './fs-atomic.js'

export const TASK_HANDBOOK_SCHEMA_VERSION = 1
export const TASK_HANDBOOK_MAX_FILES = 200
export const TASK_HANDBOOK_MAX_BYTES = 512 * 1024
const MAX_TEXT = 500
const GIT_SEGMENT_RE = /(^|\/)\.git(\/|$)/i

const sha = (value) => createHash('sha256').update(value).digest('hex')
const safeText = (value, max = MAX_TEXT) => {
  const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  return redact(s).slice(0, max)
}
const safeSegment = (value) => String(value || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'unknown'
const hasGitSegment = (p) => GIT_SEGMENT_RE.test(String(p || '').replace(/\\/g, '/'))

function normalizeFile(raw, cwd) {
  let p = String(raw == null ? '' : raw).trim().replace(/\\/g, '/')
  if (!p) return ''
  try {
    if (path.isAbsolute(p)) {
      const rel = path.relative(cwd, p).replace(/\\/g, '/')
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) p = rel
    } else {
      p = p.replace(/^\.\//, '')
    }
  } catch { /* 保守保留原字符串 */ }
  p = path.posix.normalize(p.replace(/^\.\//, ''))
  if (p === '.' || p === '..' || p.startsWith('../')) return ''
  return p
}

function readIndex(indexFile, handbookFile) {
  try {
    if (!fs.existsSync(indexFile)) {
      if (fs.existsSync(handbookFile)) return { ok: false, reason: '任务手册索引缺失但正文文件存在，拒绝续写以免破坏历史' }
      return { ok: true, index: null }
    }
    const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || parsed.schema_version !== TASK_HANDBOOK_SCHEMA_VERSION ||
        !Number.isSafeInteger(parsed.sequence) || parsed.sequence < 0 ||
        typeof parsed.fingerprint !== 'string' || !Array.isArray(parsed.seen_files)) {
      return { ok: false, reason: '任务手册索引格式不合法' }
    }
    return { ok: true, index: parsed }
  } catch {
    return { ok: false, reason: '任务手册索引无法读取或解析' }
  }
}

function appendDurable(file, text) {
  const fd = fs.openSync(file, 'a', 0o600)
  try {
    fs.writeFileSync(fd, text, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * 导出/追加任务手册。
 * @param {object} state 任务状态（必须为当前权威 PASS、未过期）
 * @param {{flowHome:string, sessionId:string, cwd?:string, now?:number}} options
 * @returns {{ok:boolean, reason?:string, path?:string, sequence?:number, unchanged?:boolean, ...}}
 */
export function exportTaskHandbook(state, options = {}) {
  try {
    const flowHome = typeof options.flowHome === 'string' && options.flowHome.trim() ? path.resolve(options.flowHome) : ''
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : ''
    if (!flowHome) return { ok: false, reason: '缺少 CARLOS_FLOW_HOME' }
    if (!sessionId || sessionId === 'unknown') return { ok: false, reason: '需要真实 sessionId 才能导出任务手册' }
    if (!isAuthoritativePassState(state) || isStale(state)) {
      return { ok: false, reason: '任务尚未取得当前权威 PASS 或证据已过期，不能导出任务手册' }
    }
    const card = state.card || {}
    const cwd = path.resolve(typeof options.cwd === 'string' && options.cwd.trim() ? options.cwd : (card.env && card.env.project) || process.cwd())
    const identity = resolveProjectIdentity(cwd)
    const outDir = path.join(flowHome, 'task-handbooks', safeSegment(identity.key))
    const handbookFile = path.join(outDir, `handbook-${safeSegment(sessionId)}.md`)
    const indexFile = path.join(outDir, `handbook-${safeSegment(sessionId)}.index.json`)
    const relOut = path.relative(flowHome, handbookFile)
    if (!relOut || relOut.startsWith('..') || path.isAbsolute(relOut)) return { ok: false, reason: '任务手册输出路径越界' }

    const rawFiles = [...(Array.isArray(card.scope) ? card.scope : []), ...(Array.isArray(card.new_files) ? card.new_files : [])]
    const files = []
    const seenFileSet = new Set()
    for (const raw of rawFiles) {
      const p = normalizeFile(raw, cwd)
      if (!p || seenFileSet.has(p)) continue
      if (hasGitSegment(p)) return { ok: false, reason: '任务手册拒绝包含 .git 目录段的路径' }
      seenFileSet.add(p)
      files.push({
        path: p,
        role: classifyPath(p, process.env),
        is_new: (Array.isArray(card.new_files) ? card.new_files : []).map((x) => normalizeFile(x, cwd)).includes(p),
      })
      if (files.length > TASK_HANDBOOK_MAX_FILES) return { ok: false, reason: '改动文件数量超过任务手册上限' }
    }
    files.sort((a, b) => a.path.localeCompare(b.path))

    const lv = state.last_verify && typeof state.last_verify === 'object' ? state.last_verify : {}
    const lf = state.last_falsify && typeof state.last_falsify === 'object' ? state.last_falsify : {}
    const axes = state.audit_axes && typeof state.audit_axes === 'object' ? state.audit_axes : {}
    const baseline = safeText(gitHead(cwd) || 'unavailable', 80)
    const cardTs = Number.isFinite(Number(state.card_ts)) ? new Date(Number(state.card_ts)).toISOString() : 'unknown'
    const material = {
      schema_version: TASK_HANDBOOK_SCHEMA_VERSION,
      baseline_commit: baseline,
      card_ts: cardTs,
      goal: safeText(card.goal),
      quote: safeText(card.quote),
      files,
      verify: {
        cmd: safeText(lv.cmd || card.verify?.cmd || ''),
        exitCode: Number.isInteger(lv.exitCode) ? lv.exitCode : null,
        output_hash: typeof lv.output_hash === 'string' ? lv.output_hash : null,
        ts: typeof lv.ts === 'string' ? lv.ts : null,
      },
      falsify: {
        verdict: safeText(lf.verdict || ''),
        before_exit: Number.isInteger(lf.before?.exitCode) ? lf.before.exitCode : null,
        after_exit: Number.isInteger(lf.after?.exitCode) ? lf.after.exitCode : null,
        restore_ok: lf.restore?.ok === true,
        ts: typeof lf.ts === 'string' ? lf.ts : null,
      },
      review: {
        standards: safeText(axes.standards?.verdict || ''),
        spec: safeText(axes.spec?.verdict || ''),
      },
      verdict: safeText(state.verdict || ''),
      verdict_role: safeText(state.verdict_role || ''),
      completed_ok: state.completed_ok === true,
    }
    const fingerprint = sha(JSON.stringify(material))
    const loaded = readIndex(indexFile, handbookFile)
    if (!loaded.ok) return { ok: false, reason: loaded.reason }
    const prev = loaded.index
    const prevSeen = new Set(prev ? prev.seen_files.filter((x) => typeof x === 'string') : [])
    if (prev && prev.fingerprint === fingerprint) {
      if (!fs.existsSync(handbookFile)) return { ok: false, reason: '任务手册正文文件缺失，拒绝假称已导出' }
      const body = fs.readFileSync(handbookFile, 'utf8')
      return {
        ok: true, unchanged: true, schema_version: TASK_HANDBOOK_SCHEMA_VERSION,
        sequence: prev.sequence, path: handbookFile, bytes: Buffer.byteLength(body, 'utf8'), sha256: sha(body),
        files_total: files.length, new_files: [],
      }
    }
    const sequence = prev ? prev.sequence + 1 : 1
    const newFiles = files.map((f) => f.path).filter((p) => !prevSeen.has(p))
    const line = (label, value) => `- **${label}**：${value}`
    const fileLines = files.length
      ? files.map((f) => `- \`${f.path}\` — 角色：${f.role}${f.is_new ? '（获授权新建）' : ''}${newFiles.includes(f.path) ? '（首次记入手册）' : '（历史已记录）'}`).join('\n')
      : '- （无改动文件记录）'
    const entry = [
      '',
      `## 条目 #${sequence}`,
      '',
      line('schema_version', TASK_HANDBOOK_SCHEMA_VERSION),
      line('任务卡时间', cardTs),
      line('基线提交', baseline),
      line('目标', material.goal || '未指定'),
      line('用户原话', material.quote || '无'),
      line('任务裁定', `${material.verdict || '未知'} / role=${material.verdict_role || '未知'} / completed_ok=${material.completed_ok}`),
      '',
      '### 改动文件与角色（classifyPath）',
      fileLines,
      '',
      line('本次新增于手册的文件', newFiles.length ? newFiles.map((p) => `\`${p}\``).join('、') : '无（累计去重后无新增）'),
      line('验证命令', material.verify.cmd ? `\`${material.verify.cmd}\`` : '未记录'),
      line('验证退出码', material.verify.exitCode === null ? '未记录' : String(material.verify.exitCode)),
      line('验证输出 SHA-256', material.verify.output_hash || '未记录'),
      line('验证时间', material.verify.ts || '未记录'),
      line('负对照判定', material.falsify.verdict || '未记录'),
      line('改动前退出码', material.falsify.before_exit === null ? '未记录' : String(material.falsify.before_exit)),
      line('改动后退出码', material.falsify.after_exit === null ? '未记录' : String(material.falsify.after_exit)),
      line('还原核对', material.falsify.restore_ok ? '通过' : '未确认'),
      line('交叉复核', `Standards=${material.review.standards || '未记录'} / Spec=${material.review.spec || '未记录'}`),
      '',
      '> 本条目由已存在的任务卡与本地证据确定性生成并脱敏；不调用大模型、不自动采集、不重跑命令，也不构成额外的门禁裁定。',
      '',
    ].join('\n')

    const header = '# Carlos Flow 任务手册（确定性导出）\n\n' +
      `> schema_version=${TASK_HANDBOOK_SCHEMA_VERSION}；仅记录权威 PASS 之后的证据摘要；内容已脱敏。\n`
    const existed = fs.existsSync(handbookFile)
    if (existed) {
      const old = fs.readFileSync(handbookFile, 'utf8')
      const oldBytes = Buffer.byteLength(old, 'utf8')
      if (oldBytes + Buffer.byteLength(entry, 'utf8') > TASK_HANDBOOK_MAX_BYTES) {
        return { ok: false, reason: '任务手册体积超过上限，拒绝继续追加' }
      }
      appendDurable(handbookFile, entry)
    } else {
      fs.mkdirSync(outDir, { recursive: true, mode: 0o700 })
      writeFileAtomic(handbookFile, header + entry, { encoding: 'utf8' })
    }
    const body = fs.readFileSync(handbookFile, 'utf8')
    const seen = Array.from(new Set([...prevSeen, ...files.map((f) => f.path)])).sort()
    const nextIndex = {
      schema_version: TASK_HANDBOOK_SCHEMA_VERSION,
      sequence,
      fingerprint,
      seen_files: seen,
      handbook_sha256: sha(body),
    }
    writeFileAtomic(indexFile, JSON.stringify(nextIndex, null, 2), { encoding: 'utf8' })
    return {
      ok: true, unchanged: false, schema_version: TASK_HANDBOOK_SCHEMA_VERSION,
      sequence, path: handbookFile, bytes: Buffer.byteLength(body, 'utf8'), sha256: sha(body),
      files_total: files.length, new_files: newFiles,
    }
  } catch (e) {
    return { ok: false, reason: '任务手册导出失败：' + (e && e.message ? e.message : String(e)) }
  }
}
