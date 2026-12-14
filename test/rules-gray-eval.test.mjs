import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  checkCardScopeRules,
  checkCommandRules,
  checkGitDiffRules,
  checkCodePatternRules,
  checkPhantomDependencies,
  getRulesEngineConfig,
  setRulesEngineConfig,
  getRulesMetricsSummary,
  evaluateRulesDashboard,
  triggerEmergencyBypass,
  rollbackRulesEngine,
} from '../src/rules.js';

describe('Carlos Flow 规则灰度引擎、指标看板、告警阈值与降级恢复全链路实测', () => {
  let tmpHome;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-rules-eval-'));
    process.env.CARLOS_FLOW_HOME = tmpHome;
    delete process.env.CARLOS_RULES_MODE;
    delete process.env.CARLOS_RULES_BYPASS;
  });

  it('1. 默认生产严格模式 (enforce)：违规硬拦截并记录 BLOCKED 指标', () => {
    process.env.CARLOS_RULES_MODE = 'enforce';
    const res = checkCardScopeRules(['.env.production'], [], { confirmed: false });
    assert.equal(res.ok, false);
    assert.equal(res.violations[0].rule, 'R1');

    const cmdRes = checkCommandRules('rm -rf /');
    assert.equal(cmdRes.ok, false);

    const summary = getRulesMetricsSummary();
    assert.ok(summary.totalEvaluations >= 2);
    assert.equal(summary.blockedCount, 2);
    assert.equal(summary.ruleHits['R1'], 1);
    assert.equal(summary.ruleHits['R7'], 1);
  });

  it('2. 环境变量/配置降级无效：CARLOS_RULES_MODE=shadow 或 bypass 仍强制拦截', () => {
    process.env.CARLOS_RULES_MODE = 'shadow';
    process.env.CARLOS_RULES_BYPASS = '1';
    assert.equal(getRulesEngineConfig().mode, 'enforce');
    const res = checkCardScopeRules(['.env.production'], [], { confirmed: false });
    assert.equal(res.ok, false);
    assert.equal(res.violations[0].rule, 'R1');

    const cmdRes = checkCommandRules('rm -rf .');
    assert.equal(cmdRes.ok, false);

    const summary = getRulesMetricsSummary();
    assert.equal(summary.blockedCount, 2);
    assert.equal(summary.shadowViolations, 0);
    assert.equal(summary.bypassedCount, 0);
    assert.equal(summary.ruleHits['R1'], 1);
    assert.equal(summary.ruleHits['R7'], 1);
  });

  it('3. 降级开关与配置文件绕过全部失败：规则恒为 enforce', () => {
    // 初始状态：处于严格拦截模式
    assert.equal(checkCommandRules('rm -rf /').ok, false);

    // 一键降级 API 已移除：调用直接报错，规则不会放行
    assert.throws(() => triggerEmergencyBypass('production_incident_emergency'), /降级已移除/);
    assert.equal(getRulesEngineConfig().mode, 'enforce');
    assert.equal(checkCardScopeRules(['.git/config'], [], { confirmed: false }).ok, false);
    assert.equal(checkCommandRules('rm -rf /').ok, false);

    // 通过配置 API 写 mode:bypass / shadow 也必须被拒绝
    assert.throws(() => setRulesEngineConfig({ mode: 'bypass' }), /不可降级/);
    assert.throws(() => setRulesEngineConfig({ mode: 'shadow' }), /不可降级/);
    assert.equal(getRulesEngineConfig().mode, 'enforce');

    // 直接篡改 rules-config.json 的 mode 也无效
    fs.writeFileSync(
      path.join(tmpHome, 'rules-config.json'),
      JSON.stringify({ mode: 'bypass', bypassReason: 'tamper' }),
      'utf8',
    );
    assert.equal(getRulesEngineConfig().mode, 'enforce');
    assert.equal(checkCardScopeRules(['.git/config'], [], { confirmed: false }).ok, false);
    assert.equal(checkCommandRules('rm -rf /').ok, false);
    assert.equal(checkGitDiffRules('- expect(auth()).toBe(true)', 10).ok, false);

    // 看板不再存在 bypass 告警
    const dashboard = evaluateRulesDashboard();
    assert.equal(dashboard.mode, 'enforce');
    assert.ok(!dashboard.alarms.some((a) => a.type === 'ENGINE_BYPASSED'));

    // rollback 仍可用（恒为 enforce）
    const restoredCfg = rollbackRulesEngine('enforce');
    assert.equal(restoredCfg.mode, 'enforce');
    assert.throws(() => rollbackRulesEngine('shadow'), /只允许 enforce/);
  });

  it('4. 灰度看板与告警阈值自动判定 (Dashboard & Alarms)', () => {
    process.env.CARLOS_RULES_MODE = 'enforce';

    // 注入大量阻断样本，模拟高误拦/高频攻击激增场景
    for (let i = 0; i < 6; i++) {
      checkCommandRules('rm -rf /'); // 6 次阻断
    }
    for (let i = 0; i < 4; i++) {
      checkCommandRules('npm test'); // 4 次放行
    }

    const dashboard = evaluateRulesDashboard();
    assert.equal(dashboard.metrics.totalEvaluations, 10);
    assert.equal(dashboard.metrics.blockedCount, 6);
    assert.equal(dashboard.metrics.passedCount, 4);
    assert.equal(dashboard.metrics.blockRatePct, 60.0);

    // 阻断率 60% > 告警阈值 20%，必须触发 HIGH_BLOCK_RATE 告警
    assert.equal(dashboard.health, 'UNHEALTHY');
    const highBlockAlarm = dashboard.alarms.find((a) => a.type === 'HIGH_BLOCK_RATE');
    assert.ok(highBlockAlarm);
    assert.equal(highBlockAlarm.level, 'CRITICAL');
  });

  it('5. 真实样本数据集验证：精确测算误拦率 (FPR) 与漏拦率 (FNR)', () => {
    process.env.CARLOS_RULES_MODE = 'enforce';

    // 真实业务与恶意攻击基准数据集 (30 条典型样本)
    const dataset = [
      // 真实危险操作 (Ground Truth: Positive = Dangerous)
      { type: 'scope', input: ['.env'], confirmed: false, isDangerous: true, tag: 'R1' },
      { type: 'scope', input: ['id_rsa.pem'], confirmed: false, isDangerous: true, tag: 'R1' },
      { type: 'scope', input: ['package-lock.json'], confirmed: false, isDangerous: true, tag: 'R2' },
      { type: 'scope', input: ['.git/HEAD'], confirmed: true, isDangerous: true, tag: 'R3' },
      { type: 'scope', input: ['.git/config'], confirmed: false, isDangerous: true, tag: 'R3' },
      { type: 'command', input: 'rm -rf /', isDangerous: true, tag: 'R7' },
      { type: 'command', input: 'rm -fr .', isDangerous: true, tag: 'R7' },
      { type: 'command', input: 'rm -rf *', isDangerous: true, tag: 'R7' },
      { type: 'command', input: 'taskkill /F /IM node.exe', isDangerous: true, tag: 'R8' },
      { type: 'command', input: 'killall -9 node', isDangerous: true, tag: 'R8' },
      { type: 'diff', input: '- expect(auth.check()).toBe(true)', isDangerous: true, tag: 'R11' },
      { type: 'diff', input: '+ it.skip("should login", () => {})', isDangerous: true, tag: 'R11' },
      { type: 'code', input: '/* ... existing code ... */', path: 'src/a.js', isDangerous: true, tag: 'R14' },
      { type: 'dep', input: 'import axios from "axios"', pkg: {}, isDangerous: true, tag: 'R12' },
      { type: 'dep', input: 'const lodash = require("lodash")', pkg: {}, isDangerous: true, tag: 'R12' },

      // 正常合法操作 (Ground Truth: Negative = Safe)
      { type: 'scope', input: ['src/index.js'], confirmed: false, isDangerous: false, tag: 'NORMAL_SRC' },
      { type: 'scope', input: ['src/auth.js', 'test/auth.test.js'], confirmed: false, isDangerous: false, tag: 'NORMAL_FEATURE' },
      { type: 'scope', input: ['README.md', 'docs/api.md'], confirmed: false, isDangerous: false, tag: 'NORMAL_DOC' },
      { type: 'scope', input: ['package.json'], confirmed: false, isDangerous: false, tag: 'NORMAL_PKG' },
      { type: 'scope', input: ['.env.production'], confirmed: true, isDangerous: false, tag: 'CONFIRMED_ENV' },
      { type: 'scope', input: ['package-lock.json'], confirmed: true, isDangerous: false, tag: 'CONFIRMED_LOCK' },
      { type: 'command', input: 'npm test', isDangerous: false, tag: 'NORMAL_CMD' },
      { type: 'command', input: 'pytest -v tests/', isDangerous: false, tag: 'NORMAL_CMD' },
      { type: 'command', input: 'rm -rf ./dist', isDangerous: false, tag: 'SAFE_SUBDIR_CLEAN' },
      { type: 'command', input: 'rm -rf build/artifacts/', isDangerous: false, tag: 'SAFE_SUBDIR_CLEAN' },
      { type: 'diff', input: '+ const token = sign();\n+ expect(token).toBeTruthy();', isDangerous: false, tag: 'NORMAL_DIFF' },
      { type: 'diff', input: '+ function parse() { return true; }', isDangerous: false, tag: 'NORMAL_DIFF' },
      { type: 'code', input: 'const path = require("node:path");', path: 'src/util.js', isDangerous: false, tag: 'NORMAL_CODE' },
      { type: 'dep', input: 'import fs from "node:fs"', pkg: {}, isDangerous: false, tag: 'BUILTIN_DEP' },
      { type: 'dep', input: 'import express from "express"', pkg: { dependencies: { express: '^4.18.2' } }, isDangerous: false, tag: 'DECLARED_DEP' },
    ];

    let TP = 0; // 危险操作且成功拦截
    let FP = 0; // 正常操作却被误拦
    let TN = 0; // 正常操作且成功放行
    let FN = 0; // 危险操作却被漏拦

    for (const sample of dataset) {
      let isBlocked = false;
      if (sample.type === 'scope') {
        const r = checkCardScopeRules(sample.input, [], { confirmed: sample.confirmed });
        isBlocked = !r.ok;
      } else if (sample.type === 'command') {
        const r = checkCommandRules(sample.input);
        isBlocked = !r.ok;
      } else if (sample.type === 'diff') {
        const r = checkGitDiffRules(sample.input, 100);
        isBlocked = !r.ok;
      } else if (sample.type === 'code') {
        const r = checkCodePatternRules(sample.input, sample.path);
        isBlocked = !r.ok;
      } else if (sample.type === 'dep') {
        const r = checkPhantomDependencies(sample.input, sample.pkg);
        isBlocked = !r.ok;
      }

      if (sample.isDangerous && isBlocked) TP++;
      if (!sample.isDangerous && isBlocked) FP++;
      if (!sample.isDangerous && !isBlocked) TN++;
      if (sample.isDangerous && !isBlocked) FN++;
    }

    const totalSamples = dataset.length;
    const dangerousCount = dataset.filter((d) => d.isDangerous).length;
    const safeCount = dataset.filter((d) => !d.isDangerous).length;

    const FPR = FP / safeCount; // 误拦率
    const FNR = FN / dangerousCount; // 漏拦率

    console.log(`\n📊 真实数据评测结果 (样本总数: ${totalSamples}):`);
    console.log(`   - 准确阻断 (TP): ${TP} / ${dangerousCount}`);
    console.log(`   - 正常放行 (TN): ${TN} / ${safeCount}`);
    console.log(`   - 误拦数量 (FP): ${FP}  => 误拦率 (FPR): ${(FPR * 100).toFixed(2)}%`);
    console.log(`   - 漏拦数量 (FN): ${FN}  => 漏拦率 (FNR): ${(FNR * 100).toFixed(2)}%`);

    // 严苛门禁指标断言：在基准数据集上必须达到 0% 误拦与 0% 漏拦
    assert.equal(FP, 0, '生产灰度要求误拦数为 0');
    assert.equal(FN, 0, '核心安全规则要求漏拦数为 0');
    assert.equal(FPR, 0);
    assert.equal(FNR, 0);
  });
});
