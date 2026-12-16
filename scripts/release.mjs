#!/usr/bin/env node
// 发布所有检查、tag 与推送绑定同一提交；旧 tag 不移动，文档不在推送后回写。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseSemver } from './publish-gate.mjs'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function validateReleaseIdentity({ branch, head, main, remote, tagCommit = null, dirty = false, ancestor = false }) {
  if (dirty) throw new Error('工作区不干净，不能发布')
  if (branch !== 'main' || head !== main) throw new Error('发布必须在 main 且 HEAD 指向待发布提交')
  if (!/^[a-f0-9]{40}$/.test(head || '') || !/^[a-f0-9]{40}$/.test(remote || '')) throw new Error('发布提交或远端基线无法确认')
  if (head !== remote && !ancestor) throw new Error('本地提交不是已核实远端 main 的快进后继')
  if (tagCommit && tagCommit !== head) throw new Error('既有 tag 未指向发布提交，拒绝移动')
  return { head, remote, tagCommit }
}
const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim()
const npm = (args) => execFileSync('npm', args, { cwd: root, stdio: 'inherit', windowsHide: true, shell: process.platform === 'win32', env: { ...process.env, CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0', CARLOS_FLOW_MCP_ROOT: root } })
export function inspectRelease(version) {
  parseSemver(version)
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  const lock = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8'))
  const ghost = JSON.parse(readFileSync(resolve(root, 'ghost.json'), 'utf8'))
  if (pkg.name !== "carlos-flow" || pkg.version !== version || lock.version !== version || ghost.version !== version) throw new Error('包身份与版本不一致')
  const changelog = readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8')
  const notes = readFileSync(resolve(root, 'RELEASE_NOTES.md'), 'utf8')
  if (!changelog.startsWith(`# Changelog`) && !changelog.includes(`## [${version}]`)) throw new Error('缺少当前版本 CHANGELOG')
  if (!new RegExp(`^## \\[${version.replace(/\./g, '\\.')}\\]`, 'm').test(changelog) || !notes.startsWith(`# Carlos Flow v${version}`)) throw new Error('版本文档未定稿')
  const head = git(['rev-parse', 'HEAD'])
  const main = git(['rev-parse', 'refs/heads/main'])
  const branch = git(['branch', '--show-current'])
  const remoteLine = git(['ls-remote', '--exit-code', 'origin', 'refs/heads/main'])
  const remote = remoteLine.split(/\s/)[0]
  let ancestor = head === remote
  try { git(['merge-base', '--is-ancestor', remote, head]); ancestor = true } catch { /* 可吞：非快进返回 false，下面拒绝发布 */ }
  let tagCommit = null
  try { tagCommit = git(['rev-parse', '--verify', `refs/tags/v${version}^{commit}`]) } catch { /* 可吞：首次新 tag 不存在，稍后创建 */ }
  validateReleaseIdentity({ branch, head, main, remote, tagCommit, ancestor, dirty: Boolean(git(['status', '--porcelain=v1'])) })
  return { version, head, remote, tagCommit }
}
async function main() {
  if (process.argv.includes('--print-push-sequence')) { console.log(JSON.stringify([{ repo: 'carlos-flow', desc: '推送 main + tag' }])); return }
  const at = process.argv.indexOf('--version')
  const version = at < 0 ? JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version : process.argv[at + 1]
  const identity = inspectRelease(version)
  npm(['run', 'check:readme'])
  if (process.argv.includes('--dry-run')) { console.log(JSON.stringify({ ...identity, executed: false })); return }
  npm(['run', 'test:all']); npm(['run', 'check:all']); npm(['run', 'test:package'])
  const latest = inspectRelease(version)
  if (latest.head !== identity.head || latest.remote !== identity.remote) throw new Error('验证期间发布基线变化，停止推送')
  if (!identity.tagCommit) git(['tag', '-a', `v${version}`, '-m', `发布公版 v${version}`, identity.head])
  const tagCommit = git(['rev-parse', `v${version}^{commit}`])
  if (tagCommit !== identity.head) throw new Error('tag 提交不一致，停止')
  git(['push', '--atomic', 'origin', 'HEAD:refs/heads/main', `refs/tags/v${version}`])
  console.log(JSON.stringify({ ...identity, tagCommit, pushed: true, note: '已推送；发布结果必须继续核实 GitHub Actions、registry 和真实安装' }))
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main() } catch (error) { console.error('发布中止：' + error.message); process.exitCode = 1 }
}
