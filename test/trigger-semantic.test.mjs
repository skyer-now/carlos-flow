import './_isolate-home.mjs' // 必须是第一个 import：测试永不写真实 ~/.carlos-flow
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TriggerEngine, classifySideEffect } from '../src/trigger.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
        // v3.6.0：被只读保护拦下时评分仍如实返回（不再强行置 0），以决策为准。
      }
    });

    it('只读咨询/报告请求不因“优化建议/分析报告”里的动作词被提权为 LEVEL_2', () => {
      const reportMsgs = [
        '能不能专业针对Opencode的使用，给一个专业的使用分析报告 ，以及优化建议，我目前聚焦解决这个客户端的使用场景和痛点',
        '帮我写一份使用分析报告',
        '给我一些优化建议',
      ];
      for (const msg of reportMsgs) {
        assert.equal(classifySideEffect(msg), 'LEVEL_0', `纯咨询报告应判 LEVEL_0：${msg}`);
        assert.equal(TriggerEngine.isReadOnlyIntent(msg), true, `纯咨询报告应为只读意图：${msg}`);
      }
      // 同时包含真实改动动作（修改/实现/优化代码）时必须保持 LEVEL_2，不得借报告名词漏拦。
      for (const msg of ['帮我修改代码并写一份分析报告', '实现报告生成功能', '优化代码性能']) {
        assert.equal(classifySideEffect(msg), 'LEVEL_2', `含真实改动动作不得降级：${msg}`);
      }
    });

    it('临时排查与单测判定为 LEVEL_1', () => {
      // “加几行日志”会改代码文件，按改动处理（不在此列）。
      const ephemeralMsgs = [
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

    it('已结案卡片（completed_ok===true + PASS）遇到明确新需求时允许安全换卡，非新需求或未完成拒绝', () => {
      const completedCard = {
        card: { goal: '历史旧任务', scope: ['src/a.js'], acceptance: ['done'], confirmed: true },
        card_ts: Date.now() - 360000,
        completed_ok: true,
        verdict: 'PASS',
        dispatch_count: 2,
        write_files: 3,
        audit_pending: null,
      };

      // 明确新需求：允许换卡
      const resNew = TriggerEngine.canRetireAutoPlaceholder(completedCard, { isNewTask: true });
      assert.equal(resNew.retire, true);
      assert.equal(resNew.kind, 'completed_transition');

      // 非明确新需求（例如常规追问）：拒绝换卡
      const resOld = TriggerEngine.canRetireAutoPlaceholder(completedCard, { isNewTask: false });
      assert.equal(resOld.retire, false);
      assert.equal(resOld.reason, 'not_new_task');

      // 未完成任务（completed_ok !== true）：坚决拒绝换卡
      const uncompletedCard = { ...completedCard, completed_ok: false, verdict: null };
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(uncompletedCard, { isNewTask: true }).retire, false);

      // 有未决审计的已完成卡：拒绝换卡
      const pendingAuditCard = { ...completedCard, audit_pending: { kind: 'events', entries: [{ id: '1' }] } };
      assert.equal(TriggerEngine.canRetireAutoPlaceholder(pendingAuditCard, { isNewTask: true }).reason, 'audit_pending_unresolved');
    });
  });

  describe('3.5 线性意图模型接线与配置回退（v3.6.1，子进程隔离家目录）', () => {
    const triggerUrl = new URL('../src/trigger.js', import.meta.url).href;
    // 在全新进程里按给定配置跑一条消息，返回 decision / score / breakdown.model 摘要
    function runWithConfig(cfgObj, message, recentMessages = []) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-trigger-cfg-'));
      if (cfgObj !== undefined) fs.writeFileSync(path.join(home, 'trigger-config.json'), JSON.stringify(cfgObj), 'utf8');
      const code = `
        const { TriggerEngine } = await import(process.env.TRIGGER_URL);
        const r = TriggerEngine.processUserMessage(process.env.MSG, { sessionId: 'cfg-' + Date.now(), recentMessages: JSON.parse(process.env.RECENT) });
        const m = r.breakdown.model;
        process.stdout.write(JSON.stringify({ decision: r.decision, score: r.score, model: m ? { mode: m.mode, legacy: m.legacyScore, score: m.score, prob: m.prob } : null }));
      `;
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        env: { ...process.env, CARLOS_FLOW_HOME: home, CARLOS_FLOW_ROOT: '', TRIGGER_URL: triggerUrl, MSG: message, RECENT: JSON.stringify(recentMessages) },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
      });
      fs.rmSync(home, { recursive: true, force: true });
      assert.equal(res.status, 0, 'child failed: ' + res.stderr);
      return { out: JSON.parse(res.stdout), stderr: res.stderr };
    }
    const MSG = '帮我修复登录接口的空指针 bug';

    it('默认 enforce：模型车道让工程请求触发', () => {
      const { out } = runWithConfig(undefined, MSG);
      assert.equal(out.decision, 'trigger');
      assert.equal(out.model.mode, 'enforce');
      assert.equal(out.score, out.model.score);
    });

    it("mode='off'：完全旧分数（breakdown.model 为空），同一句不再自动触发", () => {
      const { out } = runWithConfig({ intentModel: { mode: 'off' } }, MSG);
      assert.equal(out.model, null);
      assert.notEqual(out.decision, 'trigger');
    });

    it("mode='shadow'：只记录 breakdown.model，不改分数与决策（与 off 一致）", () => {
      const off = runWithConfig({ intentModel: { mode: 'off' } }, MSG).out;
      const shadow = runWithConfig({ intentModel: { mode: 'shadow' } }, MSG).out;
      assert.equal(shadow.model.mode, 'shadow');
      assert.ok(shadow.model.prob > 0.9, '影子模式仍应算出模型概率');
      assert.equal(shadow.decision, off.decision);
      assert.equal(shadow.score, off.score);
    });

    it('非法 intentModel 配置回退默认（不崩、不静默失效）', () => {
      const bad1 = runWithConfig({ intentModel: 'oops' }, MSG);
      assert.equal(bad1.out.decision, 'trigger');
      assert.match(bad1.stderr, /intentModel 必须是对象/);
      const bad2 = runWithConfig({ intentModel: { mode: 'enforce', reviewProb: 0.9, triggerProb: 0.35 } }, MSG);
      assert.equal(bad2.out.decision, 'trigger');
      assert.match(bad2.stderr, /概率锚点/);
    });
  });

  describe('3.5b 阈值语义：triggerThreshold 只影响旧车道，模型车道由 intentModel.triggerProb 调严', () => {
    const triggerUrl = new URL('../src/trigger.js', import.meta.url).href;
    function decisionWith(cfgObj, message) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-trigger-thr-'));
      fs.writeFileSync(path.join(home, 'trigger-config.json'), JSON.stringify(cfgObj), 'utf8');
      const code = `
        const { TriggerEngine } = await import(process.env.TRIGGER_URL);
        const r = TriggerEngine.processUserMessage(process.env.MSG, { sessionId: 'thr-' + Date.now() });
        process.stdout.write(JSON.stringify({ decision: r.decision, score: r.score, legacy: r.breakdown.model && r.breakdown.model.legacyScore }));
      `;
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        env: { ...process.env, CARLOS_FLOW_HOME: home, CARLOS_FLOW_ROOT: '', TRIGGER_URL: triggerUrl, MSG: message },
        encoding: 'utf8', windowsHide: true, timeout: 20000,
      });
      fs.rmSync(home, { recursive: true, force: true });
      assert.equal(res.status, 0, 'child failed: ' + res.stderr);
      return JSON.parse(res.stdout);
    }
    const MSG = '帮我修复登录接口的空指针 bug';

    it('调高 triggerThreshold/autoTriggerThreshold 不会让模型车道变严（锚点随阈值移动）', () => {
      const out = decisionWith({ triggerThreshold: 45, autoTriggerThreshold: 50 }, MSG);
      assert.equal(out.decision, 'trigger', '该句模型概率≈0.94，仍应按 intentModel.triggerProb 触发；阈值只影响旧分数车道');
    });

    it('调严 intentModel.triggerProb/autoProb 才让模型车道不再触发（落到 review）', () => {
      const out = decisionWith({ intentModel: { triggerProb: 0.97, autoProb: 0.99 } }, MSG);
      assert.equal(out.decision, 'review');
    });

    it('旧分数车道仍受 triggerThreshold 约束（旧公式并未被替换）', () => {
      // 纯工作流词：旧车道 37~38 分；阈值调到 45/50 后旧车道不再达线，模型车道对这句没有证据 → 不触发
      const base = decisionWith({}, 'run dispatch workflow');
      const strict = decisionWith({ triggerThreshold: 45, autoTriggerThreshold: 50 }, 'run dispatch workflow');
      assert.equal(base.decision, 'trigger');
      assert.notEqual(strict.decision, 'trigger');
    });
  });

  describe('3.6 任务形态分流（05 方案 T5/T6）', () => {
    it('文档体裁：撰写使用说明/写操作手册/起草说明书 → LEVEL_0；带代码实体的“更新文档”混合请求不被屏蔽', () => {
      for (const m of ['撰写使用说明文档，面向新入职的客服同事', '帮我写一份门店设备的操作手册', '起草一份产品说明书和培训材料']) {
        assert.equal(classifySideEffect(m), 'LEVEL_0', m);
        const res = TriggerEngine.processUserMessage(m, { sessionId: 'doc-' + Date.now() + Math.random() });
        assert.equal(res.decision, 'ignore', m);
      }
      for (const m of ['修改 src/a.js 并更新文档', '修复 login 函数的 bug，同时更新使用说明文档', '重构 src/export.ts 里的 render 函数，并把操作手册里的示例一起改掉']) {
        assert.equal(classifySideEffect(m), 'LEVEL_2', m);
        const res = TriggerEngine.processUserMessage(m, { sessionId: 'doc-code-' + Date.now() + Math.random() });
        assert.equal(res.decision, 'trigger', m);
      }
      // “文档”二字本身不是非代码形态词：单独的“更新文档”不被静默（只是证据不足，停在 review）
      assert.notEqual(classifySideEffect('更新文档'), 'LEVEL_0');
    });

    it('非代码形态且无强代码实体 → LEVEL_0；强代码实体/显式门禁词豁免', () => {
      for (const m of ['做一张春节活动的宣传海报', '给客户回访写一段外呼话术', '帮我设计一个视频脚本和分镜', '整理图表数据做成一页 PPT']) {
        assert.equal(classifySideEffect(m), 'LEVEL_0', m);
      }
      for (const m of ['修复视频导出模块里的 bug', '重构 src/poster.ts 里的 render 函数', '用门禁流程处理视频导出功能的改造，先建任务卡']) {
        assert.equal(classifySideEffect(m), 'LEVEL_2', m);
      }
    });

    it('进度询问 → LEVEL_0 且不触发', () => {
      for (const m of ['现在什么进度了', '做到哪了', '好了没']) {
        assert.equal(classifySideEffect(m), 'LEVEL_0', m);
        const res = TriggerEngine.processUserMessage(m, { sessionId: 'progress-' + Date.now() + Math.random() });
        assert.equal(res.decision, 'ignore', m);
      }
    });

    it('宽泛词降权：流程/优化不再单独撑到触发线，automation 意图不收“流程/process/自动”', () => {
      const cfg = TriggerEngine.getConfig();
      assert.equal(cfg.keywordWeights['流程'], 1);
      assert.equal(cfg.keywordWeights['优化'], 2);
      const sid = 'weak-' + Date.now();
      const intent = TriggerEngine.create(sid).scorer.calculateUserIntent('设计招聘流程并自动外呼 process');
      assert.equal(intent.intentType, 'generic');
    });

    it('3.7 目标推导路径/域名/版本号防截断判别断言', () => {
      const engine = TriggerEngine.create('sid-test-goal');
      const planA = engine.buildActivationPlan(
        { decision: 'trigger', score: 85, confidence: 0.9, breakdown: { keyword: { matchedKeywords: ['重构', '发布'] } } },
        '新任务：重构 src/auth/login.js 的会话刷新逻辑并发布',
        'sid-test-goal-a'
      );
      assert.equal(planA.activated, true);
      assert.ok(planA.steps[1].args.goal.includes('login.js'), `目标应包含完整扩展名，实际为: ${planA.steps[1].args.goal}`);

      const planB = engine.buildActivationPlan(
        { decision: 'trigger', score: 85, confidence: 0.9, breakdown: { keyword: { matchedKeywords: ['修复'] } } },
        '请修复 api.example.com 的请求超时问题，然后再处理后续',
        'sid-test-goal-b'
      );
      assert.equal(planB.activated, true);
      assert.ok(planB.steps[1].args.goal.includes('api.example.com'), `目标应包含完整域名，实际为: ${planB.steps[1].args.goal}`);

      const planC = engine.buildActivationPlan(
        { decision: 'trigger', score: 85, confidence: 0.9, breakdown: { keyword: { matchedKeywords: ['升级'] } } },
        '请升级到 Node v22.23.4 并跑回归测试',
        'sid-test-goal-c'
      );
      assert.equal(planC.activated, true);
      assert.ok(planC.steps[1].args.goal.includes('v22.23.4'), `目标应包含完整版本小数，实际为: ${planC.steps[1].args.goal}`);

      // 真正句末分句与中文标点依然切分首句
      const planD = engine.buildActivationPlan(
        { decision: 'trigger', score: 85, confidence: 0.9, breakdown: { keyword: { matchedKeywords: ['重构'] } } },
        '重构核心鉴权模块。第二句内容不应进入首句目标',
        'sid-test-goal-d'
      );
      assert.equal(planD.activated, true);
      assert.ok(planD.steps[1].args.goal.includes('重构核心鉴权模块'));
      assert.ok(!planD.steps[1].args.goal.includes('第二句内容'));

      const planE = engine.buildActivationPlan(
        { decision: 'trigger', score: 85, confidence: 0.9, breakdown: { keyword: { matchedKeywords: ['Refactor'] } } },
        'Refactor auth module. Next sentence should be omitted.',
        'sid-test-goal-e'
      );
      assert.equal(planE.activated, true);
      assert.ok(planE.steps[1].args.goal.includes('Refactor auth module'));
      assert.ok(!planE.steps[1].args.goal.includes('Next sentence'));
    });
  });

  describe('4. 门禁拦截 100% 通俗大白话翻译', () => {
    it('各种典型拦截均输出人话说明，零技术黑话', () => {
      const t1 = translateGateError('ERROR: record missing, dispatch forbidden');
      assert.ok(t1.includes('【发生了什么】'));
      assert.ok(t1.includes('没有留痕'));

      const t2 = translateGateError('ERROR: scope 路径越界违背锚点约束');
      assert.ok(t2.includes('【发生了什么】'));
      assert.ok(t2.includes('scope/new_files'));

      const t3 = translateGateError('ERROR: executor 角色无权落定 PASS 裁定');
      assert.ok(t3.includes('【发生了什么】'));
      assert.ok(t3.includes('auditor'));
    });
  });
});
