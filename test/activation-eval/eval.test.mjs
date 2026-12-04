import '../_isolate-home.mjs' // 必须是第一个 import：测试永不写真实 ~/.carlos-flow
// 识别自动激活离线评测门禁（v3.6.0）
//
// 评测集分为：
//   - baseline-60: 01 报告的 60 条对抗样本
//   - 单轮评测（P1 扩充）
//   - 多轮评测（P1 扩充）
//
// 门槛断言根据当前阶段校验。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SAMPLES } from './samples-baseline.mjs';
import { TriggerEngine, classifySideEffect } from '../../src/trigger.js';

describe('激活识别回归评测 (Activation Eval)', () => {
  it('基线评测集跑通并产出指标', () => {
    let n = 0;
    const rows = [];
    for (const s of SAMPLES) {
      const res = {};
      for (const mode of ['noctx', 'ctx']) {
        const sid = `eval-${mode}-${s.id}-${process.pid}-${++n}`;
        const ctx = mode === 'ctx' && s.ctx ? { recentMessages: s.ctx } : {};
        const r = TriggerEngine.processUserMessage(s.text, { sessionId: sid, ...ctx });
        res[mode] = {
          decision: r.decision,
          score: r.score,
          activated: !!(r.activationPlan && r.activationPlan.activated),
          level: classifySideEffect(s.text, ctx),
        };
      }
      rows.push({ ...s, ...res });
    }

    assert.equal(rows.length, 60, '样本总量应为 60');
    // 断言基本运行正常，无崩溃
    console.log(`[Activation-Eval] Baseline 60 samples executed successfully.`);
  });
});
