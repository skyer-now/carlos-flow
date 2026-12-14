// 仓库根与 dispatch 目录判定（从 shared.js 拆出，行为不变）。
import path from 'node:path'
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

function findProjectRoot(dir) {
  if (!dir) return undefined
  let cur = dir
  for (let i = 0; i < 10; i++) {
    const parent = path.dirname(cur)
    if (parent === cur) return undefined
    if (existsSync(path.join(cur, 'package.json'))) return cur
    cur = parent
  }
  return undefined
}

// ---- 路径基准统一 ----------------------------------------------------------
//
// scope 的校验基准必须与 `git diff --name-only` 的基准**完全一致**。
//
// 实测事实：git diff 即使在子目录里执行，输出的也是**仓库根相对路径**；
// 因此校验基准必须与 git 的仓库根一致。拿 process.cwd() 当基准是不行的：
// MCP server 是常驻进程，它的 cwd 是**启动时**的目录（可能是几个月前的旧仓库，
// 也可能只是用户随手打开终端的位置），于是出现「明明文件就在那，却报 scope
// 路径不存在」—— 使用者根本猜不到真实原因是「基准目录不对」。
//
// 口径：一律先求 git 仓库根；非 git 项目才退回调用方给的目录。
const REPO_ROOT_CACHE = new Map()
function resolveRepoRoot(cwd) {
  const base = cwd || process.cwd()
  // 缓存：本函数会 spawn 一次 git，而裁定链路上会被调用多次（scope 自查 / 越界判定）。
  // 只缓存**命中**结果；未命中不缓存 —— 目录可能稍后才变成 git 仓库（测试里就是如此）。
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

// 派发目录是否落在卡片项目根**之内**（含项目根本身）。
//
// 口径：路径比较用 path.relative（win32 下大小写不敏感、其它平台敏感），
// 与卡片路径键同一套平台语义 —— 同一个项目写成大小写不同的盘符/目录名
// 不应该被判成「另一个项目」。
function dispatchDirInsideProject(cardProjectRoot, dispatchDir) {
  if (!cardProjectRoot || !dispatchDir) return false
  const root = path.resolve(cardProjectRoot)
  const dir = path.resolve(dispatchDir)
  const rel = path.relative(root, dir)
  if (rel === '') return true
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

// 卡片文本字段（scope / acceptance / unknowns / assumptions）**保留原始元素类型**，
// 不做任何过滤/转换。
// 背景：早先用 asStringArray（String(x)）会把 null→「null」、{}→「[object Object]」，
// 垃圾串被当成合法验收标准；改成 asTextArray（filter 掉非字符串）虽然堵住了垃圾串，
// 但又让「[null, \"x\"]」静默变成合法的 [\"x\"] —— 严格口径根本没机会判定。
// 现在的做法：**两条入口都保留原样**，由 card.js 的必填校验统一判定
// （文本类数组必须每个元素都是非空字符串）。这样：
//   · 口径唯一，两条入口（结构化 / cardText）行为一致；
//   · 含无效元素的卡片被**明确拒绝**，而不是静默降级或静默过滤；
//   · 无效元素不会落盘、更不会进入 executor 的合同文本。

export { findProjectRoot, REPO_ROOT_CACHE, resolveRepoRoot, dispatchDirInsideProject }
