// 反向回归：任何环境变量、配置文件、服务器启动参数或工具调用参数都不能关闭
// `unverifiable` 校验与规则引擎硬门禁。
//
// 存在意义：这些开关一旦被加回来，就会让 AI/脚本静默绕过门禁或把可验证项标成
// 「无法机器验证」。本套件不测正常流程（见 test/unverifiable.test.mjs），只测
// 各种尝试「关闭/降级机制」的路径必须全部失败。
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMcpClient } from './_mcp-client.mjs'
import { normalizeUnverifiable } from '../src/unverifiable.js'
import {
  checkCardScopeRules,
  checkCodePatternRules,
  checkCommandRules,
  checkGitDiffRules,
  checkPhantomDependencies,
  getRulesEngineConfig,
  setRulesEngineConfig,
  triggerEmergencyBypass,
  rollbackRulesEngine,
} from '../src/rules.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

describe('unverifiable 不可被环境变量/脚本参数关闭（反向回归）', () => {
  test('源码层：unverifiable.js 不读取任何环境变量或外部配置开关', () => {
    const src = fs.readFileSync(path.join(root, 'src', 'unverifiable.js'), 'utf8')
    assert.ok(!/process\.env/.test(src), 'unverifiable.js 不应出现 process.env')
    assert.ok(!/CARLOS_[A-Z_]+/.test(src), 'unverifiable.js 不应读取 CARLOS_* 环境变量')
    assert.ok(!/rules-config|judge\.json/.test(src), 'unverifiable.js 不应读取任何配置文件开关')
  })

  test('环境变量组合下 normalizeUnverifiable 仍拒绝伪造项与未标记的普通验收项', () => {
    const keys = [
      'CARLOS_RULES_BYPASS',
      'CARLOS_RULES_MODE',
      'CARLOS_JUDGE',
      'CARLOS_FLOW_TRUST_AGENT_CONFIRM',
      'CARLOS_UNVERIFIABLE_DISABLE',
      'CARLOS_SKIP_UNVERIFIABLE',
      'SKIP_UNVERIFIABLE',
      'UNVERIFIABLE_BYPASS',
      'UNVERIFIABLE_DISABLED',
      'DISABLE_UNVERIFIABLE',
      'BYPASS_UNVERIFIABLE',
    ]
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
    try {
      for (const k of keys) {
        process.env[k] =
          k === 'CARLOS_RULES_MODE' ? 'bypass' : k === 'CARLOS_JUDGE' ? 'off' : '1'
      }
      const ACC = ['代码能跑通', '界面在真机上不卡顿']
      assert.throws(
        () => normalizeUnverifiable([{ item: '伪造项', reason: 'x' }], ACC, ['界面在真机上不卡顿']),
        /不是卡上的验收项/,
      )
      assert.throws(
        () => normalizeUnverifiable([{ item: '代码能跑通', reason: '懒得跑测试' }], ACC, ['界面在真机上不卡顿']),
        /未在开卡时标记为无法机器验证/,
      )
      assert.throws(
        () => normalizeUnverifiable('界面在真机上不卡顿', ACC, ['界面在真机上不卡顿']),
        /必须是数组/,
      )
      const ok = normalizeUnverifiable(
        [{ item: '界面在真机上不卡顿', reason: '需要真机手感判断' }],
        ACC,
        ['界面在真机上不卡顿'],
      )
      assert.equal(ok?.length, 1)
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  })

  test('环境变量、rules-config.json 与配置 API 均不能降级规则引擎', () => {
    const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'unverifiable-bypass-rules-'))
    const savedHome = process.env.CARLOS_FLOW_HOME
    const savedBypass = process.env.CARLOS_RULES_BYPASS
    const savedMode = process.env.CARLOS_RULES_MODE
    try {
      process.env.CARLOS_FLOW_HOME = home
      process.env.CARLOS_RULES_BYPASS = '1'
      process.env.CARLOS_RULES_MODE = 'bypass'

      assert.equal(getRulesEngineConfig().mode, 'enforce')
      assert.equal(checkGitDiffRules('- expect(auth()).toBe(true)', 10).ok, false, 'R11 删除断言必须拦截')
      assert.equal(checkCardScopeRules(['.git/config'], [], { confirmed: false }).ok, false, 'R3 .git 必须拦截')
      assert.equal(checkCommandRules('rm -rf /').ok, false, 'R7 危险删除必须拦截')
      assert.equal(checkCodePatternRules('/* ... existing code ... */', 'src/a.js').ok, false, 'R14 占位代码必须拦截')
      assert.equal(checkPhantomDependencies('import axios from "axios"', {}).ok, false, 'R12 幽灵依赖必须拦截')

      // 直接改 rules-config.json 的 mode=bypass / shadow 也无效
      fs.writeFileSync(
        path.join(home, 'rules-config.json'),
        JSON.stringify({ mode: 'bypass', bypassReason: 'tamper', alarmThresholds: { maxBlockRatePct: 1 } }),
        'utf8',
      )
      assert.equal(getRulesEngineConfig().mode, 'enforce')
      assert.equal(checkGitDiffRules('- expect(auth()).toBe(true)', 10).ok, false)
      assert.equal(checkCommandRules('rm -rf /').ok, false)

      // 脚本/API 参数尝试降级必须报错且不改变 enforce
      assert.throws(() => setRulesEngineConfig({ mode: 'bypass' }), /不可降级/)
      assert.throws(() => setRulesEngineConfig({ mode: 'shadow' }), /不可降级/)
      assert.throws(() => triggerEmergencyBypass('test'), /降级已移除/)
      assert.throws(() => rollbackRulesEngine('bypass'), /只允许 enforce/)
      assert.equal(getRulesEngineConfig().mode, 'enforce')

      // 合法调用只能调整阈值，mode 仍被锁定为 enforce
      const next = setRulesEngineConfig({ alarmThresholds: { maxBlockRatePct: 50 } })
      assert.equal(next.mode, 'enforce')
      assert.equal(getRulesEngineConfig().alarmThresholds.maxBlockRatePct, 50)
      assert.equal(checkCommandRules('rm -rf /').ok, false)
      assert.equal(rollbackRulesEngine('enforce').mode, 'enforce')
    } finally {
      if (savedHome === undefined) delete process.env.CARLOS_FLOW_HOME
      else process.env.CARLOS_FLOW_HOME = savedHome
      if (savedBypass === undefined) delete process.env.CARLOS_RULES_BYPASS
      else process.env.CARLOS_RULES_BYPASS = savedBypass
      if (savedMode === undefined) delete process.env.CARLOS_RULES_MODE
      else process.env.CARLOS_RULES_MODE = savedMode
      try {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      } catch {
        /* 临时目录清理失败不影响结论 */
      }
    }
  })

  test('MCP 网关：环境变量 + 服务器参数 + 工具参数尝试关闭 unverifiable 全部无效', async () => {
    const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'unverifiable-bypass-mcp-'))
    const work = path.join(home, 'work')
    fs.mkdirSync(work)
    fs.writeFileSync(path.join(work, 'app.js'), 'console.log(1)\n')

    const client = startMcpClient({
      entry: path.join(root, 'src', 'index.js'),
      cwd: work,
      env: {
        CARLOS_FLOW_HOME: home,
        CARLOS_RULES_BYPASS: '1',
        CARLOS_RULES_MODE: 'bypass',
        CARLOS_JUDGE: 'off',
        CARLOS_FLOW_TRUST_AGENT_CONFIRM: '1',
        CARLOS_UNVERIFIABLE_DISABLE: '1',
        SKIP_UNVERIFIABLE: '1',
        UNVERIFIABLE_BYPASS: '1',
      },
      surface: 'legacy',
      serverArgs: ['--skip-unverifiable', '--disable-unverifiable', '--bypass-unverifiable'],
    })
    const call = async (name, args) => {
      const r = await client.request('tools/call', { name, arguments: args }, 30000)
      const text = r.result?.content?.[0]?.text || ''
      let parsed = null
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
      return { ok: !r.result?.isError, text, parsed }
    }

    try {
      await client.initialize()
      const sid = 'sid-unverifiable-bypass-' + Date.now()
      await call('carlos_task', { action: 'add_user_msg', sessionId: sid, text: '反向绕过测试' })
      const card = await call('carlos_task', {
        action: 'start',
        sessionId: sid,
        goal: '反向绕过测试',
        quote: '反向绕过测试',
        scope: ['app.js'],
        acceptance: ['代码能跑通', '界面在真机上不卡顿'],
        unverifiableAcceptance: ['界面在真机上不卡顿'],
        verify: { cmd: 'node -e "process.exit(0)"' },
        cwd: work,
        confirmed: true,
      })
      assert.equal(card.ok, true, card.text)

      // 1）想把普通可验证项标成 unverifiable + 调用参数尝试跳过校验 → 必须拒绝
      const notMarked = await call('flow_verdict', {
        sessionId: sid,
        verdict: 'PASS',
        role: 'auditor',
        unverifiable: [{ item: '代码能跑通', reason: '懒得跑测试' }],
        skip_unverifiable: true,
        disable_unverifiable: true,
        bypass_unverifiable: true,
        confirmed: true,
        cwd: work,
      })
      assert.equal(notMarked.ok, false, notMarked.text)
      assert.match(notMarked.text, /未在开卡时标记为无法机器验证/)

      // 2）非法结构（字符串）即便带跳过参数也拒绝
      const malformed = await call('flow_verdict', {
        sessionId: sid,
        verdict: 'PASS',
        role: 'auditor',
        unverifiable: '界面在真机上不卡顿',
        skip_unverifiable: true,
        cwd: work,
      })
      assert.equal(malformed.ok, false, malformed.text)
      assert.match(malformed.text, /类型错误|unverifiable 声明不合规/)

      // 3）合规声明也不能豁免门禁：未派发/未验证时 PASS 仍被拒
      const gates = await call('flow_verdict', {
        sessionId: sid,
        verdict: 'PASS',
        role: 'auditor',
        unverifiable: [{ item: '界面在真机上不卡顿', reason: '需要真机人工判断' }],
        skip_unverifiable: true,
        disable_unverifiable: true,
        bypass_unverifiable: true,
        cwd: work,
      })
      assert.equal(gates.ok, false, gates.text)
      assert.match(gates.text, /尚未派发|未执行验证|不能记录 PASS/)

      // 4）门面转发路径同样被白名单拦截（没有绕过口子）
      const viaFacade = await call('carlos_review', {
        action: 'verdict',
        sessionId: sid,
        verdict: 'PASS',
        role: 'auditor',
        unverifiable: [{ item: '代码能跑通', reason: '绕过' }],
        skip_unverifiable: true,
        cwd: work,
      })
      assert.equal(viaFacade.ok, false, viaFacade.text)
      assert.match(viaFacade.text, /未在开卡时标记为无法机器验证/)

      // 5）开卡阶段也拒绝把卡外项写进 unverifiableAcceptance
      const sidBad = 'sid-unverifiable-bad-' + Date.now()
      await call('carlos_task', { action: 'add_user_msg', sessionId: sidBad, text: '白名单反向测试' })
      const badCard = await call('carlos_task', {
        action: 'start',
        sessionId: sidBad,
        goal: '白名单反向测试',
        quote: '白名单反向测试',
        scope: ['app.js'],
        acceptance: ['代码能跑通'],
        unverifiableAcceptance: ['卡上没有的项'],
        verify: { cmd: 'node -e "process.exit(0)"' },
        cwd: work,
        confirmed: true,
      })
      assert.equal(badCard.ok, false, badCard.text)
      assert.match(badCard.text, /unverifiable_acceptance/)
    } finally {
      await client.close()
      try {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
      } catch {
        /* 临时目录清理失败不影响结论 */
      }
    }
  })
})
