import './_isolate-home.mjs' // 必须是第一个 import：测试永不写真实 ~/.carlos-flow
import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { detectProjectTestCommand } from '../src/card.js';
import { generateQASheet, translateGateError, deriveHumanChecklist } from '../ui/narrator.js';
import { friendlyGuidance } from '../src/friendly-guidance.js';
import { guideError } from '../src/handlers/shared.js';

describe('TASK-101 到 TASK-104 自动验证推断与质检单生成器实测', () => {
  describe('TASK-101: 工程技术栈自探测 (detectProjectTestCommand)', () => {
    it('Node.js 项目识别 package.json 中的 scripts.test', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-node-'));
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
        scripts: { test: 'vitest run' }
      }));
      const cmd = detectProjectTestCommand(tmp);
      assert.equal(cmd, 'npm test');
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('Python 项目识别 pytest.ini / tests 目录', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-python-'));
      fs.writeFileSync(path.join(tmp, 'pytest.ini'), '[pytest]\n');
      const cmd = detectProjectTestCommand(tmp);
      assert.equal(cmd, 'pytest');
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('Rust 项目识别 Cargo.toml', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-rust-'));
      fs.writeFileSync(path.join(tmp, 'Cargo.toml'), '[package]\nname = "test"');
      const cmd = detectProjectTestCommand(tmp);
      assert.equal(cmd, 'cargo test');
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('Go 项目识别 go.mod', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-go-'));
      fs.writeFileSync(path.join(tmp, 'go.mod'), 'module test\n');
      const cmd = detectProjectTestCommand(tmp);
      assert.equal(cmd, 'go test ./...');
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('无测试套件的项目安全返回 null', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-empty-'));
      const cmd = detectProjectTestCommand(tmp);
      assert.equal(cmd, null);
      fs.rmSync(tmp, { recursive: true, force: true });
    });
  });

  describe('TASK-103: 完工电子质检交付单生成 (generateQASheet)', () => {
    it('缺证据时不得伪造成 PASS，必须列出未验证项', () => {
      const mockState = {
        card: {
          goal: '重构登录模块参数校验',
          quote: '修改 auth.js 里的参数校验逻辑',
          scope: ['src/auth.js', 'src/login.js'],
          new_files: ['src/validator.js'],
          verify: { cmd: 'npm test' },
        },
        last_verify: {
          cmd: 'npm test',
          exitCode: 0,
          output_hash: 'abcdef1234567890abcdef1234567890',
        },
        audit_axes: {
          standards: { verdict: 'PASS', evidence: '代码无异味，命名规范' },
          spec: { verdict: 'PASS', evidence: '验收项全部满足' },
        },
      };

      const sheet = generateQASheet(mockState, '全部测试通过，建议合入');
      assert.ok(sheet.includes('Carlos 完工电子质检交付单'));
      assert.ok(sheet.includes('重构登录模块参数校验'));
      assert.ok(sheet.includes('src/auth.js'));
      assert.ok(sheet.includes('src/validator.js'));
      assert.ok(sheet.includes('npm test'));
      assert.ok(sheet.includes('Standards 规范轴'));
      assert.ok(sheet.includes('Spec 验收轴'));
      assert.ok(sheet.includes('未验证'), '缺证据必须显式标为未验证');
      assert.ok(!/✅ PASS/.test(sheet), '缺证据不得写出 PASS');
      assert.ok(!sheet.includes('恢复重来'), '不得承诺未实现的一键还原');
      assert.ok(sheet.includes('不会自动执行'));
      assert.ok(sheet.includes('审查员附注'));
    });

    it('证据齐备且已获 auditor PASS 时才写出 PASS', () => {
      const hash = 'a'.repeat(64);
      const mockState = {
        card: { goal: '交付单证据测试', quote: '测试', scope: ['src/a.js'], verify: { cmd: 'npm test' } },
        card_ts: 1000,
        completed_ok: true,
        verdict: 'PASS',
        verdict_role: 'auditor',
        stale: false,
        last_verify: { cmd: 'npm test', exitCode: 0, ok: true, card_ts: 1000, ts: '2026-11-22T10:00:00.000Z', output_hash: hash },
        last_falsify: {
          cmd: 'npm test',
          verdict: 'meaningful',
          ts: '2026-11-22T10:05:00.000Z',
          before: { ok: false, exitCode: 1 },
          after: { ok: true, exitCode: 0, hash },
          restore: { ok: true, checked: 1, mismatched: [] },
        },
        audit_axes: {
          standards: { verdict: 'PASS', evidence: '规范核对完成', card_ts: 1000 },
          spec: { verdict: 'PASS', evidence: '验收逐条核对完成', card_ts: 1000 },
        },
      };
      const sheet = generateQASheet(mockState, '');
      assert.ok(sheet.includes('✅ PASS'));
      assert.ok(sheet.includes('无（证据齐备）'));
    });
  });
});


describe('TASK-103b 文档卡质检单：代码检查不适用 ≠ 内容验收免检', () => {
  const sha = (c) => c.repeat(64);
  const docState = (over = {}) => {
    const digest = sha('c');
    const token = `docs/guide.md@${digest.slice(0, 12)}`;
    const evidence = `${token} 已逐条对照验收标准检查当前内容，安装与回滚说明齐全`;
    return {
      card: { kind: 'doc', goal: '补充指南文档', quote: '补充指南', scope: ['docs/guide.md'], acceptance: ['含安装说明'] },
      card_ts: 1000,
      completed_ok: true,
      verdict: 'PASS',
      verdict_role: 'auditor',
      stale: false,
      audit_axes: {
        standards: { verdict: 'PASS', card_ts: 1000, ts: 2000, evidence },
        spec: { verdict: 'PASS', card_ts: 1000, ts: 2000, evidence },
      },
      doc_acceptance: {
        kind: 'doc', code_checks: 'not_applicable', card_ts: 1000,
        content_digests: [{ path: 'docs/guide.md', sha256: digest }], sampled_at: 3000,
      },
      ...over,
    };
  };
  const unverifiedBlock = (sheet) => sheet.split('### 5. 未验证项')[1].split('### 6.')[0];

  const goodObs = () => ({ v: 1, kind: 'doc', card_ts: 1000, status: 'accepted' });

  it('证据齐备 + 本次有效现场观察的文档卡：显示代码检查不适用，且不把未跑 verify / 负对照当作未验证；PASS 来自文档内容证据', () => {
    const sheet = generateQASheet(docState(), '', { doc: goodObs() });
    assert.ok(sheet.includes('代码检查**：不适用'), '必须明示代码检查不适用');
    assert.ok(sheet.includes('负对照**：不适用'));
    assert.ok(sheet.includes('文档内容验收'));
    assert.ok(sheet.includes('✅ PASS'));
    assert.ok(sheet.includes('无（证据齐备）'));
    assert.ok(!/验证命令未执行|负对照未执行/.test(sheet), '文档卡不得因没跑 verify/负对照而被列为未验证');
    assert.ok(sheet.includes('本次导出前重新采样，内容与记录一致'));
    assert.ok(sheet.includes('审查角色'), '文案不得把角色裁定说成独立身份证明');
    assert.ok(!/独立裁定|独立审查结论/.test(sheet));
  });

  it('过绿缺口：旧 doc_acceptance + 两轴旧摘要齐、但没有本次现场观察（用户之后改了文档）→ 未验证、无 PASS，且保留历史记录并如实写未复核', () => {
    const sheet = generateQASheet(docState(), '');
    assert.ok(!/✅ PASS/.test(sheet), '缺本次可信观察不得 PASS');
    assert.ok(unverifiedBlock(sheet).includes('本次未取得可信的文档现场观察'));
    assert.ok(sheet.includes('导出时未重新采样，当前内容未复核'));
    assert.ok(sheet.includes('已记录 1 份文档的内容摘要（采样于 PASS 时刻）'), '历史 PASS 时刻记录不删除，只区分当前未复核');
    for (const [name, opt] of [
      ['传 undefined', { doc: undefined }],
      ['传 null', { doc: null }],
      ['传空对象', { doc: {} }],
      ['传字符串', { doc: 'accepted' }],
      ['别的卡', { doc: { ...goodObs(), card_ts: 999 } }],
      ['缺版本', { doc: { kind: 'doc', card_ts: 1000, status: 'accepted' } }],
      ['版本不对', { doc: { ...goodObs(), v: 2 } }],
      ['kind 不是 doc', { doc: { ...goodObs(), kind: 'code' } }],
      ['缺 card_ts', { doc: { v: 1, kind: 'doc', status: 'accepted' } }],
      ['缺 status', { doc: { v: 1, kind: 'doc', card_ts: 1000 } }],
      ['状态 pending', { doc: { ...goodObs(), status: 'pending' } }],
    ]) {
      const out = generateQASheet(docState(), '', opt);
      assert.ok(!/✅ PASS/.test(out), `${name}：不得 PASS`);
      assert.ok(/未取得可信的文档现场观察|当前文档内容未能确认/.test(unverifiedBlock(out)), `${name}：应列入未验证`);
    }
  });

  it('只有 kind:doc 不能跳过全部检查：缺内容验收记录 / 记录属于旧卡 / 摘要格式不对 → 未验证、无 PASS', () => {
    for (const [name, over, expect] of [
      ['记录缺失', { doc_acceptance: undefined }, '文档内容验收记录缺失'],
      ['记录属于旧卡', { doc_acceptance: { ...docState().doc_acceptance, card_ts: 999 } }, '文档内容验收记录缺失或不属于当前卡'],
      ['摘要不是 sha256', { doc_acceptance: { ...docState().doc_acceptance, content_digests: [{ path: 'docs/guide.md', sha256: 'xyz' }] } }, '文档内容验收记录缺失'],
      ['摘要为空', { doc_acceptance: { ...docState().doc_acceptance, content_digests: [] } }, '文档内容验收记录缺失'],
      ['记录不是文档验收', { doc_acceptance: { ...docState().doc_acceptance, code_checks: 'passed' } }, '文档内容验收记录缺失'],
    ]) {
      const sheet = generateQASheet(docState(over), '');
      assert.ok(!/✅ PASS/.test(sheet), `${name}：不得写出 PASS`);
      assert.ok(unverifiedBlock(sheet).includes(expect), `${name}：应列入未验证（${expect}）`);
    }
    const bare = generateQASheet({ card: { kind: 'doc', goal: '只有 kind', scope: ['docs/a.md'] }, card_ts: 1, completed_ok: true, verdict: 'PASS', verdict_role: 'auditor' }, '');
    assert.ok(!/✅ PASS/.test(bare), '仅凭 kind + 自报完成不得出 PASS');
    assert.ok(bare.includes('文档内容验收记录缺失'));
    assert.ok(bare.includes('结论不完整'), '两轴缺失仍列未验证');
  });

  it('两轴证据未包含文档内容摘要令牌 / 令牌对不上：未验证，不补造 PASS', () => {
    const noToken = docState();
    noToken.audit_axes.spec.evidence = '审查通过，没有引用任何内容摘要令牌';
    const sheet = generateQASheet(noToken, '');
    assert.ok(!/✅ PASS/.test(sheet));
    assert.ok(unverifiedBlock(sheet).includes('Spec 验收轴证据未绑定文档内容摘要'));
    const wrongToken = docState();
    wrongToken.audit_axes.standards.evidence = `docs/guide.md@${sha('d').slice(0, 12)} 旧内容的审查结论，内容已经变化`;
    const sheet2 = generateQASheet(wrongToken, '');
    assert.ok(!/✅ PASS/.test(sheet2));
    assert.ok(unverifiedBlock(sheet2).includes('Standards 规范轴证据未绑定文档内容摘要'));
  });

  it('执行者自批 / 未取得 PASS / 过期的文档卡仍不出 PASS', () => {
    assert.ok(!/✅ PASS/.test(generateQASheet(docState({ verdict_role: 'executor' }), '')));
    assert.ok(!/✅ PASS/.test(generateQASheet(docState({ completed_ok: false }), '')));
    assert.ok(!/✅ PASS/.test(generateQASheet(docState(), '', { stale: true })));
  });

  it('可信现场观察：accepted 才写「重新采样一致」；其它状态（changed/blocked/unknown/属于别的卡）不得 PASS', () => {
    const accepted = generateQASheet(docState(), '', { doc: goodObs() });
    assert.ok(accepted.includes('✅ PASS'));
    assert.ok(accepted.includes('本次导出前重新采样，内容与记录一致'));
    for (const doc of [
      { v: 1, kind: 'doc', card_ts: 1000, status: 'blocked' },
      { v: 1, kind: 'doc', card_ts: 1000, status: 'unknown' },
      { v: 1, kind: 'doc', card_ts: 999, status: 'accepted' },
      { v: 2, kind: 'doc', card_ts: 1000, status: 'accepted' },
      { v: 1, kind: 'code', card_ts: 1000, status: 'accepted' },
    ]) {
      const sheet = generateQASheet(docState(), '', { doc });
      assert.ok(!/✅ PASS/.test(sheet), `观察 ${JSON.stringify(doc)} 不得 PASS`);
      assert.ok(unverifiedBlock(sheet).includes('当前文档内容未能确认'));
    }
  });

  it('调用方可显式传入 PASS 时刻的 docAcceptance（state 里没有时），仍要通过同一套核对', () => {
    const state = docState({ doc_acceptance: undefined });
    const rec = docState().doc_acceptance;
    assert.ok(generateQASheet(state, '', { docAcceptance: rec, doc: goodObs() }).includes('✅ PASS'));
    assert.ok(!/✅ PASS/.test(generateQASheet(state, '', { docAcceptance: rec })), '只有记录没有现场观察 → 无 PASS');
    assert.ok(!/✅ PASS/.test(generateQASheet(state, '', { docAcceptance: { ...rec, card_ts: 7 }, doc: goodObs() })));
  });

  it('非文档卡不受影响：未跑验证仍列未验证，且不出现文档小节', () => {
    const sheet = generateQASheet({ card: { goal: '代码任务', scope: ['src/a.js'], verify: { cmd: 'npm test' } }, card_ts: 1 }, '');
    assert.ok(sheet.includes('验证命令未执行'));
    assert.ok(sheet.includes('负对照未执行'));
    assert.ok(!sheet.includes('文档内容验收'));
    assert.ok(!sheet.includes('不适用'));
  });
});


test('4c 人工点验清单：追加在质检单中，明确不影响 PASS 且不进入未验证项', () => {
  const hash = 'a'.repeat(64);
  const state = {
    card: { goal: '人工点验测试目标', quote: '测试', scope: ['src/a.js'], acceptance: ['手动确认界面'], verify: { cmd: 'npm test' } },
    card_ts: 1000,
    completed_ok: true,
    verdict: 'PASS',
    verdict_role: 'auditor',
    stale: false,
    last_verify: { cmd: 'npm test', exitCode: 0, ok: true, card_ts: 1000, ts: '2026-11-22T10:00:00.000Z', output_hash: hash },
    last_falsify: {
      cmd: 'npm test', verdict: 'meaningful', ts: '2026-11-22T10:05:00.000Z',
      before: { ok: false, exitCode: 1 }, after: { ok: true, exitCode: 0, hash },
      restore: { ok: true, checked: 1, mismatched: [] },
    },
    audit_axes: {
      standards: { verdict: 'PASS', evidence: '规范核对完成', card_ts: 1000 },
      spec: { verdict: 'PASS', evidence: '验收逐条核对完成', card_ts: 1000 },
    },
  };
  const sheet = generateQASheet(state, '');
  assert.ok(sheet.includes('### 7. 人工点验清单'));
  assert.ok(sheet.includes('不影响 PASS'));
  assert.ok(sheet.includes('不计入未验证项'));
  assert.ok(sheet.includes('人工点验测试目标'));
  const unverifiedBlock = sheet.split('### 5. 未验证项')[1].split('### 6.')[0];
  assert.ok(!unverifiedBlock.includes('人工点验清单'));
  assert.ok(sheet.includes('✅ PASS'));
});

test('4d friendlyGuidance 新增高频场景与 guide 可复制修复指令；translateGateError 新场景转调', () => {
  const scenes = ['no_card', 'auditor_readonly', 'cross_review_pending', 'verify_stale'];
  for (const scene of scenes) {
    const guide = friendlyGuidance(scene, { mode: 'guide' });
    assert.match(guide, /【发生了什么】/, scene);
    assert.match(guide, /【为什么】/, scene);
    assert.match(guide, /【你现在该怎么做】/, scene);
    assert.match(guide, /【可直接复制给 AI】/, scene);
    const pro = friendlyGuidance(scene, { mode: 'pro', technicalMessage: 'raw tech' });
    assert.match(pro, /【发生了什么】/, scene + '/pro');
    assert.ok(pro.includes('技术信息：raw tech'), scene + '/pro');
  }
  assert.match(friendlyGuidance('no_card', { mode: 'guide' }), /还没有提交任务卡哦/);
  assert.ok(!friendlyGuidance('no_card', { mode: 'pro' }).includes('还没有提交任务卡哦'));
  assert.match(translateGateError('审查者（auditor）处于只读审查模式，严禁修改文件'), /【发生了什么】/);
  assert.match(translateGateError('验证结果已过期（STALE）：验证通过后代码又有改动'), /【为什么】/);
  assert.match(guideError({ mode: 'guide', card: {}, activation_pending: [] }, '没有留痕，不能领取'), /还没有提交任务卡哦/);
  assert.match(guideError({ mode: 'guide', card: {}, activation_pending: [] }, '审查者（auditor）处于只读审查模式'), /【可直接复制给 AI】/);
});

describe('公版人工点验清单结构化与 guide/pro 文案护栏', () => {
  const makeCard = (scope, goal = '检查导出效果') => ({
    goal, quote: '测试', scope, acceptance: ['效果符合预期'], verify: { cmd: 'npm test' },
  });
  const derive = (scope, mode, extra = {}) => deriveHumanChecklist(
    makeCard(scope, extra.goal === undefined ? '检查导出效果' : extra.goal),
    { mode },
    { mode },
  );

  test('按类别派生三段式，最多2条并用目标兜底；guide/pro标签不同且空清单不渲染', () => {
    const cases = [
      [['ui/card.html'], 'ui'],
      [['src/app.js'], 'code'],
      [['src/state.js'], 'state'],
      [['docs/guide.md'], 'docs'],
      [['package.json'], 'config'],
      [['client/carlos.js'], 'cli'],
    ];
    for (const [scope, kind] of cases) {
      for (const mode of ['guide', 'pro']) {
        const items = derive(scope, mode);
        assert.equal(items.length, 2, `${kind}/${mode} 应输出类别项 + 目标兜底项`);
        assert.deepEqual(items.map((i) => i.kind), [kind, 'goal']);
        for (const item of items) {
          for (const field of ['what', 'how', 'pass']) {
            assert.ok(typeof item[field] === 'string' && item[field].trim(), `${kind}/${mode}/${field} 非空`);
          }
        }
      }
    }
    const multi = derive(['ui/card.html', 'src/state.js', 'docs/guide.md', 'package.json', 'client/carlos.js'], 'guide');
    assert.deepEqual(multi.map((i) => i.kind), ['ui', 'state'], '多类别最多取前2条');
    assert.deepEqual(derive(['docs/guide.md'], 'pro').map((i) => i.kind), ['docs', 'goal'], '不足2条用目标兜底');
    assert.deepEqual(derive(['assets/logo.bin'], 'guide').map((i) => i.kind), ['goal'], '未知类型回落目标项');
    assert.deepEqual(deriveHumanChecklist({}, { mode: 'guide' }, { mode: 'guide' }), [], '空卡返回空清单');

    const mixCard = makeCard(['src/app.js', 'docs/guide.md', 'package.json']);
    const proSheet = generateQASheet({ card: mixCard, card_ts: 1, mode: 'pro' }, '');
    assert.ok(proSheet.includes('### 7. 人工点验清单'));
    assert.ok(proSheet.includes('**核对项**') && proSheet.includes('**核对方式**') && proSheet.includes('**通过标准**'));
    assert.ok(proSheet.includes('`src/app.js`'), 'pro 应保留文件级依据');
    const guideSheet = generateQASheet({ card: mixCard, card_ts: 1, mode: 'guide' }, '');
    assert.match(guideSheet, /\*\*核对什么\*\*/);
    assert.match(guideSheet, /\*\*怎么核对\*\*/);
    assert.match(guideSheet, /\*\*怎样算通过\*\*/);
    assert.equal(guideSheet.includes('**核对项**'), false, 'guide 不得混用专家标签');
    assert.equal((guideSheet.split('### 7. 人工点验清单')[1].match(/（待人工确认）/g) || []).length, 2, '最多2条');
    assert.ok(proSheet.includes('还原不会自动执行') && guideSheet.includes('还原不会自动执行'));
    const emptySheet = generateQASheet({ card: {}, card_ts: 1, mode: 'guide' }, '');
    assert.equal(emptySheet.includes('### 7. 人工点验清单'), false, '空清单不渲染第7节');
  });

  test('用户可见文案自动护栏：guide 禁文件/命令/字段/协议/版本/内部词，pro 禁内部黑话；负例证明能拦截', () => {
    const INTERNAL_JARGON = /(?:套话|旧版本对比|合规|审计哈希|免检|验收勾选|规则拼接)/;
    const GUIDE_RULES = [
      ['文件名/后缀', /\b[\w./-]+\.(?:md|markdown|json|jsonc|js|mjs|cjs|ts|tsx|jsx|css|scss|html?|vue|svelte|ya?ml|toml|ini|conf|lock|txt|sh|ps1|cmd|bat)\b/i],
      ['命令', /(?:^|\s)(?:npm|node|git|npx|pnpm|yarn)\s+/i],
      ['字段/协议', /\b(?:scope|acceptance|new_files|card_ts|last_verify|last_falsify|audit_axes|verify\.cmd|exitCode|stdout|stderr|kind|ops|send|button|flow_[a-z_]+|carlos_[a-z_]+)\b|`|cindy_ui|_card_/i],
      ['版本号', /\b\d+\.\d+\.\d+\b/],
      ['内部治理词', INTERNAL_JARGON],
    ];
    const guideViolations = (text) => GUIDE_RULES.filter(([, re]) => re.test(String(text))).map(([name]) => name);
    const proViolations = (text) => (INTERNAL_JARGON.test(String(text)) ? ['内部治理词'] : []);

    const scopes = [
      ['ui/card.html'], ['src/app.js'], ['src/state.js'],
      ['docs/guide.md'], ['package.json'], ['client/carlos.js'],
    ];
    for (const scope of scopes) {
      const card = makeCard(scope);
      const guideSheet = generateQASheet({ card, card_ts: 1, mode: 'guide' }, '');
      const proSheet = generateQASheet({ card, card_ts: 1, mode: 'pro' }, '');
      const guideBlock = guideSheet.split('### 7. 人工点验清单')[1] || '';
      const proBlock = proSheet.split('### 7. 人工点验清单')[1] || '';
      assert.deepEqual(guideViolations(guideBlock), [], `guide 人工清单出现禁词：${scope[0]}\n${guideBlock}`);
      assert.deepEqual(proViolations(proBlock), [], `pro 人工清单出现内部黑话：${scope[0]}\n${proBlock}`);
      assert.notDeepEqual(
        deriveHumanChecklist(card, { mode: 'guide' }, { mode: 'guide' }),
        deriveHumanChecklist(card, { mode: 'pro' }, { mode: 'pro' }),
        '同一任务 guide 与 pro 文案必须不同',
      );
    }

    const badGuideSamples = [
      ['核对 CHANGELOG.md 的更新条目', '文件名/后缀'],
      ['运行 node scripts/sync-version.mjs --check', '命令'],
      ['确认 verify.cmd 与 exitCode = 0', '字段/协议'],
      ['返回 kind=verdict_pass，无 button 或 send', '字段/协议'],
      ['使用 cindy_ui_card 的 carlos_verdict_card_hero', '字段/协议'],
      ['请升级到 3.17.0 后再确认', '版本号'],
      ['确认发布说明没有旧版本对比套话', '内部治理词'],
      ['未通过时不得标记为免检或合规', '内部治理词'],
    ];
    for (const [sample, expected] of badGuideSamples) {
      assert.ok(guideViolations(sample).includes(expected), `guide 守卫应拦截 ${expected}：${sample}`);
    }
    assert.ok(proViolations('通过标准：无旧版本对比套话').includes('内部治理词'), 'pro 守卫应拦截内部规范词');
    assert.deepEqual(proViolations('通过标准：关键路径与错误处理符合验收，未引入可见回归'), [], '正常专家文案不得误报');
    assert.deepEqual(guideViolations('核对什么：最终效果是否符合你的要求；怎么核对：按目标实际操作一遍；怎样算通过：结果符合要求'), [], '正常小白文案不得误报');
  });
});
