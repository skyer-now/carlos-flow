// secret-write.js —— 写判定用的凭据口径（三版相同代码）
//
// 规范：
//   isSecretForWrite(p) = (isSecretBearingPath(p) || judgeIsCredential(p)) && !isEnvTemplate(p)
//   - judgeIsCredential(p): 包装 judge/paths.js 现有 isCredential(segs, base)
//   - isEnvTemplate(p): 文件名为 .env.example / .env.sample / .env.template / .env.dist
//
// 依赖说明：
//   本模块单向依赖 ./secret-paths.js 与 ./judge/paths.js，无循环依赖。
//   只用于「能不能写」的拦截判断，不改任何只读快照/审计分类。

import path from 'node:path'
import { isSecretBearingPath } from './secret-paths.js'
import { isCredential } from './judge/paths.js'

export { isSecretBearingPath }

export function isEnvTemplate(p) {
  if (typeof p !== 'string' || !p.trim()) return false
  const base = path.basename(p.trim().replace(/\\/g, '/')).toLowerCase()
  return base === '.env.example' || base === '.env.sample' || base === '.env.template' || base === '.env.dist'
}

export function judgeIsCredential(p) {
  if (typeof p !== 'string' || !p.trim()) return false
  const norm = p.trim().replace(/\\/g, '/').toLowerCase()
  const segs = norm.split('/').filter(Boolean)
  const base = segs.length ? segs[segs.length - 1] : ''
  return isCredential(segs, base)
}

export function isSecretForWrite(p) {
  if (typeof p !== 'string' || !p.trim()) return false
  if (isEnvTemplate(p)) return false
  return isSecretBearingPath(p) || judgeIsCredential(p)
}
