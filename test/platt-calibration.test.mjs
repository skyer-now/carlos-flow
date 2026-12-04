import './_isolate-home.mjs'
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PlattCalibrator, NagDisturbanceTracker } from '../src/judge/platt-calibration.js';

describe('P3 Platt校准与打扰频率统计测试', () => {
  it('Platt 校准器能够收敛并正确标定概率', () => {
    const calibrator = new PlattCalibrator();
    const dataset = [
      { logit: -2.5, label: 0 },
      { logit: -1.8, label: 0 },
      { logit: -0.5, label: 0 },
      { logit: 1.2, label: 1 },
      { logit: 2.5, label: 1 },
      { logit: 3.0, label: 1 },
    ];
    calibrator.fit(dataset);
    assert.ok(calibrator.predictProb(-2.0) < 0.2);
    assert.ok(calibrator.predictProb(2.5) > 0.8);
  });

  it('打扰频率统计器准确计算每 100 轮打扰数与确认数', () => {
    const tracker = new NagDisturbanceTracker();
    for (let i = 0; i < 95; i++) tracker.recordTurn({ hadNag: false });
    for (let i = 0; i < 4; i++) tracker.recordTurn({ hadNag: true, isHard: false });
    for (let i = 0; i < 1; i++) tracker.recordTurn({ hadNag: true, isHard: true });

    const stats = tracker.getStats();
    assert.equal(stats.totalTurns, 100);
    assert.equal(stats.nagsPer100Turns, 5);
    assert.equal(stats.confirmsPer100Turns, 1);
    assert.equal(stats.isCompliant, true);
  });
});
