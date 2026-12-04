import '../../test/_isolate-home.mjs'
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  preprocessText,
  matchWordBoundary,
  extractTextFeatures,
  scoreIntentLinear,
  DialogStateMachine,
} from './text-features.js';

describe('P1 文本特征与线性模型单元测试', () => {
  it('预处理能够剥离代码块和长日志，并抽取出路径', () => {
    const text = '请帮我看一下 `src/auth.js` 里的逻辑，代码如下：\n```js\nconst x = 1;\n```\n谢谢！';
    const p = preprocessText(text);
    assert.equal(p.clean.includes('const x = 1'), false);
    assert.equal(p.extractedPaths.includes('src/auth.js'), true);
  });

  it('词边界匹配：正确区分 overflow vs flow, address vs add', () => {
    assert.equal(matchWordBoundary('stack overflow occurred', 'flow'), false);
    assert.equal(matchWordBoundary('we should follow the flow', 'flow'), true);
    assert.equal(matchWordBoundary('email address is valid', 'add'), false);
    assert.equal(matchWordBoundary('please add a test case', 'add'), true);
  });

  it('单句改代码请求获得高分 (消除 *5 封顶与 *0.5 天花板)', () => {
    const f = extractTextFeatures('帮我修复登录接口的空指针 bug');
    const res = scoreIntentLinear(f);
    assert.ok(res.score >= 50, `单动词修复请求得分必须 >= 50，实际：${res.score}`);
    assert.ok(res.prob >= 0.5);
  });

  it('否定句被压制为低分', () => {
    const f = extractTextFeatures('先别改代码，我们先讨论一下方案');
    const res = scoreIntentLinear(f);
    assert.ok(res.score < 20, `否定句得分必须低，实际：${res.score}`);
  });

  it('否定转折句正常识别改动意图', () => {
    const f = extractTextFeatures('先别推送，但是请把这个 bug 修复掉');
    const res = scoreIntentLinear(f);
    assert.ok(res.score >= 50, `否定转折句得分必须 >= 50，实际：${res.score}`);
  });

  it('五变量状态机：多轮短确认继承前序方案风险', () => {
    const dsm = new DialogStateMachine();
    dsm.updateAssistantProposal({
      hasProposal: true,
      risk: 'high',
      files: ['src/trigger.js', 'src/auth.js'],
      summary: '重构鉴权模块',
    });

    const f = extractTextFeatures('就这么干', [], dsm.proposal);
    const res = scoreIntentLinear(f, dsm.proposal);
    assert.ok(res.score >= 70, `继承方案确认必须为高分，实际：${res.score}`);
  });
});
