// Carlos Flow - FLOW_CARD parser / repair / validator.
// Node ESM. 只依赖 Node 内置模块（fs），不依赖任何第三方包。

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join, isAbsolute, resolve as pathResolve } from 'node:path';
import { classifyDocPath } from './protocol.js';
import { redact } from './redact.js';
import { UNVERIFIABLE_MAX_ITEMS, UNVERIFIABLE_ITEM_MAX } from './unverifiable.js';

export const CARD_MARKER = 'FLOW_CARD:';

// 任务卡类型：kind 只决定「怎么验收」，与风险档位（riskTier）互相独立。
//   · 缺省 / 'code'：代码卡（真实 verify + 负对照）；
//   · 'doc'：纯文档卡（免代码 verify / 负对照，范围与交叉复核照常）。
export const CARD_KINDS = ['code', 'doc'];
import { isSecretBearingPath } from './secret-paths.js'
export { isSecretBearingPath }

// 凭据级（硬敏感）：会直接触发 sensitive 档位与硬拦截。
const SENSITIVE_NAMES = new Set([
  '.env', '.env.local', '.env.development', '.env.production', '.env.test',
  'settings.json', 'settings.local.json',
  // 凭证与私钥：与 protocol.js 保持同一份口径。
  // .ssh/id_rsa、.npmrc、.aws/credentials 这类凭证一律按敏感文件处理。
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ed448',
  '.npmrc', '.netrc', '.pgpass', 'credentials', 'known_hosts', 'authorized_keys',
]);

// 元数据级（需确认、可放行）：依赖清单 / 容器与构建定义。
// 这些是高影响配置但不是凭据——改 package.json 的 scripts.test 是 Node 项目的日常操作，
// 和 .env / id_rsa 放同一档会把正常开发卡死（2026-12 实测反馈）。
// 现在它们不再进 sensitive 档位，但**改动仍需用户确认**（needsConfirm）。
const METADATA_NAMES = new Set([
  'package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml',
  'poetry.lock', 'requirements.txt',
  'dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'makefile',
]);

const SENSITIVE_SEGMENTS = new Set([
  'migrations', 'deploy', 'deployment', 'k8s', 'kube',
  '.github', '.gitlab', 'secrets', 'certs', 'terraform',
  // 凭证目录：只检查目录段，'.ssh' 能拦住 .ssh/id_rsa。
  '.ssh', '.aws', '.gnupg', '.docker', '.azure', '.gcloud',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.pem', '.key', '.p12', '.pfx', '.env',
  // 密码库与签名材料：与 protocol.js 保持一致。
  '.kdbx', '.kdb', '.gpg', '.asc', '.crt', '.cer', '.der',
]);

// 验收标准泛词（只产生 WARN，不直接阻断，避免破坏已有大量合法夹具）。
const GENERIC_ACCEPTANCE_WORDS = new Set([
  '通过', '已通过', '测试通过', '验证通过', '完成', '已完成',
  'done', 'ok', 'okay', 'pass', 'passed', 'success', 'yes',
  'x', 'a', 'y', '是', '好', '好的', '可以', '正常', '无异常', '没问题',
]);

function isGenericAcceptanceItem(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase().replace(/[\s。.!！?？]+$/g, '');
  if (!s) return false;
  return GENERIC_ACCEPTANCE_WORDS.has(s) || s.length <= 2;
}

/** 元数据级路径：依赖清单 / 容器与构建定义（需用户确认，可放行）。 */
export function isMetadata(rel) {
  if (typeof rel !== 'string' || rel.length === 0) return false;
  const normalized = rel.replace(/\\/g, '/').toLowerCase();
  const segments = normalized.split('/').filter((s) => s.length > 0);
  const base = segments.length ? segments[segments.length - 1] : normalized;
  return METADATA_NAMES.has(base);
}

/** 需要用户确认的路径：凭据级 ∪ 元数据级。 */
export function needsConfirm(rel) {
  return isSensitive(rel) || isMetadata(rel);
}

export function isSensitive(rel) {
  if (typeof rel !== 'string' || rel.length === 0) return false;
  const normalized = rel.replace(/\\/g, '/').toLowerCase();
  const segments = normalized.split('/').filter((s) => s.length > 0);
  const base = segments.length ? segments[segments.length - 1] : normalized;
  if (SENSITIVE_NAMES.has(base)) return true;
  // 只检查目录段（不含最后一段文件名）：参考实现 flow-gate.py 用 parts[:-1]
  for (const seg of segments.slice(0, -1)) {
    if (SENSITIVE_SEGMENTS.has(seg)) return true;
  }
  for (const ext of SENSITIVE_EXTENSIONS) {
    if (base.endsWith(ext)) return true;
  }
  return false;
}

// new_files 的路径归一化：统一分隔符、去掉前导 "./" 与结尾 "/"。
// 卡片里的路径是「仓库根相对路径」，比较前必须先归一化，
// 否则 "./a/b" 与 "a/b" 会被当成两个不同的授权。
//
// 归一化 / 判定 helper 的可见性：
//   · normalizeRelPath / isAbsoluteLikePath / escapesRootPath / resolveRelUnderRoot
//     只在本文件内使用（外部没有调用方，导出即为 Speculative Generality）；
//   · realTargetPath / checkNewFilesBoundary 有**真实调用方**
//     （src/dispatch.js 的还原边界闸、src/index.js 的派发时复核），因此导出。
function normalizeRelPath(p) {
  if (typeof p !== 'string') return ''
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

// 绝对路径判定（不依赖 node:path，card.js 保持零第三方依赖）。
//   · POSIX：/xxx
//   · Windows：C:/xxx 或 C:\xxx
//   · UNC：//server/share
function isAbsoluteLikePath(p) {
  if (typeof p !== 'string') return false;
  const s = p.replace(/\\/g, '/');
  return s.startsWith('/') || /^[A-Za-z]:\//.test(s) || /^[A-Za-z]:$/.test(s);
}

// 路径是否试图逃出根目录：出现 '..' 段即视为逃逸企图（保守拒绝）。
function escapesRootPath(p) {
  if (typeof p !== 'string') return false;
  return p.replace(/\\/g, '/').split('/').some((seg) => seg === '..');
}

// 把 root + rel 归一化成不含 '.'/'..' 的绝对形式（纯字符串实现）。
// 用于校验 new_files 解析后是否仍落在仓库根内。
//
// 绝对性必须保留：POSIX 下根是 "/repo" 时结果不能变成 "repo/..." ——
// 否则后面的真实路径解析会拿相对路径去解析，落点就判不准了。
function resolveRelUnderRoot(root, rel) {
  const base = String(root || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const joined = base + '/' + String(rel || '').replace(/\\/g, '/');
  const isAbs = joined.startsWith('/');
  const out = [];
  for (const seg of joined.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return (isAbs ? '/' : '') + out.join('/');
}

// ---- new_files 授权：唯一实现 ----------------------------------------------
//
// 为什么规则只有一份：授权规则要同时回答「路径在不在仓库内」「是不是已存在」
// 「父目录在不在」「和 scope 是不是同一路径」「大小写算不算同一个」，
// 多份副本必然漂移 —— 漂移的后果是**门禁口径自相矛盾**
//（落卡时判在仓库内、执行时判在仓库外）。
// 因此规则本体只放在这里，卡片层（validateCard）与提交层
// （src/index.js 的两条入口 / appendScope 分支）都调用同一份。
//
// 口径来源：docs/TOOL_CONTRACTS.md §3.1「新增：新文件授权（new_files）」。

// 路径键（**全仓唯一一把**，平台感知）：卡片校验层、越界检测层、scope 追加层共用。
//
// 为什么平台感知：win32 文件系统本身大小写不敏感，POSIX 敏感。
// 授权写法与落盘写法大小写不同时（授权 "Docs/Note.md"、落盘 "docs/note.md"）
// 两层必须给出同一个答案，否则已授权的文件会被误判成越界；
// 反过来在 POSIX 上，"docs/note.md" 与 "Docs/Note.md" 是**两个不同文件**，
// 折叠大小写会把真的越界当成授权内 —— 门禁只能收紧，不能放宽。
// 所以：win32 折叠大小写，其它平台原样保留。
export function pathKey(p) {
  const raw = String(p === null || p === undefined ? '' : p).replace(/\\/g, '/');
  const isAbs = raw.startsWith('/');
  const out = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!isAbs) out.push('..');
      continue;
    }
    out.push(seg);
  }
  const norm = (isAbs ? '/' : '') + out.join('/');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

// 根路径前缀：拼接子路径时避免出现重复斜杠。
function rootPrefix(rootKeyValue) {
  return rootKeyValue.endsWith('/') ? rootKeyValue : rootKeyValue + '/';
}

// 目标路径的**真实落点**：沿途的符号链接 / junction 全部解析后的路径。
// 目标本身不存在时，用「最深的已存在祖先」的真实路径 + 余下路径段拼出。
//
// 返回 { path } 表示解析成功；返回 { error } 表示解析失败（非「不存在」），
// 调用方按保守口径拒绝 —— 解析不出来就证明不了落在仓库内。
//
// 为什么是**一份**：卡片层（授权路径的真实边界判定）与还原层（写回/删除前的
// 边界闸）都要回答「这条路径真实落在哪里」。两份实现一旦漂移，就会出现
// 「落卡时判定在仓库内、执行/还原时判定在仓库外」这种自相矛盾。
// src/dispatch.js 的 restoreGuard 调用这一份。
export function realTargetPath(target) {
  const raw = String(target === null || target === undefined ? '' : target).replace(/\\/g, '/');
  if (!raw) return { error: '无法定位已存在的祖先目录：' + String(target) };
  let cur = raw;
  const tail = [];
  for (;;) {
    // 盘符根要用 "C:/" 探测（"C:" 是「当前盘目录」，不是盘根）。
    const probe = /^[A-Za-z]:$/.test(cur) ? cur + '/' : cur;
    try {
      // Windows 原生解析同时展开 8.3 短名，避免同一位置在根与目标两侧得到不同字符串。
      const real = fs.realpathSync.native(probe);
      let out = real.replace(/\\/g, '/');
      for (const seg of tail) out = out.replace(/\/+$/, '') + '/' + seg;
      return { path: out };
    } catch (e) {
      const code = e && e.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { error: (e && e.message) ? e.message : String(e) };
      }
    }
    const idx = cur.lastIndexOf('/');
    if (idx < 0) break; // 单段相对路径：没有父目录可退
    const parent = idx === 0 ? cur.slice(0, 1) : cur.slice(0, idx);
    if (parent === cur) break;
    tail.unshift(cur.slice(idx + 1));
    cur = parent;
  }
  return { error: '无法定位已存在的祖先目录：' + String(target) };
}

// 仓库边界的**真实路径**判定：符号链接 / junction 逃逸防线。
//
// 目标路径按「沿途全部解析」后的真实落点判定是否仍在仓库根内：
// 父目录是符号链接或 junction 且指向仓库外时必须拒绝（否则文件会落到仓库外）。
// 真实路径解析失败（权限不足 / 特殊文件系统）按保守口径拒绝。
function realBoundaryCheck(rootAbs, targetAbs) {
  let rootReal = null;
  try {
    rootReal = fs.realpathSync.native(rootAbs);
  } catch (e) {
    return {
      ok: false,
      reason:
        '无法解析仓库根的真实路径（按保守口径拒绝）：' +
        ((e && e.message) ? e.message : String(e)),
    };
  }
  const target = realTargetPath(targetAbs);
  if (target.error) {
    return {
      ok: false,
      reason: '新文件授权路径无法解析真实路径（按保守口径拒绝）：' + target.error,
    };
  }
  const rootRealKey = pathKey(rootReal);
  const targetRealKey = pathKey(target.path);
  if (
    targetRealKey !== rootRealKey &&
    !targetRealKey.startsWith(rootPrefix(rootRealKey))
  ) {
    return {
      ok: false,
      reason:
        '新文件授权路径经符号链接或 junction 落在仓库之外：' +
        targetRealKey,
    };
  }
  return { ok: true };
}

// 已登记的新文件授权的**真实路径复核**（派发时用）。
//
// 为什么需要：授权（落卡）与执行（派发）之间可能隔很久 —— 期间授权路径的
// 父目录可能被换成指向仓库外的符号链接 / junction。落卡时安全，执行时
// 文件已经写到仓库外了。
// 口径与落卡时**完全一致**（同一份 realBoundaryCheck）：解析不出真实路径
// 一律按保守口径拒绝，宁可不派发，也不能把文件写到仓库外。
//
// 真实调用方：src/index.js 的 flow_dispatch（派发前复核已登记的 new_files）。
export function checkNewFilesBoundary(root, files) {
  const rootNorm =
    typeof root === 'string'
      ? root.trim().replace(/\\/g, '/').replace(/\/+$/, '')
      : '';
  if (!rootNorm) {
    return {
      ok: false,
      reason:
        '新文件授权复核缺少仓库根上下文（无法判定路径是否落在仓库内），按保守口径拒绝',
    };
  }
  if (!Array.isArray(files) || files.length === 0) return { ok: true };
  const rootKey = pathKey(rootNorm);
  for (const p of files) {
    if (typeof p !== 'string' || !p.trim()) {
      return { ok: false, reason: '新文件授权复核遇到无效路径：' + String(p) };
    }
    const rel = normalizeRelPath(p);
    if (!rel || /[*?]/.test(rel) || isAbsoluteLikePath(rel) || escapesRootPath(rel)) {
      return {
        ok: false,
        reason: '新文件授权路径必须是仓库内相对路径：' + p,
      };
    }
    const resolved = resolveRelUnderRoot(rootNorm, rel);
    const key = pathKey(resolved);
    if (!(key === rootKey || key.startsWith(rootPrefix(rootKey)))) {
      return {
        ok: false,
        reason: '新文件授权路径越出仓库（必须是仓库内相对路径）：' + p,
      };
    }
    const boundary = realBoundaryCheck(rootNorm, resolved);
    if (!boundary.ok) return { ok: false, reason: boundary.reason };
  }
  return { ok: true };
}

// 用户原话定位：与 quote 锚点**同一口径**（归一化空白后做子串匹配）。
function normalizeAnchor(text) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
}

function anchoredInUserWords(reason, userMessages) {
  const target = normalizeAnchor(reason);
  if (!target) return false;
  const msgs = Array.isArray(userMessages) ? userMessages : [];
  for (const m of msgs) {
    if (normalizeAnchor(m).indexOf(target) !== -1) return true;
  }
  return false;
}

/** 新文件授权说明锚定：与 quote 同一「用户原话归一化子串」口径。 */
export function isAnchoredInUserWords(text, userMessages) {
  return anchoredInUserWords(text, userMessages);
}

/**
 * 从**已验证用户原话**中找 quote 最长公共片段，用作修复提示候选。
 * 只读 verifiedUserMessages；不含敏感词；≤120 字；脱敏后仍须是原话真实子串，宁缺毋滥。
 */
export function findQuoteCandidate(quote, verifiedUserMessages) {
  const needle = normalizeAnchor(quote).slice(0, 2000);
  if (needle.length < 4) return null;
  const msgs = (Array.isArray(verifiedUserMessages) ? verifiedUserMessages : [])
    .map((m) => normalizeAnchor(m).slice(0, 8000))
    .filter(Boolean);
  let best = { len: 0, end: 0, hay: '' };
  for (const hay of msgs) {
    let prev = new Uint16Array(hay.length + 1);
    let curr = new Uint16Array(hay.length + 1);
    for (let i = 1; i <= needle.length; i++) {
      const ch = needle[i - 1];
      let rowMax = 0;
      let rowEnd = 0;
      for (let j = 1; j <= hay.length; j++) {
        if (ch === hay[j - 1]) {
          const v = prev[j - 1] + 1;
          curr[j] = v;
          if (v > rowMax) { rowMax = v; rowEnd = j; }
        } else curr[j] = 0;
      }
      if (rowMax > best.len) best = { len: rowMax, end: rowEnd, hay };
      const tmp = prev; prev = curr; curr = tmp;
      curr.fill(0);
    }
  }
  if (best.len < 4) return null;
  const rawCandidate = best.hay.slice(best.end - best.len, best.end).trim();
  const candidate = redact(rawCandidate).replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!candidate) return null;
  const stillAnchored = msgs.some((m) => m.indexOf(candidate) !== -1);
  return stillAnchored ? candidate : null;
}

/**
 * quote 锚点检查（validateCard 与主提交预检共用）。
 * 数据源为空/未命中时返回 reason / finding / diagnostic（含可选 candidate_quote）。
 */
export function checkQuoteAnchor(quote, userMessages, verifiedUserMessages = []) {
  const qNorm = normalizeAnchor(quote);
  if (!qNorm) return null;
  const msgs = Array.isArray(userMessages) ? userMessages : [];
  const nonEmptyMsgs = msgs.filter((m) => normalizeAnchor(m) !== '');
  for (const m of msgs) {
    if (normalizeAnchor(m).indexOf(qNorm) !== -1) return null;
  }
  const sourceEmpty = nonEmptyMsgs.length === 0;
  const diagnostic = {
    source: sourceEmpty ? 'empty' : 'not_found',
    message_count: nonEmptyMsgs.length,
    quote_chars: qNorm.length,
  };
  if (sourceEmpty) {
    return {
      reason: 'quote 锚点校验失败：用户原话数据源为空（未登记用户消息或读取失败），无法定位 quote；请先登记用户原话或由宿主注入后重新提交',
      finding: 'quote 无法定位：用户原话数据源为空（未登记任何用户消息或读取失败）',
      diagnostic,
    };
  }
  const candidate = findQuoteCandidate(qNorm, verifiedUserMessages);
  if (candidate) diagnostic.candidate_quote = candidate;
  const candidateHint = candidate
    ? `；可从已验证用户原话逐字复制候选片段：${candidate}`
    : '';
  return {
    reason: `quote 锚点校验失败：quote 未出现在已登记的 ${nonEmptyMsgs.length} 条用户原话中；请逐字摘录用户原话片段后重新提交${candidateHint}`,
    finding: `quote 无法在用户原话中定位（已登记 ${nonEmptyMsgs.length} 条用户原话，均不包含该片段）`,
    diagnostic,
  };
}

// new_files 授权：前置条件（确认 / 仓库根 / scope / 授权说明 / 数组形状）。
//
// 拆出来是为了让主流程 validateNewFiles 只剩「逐项路径规则 + 锚定」两件事。
// 返回 { ok:true, ctx } 或 { ok:false, reason, findings }。
function newFilesPreconditions(raw, scope, root, opts) {
  const findings = [];
  const reject = (reason, detail) => {
    if (detail) findings.push(detail);
    return { ok: false, reason: reason, findings: findings };
  };

  // ① 授权许可检查：若显式传了 newFilesAllowed: false 或 confirmed: false 则拒绝
  if (opts.newFilesAllowed === false || (opts.confirmed !== undefined && opts.confirmed === false)) {
    return reject(
      '新文件授权未获规则许可',
      '新文件授权未获许可',
    );
  }

  // ② 仓库根是**硬上下文**：缺了就无法判定「是否落在仓库内」→ 保守拒绝。
  const rootRaw = typeof root === 'string' ? root.trim() : '';
  if (!rootRaw) {
    return reject(
      '新文件授权校验缺少仓库根上下文（无法判定路径是否落在仓库内），按保守口径拒绝',
      '缺少仓库根上下文',
    );
  }
  const rootNorm = rootRaw.replace(/\\/g, '/').replace(/\/+$/, '');
  const rootKey = pathKey(rootNorm);

  // ③ scope 可以为空：纯新项目（空目录）本来就没有已存在文件。
  //    空 scope 不授予任何其他路径，只按 newFiles 的逐项路径规则精确授权新文件；
  //    文档卡仍额外过文档白名单（checkNewFileEntry 的 docOnly 分支）。
  const scopeArr = Array.isArray(scope) ? scope : [];

  // ④ 授权说明必须非空。
  const reason = typeof opts.reason === 'string' ? opts.reason.trim() : '';
  if (!reason) {
    return reject(
      '新文件授权必须提供非空授权说明 newFilesReason',
      '新文件授权缺少授权说明',
    );
  }

  // ⑤ 数组本身必须是非空路径数组。
  if (!Array.isArray(raw) || raw.length === 0) {
    return reject(
      '新文件授权必须是非空路径数组（newFiles）',
      'newFiles 必须是非空路径数组',
    );
  }

  const scopeKeys = new Set();
  for (const p of scopeArr) {
    if (typeof p !== 'string' || !p.trim()) continue;
    scopeKeys.add(pathKey(resolveRelUnderRoot(rootNorm, normalizeRelPath(p))));
  }

  return {
    ok: true,
    ctx: {
      rootNorm: rootNorm,
      rootKey: rootKey,
      scopeKeys: scopeKeys,
      reason: reason,
      findings: findings,
    },
  };
}

// 单个新文件路径的规则判定（词法越界 / 重复 / 真实路径边界 / 磁盘状态）。
// 返回 null = 通过；否则返回 { reason, detail }。
function checkNewFileEntry(p, ctx, opts) {
  const reject = (reason, detail, fix) => ({ reason: reason, detail: detail, ...(fix ? { fix: fix } : {}) });
  const useRelativeFix = () => ({ action: 'use_relative_path', path: String(p), hint: '改为仓库内相对路径（去掉盘符/仓库根前缀与开头的斜杠）；文件已存在则放进 scope' });
  const moveToScopeFix = () => ({ action: 'move_to_scope', path: String(p), hint: '该路径已存在，请从 new_files 移到 scope 再提交' });
  const removeDuplicateFix = () => ({ action: 'remove_duplicate', path: String(p), hint: '该路径与已有范围重复，请从 new_files 删除' });
  const removeWildcardFix = () => ({ action: 'use_exact_path', path: String(p), hint: 'new_files 不支持通配符，请列出具体文件的相对路径' });
  const removeOutsideFix = () => ({ action: 'remove_outside_path', path: String(p), hint: 'new_files 只能在仓库内新建，外部或符号链接逃逸路径请移除' });

  if (typeof p !== 'string' || !p.trim()) {
    return reject('新文件授权包含无效路径', '新文件授权包含无效路径');
  }
  const rel = normalizeRelPath(p);
  if (!rel) {
    return reject('新文件授权包含无效路径', '新文件授权包含无效路径');
  }
  // 与 scope 同一口径：授权只能列字面路径，不能把通配符变成全仓授权。
  if (/[*?]/.test(rel)) {
    return reject('new_files 不支持通配符（* / ?）：' + p, '新文件授权包含通配符：' + p, removeWildcardFix());
  }
  if (isAbsoluteLikePath(rel)) {
    return reject(
      '新文件授权路径必须是仓库内相对路径：' + p,
      '新文件授权路径必须是仓库内相对路径：' + p,
      useRelativeFix(),
    );
  }
  if (escapesRootPath(rel)) {
    return reject(
      '新文件授权路径越出仓库：' + p,
      '新文件授权路径越出仓库：' + p,
      useRelativeFix(),
    );
  }
  const resolved = resolveRelUnderRoot(ctx.rootNorm, rel);
  const key = pathKey(resolved);
  if (!(key === ctx.rootKey || key.startsWith(rootPrefix(ctx.rootKey)))) {
    return reject(
      '新文件授权路径越出仓库（必须是仓库内相对路径）：' + p,
      '新文件授权路径越出仓库：' + p,
      useRelativeFix(),
    );
  }
  if (ctx.scopeKeys.has(key)) {
    return reject(
      '新文件授权路径与 scope 重复：' + p,
      '新文件授权路径与 scope 重复：' + p,
      removeDuplicateFix(),
    );
  }
  // 文档卡：每个新文件都要重新过文档白名单（后缀 + 路径保护 + 链接别名复核）。
  if (opts.docOnly === true) {
    const docBad = checkDocPathFs(ctx.rootNorm, rel, { mustExist: false });
    if (docBad) return reject('文档卡新文件不合规：' + docBad, '文档卡新文件不合规：' + docBad, { action: 'use_doc_extension', path: String(p), hint: '文档卡仅限 .md / .txt / .rst / .adoc 等文档后缀' });
  }

  // 真实路径边界：父目录是符号链接 / junction 且指向仓库外时必须拒绝。
  // 只做词法比较不够 —— 「<root>/link/new.txt」里的 link 可能是仓库外的目录。
  const boundary = realBoundaryCheck(ctx.rootNorm, resolved);
  if (!boundary.ok) {
    return reject(boundary.reason, boundary.reason, removeOutsideFix());
  }

  // 磁盘状态只在**落卡时**检查：卡片层复核时文件可能已被执行者创建。
  if (opts.existence !== false) {
    // 用 lstat（**不跟随链接**）：目标本身是符号链接时也算「已存在」——
    // 跟过去写会把内容写到链接指向的地方（仓库外）。
    let st = null;
    let exists = false;
    try {
      st = fs.lstatSync(resolved);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      if (st && st.isSymbolicLink()) {
        return reject(
          '新文件授权路径已存在且是符号链接（拒绝经链接写到别处）：' + p,
          '新文件授权路径已存在且是符号链接：' + p,
        );
      }
      if (st && st.isDirectory()) {
        return reject(
          '新文件授权路径已存在且是目录（目录请放入 scope）：' + p,
          '新文件授权路径已存在且是目录：' + p,
          moveToScopeFix(),
        );
      }
      return reject(
        '新文件授权路径已存在（已存在文件请放入 scope）：' + p,
        '新文件授权路径已存在：' + p,
        moveToScopeFix(),
      );
    }
    // 纯新项目：父目录可以尚不存在（写文件时随路径创建），
    // 但沿路径向上找到的**最近已存在祖先**必须是目录——
    // 如果已有同名普通文件占位（a.txt/b.txt 里的 a.txt 是文件）则拒绝；
    // 符号链接逃逸已由上面的 realBoundaryCheck 拦住。
    let probe = resolved;
    let ancestorOk = false;
    for (;;) {
      try {
        const st = fs.statSync(probe);
        ancestorOk = st.isDirectory();
        break;
      } catch (e) {
        if (e && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') {
          return reject(
            '新文件授权路径的父级无法解析（按保守口径拒绝）：' + p,
            '新文件授权路径的父级无法解析：' + p,
          );
        }
      }
      const idx = probe.lastIndexOf('/');
      if (idx <= 0) break;
      const parent = idx === 0 ? '/' : probe.slice(0, idx);
      if (parent === probe) break;
      probe = parent;
    }
    if (!ancestorOk) {
      return reject(
        '新文件授权路径的父级不是目录（已有同名文件占位）：' + p,
        '新文件授权路径的父级不是目录：' + p,
      );
    }
  }
  return null;
}

// new_files 授权校验（卡片层与提交层共用的唯一实现）。
//
// raw    ：待授权的新文件路径数组（仓库根相对路径）
// scope  ：既有 scope（用于重复判定 + 空 scope fail-closed）
// root   ：仓库根（**必填**：缺了就无法判定路径是否落在仓库内 → 保守拒绝）
// options：
//   confirmed   —— 用户确认；给了就必须为 true
//   reason      —— 授权说明（必填非空）
//   userMessages—— 用户原话数据源（授权说明必须能在其中定位）
//   anchor      —— 是否强制「授权说明可在用户原话中定位」（默认 true）
//   existence   —— 是否检查磁盘状态（已存在/父目录不存在）；默认 true
//
// 返回：{ ok, files, findings, reason }
export function validateNewFiles(raw, scope, root, options) {
  const opts = options || {};
  const pre = newFilesPreconditions(raw, scope, root, opts);
  if (!pre.ok) {
    return { ok: false, reason: pre.reason, findings: pre.findings, files: [] };
  }
  const ctx = pre.ctx;
  const findings = ctx.findings;

  // 逐项路径规则。
  const seen = new Set();
  const files = [];
  for (const p of raw) {
    const bad = checkNewFileEntry(p, ctx, opts);
    if (bad) {
      findings.push(bad.detail);
      return { ok: false, reason: bad.reason, findings: findings, files: [], ...(bad.fix ? { fix: bad.fix } : {}) };
    }
    const rel = normalizeRelPath(p);
    // 同一份授权列表里出现**同一个路径**（写法不同也算同一个）：
    // './a.txt' 与 'a.txt'、'a/b.txt' 与 'a\\b.txt' 归一化后是同一条授权。
    // 重复授权会让「授权了几条」「快照覆盖了哪些文件」两处口径对不上，
    // 事后无法回答「这条文件到底被哪一条授权覆盖」—— 因此直接拒绝。
    // 判定用平台感知的路径键（pathKey）：win32 上大小写不同算同一个，
    // POSIX 上大小写不同是**两个不同文件**，不算重复。
    const key = pathKey(resolveRelUnderRoot(ctx.rootNorm, rel));
    if (seen.has(key)) {
      const detail = '新文件授权里有重复路径：' + p;
      findings.push(detail);
      return { ok: false, reason: detail, findings: findings, files: [], fix: { action: 'remove_duplicate', path: String(p), hint: '同一路径重复授权，请从 new_files 删除重复项' } };
    }
    seen.add(key);
    files.push(rel);
  }

  // 授权说明必须非空。
  if (!ctx.reason || typeof ctx.reason !== 'string' || !ctx.reason.trim()) {
    findings.push('新文件授权说明为空');
    return {
      ok: false,
      reason: '新文件授权必须提供非空说明（newFilesReason），拒绝派发',
      findings: findings,
      files: [],
    };
  }

  // CF-05：授权说明必须能在真实用户原话中定位（与 quote 同级锚定）；
  // 自述 confirmed 或自报 userMessages 不能替代宿主登记的已验证原话。
  if (opts.anchor !== false && !anchoredInUserWords(ctx.reason, opts.userMessages)) {
    findings.push('新文件授权说明未在用户原话中定位');
    const candidate = findQuoteCandidate(ctx.reason, opts.verifiedUserMessages);
    if (candidate) {
      findings.push('新文件授权说明可从已验证用户原话逐字复制候选片段：' + candidate);
    }
    const candidateHint = candidate
      ? `；可从已验证用户原话逐字复制候选片段：${candidate}`
      : '';
    return {
      ok: false,
      reason: '新文件授权说明无法在用户原话中定位（需引用用户明确同意新建该文件的原话），拒绝派发' + candidateHint,
      findings: findings,
      files: [],
      fix: {
        action: 'anchor_new_files_reason',
        hint: '新文件授权说明必须引用用户明确同意新建该文件的原话片段',
        ...(candidate ? { candidate_quote: candidate } : {}),
      },
    };
  }

  return { ok: true, files: files, findings: findings, reason: ctx.reason };
}

export function riskTier(scope) {
  if (!Array.isArray(scope) || scope.length === 0) return 'read_only';
  if (scope.some((p) => isSensitive(p))) return 'sensitive';
  if (scope.length === 1) return 'single_file';
  return 'cross_module';
}

// ---- 文档卡（kind:'doc'）-----------------------------------------------------
//
// 文档卡只改变验收方式（免代码 verify / 负对照），**不放宽范围授权**：
//   · 每条 scope / new_files 路径都要重新过 protocol.js 的 classifyDocPath（后缀 + 路径保护）；
//   · 磁盘层再复核：真实落点必须仍在仓库根内，且不是符号链接 / junction / 硬链接 /
//     经别名解析到别处的路径（链接指向仓库内的代码文件同样是逃逸）；
//   · scope:[] 且没有 new_files = 零授权，直接拒绝。
//
// 返回 null = 通过；否则返回拒绝原因（人话）。
function checkDocPathFs(rootNorm, rel, opts) {
  const mustExist = !(opts && opts.mustExist === false);
  const relNorm = normalizeRelPath(rel);
  const lex = classifyDocPath(relNorm);
  if (!lex.ok) return lex.reason;
  const abs = resolveRelUnderRoot(rootNorm, relNorm);
  const boundary = realBoundaryCheck(rootNorm, abs);
  if (!boundary.ok) return boundary.reason;
  let rootReal;
  try {
    rootReal = fs.realpathSync.native(rootNorm);
  } catch (e) {
    return '无法解析仓库根的真实路径（按保守口径拒绝）：' + ((e && e.message) ? e.message : String(e));
  }
  const real = realTargetPath(abs);
  if (real.error) return '无法解析文档真实路径（按保守口径拒绝）：' + real.error;
  const expected = resolveRelUnderRoot(rootReal.replace(/\\/g, '/'), relNorm);
  if (pathKey(real.path) !== pathKey(expected)) {
    return '文档路径经符号链接 / junction / 别名解析到别处（' + real.path + '），不能按文档处理：' + rel;
  }
  let st = null;
  try {
    st = fs.lstatSync(abs);
  } catch {
    st = null;
  }
  if (!st) return mustExist ? '文档不存在：' + rel : null;
  if (st.isSymbolicLink()) return '文档是符号链接，拒绝经链接写到别处：' + rel;
  if (!st.isFile()) return '文档路径不是普通文件：' + rel;
  if (st.nlink > 1) return '文档存在硬链接（可能与代码文件共用同一份内容），拒绝：' + rel;
  return null;
}

/**
 * 文档卡的路径复核（落卡 / 领取 / 裁定三处共用的唯一口径）。
 * 注意：它只证明「卡里列的路径现在都是安全文档」，不替代范围检查与交叉复核。
 */
export function validateDocCardPaths(card, root) {
  const reject = (reason) => ({ ok: false, reason: reason, findings: [reason] });
  const rootRaw = typeof root === 'string' ? root.trim() : '';
  if (!rootRaw) return reject('文档卡校验缺少仓库根上下文（按保守口径拒绝）');
  const rootNorm = rootRaw.replace(/\\/g, '/').replace(/\/+$/, '');
  const scope = card && Array.isArray(card.scope) ? card.scope : [];
  const newFiles = card && Array.isArray(card.new_files) ? card.new_files : [];
  if (scope.length + newFiles.length === 0) {
    return reject('文档卡必须显式授权至少一个文档路径（scope:[] 且无 newFiles 视为零授权）');
  }
  for (const p of scope) {
    if (typeof p !== 'string' || !p.trim()) return reject('scope 里有空路径');
    const bad = checkDocPathFs(rootNorm, p, { mustExist: true });
    if (bad) return reject('文档卡 scope 不合规：' + bad);
  }
  for (const p of newFiles) {
    if (typeof p !== 'string' || !p.trim()) return reject('new_files 里有空路径');
    const bad = checkDocPathFs(rootNorm, p, { mustExist: false });
    if (bad) return reject('文档卡 new_files 不合规：' + bad);
  }
  return { ok: true, reason: 'ok', findings: [] };
}

// ---- 文档卡的内容基线与内容证据（只对 kind:'doc' 启用）----------------------------
//
// 为什么需要：文档卡免了代码验证，PASS 的可信度全靠「范围没被突破」+「审查看的就是当前内容」。
//   · git 只告诉我们「哪些文件是脏的」；派发前就已脏的 scope 外文件（用户自己的并行改动）
//     名字在基线里，派发后被继续改动，按文件名比对看不出来。mtime 可以回设、同精度更新、
//     文件可被删除，不能当内容边界 —— 所以这里记录内容 sha256 / 不存在 / 类型。
//   · 两轴审查的证据必须带「授权文档当前内容的摘要」，文档在审查之后再变，摘要就对不上。
// 约束：IO 全部在调用方的锁外完成；超出上限（文件数 / 单文件 / 总量）一律拒绝派发，
// 不声称支持并行脏代码，也不在读不了的时候放行。
const DOC_BASELINE_LIMITS = Object.freeze({
  files: 500,
  perFileBytes: 16 * 1024 * 1024,
  totalBytes: 128 * 1024 * 1024,
});

async function hashFileStream(abs) {
  const h = createHash('sha256');
  for await (const chunk of fs.createReadStream(abs)) h.update(chunk);
  return h.digest('hex');
}

// 单个路径的内容摘要：{ t:'file'|'absent'|'link'|'other'|'toobig'|'error', sha?, size?, why? }
//   file=普通文件（sha=内容摘要）；absent=不存在；link=符号链接（sha=链接目标的摘要，不跟随）；
//   other=目录等无法逐字节核对的类型；toobig=超过单文件上限；error=读取失败（不是「不存在」）。
async function digestEntry(rootNorm, rel) {
  const abs = resolveRelUnderRoot(rootNorm, normalizeRelPath(rel));
  let st;
  try {
    st = await fs.promises.lstat(abs);
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { t: 'absent' };
    return { t: 'error', why: (e && e.code) || String(e) };
  }
  try {
    if (st.isSymbolicLink()) {
      const target = await fs.promises.readlink(abs);
      return { t: 'link', sha: createHash('sha256').update(String(target)).digest('hex') };
    }
    if (!st.isFile()) return { t: 'other' };
    if (st.size > DOC_BASELINE_LIMITS.perFileBytes) return { t: 'toobig', size: st.size };
    return { t: 'file', sha: await hashFileStream(abs), size: st.size };
  } catch (e) {
    return { t: 'error', why: (e && e.code) || String(e) };
  }
}

function sameDigest(a, b) {
  return !!a && !!b && a.t === b.t && (a.sha || '') === (b.sha || '');
}

const keyOf = (p) => pathKey(normalizeRelPath(p));

/**
 * 派发时捕获文档卡基线（锁外 IO）。
 *   baselineFiles ：派发时的 git 改动清单（仓库根相对路径）
 *   allowedFiles  ：本卡授权的文件（scope + new_files）
 * 返回 { ok:true, baseline } 或 { ok:false, reason }。
 * baseline.outside = 派发前就脏的 scope 外文件 → 内容摘要；baseline.docs = 授权文档此刻的摘要。
 */
export async function captureDocBaseline(root, baselineFiles, allowedFiles) {
  const rootNorm = String(root || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!rootNorm) return { ok: false, reason: '缺少仓库根上下文，无法建立文档卡基线' };
  const allowed = new Set((Array.isArray(allowedFiles) ? allowedFiles : []).map(keyOf));
  const outsideList = (Array.isArray(baselineFiles) ? baselineFiles : [])
    .filter((f) => typeof f === 'string' && f.trim() && !allowed.has(keyOf(f)));
  if (outsideList.length > DOC_BASELINE_LIMITS.files) {
    return {
      ok: false,
      reason: '派发前 scope 外已有 ' + outsideList.length + ' 个未提交改动文件（上限 ' + DOC_BASELINE_LIMITS.files +
        '），无法逐个建立内容基线；文档卡不支持与大量并行改动同时进行，请先清理工作区后再派发',
    };
  }
  const outside = {};
  let total = 0;
  for (const f of outsideList) {
    const d = await digestEntry(rootNorm, f);
    if (d.t === 'other' || d.t === 'toobig' || d.t === 'error') {
      return {
        ok: false,
        reason: '派发前 scope 外已有的未提交改动无法建立内容基线（' + f + '：' + d.t +
          (d.why ? ' ' + d.why : '') + '）；文档卡不接受无法核对内容的并行改动，请先处理该文件',
      };
    }
    total += d.size || 0;
    if (total > DOC_BASELINE_LIMITS.totalBytes) {
      return { ok: false, reason: '派发前 scope 外未提交改动总量过大，无法建立内容基线，请先清理工作区后再派发' };
    }
    outside[normalizeRelPath(f)] = d;
  }
  const docs = {};
  for (const f of Array.isArray(allowedFiles) ? allowedFiles : []) {
    const d = await digestEntry(rootNorm, f);
    if (d.t === 'error') return { ok: false, reason: '无法读取授权文档（' + f + '：' + d.why + '），无法建立基线' };
    docs[normalizeRelPath(f)] = d;
  }
  return { ok: true, baseline: { v: 1, outside: outside, docs: docs, captured_at: Date.now() } };
}

/**
 * PASS 时复核文档卡基线：派发前就脏的 scope 外文件，内容必须与派发时完全一致
 * （被改动、被删除、被还原、读取失败都算变化）。基线缺失 / 版本不识别 = fail-closed。
 */
export async function verifyDocBaseline(root, baseline, allowedFiles) {
  if (!baseline || typeof baseline !== 'object' || baseline.v !== 1 || !baseline.outside || typeof baseline.outside !== 'object') {
    return { ok: false, reason: '缺少派发时的文档卡内容基线（请重新 flow_claim / flow_dispatch 后再试）', changed: [] };
  }
  const rootNorm = String(root || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!rootNorm) return { ok: false, reason: '缺少仓库根上下文，无法复核文档卡基线', changed: [] };
  const allowed = new Set((Array.isArray(allowedFiles) ? allowedFiles : []).map(keyOf));
  const changed = [];
  for (const [rel, was] of Object.entries(baseline.outside)) {
    if (allowed.has(keyOf(rel))) continue; // 后来被追加授权的文档：不再按「scope 外」比对
    const now = await digestEntry(rootNorm, rel);
    if (!sameDigest(was, now)) changed.push(rel + '（' + was.t + ' → ' + now.t + '）');
  }
  return changed.length
    ? { ok: false, reason: '派发前已有未提交改动的 scope 外文件在派发后内容发生了变化：' + changed.join('、'), changed: changed }
    : { ok: true, reason: 'ok', changed: [] };
}

/**
 * 授权文档当前内容的摘要令牌：<仓库根相对路径>@<sha256 前 12 位>。
 * 每个授权产物必须存在且是普通文件（非链接）——授权新建但没建出来、或被删除，都不能算验收通过。
 * 返回 { ok, tokens:[{path, token}], problems:[...] }。
 */
export async function docContentTokens(root, allowedFiles) {
  const rootNorm = String(root || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const tokens = [];
  const problems = [];
  for (const f of Array.isArray(allowedFiles) ? allowedFiles : []) {
    const rel = normalizeRelPath(f);
    const d = await digestEntry(rootNorm, rel);
    if (d.t === 'absent') problems.push(rel + ' 不存在（授权的文档必须真实存在；本卡不支持把删除文档当作交付）');
    else if (d.t !== 'file') problems.push(rel + ' 不是普通文件（' + d.t + '）');
    else tokens.push({ path: rel, token: rel + '@' + d.sha.slice(0, 12), sha: d.sha });
  }
  return { ok: problems.length === 0, tokens: tokens, problems: problems };
}

// 卡片风险档位：kind 独立于档位。文档卡按授权路径数取 single_file / cross_module，
// 绝不会因为 scope 为空（只授权新文档）而落到 read_only。
export function cardTier(card) {
  const scope = card && Array.isArray(card.scope) ? card.scope : [];
  const newFiles = card && Array.isArray(card.new_files) ? card.new_files : [];
  if (card && card.kind === 'doc') {
    const n = scope.length + newFiles.length;
    if (n === 0) return 'read_only';
    return n === 1 ? 'single_file' : 'cross_module';
  }
  // 纯新项目：scope 为空、仅用 new_files 授权时，风险档按新文件数量判定，
  // 不能因为 scope=[] 就误判成 read_only（那会放宽必填字段与提示）。
  if (scope.length === 0 && newFiles.length > 0) {
    return newFiles.length === 1 ? 'single_file' : 'cross_module';
  }
  return riskTier(scope);
}

// ---- 提交时绝对路径 scope 的项目根一致性（T8）----------------------------------
//
// 事故：任务卡 env.project 登记成 MCP 进程所在的临时目录，而 scope 是另一个仓库里的
// 绝对路径 —— 绝对路径永远匹配不上 git 输出的「仓库根相对路径」，后续判定全部越界。
//
// 口径（全部按 realpath 判定，任何一步证明不了就拒绝，绝不盲提升到父目录 / 盘符根）：
//   · 没有绝对路径 → 原样返回，什么都不改；
//   · 调用方显式给了 cwd（显式项目选择）→ 所有绝对路径的真实落点必须在该项目根内，
//     否则拒绝（混仓 / 跨盘 / 经链接外逃都落在这里）；项目根不被改写；
//   · 没给 cwd → 所有绝对路径必须能证明属于**同一个** Git 仓库根，才采用它作为项目根；
//     不在任何 Git 仓库、属于多个仓库、或与相对路径条目混用且当前目录不是同一仓库 → 拒绝；
//   · 通过后绝对路径被改写成仓库根相对路径（保留 #符号 后缀），
//     与 git diff 的口径一致。
//
// ctx.cwdExplicit  ：调用方是否显式给了 cwd
// ctx.cwdInput     ：显式 cwd，或默认的进程目录
// ctx.gitTopLevel  ：(dir) => Git 仓库根；不在仓库内返回空串（由调用方注入，避免本文件依赖 spawn）
export function resolveAbsoluteScope(scope, ctx) {
  const list = Array.isArray(scope) ? scope : [];
  const isAbs = (p) => typeof p === 'string' && isAbsoluteLikePath(p.trim());
  if (!list.some(isAbs)) return { ok: true, scope: list, root: null };
  const c = ctx || {};
  const gitTop = typeof c.gitTopLevel === 'function' ? c.gitTopLevel : () => '';
  const reject = (reason) => ({ ok: false, reason: reason });
  const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  const underRoot = (target, rootReal) => {
    const tk = pathKey(target);
    const rk = pathKey(rootReal);
    return tk === rk || tk.startsWith(rootPrefix(rk));
  };
  const nearestExistingDir = (p) => {
    let cur = norm(p);
    for (let i = 0; i < 64 && cur; i++) {
      try {
        if (fs.statSync(cur).isDirectory()) return cur;
      } catch { /* 继续向上 */ }
      const idx = cur.lastIndexOf('/');
      if (idx <= 0) break;
      cur = cur.slice(0, idx);
    }
    return '';
  };

  // 逐条求真实落点。
  const items = [];
  for (const entry of list) {
    if (!isAbs(entry)) continue;
    const trimmed = entry.trim();
    const hash = trimmed.indexOf('#');
    const base = hash > 0 ? trimmed.slice(0, hash) : trimmed;
    const suffix = hash > 0 ? trimmed.slice(hash) : '';
    // 含 ".." 的绝对路径按**操作系统语义**求真实路径（经链接再回退一层时，词法折叠会得出另一个文件）；
    // 目标不存在就无法证明归属，按保守口径拒绝。其余路径先做词法规范化再求真实落点。
    let realPath = '';
    if (escapesRootPath(base)) {
      try {
        realPath = fs.realpathSync.native(base);
      } catch {
        return reject('绝对路径 scope 含 ".." 且无法按真实路径解析（按保守口径拒绝）：' + entry);
      }
    } else {
      const real = realTargetPath(pathResolve(base).replace(/\\/g, '/'));
      if (real.error) return reject('绝对路径 scope 无法解析真实路径（按保守口径拒绝）：' + entry);
      realPath = real.path;
    }
    items.push({ entry: entry, real: norm(realPath), suffix: suffix });
  }

  let root;
  let rootReal;
  if (c.cwdExplicit === true) {
    const explicit = String(c.cwdInput || '').trim();
    if (!explicit) return reject('显式项目根为空，无法核对绝对路径 scope');
    root = gitTop(explicit) || explicit;
    try {
      rootReal = norm(fs.realpathSync.native(root));
    } catch (e) {
      return reject('无法解析显式项目根的真实路径：' + ((e && e.message) ? e.message : String(e)));
    }
    for (const it of items) {
      if (!underRoot(it.real, rootReal)) {
        return reject(
          '绝对路径 scope 不在显式项目根内（混仓 / 跨盘 / 经链接落到别处）：scope=' +
            it.entry + '；真实落点=' + it.real + '；项目根=' + rootReal,
        );
      }
    }
  } else {
    const tops = new Map();
    for (const it of items) {
      const dir = nearestExistingDir(it.real);
      const top = dir ? gitTop(dir) : '';
      if (!top) {
        return reject(
          '绝对路径 scope 无法证明属于某个 Git 仓库根（请显式传 cwd 指定项目根）：' + it.entry,
        );
      }
      let topReal;
      try {
        topReal = norm(fs.realpathSync.native(top));
      } catch (e) {
        return reject('无法解析仓库根的真实路径：' + ((e && e.message) ? e.message : String(e)));
      }
      if (!underRoot(it.real, topReal)) {
        return reject('绝对路径 scope 的真实落点不在其所属仓库内：' + it.entry);
      }
      tops.set(pathKey(topReal), topReal);
    }
    if (tops.size > 1) {
      return reject(
        '绝对路径 scope 横跨多个仓库（混仓），拒绝；请拆成单仓库的任务卡：' +
          Array.from(tops.values()).join('、'),
      );
    }
    rootReal = Array.from(tops.values())[0];
    const hasRelative = list.some((p) => typeof p === 'string' && p.trim() && !isAbs(p));
    if (hasRelative) {
      // 相对路径要按哪个根解释有歧义：只有当前目录恰好就是同一个仓库时才放行。
      const cur = String(c.cwdInput || '').trim();
      const curTop = cur ? (gitTop(cur) || cur) : '';
      let curReal = '';
      try {
        curReal = curTop ? norm(fs.realpathSync.native(curTop)) : '';
      } catch { curReal = ''; }
      if (!curReal || pathKey(curReal) !== pathKey(rootReal)) {
        return reject(
          '相对路径与绝对路径混用且当前目录不是同一个仓库，项目根有歧义，拒绝：请显式传 cwd',
        );
      }
    }
    root = rootReal;
  }

  const out = [];
  for (const entry of list) {
    if (!isAbs(entry)) {
      out.push(entry);
      continue;
    }
    const it = items.find((x) => x.entry === entry);
    const rel = norm(it.real).slice(norm(rootReal).length).replace(/^\/+/, '');
    if (!rel) return reject('绝对路径 scope 不能是项目根目录本身，必须精确到文件：' + entry);
    out.push(rel + it.suffix);
  }
  return { ok: true, scope: out, root: root };
}

export function extractJsonObject(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escaped) { escaped = false; continue; }
    if (inString) {
      if (ch === '\\') { escaped = true; }
      else if (ch === '"') { inString = false; }
      continue;
    }
    if (ch === '"') { inString = true; }
    else if (ch === '{') { depth++; }
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export function repairJson(raw) {
  if (typeof raw !== 'string') return raw;
  let s = raw;
  s = s.replace(/\u201C/g, '\\"').replace(/\u201D/g, '\\"');
  s = s.replace(/\u2018/g, "'").replace(/\u2019/g, "'");
  s = s.replace(/,\s*([}\]])/g, '$1');
  s = s.replace(/'([^']*)'/g, '"$1"');
  s = s.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, '$1"$2"$3');
  return s;
}

export function parseCard(description) {
  if (typeof description !== 'string' || description.indexOf(CARD_MARKER) === -1) {
    return { card: null, error: null };
  }
  let marker = -1;
  let idx = 0;
  while (true) {
    const found = description.indexOf(CARD_MARKER, idx);
    if (found === -1) break;
    marker = found;
    idx = found + CARD_MARKER.length;
  }
  const markerPositions = [];
  {
    let p = 0;
    while (true) {
      const found = description.indexOf(CARD_MARKER, p);
      if (found === -1) break;
      markerPositions.push(found);
      p = found + CARD_MARKER.length;
    }
  }
  for (let mi = markerPositions.length - 1; mi >= 0; mi--) {
    const i = markerPositions[mi];
    const after = description.slice(i + CARD_MARKER.length).trim();
    const rawJson = extractJsonObject(after);
    if (!rawJson) continue;
    const candidates = [rawJson, repairJson(rawJson)];
    for (const c of candidates) {
      try {
        const result = JSON.parse(c);
        if (result && typeof result === 'object' && !Array.isArray(result)) {
          return { card: sanitizeCard(result), error: null };
        }
      } catch (_) {}
    }
  }
  return { card: null, error: 'FLOW_CARD 解析失败，请按模板重写（单行、英文双引号、值里不要出现双引号）：FLOW_CARD:{"goal":"一句话目标","quote":"用户原话摘录","scope":["只准改的文件"],"acceptance":["可判定的验收标准"],"unknowns":[],"assumptions":[],"files":[{"path":"a/b.py","line":1}],"verify":{"cmd":"pytest -q tests/x.py"},"confirmed":false}' };
}


function stripBoundaryTags(str) {
  if (typeof str !== 'string') return str;
  // 剥离所有 HTML 标签，不仅仅是白名单标签
  return str.replace(/<[^>]*>/g, '').trim();
}

export function sanitizeCard(card) {
  if (!card || typeof card !== 'object') return card;
  const out = { ...card };
  if (typeof out.goal === 'string') out.goal = stripBoundaryTags(out.goal);
  if (typeof out.quote === 'string') out.quote = stripBoundaryTags(out.quote);
  for (const key of ['acceptance', 'unknowns', 'assumptions', 'unverifiable_acceptance']) {
    if (Array.isArray(out[key])) {
      out[key] = out[key].map((v) => (typeof v === 'string' ? stripBoundaryTags(v) : v));
    }
  }
  if (Array.isArray(out.scope)) {
    out.scope = out.scope.map((v) => (typeof v === 'string' ? stripBoundaryTags(v) : v));
  }
  if (Array.isArray(out.new_files)) {
    out.new_files = out.new_files.map((v) => (typeof v === 'string' ? stripBoundaryTags(v) : v));
  }
  if (Array.isArray(out.files)) {
    out.files = out.files.map((entry) => {
      if (entry && typeof entry === 'object' && typeof entry.path === 'string') {
        return { ...entry, path: stripBoundaryTags(entry.path) };
      }
      return entry;
    });
  }
  if (out.verify && typeof out.verify === 'object' && !Array.isArray(out.verify)) {
    const v = { ...out.verify };
    if (typeof v.cmd === 'string') v.cmd = stripBoundaryTags(v.cmd);
    out.verify = v;
  }
  for (const key of ['structure', 'env']) {
    const v = out[key];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const nv = { ...v };
      for (const k of Object.keys(nv)) {
        if (typeof nv[k] === 'string') nv[k] = stripBoundaryTags(nv[k]);
      }
      out[key] = nv;
    }
  }
  return out;
}

// 提取命令里位于命令首位的 POSIX 环境变量前缀（如 `FOO=bar node test.js`）。
// 只看引号外、每个命令段开头的连续赋值；Windows cmd.exe 会把 `FOO=bar` 当作命令名而报错。
// 这里只做检测，不自动改写命令，也不在 POSIX 上限制合法写法。
function splitCommandSegments(cmd) {
  const segs = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    const next = cmd[i + 1];
    if (quote) {
      cur += ch;
      if (ch === quote && (i === 0 || cmd[i - 1] !== '\\')) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '^' && next !== undefined) {
      cur += ch + next;
      i++;
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      segs.push(cur);
      cur = '';
      i++;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&') {
      segs.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  segs.push(cur);
  return segs;
}

export function findPosixEnvPrefixes(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return [];
  const names = [];
  const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(?:"[^"]*"|'[^']*'|[^\s]*)(?=\s|$)/;
  for (const seg of splitCommandSegments(cmd)) {
    let rest = seg.trimStart();
    let match;
    while ((match = assignment.exec(rest))) {
      names.push(match[1]);
      rest = rest.slice(match[0].length).trimStart();
      if (!rest) break;
    }
  }
  return names;
}

export function validateCard(card, options) {
  const opts = options || {};
  const findings = [];
  const scopeRaw = card ? card.scope : undefined;
  if (scopeRaw !== undefined && scopeRaw !== null && !Array.isArray(scopeRaw)) {
    return {
      ok: false,
      reason: 'scope 必须是文件路径数组',
      findings: ['scope 必须是文件路径数组（不能是单个字符串）'],
      tier: riskTier([]),
    };
  }
  const scope = Array.isArray(scopeRaw) ? scopeRaw : [];
  // kind 与风险档位互相独立：kind 只决定验收方式；非法值直接拒绝（不静默当成 code）。
  const kindRaw = card ? card.kind : undefined;
  if (kindRaw !== undefined && kindRaw !== null && !CARD_KINDS.includes(kindRaw)) {
    return {
      ok: false,
      reason: 'kind 非法：只能是 "code" 或 "doc"',
      findings: ['kind 非法：只能是 "code" 或 "doc"'],
      tier: riskTier(scope),
    };
  }
  const isDoc = kindRaw === 'doc';
  const newFilesForTier = card && Array.isArray(card.new_files) ? card.new_files : [];
  const isPureNewCode = !isDoc && scope.length === 0 && newFilesForTier.length > 0;
  const tier = isDoc || isPureNewCode ? cardTier(card) : riskTier(scope);

  for (const p of scope) {
    if (typeof p !== 'string' || p.trim() === '') {
      findings.push('scope 里有空路径');
      return { ok: false, reason: 'scope 中有无效路径，拒绝派发（锚点 veto）', findings, tier };
    }
    // 拒绝「整个目录」作为改动范围：scope=["."] 等价于授权修改整个 cwd，
    // 会把合同边界放大到仓库全量；而 enforceScope(".") 又会把任意改动判越界。
    // 这里直接拒绝 "." / ".." 及其路径形式。
    // 通配符：门禁按字面路径精确匹配，'*.txt' 永远不会等于真实文件名。
    // 直接说清楚支持什么，比「路径在磁盘上不存在」有用得多（2026-12 实测 51 次）。
    if (/[*?]/.test(p)) {
      findings.push(
        'scope 不支持通配符（* / ?）：' + p +
          '；请逐条列出具体文件（如 src/a.js），目录请写成已存在的目录路径',
      );
      return {
        ok: false,
        reason: 'scope 里包含通配符（* / ?），门禁按字面路径精确匹配，拒绝派发',
        findings,
        tier,
      };
    }
    const normPath = p.trim().replace(/\\/g, '/').replace(/\/+$/, '') || p.trim();
    if (normPath === '.' || normPath === '..' || normPath.endsWith('/.') || normPath.endsWith('/..')) {
      findings.push('scope 不能包含整个目录（"." / ".."）—— 必须精确到文件');
      return { ok: false, reason: 'scope 中有指向整个目录的路径，拒绝派发（合同边界 veto）', findings, tier };
    }
  }

  if (typeof opts.scopeExists === 'function') {
    for (const p of scope) {
      // 支持 file.js#symbol 符号级 AST Scope，存在性检查提取基础文件路径
      const hashIdx = p.indexOf('#');
      const baseFile = hashIdx > 0 ? p.slice(0, hashIdx).trim() : p;
      if (!opts.scopeExists(baseFile)) {
        findings.push('scope 路径不存在：' + p);
        return { ok: false, reason: 'scope 中有路径在磁盘上不存在，拒绝派发（锚点 veto）', findings, tier };
      }
    }
  }

  // ---- new_files：获授权可新建的文件（派发时尚不存在）----
  //
  // 与 scope 严格分离，**不放宽** scope 的既有语义：
  //   · scope 里的路径必须**已经存在**（上面的存在性校验一字未改）；
  //   · new_files 里的路径**本来就不该存在**，它表达的是「这次允许新建哪些文件」。
  //
  // 规则本体只有一份（validateNewFiles），卡片层与提交层都调用它 ——
  // 两份副本必然漂移（改一处漏一处）。
  const newFilesRaw = card ? card.new_files : undefined;
  if (newFilesRaw !== undefined && newFilesRaw !== null) {
    if (!Array.isArray(newFilesRaw)) {
      findings.push('new_files 必须是文件路径数组');
      return { ok: false, reason: 'new_files 必须是文件路径数组', findings, tier };
    }
    if (newFilesRaw.length > 0) {
      // 卡片层校验**不依赖可选参数**：缺仓库根等上下文时按保守口径拒绝
      //（否则无法判定「是否落在仓库内」，等于默默放宽了范围）。
      const repoRoot = typeof opts.repoRoot === 'string' ? opts.repoRoot.trim() : '';
      if (!repoRoot) {
        findings.push('卡片含 new_files 但校验缺少仓库根上下文（按保守口径拒绝）');
        return {
          ok: false,
          reason: '卡片含 new_files 但校验缺少仓库根上下文，拒绝派发（范围 veto）',
          findings: findings,
          tier: tier,
        };
      }
      const checked = validateNewFiles(newFilesRaw, scope, repoRoot, {
        reason: typeof card.new_files_reason === 'string' ? card.new_files_reason : '',
        // 锚点在校验入口（提交/追加）已强制：说明必须能在用户原话中定位。
        anchor: false,
        // 卡片层复核不查磁盘状态：文件可能已被执行者创建（那不是卡片的问题）。
        existence: false,
        // 文档卡：允许 scope 为空，但每个新文件仍须逐条过文档白名单。
        docOnly: isDoc,
      });
      if (!checked.ok) {
        for (const f of checked.findings) findings.push(f);
        return { ok: false, reason: checked.reason, findings: findings, tier: tier, ...(checked.fix ? { fix: checked.fix } : {}) };
      }
    }
  }

  // ---- 文档卡：不信任自报 kind，卡内每条路径重新过「后缀 + 路径保护 + 链接别名」----
  if (isDoc) {
    const docRoot = typeof opts.repoRoot === 'string' ? opts.repoRoot.trim() : '';
    const docCheck = validateDocCardPaths(
      { scope: scope, new_files: Array.isArray(newFilesRaw) ? newFilesRaw : [] },
      docRoot,
    );
    if (!docCheck.ok) {
      for (const f of docCheck.findings) findings.push(f);
      return { ok: false, reason: '文档卡不合规：' + docCheck.reason, findings: findings, tier: tier };
    }
    // 文档卡不跑验证命令：带 verify.cmd 等于把任意命令塞进「免代码验证」的卡里。
    if (card && card.verify && typeof card.verify.cmd === 'string' && card.verify.cmd.trim() !== '') {
      findings.push('文档卡不得带 verify.cmd（内容验收走交叉复核证据）');
      return {
        ok: false,
        reason: '文档卡不得带 verify.cmd：纯文档不跑代码验证；需要跑命令请改用代码卡（去掉 kind:"doc"）',
        findings: findings,
        tier: tier,
      };
    }
  }

  // 代码卡在 Windows 门禁下由 cmd.exe 执行 verify.cmd；POSIX 环境变量前缀会被
  // 当成命令名而失败，并在 falsify 时伪装成“改动后验证不通过”。提交层先明确拒绝，
  // 给出可执行修正建议；POSIX 平台保持原有合法写法不受影响。
  const cardPlatform = typeof opts.platform === 'string' && opts.platform ? opts.platform : process.platform;
  if (!isDoc && cardPlatform === 'win32' && card && card.verify && typeof card.verify.cmd === 'string' && card.verify.cmd.trim() !== '') {
    const prefixes = findPosixEnvPrefixes(card.verify.cmd);
    if (prefixes.length > 0) {
      const shown = prefixes.slice(0, 3).join('、');
      const msg =
        'verify.cmd 使用了 POSIX 环境变量前缀（' + shown + '），Windows 门禁经 cmd.exe 执行时会把变量赋值当成命令名而失败；' +
        '请改为跨平台无前缀写法：把环境变量放在测试脚本内设置，或直接使用 npm test / node test/xxx.mjs 等命令（不要用 VAR=value command 前缀）';
      findings.push(msg);
      return { ok: false, reason: msg, findings, tier };
    }
  }

  const quote = card && typeof card.quote === 'string' ? card.quote : null;
  const quoteCheck = checkQuoteAnchor(quote, Array.isArray(opts.userMessages) ? opts.userMessages : [], Array.isArray(opts.verifiedUserMessages) ? opts.verifiedUserMessages : []);
  if (quoteCheck) {
    // 永不降级：数据源不可用时直接拒绝；候选只来自已验证原话。
    findings.push(quoteCheck.finding);
  }

  // 文本类数组字段：元素必须是可读文本。
  // 这些字段「长度>0」不等于「已填」——acceptance=[""] / [null] / [0] / [{}]
  // 都是「长度>0 但内容无效」的伪填充，必须判为「未填」。
  const TEXT_ARRAY_FIELDS = new Set(['acceptance', 'unknowns', 'assumptions', 'scope']);

  // 文档卡：路径授权已由上面的 validateDocCardPaths 保证非空（scope 与 new_files 至少其一），
  // 这里只要求目标 / 原话 / 内容验收标准；scope 允许为空（只授权新文档）。
  const required = isDoc
    ? ['goal', 'quote', 'acceptance']
    : isPureNewCode
      ? ['goal', 'quote', 'acceptance']
      : {
          read_only: ['goal', 'quote'],
          single_file: ['goal', 'quote', 'scope'],
          cross_module: ['goal', 'quote', 'scope', 'acceptance', 'files'],
          sensitive: ['goal', 'quote', 'scope', 'acceptance'],
        }[tier] || ['goal', 'quote'];
  if (card && Array.isArray(card.acceptance)) {
    const generic = card.acceptance.filter(isGenericAcceptanceItem);
    if (generic.length > 0) {
      findings.push(
        'WARN: 验收标准包含泛词（' + generic.slice(0, 5).map((x) => '「' + String(x).slice(0, 30) + '」').join('、') +
          (generic.length > 5 ? ' 等' : '') +
          '），较难判定是否完成；建议改成可检查的具体结果（仅提醒，不阻断）',
      );
    }
  }
  for (const f of required) {
    const v = card ? card[f] : undefined;
    let missing;
    if (v === undefined || v === null) {
      missing = true;
    } else if (Array.isArray(v)) {
      if (v.length === 0) {
        missing = true;
      } else if (TEXT_ARRAY_FIELDS.has(f)) {
        // 文本类数组：**每一个**元素都必须是有效的非空字符串才算「已填」。
        // 严格口径（every 而非 some）：验收标准里混入 null / 数字 / 空串是笔误，
        // 只会污染落盘的卡片并原样进入 executor 的合同文本 —— 应该报错让作者改，
        // 而不是「有一条真条目就算填了」。
        missing = !v.every((x) => typeof x === 'string' && x.trim() !== '');
      } else {
        // 其他数组（如 files）：元素结构另有校验，这里只看长度。
        missing = false;
      }
    } else if (typeof v === 'string') {
      missing = v.trim() === '';
    } else {
      missing = false;
    }
    if (missing) findings.push('缺少必填字段：' + f + '（风险档 ' + tier + '）');
  }

  if (quoteCheck) {
    return {
      ok: false,
      reason: quoteCheck.reason,
      findings,
      tier,
      quote_diagnostic: quoteCheck.diagnostic,
    };
  }

  // ---- 卡级「无法机器验证」白名单（unverifiable_acceptance）----
  // 只有开卡时显式列在这里的验收项，才允许在 flow_verdict PASS 的 unverifiable 中声明。
  // 这样不能事后把普通可验证项（例如「代码能跑通」）标成「无法机器验证」来美化交付单。
  const uaRaw = card ? card.unverifiable_acceptance : undefined;
  if (uaRaw !== undefined && uaRaw !== null) {
    if (!Array.isArray(uaRaw)) {
      findings.push('unverifiable_acceptance 必须是验收项原文数组');
      return { ok: false, reason: '卡片不合规：unverifiable_acceptance 必须是验收项原文数组', findings, tier };
    }
    if (uaRaw.length > UNVERIFIABLE_MAX_ITEMS) {
      findings.push(`unverifiable_acceptance 最多 ${UNVERIFIABLE_MAX_ITEMS} 项`);
      return { ok: false, reason: `卡片不合规：unverifiable_acceptance 最多 ${UNVERIFIABLE_MAX_ITEMS} 项`, findings, tier };
    }
    const acceptanceItems = Array.isArray(card.acceptance)
      ? card.acceptance.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
      : [];
    const seenUa = new Set();
    for (const [index, raw] of uaRaw.entries()) {
      const item = typeof raw === 'string' ? raw.trim() : '';
      if (!item) {
        findings.push(`unverifiable_acceptance[${index}] 必须是非空验收项原文`);
        return { ok: false, reason: '卡片不合规：unverifiable_acceptance 含空项', findings, tier };
      }
      if (item.length > UNVERIFIABLE_ITEM_MAX) {
        findings.push(`unverifiable_acceptance[${index}] 超过 ${UNVERIFIABLE_ITEM_MAX} 字`);
        return { ok: false, reason: '卡片不合规：unverifiable_acceptance 单项超长', findings, tier };
      }
      if (!acceptanceItems.includes(item)) {
        const hint = acceptanceItems.length ? `卡上的验收项：${acceptanceItems.map((x) => `「${x}」`).join('、')}` : '当前卡没有验收项';
        findings.push(`unverifiable_acceptance[${index}] 不是 acceptance 里的项：${item}；${hint}`);
        return { ok: false, reason: `卡片不合规：unverifiable_acceptance 必须引用 acceptance 原文：${item}`, findings, tier };
      }
      if (seenUa.has(item)) {
        findings.push(`unverifiable_acceptance 重复声明了同一验收项：${item}`);
        return { ok: false, reason: `卡片不合规：unverifiable_acceptance 重复项：${item}`, findings, tier };
      }
      seenUa.add(item);
    }
  }

  if (tier === 'cross_module' || tier === 'sensitive') {
    const files = card && Array.isArray(card.files) ? card.files : [];
    for (const entry of files) {
      if (!entry || typeof entry.path !== 'string' || typeof entry.line !== 'number') {
        findings.push('files 每一项都必须带 path 与 line');
        break;
      }
    }
  }

  const unknowns = card && Array.isArray(card.unknowns) ? card.unknowns : [];
  const assumptions = card && Array.isArray(card.assumptions) ? card.assumptions : [];
  if ((tier === 'cross_module' || tier === 'sensitive') && unknowns.length > 0 && assumptions.length === 0) {
    findings.push('WARN: unknowns 非空但无 assumptions（只提醒，不阻断）');
  }

  if (tier === 'sensitive' && opts.sensitiveAllowed !== true && opts.confirmed !== true) {
    return { ok: false, reason: '敏感路径未通过规则检查，门禁已自动阻断', findings, tier };
  }
  // 元数据级（package.json / 锁文件 / Dockerfile / Makefile）：不升级为 sensitive 档位，
  // 但同样要求用户确认，避免「改依赖脚本」被静默放行。
  const metadataPaths = (Array.isArray(card && card.scope) ? card.scope : []).filter((p) => isMetadata(p));
  if (metadataPaths.length > 0 && opts.sensitiveAllowed !== true && opts.confirmed !== true) {
    return {
      ok: false,
      reason: '元数据文件改动需要用户确认（' + metadataPaths.join('、') + '）',
      findings,
      tier,
    };
  }

  const hard = findings.filter((f) => !f.startsWith('WARN:'));
  if (hard.length > 0) {
    return { ok: false, reason: '卡片不合规：' + hard.join('；'), findings, tier };
  }

  return { ok: true, reason: 'ok', findings, tier };
}

/**
 * 校验多 Agent 细粒度权限网格 (Agent Mesh & Granular Scope)
 * agents: { [agentName: string]: { allowed_scope: string[], read_only?: boolean } }
 */
export function validateAgentMesh(agents, globalScope = []) {
  if (!agents || typeof agents !== 'object' || Array.isArray(agents)) {
    return { ok: true, agents: {} };
  }
  const normalized = {};
  const globalSet = new Set(Array.isArray(globalScope) ? globalScope.map(String) : []);

  for (const [name, cfg] of Object.entries(agents)) {
    if (!name || typeof name !== 'string') continue;
    if (!cfg || typeof cfg !== 'object') continue;
    const allowed = Array.isArray(cfg.allowed_scope) ? cfg.allowed_scope.map(String) : [];
    
    // 子 Agent 的 allowed_scope 不能越出全局任务卡的 globalScope（若 globalScope 非空）
    if (globalSet.size > 0) {
      for (const p of allowed) {
        if (!globalSet.has(p) && !Array.from(globalSet).some(g => p.startsWith(g.endsWith('/') ? g : g + '/'))) {
          return {
            ok: false,
            reason: `子 Agent [${name}] 的 allowed_scope 路径 [${p}] 越出任务卡全局 scope 范围`
          };
        }
      }
    }

    normalized[name] = {
      allowed_scope: allowed,
      read_only: cfg.read_only === true
    };
  }

  return { ok: true, agents: normalized };
}

/**
 * 自动探测项目技术栈对应的验证命令 (Auto-Verify)
 * 扫描指定目录（默认 cwd 或 git root），返回最适宜的测试命令字符串，无法探测时返回 null
 */
export function detectProjectTestCommand(targetCwd = null) {
  const root = targetCwd || process.cwd();
  try {
    // 1. Node.js 生态检测 (package.json)
    const pkgPath = join(root, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const scripts = pkg.scripts || {};
        if (scripts.test && !scripts.test.includes('no test specified')) {
          return 'npm test';
        }
        if (scripts['test:all']) return 'npm run test:all';
        if (scripts['test:e2e']) return 'npm run test:e2e';
        if (scripts.jest) return 'npx jest';
        if (scripts.vitest) return 'npx vitest run';
      } catch { /* 忽略解析错误 */ }
    }

    // 2. Python 生态检测
    if (fs.existsSync(join(root, 'pytest.ini')) || fs.existsSync(join(root, 'setup.cfg')) || fs.existsSync(join(root, 'pyproject.toml')) || fs.existsSync(join(root, 'tests'))) {
      return 'pytest';
    }

    // 3. Rust 生态检测
    if (fs.existsSync(join(root, 'Cargo.toml'))) {
      return 'cargo test';
    }

    // 4. Go 生态检测
    if (fs.existsSync(join(root, 'go.mod'))) {
      return 'go test ./...';
    }
  } catch {
    return null;
  }

  return null;
}

