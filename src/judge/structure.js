// 结构侵蚀与复杂度度量模块（纯函数）
// 依赖 vendor/acorn.mjs 进行 AST 解析，零新增 npm 依赖
import * as acorn from '../../vendor/acorn.mjs';

function countComplexityInAst(node) {
  let count = 0;
  function walk(n) {
    if (!n || typeof n !== 'object') return;
    switch (n.type) {
      case 'IfStatement':
      case 'ConditionalExpression':
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'CatchClause':
        count++;
        break;
      case 'LogicalExpression':
        if (n.operator === '||' || n.operator === '&&' || n.operator === '??') {
          count++;
        }
        break;
      case 'SwitchCase':
        if (n.test) count++; // default 不加圈复杂度
        break;
    }
    for (const key of Object.keys(n)) {
      if (key === 'comments' || key === 'loc') continue;
      const child = n[key];
      if (Array.isArray(child)) {
        for (const c of child) walk(c);
      } else if (child && typeof child === 'object') {
        walk(child);
      }
    }
  }
  walk(node);
  return count;
}

/**
 * 分析 diff 变更的圈复杂度增加与重复行
 * @param {string} pureDiff - git diff 输出
 * @param {string[]} scopeFiles - 目标文件列表
 * @returns {{ cc_added: number, dup_lines: number, truncated?: boolean, unanalyzable?: boolean }}
 */
export function analyzeStructure(pureDiff, scopeFiles = []) {
  const files = Array.isArray(scopeFiles) ? scopeFiles : [];
  const jsFiles = files.filter(f => typeof f === 'string' && /\.(js|mjs|cjs|jsx|ts|tsx)$/i.test(f));
  
  if (files.length > 0 && jsFiles.length === 0) {
    return { cc_added: 0, dup_lines: 0, unanalyzable: true };
  }

  if (typeof pureDiff !== 'string' || !pureDiff.trim()) {
    return { cc_added: 0, dup_lines: 0 };
  }

  const isTruncated = pureDiff.includes('Diff 补丁已折叠');

  // 提取新增的代码行 (+)
  const lines = pureDiff.split(/\r?\n/);
  const addedLines = [];
  for (const line of lines) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      const trimmed = line.slice(1).trim();
      // 忽略空行与纯注释行
      if (trimmed && !trimmed.startsWith('//') && !trimmed.startsWith('/*') && !trimmed.startsWith('*')) {
        addedLines.push(trimmed);
      }
    }
  }

  if (addedLines.length === 0) {
    return { cc_added: 0, dup_lines: 0, ...(isTruncated ? { truncated: true } : {}) };
  }

  // 1. 计算重复行 dup_lines
  const lineCountMap = new Map();
  for (const l of addedLines) {
    lineCountMap.set(l, (lineCountMap.get(l) || 0) + 1);
  }
  let dup_lines = 0;
  for (const [_, cnt] of lineCountMap) {
    if (cnt > 1) dup_lines += (cnt - 1);
  }

  // 2. 用 acorn 解析新增代码片段，计算 cc_added
  let cc_added = 0;
  const snippet = addedLines.join('\n');
  try {
    const ast = acorn.parse(snippet, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
    });
    cc_added = countComplexityInAst(ast);
  } catch {
    // 语法若不完全合法（局部代码块），回退到正则启发式统计控制流关键字
    const re = /\b(if|else\s+if|for|while|catch|case)\b|\?|\&{2}|\|{2}|\?{2}/g;
    const matches = snippet.match(re);
    cc_added = matches ? matches.length : 0;
  }

  const res = {
    cc_added,
    dup_lines
  };
  if (isTruncated) res.truncated = true;
  return res;
}
