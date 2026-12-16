// judge 测试必须在仓内运行，但并行进程只能清理自己创建的子目录。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const parent = path.join(repo, '.judge-test')
const owned = new Set()

export function createJudgeWorkspace() {
  fs.mkdirSync(parent, { recursive: true })
  const stat = fs.lstatSync(parent)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('judge 测试父目录不是可信普通目录')
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(parent), `run-${process.pid}-`))
  owned.add(dir)
  return dir
}

export function cleanupJudgeWorkspace(dir) {
  if (!owned.has(dir)) throw new Error('不得清理非本进程创建的 judge 测试目录')
  fs.rmSync(dir, { recursive: true, force: true })
  owned.delete(dir)
}

export const JUDGE_WORKSPACE = createJudgeWorkspace()
process.on('exit', () => {
  for (const dir of [...owned]) {
    try { cleanupJudgeWorkspace(dir) }
    catch (error) { console.error('judge 测试目录清理失败：' + error.message); process.exitCode = 1 }
  }
})
