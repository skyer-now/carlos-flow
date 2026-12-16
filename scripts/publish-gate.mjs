// 发布闸：查询异常拒绝发布，只有明确首次发布或版本严格递增才放行。
import { readFileSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

export function parseSemver(value) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(String(value))
  if (!match) throw new Error('版本号不符合 SemVer：' + value)
  const core = match.slice(1, 4).map(Number)
  if (core.some((part) => !Number.isSafeInteger(part))) throw new Error('版本数字超出安全范围')
  const pre = match[4] ? match[4].split('.') : []
  if (pre.some((part) => /^\d+$/.test(part) && part.length > 1 && part[0] === '0')) throw new Error('预发布数字不允许前导零')
  return { core, pre }
}
export function semverCompare(a, b) {
  const left = parseSemver(a), right = parseSemver(b)
  for (let i = 0; i < 3; i++) if (left.core[i] !== right.core[i]) return Math.sign(left.core[i] - right.core[i])
  if (!left.pre.length || !right.pre.length) return left.pre.length === right.pre.length ? 0 : left.pre.length ? -1 : 1
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    if (left.pre[i] === undefined) return -1
    if (right.pre[i] === undefined) return 1
    if (left.pre[i] === right.pre[i]) continue
    const ln = /^\d+$/.test(left.pre[i]), rn = /^\d+$/.test(right.pre[i])
    if (ln && rn) return BigInt(left.pre[i]) > BigInt(right.pre[i]) ? 1 : -1
    if (ln !== rn) return ln ? -1 : 1
    return left.pre[i] > right.pre[i] ? 1 : -1
  }
  return 0
}
export function decidePublish({ version, latest, count, registryState = 'present' }) {
  parseSemver(version)
  if (registryState === 'absent') return { publish: true, reason: 'registry 明确返回包不存在，允许首次发布' }
  if (registryState !== 'present' || !latest || !Number.isSafeInteger(count) || count < 1) {
    return { publish: false, error: true, reason: 'registry 状态无法确认，停止发布' }
  }
  const greater = semverCompare(version, latest) > 0
  return { publish: greater, reason: greater ? `版本 ${version} 高于 ${latest}，允许发布` : `版本 ${version} 不高于 ${latest}，不发布 npm` }
}
export function releasePaused() {
  const value = String(process.env.RELEASE_PAUSED || '').trim().toLowerCase()
  return Boolean(value && value !== '0' && value !== 'false')
}
export async function queryRegistry({ name = 'carlos-flow', fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(name)}`, { headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(20000) })
  if (res.status === 404) return { registryState: 'absent', latest: '', count: 0 }
  if (!res.ok) throw new Error('registry 查询失败：HTTP ' + res.status)
  const doc = await res.json()
  if (!doc.versions || !doc['dist-tags']?.latest) throw new Error('registry 响应缺少版本数据')
  const versions = Object.keys(doc.versions)
  const latest = doc['dist-tags'].latest
  if (!Object.hasOwn(doc.versions, latest)) throw new Error('registry latest 不在版本列表内')
  for (const value of versions) parseSemver(value)
  // latest 可能被手工改回旧版；按全部已发布版本的最高 SemVer 防止倒挂。
  const highest = versions.reduce((best, value) => semverCompare(value, best) > 0 ? value : best, latest)
  return { registryState: 'present', latest: highest, count: versions.length }
}
async function main() {
  const arg = (name) => { const at = process.argv.indexOf(name); return at < 0 ? null : process.argv[at + 1] }
  const version = arg('--version') || JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  let result
  if (releasePaused()) result = { publish: false, reason: '发布暂停开关已启用' }
  else {
    const supplied = arg('--latest') !== null || arg('--count') !== null
    const registry = supplied ? { latest: arg('--latest') || '', count: Number(arg('--count')), registryState: arg('--registry-state') || 'present' } : await queryRegistry()
    result = decidePublish({ version, ...registry })
  }
  console.log(JSON.stringify({ version, ...result }))
  if (result.error) throw new Error(result.reason)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `publish=${result.publish}\n`)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main() } catch (error) {
    console.error('发布闸未确认：' + error.message)
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'publish=false\n')
    process.exitCode = 1
  }
}
