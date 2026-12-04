// Platt 校准与影子日志分析器 (P3 核心, v3.6.0)
//
// 1. Platt 逻辑回归标定器：P(y=1|f) = 1 / (1 + exp(A*f + B))
// 2. 打扰频率统计器 (Nags per 100 turns)
import fs from 'node:fs';
import path from 'node:path';

/**
 * Platt 参数拟合器（单/双参数）
 */
export class PlattCalibrator {
  constructor(a = -1.0, b = 0.0) {
    this.a = a;
    this.b = b;
  }

  predictProb(rawLogit) {
    const exponent = -(this.a * rawLogit + this.b);
    return 1 / (1 + Math.exp(exponent));
  }

  /**
   * 从标注样本离线拟合 A 和 B 参数
   * @param {Array<{logit: number, label: number}>} dataset
   */
  fit(dataset = []) {
    if (!Array.isArray(dataset) || dataset.length === 0) return;
    // 梯度下降法最小化交叉熵损失：P = 1 / (1 + exp(-(A*x + B)))
    let a = 1.0;
    let b = 0.0;
    const lr = 0.1;
    const epochs = 500;

    for (let epoch = 0; epoch < epochs; epoch++) {
      let gradA = 0;
      let gradB = 0;
      for (const item of dataset) {
        const p = 1 / (1 + Math.exp(-(a * item.logit + b)));
        const diff = p - item.label;
        gradA += diff * item.logit;
        gradB += diff;
      }
      a -= (lr * gradA) / dataset.length;
      b -= (lr * gradB) / dataset.length;
    }

    this.a = Number(a.toFixed(4));
    this.b = Number(b.toFixed(4));
  }
}

/**
 * 打扰频率统计器 (用于 flow_status 汇报每 100 轮打扰数)
 */
export class NagDisturbanceTracker {
  constructor() {
    this.totalTurns = 0;
    this.lightNags = 0;
    this.hardConfirms = 0;
  }

  recordTurn({ hadNag = false, isHard = false } = {}) {
    this.totalTurns++;
    if (hadNag) {
      if (isHard) this.hardConfirms++;
      else this.lightNags++;
    }
  }

  getStats() {
    const turns = Math.max(1, this.totalTurns);
    const nagsPer100 = ((this.lightNags + this.hardConfirms) / turns) * 100;
    const confirmsPer100 = (this.hardConfirms / turns) * 100;

    return {
      totalTurns: this.totalTurns,
      lightNags: this.lightNags,
      hardConfirms: this.hardConfirms,
      nagsPer100Turns: Number(nagsPer100.toFixed(2)),
      confirmsPer100Turns: Number(confirmsPer100.toFixed(2)),
      isCompliant: nagsPer100 <= 8.0 && confirmsPer100 <= 2.0, // 方案目标：每百轮打扰<=8, 确认<=2
    };
  }
}
