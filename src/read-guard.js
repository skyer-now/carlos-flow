// read-guard.js — 「读取任何文件之前」的唯一校验入口。
//
// 快照、负对照、历史恢复、文档基线、工作区指纹、交叉复核审计都必须先过这里：
//   凭据名单 → 解析真实路径 → 工作区边界 → 父目录别名 → 普通文件（非链接/非硬链接）。
// 不通过就一律不读正文、不生成副本。
import fs from 'node:fs'
import path from 'node:path'
import { isSecretBearingPath, hasSecretContent } from './secret-paths.js'

const SEP = String.fromCharCode(92)

export function normalizeKey(p) {
  return String(p || '').split(SEP).join('/').toLowerCase().replace(/\/+$/, '')
}

/** 解析真实路径（用于边界与别名判定）。 */
export function resolveReal(p) {
  const abs = path.resolve(String(p || ''))
  let cur = abs
  const tail = []
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur)
      let out = real
      for (const seg of tail) out = path.join(out, seg)
      return { path: out }
    } catch (e) {
      if (!e || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) {
        return { error: (e && e.message) || String(e) }
      }
    }
    const parent = path.dirname(cur)
    if (parent === cur) return { error: '无法解析路径的已存在祖先：' + String(p) }
    tail.unshift(path.basename(cur))
    cur = parent
  }
}

/**
 * 读取前校验（唯一的读前总闸门）。
 * 审核要求：
 *   1. 从未解析的原始路径检查凭据、符号链接/junction、硬链接、普通文件类型及工作区边界；
 *   2. 解析真实路径后再次核对凭据、真实边界与文件属性；
 *   3. 确保任何环节不读正文、不放行链接与凭据。
 * @returns {ok:true, realPath, missing?} 或 {ok:false, excluded, error?}
 */
/**
 * literal 路径在 root 之下的每一层都不能是符号链接（严格模式）。
 * 返回 null 表示 literal 不在 root 字面之下，调用方改用真实路径一侧检查。
 */
function literalUnderRootLinkFree(rootLiteral, literal) {
  const rel = path.relative(rootLiteral, literal)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  let cur = rootLiteral
  for (const seg of rel.split(path.sep)) {
    if (!seg || seg === '.') continue
    cur = path.join(cur, seg)
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return false
    } catch (e) {
      // 该段尚不存在（新建文件 / created:true）→ 之后不会再有链接，停止检查。
      // 其他错误一律按拒绝处理。
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return true
      return false
    }
  }
  return true
}

/**
 * 真实路径在 rootReal 之下的每一层都不能是符号链接。
 * 用于 literal 与 root 分属不同路径别名（macOS /var 与 /private/var）时的边界检查：
 * 系统级祖先别名不算越界，root 之内的链接仍然一律拒绝。
 */
function realUnderRootLinkFree(rootReal, absReal) {
  const rel = path.relative(rootReal, absReal)
  if (!rel) return true
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false
  let cur = rootReal
  for (const seg of rel.split(path.sep)) {
    if (!seg || seg === '.') continue
    cur = path.join(cur, seg)
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return false
    } catch (e) {
      // 该段尚不存在（新建文件 / created:true）→ 之后不会再有链接，停止检查。
      // 其他错误一律按拒绝处理。
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return true
      return false
    }
  }
  return true
}

export function inspectReadTarget(target, rootDir) {
  const literal = path.resolve(String(target || ''))

  // 1. 字面原始路径凭据名单检查
  if (isSecretBearingPath(literal)) return { ok: false, excluded: 'secret' }

  // 2. 先从字面未解析原始路径检查 lstat：符号链接、目录、硬链接立即拒绝
  let literalSt = null
  try {
    literalSt = fs.lstatSync(literal)
    if (literalSt.isSymbolicLink()) return { ok: false, excluded: 'path_link' }
    if (!literalSt.isFile()) return { ok: false, excluded: 'not_regular_file' }
    if (typeof literalSt.nlink === 'number' && literalSt.nlink > 1) return { ok: false, excluded: 'hard_link' }
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
      // 目标暂不存在，继续核验父目录真实路径边界
    } else {
      return { ok: false, excluded: 'unreadable', error: String((e && e.message) || e) }
    }
  }

  // 3. 解析真实路径与父目录边界
  const realInfo = resolveReal(literal)
  if (realInfo.error) return { ok: false, excluded: 'unresolved_path', error: realInfo.error }
  // 检查是否经由符号链接指向别处。
  // 在 Windows 环境下，literal 与 realPath 之间可能存在 8.3 短名差异（如 RUNNER~1 展开为 runneradmin），
  // 因此先通过 lstat 和 realpath 进行符号链接排除，或确认仅为短名/别名展开而非越界链接。
  let isSymlinkAlias = false
  try {
    const probeSt = fs.lstatSync(literal)
    if (probeSt.isSymbolicLink()) isSymlinkAlias = true
  } catch {}
  // 字面路径自身是符号链接：直接拒绝（解析后可能仍是同一文件，但语义上不该走链接）
  if (isSymlinkAlias) return { ok: false, excluded: 'path_link' }
  if (isSecretBearingPath(realInfo.path)) return { ok: false, excluded: 'secret' }

  const rootInfo = resolveReal(path.resolve(rootDir || process.cwd()))
  if (rootInfo.error) return { ok: false, excluded: 'unresolved_root', error: rootInfo.error }
  const realKey = normalizeKey(realInfo.path)
  const rootKey = normalizeKey(rootInfo.path)
  if (realKey !== rootKey && !realKey.startsWith(rootKey + '/')) {
    return { ok: false, excluded: 'outside_workspace' }
  }

  // 3.5 逐层符号链接检查（替代原先「字面路径必须等于真实路径」的硬判定）。
  // macOS 上 /var 是指向 /private/var 的系统别名：字面路径永远不等于真实路径，
  // 旧判定会让所有负对照备份的写回校验失败。现在只拒绝 root 之内的链接。
  const rootLiteral = path.resolve(rootDir || process.cwd())
  const litLinkFree = literalUnderRootLinkFree(rootLiteral, literal)
  const linkFree = litLinkFree === null
    ? realUnderRootLinkFree(rootInfo.path, realInfo.path)
    : litLinkFree
  if (!linkFree) return { ok: false, excluded: 'path_link' }

  // 4. 对真实路径再次进行 lstat 校验（确保解析后仍为单链接普通文件）
  let st = null
  try {
    st = fs.lstatSync(realInfo.path)
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { ok: true, realPath: realInfo.path, missing: true }
    return { ok: false, excluded: 'unreadable', error: String((e && e.message) || e) }
  }
  if (!st.isFile() || st.isSymbolicLink()) return { ok: false, excluded: 'not_regular_file' }
  if (typeof st.nlink === 'number' && st.nlink > 1) return { ok: false, excluded: 'hard_link' }

  return { ok: true, realPath: realInfo.path }
}
