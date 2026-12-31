import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { checkLicensePolicy, NOTICE_LICENSE_LABEL } from '../scripts/check-license.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const RIDER = ['Commons', 'Clause'].join(' ')
const FIXTURE_FILES = [
  'LICENSE', 'NOTICE', 'AI-USAGE-POLICY.md', 'package.json', 'package-lock.json', 'glama.json', 'smithery.yaml',
  'docs/MCP_REGISTRIES_GUIDE.md', '.cursor-plugin/plugin.json',
  'adapters/workbuddy/plugin/.codebuddy-plugin/plugin.json',
  'README.md', 'README.zh.md', 'README.en.md', 'README.ja.md', 'README.ru.md',
]

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-license-'))
  for (const relative of FIXTURE_FILES) {
    const dest = path.join(dir, ...relative.split('/'))
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(path.join(ROOT, ...relative.split('/')), dest)
  }
  return dir
}

function withFixture(mutate, fn) {
  const dir = makeFixture()
  try {
    if (mutate) mutate(dir)
    return fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function edit(file, from, to) {
  const before = fs.readFileSync(file, 'utf8')
  assert.ok(before.includes(from), `夹具缺少待替换片段：${file}`)
  fs.writeFileSync(file, before.replace(from, to))
}

test('当前仓库许可策略通过且返回固定指纹', () => {
  const result = checkLicensePolicy(ROOT)
  assert.equal(result.ok, true, result.errors.join('; '))
  assert.equal(result.licenseSha256, 'c56a598dd5f9966aa3fc3ca5724c4354b3b6cb837e504754a31fdf3f9d09eab6')
  assert.equal(result.allowedNoticeMentions, 1)
  assert.ok(result.scannedFiles >= FIXTURE_FILES.length)
})

test('NOTICE 必须逐字内嵌 LICENSE 全文', () => {
  withFixture((dir) => {
    const noticeFile = path.join(dir, 'NOTICE')
    edit(noticeFile, 'MIT + NO CLAUDE License (MITNC-1.0)', 'MIT + NO CLAUDE License (MITNC-1.1)')
  }, (dir) => {
    const result = checkLicensePolicy(dir)
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((item) => item.includes('NOTICE 必须逐字复现 LICENSE 全文')))
  })
})

test('LICENSE 拒绝被注入商业限制条款', () => {
  withFixture((dir) => {
    const file = path.join(dir, 'LICENSE')
    fs.appendFileSync(file, `\nThe ${RIDER} restriction applies.\n`)
  }, (dir) => {
    const result = checkLicensePolicy(dir)
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((item) => item.includes('LICENSE 正文包含被排除的商业限制条款')))
    assert.ok(result.errors.some((item) => item.includes('LICENSE 全文指纹不匹配')))
  })
})

test('NOTICE 声明必须排除商业限制条款且标明非 OSI', () => {
  withFixture((dir) => {
    const file = path.join(dir, 'NOTICE')
    edit(file, `the ${RIDER}`, 'any third-party rider')
  }, (dir) => {
    const result = checkLicensePolicy(dir)
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((item) => item.includes('NOTICE 缺少对商业限制条款的明文排除声明')))
  })
})

test('注册表与包元数据必须统一到 MITNC-1.0', () => {
  withFixture((dir) => {
    const file = path.join(dir, 'glama.json')
    edit(file, NOTICE_LICENSE_LABEL, 'MIT')
    const pkgFile = path.join(dir, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
    pkg.files = pkg.files.filter((item) => item !== 'NOTICE')
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n')
  }, (dir) => {
    const result = checkLicensePolicy(dir)
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((item) => item.includes('glama.json license 必须是')))
    assert.ok(result.errors.some((item) => item.includes('package.json files 缺少 NOTICE')))
  })
})

test('NOTICE 之外不得再次出现被排除的条款名称', () => {
  withFixture((dir) => {
    fs.appendFileSync(path.join(dir, 'README.md'), `\nLicense: MITNC-1.0 with ${RIDER}.\n`)
  }, (dir) => {
    const result = checkLicensePolicy(dir)
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((item) => item.includes('README.md 出现被排除的商业限制条款名称')))
  })
})

test('AI-USAGE-POLICY.md 必须存在、非空并登记在 package.json files', () => {
  withFixture((dir) => {
    fs.rmSync(path.join(dir, 'AI-USAGE-POLICY.md'))
  }, (dir) => {
    const result = checkLicensePolicy(dir)
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((item) => item.includes('AI-USAGE-POLICY.md 不可读')))
  })
  withFixture((dir) => {
    fs.writeFileSync(path.join(dir, 'AI-USAGE-POLICY.md'), '\n  \n')
  }, (dir) => {
    const result = checkLicensePolicy(dir)
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((item) => item.includes('AI-USAGE-POLICY.md 不得为空')))
  })
  withFixture((dir) => {
    const pkgFile = path.join(dir, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
    pkg.files = pkg.files.filter((item) => item !== 'AI-USAGE-POLICY.md')
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n')
  }, (dir) => {
    const result = checkLicensePolicy(dir)
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((item) => item.includes('package.json files 缺少 AI-USAGE-POLICY.md')))
  })
  withFixture((dir) => {
    fs.rmSync(path.join(dir, 'AI-USAGE-POLICY.md'))
  }, (dir) => {
    const badRun = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-license.mjs'), '--root', dir], {
      cwd: ROOT, encoding: 'utf8', windowsHide: true,
    })
    assert.notEqual(badRun.status, 0)
    assert.match(badRun.stdout + badRun.stderr, /AI-USAGE-POLICY\.md 不可读/)
  })
  withFixture((dir) => {
    const pkgFile = path.join(dir, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
    pkg.files = pkg.files.filter((item) => item !== 'AI-USAGE-POLICY.md')
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n')
  }, (dir) => {
    const badRun = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-license.mjs'), '--root', dir], {
      cwd: ROOT, encoding: 'utf8', windowsHide: true,
    })
    assert.notEqual(badRun.status, 0)
    assert.match(badRun.stdout + badRun.stderr, /package\.json files 缺少 AI-USAGE-POLICY\.md/)
  })
})

test('build:plugin 临时产物包含 AI-USAGE-POLICY.md 且握手版本与 package.json 一致', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-build-policy-'))
  try {
    const run = spawnSync(process.execPath, ['scripts/build-plugin.mjs', '--out', outDir], {
      cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 120000,
    })
    assert.equal(run.status, 0, run.stderr || run.stdout)
    assert.equal(fs.existsSync(path.join(outDir, 'AI-USAGE-POLICY.md')), true)
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
    const builtGhost = JSON.parse(fs.readFileSync(path.join(outDir, 'ghost.json'), 'utf8'))
    assert.equal(builtGhost.version, pkg.version)
    assert.match(run.stdout, new RegExp(`握手版本 ${pkg.version.replace(/\./g, '\\.')}`))
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test('CLI 在真实仓库通过，在损坏仓库返回非零', () => {
  const okRun = spawnSync(process.execPath, ['scripts/check-license.mjs', '--json'], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true,
  })
  assert.equal(okRun.status, 0, okRun.stderr)
  assert.equal(JSON.parse(okRun.stdout).ok, true)

  withFixture((dir) => {
    fs.rmSync(path.join(dir, 'NOTICE'))
  }, (dir) => {
    const badRun = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-license.mjs'), '--root', dir], {
      cwd: ROOT, encoding: 'utf8', windowsHide: true,
    })
    assert.equal(badRun.status, 1)
    assert.match(badRun.stderr, /NOTICE 不可读/)
  })
})
