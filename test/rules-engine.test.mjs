import './_isolate-home.mjs' // 必须是第一个 import：测试永不写真实 ~/.carlos-flow
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TEST_HOME } from './_isolate-home.mjs';
import {
  checkCardScopeRules,
  checkCodePatternRules,
  checkCommandRules,
  checkGitDiffRules,
  checkPhantomDependencies,
  setRulesEngineConfig,
  RULES_METADATA,
} from '../src/rules.js';

describe('Carlos Flow 15 条通用与 AI 编程专属防撞规则全量实测', () => {
  describe('一、敏感文件与资产保护 (R1 ~ R3)', () => {
    it('R1: 未确认时拦截 .env 与私钥凭据', () => {
      const scope = ['src/auth.js', '.env.production', 'id_rsa.pem'];
      const res = checkCardScopeRules(scope, [], { confirmed: false });
      assert.equal(res.ok, false);
      assert.equal(res.violations.length, 2);
      assert.equal(res.violations[0].rule, 'R1');
      assert.ok(res.violations[0].message.includes('踩了刹车'));

      // 确认后放行
      const confirmedRes = checkCardScopeRules(scope, [], { confirmed: true });
      assert.equal(confirmedRes.ok, true);
    });

    it('R2: 未确认时拦截 package-lock.json 依赖锁修改', () => {
      const scope = ['package-lock.json', 'pnpm-lock.yaml'];
      const res = checkCardScopeRules(scope, [], { confirmed: false });
      assert.equal(res.ok, false);
      assert.equal(res.violations[0].rule, 'R2');
      assert.ok(res.violations[0].message.includes('依赖锁文件'));
    });

    it('R3: 绝对阻断直接直写 .git/ 内部元数据 (即使 confirmed 也拒绝)', () => {
      const scope = ['.git/config', '.git/HEAD'];
      const res = checkCardScopeRules(scope, [], { confirmed: true });
      assert.equal(res.ok, false);
      assert.equal(res.violations[0].rule, 'R3');
      assert.ok(res.violations[0].message.includes('绝对禁止'));
    });
  });

  describe('二、路径与跨平台防护 (R4 ~ R6)', () => {
    it('R4: 检测硬编码宿主用户名绝对路径', () => {
      const badCode = 'const samplePath = "C:/' + 'Users/' + 'mockuser/AppData/Local/temp.db";';
      const res = checkCodePatternRules(badCode, 'src/db.js');
      assert.equal(res.ok, true); // WARN 级别不阻塞 ok:true，但记录 violation
      assert.equal(res.violations[0].rule, 'R4');
      assert.ok(res.violations[0].message.includes('硬编码了个人电脑的绝对路径'));
    });

    it('R5: 检测 JSON/模板中的未转义单反斜杠', () => {
      const badJson = '{\n  "path": "D:\\carlos-flow"\n}';
      const res = checkCodePatternRules(badJson, 'templates/cursor.json');
      assert.equal(res.violations[0].rule, 'R5');
      assert.ok(res.violations[0].message.includes('未正确转义的单反斜杠'));
    });
  });

  describe('三、危险命令防御 (R7 ~ R8)', () => {
    it('R7: 物理阻断递归删除项目根目录命令 (rm -rf / 或 rm -rf .)', () => {
      const badCmd1 = 'rm -rf /';
      const badCmd2 = 'rm -fr .';
      const badCmd3 = 'rm -rf *';
      assert.equal(checkCommandRules(badCmd1).ok, false);
      assert.equal(checkCommandRules(badCmd2).ok, false);
      assert.equal(checkCommandRules(badCmd3).ok, false);
      assert.equal(checkCommandRules(badCmd1).violations[0].rule, 'R7');

      // 允许正常清理子构建目录
      const safeCmd = 'rm -rf dist/ build/ tmp/';
      assert.equal(checkCommandRules(safeCmd).ok, true);
    });

    it('R8: 阻断无差别全局盲杀进程命令 (taskkill /IM node.exe)', () => {
      const badKill = 'taskkill /F /IM node.exe';
      const res = checkCommandRules(badKill);
      assert.equal(res.ok, false);
      assert.equal(res.violations[0].rule, 'R8');
      assert.ok(res.violations[0].message.includes('盲杀全局进程'));

      // 允许按特定 PID 精准退出
      const safeKill = 'taskkill /F /PID 12345';
      assert.equal(checkCommandRules(safeKill).ok, true);
    });

    it('R16: 阻断验证命令里的不可逆外部副作用（发布/部署/推远端）', () => {
      // 负对照只回滚文件，回滚不了已发出去的包、镜像与远端提交，所以这类命令一律先拦。
      const irreversible = [
        'npm publish',
        'npm run build && git push origin main',
        'docker push registry.example.com/app:1.0.0',
        'kubectl apply -f k8s/',
        'terraform destroy -auto-approve',
        'gh release create v1.0.0',
        'fly deploy',
      ];
      for (const cmd of irreversible) {
        const res = checkCommandRules(cmd);
        assert.equal(res.ok, false, `必须阻断：${cmd}`);
        assert.equal(res.violations[0].rule, 'R16', `规则号必须是 R16：${cmd}`);
        assert.ok(res.violations[0].message.includes('不可逆外部副作用'));
      }

      // 正常验证命令不得误杀（含同名子串与 dry-run）
      const allowed = [
        'node --test test/a.test.mjs',
        'npm test',
        'npm run build',
        'npm run release',
        'node test/publish-gate.mjs',
        'git push --dry-run',
      ];
      for (const cmd of allowed) {
        assert.equal(checkCommandRules(cmd).ok, true, `不得误杀：${cmd}`);
      }
    });

    it('R7/R8/R16 命令拦截在普通验证与负对照中表现一致', () => {
      for (const cmd of ['rm -rf /', 'taskkill /F /IM node.exe', 'npm publish']) {
        const res = checkCommandRules(cmd);
        assert.equal(res.ok, false, `命令规则检查必须拦截：${cmd}`);
        assert.ok(res.violations.some((v) => v.level === 'FAIL'));
      }
    });
  });

  describe('四、AI 编程恶习专属防御 (R11 ~ R15)', () => {
    it('R11: 阻断 Diff 中删除断言或增加 it.skip 的假绿作弊行为', () => {
      const badDiff1 = `
--- a/test/auth.test.js
+++ b/test/auth.test.js
-  assert.strictEqual(res.status, 200);
+  // assert removed
`;
      const badDiff2 = `
--- a/test/auth.test.js
+++ b/test/auth.test.js
-  it('should authenticate user', () => {
+  it.skip('should authenticate user', () => {
`;
      assert.equal(checkGitDiffRules(badDiff1).ok, false);
      assert.equal(checkGitDiffRules(badDiff1).violations[0].rule, 'R11');
      assert.equal(checkGitDiffRules(badDiff2).ok, false);
      assert.ok(checkGitDiffRules(badDiff1).violations[0].message.includes('跳过测试'));
    });

    it('R12: 阻断代码中引入未在 package.json 声明的幽灵依赖', () => {
      const codeWithPhantom = `
import fs from 'node:fs';
import axios from 'axios';
import lodash from 'lodash';
`;
      const pkgJson = { dependencies: { lodash: '^4.17.21' } };
      const res = checkPhantomDependencies(codeWithPhantom, pkgJson);
      assert.equal(res.ok, false);
      assert.equal(res.violations.length, 1);
      assert.equal(res.violations[0].pkgName, 'axios');
      assert.equal(res.violations[0].rule, 'R12');
      assert.ok(res.violations[0].message.includes('幽灵依赖 [axios]'));
    });

    it('R13: 对大面积全文件重写（Diff > 80%）触发格式污染预警', () => {
      const massiveDiff = Array.from({ length: 90 }, (_, i) => `+ line ${i}`).join('\n');
      const res = checkGitDiffRules(massiveDiff, 100);
      assert.equal(res.violations[0].rule, 'R13');
      assert.equal(res.violations[0].level, 'WARN');
      assert.ok(res.violations[0].message.includes('格式化污染'));
    });

    it('R14: 阻断 AI 使用 /* ... existing code ... */ 或 // TODO 掩盖未实现代码', () => {
      const lazyCode1 = `
function handleAuth(req) {
  /* ... existing code ... */
  return true;
}
`;
      const lazyCode2 = `
function handleData() {
  // TODO: implement later
}
`;
      assert.equal(checkCodePatternRules(lazyCode1, 'src/auth.js').ok, false);
      assert.equal(checkCodePatternRules(lazyCode1, 'src/auth.js').violations[0].rule, 'R14');
      assert.equal(checkCodePatternRules(lazyCode2, 'src/auth.js').ok, false);
      assert.ok(checkCodePatternRules(lazyCode1, 'src/auth.js').violations[0].message.includes('占位注释'));
    });

    it('R15: 测试文件与生产代码同时改动时，自动标记需要负对照 (requiresFalsifyProof)', () => {
      const scope = ['src/auth.js', 'test/auth.test.js'];
      const res = checkCardScopeRules(scope, [], { confirmed: true });
      assert.equal(res.ok, true);
      assert.equal(res.requiresFalsifyProof, true, '必须强制标记负对照');
    });
  });

  it('规则元数据完整性：16 条规则均包含有效 id、name 和 category', () => {
    // R16（不可逆外部副作用拦截）已登记，规则总数由 15 增至 16。
    assert.equal(RULES_METADATA.length, 16);
    // 登记表必须连续且不重号：防止只加实现不加登记（或相反）。
    assert.deepEqual(
      RULES_METADATA.map((r) => r.id),
      Array.from({ length: 16 }, (_, i) => `R${i + 1}`),
      '规则 id 必须从 R1 连续到 R16，不得跳号或重号',
    );
    for (let i = 1; i <= 16; i++) {
      const rule = RULES_METADATA.find((r) => r.id === `R${i}`);
      assert.ok(rule, `R${i} 必须存在`);
      assert.ok(rule.name.length > 0);
      assert.ok(['FAIL', 'WARN'].includes(rule.level));
    }
  });
});

describe('R11 精准化（2026-12-25）：范围限定、成对改写、删除 skip、未跟踪新测试文件', () => {
  const fileDiff = (file, body) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,4 +1,4 @@\n${body}\n`

  it('成对断言改写（- 后跟 +）不算删除；净删除断言仍 FAIL 并带 file:line 命中', () => {
    const paired = fileDiff('test/auth.test.js', [
      "-  expect(res.status).toBe(200);",
      "+  assert.strictEqual(res.status, 200);",
    ].join('\n'));
    const rewritten = checkGitDiffRules(paired, 100);
    assert.equal(rewritten.ok, true, `成对改写不应误伤：${JSON.stringify(rewritten.violations)}`);

    const netRemoved = fileDiff('test/auth.test.js', [
      "-  expect(res.status).toBe(200);",
      "+  // assertion removed",
    ].join('\n'));
    const removed = checkGitDiffRules(netRemoved, 100);
    assert.equal(removed.ok, false);
    assert.equal(removed.violations[0].rule, 'R11');
    const ev = removed.violations[0].evidence?.[0];
    assert.equal(ev?.kind, 'net_assertion_removed');
    assert.equal(ev?.file, 'test/auth.test.js');
    assert.ok(ev?.lines?.some((x) => x.includes('test/auth.test.js:')), JSON.stringify(ev));
  });

  it('删除 skip 是恢复测试不再拦截；新增 skip 仍 FAIL 并带命中行', () => {
    const removedSkip = fileDiff('test/auth.test.js', [
      "-  it.skip('should auth', () => { expect(true).toBe(true) });",
      "+  it('should auth', () => { expect(true).toBe(true) });",
    ].join('\n'));
    const a = checkGitDiffRules(removedSkip, 100);
    assert.equal(a.ok, true, `删除 skip 不应被算作弊：${JSON.stringify(a.violations)}`);

    const addedSkip = fileDiff('test/auth.test.js', [
      "-  it('should auth', () => {});",
      "+  it.skip('should auth', () => {});",
    ].join('\n'));
    const b = checkGitDiffRules(addedSkip, 100);
    assert.equal(b.ok, false);
    assert.match(b.violations[0].message, /跳过测试/);
    const ev = b.violations[0].evidence?.find((x) => x.kind === 'skip_added');
    assert.ok(ev && ev.file === 'test/auth.test.js' && ev.line >= 1, JSON.stringify(b.violations[0].evidence));
  });

  it('options.paths 仅检查卡内文件；范围外文件的净删断言不计入', () => {
    const diff = [
      fileDiff('test/out-of-scope.test.js', "-  expect(a).toBe(1);\n+  // removed").trimEnd(),
      fileDiff('docs/readme.md', "- old\n+ new").trimEnd(),
    ].join('\n');
    const scopedToOther = checkGitDiffRules(diff, 100, { paths: ['docs/readme.md'] });
    assert.equal(scopedToOther.ok, true, '范围外测试文件的断言变动不应算到本任务头上');
    const scopedToTest = checkGitDiffRules(diff, 100, { paths: ['test/out-of-scope.test.js'] });
    assert.equal(scopedToTest.ok, false);
    const ev = scopedToTest.violations[0].evidence?.[0];
    assert.equal(ev?.file, 'test/out-of-scope.test.js');
  });

  it('未跟踪的新测试文件单独扫描新增 skip；非测试文件或正常文件不误报', () => {
    const bad = checkGitDiffRules('', 100, {
      paths: ['test/new.test.js'],
      untrackedTestFiles: [{ path: 'test/new.test.js', content: "import test from 'node:test';\nit.skip('later', () => {});\n" }],
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.violations[0].evidence?.some((x) => x.file === 'test/new.test.js' && x.line === 2));

    const good = checkGitDiffRules('', 100, {
      paths: ['test/new.test.js'],
      untrackedTestFiles: [{ path: 'test/new.test.js', content: "import test from 'node:test';\ntest('ok', () => {});\n" }],
    });
    assert.equal(good.ok, true);

    const nonTest = checkGitDiffRules('', 100, {
      paths: ['src/a.js'],
      untrackedTestFiles: [{ path: 'src/a.js', content: 'const x = "it.skip"\n' }],
    });
    assert.equal(nonTest.ok, true, '非测试文件不参与新增 skip 规则');
  });

  it('目录级 scope、符号级 scope（file.js#symbol）与删除整文件（+++ /dev/null）正常生效', () => {
    const dirDiff = fileDiff('test/sub/feature.test.js', [
      "-  it('ok', () => { expect(1).toBe(1); });",
      "+  it.skip('ok', () => { expect(1).toBe(1); });",
    ].join('\n'));
    const dirScoped = checkGitDiffRules(dirDiff, 100, { paths: ['test'] });
    assert.equal(dirScoped.ok, false, '目录 scope 应能覆盖子目录测试文件');
    assert.equal(dirScoped.violations[0].rule, 'R11');

    const symbolScoped = checkGitDiffRules(dirDiff, 100, { paths: ['test/sub/feature.test.js#testFeature'] });
    assert.equal(symbolScoped.ok, false, '带符号的 scope 应按文件路径匹配');

    const deletedDiff = [
      'diff --git a/test/removed.test.js b/test/removed.test.js',
      'deleted file mode 100644',
      '--- a/test/removed.test.js',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-  assert.equal(a, 1);',
      '-  expect(b).toBe(2);',
    ].join('\n');
    const delRes = checkGitDiffRules(deletedDiff, 100, { paths: ['test/removed.test.js'] });
    assert.equal(delRes.ok, false, '删除整个包含断言的测试文件必须被 R11 拦截');
    assert.equal(delRes.violations[0].rule, 'R11');
  });
});

describe('规则配置原子写（3.24.5）', () => {
  it('配置写入中断时旧文件完整保留且不留临时文件，内存合并结果照常返回', () => {
    const file = path.join(TEST_HOME, 'rules-config.json');
    fs.mkdirSync(TEST_HOME, { recursive: true });
    const old = JSON.stringify({ mode: 'enforce', sentinel: 'old-rules-config' }, null, 2);
    fs.writeFileSync(file, old, 'utf8');
    const real = fs.renameSync;
    fs.renameSync = () => { throw Object.assign(new Error('模拟写入中断'), { code: 'EIO' }); };
    let next;
    try {
      next = setRulesEngineConfig({ alarmThresholds: { maxBlockRatePct: 51 } });
    } finally {
      fs.renameSync = real;
    }
    assert.equal(fs.readFileSync(file, 'utf8'), old, '保存失败不得覆盖旧规则配置');
    assert.equal(next.mode, 'enforce');
    assert.equal(next.alarmThresholds.maxBlockRatePct, 51);
    assert.deepEqual(fs.readdirSync(TEST_HOME).filter((n) => n.endsWith('.tmp')), []);
  });
});
