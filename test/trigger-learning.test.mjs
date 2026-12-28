import './_isolate-home.mjs' // 必须是第一个 import：测试永不写真实 ~/.carlos-flow
// 学习与语气预检（v3.6.0 重写）
//
// v3.5.x 的这份测试断言“撤卡后同类句式被自愈静默”“PASS 后进入强化池”，与 2026-12-01 的
// FIX-2（含改动词不采信抑制）长期冲突且从未被任何脚本执行。v3.6.0 起学习只允许收紧：
//   · 抑制池不再参与放行；旧版学习文件首次加载时备份到 $CARLOS_FLOW_HOME/backups 后清空；
//   · 撤卡 / 免检 / PASS 只计数，不改变判定。
// 语气类断言改为看**引擎最终决策**（是否激活门禁），这才是产品要求；分级细节由评测集守护。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TEST_HOME } from './_isolate-home.mjs';
import { LearnedRulesManager, TriggerEngine } from '../src/trigger.js';

let n = 0;
const decide = (msg) => TriggerEngine.processUserMessage(msg, { sessionId: `learn-${process.pid}-${++n}` });

describe('学习只收紧 + 语气预检（v3.6.0）', () => {
  describe('1. 疑问 / 否定 / 复合名词不激活门禁', () => {
    for (const msg of [
      '为什么这里的重构会导致单测报错？',
      '怎么看待重写架构的方案？',
      '什么原因导致刚才修改失败了？',
      '先别改代码，我们先讨论一下方案',
      '只是讨论一下实现细节，不用动代码',
      '随便问问，别执行修改',
      '调研一下相关的开源实现',
      '看一下这个模块的方案设计',
      '参考下社区里的重构计划',
    ]) {
      it(`不激活：${msg}`, () => {
        const r = decide(msg);
        assert.equal(r.shouldTrigger, false, `${msg} → ${r.decision}/${r.score}`);
      });
    }
  });

  describe('2. 学习管理器：抑制池冻结、只计数', () => {
    it('负向信号不再写抑制规则，也不再让同类句式静默', () => {
      const msg = '帮我修复登录接口的空指针并提交';
      const before = decide(msg).decision;
      LearnedRulesManager.recordNegativeFeedback(msg, 'hard_negative');
      LearnedRulesManager.recordNegativeFeedback(msg, 'hard_negative');
      assert.equal(LearnedRulesManager.isSuppressed(msg), false);
      assert.equal(decide(msg).decision, before, '负反馈不得改变判定（放宽只能由用户确认）');
      const data = LearnedRulesManager.load();
      assert.equal(data.version, 2);
      assert.equal(data.signals.negative >= 2, true);
      assert.equal('suppressed_patterns' in data, false);
    });

    it('正向信号只计数', () => {
      LearnedRulesManager.recordPositiveFeedback('开始重构认证模块并补充单测');
      assert.equal(LearnedRulesManager.load().signals.positive >= 1, true);
    });

    it('旧版（v1）学习文件：首次加载时完整备份到 backups/ 后清空', () => {
      const file = path.join(TEST_HOME, 'learned-rules.json');
      const legacy = { version: 1, suppressed_patterns: ['直接更新最新的吧', '实施以下的任务'], boosted_patterns: ['x'], threshold_offset: 4, last_decay_ts: Date.now() };
      fs.writeFileSync(file, JSON.stringify(legacy));
      const data = LearnedRulesManager.load();
      assert.equal(data.version, 2);
      assert.equal(data.migrated.cleared.suppressed_patterns, 2);
      assert.equal(data.migrated.cleared.threshold_offset, 4);
      assert.ok(fs.existsSync(data.migrated.backup), '必须留下备份');
      assert.ok(data.migrated.backup.startsWith(path.join(TEST_HOME, 'backups')), '备份必须在 CARLOS_FLOW_HOME 内');
      assert.deepEqual(JSON.parse(fs.readFileSync(data.migrated.backup, 'utf8')), legacy, '备份内容与原文件一致');
      // 二次加载不再重复迁移
      const again = LearnedRulesManager.load();
      assert.equal(again.migrated.backup, data.migrated.backup);
      assert.equal(fs.readdirSync(path.join(TEST_HOME, 'backups')).filter((f) => f.startsWith('learned-rules.v1-')).length, 1);
    });

    it('引擎反馈学习只能收紧：负反馈占多数时阈值调整量不为正', () => {
      const engine = TriggerEngine.create(`learn-fb-${process.pid}`);
      for (let i = 0; i < 9; i++) engine.recordFeedback('negative');
      assert.ok(engine.getFeedbackThresholdAdjustment() <= 0);
      const r = engine.updateFeedbackWeights();
      assert.equal(r.applied, false);
      assert.equal(TriggerEngine.getConfig().feedbackThresholdOffset, 0, '不得自动写回放宽偏移');
    });
  });

  describe('3. 配置与学习状态原子写（3.24.5）', () => {
    const withRenameFault = (fn) => {
      const real = fs.renameSync;
      fs.renameSync = () => { throw Object.assign(new Error('模拟写入中断'), { code: 'EIO' }); };
      try { return fn(); } finally { fs.renameSync = real; }
    };

    it('学习规则保存失败时旧文件完整保留且不留临时文件', () => {
      const file = path.join(TEST_HOME, 'learned-rules.json');
      fs.mkdirSync(TEST_HOME, { recursive: true });
      const old = '{"version":2,"sentinel":"old-learned"}';
      fs.writeFileSync(file, old);
      const next = LearnedRulesManager.emptyV2();
      next.tighten_patterns = [{ pattern: '模拟新规则' }];
      withRenameFault(() => LearnedRulesManager.save(next));
      assert.equal(fs.readFileSync(file, 'utf8'), old, '保存失败不得覆盖旧学习规则');
      assert.deepEqual(fs.readdirSync(TEST_HOME).filter((n) => n.endsWith('.tmp')), []);
    });

    it('触发状态保存失败时旧状态完整保留且不留临时文件', () => {
      const engine = TriggerEngine.create();
      const file = path.join(TEST_HOME, 'trigger-state.json');
      const old = '{"sessionId":"default","sentinel":"old-state"}';
      fs.writeFileSync(file, old);
      withRenameFault(() => engine.triggerManager.state.save());
      assert.equal(fs.readFileSync(file, 'utf8'), old, '保存失败不得覆盖旧触发状态');
      assert.deepEqual(fs.readdirSync(TEST_HOME).filter((n) => n.endsWith('.tmp')), []);
    });

    it('配置保存失败时抛出错误且旧配置完整保留、不留临时文件', () => {
      const engine = TriggerEngine.create();
      const file = path.join(TEST_HOME, 'trigger-config.json');
      const old = '{"sentinel":"old-config"}';
      fs.writeFileSync(file, old);
      assert.throws(() => withRenameFault(() => engine.saveConfig()), /模拟写入中断/);
      assert.equal(fs.readFileSync(file, 'utf8'), old, '保存失败不得覆盖旧配置');
      assert.deepEqual(fs.readdirSync(TEST_HOME).filter((n) => n.endsWith('.tmp')), []);
    });
  });
});
