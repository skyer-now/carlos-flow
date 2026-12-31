import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { privateDirectory, resolveIcaclsPath } from '../src/verify-output.js'

const ENV = 'CARLOS_FLOW_ICACLS_PATH'
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-icacls-'))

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
