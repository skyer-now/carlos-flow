import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TriggerEngine, classifySideEffect } from '../src/trigger.js';
import { translateGateError } from '../ui/narrator.js';

describe('智能向导与触发引擎进阶特性验证', () => {
  describe('1. 语义副作用分级矩阵 (LEVEL_0 / LEVEL_1 / LEVEL_2)', () => {
    it('纯只读消息判定为 LEVEL_0 并强制静默 (0分)', () => {
      const readOnlyMsgs = [
        '分析一下登录接口的性能瓶颈',
        '为什么这里的测试会报错？',
        '帮我看看当前代码架构',
        '解释一下这段逻辑的含义',
        '调研一下相关的开源实现',
        '对比一下方案A和方案B的优缺点',
      ];

      for (const msg of readOnlyMsgs) {
        const level = classifySideEffect(msg);
        assert.equal(level, 'LEVEL_0', `消息 "${msg}" 应该被判定为 LEVEL_0`);
        assert.equal(TriggerEngine.isReadOnlyIntent(msg), true);

        const res = TriggerEngine.processUserMessage(msg, { sessionId: 'test-readonly-sid' });
        assert.equal(res.shouldTrigger, false);
        assert.equal(res.decision, 'ignore');
        assert.equal(res.score, 0);
      }
    });

    it('临时排查与单测判定为 LEVEL_1', () => {
      const ephemeralMsgs = [
        '加几行日志排查一下',
        '打印一下当前的上下文状态',
        '跑单测看看结果',
        '调试一下接口响应',
      ];

      for (const msg of ephemeralMsgs) {
        const level = classifySideEffect(msg);
        assert.equal(level, 'LEVEL_1', `消息 "${msg}" 应该被判定为 LEVEL_1`);
      }
    });

    it('真实改动与重构判定为 LEVEL_2 并正常触发判定', () => {
      const mutatingMsgs = [
        '重构用户登录认证模块',
        '修改 auth.js 里的参数校验逻辑',
        '新增一个鉴权拦截中间件',
        '修复密码加密越界漏洞',
      ];

      for (const msg of mutatingMsgs) {
        const level = classifySideEffect(msg);
        assert.equal(level, 'LEVEL_2', `消息 "${msg}" 应该被判定为 LEVEL_2`);
      }
    });
  });

  describe('2. 多轮上下文代码路径消解 (手机端短指令继承)', () => {
    it('能从当前会话历史中提取真实相对路径', () => {
      const sid = 'test-context-scope-' + Date.now();
      const engine = TriggerEngine.create(sid);

      // 模拟前序对话
      engine.triggerManager.recordTrigger({
        user_msg: '我们讨论一下修改 src/trigger.js 和 ui/narrator.js 的方案',
        context: { message: '涉及 src/index.js 的调用' },
      });

      const extracted = TriggerEngine.resolveContextScope(sid);
      assert.ok(extracted.includes('src/trigger.js'));
      assert.ok(extracted.includes('ui/narrator.js'));
      assert.ok(extracted.includes('src/index.js'));
    });
  });

  describe('3. 纯自动占位卡过期清退判定 (Auto-Discard)', () => {
    const baseState = (over = {}) => ({
      card: { goal: '测试占位', scope: [], acceptance: [], confirmed: false },
      card_ts: Date.now() - 360000, // 6 分钟前
      dispatch_count: 0,
      write_files: 0,
      claimed: false,
      claimed_role: null,
      confirmed: false,
      activation_pending: ['scope', 'acceptance', 'verify.cmd'],
      activation_activated: true,
      activation_source: 'auto_trigger',
      ...over,
    });

    it('全部证据成立且已过期：允许清退', () => {
      const res = TriggerEngine.canRetireAutoPlaceholder(baseState());
      assert.equal(res.retire, true);
      assert.equal(res.reason, undefined);
    });

    it('未过期不清退', () => {
      const res = TriggerEngine.canRetireAutoPlaceholder(baseState({ card_ts: Date.now() - 1000 }));
      assert.equal(res.retire, false);
      assert.equal(res.reason, 'not_expired');
    });

    it('缺可信来源（旧状态无 activation_source）不清退', () => {
      const s = baseState();
      delete s.activation_source;
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(s).reason, 'source_untrusted');
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(baseState({ activation_source: 'manual' })).reason, 'source_untrusted');
    });

    it('已派发 / 已写入 / 已认领 / 已确认均不清退', () => {
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(baseState({ dispatch_count: 1 })).reason, 'dispatched');
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(baseState({ dispatch_count: NaN })).reason, 'dispatched');
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(baseState({ dispatch_count: -1 })).reason, 'dispatched');
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(baseState({ dispatch_count: '0' })).reason, 'dispatched');
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(baseState({ write_files: 2 })).reason, 'writes');
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(baseState({ claimed: true })).reason, 'claimed');
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(baseState({ claimed_role: 'executor' })).reason, 'claimed');
      // claimed 与 card.confirmed 是两件事，分别检查
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(baseState({ confirmed: true })).reason, 'confirmed');
      assert.equal(
        TriggerEngine.canRetireAutoPlaceholder(baseState({ card: { goal: 'g', scope: [], acceptance: [], confirmed: true } })).reason,
        'card_confirmed',
      );
    });

    it('卡片已被补齐（scope/acceptance/verify）不清退', () => {
      assert.equal(
        TriggerEngine.canRetireAutoPlaceholder(baseState({ card: { goal: 'g', scope: ['src/a.js'], acceptance: [], confirmed: false } })).reason,
        'scope_filled',
      );
      assert.equal(
        TriggerEngine.canRetireAutoPlaceholder(baseState({ card: { goal: 'g', scope: [], acceptance: ['ok'], confirmed: false } })).reason,
        'acceptance_filled',
      );
      assert.equal(
        TriggerEngine.canRetireAutoPlaceholder(baseState({ card: { goal: 'g', scope: [], acceptance: [], verify: { cmd: 'npm test' }, confirmed: false } })).reason,
        'verify_filled',
      );
    });

    it('未来/损坏时间与验证证据归属不明时保守拒退', () => {
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(baseState({ card_ts: Date.now() + 60000 })).reason, 'future_ts');
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(baseState({ card_ts: NaN })).reason, 'bad_ts');
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(baseState({ card_ts: '123' })).reason, 'bad_ts');
      // last_verify 继承旧卡：归属不明不得当作“可退”
      assert.equal(
        TriggerEngine.canRetireAutoPlaceholder(baseState({ last_verify: { ok: true } })).reason,
        'verify_evidence_unknown',
      );
      // last_verify 属于当前卡 → 有验证证据，不得清退
      const withVerify = baseState();
      withVerify.last_verify = { ok: true, card_ts: withVerify.card_ts };
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(withVerify).reason, 'verify_evidence_present');
    });

    it('锁内复核：卡片已换成另一张（card_ts 不同）不得按旧判断清退', () => {
      const s = baseState();
      assert.equal(
        TriggerEngine.canRetireAutoPlaceholder(s, { expectedCardTs: s.card_ts + 1 }).reason,
        'card_changed',
      );
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(s, { expectedCardTs: s.card_ts }).retire, true);
    });

    it('兼容入口 checkPlaceholderExpiry 与判定同口径', () => {
      const sid = 'test-expiry-' + Date.now();
      assert.equal(TriggerEngine.checkPlaceholderExpiry(sid, baseState()).expired, true);
      assert.equal(
        TriggerEngine.checkPlaceholderExpiry(sid, baseState({ dispatch_count: 1 })).expired,
        false,
      );
    });
  });

  describe('4. 门禁拦截 100% 通俗大白话翻译', () => {
    it('各种典型拦截均输出人话说明，零技术黑话', () => {
      const t1 = translateGateError('ERROR: record missing, dispatch forbidden');
      assert.ok(t1.includes('🛑 为了防止代码改乱，我先帮您踩了刹车。'));
      assert.ok(t1.includes('还没记录这次要修改的具体目标'));

      const t2 = translateGateError('ERROR: scope 路径越界违背锚点约束');
      assert.ok(t2.includes('发现 AI 正在尝试修改没有约定过的文件'));
      assert.ok(t2.includes('回复“允许追加”'));

      const t3 = translateGateError('ERROR: executor 角色无权落定 PASS 裁定');
      assert.ok(t3.includes('写代码的角色不能自己给自己批作业'));
    });
  });

  describe('5. 引擎版本对外可查', () => {
    it('TriggerEngine.getEngineVersion() 返回 3.4.1', () => {
      assert.equal(typeof TriggerEngine.getEngineVersion, 'function');
      assert.equal(TriggerEngine.getEngineVersion(), '3.4.1');
    });
  });
});
