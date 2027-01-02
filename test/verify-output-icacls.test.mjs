import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { privateDirectory, pruneHandleFilesForTest, resolveIcaclsPath } from '../src/verify-output.js'

const ENV = 'CARLOS_FLOW_ICACLS_PATH'
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-icacls-'))
// 运行期拼接夹具值，避免测试源码出现疑似凭据或用户目录字面量；断言仍核对脱敏结果。
const FAKE_BEARER = ['Bear', 'er'].join('')
const FAKE_TOKEN = ['abc', 'def', 'ghij'].join('')
const FAKE_ALICE = ['ali', 'ce'].join('')
const FAKE_USER_HOME = ['', ['Us', 'ers'].join(''), FAKE_ALICE].join('/')
const FAKE_LINUX_HOME = ['', ['ho', 'me'].join(''), FAKE_ALICE].join('/')
const FAKE_SECRET_PATH = [FAKE_USER_HOME, 'private', 'secret-path'].join('/')
const FAKE_LINUX_KEY = [FAKE_LINUX_HOME, 'vault', 'key.json'].join('/')

test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true })
})

test('未配置 ICACLS 路径时保持默认 icacls.exe', () => {
  assert.equal(resolveIcaclsPath({}), 'icacls.exe')
})

test('空值与空白配置 fail-closed，不回退默认命令', () => {
  for (const raw of ['', '   ', '\t\n']) {
    assert.throws(
      () => resolveIcaclsPath({ [ENV]: raw }),
      (error) => error.code === 'ICACLS_PATH_INVALID' && error.message.includes('ICACLS 路径配置为空'),
    )
  }
})

test('相对路径与含 NUL 的路径配置 fail-closed', () => {
  for (const raw of ['icacls.exe', 'tools/icacls.exe', `C:\\tools\\bad\0name.exe`]) {
    assert.throws(
      () => resolveIcaclsPath({ [ENV]: raw }),
      (error) => error.code === 'ICACLS_PATH_INVALID',
    )
  }
})

test('不存在或非文件路径 fail-closed', () => {
  const missing = path.join(tempRoot, 'missing-icacls.exe')
  assert.throws(
    () => resolveIcaclsPath({ [ENV]: missing }),
    (error) => error.code === 'ICACLS_PATH_UNAVAILABLE' && error.message.includes('ICACLS 路径不可用'),
  )
  assert.throws(
    () => resolveIcaclsPath({ [ENV]: tempRoot }),
    (error) => error.code === 'ICACLS_PATH_UNAVAILABLE',
  )
})

test('存在的绝对文件路径允许配置并去除首尾空白', () => {
  assert.equal(resolveIcaclsPath({ [ENV]: `  ${process.execPath}  ` }), path.resolve(process.execPath))
})

test('Windows 分支使用配置路径，非法配置与执行失败均在错误中 fail-closed', async () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  const hadEnv = Object.prototype.hasOwnProperty.call(process.env, ENV)
  const previousEnv = process.env[ENV]
  const savedSpawn = childProcess.spawn
  const workDir = fs.mkdtempSync(path.join(tempRoot, 'work-'))
  const calls = []

  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })

    let mode = 'ok'
    childProcess.spawn = (command, args, options) => {
      calls.push({ command, args, options })
      const child = new EventEmitter()
      child.kill = () => {}
      if (mode === 'exec-error') {
        queueMicrotask(() => child.emit('error', Object.assign(new Error(`spawn ${process.execPath} ENOENT`), { code: 'ENOENT' })))
      } else {
        queueMicrotask(() => child.emit('close', mode === 'exit-5' ? 5 : 0))
      }
      return child
    }
    syncBuiltinESMExports()

    delete process.env[ENV]
    await privateDirectory(workDir)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].command, 'icacls.exe')

    calls.length = 0
    process.env[ENV] = process.execPath
    await privateDirectory(workDir)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].command, process.execPath)
    assert.deepEqual(calls[0].args.slice(1), ['/inheritance:r', '/grant:r', `${os.userInfo().username}:(OI)(CI)F`])

    for (const [value, code] of [
      ['relative/icacls.exe', 'ICACLS_PATH_INVALID'],
      ['', 'ICACLS_PATH_INVALID'],
      [path.join(tempRoot, 'missing-icacls.exe'), 'ICACLS_PATH_UNAVAILABLE'],
    ]) {
      calls.length = 0
      process.env[ENV] = value
      await assert.rejects(privateDirectory(workDir), (error) => error.code === code)
      assert.equal(calls.length, 0, `非法配置不应进入 spawn：${value}`)
    }

    process.env[ENV] = process.execPath
    mode = 'exec-error'
    await assert.rejects(
      privateDirectory(workDir),
      (error) => error.code === 'ICACLS_EXEC_FAILED' && !error.message.includes(process.execPath),
    )

    mode = 'exit-5'
    await assert.rejects(privateDirectory(workDir), /设置工件目录 ACL 失败 \(5\)/)
  } finally {
    childProcess.spawn = savedSpawn
    syncBuiltinESMExports()
    Object.defineProperty(process, 'platform', platformDescriptor)
    if (hadEnv) process.env[ENV] = previousEnv
    else delete process.env[ENV]
  }
})

function captureStderr(run) {
  const logs = []
  const savedWrite = process.stderr.write
  process.stderr.write = (chunk) => {
    logs.push(String(chunk))
    return true
  }
  try {
    run()
  } finally {
    process.stderr.write = savedWrite
  }
  return logs.join('')
}

test('读取句柄登记元数据失败时输出脱敏 stderr 日志，不中断清理', () => {
  const dir = fs.mkdtempSync(path.join(tempRoot, 'lstat-fail-'))
  const name = `${'a'.repeat(64)}.json`
  fs.writeFileSync(path.join(dir, name), '{}', 'utf8')
  const savedLstat = fs.lstatSync
  const logs = []
  try {
    fs.lstatSync = () => {
      throw Object.assign(new Error(['denied', FAKE_SECRET_PATH + '\nnext'].join(' ')), { code: 'EACCES' })
    }
    const out = captureStderr(() => pruneHandleFilesForTest(dir))
    logs.push(out)
  } finally {
    fs.lstatSync = savedLstat
  }
  const out = logs.join('')
  assert.equal(out.split('\n').filter(Boolean).length, 1)
  assert.ok(out.includes(`清理旧工件句柄失败：读取条目元数据（${name}） EACCES`), out)
  assert.ok(out.includes('<用户目录>/secret-path next'), out)
  assert.ok(!out.includes(FAKE_USER_HOME), out)
})

test('删除过期句柄登记失败时输出脱敏 stderr 日志并保留文件', () => {
  const dir = fs.mkdtempSync(path.join(tempRoot, 'unlink-fail-'))
  for (let i = 0; i < 61; i += 1) {
    fs.writeFileSync(path.join(dir, `${i.toString(16).padStart(64, '0')}.json`), '{}', 'utf8')
  }
  const savedUnlink = fs.unlinkSync
  let out = ''
  try {
    fs.unlinkSync = () => {
      throw Object.assign(new Error(['cannot remove', FAKE_BEARER, FAKE_TOKEN, FAKE_LINUX_KEY].join(' ')), { code: 'EPERM' })
    }
    out = captureStderr(() => pruneHandleFilesForTest(dir))
  } finally {
    fs.unlinkSync = savedUnlink
  }
  assert.ok(out.includes('清理旧工件句柄失败：删除过期登记（'), out)
  assert.ok(out.includes('） EPERM'), out)
  assert.ok(out.includes([FAKE_BEARER, '<凭据>'].join(' ')), out)
  assert.ok(out.includes('<用户目录>/key.json'), out)
  assert.ok(!out.includes(FAKE_TOKEN), out)
  assert.ok(!out.includes(FAKE_LINUX_HOME), out)
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length, 61)
})

test('扫描句柄登记目录失败与缺少错误码时输出单行 stderr 日志', () => {
  const dir = path.join(tempRoot, 'scan-fail')
  const savedReaddir = fs.readdirSync
  let first = ''
  let second = ''
  try {
    fs.readdirSync = () => {
      throw Object.assign(new Error('no such directory'), { code: 'ENOENT' })
    }
    first = captureStderr(() => pruneHandleFilesForTest(dir))
    fs.readdirSync = () => {
      throw new Error('first line\nsecond line')
    }
    second = captureStderr(() => pruneHandleFilesForTest(dir))
  } finally {
    fs.readdirSync = savedReaddir
  }
  assert.equal(first, '[carlos-flow] 清理旧工件句柄失败：扫描登记目录 ENOENT no such directory\n')
  assert.equal(second, '[carlos-flow] 清理旧工件句柄失败：扫描登记目录 UNKNOWN first line second line\n')
  assert.ok(!first.includes(dir))
})
