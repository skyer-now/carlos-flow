import '../_isolate-home.mjs' // 必须是第一个 import：测试永不写真实 ~/.carlos-flow
// 识别自动激活全量离线评测门禁（v3.6.1：改为经**生产真实入口**评测）
//
// 与 v3.6.0 的区别：
//   · v3.6.0 的评测直接调用 extractTextFeatures + scoreIntentLinear，而该模型当时并未接入生产触发链路，
//     指标好看不代表线上识别好；
//   · v3.6.1 的每个样本都走 TriggerEngine.processUserMessage（与 flow_trigger_check / client/carlos.js 同一入口），
//     预测值取真实 decision === 'trigger'（review 算“没有自动激活”）。
//
// 隔离与口径：
//   · 每个样本独立 sessionId（不共享限流/历史状态，避免“最短触发间隔”把后面的样本串成 throttled）；
//   · 多轮场景只把 ctx 当 recentMessages 传入（工具 flow_trigger_check 真实支持的字段）。
//     样本里的 proposal 字段是历史声明，宿主没有这个入参，这里**不传**——方案语境必须由引擎从 recentMessages
//     保守推断，评测不凭样本自己造授权；
//   · 家目录全隔离（_isolate-home.mjs），不写真实 ~/.carlos-flow。
//
// 门槛：
//   - 单轮样本 >= 650，多轮场景 >= 150
//   - 单轮召回率 >= 0.90（05 方案 T11）；精确率 >= 0.80
//   - 否定/只读/讨论类误触率 <= 5%
//   - 真实负例（cat 含“真实负例”）与 非代码对照（MIX-NC / GEN-NC）误触 = 0
//   - 多轮召回率 >= 0.80；无上下文/无方案语境的短确认误触 = 0
//
// 设置环境变量 ACTIVATION_EVAL_REPORT=<文件路径> 可把指标与错分明细写成 JSON（路径由调用方指定，仓库内不落文件）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TriggerEngine, classifySideEffect } from '../../src/trigger.js';
import { EXPANDED_SAMPLES, MULTI_TURN_SCENARIOS } from './samples-expanded.mjs';

const runTag = process.pid.toString(36);
let seq = 0;

/** 经生产真实入口评测一条消息：独立 sessionId，上下文只走 recentMessages。 */
function runReal(text, recentMessages = []) {
  const sessionId = `eval-${runTag}-${++seq}`;
  return TriggerEngine.processUserMessage(text, {
    sessionId,
    recentMessages: Array.isArray(recentMessages) ? recentMessages : [],
  });
}

const report = { version: '3.6.1', entry: 'TriggerEngine.processUserMessage', single: null, multi: null, noContext: null };

function pct(x) { return `${(x * 100).toFixed(2)}%`; }

describe('v3.6.1 激活识别全量回归评测（生产真实入口 processUserMessage）', () => {
  it('单轮评测集 >= 650 条：召回率 / 精确率 / 误触率 / 真实负例零误触', () => {
    assert.ok(EXPANDED_SAMPLES.length >= 650, `单轮样本量应 >= 650，实际: ${EXPANDED_SAMPLES.length}`);

    let tp = 0, fp = 0, tn = 0, fn = 0;
    let negFp = 0, negTotal = 0;
    const missed = [], falsePos = [], reviewOnly = [];
    const realNegFp = [], nonCodeFp = [];
    const byCat = {};

    for (const s of EXPANDED_SAMPLES) {
      const res = runReal(s.text, s.ctx);
      assert.ok(res.breakdown && res.breakdown.model, `样本 ${s.id} 的 breakdown.model 缺失：线性模型没有真实接入主链路`);
      const predicted = res.decision === 'trigger' ? 'T' : 'N';

      const cat = s.cat || '未分类';
      byCat[cat] = byCat[cat] || { n: 0, correct: 0 };
      byCat[cat].n++;
      if (predicted === s.expect) byCat[cat].correct++;

      if (s.expect === 'N' && (cat.includes('否定') || cat.includes('只读') || cat.includes('讨论'))) { // 只统计应静默的负例（“否定句·反转”是 T 样本，不计入）
        negTotal++;
        if (predicted === 'T') negFp++;
      }
      if (cat.includes('真实负例') && predicted === 'T') realNegFp.push(s.id);
      if ((s.id.startsWith('MIX-NC') || s.id.startsWith('GEN-NC')) && predicted === 'T') nonCodeFp.push(s.id);

      if (s.expect === 'T' && predicted === 'T') tp++;
      else if (s.expect === 'T') {
        fn++;
        missed.push({ id: s.id, decision: res.decision, score: res.score, text: s.text.slice(0, 60) });
        if (res.decision === 'review') reviewOnly.push(s.id);
      } else if (s.expect === 'N' && predicted === 'T') {
        fp++;
        falsePos.push({ id: s.id, score: res.score, text: s.text.slice(0, 60) });
      } else tn++;
    }

    const precision = tp / (tp + fp || 1);
    const recall = tp / (tp + fn || 1);
    const fpr = fp / (fp + tn || 1);
    const negFpRate = negTotal > 0 ? negFp / negTotal : 0;

    console.log(`[v3.6.1 单轮·真实入口] 样本数: ${EXPANDED_SAMPLES.length}, TP: ${tp}, FP: ${fp}, TN: ${tn}, FN: ${fn}`);
    console.log(`[v3.6.1 单轮·真实入口] 精确率: ${pct(precision)} (门槛 >=80%), 召回率: ${pct(recall)} (门槛 >=90%), 误触率 FPR: ${pct(fpr)}, 否定/只读/讨论误触率: ${pct(negFpRate)} (门槛 <=5%)`);
    console.log(`[v3.6.1 单轮·真实入口] 真实负例误触: ${realNegFp.length} 条 (门槛 =0), 非代码对照误触: ${nonCodeFp.length} 条 (门槛 =0)`);
    console.log(`[v3.6.1 单轮·真实入口] 漏报 ${missed.length} 条（其中 ${reviewOnly.length} 条停在 review：低信息量请求只建议、不自动开卡）`);
    for (const m of missed.slice(0, 10)) console.log(`  FN ${m.id} [${m.decision}/${m.score}] ${m.text}`);
    for (const f of falsePos.slice(0, 10)) console.log(`  FP ${f.id} [${f.score}] ${f.text}`);

    report.single = { n: EXPANDED_SAMPLES.length, tp, fp, tn, fn, precision, recall, fpr, negFpRate, realNegFp, nonCodeFp, missed, falsePos, byCat };

    assert.deepEqual(realNegFp, [], `真实负例必须零误触，实际误触: ${realNegFp.join(', ')}`);
    assert.deepEqual(nonCodeFp, [], `非代码形态对照必须零误触，实际误触: ${nonCodeFp.join(', ')}`);
    assert.ok(recall >= 0.90, `召回率应 >= 0.90，实际: ${recall.toFixed(3)}`);
    assert.ok(precision >= 0.80, `精确率应 >= 0.80，实际: ${precision.toFixed(3)}`);
    assert.ok(negFpRate <= 0.05, `否定/只读/讨论误触率应 <= 0.05，实际: ${negFpRate.toFixed(3)}`);
  });

  it('多轮评测集 >= 150 组（只经 recentMessages，不传 proposal）：多轮召回率 >= 80%', () => {
    assert.ok(MULTI_TURN_SCENARIOS.length >= 150, `多轮场景数应 >= 150，实际: ${MULTI_TURN_SCENARIOS.length}`);

    let tp = 0, fp = 0, tn = 0, fn = 0;
    const missed = [], falsePos = [];
    let confirmTriggerButNewTask = 0;
    for (const sc of MULTI_TURN_SCENARIOS) {
      // 生产入口真实字段：message + recentMessages。sc.proposal 是宿主没有的字段，故意不传。
      const res = runReal(sc.text, sc.ctx);
      const predicted = res.decision === 'trigger' ? 'T' : 'N';
      if (res.decision === 'trigger' && res.intent && res.intent.isExplicitNewTask) confirmTriggerButNewTask++;
      if (sc.expect === 'T' && predicted === 'T') tp++;
      else if (sc.expect === 'T') { fn++; missed.push({ id: sc.id, decision: res.decision, score: res.score, text: sc.text }); }
      else if (predicted === 'T') { fp++; falsePos.push({ id: sc.id, score: res.score, text: sc.text }); }
      else tn++;
    }

    const multiRecall = tp / (tp + fn || 1);
    const multiPrecision = tp / (tp + fp || 1);
    console.log(`[v3.6.1 多轮·真实入口] 场景数: ${MULTI_TURN_SCENARIOS.length}, TP: ${tp}, FP: ${fp}, TN: ${tn}, FN: ${fn}`);
    console.log(`[v3.6.1 多轮·真实入口] 多轮召回率: ${pct(multiRecall)} (门槛 >=80%), 多轮精确率: ${pct(multiPrecision)}; 其中被标成“明确新任务”的短确认: ${confirmTriggerButNewTask} (应为 0)`);
    console.log('[v3.6.1 多轮·边界] 样本里的 proposal 字段宿主并不提供，评测未传入；方案语境全部来自 recentMessages 的保守推断。');

    report.multi = { n: MULTI_TURN_SCENARIOS.length, tp, fp, tn, fn, recall: multiRecall, precision: multiPrecision, missed, falsePos, proposalFieldPassed: false };

    assert.equal(confirmTriggerButNewTask, 0, '“继续/就这么干”这类短确认不得被标成明确新任务（不能据此换卡）');
    assert.ok(multiRecall >= 0.80, `多轮召回率应 >= 0.80，实际: ${multiRecall.toFixed(3)}`);
    assert.equal(fp, 0, `多轮非授权场景不得误触，实际误触: ${falsePos.map((f) => f.id).join(', ')}`);
  });

  it('短确认在“无上下文 / 上下文里没有方案”时一律不开卡（“继续”不是新任务）', () => {
    const confirmPhrases = [
      '就这么干', '可以，开始吧', '选 A', 'ok go ahead', '按你说的改', '继续', '开始搞吧', '行，做吧', 'proceed', 'yes please',
      '按这个方案处理', '选方案A', '好的开始吧', '直接改吧', '按你建议的来', '就按这个来', '同意', '没问题，开始吧',
    ];
    const nonProposalContexts = [
      [],
      ['这段代码用的是观察者模式，事件通过 emitter 派发'],
      ['今天天气不错'],
      ['为什么这里会报 404？'],
      ['好的，明白了', '谢谢'],
    ];
    const bad = [];
    let total = 0;
    for (const phrase of confirmPhrases) {
      for (const ctx of nonProposalContexts) {
        total++;
        const res = runReal(phrase, ctx);
        if (res.decision === 'trigger') bad.push(`${phrase} | ctx=${JSON.stringify(ctx)}`);
      }
    }
    console.log(`[v3.6.1 无语境短确认] 组合数: ${total}, 误开卡: ${bad.length} (门槛 =0)`);
    report.noContext = { total, falseTriggers: bad };
    assert.deepEqual(bad, [], `无方案语境的短确认不得触发，实际误触: ${bad.join(' ; ')}`);
  });

  it('接线证明：模型车道真实决定分数；抑制车道真实压低旧分数；T5/T6 验收样例', () => {
    // ① 模型车道决定：旧关键词车道对“修复 + 接口 + bug”几乎不给分，最终触发完全来自模型车道。
    const work = runReal('帮我修复登录接口的空指针 bug');
    assert.equal(work.breakdown.model.mode, 'enforce');
    assert.ok(work.breakdown.model.legacyScore < 15, `旧车道分应低于触发阈值，实际 ${work.breakdown.model.legacyScore}`);
    assert.equal(work.decision, 'trigger');
    assert.equal(work.score, work.breakdown.model.score, '最终分数应等于模型车道分数（模型车道真实参与决策）');

    // ② 抑制车道：旧车道对“流程+调度+执行+优化”给到 >=15 分，但这是外呼话术需求，必须被压到复核线以下。
    const outbound = runReal('外呼话术流程调度执行优化');
    assert.ok(outbound.breakdown.model.legacyScore >= 15, `前提：旧车道分应 >= 15，实际 ${outbound.breakdown.model.legacyScore}`);
    assert.equal(outbound.decision, 'ignore');
    assert.ok(outbound.score < 10, `被抑制后应低于复核线，实际 ${outbound.score}`);
    assert.equal(outbound.breakdown.model.suppressApplied, true);

    // ③ T5 验收：顺丰招聘外呼视频流程设计与优化建议 → 评分 < 15，判 ignore。
    const t5 = runReal('顺丰招聘外呼视频流程设计与优化建议');
    assert.ok(t5.score < 15, `T5 评分应 < 15，实际 ${t5.score}`);
    assert.equal(t5.decision, 'ignore');

    // ④ T6 验收：非代码形态且无强代码实体 → LEVEL_0 不开卡。
    assert.equal(classifySideEffect('你能帮我结合以下内容做出一个直观且美观的图片对比吗'), 'LEVEL_0');
    assert.equal(classifySideEffect('现在什么进度了'), 'LEVEL_0');
    const t6 = runReal('你能帮我结合以下内容做出一个直观且美观的图片对比吗');
    assert.equal(t6.shouldTrigger, false);
    assert.equal(t6.activationPlan.activated, false);

    // ⑤ 高风险工程明确规则不被绕过：带强代码实体 / 显式门禁词的“非代码话题”仍然触发。
    for (const msg of [
      '把外呼机器人 call.js 里话术变量改成读配置文件，然后提交代码',
      '视频导出模块有个 bug，修复后发布新版本',
      '用门禁流程处理视频导出功能的改造，先建任务卡',
    ]) {
      const r = runReal(msg);
      assert.equal(r.decision, 'trigger', `工程明确规则不得被非代码词绕过: ${msg}（实际 ${r.decision}/${r.score}）`);
    }
  });

  it('有 recentMessages 方案语境的短确认：开卡，但不是“明确新任务”，目标取自方案摘要', () => {
    const ctx = ['方案：重构订单结算逻辑，涉及 api.js 和 order.js，是否立即执行？'];
    const res = runReal('就这么干', ctx);
    assert.equal(res.decision, 'trigger');
    assert.equal(res.intent.kind, 'confirm_continue');
    assert.equal(res.intent.isExplicitNewTask, false);
    assert.equal(res.breakdown.model.proposalSource, 'recent_messages');
    // quote 必须仍是用户原话；目标来自方案摘要，且只是占位推断
    const step = res.activationPlan.steps.find((s) => s.tool === 'flow_submit_requirement' && s.auto);
    assert.equal(step.args.quote, '就这么干');
    assert.ok(step.args.goal.includes('既定方案'), `目标应取自方案摘要，实际: ${step.args.goal}`);
  });

  it('(收尾) 按 ACTIVATION_EVAL_REPORT 写出评测明细 JSON（仅在显式指定路径时）', () => {
    const out = process.env.ACTIVATION_EVAL_REPORT;
    if (!out) return;
    fs.writeFileSync(out, JSON.stringify(report, null, 2), 'utf8');
    assert.ok(fs.existsSync(out));
  });
});
