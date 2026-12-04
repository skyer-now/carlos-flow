#!/usr/bin/env node
// Carlos Flow 触发引擎 E2E 测试脚本
// 快速验证所有核心功能

import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { writeFileSync, unlinkSync, existsSync, mkdirSync, readdirSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 仓库根目录（本文件位于 test/ 下）
const REPO_ROOT = resolve(__dirname, '..');

// 触发引擎路径
const TRIGGER_PATH = join(REPO_ROOT, 'src', 'trigger.js');

// 状态文件路径：与 trigger.js 的 TRIGGER_HOME 保持一致
const STATE_DIR = process.env.CARLOS_FLOW_HOME
  ? process.env.CARLOS_FLOW_HOME
  : join(REPO_ROOT, '.carlos-flow');
const STATE_FILE = join(STATE_DIR, 'trigger-state.json');
// 报告路径：写入临时目录，不污染发布目录（发布目录应保持干净）
const REPORT_FILE = join(tmpdir(), 'carlos-flow-trigger-e2e-results.json');

// 清理状态文件
function clearState() {
  try {
    if (existsSync(STATE_FILE)) {
      unlinkSync(STATE_FILE);
    }
  } catch (e) {
    // 忽略
  }
}

// 测试工具 - 使用动态 import
async function loadTriggerEngine() {
  const mod = await import('file://' + TRIGGER_PATH);
  return mod.TriggerEngine;
}

// 测试结果存储
const results = {
  pass: [],
  fail: [],
  total: 0,
  warnings: []
};

let TriggerEngine = null;

// 测试用例
// 占位卡清退的真实 handler 集成探针：用临时 CARLOS_FLOW_HOME 拉起真实 MCP 工具实现，
// 不 mock 门禁状态层、不伪造 lstat。
function runRetireProbe({ seed, message, execute = true, sessionId, home: sharedHome, recentMessages = [], advanceMs = 0 }) {
  const home = sharedHome || mkdtempSync(join(tmpdir(), 'carlos-retire-'));
  const sid = sessionId || 'retire-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
  const seedLine = seed
    ? `saveState(sid, { ...defaultState(), ...${JSON.stringify(seed)} });`
    : '// 不播种：只读现有状态';
  const probe = `
import { TOOLS } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'src', 'handlers', 'infra.js')).href)};
import { loadState, saveState, defaultState } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'src', 'state.js')).href)};
const sid = ${JSON.stringify(sid)};
${seedLine}
// 仅在隔离子进程推进测试时钟，不重置真实触发历史或放宽冷却。
const realNow = Date.now;
Date.now = () => realNow() + ${JSON.stringify(advanceMs)};
const tool = TOOLS.find((t) => t.name === 'flow_trigger_check');
const response = await tool.handler({ sessionId: sid, message: ${JSON.stringify(message)}, recentMessages: ${JSON.stringify(recentMessages)}, execute: ${JSON.stringify(execute)}, cwd: process.cwd() });
const out = JSON.parse(response.content.find((part) => part.type === 'text').text);
if (out.ok !== true) throw new Error('真实 handler 返回失败：' + JSON.stringify(out));
const after = loadState(sid);
process.stdout.write(JSON.stringify({
  out,
  after: {
    hasCard: !!after.card,
    card_ts: after.card_ts,
    completed_ok: after.completed_ok,
    activation_pending: after.activation_pending,
    activation_source: after.activation_source,
  },
}));
`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    env: { ...process.env, CARLOS_FLOW_HOME: home },
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
  if (!sharedHome) { try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
  if (!r.stdout || !r.stdout.trim()) {
    return { error: (r.stderr || '').slice(0, 400) };
  }
  try {
    return JSON.parse(r.stdout.trim().split('\n').pop());
  } catch (e) {
    return { error: 'bad json: ' + String(r.stdout).slice(0, 200) };
  }
}

const RETIRE_MSG = '提交并发布，走门禁流程，审计复核任务卡派发';
// 明确新需求：带新标记 + 具体动作 + 与旧卡（src/old.js）不同的具体实体（src/metrics.js / 请求耗时统计接口）
const NEW_TASK_MSG = '新任务：新增 src/metrics.js 的请求耗时统计接口并补齐对应测试';
// 已结案卡 fixture（仅用于隔离子进程的临时家目录，不是真实卡）。字段口径对齐 completedCardEligibility：
// completed_ok + PASS + verdict_role=auditor + 派发过 + 无未决审计 + 无待补激活项。
const completedCardSeed = (over = {}) => ({
  card: { goal: '历史已完结功能', quote: '历史已完结需求', scope: ['src/old.js'], acceptance: ['done'], confirmed: true },
  card_ts: Date.now() - 360000,
  completed_ok: true,
  verdict: 'PASS',
  verdict_role: 'auditor',
  dispatch_count: 2,
  write_files: 1,
  audit_pending: null,
  activation_pending: [],
  ...over,
});
const expiredPlaceholderSeed = () => ({
  card: { goal: '占位', quote: RETIRE_MSG, scope: [], acceptance: [], confirmed: false },
  card_ts: Date.now() - 10 * 60 * 1000,
  dispatch_count: 0,
  write_files: 0,
  claimed: false,
  claimed_role: null,
  activation_pending: ['scope', 'acceptance', 'verify.cmd'],
  activation_activated: true,
  activation_source: 'auto_trigger',
});

const testCases = [
  // DynamicTriggerManager 测试
  {
    name: 'DynamicTriggerManager: 基础上限计算',
    test: () => {
      clearState();
      const engine = TriggerEngine.create();
      // 强制 session 长度为 0 且无历史
      engine.triggerManager.state.sessionStartTime = Date.now();
      engine.triggerManager.state.triggerHistory = [];
      engine.triggerManager.state.lastTriggerTime = 0;
      engine.triggerManager.state.save();
      // 传入 complexity=0 以获取纯粹基础上限
      const limit = engine.triggerManager.calculateDynamicLimit(0);
      console.log(`  [DEBUG] 基础上限: ${limit}, 预期: 5`);
      return limit === 5;
    }
  },
  {
    name: 'DynamicTriggerManager: 会话时长影响',
    test: () => {
      const engine = TriggerEngine.create();
      engine.triggerManager.reset();
      // 模拟会话时长增加
      const original = engine.triggerManager.state.sessionStartTime;
      engine.triggerManager.state.sessionStartTime = Date.now() - (2 * 60 * 60 * 1000); // 2小时
      const limit = engine.triggerManager.calculateDynamicLimit(1.0);
      const result = limit > 5 && limit <= 15;
      // 恢复
      engine.triggerManager.state.sessionStartTime = original;
      return result;
    }
  },
  {
    name: 'DynamicTriggerManager: 时间间隔检查',
    test: () => {
      const engine = TriggerEngine.create();
      engine.triggerManager.reset();
      // 重置时间
      engine.triggerManager.state.lastTriggerTime = Date.now();
      
      const config = TriggerEngine.getConfig();
      const timeSinceLastTrigger = Date.now() - engine.triggerManager.state.lastTriggerTime;
      
      if (timeSinceLastTrigger < config.minTriggerIntervalSeconds * 1000) {
        return engine.triggerManager.canTrigger().can === false;
      }
      return true;
    }
  },

  // TriggerScorer 测试（使用英文关键词）
  {
    name: 'TriggerScorer: 关键词匹配',
    test: () => {
      const engine = TriggerEngine.create();
      engine.triggerManager.reset();
      const message = 'run dispatch workflow';
      const scorer = engine.scorer;
      const { score, matchedKeywords } = scorer.calculateKeywordScore(message);
      console.log(`  [DEBUG] 关键词分数: ${score}, 匹配: ${matchedKeywords.join(', ')}`);
      return score > 0 && matchedKeywords.length > 0;
    }
  },
  {
    name: 'TriggerScorer: 上下文相关性',
    test: () => {
      const engine = TriggerEngine.create();
      engine.triggerManager.reset();
      const message = 'workflow execution';
      const scorer = engine.scorer;
      const { score, matchedContext } = scorer.calculateContextRelevance(message, { complexity: 1.2 });
      console.log(`  [DEBUG] 上下文分数: ${score}, 匹配: ${matchedContext.join(', ')}`);
      return score > 0 && matchedContext.length > 0;
    }
  },
  {
    name: 'TriggerScorer: 用户意图识别',
    test: () => {
      const engine = TriggerEngine.create();
      engine.triggerManager.reset();
      const message = 'auto execute process';
      const scorer = engine.scorer;
      const { intentType, score } = scorer.calculateUserIntent(message);
      console.log(`  [DEBUG] 意图: ${intentType}, 分数: ${score}`);
      return intentType !== 'generic' && score > 0;
    }
  },

  // TriggerDecisionEngine 测试
  {
    name: 'TriggerDecisionEngine: 触发决策',
    test: () => {
      const engine = TriggerEngine.create();
      engine.triggerManager.reset();
      const message = 'run dispatch workflow trigger carlos';
      const result = engine.shouldTrigger(message, { sessionId: 'default' });
      console.log(`  [DEBUG] 触发决策: ${result.shouldTrigger}, 评分: ${result.score}, 置信度: ${result.confidence}`);
      return result.shouldTrigger === true;
    }
  },
  {
    name: 'TriggerDecisionEngine: 非触发决策',
    test: () => {
      const engine = TriggerEngine.create();
      engine.triggerManager.reset();
      const message = 'testing';
      const result = engine.shouldTrigger(message, { sessionId: 'default' });
      return result.shouldTrigger === false;
    }
  },
  {
    name: 'TriggerDecisionEngine: 评分阈值',
    test: () => {
      const engine = TriggerEngine.create();
      engine.triggerManager.reset();
      const highMessage = 'carlos flow dispatch trigger run start execute workflow';
      const result = engine.shouldTrigger(highMessage);
      console.log(`  [DEBUG] 高评分触发: ${result.decision}, 分数: ${result.score}`);
      return result.decision === 'trigger' && result.score >= 25;
    }
  },

  // 集成测试
  {
    name: '集成测试: 完整流程',
    test: () => {
      const engine = TriggerEngine.create();
      engine.triggerManager.reset();
      
      const message = 'run dispatch flow';
      const result = engine.shouldTrigger(message, { sessionId: 'test' });
      console.log(`  [DEBUG] 第一次触发: ${result.shouldTrigger}, 评分: ${result.score}`);
      
      if (!result.shouldTrigger) return false;
      
      // 记录触发
      engine.triggerManager.recordTrigger({ impulseScore: result.score });
      
      // 检查再次触发被限制
      const secondCheck = engine.shouldTrigger(message, { sessionId: 'test' });
      console.log(`  [DEBUG] 第二次触发: ${secondCheck.shouldTrigger}, decision: ${secondCheck.decision}, reason: ${secondCheck.reason}`);
      
      const resultValue = secondCheck.decision === 'none' || 
                          secondCheck.reason.includes('限制') || 
                          secondCheck.reason.includes('时间间隔');
      console.log(`  [DEBUG] 集成测试结果: ${resultValue}`);
      return resultValue;
    }
  },

  // 配置加载测试
  {
    name: '配置加载: 默认参数',
    test: () => {
      const config = TriggerEngine.getConfig();
      return config.baseTriggerLimit === 5 && 
             config.maxTriggerLimit === 15 &&
             config.triggerThreshold === 15;
    }
  },

  // 回归测试：上限检查必须真实生效（历史 bug：曾用 0~1 加权均值与上限比较，永不触发）
  {
    name: '回归: 窗口内触发次数达上限后被拦截',
    test: () => {
      const engine = TriggerEngine.create();
      engine.triggerManager.reset();
      // canTrigger() 内部使用默认 complexity=1.0 计算上限，测试必须用相同参数
      const limit = engine.triggerManager.calculateDynamicLimit(1.0);

      // 伪造 limit 次历史触发（直接写入状态，不走 recordTrigger 的间隔限制）
      const now = Date.now();
      for (let i = 0; i < limit; i++) {
        engine.triggerManager.state.triggerHistory.push({
          timestamp: now - (i * 1000),
          impulseScore: 30,
          context: 'test',
          userResponse: 'pending'
        });
      }
      engine.triggerManager.state.lastTriggerTime = 0; // 绕过最小间隔，只测上限
      engine.triggerManager.state.save();

      const can = engine.triggerManager.canTrigger();
      console.log(`  [DEBUG] 窗口计数=${engine.triggerManager.countTriggersInWindow()}, 上限=${limit}, canTrigger=${can.can}`);
      return can.can === false && /上限/.test(can.reason || '');
    }
  },
  {
    name: '回归: 上限未达时允许触发',
    test: () => {
      const engine = TriggerEngine.create();
      engine.triggerManager.reset();
      engine.triggerManager.state.triggerHistory = [];
      engine.triggerManager.state.lastTriggerTime = 0;
      engine.triggerManager.state.save();

      const can = engine.triggerManager.canTrigger();
      console.log(`  [DEBUG] canTrigger=${can.can}, limit=${can.limit}`);
      return can.can === true;
    }
  },
  {
    name: '回归: sessionId 透传到状态层',
    test: () => {
      const engine = TriggerEngine.create('sid-A');
      const result = engine.shouldTrigger('run dispatch flow', { sessionId: 'sid-A' }, 'sid-A');
      const state = engine.triggerManager.state;
      console.log(`  [DEBUG] state.sessionId=${state.sessionId}`);
      return state.sessionId === 'sid-A';
    }
  },
  {
    name: '回归: 触发状态不写入仓库目录',
    test: () => {
      // CARLOS_FLOW_HOME 未设置时应落到 ~/.carlos-flow，而不是 cwd
      const engine = TriggerEngine.create('sid-home');
      engine.triggerManager.state.save();
      const repoLeak = join(REPO_ROOT, 'trigger-state.json');
      const homeFile = join(
        process.env.CARLOS_FLOW_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.carlos-flow'),
        'trigger-state.json'
      );
      const leaked = existsSync(repoLeak);
      const atHome = existsSync(homeFile);
      console.log(`  [DEBUG] 仓库泄漏=${leaked}, HOME命中=${atHome}`);
      return !leaked && atHome;
    }
  },
  // ---- 动态决策 → 判断 → 激活 闭环 ----
  {
    name: '激活: trigger 决策生成完整激活计划',
    test: () => {
      const sid = 'act-plan-' + Date.now();
      const engine = TriggerEngine.create(sid);
      const result = engine.shouldTrigger('run dispatch workflow', { sessionId: sid }, sid);
      const plan = result.activationPlan;
      console.log(`  [DEBUG] decision=${result.decision}, activated=${plan && plan.activated}`);
      if (!plan || plan.activated !== true) return false;
      // 必须包含：自动留痕 → 自动开卡 → 引导补齐
      const tools = plan.steps.map((s) => s.tool);
      const autoCount = plan.steps.filter((s) => s.auto === true).length;
      const manualStep = plan.steps.find((s) => s.auto === false);
      console.log(`  [DEBUG] steps=${tools.join(',')} auto=${autoCount} pending=${plan.pendingFields.join(',')}`);
      return (
        tools.includes('flow_add_user_msg') &&
        tools.includes('flow_submit_requirement') &&
        autoCount === 2 &&
        !!manualStep &&
        manualStep.needsFill.includes('scope') &&
        plan.pendingFields.length === 3 &&
        typeof plan.prompt === 'string' && plan.prompt.length > 0
      );
    }
  },
  {
    name: '激活: 非 trigger 决策不激活',
    test: () => {
      const sid = 'act-none-' + Date.now();
      const engine = TriggerEngine.create(sid);
      const result = engine.shouldTrigger('hello there', { sessionId: sid }, sid);
      const plan = result.activationPlan;
      console.log(`  [DEBUG] decision=${result.decision}, activated=${plan && plan.activated}`);
      return result.shouldTrigger === false && !!plan && plan.activated === false;
    }
  },
  {
    name: '激活: 激活动作包含 quote 锚点数据源',
    test: () => {
      const sid = 'act-anchor-' + Date.now();
      const engine = TriggerEngine.create(sid);
      const message = 'run dispatch workflow';
      const result = engine.shouldTrigger(message, { sessionId: sid }, sid);
      const step = result.activationPlan.steps.find((s) => s.tool === 'flow_add_user_msg');
      const cardStep = result.activationPlan.steps.find((s) => s.tool === 'flow_submit_requirement' && s.auto === true);
      console.log(`  [DEBUG] quote=${cardStep && cardStep.args.quote}`);
      return (
        !!step && step.args.text === message &&
        !!cardStep && cardStep.args.quote === message &&
        cardStep.args.activation === true
      );
    }
  },
  {
    name: '回归: 不同会话的触发状态互相隔离',
    test: () => {
      const a = 'iso-A-' + Date.now();
      const b = 'iso-B-' + Date.now();
      const engineA = TriggerEngine.create(a);
      // 会话 A 触发一次，撑满最短间隔
      engineA.shouldTrigger('run dispatch workflow', { sessionId: a }, a);
      const engineB = TriggerEngine.create(b);
      const resultB = engineB.shouldTrigger('run dispatch workflow', { sessionId: b }, b);
      // 两个会话应各自产生独立的状态文件（文件名带 session 哈希后缀）
      const dir = join(
        process.env.CARLOS_FLOW_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.carlos-flow'),
        'trigger-state'
      );
      const files = existsSync(dir) ? readdirSync(dir) : [];
      const aFiles = files.filter((f) => f.startsWith('iso-A-'));
      const bFiles = files.filter((f) => f.startsWith('iso-B-'));
      console.log(`  [DEBUG] B decision=${resultB.decision}, A文件=${aFiles.length}, B文件=${bFiles.length}`);
      // 会话 B 不应被会话 A 的限流影响，且两者状态文件不同
      return resultB.decision === 'trigger' && aFiles.length >= 1 && bFiles.length >= 1 &&
        aFiles[0] !== bFiles[0];
    }
  },
  {
    name: '回归: 清洗后同形的 sessionId 不共用状态文件',
    test: () => {
      // "col/a" 与 "col_a" 清洗后都变成 "col_<同一时间戳>"——
      // 必须用**同一个**时间戳，否则两次 Date.now() 相差 1ms 就不是同形，测试会假绿。
      const stamp = Date.now();
      const p = 'col/' + stamp;
      const q = 'col_' + stamp;
      const engineP = TriggerEngine.create(p);
      engineP.shouldTrigger('run dispatch workflow', { sessionId: p }, p);
      const engineQ = TriggerEngine.create(q);
      const resultQ = engineQ.shouldTrigger('run dispatch workflow', { sessionId: q }, q);
      const dir = join(
        process.env.CARLOS_FLOW_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.carlos-flow'),
        'trigger-state'
      );
      const files = existsSync(dir) ? readdirSync(dir) : [];
      // 精确匹配本次生成的文件（用同一时间戳前缀），而不是 startsWith('col_') ——
      // 后者会把历史遗留的 col_ 开头文件一并计入，可能造成「去掉哈希后缀时反而假绿」。
      const pFiles = files.filter((f) => f.startsWith('col_' + stamp));
      const distinct = new Set(pFiles).size >= 2;
      console.log(`  [DEBUG] Q decision=${resultQ.decision}, 本次col_文件数=${pFiles.length}, 目录内col_文件总数=${files.filter((f) => f.startsWith('col_')).length}`);
      // 两个同形 id 必须落在不同文件上，且互不干扰
      return distinct && resultQ.decision === 'trigger';
    }
  },
  {
    name: '回归: Windows 保留设备名不会导致状态保存异常',
    test: () => {
      // CON / NUL / AUX / COM1 在 NTFS 上即使带扩展名也无法创建；
      // 旧实现会让 writeFileSync 抛异常 → 引擎静默失效。
      const names = ['CON', 'NUL', 'aux', 'COM1'];
      const results = names.map((n) => {
        try {
          const eng = TriggerEngine.create(n + '-' + Date.now());
          eng.triggerManager.state.save();
          return true;
        } catch (e) {
          return false;
        }
      });
      console.log(`  [DEBUG] 保留名保存结果=${results.join(',')}`);
      return results.every(Boolean);
    }
  },
  {
    name: '回归: create 与 shouldTrigger 必须是同一个会话',
    test: () => {
      // 旧实现：L1 读 create(sessionId) 的状态，L2 却读 shouldTrigger 第三参的会话，
      // 不传第三参时 L2 会去读 'default'，造成跨会话历史污染。
      const sid = 'unify-' + Date.now();
      const engine = TriggerEngine.create(sid);
      const r = engine.shouldTrigger('run dispatch workflow', { complexity: 1.2 });
      console.log(`  [DEBUG] engine.sessionId=${engine.sessionId}, score=${r.score}`);
      return engine.sessionId === sid && r.score === 38;
    }
  },
  {
    name: '回归: 反馈学习只收紧不放宽（v3.6.0：负反馈不再自动抬高阈值）',
    test: () => {
      const sid = 'fb-' + Date.now();
      const engine = TriggerEngine.create(sid);
      // 先触发一次（占掉最短间隔），再验证负反馈不再自动抬高阈值（放宽），而是 adj <= 0
      const first = engine.shouldTrigger('run dispatch workflow', { sessionId: sid }, sid);
      const fb = engine.recordFeedback('negative');
      const adj = fb.thresholdAdjustment;
      console.log(`  [DEBUG] first=${first.decision}, feedbackAdj=${adj}, fb=${JSON.stringify(fb.feedback)}`);
      // v3.6.0 规则：负反馈记录成功，但阈值调整量不为正（不自动放宽）
      return first.decision === 'trigger' && adj <= 0 &&
        engine.triggerManager.state.feedback.negative === 1;
    }
  },
  {
    name: '激活: 只读调研意图不进入工作流门禁',
    test: () => {
      // 占位卡恒为 read_only 档（scope=[]），其待补项 scope/acceptance/verify.cmd
      // 对只读任务永远无法满足 → 会把会话永久锁死。所以只读意图不得激活。
      const roCases = [
        'explain how the trigger engine works',
        '请分析一下这个仓库的结构',
        '看看这个模块是干什么的',
      ];
      const mutatingCases = [
        'analyze and refactor the trigger engine',
        '分析并修复这个 bug',
      ];
      const roOk = roCases.every((m) => TriggerEngine.isReadOnlyIntent(m) === true);
      const mutOk = mutatingCases.every((m) => TriggerEngine.isReadOnlyIntent(m) === false);
      // 且实际不产生激活计划
      const sid = 'ro-' + Date.now();
      const engine = TriggerEngine.create(sid);
      const res = engine.shouldTrigger('explain how the trigger engine works', { sessionId: sid }, sid);
      const plan = res.activationPlan;
      console.log(`  [DEBUG] ro判定=${roOk} 改动词不误伤=${mutOk} plan.activated=${plan && plan.activated}`);
      return roOk && mutOk && !!plan && plan.activated === false;
    }
  },
  {
    name: '中文: 流程词能触发、普通中文需求不误触发',
    test: () => {
      // 默认词表原本只有英文（work/flow/carlos/dispatch/trigger/start/run/execute），
      // 中文需求全部 0 分 → 触发器对中文用户等于不存在。
      // 现在内置中文流程词，但必须保证普通开发需求不误触发。
      const shouldTrigger = [
        '走门禁流程，执行 dispatch 任务',
        '执行工作流',
        '开始门禁',
        '派发 executor 子代理',
        '我要走工作流审计一下这个改动',
      ];
      const shouldNotTrigger = [
        '给登录接口加一个参数校验，如果缺少参数返回 400 错误',
        '修复一下用户头像上传失败的问题',
        '帮我看下这个函数为什么超时',
        '重构一下支付模块',
        '写一个单元测试',
      ];
      const score = (m) => {
        const sid = 'cn-' + Date.now() + Math.random();
        return TriggerEngine.create(sid).shouldTrigger(m, { sessionId: sid }, sid);
      };
      const trigOk = shouldTrigger.every((m) => score(m).decision === 'trigger');
      const notOk = shouldNotTrigger.every((m) => score(m).decision !== 'trigger');
      console.log(`  [DEBUG] 中文触发=${trigOk} 普通需求不误触发=${notOk}`);
      return trigOk && notOk;
    }
  },
  {
    name: 'T5: 外呼视频流程设计与优化建议 评分 < 15 且判 ignore（流程/优化降权 + 非代码形态抑制）',
    test: () => {
      const sid = 't5-' + Date.now() + Math.random();
      const r = TriggerEngine.create(sid).shouldTrigger('顺丰招聘外呼视频流程设计与优化建议', { sessionId: sid }, sid);
      console.log(`  [DEBUG] T5 score=${r.score} decision=${r.decision} legacy=${r.breakdown.model && r.breakdown.model.legacyScore}`);
      return r.score < 15 && r.decision === 'ignore';
    }
  },
  {
    name: 'T6: 非代码话术/图片需求 LEVEL_0 不开卡；带强代码实体的同主题请求不被绕过',
    test: () => {
      const nonCode = ['你能帮我结合以下内容做出一个直观且美观的图片对比吗', '给春节活动写一段外呼话术', '现在什么进度了'];
      const code = ['把外呼机器人 call.js 里的话术变量改成读配置文件，然后提交代码', '视频导出模块有个 bug，修复后发布新版本'];
      const lv = nonCode.map((m) => TriggerEngine.classifySideEffect(m));
      const act = code.map((m) => {
        const sid = 't6-' + Date.now() + Math.random();
        return TriggerEngine.create(sid).shouldTrigger(m, { sessionId: sid }, sid);
      });
      const nonCodeOk = lv.every((x) => x === 'LEVEL_0');
      const codeOk = act.every((r) => r.decision === 'trigger' && r.activationPlan && r.activationPlan.activated === true);
      console.log(`  [DEBUG] 非代码=${JSON.stringify(lv)} 代码侧=${act.map((r) => r.decision + '/' + r.score).join(',')}`);
      return nonCodeOk && codeOk;
    }
  },
  {
    name: 'T9/T10: 线性模型真实接入评分（breakdown.model 存在，且“修复+接口+bug”由模型车道触发而非旧关键词车道）',
    test: () => {
      const sid = 't10-' + Date.now() + Math.random();
      const r = TriggerEngine.create(sid).shouldTrigger('帮我修复登录接口的空指针 bug', { sessionId: sid }, sid);
      const m = r.breakdown.model;
      console.log(`  [DEBUG] decision=${r.decision} score=${r.score} model=${JSON.stringify(m && { mode: m.mode, score: m.score, legacy: m.legacyScore })}`);
      return !!m && m.mode === 'enforce' && m.legacyScore < 15 && r.decision === 'trigger' && r.score === m.score;
    }
  },
  {
    name: '短确认：无上下文不开卡；有方案语境可开卡但不是“明确新任务”',
    test: () => {
      const a = 'sc-a-' + Date.now() + Math.random();
      const b = 'sc-b-' + Date.now() + Math.random();
      const noCtx = TriggerEngine.create(a).shouldTrigger('继续', { sessionId: a, recentMessages: [] }, a);
      const withCtx = TriggerEngine.create(b).shouldTrigger('就这么干', { sessionId: b, recentMessages: ['方案：重构订单结算逻辑，涉及 api.js 和 order.js，是否立即执行？'] }, b);
      console.log(`  [DEBUG] 无上下文=${noCtx.decision} 有方案语境=${withCtx.decision} isExplicitNewTask=${withCtx.intent && withCtx.intent.isExplicitNewTask}`);
      return noCtx.decision !== 'trigger' && withCtx.decision === 'trigger' && withCtx.intent.isExplicitNewTask === false;
    }
  },
  {
    name: '回归: trigger-config.json 词表是追加不是替换',
    test: () => {
      // 背景：配置加载原为浅合并 `{...DEFAULT_CONFIG, ...loaded}`，
      // 用户一旦写 `keywordWeights` 就会把默认词表（含内置中文流程词）**整个丢掉** ——
      // 「我只是加一个自定义词」反而让所有默认词失效，中文场景重新变回 0 分。
      // 正确语义：keywordWeights 合并（用户词覆盖同名项），词表数组追加去重。
      //
      // trigger.js 在**模块加载时**读配置，所以必须用独立进程测（换 CARLOS_FLOW_HOME）。
      const home = join(tmpdir(), `carlos-flow-cfg-${Date.now()}-${process.pid}`);
      mkdirSync(home, { recursive: true });
      writeFileSync(
        join(home, 'trigger-config.json'),
        JSON.stringify({
          keywordWeights: { '评审': 3 },
          readOnlyIntentWords: ['讲一下'],
          mutatingActionWords: ['改造一下'],
        }),
        'utf8'
      );
      const probe = `
        const { TriggerEngine } = await import(${JSON.stringify(pathToFileURL(TRIGGER_PATH).href)});
        const c = TriggerEngine.getConfig();
        console.log(JSON.stringify({
          hasBuiltinZh: c.keywordWeights['门禁'] !== undefined,
          hasBuiltinEn: c.keywordWeights['work'] !== undefined,
          hasUser: c.keywordWeights['评审'] === 3,
          roHasDefault: c.readOnlyIntentWords.includes('explain'),
          roHasUser: c.readOnlyIntentWords.includes('讲一下'),
          mutHasDefault: c.mutatingActionWords.includes('修复'),
          mutHasUser: c.mutatingActionWords.includes('改造一下'),
        }));
      `;
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
        env: { ...process.env, CARLOS_FLOW_HOME: home },
        encoding: 'utf8',
      });
      try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
      if (!r.stdout || !r.stdout.trim()) {
        console.log(`  [DEBUG] 子进程无输出: ${(r.stderr || '').slice(0, 200)}`);
        return false;
      }
      const c = JSON.parse(r.stdout.trim().split('\n').pop());
      console.log(`  [DEBUG] 配置合并: ${JSON.stringify(c)}`);
      return c.hasBuiltinZh && c.hasBuiltinEn && c.hasUser
        && c.roHasDefault && c.roHasUser && c.mutHasDefault && c.mutHasUser;
    }
  },
  {
    name: '回归: CARLOS_FLOW_HOME 的 ~ 会被展开（不落到字面 ~ 目录）',
    test: () => {
      // 背景：README 让用户写 CARLOS_FLOW_HOME=~/.carlos-flow，但此前**没有展开** ——
      // path.normalize("~/.carlos-flow") 只是把斜杠换成反斜杠，路径仍是**字面量**，
      // 于是状态/审计链被写到「当前工作目录下的一个名叫 ~ 的目录」里（Windows 实测
      // FLOW_HOME = ~\\.carlos-flow），位置诡异、极易丢失。
      const probe = `
        import fs from 'node:fs';
        import path from 'node:path';
        import os from 'node:os';
        import { pathToFileURL } from 'node:url';
        const REPO = ${JSON.stringify(REPO_ROOT)};
        const { FLOW_HOME, expandHome } = await import(pathToFileURL(REPO + '/src/state.js').href);
        const expected = path.resolve(os.homedir(), '.carlos-flow');
        // 精确比较规范化后的目标，既兼容分隔符，也拒绝同名前缀的相邻目录。
        const matchesExpected = (candidate) => path.resolve(candidate) === expected;
        console.log(JSON.stringify({
          expanded: !FLOW_HOME.startsWith('~') && !FLOW_HOME.includes('/~'),
          inHome: matchesExpected(FLOW_HOME),
          rejectsNeighbor: !matchesExpected(expandHome('~/.carlos-flow-other')),
          flowHome: FLOW_HOME,
        }));
      `;
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
        env: { ...process.env, CARLOS_FLOW_HOME: '~/.carlos-flow' },
        encoding: 'utf8',
      });
      if (!r.stdout || !r.stdout.trim()) {
        console.log(`  [DEBUG] 子进程无输出: ${(r.stderr || '').slice(0, 160)}`);
        return false;
      }
      const c = JSON.parse(r.stdout.trim().split('\n').pop());
      console.log(`  [DEBUG] ~ 展开: ${JSON.stringify(c)}`);
      return r.status === 0 && c.expanded && c.inHome && c.rejectsNeighbor;
    }
  },
  {
    name: '回归: trigger-config 非法值不弄崩触发引擎',
    test: () => {
      // 背景：配置加载原为浅合并，null / 数组 / 非法 JSON 会让 config.keywordWeights
      // 变成非法值 → buildKeywordIndex() 的 Object.entries(null) 抛 TypeError →
      // 触发引擎在该进程内**每次调用都失败**（客户端 catch 掉 → 静默失去自动触发）。
      // 现在：类型不对就丢弃用户值回退默认表；JSON 非法则整体回退并告警。
      const badConfigs = [
        '{"keywordWeights": null}',
        '{"keywordWeights": [1,2]}',
        '{"readOnlyIntentWords": "not-array"}',
        '{invalid json',
      ];
      for (const raw of badConfigs) {
        const home = join(tmpdir(), `carlos-flow-badcfg-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 7)}`);
        mkdirSync(home, { recursive: true });
        writeFileSync(join(home, 'trigger-config.json'), raw, 'utf8');
        const probe = `
          const { TriggerEngine } = await import(${JSON.stringify(pathToFileURL(TRIGGER_PATH).href)});
          const c = TriggerEngine.getConfig();
          const r = TriggerEngine.create('badcfg').shouldTrigger('走门禁流程', {});
          console.log(JSON.stringify({
            kwOk: !!(c.keywordWeights && typeof c.keywordWeights === 'object' && !Array.isArray(c.keywordWeights)),
            zh: c.keywordWeights && c.keywordWeights['门禁'] !== undefined,
            works: !!r.decision,
          }));
        `;
        const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
          env: { ...process.env, CARLOS_FLOW_HOME: home },
          encoding: 'utf8',
        });
        try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
        if (!r.stdout || !r.stdout.trim()) {
          console.log(`  [DEBUG] 子进程无输出（配置 ${raw}）: ${(r.stderr || '').slice(0, 160)}`);
          return false;
        }
        const c = JSON.parse(r.stdout.trim().split('\n').pop());
        console.log(`  [DEBUG] 配置 ${raw} → ${JSON.stringify(c)}`);
        if (!(c.kwOk && c.zh && c.works)) return false;
      }
      return true;
    }
  },
  {
    name: '回归: reset("*") 可重置全部会话状态',
    test: () => {
      const sid = 'rst-' + Date.now();
      TriggerEngine.create(sid).shouldTrigger('run dispatch workflow', { sessionId: sid }, sid);
      const dir = join(
        process.env.CARLOS_FLOW_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.carlos-flow'),
        'trigger-state'
      );
      const before = existsSync(dir) ? readdirSync(dir).length : 0;
      TriggerEngine.reset('*');
      const after = existsSync(dir) ? readdirSync(dir).length : 0;
      console.log(`  [DEBUG] reset 前=${before} 文件, 后=${after} 文件`);
      return after < before || after === 0;
    }
  },
  {
    name: '清退矩阵: 证据齐全的过期自动占位卡 → 下次检查清退并记审计',
    test: () => {
      const r = runRetireProbe({ seed: expiredPlaceholderSeed(), message: RETIRE_MSG });
      if (r.error) { console.log(`  [DEBUG] ${r.error}`); return false; }
      console.log(`  [DEBUG] out=${JSON.stringify(r.out && { activated: r.out.activated, retired: r.out.retired_placeholder })} after=${JSON.stringify(r.after)}`);
      return !!(r.out && r.out.activated === false && r.out.retired_placeholder && r.after.hasCard === false);
    },
  },
  {
    name: '清退矩阵: 未过期/已确认/已认领/已写入/已派发/缺来源 均不清退',
    test: () => {
      const variants = [
        ['未过期', { card_ts: Date.now() - 1000 }],
        ['已确认', { confirmed: true }],
        ['卡已确认', { card: { goal: 'g', quote: RETIRE_MSG, scope: [], acceptance: [], confirmed: true } }],
        ['已认领', { claimed: true, claimed_role: 'executor' }],
        ['已写入', { write_files: 1 }],
        ['已派发', { dispatch_count: 1 }],
        ['缺来源', { activation_source: undefined }],
        ['未来时间', { card_ts: Date.now() + 3600000 }],
      ];
      for (const [label, over] of variants) {
        const seed = { ...expiredPlaceholderSeed(), ...over };
        if (over.activation_source === undefined) delete seed.activation_source;
        const r = runRetireProbe({ seed, message: RETIRE_MSG });
        if (r.error) { console.log(`  [DEBUG] ${label}: ${r.error}`); return false; }
        const retired = !!(r.out && r.out.retired_placeholder);
        const stillHasCard = r.after && r.after.hasCard === true;
        if (retired || !stillHasCard) {
          console.log(`  [DEBUG] ${label} 误清退: ${JSON.stringify(r.out && r.out.retired_placeholder)} after=${JSON.stringify(r.after)}`);
          return false;
        }
      }
      return true;
    },
  },
  {
    name: '清退矩阵: execute=false 纯评分不清退、不改任务状态',
    test: () => {
      const seed = expiredPlaceholderSeed();
      const r = runRetireProbe({ seed, message: RETIRE_MSG, execute: false });
      if (r.error) { console.log(`  [DEBUG] ${r.error}`); return false; }
      return !!(r.out && r.out.activated === false && !r.out.retired_placeholder &&
        r.after.hasCard === true && r.after.card_ts === seed.card_ts);
    },
  },
  {
    name: '清退矩阵: 同一会话清退不重建，冷却内拒触，冷却后可重新触发',
    test: () => {
      const home = mkdtempSync(join(tmpdir(), 'carlos-retire-same-session-'));
      const sessionId = 'same-retire-session';
      try {
        const first = runRetireProbe({ seed: expiredPlaceholderSeed(), message: RETIRE_MSG, home, sessionId });
        if (first.error || !first.out.retired_placeholder || first.after.hasCard !== false) return false;
        const cooling = runRetireProbe({ seed: null, message: RETIRE_MSG, home, sessionId });
        if (cooling.error || cooling.out.decision !== 'throttled' || cooling.after.hasCard !== false) return false;
        const second = runRetireProbe({ seed: null, message: RETIRE_MSG, home, sessionId, advanceMs: 10 * 60 * 1000 });
        return !second.error && second.out.activated === true && second.after.hasCard === true;
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  },
  {
    name: '真实触发入口: 纯短追问仅在当前会话提供失败上下文时激活',
    test: () => {
      const plain = runRetireProbe({ seed: {}, message: 'Why???' });
      const contextual = runRetireProbe({ seed: {}, message: 'Why???', recentMessages: ['Did you change anything?', 'Still broken.'] });
      return !plain.error && !contextual.error && plain.out.activated === false && plain.after.hasCard === false &&
        contextual.out.activated === true && contextual.after.hasCard === true;
    },
  },
  {
    name: '清退矩阵: 跨会话隔离（A 的过期占位卡只在检查 A 时清退）',
    test: () => {
      const home = mkdtempSync(join(tmpdir(), 'carlos-retire-shared-'));
      const seedA = expiredPlaceholderSeed();
      try {
        const a1 = runRetireProbe({ seed: seedA, message: '今天天气怎么样', execute: false, sessionId: 'sess-A', home });
        const b1 = runRetireProbe({ seed: {}, message: RETIRE_MSG, sessionId: 'sess-B', home });
        const a2 = runRetireProbe({ seed: null, message: '今天天气怎么样', execute: false, sessionId: 'sess-A', home });
        if (a1.error || b1.error || a2.error) {
          console.log(`  [DEBUG] ${a1.error || b1.error || a2.error}`);
          return false;
        }
        const bOpened = !!(b1.out && b1.out.activated === true && !b1.out.retired_placeholder && b1.after.hasCard === true);
        const aUntouched = !!(a2.after && a2.after.hasCard === true && a2.after.card_ts === seedA.card_ts);
        if (!bOpened || !aUntouched) {
          console.log(`  [DEBUG] b1=${JSON.stringify(b1.after)} a2=${JSON.stringify(a2.after)}`);
          return false;
        }
        // 同一 HOME 下检查 A，才轮到 A 被清退
        const a3 = runRetireProbe({ seed: null, message: RETIRE_MSG, sessionId: 'sess-A', home });
        if (a3.error) { console.log(`  [DEBUG] a3 ${a3.error}`); return false; }
        return !!(a3.out && a3.out.retired_placeholder && a3.after.hasCard === false);
      } finally {
        try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    },
  },
  {
    name: '已结案任务遇到「确有不同具体实体」的明确新需求时安全换卡并成功开立新卡',
    debug: true,
    test: () => {
      const home = mkdtempSync(join(tmpdir(), 'carlos-retire-completed-'));
      const sessionId = 'completed-trans-session';
      // fixture 只写进临时 CARLOS_FLOW_HOME 的隔离子进程，不是真实卡：
      // 满足「已结案」的全部证据（PASS 由 auditor 落下、派发过、无未决审计、无待补激活项）。
      const completedSeed = completedCardSeed();
      try {
        const trans = runRetireProbe({
          seed: completedSeed,
          message: NEW_TASK_MSG,
          home,
          sessionId,
        });
        if (trans.error) {
          console.log(`  [DEBUG] trans error: ${trans.error}`);
          return false;
        }
        console.log(`  [DEBUG] completed trans out: ${JSON.stringify(trans.out)} after: ${JSON.stringify(trans.after)}`);
        const activated = trans.out && trans.out.activated === true;
        const hasNewCard = trans.after && trans.after.hasCard === true;
        const isNewCard = trans.after && trans.after.card_ts > completedSeed.card_ts;
        return activated && hasNewCard && isNewCard;
      } finally {
        try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    },
  },
  {
    name: '已结案但消息只是通用流程指令（无具体新需求对象）→ 不换卡、旧卡原样保留',
    debug: true,
    test: () => {
      const home = mkdtempSync(join(tmpdir(), 'carlos-retire-generic-'));
      const sessionId = 'completed-generic-session';
      const seed = completedCardSeed();
      try {
        // 触发引擎本身会给这句高分（含“门禁/任务卡/派发”）；换卡与否由 infra 的明确新需求判定决定，
        // 泛词不是新需求对象，必须拒绝换卡（加固后的正确结果，不得为了变绿放宽）。
        const res = runRetireProbe({ seed, message: RETIRE_MSG, home, sessionId });
        if (res.error) {
          console.log(`  [DEBUG] generic error: ${res.error}`);
          return false;
        }
        console.log(`  [DEBUG] generic out: activated=${res.out && res.out.activated} note=${res.out && res.out.note} after: ${JSON.stringify(res.after)}`);
        const notActivated = res.out && res.out.activated === false;
        const preserved = res.after && res.after.hasCard === true && res.after.card_ts === seed.card_ts && res.after.completed_ok === true;
        return notActivated && preserved;
      } finally {
        try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    },
  },
  {
    name: '未完结任务遇到新需求坚决不清退、不换卡（保护现场）',
    debug: true,
    test: () => {
      const home = mkdtempSync(join(tmpdir(), 'carlos-retire-uncompleted-'));
      const sessionId = 'uncompleted-session';
      const uncompletedSeed = {
        card: { goal: '未完成的在途任务', quote: '在途需求', scope: ['src/in-progress.js'], acceptance: ['pending'], confirmed: true },
        card_ts: Date.now() - 360000,
        completed_ok: false,
        verdict: null,
        dispatch_count: 1,
        write_files: 1,
        audit_pending: null,
      };
      try {
        const res = runRetireProbe({
          seed: uncompletedSeed,
          message: RETIRE_MSG,
          home,
          sessionId,
        });
        if (res.error) {
          console.log(`  [DEBUG] uncompleted error: ${res.error}`);
          return false;
        }
        console.log(`  [DEBUG] uncompleted out: ${JSON.stringify(res.out)} after: ${JSON.stringify(res.after)}`);
        const notActivated = res.out && res.out.activated === false;
        const resumeRequired = res.out && res.out.resume_required === true;
        const cardPreserved = res.after && res.after.hasCard === true && res.after.card_ts === uncompletedSeed.card_ts;
        return notActivated && resumeRequired && cardPreserved;
      } finally {
        try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    },
  },
  {
    name: '纯评分状态不写检查：execute:false 不改任何状态，无效新任务评分也不动旧结案卡（不是真实并发/保存失败故障测试）',
    debug: true,
    test: () => {
      const home = mkdtempSync(join(tmpdir(), 'carlos-retire-concurrency-'));
      const sessionId = 'concurrency-session';
      // 注意：本用例只验证“execute:false 的纯评分路径不写状态”。真实的等锁竞争、换卡保存失败回滚
      // 由 concurrency / 状态层专项测试覆盖（见 test:concurrency、test:cas），这里不声称模拟了真实故障。
      const completedSeed = completedCardSeed({
        card: { goal: '历史完结', quote: '历史需求', scope: ['src/done.js'], acceptance: ['done'], confirmed: true },
      });
      try {
        // 场景 A：纯评分（execute=false）不改变任何状态
        const probe = runRetireProbe({
          seed: completedSeed,
          message: RETIRE_MSG,
          execute: false,
          home,
          sessionId,
        });
        if (probe.error) {
          console.log(`  [DEBUG] concurrency error: ${probe.error}`);
          return false;
        }
        console.log(`  [DEBUG] concurrency probe out: ${JSON.stringify(probe.out)} after: ${JSON.stringify(probe.after)}`);
        const untouched = probe.after && probe.after.hasCard === true && probe.after.card_ts === completedSeed.card_ts && probe.after.completed_ok === true;
        if (!untouched) return false;

        // 场景 B：一条无效/无具体对象的“新任务”文本，同样只评分、不动旧结案卡
        // （这是评分路径的状态不写检查，不是保存失败回滚）
        const failProbe = runRetireProbe({
          seed: completedSeed,
          message: '帮我测试一个无效的新任务',
          execute: false, // 保证不执行自动写入
          home,
          sessionId,
        });
        const preserved = failProbe.after && failProbe.after.hasCard === true && failProbe.after.card_ts === completedSeed.card_ts;
        return preserved;
      } finally {
        try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    },
  },
];

// 运行测试
async function runTests() {
  console.log('\n🧪 Carlos Flow 智能触发引擎 E2E 测试\n');
  console.log('='.repeat(60));

  // 加载触发引擎
  try {
    TriggerEngine = await loadTriggerEngine();
    console.log('✅ 触发引擎加载成功');
  } catch (error) {
    console.error('❌ 触发引擎加载失败:', error.message);
    process.exit(1);
  }

  for (const { name, test, debug = false } of testCases) {
    results.total++;
    try {
      // 同步/异步支持
      const result = await test();
      if (result) {
        results.pass.push(name);
        console.log(`✅ ${name}`);
      } else {
        results.fail.push(name);
        console.log(`❌ ${name} (验证失败)`);
      }
    } catch (error) {
      results.fail.push(name);
      results.warnings.push(`${name}: ${error.message}`);
      console.log(`❌ ${name} (错误: ${error.message})`);
    }
  }

  // 输出总结
  console.log('\n' + '='.repeat(60));
  console.log('\n📊 测试总结\n');
  console.log(`总测试数: ${results.total}`);
  console.log(`✅ 通过: ${results.pass.length}`);
  console.log(`❌ 失败: ${results.fail.length}`);
  console.log(`📝 警告: ${results.warnings.length}`);
  
  const passRate = (results.pass.length / results.total * 100).toFixed(1);
  console.log(`📈 通过率: ${passRate}%`);

  if (results.fail.length > 0) {
    console.log('\n❌ 失败用例:');
    for (const name of results.fail) {
      console.log(`  - ${name}`);
    }
  }

  if (results.warnings.length > 0) {
    console.log('\n⚠️ 警告:');
    for (const warn of results.warnings) {
      console.log(`  - ${warn}`);
    }
  }

  const success = results.fail.length === 0;
  if (success) {
    console.log('\n🎉 所有测试通过！');
  } else {
    console.log('\n⚠️ 部分测试失败，请检查');
  }

  // 保存报告
  try {
    writeFileSync(REPORT_FILE, JSON.stringify(results, null, 2));
    console.log(`\n📁 详细结果已保存至: ${REPORT_FILE}`);
  } catch (e) {
    console.log(`\n⚠️ 报告保存失败: ${e.message}`);
  }

  process.exit(success ? 0 : 1);
}

// 运行测试
runTests().catch(err => {
  console.error('测试执行失败:', err);
  process.exit(1);
});
