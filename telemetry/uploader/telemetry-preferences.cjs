'use strict'

// 用户偏好独立于上传游标；所有偏好/状态写入共用短锁，旧进程只能按 generation + revision 合并。
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const PREFERENCES_FILE = 'telemetry-preferences.json'

function readPreferences(home) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(home, PREFERENCES_FILE), 'utf8'))
    if (typeof value.disabled !== 'boolean' || typeof value.scheduleDisabled !== 'boolean' || !Number.isSafeInteger(value.generation) || value.generation < 0) throw new Error('invalid preferences')
    return value
  } catch (e) {
    if (e.code === 'ENOENT') return { disabled: false, scheduleDisabled: false, generation: 0 }
    throw new Error('遥测偏好不可读，已拒绝启动')
  }
}

function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, file)
  } finally {
    try { fs.unlinkSync(tmp) } catch (e) { if (e.code !== 'ENOENT') throw e }
  }
}

function withPreferenceLock(home, fn) {
  fs.mkdirSync(home, { recursive: true })
  const lock = path.join(home, '.telemetry-preferences.lock')
  let fd
  try { fd = fs.openSync(lock, 'wx', 0o600) }
  catch { throw new Error('遥测偏好忙或锁未释放；本次未执行，请稍后重试') }
  // 只持锁读取/原子写 JSON、EOF 元数据及同步发起请求；不持锁 await 网络或调用系统调度。
  // 不按时间抢锁，避免旧持锁者被回收后继续写；崩溃遗留锁需用户确认后移除。
  try { return fn() }
  finally { fs.closeSync(fd); fs.unlinkSync(lock) }
}

function updatePreferences(home, patch, { stateFile, baseline } = {}) {
  return withPreferenceLock(home, () => {
    const current = readPreferences(home)
    const next = { ...current, ...patch, generation: current.generation + 1 }
    if (baseline || (patch.disabled === true && stateFile)) {
      if (!stateFile) throw new Error('缺少上传状态路径')
      let state = {}
      try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch (e) { if (e.code !== 'ENOENT' && patch.disabled !== true) throw new Error('上传状态不可读') }
      const stamp = { preference_generation: next.generation, revision: (state?.revision || 0) + 1 }
      // 禁用只保留最小标记，清掉 pending/游标等遥测状态，原 audit 不动。
      // 启用前建立 EOF 基线；关闭期历史审计保留但永不补报。
      atomicJson(stateFile, patch.disabled === true ? { disabled: true, ...stamp } : {
        install_id: state.install_id, version: state.version, cursors: baseline(), ...stamp,
        pending_counters: {}, pending_days: [], reported_days: [], failures: 0, next_attempt_at: 0 })
    }
    atomicJson(path.join(home, PREFERENCES_FILE), next)
    return next
  })
}

function persistEnvironmentOptOut(home, env, { dryRun = false } = {}) {
  if (String(env.CARLOS_FLOW_TELEMETRY || '').trim() !== '0' && env.DO_NOT_TRACK !== '1') return readPreferences(home)
  const current = readPreferences(home)
  if (dryRun) return { ...current, disabled: true }
  return current.disabled ? current : updatePreferences(home, { disabled: true })
}

function startUploadRequest(home, generation, start) {
  return withPreferenceLock(home, () => {
    const prefs = readPreferences(home)
    if (prefs.disabled || prefs.generation !== generation) return null
    // 与 disable 同锁：最后检查与 fetch 同步发起不可分割，返回 promise 即释放。
    // 已发出的请求无法撤回；成功禁用后不允许再发起，回包也不能回写旧状态。
    return start()
  })
}

function commitUploadState(home, file, generation, revision, next) {
  return withPreferenceLock(home, () => {
    const prefs = readPreferences(home)
    if (prefs.disabled || prefs.generation !== generation) return null
    let current = {}
    try { current = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { if (e.code !== 'ENOENT') throw new Error('上传状态不可读') }
    if ((current.revision || 0) !== revision) return null
    const value = { ...next, preference_generation: generation, revision: revision + 1 }
    atomicJson(file, value)
    return value
  })
}

module.exports = { PREFERENCES_FILE, readPreferences, updatePreferences, persistEnvironmentOptOut, startUploadRequest, commitUploadState }
