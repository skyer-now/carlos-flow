// L1 回合末检查（确定性、无 LLM、秒级）。
//
// 原则：
//   1. **只报本轮新引入的问题**：有改动前快照就和快照对比，原来就坏的文件不算本轮的账；
//      没有快照又无法判断基线时降级为警告（warn），不判失败，避免误判；
//   2. 通过时静默（上层不打扰用户），失败才给出可执行的修复信息；
//   3. 语法检查用随包 acorn（纯 JS，不起子进程）；JSON 容忍注释与尾逗号（JSONC）；
//   4. 验证命令（verifyCmd）只来自用户自己的 judge.json 项目表，超时整树回收。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { parse } from '../../vendor/acorn.mjs'
import { classifyPath, pathKey } from './paths.js'
import { findPreImage, readPreImageText } from './snapshot.js'
import { scopeCovers } from './card-scope.js'

export const MAX_FILE_BYTES = 2 * 1024 * 1024
export const MAX_FILES = 50
const MAX_TAIL = 1500
const IS_WIN = process.platform === 'win32'
// 疑似 JSX 的 .js：解析失败时不下结论（可能只是 acorn 不认 JSX）。
const JSX_HINT = /(<\/[A-Za-z][\w.]*>|<[A-Z][\w.]*[\s/>]|React\.)/

function readHeadBytes(file, limit = 512) {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.allocUnsafe(limit)
      const n = fs.readSync(fd, buf, 0, limit, 0)
      return buf.subarray(0, n)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

export function fileItemIdentity(file) {
  try {
    const st = fs.statSync(file)
    if (!st.isFile()) return { ok: false, reason: 'not_regular_file' }
    const head = readHeadBytes(file, 512)
    const headHash = head ? createHash('sha256').update(head).digest('hex').slice(0, 16) : 'no_head'
    return { ok: true, mtimeMs: st.mtimeMs, size: st.size, headHash }
  } catch (e) {
    return { ok: false, reason: e && e.code ? e.code : 'stat_failed' }
  }
}

function tryParse(text, sourceType) {
  try {
    parse(text, { ecmaVersion: 'latest', sourceType, allowHashBang: true, allowReturnOutsideFunction: sourceType === 'script' })
    return null
  } catch (e) {
    return e
  }
}

/** 去掉 JSON 里的注释与尾逗号（尊重字符串内容），用于 JSONC 宽容解析。 */
function stripJsonc(text) {
  let out = ''
  let inStr = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const n = text[i + 1]
    if (inStr) {
      out += c
      if (c === '\\') { out += n ?? ''; i++ } else if (c === '"') inStr = false
      continue
    }
    if (c === '"') { inStr = true; out += c; continue }
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue }
    if (c === '/' && n === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue }
    out += c
  }
  return out.replace(/,(\s*[}\]])/g, '$1')
}

/**
 * 语法检查。返回 { ok, skipped?, line?, col?, msg? }。
 * 只检查 .js/.mjs/.cjs/.json；其它类型返回 skipped（不下结论）。
 */
export function checkSyntax(file, text) {
  const ext = path.extname(file).toLowerCase()
  const src = String(text).replace(/^﻿/, '')
  if (ext === '.json') {
    try { JSON.parse(src); return { ok: true } } catch (e) {
      try { JSON.parse(stripJsonc(src)); return { ok: true, jsonc: true } } catch { /* 宽容也失败：真错 */ }
      return { ok: false, msg: String(e && e.message || e).slice(0, 160) }
    }
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const attempts = ext === '.mjs' ? ['module'] : ext === '.cjs' ? ['script'] : ['module', 'script']
    let worst = null
    for (const type of attempts) {
      const err = tryParse(src, type)
      if (!err) return { ok: true }
      if (!worst || (err.pos ?? 0) > (worst.pos ?? 0)) worst = err
    }
    if (ext === '.js' && JSX_HINT.test(src)) return { ok: true, skipped: 'jsx_like' }
    return {
      ok: false,
      line: worst && worst.loc ? worst.loc.line : undefined,
      col: worst && worst.loc ? worst.loc.column + 1 : undefined,
      msg: String((worst && worst.message) || '语法错误').replace(/\s*\(\d+:\d+\)\s*$/, '').slice(0, 120),
    }
  }
  return { ok: true, skipped: 'unsupported_type' }
}

function killTree(child) {
  try {
    if (IS_WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
    else process.kill(-child.pid, 'SIGKILL')
  } catch { /* 进程可能已退出 */ }
}

/** 跑验证命令；超时整树回收。输出只保留尾部。 */
export function runVerify(cmd, cwd, timeoutMs) {
  return new Promise((resolve) => {
    let tail = ''
    let timedOut = false
    const child = spawn(cmd, { cwd, shell: true, windowsHide: true, detached: !IS_WIN, stdio: ['ignore', 'pipe', 'pipe'] })
    const take = (d) => { tail = (tail + d.toString('utf8')).slice(-MAX_TAIL * 4) }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    const timer = setTimeout(() => { timedOut = true; killTree(child) }, timeoutMs)
    child.on('error', () => { clearTimeout(timer); resolve({ code: -1, timedOut, tail: '命令无法启动' }) })
    child.on('close', (code) => {
      clearTimeout(timer)
      // eslint-disable-next-line no-control-regex
      resolve({ code: timedOut ? -1 : code, timedOut, tail: tail.replace(/\u001b\[[0-9;]*m/g, '').slice(-MAX_TAIL) })
    })
  })
}

function rel(file, cwd) {
  const f = file.replace(/\\/g, '/')
  if (cwd) {
    const c = cwd.replace(/\\/g, '/').replace(/\/$/, '')
    if (pathKey(f).startsWith(pathKey(c) + '/')) return f.slice(c.length + 1)
  }
  return path.basename(f)
}

/**
 * 运行 L1。
 * @param {object} p
 * @param {string} p.sid 会话 ID（用于查改动前快照）
 * @param {number} p.turn 当前轮号
 * @param {{path: string, op?: string}[]} p.files 本轮（及遗留未审）改动的文件
 * @param {string} [p.cwd] 展示用相对路径与验证命令的工作目录
 * @param {{scope: string[], base: string}|null} [p.card] 当前有效的任务卡 scope
 * @param {string} [p.verifyCmd] 用户在 judge.json 里为该项目配置的验证命令
 */
export async function runL1(p) {
  const t0 = Date.now()
  const findings = []
  const deleted = []
  const seen = new Set()
  const files = []
  for (const f of p.files || []) {
    const key = pathKey(f.path)
    if (seen.has(key)) continue
    seen.add(key)
    files.push(f)
  }
  let checked = 0
  const clearedFiles = []
  const skippedFiles = []

  const requestedLimit = Number(p.maxFiles) || MAX_FILES
  const fileSlice = files.slice(0, requestedLimit)
  const overflow = files.slice(requestedLimit)
  for (const extra of overflow) {
    skippedFiles.push({ path: rel(extra.path, p.cwd), fullPath: extra.path, reason: 'max_files_exceeded' })
  }

  for (const f of fileSlice) {
    const name = rel(f.path, p.cwd)
    let st
    try { st = fs.statSync(f.path) } catch { st = null }
    if (!st) {
      deleted.push(name)
      clearedFiles.push({ path: name, fullPath: f.path, op: f.op || 'delete', identity: { ok: false, reason: 'deleted' } })
      continue
    }
    if (!st.isFile()) {
      skippedFiles.push({ path: name, fullPath: f.path, reason: 'not_a_file' })
      continue
    }
    if (st.size > MAX_FILE_BYTES) {
      skippedFiles.push({ path: name, fullPath: f.path, reason: 'file_too_large' })
      continue
    }
    let text
    try {
      text = fs.readFileSync(f.path, 'utf8')
    } catch (e) {
      skippedFiles.push({ path: name, fullPath: f.path, reason: 'unreadable' })
      continue
    }
    checked += 1

    if (classifyPath(f.path) === 'credential') {
      findings.push({ level: 'warn', code: 'credential_touched', path: name, message: `${name} 属于凭证类文件，本轮被改动，请确认这是用户明确要求的。` })
    }

    const now = checkSyntax(f.path, text)
    if (now.skipped === 'unsupported_type') {
      skippedFiles.push({ path: name, fullPath: f.path, reason: 'unsupported_type' })
      continue
    }
    const itemIdent = fileItemIdentity(f.path)
    clearedFiles.push({ path: name, fullPath: f.path, op: f.op || 'update', identity: itemIdent })

    if (now.ok || now.skipped) continue
    const pre = p.sid != null && p.turn != null ? findPreImage(p.sid, f.path, p.turn, p.env || process.env) : null
    let baselineOk = null // true：改动前正常；false：改动前就坏；null：不知道
    if (pre) {
      if (pre.created) baselineOk = true
      else {
        const preText = readPreImageText(pre)
        baselineOk = preText == null ? null : checkSyntax(f.path, preText).ok
      }
    }
    const where = now.line ? `第 ${now.line} 行第 ${now.col} 列：` : ''
    if (baselineOk === true) {
      findings.push({ level: 'fail', code: 'syntax_new', path: name, message: `${name} 存在语法错误（${where}${now.msg}），改动前该文件是正常的。` })
    } else if (baselineOk === null) {
      findings.push({ level: 'warn', code: 'syntax_unknown_baseline', path: name, message: `${name} 当前存在语法错误（${where}${now.msg}），但没有改动前快照，无法确认是不是本轮引入。` })
    }
    // baselineOk === false：改动前就是坏的，不算本轮引入，不报。
  }

  if (p.card && Array.isArray(p.card.scope) && p.card.scope.length) {
    const outside = files
      .filter((f) => fs.existsSync(f.path) && !scopeCovers(p.card.scope, p.card.base, f.path.replace(/\\/g, '/')))
      .map((f) => rel(f.path, p.cwd))
    if (outside.length) {
      findings.push({
        level: 'warn', code: 'scope_outside', path: outside[0],
        message: `有 ${outside.length} 个改动超出当前任务卡的 scope：${outside.slice(0, 5).join('、')}${outside.length > 5 ? ' 等' : ''}。`,
      })
    }
  }
  if (deleted.length) {
    findings.push({ level: 'info', code: 'deleted', path: deleted[0], message: `本轮删除了 ${deleted.length} 个文件：${deleted.slice(0, 5).join('、')}${deleted.length > 5 ? ' 等' : ''}。` })
  }

  if (p.verifyCmd) {
    const r = await runVerify(p.verifyCmd, p.cwd || process.cwd(), p.verifyTimeoutMs || 60000)
    if (r.code !== 0) {
      findings.push({
        level: 'fail', code: 'verify_failed', path: '',
        message: `验证命令${r.timedOut ? '超时' : '失败（退出码 ' + r.code + '）'}：${p.verifyCmd}\n${r.tail}`.trim(),
      })
    }
  }

  return {
    ok: !findings.some((f) => f.level === 'fail'),
    findings,
    filesChecked: checked,
    clearedFiles,
    skippedFiles,
    deleted: deleted.length,
    durationMs: Date.now() - t0,
  }
}
