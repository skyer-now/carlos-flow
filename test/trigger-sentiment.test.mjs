import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TriggerScorer,
  TriggerEngine,
  classifySideEffect,
} from '../src/trigger.js';

describe('Carlos 智能触发引擎 · 情绪、质问与反复追问感知全场景测试 (中英混合/否定引用/反问/连续追问/防误触)', () => {
  it('1. 识别中文强烈不满与否定词汇，情绪评分显著增加', () => {
    const scorer = new TriggerScorer();
    const res = scorer.calculateSentimentScore('你改的根本不对，完全错了，对你很失望！');
    assert.ok(res.score >= 25, `中文情绪得分应 >= 25，实际得分: ${res.score}`);
    assert.equal(res.level, 'high_doubt');
    assert.ok(res.matchedPatterns.length >= 2, '应匹配多个中文负面情绪词');
  });

  it('2. 识别英文强烈不满与否定词汇（English Frustration & Negation）', () => {
    const scorer = new TriggerScorer();
    const res = scorer.calculateSentimentScore('This is totally wrong and completely broken, stop lying!');
    assert.ok(res.score >= 25, `英文情绪得分应 >= 25，实际得分: ${res.score}`);
    assert.equal(res.level, 'high_doubt');
    assert.ok(res.matchedPatterns.some(p => p === 'totally wrong' || p === 'completely broken' || p === 'stop lying'));
  });

  it('3. 识别中文怀疑与质问句式', () => {
    const scorer = new TriggerScorer();
    const res = scorer.calculateSentimentScore('你确定真的跑通了吗？到底改了没有？');
    assert.ok(res.score >= 20, `中文质问得分应 >= 20，实际得分: ${res.score}`);
    assert.ok(res.matchedPatterns.some(p => p.includes('确定') || p.includes('真的跑通')));
  });

  it('4. 识别英文怀疑与质问句式（English Doubt & Questioning）', () => {
    const scorer = new TriggerScorer();
    const res = scorer.calculateSentimentScore('Are you sure? Did you even test it? Why is it still failing?');
    assert.ok(res.score >= 20, `英文质问得分应 >= 20，实际得分: ${res.score}`);
    assert.ok(res.matchedPatterns.some(p => p === 'are you sure' || p === 'did you even test' || p === 'why is it still failing'));
  });

  it('5. 识别连续标点（连续问号/感叹号）与纯问号情绪强化', () => {
    const scorer = new TriggerScorer();
    const res1 = scorer.calculateSentimentScore('？？？');
    assert.ok(res1.score >= 15, `纯问号得分应 >= 15，实际: ${res1.score}`);

    const res2 = scorer.calculateSentimentScore('why is it failing??? not even aware of this!!!');
    assert.ok(res2.score >= 20, `英文标点强化得分应 >= 20，实际: ${res2.score}`);
  });

  it('6. 中英文混合强烈质问（Mixed Language Doubt）触发激活', () => {
    const sid = 'test-sentiment-mixed-' + Date.now();
    const engine = TriggerEngine.create(sid);
    
    const msg = 'You told me it was fixed, 但根本不对！Why is it still failing??? 马上重新核对！';
    const decision = engine.shouldTrigger(msg);
    
    assert.equal(decision.decision, 'trigger');
    assert.ok(decision.shouldTrigger === true);
    assert.ok(decision.score >= 15);
  });

  it('7. 否定与驳斥引用场景触发激活', () => {
    const sid = 'test-sentiment-quote-' + Date.now();
    const engine = TriggerEngine.create(sid);
    
    const msg = '> 修复完成，测试全绿\n\n你在吹牛！根本没有跑通，全部报错，给我重做！';
    const decision = engine.shouldTrigger(msg);
    
    assert.equal(decision.decision, 'trigger');
    assert.ok(decision.shouldTrigger === true);
  });

  it('8. 反问与怀疑句式触发激活', () => {
    const sid = 'test-sentiment-rhetorical-' + Date.now();
    const engine = TriggerEngine.create(sid);
    
    const msg = '你不是说已经改好了吗？为什么代码一行都没变？？？';
    const decision = engine.shouldTrigger(msg);
    
    assert.equal(decision.decision, 'trigger');
    assert.ok(decision.shouldTrigger === true);
  });

  it('9. 连续简短多轮追问上下文驱动激活', () => {
    const sid = 'test-sentiment-multiturn-' + Date.now();
    const engine = TriggerEngine.create(sid);
    
    const context = { recentMessages: ['Did you change anything?', 'Still broken.'] };
    const decision = engine.shouldTrigger('Why???', context);
    
    assert.equal(decision.decision, 'trigger');
    assert.ok(decision.shouldTrigger === true);
  });

  it('10. 严格否定式防误触：用户明确说“先别改/不用启动工作流”时在本测试集内静默', () => {
    const sid = 'test-sentiment-negation-guard-' + Date.now();
    const engine = TriggerEngine.create(sid);
    
    const msg = '先别改代码，也不用启动工作流，我就问问这个报错是什么意思？';
    const decision = engine.shouldTrigger(msg);
    
    assert.equal(decision.decision, 'ignore');
    assert.equal(decision.shouldTrigger, false);
  });

  it('11. 英文严格否定式防误触', () => {
    const sid = 'test-sentiment-negation-en-' + Date.now();
    const engine = TriggerEngine.create(sid);
    
    const msg = "Don't touch the code yet, just explain why this error happened.";
    const decision = engine.shouldTrigger(msg);
    
    assert.equal(decision.decision, 'ignore');
    assert.equal(decision.shouldTrigger, false);
  });

  it('12. 只读探讨反问词防误触：纯原理探讨不误激活', () => {
    const sid = 'test-sentiment-readonly-rhetorical-' + Date.now();
    const engine = TriggerEngine.create(sid);
    
    const msg = '难道 React 状态更新不是异步的吗？请解释一下原理。';
    const decision = engine.shouldTrigger(msg);
    
    assert.equal(decision.decision, 'ignore');
    assert.equal(decision.shouldTrigger, false);
  });

  // ===== 700条语料库挖掘与语言学分句否定消歧黄金测试集 =====
  it('13. 复合改动句否定消歧：先做改动但句尾带暂不操作，正常激活不误杀', () => {
    const engine = TriggerEngine.create('test-compound-negation-' + Date.now());
    const msg = '把 README.en.md 那段中文改成英文，重新跑检查，通过后提交这9个文件，先别推送、打 tag 或发版。';
    const res = engine.shouldTrigger(msg, { sessionId: 'test-compound-negation-' + Date.now() });
    assert.equal(res.shouldTrigger, true);
    assert.equal(res.decision, 'trigger');
    assert.ok(res.score >= 15);
  });

  it('14. 交付动词与实体槽搭配触发：发版前检查与版本同步指令自动唤醒', () => {
    const engine = TriggerEngine.create('test-delivery-verbs-' + Date.now());
    const msg = '按 3.4.0 执行第 1–5 步，同步版本号和文档，首页的介绍，功能说明，全部更改好并更新上去。';
    const res = engine.shouldTrigger(msg, { sessionId: 'test-delivery-verbs-' + Date.now() });
    assert.equal(res.shouldTrigger, true);
    assert.equal(res.decision, 'trigger');
  });

  it('15. 纯闲聊与纯技术探讨防误触黄金负例集（本测试集内全部静默）', () => {
    const engine = TriggerEngine.create('test-chitchat-negative');
    const negatives = [
      '今天天气怎么样？',
      '帮我写一首关于春天的七言绝句',
      '我内置的审核边界是什么，具体有什么内容？我记得之前有增加进去',
      '随便问问，React 和 Vue 的核心区别是什么',
      '先别改代码，只是探讨一下架构方案的可行性'
    ];
    for (const neg of negatives) {
      const res = engine.shouldTrigger(neg, { sessionId: 'test-chitchat-negative' });
      assert.equal(res.shouldTrigger, false, `误触了负例: ${neg}`);
      assert.equal(res.decision, 'ignore', `决策未静默: ${neg}`);
    }
  });
});

describe('否定作用域与咨询/情绪边界（本轮加固）', () => {
  const level = (m) => classifySideEffect(m);
  const decide = (m) => {
    const sid = 'neg-scope-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
    return TriggerEngine.create(sid).shouldTrigger(m, { sessionId: sid });
  };
  const assertSilent = (m, label) => {
    assert.equal(level(m), 'LEVEL_0', `${label} 应判为只读，实际 ${level(m)}`);
    const res = decide(m);
    assert.equal(res.shouldTrigger, false, `${label} 不应激活`);
    assert.equal(res.decision, 'ignore', `${label} 决策应静默，实际 ${res.decision}`);
  };

  it('N1. 否定作用于同子句动词：不要修改代码 / 别动文件 / 不用改 → 静默', () => {
    for (const m of ['不要修改代码', '别动这些文件', '不用改', '暂不重构这个模块']) assertSilent(m, m);
  });

  it('N2. 英文否定按词边界生效，且不误伤 knot/notice/annotated', () => {
    assertSilent("don't change the code", "don't change the code");
    assertSilent('do not modify any files', 'do not modify any files');
    // 词边界：notice / annotated 里的 not 不是否定
    assert.equal(level('notice the change in config'), 'LEVEL_2');
    assert.equal(level('annotated the fix in the module'), 'LEVEL_2');
  });

  it('N3. 复合句保留另一子句的明确改动，且明确工程改动真能激活', () => {
    assert.equal(level('不要推送，但请提交'), 'LEVEL_2');
    assert.equal(level('修改代码但禁止发布'), 'LEVEL_2');
    assert.equal(level('把 README 改成英文，先别推送'), 'LEVEL_2');
    const res = decide('不要推送，但请提交');
    assert.equal(res.shouldTrigger, true);
    assert.equal(res.decision, 'trigger');
  });

  it('N4. 纯咨询不建卡：如何发布 npm 包 / 引用他人原话', () => {
    assertSilent('如何发布 npm 包', '如何发布 npm 包');
    assertSilent('用户说“不要提交”，你怎么看', '引用式否定');
  });

  it('N5. 纯情绪刷屏无开发上下文不建卡', () => {
    for (const m of ['？？？', '!!!', 'why', 'why???']) assertSilent(m, m);
  });

  it('N6. 带真实开发失败上下文的质问仍保留核查能力（且能真正激活）', () => {
    const m = '为什么测试还是失败？？？';
    assert.notEqual(level(m), 'LEVEL_0', '带开发失败上下文的质问不应判为只读');
    const res = decide(m);
    assert.equal(res.shouldTrigger, true);
    assert.equal(res.decision, 'trigger');
  });
});

describe('全英文自然表达与工程交付词库对齐（本次补齐）', () => {
  const level = (m, ctx) => classifySideEffect(m, ctx);
  const decide = (m, ctx = {}) => {
    const sid = 'en-natural-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
    return TriggerEngine.create(sid).shouldTrigger(m, { sessionId: sid, ...ctx });
  };

  it('E1. 英文日常修复指令自动激活：Please fix this bug and update the module', () => {
    const res = decide('Please fix this bug and update the module');
    assert.equal(res.shouldTrigger, true);
    assert.equal(res.decision, 'trigger');
    assert.ok(res.score >= 15);
  });

  it('E2. 英文复合句意图消歧：Commit and push the changes, but do not deploy yet', () => {
    const msg = 'Commit and push the changes, but do not deploy yet';
    assert.equal(level(msg), 'LEVEL_2');
    const res = decide(msg);
    assert.equal(res.shouldTrigger, true);
    assert.equal(res.decision, 'trigger');
  });

  it('E3. 英文纯咨询提问绝对静默：How to publish npm package / How do I deploy this repo', () => {
    for (const q of ['How to publish npm package', 'How do I deploy this repo', 'How can I fix this issue conceptually?']) {
      assert.equal(level(q), 'LEVEL_0', `${q} 应该为 LEVEL_0`);
      const res = decide(q);
      assert.equal(res.shouldTrigger, false, `${q} 不应激活`);
      assert.equal(res.decision, 'ignore', `${q} 决策应为 ignore`);
    }
  });

  it('E4. 英文明确拒绝修改绝对静默：Please do not touch the code, just analyze the architecture', () => {
    const msg = 'Please do not touch the code, just analyze the architecture';
    assert.equal(level(msg), 'LEVEL_0');
    const res = decide(msg);
    assert.equal(res.shouldTrigger, false);
    assert.equal(res.decision, 'ignore');
  });

  it('E5. 英文多轮简短追问结合失败上下文自动激活', () => {
    const res = decide('Why???', { recentMessages: ['We got an error in the build.', 'Everything is broken.'] });
    assert.equal(res.shouldTrigger, true);
    assert.equal(res.decision, 'trigger');
  });
});
