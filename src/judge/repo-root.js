// repo-root.js —— 仓库根与项目边界解析纯模块（三版相同代码）
//
// 为什么单独成文件：judge/ 与 adapters/ 仅依赖此纯模块，无需反向引入 handlers/shared.js。
import { spawnSync } from 'node:child_process'
import path from 'node:path'

export const REPO_ROOT_CACHE = new Map()

/**
 * 解析目录对应的 Git 仓库根目录（非 Git 仓库退回 cwd）。
 */
export function resolveRepoRoot(cwd) {
  const base = cwd || process.cwd()
  const cached = REPO_ROOT_CACHE.get(base)
  if (cached !== undefined) return cached
  try {
    const r = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: base,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      shell: false,
    })
    const top = r.status === 0 ? String(r.stdout || '').trim() : ''
    if (top) {
      if (REPO_ROOT_CACHE.size > 64) REPO_ROOT_CACHE.clear()
      REPO_ROOT_CACHE.set(base, top)
      return top
    }
  } catch {
    /* 可吞：git 不可用：退回原目录 */
  }
  return base
}

/**
 * 派发目录是否落在卡片项目根之内（含项目根本身）。
 */
export function dispatchDirInsideProject(cardProjectRoot, dispatchDir) {
  if (!cardProjectRoot || !dispatchDir) return false
  const root = path.resolve(cardProjectRoot)
  const dir = path.resolve(dispatchDir)
  const rel = path.relative(root, dir)
  if (rel === '') return true
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}
