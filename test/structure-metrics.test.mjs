import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyzeStructure } from '../src/judge/structure.js'

test('1. 单函数 8 分支新增代码解析圈复杂度', () => {
  const diff = `
--- a/src/test.js
+++ b/src/test.js
@@ -1,1 +1,10 @@
+function test(x) {
+  if (x === 1) return 1;
+  if (x === 2) return 2;
+  if (x === 3) return 3;
+  if (x === 4) return 4;
+  if (x === 5) return 5;
+  if (x === 6) return 6;
+  if (x === 7) return 7;
+  if (x === 8) return 8;
+}
`;
  const res = analyzeStructure(diff, ['src/test.js']);
  assert.equal(res.unanalyzable, undefined);
  assert.ok(res.cc_added >= 8, `圈复杂度应至少为 8，实际为: ${res.cc_added}`);
  assert.equal(res.dup_lines, 0);
});

test('2. 只改注释不增加复杂度与重复', () => {
  const diff = `
--- a/src/test.js
+++ b/src/test.js
@@ -1,1 +1,3 @@
+// 这是一个测试注释
+/* 多行注释
+ * 继续注释 */
`;
  const res = analyzeStructure(diff, ['src/test.js']);
  assert.equal(res.cc_added, 0);
  assert.equal(res.dup_lines, 0);
});

test('3. 全非 JS scope 返回 unanalyzable: true', () => {
  const diff = `
--- a/docs/README.md
+++ b/docs/README.md
@@ -1,1 +1,2 @@
+# 新增文档行
`;
  const res = analyzeStructure(diff, ['docs/README.md', 'assets/icon.png']);
  assert.equal(res.unanalyzable, true);
});

test('4. 空 diff 返回 0 且无 unanalyzable', () => {
  const res = analyzeStructure('', ['src/test.js']);
  assert.deepEqual(res, { cc_added: 0, dup_lines: 0 });
});

test('5. 截断 diff 标记 truncated: true', () => {
  const diff = `
+console.log('line 1');
+console.log('line 1');
…[Diff 补丁已折叠（超过 4KB 上限）]…
`;
  const res = analyzeStructure(diff, ['src/test.js']);
  assert.equal(res.truncated, true);
  assert.equal(res.dup_lines, 1);
});
