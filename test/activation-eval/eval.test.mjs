import '../_isolate-home.mjs' // 必须是第一个 import：测试永不写真实 ~/.carlos-flow
// 识别自动激活全量离线评测门禁（P1 升级版，v3.6.0）
//
// 门槛要求：
// - 单轮样本总量 >= 600
// - 多轮场景总量 >= 150
// - 召回率 (Recall) >= 0.85
// - 精确率 (Precision) >= 0.80
// - 多轮接续召回率 >= 0.80
// - 否定/讨论/代码块误触发率 <= 5%
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EXPANDED_SAMPLES, MULTI_TURN_SCENARIOS } from './samples-expanded.mjs';
import { extractTextFeatures, scoreIntentLinear } from '../../src/judge/text-features.js';

describe('P1 激活识别全量回归评测 (Expanded Activation Eval)', () => {
  it('单轮评测集 >= 600 条且达到准确率/召回率指标', () => {
    assert.ok(EXPANDED_SAMPLES.length >= 600, `单轮样本量应 >= 600，实际: ${EXPANDED_SAMPLES.length}`);

    let tp = 0, fp = 0, tn = 0, fn = 0;
    let negFp = 0, negTotal = 0;

    for (const s of EXPANDED_SAMPLES) {
      const feat = extractTextFeatures(s.text);
      const res = scoreIntentLinear(feat);
      const predicted = res.prob >= 0.35 ? 'T' : 'N'; // 决策线

      if (s.cat && (s.cat.includes('否定') || s.cat.includes('只读') || s.cat.includes('讨论'))) {
        negTotal++;
        if (predicted === 'T') negFp++;
      }

      if (s.expect === 'T' && predicted === 'T') tp++;
      else if (s.expect === 'T' && predicted === 'N') fn++;
      else if (s.expect === 'N' && predicted === 'T') fp++;
      else if (s.expect === 'N' && predicted === 'N') tn++;
    }

    const precision = tp / (tp + fp || 1);
    const recall = tp / (tp + fn || 1);
    const negFpRate = negTotal > 0 ? negFp / negTotal : 0;

    console.log(`[P1 单轮评测指标] 样本数: ${EXPANDED_SAMPLES.length}, TP: ${tp}, FP: ${fp}, TN: ${tn}, FN: ${fn}`);
    console.log(`[P1 单轮评测指标] 精确率: ${(precision * 100).toFixed(2)}% (门槛 >=80%), 召回率: ${(recall * 100).toFixed(2)}% (门槛 >=85%), 否定误触率: ${(negFpRate * 100).toFixed(2)}% (门槛 <=5%)`);

    assert.ok(recall >= 0.85, `召回率应 >= 0.85，实际: ${recall.toFixed(3)}`);
    assert.ok(precision >= 0.80, `精确率应 >= 0.80，实际: ${precision.toFixed(3)}`);
    assert.ok(negFpRate <= 0.05, `否定/只读误触率应 <= 0.05，实际: ${negFpRate.toFixed(3)}`);
  });

  it('多轮评测集 >= 150 组且多轮召回率 >= 80%', () => {
    assert.ok(MULTI_TURN_SCENARIOS.length >= 150, `多轮场景数应 >= 150，实际: ${MULTI_TURN_SCENARIOS.length}`);

    let tp = 0, fp = 0, tn = 0, fn = 0;
    for (const sc of MULTI_TURN_SCENARIOS) {
      const feat = extractTextFeatures(sc.text, sc.ctx, sc.proposal);
      const res = scoreIntentLinear(feat, sc.proposal);
      const predicted = res.prob >= 0.35 ? 'T' : 'N';

      if (sc.expect === 'T' && predicted === 'T') tp++;
      else if (sc.expect === 'T' && predicted === 'N') fn++;
      else if (sc.expect === 'N' && predicted === 'T') fp++;
      else if (sc.expect === 'N' && predicted === 'N') tn++;
    }

    const multiRecall = tp / (tp + fn || 1);
    const multiPrecision = tp / (tp + fp || 1);

    console.log(`[P1 多轮评测指标] 场景数: ${MULTI_TURN_SCENARIOS.length}, TP: ${tp}, FP: ${fp}, TN: ${tn}, FN: ${fn}`);
    console.log(`[P1 多轮评测指标] 多轮召回率: ${(multiRecall * 100).toFixed(2)}% (门槛 >=80%), 多轮精确率: ${(multiPrecision * 100).toFixed(2)}%`);

    assert.ok(multiRecall >= 0.80, `多轮召回率应 >= 0.80，实际: ${multiRecall.toFixed(3)}`);
  });
});
