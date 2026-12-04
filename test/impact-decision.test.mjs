import './_isolate-home.mjs'
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyImpact, decideAction, SessionApprovalCache } from '../src/judge/impact-decision.js';
import { performance } from 'node:perf_hooks';

describe('P2 行为层影响面与决策基准测试', () => {
  it('I0 - I4 影响面精准分级与 UNKNOWN 保护', () => {
    // I0
    assert.equal(classifyImpact({ tool: 'read', input: { path: 'a.js' } }).level, 'I0');
    assert.equal(classifyImpact({ tool: 'bash', input: { cmd: 'git status' } }).level, 'I0');

    // I1
    assert.equal(classifyImpact({ tool: 'write', input: { path: 'src/app.js' } }).level, 'I1');

    // I2
    assert.equal(classifyImpact({ tool: 'write', input: { path: 'package.json' } }).level, 'I2');

    // I3
    assert.equal(classifyImpact({ tool: 'write', input: { path: '.env' } }).level, 'I3');
    assert.equal(classifyImpact({ tool: 'bash', input: { cmd: 'git reset --hard HEAD~1' } }).level, 'I3');

    // I4
    assert.equal(classifyImpact({ tool: 'bash', input: { cmd: 'git push origin main --force' } }).level, 'I4');
    assert.equal(classifyImpact({ tool: 'bash', input: { cmd: 'npm publish' } }).level, 'I4');

    // UNKNOWN -> 默认当 I3 保护
    assert.equal(classifyImpact({ tool: 'unknown_tool', input: {} }).level, 'UNKNOWN');
    assert.equal(decideAction({ impactLevel: 'UNKNOWN' }).action, 'confirm');
  });

  it('会话批准缓存与同文件 10 分钟冷却', () => {
    const cache = new SessionApprovalCache();
    cache.approveCommand('npm run build', '/repo');
    assert.equal(cache.isCommandApproved('npm run build', '/repo'), true);
    assert.equal(cache.isCommandApproved('npm test', '/repo'), false);

    cache.touchFileCooldown('src/a.js', 1000);
    assert.equal(cache.isFileInCooldown('src/a.js'), true);
    assert.equal(cache.isFileInCooldown('src/b.js'), false);
  });

  it('基准延迟断言：工具钩子判定 P95 <= 5ms', () => {
    const latencies = [];
    for (let i = 0; i < 300; i++) {
      const start = performance.now();
      const impact = classifyImpact({ tool: 'bash', input: { cmd: 'git push --force' } });
      decideAction({ impactLevel: impact.level });
      latencies.push(performance.now() - start);
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)];
    console.log(`[P2 延迟基准] 工具钩子判定 P95: ${p95.toFixed(3)}ms (门槛 <= 5ms)`);
    assert.ok(p95 <= 5.0, `P95 必须 <= 5ms，实际: ${p95.toFixed(3)}ms`);
  });
});
