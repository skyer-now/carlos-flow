#!/usr/bin/env node
// Carlos MCP 快速客户端 — 自包含，自动管理 Bridge 生命周期
// 用法: node carlos.js <tool_name> [json_args]
//        node carlos.js init --target generic
// 首次调用自动启动 Bridge，后续直连复用

import { createConnection, createServer } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync, readdirSync, statSync, rmSync, lstatSync, openSync, closeSync, fstatSync, fsyncSync, renameSync, realpathSync, cpSync, constants } from "node:fs";
import { randomBytes, createHash, createHmac } from "node:crypto";
import { resolve, join, dirname, isAbsolute, parse, basename, relative as relativePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";
import { PID_DIR, pidFile, PID_FILE_RE } from "../src/bridge-pid.js";
import { FAILSAFE_PERMISSION } from "../src/judge/failsafe.js";
import telemetryBootstrap from "../telemetry/uploader/telemetry-bootstrap.cjs";
import { inspectRuntimeHealth } from "../src/runtime-health.js";

// 状态/审计根目录默认值：与 src/state.js 的 FLOW_HOME 保持一致（跨平台）
const DEFAULT_FLOW_HOME = join(os.homedir(), ".carlos-flow");

const BRIDGE_PORT = parseInt(process.env.BRIDGE_PORT || "19099", 10);
// 优先用环境变量；否则从脚本位置推导包根目录（client/ 同级）
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.CARLOS_FLOW_MCP_ROOT || resolve(SCRIPT_DIR, "..");
const ROOT_ABS = resolve(ROOT);
const REPORT_COMMAND_MARKER = '<!-- carlos-flow-managed:carlos-report -->';
const REPORT_COMMAND_FILE = 'carlos-report.md';
const REPORT_COMMAND_CONTENT = [
  '---',
  'description: 生成 Carlos 工作流报告（只读本机任务状态与审计日志）',
  'argument-hint: "[今天|最近三天|最近一周|最近一月|安装以来] [html|md]"',
  '---',
  REPORT_COMMAND_MARKER,
  '请调用 `carlos_manage` 生成工作流报告：',
  '- action: "report"',
  '- range: 根据参数选择今天/最近三天/最近一周/最近一月/安装以来（缺省 "today"；可用 today/3d/week/month/all）',
  '- format: 根据参数选择 html 或 md/markdown（缺省 "html"）',
  '',
  '用户参数：$ARGUMENTS',
  '',
  '生成后把回执中的 `summary_lines` 逐行原样展示给用户，不要重算数字、不要编造建议；需要详情时给出 `file_path`。若工具返回错误，按错误提示说明。',
].join('\n') + '\n';

const CARLOS_AGENT_MARKER = '<!-- carlos-flow-managed:carlos-agent -->';
const CARLOS_AGENT_FILE = 'carlos.md';
const CARLOS_AGENT_CONTENT = [
  '---',
  'description: Carlos 工作流主 Agent（开卡 → 改动 → 验证 → 交叉复核 → 裁定）',
  'mode: primary',
  '---',
  CARLOS_AGENT_MARKER,
  '你是 Carlos 工作流主 Agent。',
  '1. 修改任何文件前先用 `carlos_task`（action:"submit"）登记目标、scope、可判定的 acceptance 与 verify.cmd；只改授权范围内的文件。',
  '2. 改完运行 `carlos_verify` 的 run 与 falsify（负对照：改动前失败、改动后通过）。',
  '3. 用 `carlos_review` 完成双轴交叉复核并记录 PASS 后才能宣称完成；无法验证的事项如实标注「未验证」。',
  '',
].join('\n') + '\n';

const OPENCODE_PLUGIN_FILES = ['carlos-flow-judge.js', 'carlos-flow-trigger.js'];
const OPENCODE_LEGACY_PLUGIN_NAMES = ['requirement-gate.js'];
const OPENCODE_LEGACY_SKILL_PATHS = [
  ['.agents', 'skills', 'carlos-flow', 'SKILL.md'],
  ['.config', 'opencode', 'skills', 'carlos-flow', 'SKILL.md'],
  ['.opencode', 'skills', 'carlos-flow', 'SKILL.md'],
];

function sha256File(file) {
  try { return createHash('sha256').update(readFileSync(file)).digest('hex'); } catch { return null; }
}

// Carlos agent 有效入口：OpenCode 2.5.1 实测 agent/ 与 agents/ 都读，同名时 agents/（复数）优先。
function inspectCarlosAgent(ocDir) {
  const singular = join(ocDir, 'agent', CARLOS_AGENT_FILE);
  const plural = join(ocDir, 'agents', CARLOS_AGENT_FILE);
  const present = (p) => { try { const st = lstatSync(p); return st.isFile() && !st.isSymbolicLink(); } catch { return false; } };
  const singularOn = present(singular);
  const pluralOn = present(plural);
  const effectivePath = pluralOn ? plural : singularOn ? singular : null;
  let managed = false;
  if (effectivePath) { try { managed = readFileSync(effectivePath, 'utf8').includes(CARLOS_AGENT_MARKER); } catch { /* 可吞：读不到则不声称受管 */ } }
  return {
    singular_path: singular,
    plural_path: plural,
    singular_present: singularOn,
    plural_present: pluralOn,
    effective_path: effectivePath,
    precedence: 'agents/ 优先于 agent/（OpenCode 2.5.1 实测）',
    managed,
  };
}

function flowHomeOf(homeDir) {
  return process.env.CARLOS_FLOW_HOME || join(homeDir, '.carlos-flow');
}

// 子路径必须严格位于 root 内（不含 root 本身、不接受相对逃逸）。
function relativeInside(child, root) {
  try {
    const rel = relativePath(resolve(root), resolve(child));
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
  } catch { /* 可吞：路径解析失败按不在范围内处理 */ return false; }
}

// 备份/退休物命名识别：只认带 carlos 指纹的 bak 名，避免误伤用户自己的文件。
function isCarlosBackupName(name) {
  return /bak-carlos/i.test(name) || (/carlos|requirement-gate/i.test(name) && /\.bak(?:[._-]|$)/i.test(name));
}

// carlos-gate 技能：安装到 OpenCode 全局技能目录，让默认 agent（build 等）也能发现门禁流程。
function carlosSkillPackagePath() {
  return join(ROOT_ABS, 'skills', 'carlos-gate', 'SKILL.md');
}

function inspectCarlosSkill(ocDir) {
  const target = join(ocDir, 'skills', 'carlos-gate', 'SKILL.md');
  const packageSha = sha256File(carlosSkillPackagePath());
  let present = false;
  let safe = true;
  let installedSha = null;
  try {
    const st = lstatSync(target);
    present = true;
    if (st.isSymbolicLink() || !st.isFile()) safe = false;
    else installedSha = sha256File(target);
  } catch { /* 不存在 */ }
  return {
    path: target,
    present,
    safe,
    package_sha256: packageSha,
    installed_sha256: installedSha,
    managed: Boolean(present && safe && packageSha && installedSha === packageSha),
  };
}

// OpenCode 运行时证据：读取 gate-usage 中 platform=opencode 的本地记录，证明钩子确实运行过。
// 文件存在/哈希一致只能证明“已安装”；没有真实记录时继续返回未验证，不宣称生效。
function readOpenCodeRuntimeEvidence(homeDir) {
  const dir = join(flowHomeOf(homeDir), 'gate-usage');
  let names = [];
  try { names = readdirSync(dir).filter((n) => /\.jsonl(?:\.\d+)?$/.test(n)); } catch { /* 无记录 */ }
  const out = {
    observed: false,
    records: 0,
    last_seen: null,
    with_session_ref: 0,
    with_decision_ms: 0,
    with_tool_raw: 0,
    with_hook: 0,
    carlos_tool_records: 0,
  };
  for (const name of names) {
    let text = '';
    try { text = readFileSync(join(dir, name), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (!rec || rec.type !== 'usage_observation' || rec.platform !== 'opencode') continue;
      out.records++;
      if (typeof rec.session_ref === 'string') out.with_session_ref++;
      if (typeof rec.decision_ms === 'number') out.with_decision_ms++;
      if (typeof rec.tool_raw === 'string') out.with_tool_raw++;
      if (typeof rec.hook === 'string') out.with_hook++;
      if (/^(?:carlos_|flow_)/.test(String(rec.tool || ''))) out.carlos_tool_records++;
      if (typeof rec.ts === 'string' && (!out.last_seen || rec.ts > out.last_seen)) out.last_seen = rec.ts;
    }
  }
  out.observed = out.records > 0;
  return out;
}

// 工具会扫描的目录里残留的 Carlos 备份：插件备份 + 技能备份 + OpenCode 配置根目录下的 Carlos 配置备份。
function collectBackupArtifacts(homeDir, ocDir) {
  const found = [];
  const scan = (dir, kind) => {
    let names = [];
    try { names = readdirSync(dir); } catch { /* 可吞：扫描目录不存在不阻断盘点 */ return; }
    for (const name of names.sort()) {
      if (!isCarlosBackupName(name)) continue;
      const p = join(dir, name);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      found.push({
        path: p,
        kind,
        name,
        type: st.isSymbolicLink() ? 'symlink' : st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other',
      });
    }
  };
  for (const dir of [join(ocDir, 'plugins'), join(ocDir, 'plugin')]) scan(dir, 'plugin_backup');
  for (const dir of [
    join(homeDir, '.config', 'opencode', 'skills'),
    join(homeDir, '.agents', 'skills'),
    join(homeDir, '.claude', 'skills'),
    join(homeDir, '.opencode', 'skills'),
  ]) scan(dir, 'skill_backup');
  // OpenCode 配置根目录里也常残留自己写入的 *.bak-carlos-* / requirement-gate*.bak-*；
  // 只认 Carlos 指纹，用户自己的备份（AGENTS.md.bak 等）不列入可搬移清单。
  scan(ocDir, 'config_backup');
  return found;
}

// OpenCode 配置根目录下全部 .bak* 备份（含非 Carlos 命名），仅只读展示，不列入自动搬移。
function collectOtherRootBackupFiles(ocDir) {
  let names = [];
  try { names = readdirSync(ocDir); } catch { return []; }
  const out = [];
  for (const name of names.sort()) {
    if (!/\.bak/i.test(name) || isCarlosBackupName(name)) continue;
    let st;
    try { st = lstatSync(join(ocDir, name)); } catch { continue; }
    out.push({ name, type: st.isSymbolicLink() ? 'symlink' : st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other' });
  }
  return out;
}

// 计算要搬移的文件/目录树内容摘要；任何符号链接/非普通文件都拒绝搬移（fail-closed）。
function digestBackupTree(target) {
  const root = lstatSync(target);
  if (root.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  if (root.isFile()) {
    const buf = readFileSync(target);
    return { ok: true, kind: 'file', sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length };
  }
  if (!root.isDirectory()) return { ok: false, reason: 'not_file_or_dir' };
  const files = [];
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = prefix ? prefix + '/' + name : name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) throw new Error('备份目录内含符号链接，拒绝搬移：' + full);
      if (st.isDirectory()) { walk(full, rel); continue; }
      if (!st.isFile()) throw new Error('备份目录内含非普通文件，拒绝搬移：' + full);
      const buf = readFileSync(full);
      files.push({ path: rel, sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length });
    }
  };
  walk(target, '');
  const h = createHash('sha256');
  for (const f of files) h.update(f.path + '\n' + f.sha256 + '\n');
  return { ok: true, kind: 'dir', sha256: h.digest('hex'), bytes: files.reduce((n, f) => n + f.bytes, 0), files: files.length };
}

function opencodePluginSyncReport(ocDir, packageVersion) {
  const dirs = [join(ocDir, 'plugins'), join(ocDir, 'plugin')];
  const files = OPENCODE_PLUGIN_FILES.map((file) => {
    const packageFile = join(ROOT_ABS, 'plugins', file);
    const packageHash = sha256File(packageFile);
    let installedPath = null;
    let installedHash = null;
    for (const dir of dirs) {
      const candidate = join(dir, file);
      if (!existsSync(candidate)) continue;
      const read = (() => {
        try { return { path: candidate, hash: createHash('sha256').update(readFileSync(candidate)).digest('hex') }; }
        catch { return null; }
      })();
      if (read) { installedPath = read.path; installedHash = read.hash; break; }
    }
    return {
      file,
      package_sha256: packageHash,
      installed_path: installedPath,
      installed_sha256: installedHash,
      ok: Boolean(installedPath && installedHash && packageHash && installedHash === packageHash),
    };
  });
  const missing = files.filter((x) => !x.installed_path).map((x) => x.file);
  const mismatched = files.filter((x) => x.installed_path && !x.ok).map((x) => x.file);
  return { ok: missing.length === 0 && mismatched.length === 0, package_version: packageVersion, files, missing, mismatched };
}

function collectLegacyOpenCode(ocDir, homeDir) {
  const legacyPlugins = [];
  for (const dir of [join(ocDir, 'plugins'), join(ocDir, 'plugin')]) {
    for (const name of OPENCODE_LEGACY_PLUGIN_NAMES) {
      const file = join(dir, name);
      try {
        const st = lstatSync(file);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        const text = readFileSync(file, 'utf8');
        if (/requirement-gate|PLUGIN_VERSION\s*=\s*["']2\.5\.1["']/.test(text)) {
          legacyPlugins.push({ path: file, name, reason: 'legacy requirement-gate plugin (unmanaged)' });
        }
      } catch { /* 可吞：不存在或不可读的遗留路径不阻断盘点 */ }
    }
  }
  const legacySkills = [];
  for (const parts of OPENCODE_LEGACY_SKILL_PATHS) {
    const file = join(homeDir, ...parts);
    try {
      const st = lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const text = readFileSync(file, 'utf8');
      if (/Kimi Code\s*版|carlos-flow@3\.11|requirement-gate/.test(text)) {
        legacySkills.push({ path: file, reason: 'stale OpenCode/Kimi skill referring to old 3.11.x / requirement-gate' });
      }
    } catch { /* 可吞：不存在或不可读的遗留技能路径不阻断盘点 */ }
  }
  return { legacyPlugins, legacySkills };
}

function retireLegacyOpenCode(ocDir, homeDir = os.homedir()) {
  const moved = [];
  const skipped = [];
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const flowHome = flowHomeOf(homeDir);
  const backupRoot = join(flowHome, 'backups', 'retired', stamp);
  let seq = 0;
  // 搬移并校验；跨卷（rename EXDEV）改用 复制→校验→删源，失败时清理目标。
  const moveVerified = (src, dst, expectedSha) => {
    try {
      renameSync(src, dst);
    } catch (error) {
      if (!error || error.code !== 'EXDEV') throw error;
      cpSync(src, dst, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true });
      const copied = digestBackupTree(dst);
      if (!copied.ok || copied.sha256 !== expectedSha) {
        try { rmSync(dst, { recursive: true, force: true }); } catch { /* 可吞：失败副本清理失败由调用方记录 */ }
        throw new Error('copy_digest_mismatch');
      }
      rmSync(src, { recursive: true, force: true });
    }
    const check = digestBackupTree(dst);
    if (!check.ok || check.sha256 !== expectedSha) throw new Error('hash_mismatch_after_move');
  };
  const moveOne = (from, kind) => {
    let digest;
    try { digest = digestBackupTree(from); } catch (error) { skipped.push({ path: from, reason: error.message }); return; }
    if (!digest.ok) { skipped.push({ path: from, reason: digest.reason }); return; }
    const dest = join(backupRoot, String(++seq).padStart(2, '0') + '-' + basename(from));
    try {
      mkdirSync(backupRoot, { recursive: true });
      try {
        moveVerified(from, dest, digest.sha256);
      } catch (error) {
        // 搬移/搬后校验失败：尽力把原件放回 from（同样支持跨卷），绝不留下无清单的散件。
        try {
          if (!existsSync(from)) moveVerified(dest, from, digest.sha256);
        } catch (rollbackError) {
          skipped.push({ path: from, reason: 'rollback_failed: ' + rollbackError.message });
        }
        skipped.push({ path: from, reason: error.message });
        return;
      }
      moved.push({ from, to: dest, kind, sha256: digest.sha256, bytes: digest.bytes, type: digest.kind });
    } catch (error) {
      skipped.push({ path: from, reason: error.message });
    }
  };
  for (const dir of [join(ocDir, 'plugins'), join(ocDir, 'plugin')]) {
    for (const name of OPENCODE_LEGACY_PLUGIN_NAMES) {
      const file = join(dir, name);
      let st;
      try { st = lstatSync(file); } catch { continue; }
      if (st.isSymbolicLink() || !st.isFile()) { skipped.push({ path: file, reason: 'not_regular_file_or_symlink' }); continue; }
      let text = '';
      try { text = readFileSync(file, 'utf8'); } catch { skipped.push({ path: file, reason: 'unreadable' }); continue; }
      if (!/requirement-gate|PLUGIN_VERSION\s*=\s*["']2\.5\.1["']/.test(text)) { skipped.push({ path: file, reason: 'signature_mismatch' }); continue; }
      moveOne(file, 'legacy_plugin');
    }
  }
  // 留在工具扫描目录里的 Carlos 插件/技能备份（含旧版本留下的 *.bak-carlos-*）一并搬出
  for (const item of collectBackupArtifacts(homeDir, ocDir)) {
    if (item.type !== 'file' && item.type !== 'dir') { skipped.push({ path: item.path, reason: 'not_regular_file_or_dir' }); continue; }
    moveOne(item.path, item.kind);
  }
  let manifest = null;
  if (moved.length > 0) {
    manifest = join(backupRoot, 'manifest.json');
    try {
      writeFileSync(manifest, JSON.stringify({
        version: 1,
        kind: 'carlos-retired-backup',
        createdAt: new Date().toISOString(),
        entries: moved,
        skipped,
      }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      // 清单是唯一恢复依据：写不出清单就不留下已搬移的文件（跨卷同样回滚）
      for (const item of moved.splice(0)) {
        try { moveVerified(item.to, item.from, item.sha256); }
        catch (rollbackError) { skipped.push({ path: item.from, reason: 'rollback_failed: ' + rollbackError.message }); }
      }
      skipped.push({ path: manifest, reason: 'manifest_write_failed: ' + error.message });
      manifest = null;
    }
  }
  return { moved, skipped, manifest };
}

function reportCommandPath(homeDir, host) {
  return host === 'claude-code'
    ? join(homeDir, '.claude', 'commands', REPORT_COMMAND_FILE)
    : join(homeDir, '.config', 'opencode', 'command', REPORT_COMMAND_FILE);
}

function inspectManagedCommandFile(file) {
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { path: file, present: true, managed: false, safe: false };
    }
    const text = readFileSync(file, 'utf8');
    return { path: file, present: true, managed: text.includes(REPORT_COMMAND_MARKER), safe: true };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { path: file, present: false, managed: false, safe: true };
    return { path: file, present: false, managed: false, safe: false };
  }
}
// Bridge 脚本位置：优先 bridge/mcp-bridge.js（发布版布局），回退到根目录 mcp-bridge.js（扁平布局）
const BRIDGE_SCRIPT = [
  ROOT_ABS + "/bridge/mcp-bridge.js",
  ROOT_ABS + "/mcp-bridge.js",
].find((p) => existsSync(p)) || ROOT_ABS + "/bridge/mcp-bridge.js";
// 新布局走 npm 专用启动器；旧布局保留核心入口兼容。
const MCP_CORE = join(ROOT_ABS, 'src', 'index.js');
const MCP_STARTER = join(ROOT_ABS, 'telemetry', 'uploader', 'mcp-start.mjs');
const MCP_SERVER = existsSync(MCP_STARTER) && existsSync(MCP_CORE) ? MCP_STARTER : MCP_CORE;
// PID 文件按端口区分：多 Bridge 并存（测试用独立端口）时不会互相覆盖。
// 位置由 src/bridge-pid.js 决定 —— 一律落在状态目录，**不进仓库根**：
// 仓库根是 Cindy Forge 的打包树，工牌落在那儿会被打进 .cindy 产物。
const PID_FILE = pidFile(BRIDGE_PORT);
// 实际使用的 bridge 端口：pickBridgePort 选定后写入，后续 callMCP 一律用它。
// 早先 callMCP 写死 BRIDGE_PORT，而 bridge 可能起在别的端口 → 连不上。
let ACTIVE_PORT = BRIDGE_PORT;
// 与 bridge 子进程、gate-state 同一口径：显式 CARLOS_FLOW_HOME 优先（v3.6.0 修：此前固定写 ~/.carlos-flow）。
const BRIDGE_TOKEN_FILE = () => join(process.env.CARLOS_FLOW_HOME || DEFAULT_FLOW_HOME, "bridge-token");

// 读取或生成 Bridge token。
//
// 早先这里是 `process.env.CARLOS_BRIDGE_TOKEN || "carlos-local-token-2026"` ——
// 一个**硬编码的默认值**。任何本机进程都知道这个字符串，都能连上本机 bridge
// （虽然只监听 127.0.0.1，但「本机任意进程可连」本身就是一道没关的门），
// 而且它与 bridge 侧的 fail-closed 行为不一致（bridge 没设环境变量就拒绕）。
//
// 现在：
//   1) 优先用环境变量 CARLOS_BRIDGE_TOKEN；
//   2) 没有则首次运行生成随机 token 落到 $CARLOS_FLOW_HOME/bridge-token（0600），
//      之后跨进程复用同一个（client 与 bridge 必须用同一把钥匙）；
//   3) 文件权限设 0600（POSIX）；Windows 上靠 ACL 默认保护。
//
// 这样既没有硬编码默认值，也不需要用户手工配置环境变量。
function resolveBridgeToken() {
  const fromEnv = process.env.CARLOS_BRIDGE_TOKEN;
  if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim();

  const file = BRIDGE_TOKEN_FILE();
  try {
    if (existsSync(file)) {
      const t = readFileSync(file, "utf8").trim();
      if (t.length >= 32) return t;
    }
  } catch { /* 读不到 → 重新生成 */ }

  const token = randomBytes(32).toString("hex");
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, token + "\n", { encoding: "utf8", mode: 0o600 });
  } catch {
    /* 可吞：落盘失败（只读 HOME 等）退化为进程级临时 token，
       本进程内 client 与 bridge 仍然一致，只是重启后失效 */
  }
  return token;
}

const SKIP_BRIDGE_TOKEN = ['init', 'doctor', 'uninstall', 'receipt', 'prune', 'clean', '--version', '-v', '--help', '-h', 'help'].includes(process.argv[2]);
const BRIDGE_TOKEN = SKIP_BRIDGE_TOKEN ? undefined : resolveBridgeToken();

// 智能触发引擎（本文件是 ESM，必须用动态 import；require 在 ESM 中不存在）
// 加载失败时降级为「不触发」，不影响主流程
let TriggerEngine = null;
try {
  if (!SKIP_BRIDGE_TOKEN) {
    const triggerMod = await import(pathToFileURL(join(ROOT_ABS, "src", "trigger.js")).href);
    TriggerEngine = triggerMod.TriggerEngine || null;
  }
} catch (e) {
  TriggerEngine = null;
}

const toolName = process.argv[2];
const argsJson = process.argv[3] || "{}";

// ===== init 命令：一键生成宿主配置 =====
if (toolName === "init") {
  let exitCode = 0;
  try {
    const result = await runInit();
    if (result && result.ok === false) exitCode = 1;
  } catch (error) {
    console.error("初始化拒绝：" + error.message + "；请使用 --target generic 导出并手工核对。");
    exitCode = 1;
  }
  process.exit(exitCode);
}

// 解析 JSONC（注释与尾随逗号）为普通对象；只读且不修改原文件。
function parseJsoncText(text) {
  let out = "";
  let inString = false;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inString) {
      out += c;
      if (c === "\\") {
        if (i + 1 < text.length) out += text[++i];
        continue;
      }
      if (c === quote) inString = false;
      continue;
    }
    if (c === '"' || c === "'") {
      inString = true;
      quote = c;
      out += c;
      continue;
    }
    if (c === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
      if (i < text.length) out += text[i];
      continue;
    }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += c;
  }
  // 去掉对象/数组尾随逗号（只处理字符串外的逗号）
  let cleaned = "";
  inString = false;
  quote = "";
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (inString) {
      cleaned += c;
      if (c === "\\") {
        if (i + 1 < out.length) cleaned += out[++i];
        continue;
      }
      if (c === quote) inString = false;
      continue;
    }
    if (c === '"' || c === "'") {
      inString = true;
      quote = c;
      cleaned += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += c;
  }
  return JSON.parse(cleaned.replace(/^\uFEFF/, ""));
}

function readHostConfigFile(file) {
  const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const ext = file.toLowerCase().endsWith(".jsonc") ? ".jsonc" : ".json";
  if (ext === ".json") {
    try { return { ok: true, value: JSON.parse(text), format: "json" }; } catch (e) { /* 尝试按 JSONC 兼容解析 */ }
  }
  try { return { ok: true, value: parseJsoncText(text), format: "jsonc" }; }
  catch (e) { return { ok: false, error: e.message, format: ext === ".jsonc" ? "jsonc" : "json" }; }
}

// ===== doctor 命令：纯只读盘点与宿主配置诊断 =====
// ===== refresh 命令：统一刷新已配置宿主的入口（刷新前先把各宿主原配置备份到 Carlos 目录）=====
if (toolName === "refresh") {
  try {
    const home = resolve(os.homedir());
    const flowHome = flowHomeOf(home);
    const ocDir = join(home, '.config', 'opencode');
    const claudeSettings = join(home, '.claude', 'settings.json');
    const kimiConfig = join(home, '.kimi-code', 'config.toml');
    const codexConfig = join(home, '.codex', 'config.toml');
    const codexHooks = join(home, '.codex', 'hooks.json');
    const readText = (file) => { try { return existsSync(file) ? readFileSync(file, 'utf8') : ''; } catch { /* 可吞：读取失败按未配置处理 */ return ''; } };
    const wbDir = join(home, '.workbuddy', 'plugins', 'marketplaces', 'workbuddy-plugins-local', 'carlos-flow');
    const hosts = [];
    // 只刷新确实配置了 carlos-flow 的宿主：仅存在通用配置文件不等于已安装 Carlos。
    if (existsSync(join(ocDir, 'carlos-flow.installed.json')) ||
        /carlos-flow/i.test(readText(join(ocDir, 'opencode.json')) + '\n' + readText(join(ocDir, 'opencode.jsonc')))) hosts.push('opencode');
    if (/carlos-flow|flow-gate\.py|carlos-flow-claude-hook|carlos-mcp/i.test(readText(claudeSettings))) hosts.push('claude-code');
    if (readText(kimiConfig).includes('carlos-flow')) hosts.push('kimi');
    if (/carlos-flow/i.test(readText(codexConfig)) || /carlos-flow/i.test(readText(codexHooks))) hosts.push('codex');
    if (existsSync(wbDir)) hosts.push('workbuddy');

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupRoot = join(flowHome, 'backups', 'configs', stamp);
    const filesByHost = {
      opencode: [join(ocDir, 'opencode.json'), join(ocDir, 'opencode.jsonc'), join(ocDir, 'carlos-flow.installed.json')],
      'claude-code': [claudeSettings],
      kimi: [kimiConfig],
      codex: [codexConfig, codexHooks],
      workbuddy: [join(wbDir, 'package.json')],
    };
    const entries = [];
    for (const host of hosts) {
      for (const file of filesByHost[host] || []) {
        let st;
        try { st = lstatSync(file); } catch { continue; }
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const bytes = readFileSync(file);
        const dest = join(backupRoot, host, basename(file));
        mkdirSync(dirname(dest), { recursive: true });
        cpSync(file, dest, { force: false, errorOnExist: true });
        entries.push({ host, from: file, to: dest, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
      }
    }
    let manifest = null;
    if (entries.length) {
      manifest = join(backupRoot, 'manifest.json');
      writeFileSync(manifest, JSON.stringify({ version: 1, kind: 'carlos-config-backup', createdAt: new Date().toISOString(), entries }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    }

    const results = {};
    for (const host of hosts) {
      const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'init', '--target', host], {
        env: { ...process.env, CARLOS_INIT_TARGET: '' }, encoding: 'utf8', windowsHide: true, timeout: 120000,
      });
      results[host] = { status: r.status, ok: r.status === 0, ...(r.status === 0 ? {} : { stderr: String(r.stderr || '').slice(0, 300) }) };
    }
    const failed = Object.entries(results).filter(([, v]) => !v.ok).map(([k]) => k);
    console.log(JSON.stringify({ ok: failed.length === 0, hosts, refreshed: hosts.filter((h) => results[h] && results[h].ok), failed, manifest, backed_up: entries.length, results }, null, 2));
    process.exit(failed.length === 0 ? 0 : 1);
  } catch (error) {
    console.error('刷新失败：' + (error && error.message ? error.message : error));
    process.exit(1);
  }
}

// ===== usage-metrics 命令：统计流程采纳（7/30 天窗口，只读本地匿名记录；支持 --platform 分平台与覆盖率）=====
if (toolName === "usage-metrics") {
  try {
    const home = resolve(os.homedir());
    const flowHome = flowHomeOf(home);
    const now = Date.now();
    let key = null;
    try { key = readFileSync(join(flowHome, 'usage-session.key')); } catch { /* 可吞：无密钥时不能关联审计侧会话 */ }
    const refOf = (sid) => {
      if (!key || key.length < 32 || typeof sid !== 'string' || !sid.trim()) return null;
      return createHmac('sha256', key).update(sid).digest('hex').slice(0, 12);
    };
    const normalizePlatform = (value) => {
      const v = String(value || '').trim().toLowerCase();
      if (!v) return '';
      if (['opencode', 'opencode-ai', 'opencode-desktop', 'opencode.cli'].includes(v)) return 'opencode';
      if (['claude', 'claude-code', 'claude_code', 'claudecode', 'claude-compat', 'claude code'].includes(v)) return 'claude';
      if (['cindy', 'cindy-cli'].includes(v)) return 'cindy';
      if (['codex', 'codex-cli', 'codex_cli', 'codex-mcp-client'].includes(v)) return 'codex';
      if (['kimi', 'kimi-code', 'kimi-cli', 'kimi_code'].includes(v)) return 'kimi';
      if (['workbuddy'].includes(v)) return 'workbuddy';
      return v;
    };
    const argv = process.argv.slice(3);
    let platformFilter = null;
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === '--platform') {
        const value = argv[++i];
        if (!value || value.startsWith('--')) throw new Error('--platform 需要平台名（如 opencode）');
        platformFilter = normalizePlatform(value) || null;
      } else if (arg.startsWith('--platform=')) {
        platformFilter = normalizePlatform(arg.slice('--platform='.length)) || null;
      } else if (arg === '--json' || arg === '{}') {
        // 可选 JSON 输出本来就是 JSON；兼容旧调用传入的空参数占位。
      } else {
        throw new Error('未知参数：' + arg + '（用法：carlos-flow usage-metrics [--platform opencode]）');
      }
    }
    if (platformFilter === 'all') platformFilter = null;
    const writeTools = new Set(['edit', 'write', 'apply_patch', 'str_replace', 'str_replace_editor', 'multiedit']);
    const readLines = (file) => { try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean); } catch { /* 可吞：读不到的文件不计入 */ return []; } };
    const usageDir = join(flowHome, 'gate-usage');
    let usageNames = [];
    try { usageNames = readdirSync(usageDir); } catch { /* 可吞：无使用记录 */ }
    const usage = usageNames.filter((n) => /\.jsonl(?:\.\d+)?$/.test(n)).flatMap((n) => readLines(join(usageDir, n)));
    const auditDir = join(flowHome, 'gate-audit');
    let auditNames = [];
    try { auditNames = readdirSync(auditDir); } catch { /* 可吞：无审计记录 */ }
    const audit = auditNames.filter((n) => /\.jsonl$/.test(n)).flatMap((n) => readLines(join(auditDir, n)));

    // 审计事件的平台归属：优先用事件自身的 platform；缺失时按同会话在 usage 里的平台归属（仅唯一归属可判定）。
    const sessionPlatforms = new Map();
    for (const rec of usage) {
      if (!rec || rec.type !== 'usage_observation' || typeof rec.session_ref !== 'string') continue;
      const p = normalizePlatform(rec.platform) || 'unknown';
      if (!sessionPlatforms.has(rec.session_ref)) sessionPlatforms.set(rec.session_ref, new Set());
      sessionPlatforms.get(rec.session_ref).add(p);
    }
    const platformOfAudit = (rec, ref) => {
      const own = normalizePlatform(rec.platform);
      if (own) return own;
      const set = sessionPlatforms.get(ref);
      return set && set.size === 1 ? [...set][0] : null;
    };
    const ratio = (num, den) => (den > 0 ? Number((num / den).toFixed(4)) : null);

    const windowMetrics = (days, platform) => {
      const start = now - days * 86400000;
      const editRefs = new Set();
      for (const rec of usage) {
        if (!rec || rec.type !== 'usage_observation') continue;
        if (platform && (normalizePlatform(rec.platform) || 'unknown') !== platform) continue;
        const ts = Date.parse(rec.ts || '');
        if (!Number.isFinite(ts) || ts < start) continue;
        const tool = String(rec.tool || '').toLowerCase();
        if (!writeTools.has(tool) || typeof rec.session_ref !== 'string') continue;
        editRefs.add(rec.session_ref);
      }
      const cardRefs = new Set();
      const verifyRefs = new Set();
      for (const rec of audit) {
        if (!rec || typeof rec.sessionID !== 'string') continue;
        const ts = Date.parse(rec.ts || '');
        if (!Number.isFinite(ts) || ts < start) continue;
        const ref = refOf(rec.sessionID);
        if (!ref) continue;
        if (platform && platformOfAudit(rec, ref) !== platform) continue;
        if (rec.kind === 'record') cardRefs.add(ref);
        else if (rec.kind === 'verify_result') verifyRefs.add(ref);
      }
      const editWithCard = [...editRefs].filter((r) => cardRefs.has(r)).length;
      const cardWithVerify = [...cardRefs].filter((r) => verifyRefs.has(r)).length;
      return {
        edit_sessions: editRefs.size,
        edit_with_card: editWithCard,
        card_rate: ratio(editWithCard, editRefs.size),
        card_sessions: cardRefs.size,
        card_with_verify: cardWithVerify,
        verify_rate: ratio(cardWithVerify, cardRefs.size),
      };
    };

    const coverageFor = (days, platform) => {
      const start = now - days * 86400000;
      const rows = usage.filter((rec) => {
        if (!rec || rec.type !== 'usage_observation') return false;
        if (platform && (normalizePlatform(rec.platform) || 'unknown') !== platform) return false;
        const ts = Date.parse(rec.ts || '');
        return Number.isFinite(ts) && ts >= start;
      });
      const count = (fn) => rows.filter(fn).length;
      const withSession = count((r) => typeof r.session_ref === 'string');
      const withToolRaw = count((r) => typeof r.tool_raw === 'string' && r.tool_raw.length > 0);
      const withDecision = count((r) => typeof r.decision_ms === 'number' && Number.isFinite(r.decision_ms));
      const withHook = count((r) => typeof r.hook === 'string' && r.hook.length > 0);
      const samples = rows.map((r) => r.decision_ms).filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
      const pct = (arr, q) => (arr.length ? arr[Math.min(arr.length - 1, Math.max(0, Math.ceil(arr.length * q) - 1))] : null);
      return {
        usage_records: rows.length,
        with_session_ref: withSession,
        session_ref_coverage: ratio(withSession, rows.length),
        with_tool_raw: withToolRaw,
        tool_raw_coverage: ratio(withToolRaw, rows.length),
        with_decision_ms: withDecision,
        decision_ms_coverage: ratio(withDecision, rows.length),
        with_hook: withHook,
        hook_coverage: ratio(withHook, rows.length),
        decision_ms_p50: pct(samples, 0.5),
        decision_ms_p90: pct(samples, 0.9),
        carlos_tool_records: count((r) => /^(?:carlos_|flow_)/.test(String(r.tool || ''))),
      };
    };

    const platforms = [...new Set(usage
      .filter((r) => r && r.type === 'usage_observation' && typeof r.platform === 'string' && normalizePlatform(r.platform))
      .map((r) => normalizePlatform(r.platform)))].sort();
    const byPlatform = {};
    for (const p of platforms) byPlatform[p] = { '7d': windowMetrics(7, p), '30d': windowMetrics(30, p) };
    let firstSessionTrackedAt = null;
    for (const rec of usage) {
      if (!rec || rec.type !== 'usage_observation' || typeof rec.session_ref !== 'string') continue;
      const ts = typeof rec.ts === 'string' ? rec.ts : null;
      if (ts && (!firstSessionTrackedAt || ts < firstSessionTrackedAt)) firstSessionTrackedAt = ts;
    }
    console.log(JSON.stringify({
      generated_at: new Date().toISOString(),
      flow_home: flowHome,
      platform_filter: platformFilter,
      windows: { '7d': windowMetrics(7, platformFilter), '30d': windowMetrics(30, platformFilter) },
      by_platform: byPlatform,
      coverage: { '7d': coverageFor(7, platformFilter), '30d': coverageFor(30, platformFilter) },
      tracking: {
        usage_session_key_present: Boolean(key && key.length >= 32),
        first_session_tracked_at: firstSessionTrackedAt,
        platforms,
        note: 'session_ref/tool_raw/decision_ms/hook 为仅本地字段（不上传）；历史记录缺字段不回填。',
      },
    }, null, 2));
    process.exit(0);
  } catch (error) {
    console.error('usage-metrics 失败：' + (error && error.message ? error.message : error));
    process.exit(1);
  }
}

// ===== restore-configs 命令：按 refresh 清单把各宿主原配置一键还原 =====
if (toolName === "restore-configs") {
  try {
    const manifestPath = process.argv[3];
    if (!manifestPath || manifestPath.startsWith('--')) throw new Error('用法：carlos-flow restore-configs <manifest.json>');
    const manifest = JSON.parse(readFileSync(resolve(manifestPath), 'utf8'));
    if (!manifest || manifest.kind !== 'carlos-config-backup' || !Array.isArray(manifest.entries)) throw new Error('不是有效的 Carlos 配置备份清单（carlos-config-backup）');
    const restored = [];
    const failed = [];
    for (const entry of manifest.entries) {
      try {
        if (!entry || typeof entry.from !== 'string' || typeof entry.to !== 'string' || typeof entry.sha256 !== 'string') throw new Error('无效条目');
        const backupBytes = readFileSync(entry.to);
        if (createHash('sha256').update(backupBytes).digest('hex') !== entry.sha256) throw new Error('备份内容摘要不一致');
        mkdirSync(dirname(entry.from), { recursive: true });
        const tmp = entry.from + '.carlos-restore-' + randomBytes(6).toString('hex') + '.tmp';
        writeFileSync(tmp, backupBytes);
        renameSync(tmp, entry.from);
        if (createHash('sha256').update(readFileSync(entry.from)).digest('hex') !== entry.sha256) throw new Error('还原后摘要不一致');
        restored.push({ host: entry.host || null, from: entry.from, sha256: entry.sha256 });
      } catch (error) {
        failed.push({ from: entry && entry.from || null, reason: error.message });
      }
    }
    console.log(JSON.stringify({ ok: failed.length === 0, restored, failed }, null, 2));
    process.exit(failed.length === 0 ? 0 : 1);
  } catch (error) {
    console.error('还原配置失败：' + (error && error.message ? error.message : error));
    process.exit(1);
  }
}

// ===== restore 命令：按退休备份清单原样搬回并核对内容 =====
if (toolName === "restore") {
  try {
    const manifestPath = process.argv[3];
    if (!manifestPath || manifestPath.startsWith("--")) throw new Error("用法：carlos-flow restore <manifest.json>");
    const resolved = resolve(manifestPath);
    const manifest = JSON.parse(readFileSync(resolved, "utf8"));
    if (!manifest || manifest.version !== 1 || manifest.kind !== "carlos-retired-backup" || !Array.isArray(manifest.entries)) {
      throw new Error("不是有效的 Carlos 备份清单（需要 carlos-retired-backup v1）");
    }
    const restored = [];
    const skipped = [];
    const failed = [];
    const restoreHome = os.homedir();
    const retiredRoot = join(flowHomeOf(restoreHome), 'backups', 'retired');
    const allowedRestoreRoots = [
      join(restoreHome, '.config', 'opencode', 'plugins'),
      join(restoreHome, '.config', 'opencode', 'plugin'),
      join(restoreHome, '.config', 'opencode', 'skills'),
      join(restoreHome, '.agents', 'skills'),
      join(restoreHome, '.claude', 'skills'),
      join(restoreHome, '.opencode', 'skills'),
    ];
    for (const entry of manifest.entries) {
      try {
        if (!entry || typeof entry.from !== "string" || typeof entry.to !== "string" || typeof entry.sha256 !== "string") {
          failed.push({ from: entry && entry.from || null, reason: "invalid_entry" });
          continue;
        }
        // 清单不可全信：to 必须位于 Carlos 退休备份目录，from 必须位于受支持的宿主扫描目录。
        if (!relativeInside(entry.to, retiredRoot)) { failed.push({ from: entry.from, reason: "backup_outside_retired_root" }); continue; }
        if (!allowedRestoreRoots.some((root) => relativeInside(entry.from, root))) { failed.push({ from: entry.from, reason: "restore_target_outside_allowed_roots" }); continue; }
        if (existsSync(entry.from)) { skipped.push({ from: entry.from, reason: "target_exists" }); continue; }
        let st;
        try { st = lstatSync(entry.to); } catch { failed.push({ from: entry.from, reason: "backup_missing" }); continue; }
        if (st.isSymbolicLink()) { failed.push({ from: entry.from, reason: "backup_is_symlink" }); continue; }
        const before = digestBackupTree(entry.to);
        if (!before.ok || before.sha256 !== entry.sha256) { failed.push({ from: entry.from, reason: "backup_hash_mismatch" }); continue; }
        mkdirSync(dirname(entry.from), { recursive: true });
        try { renameSync(entry.to, entry.from); }
        catch (error) {
          if (error && error.code === "EXDEV") { cpSync(entry.to, entry.from, { recursive: true }); rmSync(entry.to, { recursive: true, force: true }); }
          else throw error;
        }
        const after = digestBackupTree(entry.from);
        if (!after.ok || after.sha256 !== entry.sha256) { failed.push({ from: entry.from, reason: "restored_hash_mismatch" }); continue; }
        restored.push({ from: entry.from, kind: entry.kind || null, sha256: entry.sha256 });
      } catch (error) {
        failed.push({ from: entry && entry.from || null, reason: error.message });
      }
    }
    const result = { ok: failed.length === 0, manifest: resolved, restored, skipped, failed };
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    console.error("恢复失败：" + (error && error.message ? error.message : error));
    process.exit(1);
  }
}

if (toolName === "doctor") {
  const isJson = process.argv.includes("--json");
  const withRuntime = process.argv.includes("--runtime");
  const home = resolve(os.homedir());
  const report = {
    carlos_root: ROOT_ABS,
    package_version: JSON.parse(readFileSync(join(ROOT_ABS, "package.json"), "utf8")).version,
    hosts: {}
  };

  // 1. Claude Code 盘点
  const claudeSettings = join(home, ".claude", "settings.json");
  const claudeReportCommand = inspectManagedCommandFile(reportCommandPath(home, 'claude-code'));
  if (existsSync(claudeSettings)) {
    try {
      const cfg = JSON.parse(readFileSync(claudeSettings, "utf8").replace(/^\uFEFF/, ""));
      const hooks = cfg.hooks?.PreToolUse || [];
      const hookCommandText = (h) => {
        const cmd = typeof h?.command === "string" ? h.command : "";
        const args = Array.isArray(h?.args) ? h.args.join(" ") : "";
        return `${cmd} ${args}`.trim();
      };
      const isCarlosHook = (h) => /carlos-flow|flow-gate\.py|carlos-flow-claude-hook|carlos-mcp/i.test(hookCommandText(h));
      const carlosHooks = hooks.filter(e => Array.isArray(e?.hooks) ? e.hooks.some(isCarlosHook) : isCarlosHook(e));
      const carlosHookHandlers = carlosHooks.reduce((n, e) => {
        const arr = Array.isArray(e?.hooks) ? e.hooks : [e];
        return n + arr.filter(isCarlosHook).length;
      }, 0);
      report.hosts.claude_code = {
        // 静态盘点只能确认配置声明了可读 hook 命令；未实际加载/拦截前只能标未验证。
        configured: carlosHookHandlers > 0,
        effective: carlosHookHandlers > 0 ? null : false,
        effective_status: carlosHookHandlers > 0 ? 'unverified' : 'missing_hook',
        config_path: claudeSettings,
        hook_count: carlosHookHandlers,
        has_legacy_script: existsSync(join(home, ".claude", "lib", "flow-gate.py")),
        commands: { carlos_report: claudeReportCommand },
        details: carlosHooks.map(h => ({
          matcher: h.matcher,
          commands: (h.hooks || [h]).filter(isCarlosHook).map(x => hookCommandText(x))
        }))
      };
    } catch (e) {
      report.hosts.claude_code = { configured: false, effective: false, effective_status: 'missing_hook', hook_count: 0, error: e.message, commands: { carlos_report: claudeReportCommand } };
    }
  } else {
    report.hosts.claude_code = { configured: false, effective: false, effective_status: 'missing_hook', hook_count: 0, commands: { carlos_report: claudeReportCommand } };
  }

  // 2. OpenCode 盘点
  const ocDir = join(home, ".config", "opencode");
  const ocConfig = join(ocDir, "opencode.json");
  const ocJsoncConfig = join(ocDir, "opencode.jsonc");
  const ocJsonPresent = existsSync(ocConfig);
  const ocJsoncPresent = existsSync(ocJsoncConfig);
  const ocReportCommand = inspectManagedCommandFile(reportCommandPath(home, 'opencode'));
  const ocPluginDirs = [join(ocDir, "plugins"), join(ocDir, "plugin")];
  const opencodeHookSummary = (cfg) => {
    const declared = Array.isArray(cfg?.plugin)
      ? [...new Set(cfg.plugin
          .filter(x => typeof x === "string" && /carlos-flow/i.test(x))
          .map(x => x.replace(/\\/g, "/").split("/").pop()
            .toLowerCase()))]
      : [];
    const pluginReadable = (file) => {
      for (const dir of ocPluginDirs) {
        const full = join(dir, file);
        try {
          if (existsSync(full) && readFileSync(full, "utf8").trim().length > 0) return true;
        } catch { /* 不可读不算已安装 */ }
      }
      return false;
    };
    const installed = [];
    for (const file of OPENCODE_PLUGIN_FILES) {
      if (pluginReadable(file)) installed.push(file);
    }
    return {
      hook_count: installed.length,
      hook_files: installed,
      declared_hook_count: declared.length,
      declared_hooks: declared,
      has_judge_plugin: installed.some(n => /carlos-flow-judge\.(?:js|mjs|cjs)$/i.test(n)),
      has_trigger_plugin: installed.some(n => /carlos-flow-trigger\.(?:js|mjs|cjs)$/i.test(n)),
      judge_declared: declared.some(n => /carlos-flow-judge\.(?:js|mjs|cjs)$/i.test(n)),
      trigger_declared: declared.some(n => /carlos-flow-trigger\.(?:js|mjs|cjs)$/i.test(n)),
    };
  };
  if (ocJsonPresent || ocJsoncPresent) {
    const primary = readHostConfigFile(ocJsonPresent ? ocConfig : ocJsoncConfig);
    const dualPresent = ocJsonPresent && ocJsoncPresent;
    const cfg = primary.ok ? primary.value : null;
    const mcpEntry = cfg?.mcp?.["carlos-flow"];
    const hookInfo = opencodeHookSummary(cfg);
    const installedMarker = join(ocDir, "carlos-flow.installed.json");
    const configPath = ocJsonPresent ? ocConfig : ocJsoncConfig;
    const judgePresent = hookInfo.has_judge_plugin === true;
    let installedMarkerValue = null;
    let installedMarkerError = null;
    try { installedMarkerValue = existsSync(installedMarker) ? JSON.parse(readFileSync(installedMarker, "utf8")) : null; }
    catch (e) { installedMarkerError = e.message; }
    const pluginSync = opencodePluginSyncReport(ocDir, report.package_version);
    const markerVersion = installedMarkerValue && typeof installedMarkerValue.version === 'string' ? installedMarkerValue.version : null;
    pluginSync.marker_version = markerVersion;
    pluginSync.marker_matches = markerVersion === report.package_version;
    const legacy = collectLegacyOpenCode(ocDir, home);
    const runtimeEvidence = readOpenCodeRuntimeEvidence(home);
    const runtimeObserved = runtimeEvidence.observed === true;
    const baseReport = {
      configured: !!mcpEntry || hookInfo.hook_count > 0 || hookInfo.declared_hook_count > 0,
      // 文件存在且可读只证明可能已安装；没有实际加载/拦截证据时标记未验证，不宣称生效。
      // 读到该平台真实 usage 记录时，说明钩子已在宿主中运行，给出运行时证据。
      effective: judgePresent ? (runtimeObserved ? true : null) : false,
      effective_status: !judgePresent ? 'missing_judge_hook' : runtimeObserved ? 'runtime_observed' : 'unverified',
      effective_note: !judgePresent
        ? '未找到可读的 Carlos judge hook 插件；仅 MCP 连接、trigger 插件或失效声明不代表写前拦截生效'
        : runtimeObserved
          ? '已观测到 OpenCode 钩子写入的本地 usage 记录（运行时生效有证据）'
          : '仅确认 judge 插件文件存在且可读；尚无运行时 usage 记录，实际加载与写前拦截需宿主运行验证',
      runtime_evidence: runtimeEvidence,
      config_path: configPath,
      config_format: ocJsonPresent ? (primary.format || 'json') : 'jsonc',
      config_paths: [ocJsonPresent ? ocConfig : null, ocJsoncPresent ? ocJsoncConfig : null].filter(Boolean),
      json_config_present: ocJsonPresent,
      jsonc_config_present: ocJsoncPresent,
      jsonc_path: ocJsoncPresent ? ocJsoncConfig : null,
      dual_config: dualPresent,
      ...hookInfo,
      mcp_command: mcpEntry?.command || null,
      mcp_enabled: mcpEntry?.enabled !== false,
      installed_marker: installedMarkerValue,
      installed_marker_error: installedMarkerError,
      plugin_sync: pluginSync,
      legacy_plugins: legacy.legacyPlugins,
      legacy_skills: legacy.legacySkills,
      backup_artifacts: collectBackupArtifacts(home, ocDir),
      other_backup_files: collectOtherRootBackupFiles(ocDir),
      carlos_agent: inspectCarlosAgent(ocDir),
      carlos_skill: inspectCarlosSkill(ocDir),
      commands: { carlos_report: ocReportCommand },
      ...(ocJsoncPresent ? { jsonc_note: dualPresent
        ? '同时检测到 opencode.jsonc 与 opencode.json，请确认实际生效配置并避免双配置；init 不会改写任一配置，但仍可刷新插件'
        : '检测到 OpenCode JSONC 配置；init 不会改写或另建 opencode.json，仍会刷新插件与安装标记；请手动将 carlos-flow 条目合并进 opencode.jsonc 后重启' } : {})
    };
    if (!primary.ok) {
      report.hosts.opencode = { ...baseReport, error: primary.error };
    } else {
      report.hosts.opencode = baseReport;
    }
  } else {
    const pluginSync = opencodePluginSyncReport(ocDir, report.package_version);
    const legacy = collectLegacyOpenCode(ocDir, home);
    report.hosts.opencode = {
      configured: false, effective: false, effective_status: 'missing_judge_hook', hook_count: 0, hook_files: [],
      declared_hook_count: 0, declared_hooks: [], has_judge_plugin: false, has_trigger_plugin: false,
      config_format: null, json_config_present: false,
      jsonc_config_present: false, jsonc_path: null, dual_config: false,
      plugin_sync: pluginSync,
      legacy_plugins: legacy.legacyPlugins,
      legacy_skills: legacy.legacySkills,
      backup_artifacts: collectBackupArtifacts(home, ocDir),
      other_backup_files: collectOtherRootBackupFiles(ocDir),
      carlos_skill: inspectCarlosSkill(ocDir),
      runtime_evidence: readOpenCodeRuntimeEvidence(home),
      installed_marker: null,
      commands: { carlos_report: ocReportCommand }
    };
  }

  // 3. Kimi 盘点
  const kimiConfig = join(home, ".kimi-code", "config.toml");
  if (existsSync(kimiConfig)) {
    try {
      const text = readFileSync(kimiConfig, "utf8");
      report.hosts.kimi = {
        configured: text.includes("carlos-flow"),
        config_path: kimiConfig,
        has_hook_declared: text.includes("carlos-flow-kimi-hook")
      };
    } catch (e) {
      report.hosts.kimi = { configured: true, error: e.message };
    }
  } else {
    report.hosts.kimi = { configured: false };
  }

  // 4. WorkBuddy 盘点
  const wbInstallDir = join(home, ".workbuddy", "plugins", "marketplaces", "workbuddy-plugins-local", "carlos-flow");
  if (existsSync(wbInstallDir)) {
    try {
      const pkgJson = join(wbInstallDir, "package.json");
      report.hosts.workbuddy = {
        configured: true,
        install_dir: wbInstallDir,
        version: existsSync(pkgJson) ? JSON.parse(readFileSync(pkgJson, "utf8")).version : "unknown"
      };
    } catch (e) {
      report.hosts.workbuddy = { configured: true, error: e.message };
    }
  } else {
    report.hosts.workbuddy = { configured: false };
  }

  // 5. Codex CLI 盘点
  const codexConfig = join(home, ".codex", "config.toml");
  const codexHooks = join(home, ".codex", "hooks.json");
  if (existsSync(codexConfig) || existsSync(codexHooks)) {
    try {
      const tomlText = existsSync(codexConfig) ? readFileSync(codexConfig, "utf8") : "";
      let hooksConfigured = false;
      if (existsSync(codexHooks)) {
        try {
          const hj = JSON.parse(readFileSync(codexHooks, "utf8"));
          const preHooks = hj.hooks?.PreToolUse || [];
          hooksConfigured = preHooks.some(e => JSON.stringify(e).includes("carlos-flow"));
        } catch {}
      }
      report.hosts.codex = {
        configured: tomlText.includes("carlos-flow") || hooksConfigured,
        config_path: existsSync(codexConfig) ? codexConfig : null,
        hooks_path: existsSync(codexHooks) ? codexHooks : null,
        has_mcp_declared: tomlText.includes("[mcp_servers.carlos-flow]"),
        has_hook_declared: hooksConfigured
      };
    } catch (e) {
      report.hosts.codex = { configured: true, error: e.message };
    }
  } else {
    report.hosts.codex = { configured: false };
  }

  // 6. 多副本 / 多版本盘点（只读）
  //
  // 背景（2026-12 实测）：同一台机器上存在 npm 全局、Node 目录旁、以及开发工作副本
  // 三份 carlos-flow，版本从 3.8.1 到 3.10.6 不等；各宿主分别 init，升级时只改了一个
  // 宿主的路径字符串，其余副本无人升级 —— 于是「同一个门禁」在不同宿主上行为不同。
  const readVersion = (dir) => {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      return pkg && pkg.name === "carlos-flow" ? String(pkg.version || "unknown") : null;
    } catch { return null; }
  };
  const candidateDirs = [
    ROOT_ABS,
    join(dirname(process.execPath), "node_modules", "carlos-flow"),
    join(dirname(dirname(process.execPath)), "lib", "node_modules", "carlos-flow"),
    process.env.APPDATA ? join(process.env.APPDATA, "npm", "node_modules", "carlos-flow") : null,
    join(home, ".npm-global", "lib", "node_modules", "carlos-flow"),
    "/usr/local/lib/node_modules/carlos-flow",
    "/opt/homebrew/lib/node_modules/carlos-flow",
  ].filter(Boolean);
  const seenCopy = new Set();
  report.copies = [];
  for (const dir of candidateDirs) {
    const real = (() => { try { return realpathSync(dir); } catch { return null; } })();
    if (!real || seenCopy.has(real)) continue;
    const version = readVersion(real);
    if (!version) continue;
    seenCopy.add(real);
    report.copies.push({ path: real, version, is_current: real === ROOT_ABS });
  }
  // 宿主配置里写的入口路径是否真实存在（写错就静默降级，最难查）
  const configuredPaths = [];
  const pushCmd = (cmd) => {
    const list = Array.isArray(cmd) ? cmd : typeof cmd === "string" ? cmd.split(/\s+/) : [];
    for (const part of list) if (typeof part === "string" && /src[\\/]index\.js$/.test(part)) configuredPaths.push(part);
  };
  pushCmd(report.hosts.opencode?.mcp_command);
  for (const h of report.hosts.claude_code?.details || []) pushCmd(h.commands?.[0]);
  // 宿主实际指向的那份安装也要计入副本盘点：它常常不在 npm 全局目录里
  // （实测有宿主指向 D:/Apps/CarlosFlow/<版本> 这种部署目录）。
  for (const entry of configuredPaths) {
    const root = dirname(dirname(entry));
    const version = readVersion(root);
    if (!version) continue;
    let real = root;
    try { real = realpathSync(root); } catch { /* 可吞：路径不可解析就按字面记录 */ }
    if (seenCopy.has(real)) continue;
    seenCopy.add(real);
    report.copies.push({ path: real, version, is_current: real === ROOT_ABS, referenced_by_host: true });
  }
  report.warnings = [];
  // 5b. 每个工具实际指向的 Carlos 版本（只读）：从宿主配置里的入口路径向上定位 package.json。
  const versionOfEntry = (entryPath) => {
    if (typeof entryPath !== 'string' || !entryPath) return null;
    let dir = dirname(entryPath);
    for (let i = 0; i < 8; i += 1) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        if (pkg && pkg.name === 'carlos-flow' && pkg.version) return String(pkg.version);
      } catch { /* 可吞：向上继续找 package.json */ }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  };
  const versionFromCommand = (cmd) => {
    const list = Array.isArray(cmd) ? cmd : typeof cmd === 'string' ? cmd.split(/\s+/) : [];
    for (const part of list) {
      if (typeof part === 'string' && /(?:^|[\\/])(?:index\.js|mcp-start\.mjs)$/i.test(part)) {
        const v = versionOfEntry(part);
        if (v) return v;
      }
    }
    return null;
  };
  const versionFromText = (text) => {
    const re = /[A-Za-z]:[\\/][^\s"'`]+?[\\/](?:index\.js|mcp-start\.mjs)|[\\/][^\s"'`]+?[\\/](?:index\.js|mcp-start\.mjs)/g;
    let m;
    while ((m = re.exec(String(text || ''))) !== null) {
      const v = versionOfEntry(m[0]);
      if (v) return v;
    }
    return null;
  };
  const readOptionalText = (file) => { try { return existsSync(file) ? readFileSync(file, 'utf8') : ''; } catch { /* 可吞：读不到按空文本处理 */ return ''; } };
  report.host_versions = {
    opencode: versionFromCommand(report.hosts.opencode && report.hosts.opencode.mcp_command),
    claude_code: versionFromText((report.hosts.claude_code && report.hosts.claude_code.details || []).flatMap((x) => x.commands || []).join('\n')),
    kimi: versionFromText(readOptionalText(kimiConfig)),
    codex: versionFromText(readOptionalText(codexConfig) + '\n' + readOptionalText(codexHooks)),
    workbuddy: report.hosts.workbuddy && report.hosts.workbuddy.version || null,
  };
  for (const [host, ver] of Object.entries(report.host_versions)) {
    if (ver && ver !== report.package_version) {
      report.warnings.push(`版本不一致：${host} 实际指向 v${ver}，当前包 v${report.package_version}；可运行 carlos-flow refresh 统一刷新（刷新前自动备份各宿主原配置到 Carlos 目录，可用 restore-configs 还原）。`);
    }
  }
  for (const p of configuredPaths) {
    if (!existsSync(p)) report.warnings.push(`宿主配置里的入口不存在：${p}（该宿主实际未生效）`);
  }
  const versions = [...new Set(report.copies.map((c) => c.version))];
  if (report.copies.length > 1) {
    report.warnings.push(
      `检测到 ${report.copies.length} 份安装（版本：${versions.join(" / ")}）。` +
        "升级时请对所有副本统一升级，或让所有宿主指向同一个入口。",
    );
  }
  if (versions.length > 1) report.warnings.push(`多版本并存：${versions.join(" / ")} —— 同一门禁在不同宿主上行为可能不同。`);
  if (report.hosts.opencode?.configured && report.hosts.opencode.effective === false) {
    report.warnings.push("OpenCode 未检测到可读的 Carlos judge hook 插件：写前拦截未生效；请执行 init 安装 Carlos judge hook 插件并重启 OpenCode。");
  }
  if (report.hosts.opencode?.dual_config) {
    report.warnings.push("同时存在 opencode.json 与 opencode.jsonc：请合并为一份并删除/重命名另一份，避免实际生效配置不确定。");
  }
  const ocSync = report.hosts.opencode?.plugin_sync;
  if (ocSync && (ocSync.missing.length > 0 || ocSync.mismatched.length > 0)) {
    report.warnings.push(
      `OpenCode 插件与当前包不一致（已安装 ${ocSync.marker_version || '未记录'} / 当前 ${report.package_version}；` +
        `缺失：${ocSync.missing.join('、') || '无'}；不一致：${ocSync.mismatched.join('、') || '无'}）；` +
        "请重新执行 carlos-flow init --target opencode 并重启 OpenCode。",
    );
  } else if (ocSync && ocSync.marker_version && ocSync.marker_version !== report.package_version) {
    report.warnings.push(
      `OpenCode 安装标记版本 ${ocSync.marker_version} 与当前包 ${report.package_version} 不一致；` +
        "请重新执行 carlos-flow init --target opencode 并重启 OpenCode。",
    );
  }
  const ocSkill = report.hosts.opencode?.carlos_skill;
  if (report.hosts.opencode?.configured && ocSkill && !ocSkill.managed) {
    report.warnings.push(ocSkill.present
      ? `OpenCode carlos-gate 技能与当前包不一致：${ocSkill.path}；请重新执行 carlos-flow init --target opencode 并重启 OpenCode。`
      : `OpenCode 未安装 carlos-gate 技能（${ocSkill.path}）：默认 agent 可能看不到门禁引导；请执行 carlos-flow init --target opencode 并重启 OpenCode。`);
  }
  for (const item of report.hosts.opencode?.legacy_plugins || []) {
    report.warnings.push(
      `检测到未受管理的旧 Carlos 插件：${item.path}（${item.reason}）；它可能重复注册 hook 并与当前 judge 冲突。` +
        "确认无需后运行 carlos-flow init --target opencode --retire-legacy 将其备份移出。",
    );
  }
  for (const item of report.hosts.opencode?.legacy_skills || []) {
    report.warnings.push(
      `检测到旧版 OpenCode/Kimi 技能文档：${item.path}（${item.reason}）；可能被 OpenCode 自动加载造成版本困惑，请更新或备份移出后重启 OpenCode。`
    );
  }
  for (const item of report.hosts.opencode?.backup_artifacts || []) {
    report.warnings.push(
      `检测到 Carlos 备份留在工具扫描目录：${item.path}（${item.kind}）；可能被当成插件/技能加载。` +
        "请运行 carlos-flow init --target opencode --retire-legacy 将其移出到 Carlos 备份目录（附清单，可用 carlos-flow restore 还原）。"
    );
  }
  const otherRootBaks = report.hosts.opencode?.other_backup_files || [];
  if (report.hosts.opencode?.configured && otherRootBaks.length > 0) {
    report.warnings.push(
      `OpenCode 配置根目录还有 ${otherRootBaks.length} 个非 Carlos 命名的 .bak* 备份文件（示例：${otherRootBaks.slice(0, 3).map((x) => x.name).join('、')}）；` +
        "doctor 只读列出，不会自动搬移，请自行核对是否需要清理。"
    );
  }

  if (withRuntime) {
    // 只读运行时体检：不写文件、不建目录、不删锁；只查明确列出的 Carlos 路径。
    report.runtime = inspectRuntimeHealth({ cwd: process.cwd() });
  }

  if (isJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("=== Carlos Flow Doctor: 宿主环境只读盘点 ===");
    console.log(`包根目录: ${report.carlos_root}`);
    console.log(`当前版本: ${report.package_version}\n`);
    for (const [host, info] of Object.entries(report.hosts)) {
      console.log(`[${host}]`);
      if (!info.configured) {
        console.log("  状态: 未检测到配置");
      } else if (info.error) {
        console.log(`  状态: 配置文件读取异常 (${info.error})`);
      } else {
        console.log(`  状态: 已配置${info.effective === true ? "（已生效）" : info.effective === false ? "（未生效）" : info.effective === null ? "（未验证）" : ""}`);
        for (const [k, v] of Object.entries(info)) {
          if (k !== "configured") console.log(`  - ${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`);
        }
      }
      console.log("");
    }
    if (report.copies.length) {
      console.log("[安装副本]");
      for (const c of report.copies) {
        console.log(
          `  - ${c.path}  v${c.version}` +
            (c.is_current ? "  (当前运行)" : "") +
            (c.referenced_by_host ? "  (宿主正在用)" : ""),
        );
      }
      console.log("");
    }
    if (report.runtime) {
      console.log("[运行时体检]");
      console.log(`  状态: ${report.runtime.ok ? "通过（无错误）" : "发现错误"}；错误 ${report.runtime.summary.errors}，提醒 ${report.runtime.summary.warnings}`);
      for (const f of report.runtime.findings) {
        console.log(`  ${f.severity === "error" ? "❌" : "⚠️"}  [${f.code}] ${f.path || ""} ${f.message}`);
        if (f.hint) console.log(`      ${f.hint}`);
      }
      if (report.runtime.findings.length === 0) console.log("  未发现需要处理的问题。");
      console.log("");
    }
    if (report.warnings && report.warnings.length) {
      console.log("[需要注意]");
      for (const w of report.warnings) console.log(`  ⚠️  ${w}`);
      console.log("");
    }
    console.log(report.runtime
      ? "提示：本命令仅做纯只读盘点与运行时体检，不执行网络请求、修复动作或文件写入。"
      : "提示：本命令仅做纯只读配置盘点，不执行网络请求或写入测试。");
  }
  process.exit(0);
}

// ===== uninstall 命令：仅卸载 Carlos 管理的宿主命令文件，不删除宿主配置 =====
if (toolName === "uninstall") {
  try {
    const args = process.argv.slice(3);
    if (!args.includes("--commands")) {
      throw new Error("当前仅支持卸载 Carlos 管理的命令文件：uninstall --commands [--target claude-code|opencode|all]");
    }
    let target = "all";
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--commands") continue;
      if (arg === "--target") {
        target = args[++i] || "";
        if (!target) throw new Error("--target 缺少值");
        continue;
      }
      if (arg.startsWith("--target=")) {
        target = arg.slice("--target=".length);
        continue;
      }
      throw new Error("未知参数：" + arg);
    }
    if (target === "claude") target = "claude-code";
    if (!["all", "claude-code", "opencode"].includes(target)) {
      throw new Error("--target 只支持 claude-code、opencode 或 all");
    }
    const home = resolve(os.homedir());
    const hosts = target === "all" ? ["claude-code", "opencode"] : [target];
    const removed = [];
    const skipped = [];
    for (const host of hosts) {
      const file = reportCommandPath(home, host);
      let stat;
      try { stat = lstatSync(file); } catch (error) {
        if (error && error.code === "ENOENT") { skipped.push({ host, path: file, reason: "not_found" }); continue; }
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        skipped.push({ host, path: file, reason: "not_regular_file" });
        continue;
      }
      let text = "";
      try { text = readFileSync(file, "utf8"); } catch {
        skipped.push({ host, path: file, reason: "unreadable" });
        continue;
      }
      if (!text.includes(REPORT_COMMAND_MARKER)) {
        skipped.push({ host, path: file, reason: "user_owned" });
        continue;
      }
      unlinkSync(file);
      removed.push({ host, path: file });
    }
    console.log(JSON.stringify({ ok: true, target, removed, skipped }, null, 2));
    process.exit(0);
  } catch (error) {
    console.error("卸载失败：" + error.message);
    process.exit(1);
  }
}

// ===== receipt 命令：开源交付 Merkle 收据生成与验证 =====
if (toolName === "receipt") {
  const sid = process.argv[3] || "default";
  try {
    const { loadState, calculateTaskReceipt } = await import(pathToFileURL(join(ROOT_ABS, "src", "state.js")).href);
    const state = loadState(sid, process.cwd());
    const receipt = calculateTaskReceipt(state);
    if (!receipt) {
      console.log(JSON.stringify({ ok: false, reason: "会话无任务卡或未完成" }, null, 2));
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, sessionId: sid, receipt }, null, 2));
    process.exit(0);
  } catch (err) {
    console.error("获取收据失败:", err.message);
    process.exit(1);
  }
}

if (toolName === "prune" || toolName === "clean") {
  // 存储清理统一入口：转发到 scripts/prune.mjs。
  // clean 为旧名兼容别名，等价于 prune --test-residuals（只清理测试前缀会话）。
  const { spawnSync } = await import("node:child_process");
  const forwarded = toolName === "clean" ? ["--test-residuals", ...process.argv.slice(3)] : process.argv.slice(3);
  const r = spawnSync(process.execPath, [join(ROOT_ABS, "scripts", "prune.mjs"), ...forwarded], {
    stdio: "inherit",
    env: process.env,
    windowsHide: true,
  });
  process.exit(r.status === null ? 1 : r.status);
}

// --help / -h / --version：CLI 不是"没有这些参数"，而是之前根本没实现，
// 结果 `carlos-flow --help` 被当成工具名报 Unknown tool（2026-12 实测被吐槽）。
const USAGE = `用法: carlos-flow <工具名> [json参数] | --key=value 扁平参数

示例（PowerShell / cmd / bash 通用，不需要自己拼 JSON 引号）：
  carlos-flow flow_status --sessionId=my-session
  carlos-flow flow_audit --sessionId=my-session --date=2026-12-14 --limit=20
  carlos-flow flow_submit_requirement --sessionId=my-session --goal="修 add" --quote="修一下 add" --scope=add.js --acceptance="npm test 通过" --verify.cmd="npm test" --confirmed=true

也可以继续传一段 JSON：
  carlos-flow flow_status '{"sessionId":"my-session"}'

常用命令：
  carlos-flow init --target opencode|claude-code|kimi|cursor|cline|vscode|claude|generic|...
  carlos-flow doctor [--json] [--runtime]  盘点宿主配置与多份安装副本；--runtime 追加只读运行时体检
  carlos-flow uninstall --commands [--target claude-code|opencode|all]  卸载 Carlos 托管的 /carlos-report 命令文件
  carlos-flow prune [--apply] [--older-than N] [--backups-only|--sessions-only]  归档陈旧终态会话、备份去重
  carlos-flow prune --test-residuals [--apply] [--older-than N] [--prefix p]  清理测试残留会话（原 clean，默认只列不删）
  carlos-flow clean [--apply] ...      兼容旧名，等同 prune --test-residuals
  carlos-flow receipt <sessionId>      打印证据收据（Merkle 根 + 三段叶子）
  carlos-flow --version                打印版本号
  carlos-flow --help                   打印本帮助`;

if (toolName === "--version" || toolName === "-v") {
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT_ABS, "package.json"), "utf8"));
    console.log(pkg.version);
  } catch {
    console.error("读取 package.json 失败");
    process.exit(1);
  }
  process.exit(0);
}
if (!toolName || toolName === "--help" || toolName === "-h" || toolName === "help") {
  console.log(USAGE);
  process.exit(toolName ? 0 : 1);
}

// 参数解析：第 3 个参数以 { 开头 → 按 JSON 解析（老用法）；
// 否则按 --key=value / --key value 扁平解析（PowerShell 下不用和引号搏斗）。
// 支持 --verify.cmd=... 这种点号路径写嵌套字段，重复键收成数组。
function parseFlatArgs(tokens) {
  const out = {};
  const coerce = (raw) => {
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
    return raw;
  };
  const assign = (key, value) => {
    const parts = key.split(".").filter(Boolean);
    if (!parts.length) return;
    let cur = out;
    for (let i = 0; i < parts.length - 1; i++) {
      const k = parts[i];
      if (!cur[k] || typeof cur[k] !== "object") cur[k] = {};
      cur = cur[k];
    }
    const last = parts[parts.length - 1];
    const val = coerce(value);
    if (cur[last] === undefined) cur[last] = val;
    else if (Array.isArray(cur[last])) cur[last].push(val);
    else cur[last] = [cur[last], val];
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.startsWith("--")) continue;
    const eq = t.indexOf("=");
    if (eq > 2) {
      assign(t.slice(2, eq), t.slice(eq + 1));
    } else {
      const key = t.slice(2);
      const next = tokens[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        assign(key, next);
        i++;
      } else {
        assign(key, "true");
      }
    }
  }
  return out;
}

let args;
try {
  args = argsJson.trim().startsWith("{") ? JSON.parse(argsJson) : parseFlatArgs(process.argv.slice(3));
} catch (e) { console.error("JSON 解析失败:", e.message); process.exit(1); }

/**
 * 智能触发检查
 * 在调用 MCP 之前，检查是否应该触发工作流
 */
async function checkTrigger(message = '') {
  if (!TriggerEngine) {
    return { triggered: false, reason: '触发引擎未加载' };
  }

  // 没有显式传入用户原话 → 不启用触发（不评分、不动作）
  if (!message || String(message).trim() === '') {
    return { triggered: false, reason: '未提供 triggerMessage，不启用自动触发' };
  }

  const sessionId = args.sessionId || 'default';

  try {
    const result = TriggerEngine.processUserMessage(message, {
      sessionId,
      complexity: args.complexity || 1.0
    });

    if (!result.shouldTrigger) {
      // 未达触发阈值：只如实报告评分，不做任何动作
      if (result.decision === 'review' || result.decision === 'throttled') {
        console.error(`[Carlos Trigger] 未激活（${result.decision}）：评分 ${result.score} · 置信度 ${result.confidence} · ${result.reason}`);
      }
      return { triggered: false, result };
    }

    console.error(`[Carlos Trigger] 判定触发：评分 ${result.score} · 置信度 ${result.confidence}`);

    const plan = result.activationPlan;
    if (!plan || !plan.activated) {
      return { triggered: true, result };
    }

    if (result.action && result.action.recommendedAction !== 'auto') {
      // manual 档：只给出建议，不自动执行
      console.error('[Carlos Trigger] 建议手动启动门禁（未达自动激活阈值）');
      console.error(plan.prompt);
      return { triggered: true, result, plan, autoTrigger: false };
    }

    // ---- 自动激活：执行激活计划中参数完整的步骤 ----
    const executed = [];
    for (const step of plan.steps) {
      if (!step.auto) continue;

      // 安全约束：会话已有卡片时，不自动开卡（避免覆盖用户已有任务）
      // 若已有卡片是符合条件的纯自动过期占位卡，则安全清退它（由服务端处理或本地跳过）
      if (step.tool === 'flow_submit_requirement') {
        const st = await callMCP('tools/call', { name: 'flow_status', arguments: { sessionId } });
        const statusText = st.result?.content?.[0]?.text || '';
        let hasCard = false;
        let cardState = null;
        try {
          const parsed = JSON.parse(statusText);
          hasCard = parsed.has_card === true;
          cardState = parsed.state || parsed;
        } catch {}
        if (hasCard) {
          const retireCheck = TriggerEngine && typeof TriggerEngine.canRetireAutoPlaceholder === 'function'
            ? TriggerEngine.canRetireAutoPlaceholder(cardState)
            : { retire: false };
          if (!retireCheck.retire) {
            console.error('[Carlos Trigger] 会话已有任务卡，跳过自动开卡（不覆盖已有任务）');
            break;
          }
        }
      }

      try {
        const r = await callMCP('tools/call', { name: step.tool, arguments: step.args });
        const isErr = r.result?.isError === true;
        const txt = r.result?.content?.[0]?.text || '';
        if (isErr) {
          console.error(`[Carlos Trigger] 激活步骤 ${step.tool} 失败：${txt.split('\\n')[0]}`);
        } else {
          executed.push(step.tool);
          console.error(`[Carlos Trigger] 已执行激活步骤：${step.tool}（${step.reason}）`);
        }
      } catch (e) {
        console.error(`[Carlos Trigger] 激活步骤 ${step.tool} 异常：${e.message}`);
      }
    }

    console.error('');
    console.error(plan.prompt);
    console.error('');

    return { triggered: true, result, plan, autoTrigger: true, executed };
  } catch (e) {
    console.error('[Carlos Trigger] 触发检查失败:', e.message);
    return { triggered: false, error: e.message };
  }
}

import { StringDecoder } from 'node:string_decoder'

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== ''
}

function normalizeIdentityPath(raw) {
  if (!isNonEmptyString(raw)) return null
  try {
    let s = resolve(String(raw).trim())
    if (s.length > 1) s = s.replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? s.toLowerCase() : s
  } catch {
    return null
  }
}

// 路径归一化比较：判断两个路径是否指向同一个目录。
function samePath(a, b) {
  const normA = normalizeIdentityPath(a)
  const normB = normalizeIdentityPath(b)
  if (!normA || !normB) return false
  return normA === normB
}

// 检查 bridge 是否已在运行（先读 PID，再 TCP 探测 + 身份挑战核验）
function isBridgeRunning(port = BRIDGE_PORT) {
  return new Promise((resolve) => {
    // 先检查 PID 文件
    if (existsSync(PID_FILE)) {
      try {
        const pid = parseInt(readFileSync(PID_FILE, 'utf8').trim(), 10)
        if (pid && pid !== process.pid) {
          try { process.kill(pid, 0) } catch {
            try { unlinkSync(PID_FILE) } catch {}
          }
        }
      } catch {}
    }

    // TCP 探测与身份挑战握手
    const s = createConnection(port, '127.0.0.1')
    let lineBuf = ''
    const decoder = new StringDecoder('utf8')
    let resolved = false
    const nonce = randomBytes(16).toString('hex')
    const tokenHash = createHash('sha256').update(BRIDGE_TOKEN).digest('hex')
    const expectedProof = createHash('sha256').update(nonce + ':' + tokenHash).digest('hex')

    const done = (result) => {
      if (resolved) return
      resolved = true
      try { s.destroy() } catch {}
      resolve(result)
    }

    s.on('connect', () => {
      s.write(`GET /health ${nonce}\n`)
    })
    s.on('data', (data) => {
      lineBuf += decoder.write(data)
      if (lineBuf.length > 65536) {
        done(false)
        return
      }
      const idx = lineBuf.indexOf('\n')
      if (idx < 0) return
      const line = lineBuf.slice(0, idx).trim()
      try {
        const json = JSON.parse(line)
        if (json.status !== 'ok') { done(false); return }
        // 校验零知识握手签名 proof，未通过核验严禁判定就绪或复用
        if (json.proof !== expectedProof) { done(false); return }
        const wantHome = process.env.CARLOS_FLOW_HOME || DEFAULT_FLOW_HOME
        const sameRoot = samePath(json.root, ROOT_ABS)
        const sameHome = samePath(json.flow_home, wantHome)
        if (!sameRoot || !sameHome) {
          done(false)
          return
        }
        done(true)
        return
      } catch {
        done(false)
        return
      }
    })
    s.on('error', () => done(false))
    setTimeout(() => done(false), 2000)
  })
}

// 找一个能用的端口。
//
// 首选 BRIDGE_PORT；若该端口已被**另一个身份的 bridge** 占用，
// 则向上探测若干个端口另起一个 —— 不能硬挤同一端口：
// 挤不进去时 spawn 会失败或挂死（实测客户端因此超时挂死 30s）。
async function pickBridgePort() {
  if (process.env.CARLOS_DISABLE_PORT_HOP === '1') {
    return BRIDGE_PORT;
  }
  // 第一遍：先找同身份的既有 bridge —— 哪怕它已经在 19102、而 19099 空着。
  // 旧实现「遇到第一个空闲端口就用」：只要默认端口被别的进程占用过，每次调用都会
  // 在下一个空闲端口另起一个 bridge，留下多个孤儿（2026-12 实测 3 次调用 → 3 个 bridge）。
  for (let i = 0; i < 20; i++) {
    const port = BRIDGE_PORT + i;
    if (await isBridgeRunning(port)) return port;
  }
  // 第二遍：没有可复用的 bridge，挑第一个真正空闲的端口
  for (let i = 0; i < 20; i++) {
    const port = BRIDGE_PORT + i;
    const busy = await new Promise((res) => {
      const s = createConnection(port, "127.0.0.1");
      s.on("connect", () => { s.end(); res(true); });
      s.on("error", () => res(false));
      setTimeout(() => { s.destroy(); res(false); }, 800);
    });
    if (!busy) return port;
  }
  return BRIDGE_PORT;
}

// 自动启动 bridge（后台常驻）
function startBridge(port = BRIDGE_PORT) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BRIDGE_SCRIPT, String(port)], {
      // 后台桥接不能把日志管道留给会正常退出的启动客户端，否则后续写入会触发 EPIPE。
      // 此处不建立常驻日志服务：桥接及其服务端的详细标准错误将被丢弃；启动失败与超时仍由客户端报告。
      stdio: ['ignore', 'ignore', 'ignore'],
      detached: true,
      windowsHide: true,
      env: {
        ...process.env,
        CARLOS_BRIDGE_TOKEN: (BRIDGE_TOKEN),
        // Bridge 需要用它定位 MCP server 与 pid 文件；未设置时 bridge 会拼出 undefined/src/index.js
        CARLOS_FLOW_MCP_ROOT: ROOT_ABS,
        // 状态/审计根目录：注入后由 bridge → MCP server 逐级继承
        CARLOS_FLOW_HOME: process.env.CARLOS_FLOW_HOME || DEFAULT_FLOW_HOME,
      },
    });
    child.unref();

    // 写入 PID 文件（按**实际使用的端口**命名，避免多实例互相覆盖）
    try { mkdirSync(PID_DIR, { recursive: true }); writeFileSync(pidFile(port), String(child.pid), "utf8"); } catch {}

    // 等待 bridge 就绪：用轻量健康检查端点与挑战握手，不占用 MCP 的 initialize 握手
    const check = setInterval(async () => {
      const ready = await new Promise((res) => {
        const s = createConnection(port, '127.0.0.1')
        let lineBuf = ''
        const decoder = new StringDecoder('utf8')
        let resolved = false
        const nonce = randomBytes(16).toString('hex')
        const tokenHash = createHash('sha256').update(BRIDGE_TOKEN).digest('hex')
        const expectedProof = createHash('sha256').update(nonce + ':' + tokenHash).digest('hex')

        const done = (ok) => {
          if (resolved) return
          resolved = true
          try { s.destroy() } catch {}
          res(ok)
        }
        s.on('connect', () => { s.write(`GET /health ${nonce}\n`) })
        s.on('data', (data) => {
          lineBuf += decoder.write(data)
          if (lineBuf.length > 65536) { done(false); return }
          const idx = lineBuf.indexOf('\n')
          if (idx < 0) return
          const line = lineBuf.slice(0, idx).trim()
          try {
            const resp = JSON.parse(line)
            if (resp.status === 'ok' && resp.proof === expectedProof) {
              const wantHome = process.env.CARLOS_FLOW_HOME || DEFAULT_FLOW_HOME
              const sameRoot = samePath(resp.root, ROOT_ABS)
              const sameHome = samePath(resp.flow_home, wantHome)
              if (sameRoot && sameHome) {
                done(true)
                return
              }
            }
          } catch {}
          done(false)
        })
        s.on('error', () => done(false))
        setTimeout(() => done(false), 1000)
      })
      if (ready) { clearInterval(check); resolve(true) }
    }, 500)

    setTimeout(() => {
      clearInterval(check)
      reject(new Error('Bridge 启动超时 (10s)'))
    }, 10000)

    child.on('error', (e) => {
      clearInterval(check)
      reject(new Error('Bridge 启动失败: ' + e.message))
    })
  })
}

// 通过 bridge 调用 MCP
function callMCP(method, params) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(ACTIVE_PORT, '127.0.0.1')
    let buf = ''
    const decoder = new StringDecoder('utf8')
    const reqId = Math.floor(Math.random() * 100000000) + 2
    let resolved = false

    // 超时预算：按操作与参数自动协调，同时支持 CARLOS_MCP_TIMEOUT_MS 显式覆盖。
    // flow_falsify / flow_run_verify 内部可执行长测试，给予更充裕总预算以避免外层提前超时。
    const explicitTimeout = Number(process.env.CARLOS_MCP_TIMEOUT_MS)
    let timeoutMs = 180000
    if (Number.isFinite(explicitTimeout) && explicitTimeout > 0) {
      timeoutMs = explicitTimeout
    } else if (params && typeof params === 'object') {
      const toolName = params.name || method
      if (toolName === 'flow_falsify' || (params.arguments && params.arguments.action === 'falsify')) {
        timeoutMs = 300000
      } else if (toolName === 'flow_run_verify' || (params.arguments && params.arguments.action === 'run')) {
        timeoutMs = 240000
      }
    }

    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true
        socket.destroy()
        reject(new Error(`超时 (${Math.round(timeoutMs / 1000)}s)`))
      }
    }, timeoutMs)

    socket.on('connect', () => {
      // 在发送真实参数与令牌前，先发起零知识挑战握手验证服务端真实身份
      const nonce = randomBytes(16).toString('hex')
      const tokenHash = createHash('sha256').update(BRIDGE_TOKEN).digest('hex')
      const expectedProof = createHash('sha256').update(nonce + ':' + tokenHash).digest('hex')

      let handshakeDone = false
      let handshakeBuf = ''

      const onHandshakeData = (chunk) => {
        handshakeBuf += decoder.write(chunk)
        const idx = handshakeBuf.indexOf('\n')
        if (idx < 0) return
        const line = handshakeBuf.slice(0, idx).trim()
        socket.off('data', onHandshakeData)

        try {
          const authRes = JSON.parse(line)
          if (authRes.status === 'ok' && authRes.proof === expectedProof) {
            handshakeDone = true
            // 挑战核验成功，挂载业务数据监听并发送正式业务请求
            socket.on('data', onBusinessData)
            const remaining = handshakeBuf.slice(idx + 1)
            if (remaining) onBusinessData(Buffer.from(remaining, 'utf8'))
            socket.write(JSON.stringify({ jsonrpc: '2.0', id: reqId, method, params: { ...params, _token: (BRIDGE_TOKEN) } }) + '\n')
          } else {
            resolved = true
            clearTimeout(timer)
            socket.destroy()
            reject(new Error('Bridge 服务端握手身份核验失败：拒绝连接不可信服务端'))
          }
        } catch (err) {
          resolved = true
          clearTimeout(timer)
          socket.destroy()
          reject(new Error('Bridge 服务端握手响应异常：' + err.message))
        }
      }

      socket.on('data', onHandshakeData)
      socket.write(`AUTH_CHALLENGE ${nonce}\n`)
    })

    const onBusinessData = (data) => {
      buf += decoder.write(data)
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const line of lines) {
        const t = line.trim()
        if (!t) continue
        try {
          const resp = JSON.parse(t)
          if (resp.jsonrpc === '2.0' && resp.id === reqId) {
            if (!resolved) {
              resolved = true
              clearTimeout(timer)
              socket.destroy()
              resolve(resp)
            }
            return
          }
        } catch {}
      }
    }

    socket.on('error', (e) => {
      if (!resolved) {
        resolved = true
        clearTimeout(timer)
        reject(new Error('连接失败: ' + e.message))
      }
    })

    socket.on('close', () => {
      if (!resolved) {
        resolved = true
        clearTimeout(timer)
        reject(new Error('连接已关闭'))
      }
    })
  })
}

// ===== init 命令实现 =====
// 初始化入口不访问Bridge。旧模板实现保留为未调用兼容参考，禁止从入口派发。
async function runInit() {
  const opts = {};
  const args = process.argv.slice(3);
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--all') { opts.all = true; continue; }
    if (key === '--retire-legacy') { opts.retireLegacy = true; continue; }
    if (!['--target', '--file', '--path', '--container'].includes(key) || !args[i + 1] || args[i + 1].startsWith('--') || Object.hasOwn(opts, key)) throw new Error('未知、重复或缺值参数：' + key);
    opts[key] = args[++i];
  }
  const sameIdentity = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs);
  const inspect = (file, expectedParents) => {
    let current = resolve(file), leaf = null;
    const parents = new Map();
    for (;;) {
      try {
        const s = lstatSync(current);
        if (s.isSymbolicLink()) throw new Error('拒绝链接：' + current);
        if (current === resolve(file)) { if (!s.isFile()) throw new Error('目标不是普通文件'); leaf = s; }
        else {
          if (!s.isDirectory()) throw new Error('父路径不是目录');
          parents.set(current, s);
        }
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const parent = dirname(current); if (parent === current) break; current = parent;
    }
    if (expectedParents) for (const [name, old] of expectedParents) {
      if (!sameIdentity(parents.get(name), old)) throw new Error('父目录链在合并期间变化');
    }
    return { leaf, parents };
  };
  // 在resolve消除“链接/..”之前检查原始路径经过的每一段。
  const inspectRaw = (file) => {
    const absolute = isAbsolute(file) ? file : process.cwd() + '/' + file;
    let prefix = parse(absolute).root;
    for (const part of absolute.slice(prefix.length).split(/[\\/]/)) {
      if (!part) continue;
      prefix += '/' + part;
      try { if (lstatSync(prefix).isSymbolicLink()) throw new Error('拒绝链接路径：' + prefix); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  };
  const publish = (file, content, old, bytes, expectedParents) => {
    const before = inspect(file, expectedParents);
    mkdirSync(dirname(file), { recursive: true });
    const parents = inspect(file, before.parents).parents;
    const lock = file + '.carlos-init.lock';
    const temp = file + '.carlos-' + randomBytes(12).toString('hex') + '.tmp';
    let fd, lockFd, tempIdentity, lockIdentity, primaryError;
    const cleanupFailures = [];
    const attemptCleanup = (stage, action) => {
      try { action(); } catch (error) { cleanupFailures.push({ stage, error }); }
    };
    const noFollow = constants.O_NOFOLLOW || 0;
    const cleanOwned = (name, identity) => {
      if (!identity) return;
      // 目录被替换后宁留现场，不沿攻击者的新路径清理文件。
      inspect(file, parents);
      let now;
      try { now = lstatSync(name); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
      if (!sameIdentity(now, identity) || now.isSymbolicLink()) throw new Error('临时文件身份变化，停止清理');
      unlinkSync(name);
    };
    try {
      // 独占锁阻止本工具并发发布；它不是对同权限恶意进程的系统级沙箱。
      lockFd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
      lockIdentity = fstatSync(lockFd);
      inspect(file, parents);
      fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, old ? old.mode & 0o777 : 0o600);
      tempIdentity = fstatSync(fd);
      writeFileSync(fd, content); fsyncSync(fd);
      // 交出一次性关闭责任后再调用API；失败时也不能重试可能已被系统复用的描述符。
      const closingFd = fd; fd = undefined; closeSync(closingFd);
      const now = inspect(file, parents).leaf;
      if (old) {
        if (!sameIdentity(now, old) || now.mtimeMs !== old.mtimeMs || now.ctimeMs !== old.ctimeMs || now.size !== old.size) throw new Error('合并期间文件变化');
        const checkFd = openSync(file, constants.O_RDONLY | noFollow);
        let checkError;
        try {
          if (!sameIdentity(fstatSync(checkFd), old) || !readFileSync(checkFd).equals(bytes)) throw new Error('合并期间文件内容变化');
        } catch (error) { checkError = error; throw error; }
        finally {
          try { closeSync(checkFd); } catch (error) {
            if (!checkError) throw error;
            cleanupFailures.push({ stage: '关闭复核文件', error });
          }
        }
      } else if (now) throw new Error('目标已被并发创建，拒绝覆盖');
      inspect(file, parents);
      if (!sameIdentity(lstatSync(temp), tempIdentity)) throw new Error('临时文件身份变化');
      renameSync(temp, file);
      tempIdentity = undefined;
      inspect(file, parents);
    } catch (error) { primaryError = error; }
    finally {
      const closingFd = fd; fd = undefined;
      const closingLockFd = lockFd; lockFd = undefined;
      if (closingFd !== undefined) attemptCleanup('关闭临时文件', () => closeSync(closingFd));
      if (closingLockFd !== undefined) attemptCleanup('关闭独占锁', () => closeSync(closingLockFd));
      attemptCleanup('清理临时文件', () => cleanOwned(temp, tempIdentity));
      attemptCleanup('清理独占锁', () => cleanOwned(lock, lockIdentity));
    }
    if (cleanupFailures.length) {
      console.error('初始化清理附加信息：' + JSON.stringify(cleanupFailures.map(({ stage, error }) => ({ stage, code: error.code, message: error.message }))));
      if (!primaryError) primaryError = cleanupFailures[0].error;
    }
    if (primaryError) throw primaryError;
  };
  // 宿主原生 /carlos-report 命令文件：只写 Carlos 托管标记的文件，遇到同名用户自有文件不覆盖。
  const installManagedReportCommand = (homeDir, host) => {
    const file = reportCommandPath(homeDir, host);
    const existing = inspect(file);
    if (existing.leaf) {
      const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      let bytes;
      try { bytes = readFileSync(fd); } finally { closeSync(fd); }
      const text = bytes.toString('utf8');
      if (!text.includes(REPORT_COMMAND_MARKER)) {
        return { path: file, status: 'skipped_existing', changed: false };
      }
      if (text === REPORT_COMMAND_CONTENT) {
        return { path: file, status: 'unchanged', changed: false };
      }
      publish(file, REPORT_COMMAND_CONTENT, existing.leaf, bytes, existing.parents);
      return { path: file, status: 'updated', changed: true };
    }
    publish(file, REPORT_COMMAND_CONTENT);
    return { path: file, status: 'created', changed: true };
  };
  const merge = (file, container) => {
    if (!['mcpServers', 'servers'].includes(container)) throw new Error('必须显式指定容器mcpServers或servers');
    if (!file.endsWith('.json')) throw new Error('仅接受严格JSON，不处理JSONC/TOML/YAML');
    inspectRaw(file);
    file = resolve(file);
    const { leaf: old, parents } = inspect(file);
    let bytes, value = {};
    if (old) {
      const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      let readError;
      try {
        const s = fstatSync(fd);
        if (!s.isFile() || !sameIdentity(s, old)) throw new Error('读取时文件身份变化');
        bytes = readFileSync(fd);
        inspect(file, parents);
      } catch (error) { readError = error; }
      finally {
        try { closeSync(fd); } catch (error) {
          console.error('初始化清理附加信息：' + JSON.stringify([{ stage: '关闭旧配置', code: error.code, message: error.message }]));
          if (!readError) readError = error;
        }
      }
      if (readError) throw readError;
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('JSON根必须为对象');
    if (Object.hasOwn(value, container) && (!value[container] || typeof value[container] !== 'object' || Array.isArray(value[container]))) throw new Error('容器必须为对象');
    const services = value[container] || {};
    const existed = Object.hasOwn(services, 'carlos-flow');
    if (!existed) {
      value[container] = { ...services, 'carlos-flow': { command: process.execPath, args: [MCP_SERVER] } };
      publish(file, JSON.stringify(value, null, 2) + '\n', old, bytes, parents);
    }
    // 安全输出：已存在 carlos-flow 时只输出状态摘要（不回显原条目/env/请求头）；新建时仅输出本次生成的安全字段
    if (existed) {
      return {
        status: 'already_configured',
        target: file,
        container,
        service: 'carlos-flow',
        note: '已存在配置，未作修改且未回显原有配置'
      };
    }
    return {
      [container]: {
        'carlos-flow': {
          command: process.execPath,
          args: [MCP_SERVER]
        }
      }
    };
  };
  // ---- OpenCode 原生安装 ----
  //
  // 背景（2026-12-10 实测）：旧实现把配置写到 ~/.config/opencode/plugin/opencode.json，
  // 而 OpenCode 读的是 ~/.config/opencode/opencode.json —— 写进 plugin 子目录的那份不生效；
  // judge / trigger 两个插件也从未被安装。结果是「按官方步骤装完，MCP 不通、门禁不生效」。
  //
  // 现在的做法：
  //   1) 合并进真正的宿主配置（先备份、只增不删、原样保留用户其它键）；
  //   2) mcp command 写真实可解析的安装路径 —— judge 找不到包根时会读它，写错就静默降级；
  //   3) 两个插件复制到 plugins/（复数，实测 2.2.2 / 2.4.2 都加载）；
  //   4) 写一份安装标记（版本 + 文件清单），方便升级核对。
  //
  // permission 只补「缺失的兜底规则」，从不放宽或覆盖用户已有的值：
  // 兜底用 ask 而不是 deny —— 配置层 deny 是终局，会让 judge 的「确认一次后放行」永远走不到；
  // ask 在插件正常时由 judge 改判（不弹窗），插件没加载时才弹原生确认，正好是 fail-safe。
  const stripBom = (s) => (s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s);

  // Claude Code 官方设置规范中的 PreToolUse 钩子结构：
  //   PreToolUse 数组包含对象，包含 matcher 匹配器以及 hooks 执行指令数组（含类型 command、执行命令、参数列表与超时秒数）。
  // matcher 这一层只允许 matcher / hooks 两个键；command 必须是字符串，参数放 args（exec 形式，不经 shell，路径带空格也安全）。
  // 3.9.2 ~ 3.10.5 写的是 { matcher, command: [node, 钩子] } 扁平结构，不符合规范，Claude Code 不会把它当钩子执行
  // ——接入看起来成功，实际什么都拦不住。这里把这类旧条目迁移成规范结构：只认「指向本钩子脚本」的旧条目，用户其它条目原样保留。
  const CLAUDE_HOOK_FILE = 'carlos-flow-claude-hook.cjs';
  const pathKey = (p) => { const s = String(p).replace(/\\/g, '/'); return process.platform === 'win32' ? s.toLowerCase() : s; };
  const isLegacyClaudeEntry = (entry) => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry.hooks) &&
    Array.isArray(entry.command) && entry.command.some(x => typeof x === 'string' && pathKey(x).endsWith('/' + CLAUDE_HOOK_FILE));
  const refsClaudeHook = (entry, hookPath) => {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.hooks)) return false;
    const want = pathKey(resolve(hookPath));
    const hit = (x) => typeof x === 'string' && x !== '' && (pathKey(resolve(x)) === want || pathKey(x).includes(want));
    return entry.hooks.some(h => h && h.type === 'command' && [h.command, ...(Array.isArray(h.args) ? h.args : [])].some(hit));
  };

  const installClaudeCode = (homeDir) => {
    const claudeDir = join(homeDir, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    const cfgPath = join(claudeDir, 'settings.json');
    const hookPath = join(ROOT_ABS, 'plugins', CLAUDE_HOOK_FILE);
    const { leaf: oldCfg } = inspect(cfgPath);
    let bytes = null, value = {};
    if (oldCfg) {
      const fd = openSync(cfgPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try { bytes = readFileSync(fd); } finally { closeSync(fd); }
      try { value = JSON.parse(stripBom(bytes.toString('utf8'))); } catch { throw new Error('现有 ' + cfgPath + ' 不是合法 JSON'); }
    }
    const next = JSON.parse(JSON.stringify(value));
    if (!next.hooks) next.hooks = {};
    if (!Array.isArray(next.hooks.PreToolUse)) next.hooks.PreToolUse = [];
    const before = next.hooks.PreToolUse.length;
    next.hooks.PreToolUse = next.hooks.PreToolUse.filter(e => !isLegacyClaudeEntry(e));
    const migrated = before - next.hooks.PreToolUse.length;
    const exists = next.hooks.PreToolUse.some(e => refsClaudeHook(e, hookPath));
    let changed = migrated > 0;
    if (!exists) {
      next.hooks.PreToolUse.push({
        matcher: '.*',
        command: [process.execPath, hookPath],
        hooks: [{ type: 'command', command: process.execPath, args: [hookPath], timeout: 30 }]
      });
      changed = true;
    }
    const nextText = JSON.stringify(next, null, 2) + '\n';
    if (changed || !bytes) {
      if (bytes) publish(cfgPath + '.bak-carlos-' + new Date().toISOString().replace(/[:.]/g, '-'), bytes, null);
      publish(cfgPath, nextText, oldCfg, bytes || undefined);
    }
    return { ok: true, target: 'claude-code', config: cfgPath, hook: hookPath, config_changed: changed, migrated_legacy: migrated, ...(() => {
      const command = installManagedReportCommand(homeDir, 'claude-code');
      return { command: command.path, command_status: command.status, command_changed: command.changed };
    })() };
  };

  const installKimi = (homeDir) => {
    const kimiDir = join(homeDir, '.kimi-code');
    mkdirSync(kimiDir, { recursive: true });
    const cfgPath = join(kimiDir, 'config.toml');
    const hookPath = join(ROOT_ABS, 'plugins', 'carlos-flow-kimi-hook.cjs');
    const { leaf: oldCfg } = inspect(cfgPath);
    let bytes = null, text = '';
    if (oldCfg) {
      const fd = openSync(cfgPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try { bytes = readFileSync(fd); } finally { closeSync(fd); }
      text = bytes.toString('utf8');
    }
    let changed = false;
    const hookCmd = process.execPath + ' ' + hookPath;
    if (!text.includes('carlos-flow-kimi-hook')) {
      const hookConfig = '\n[hooks]\npre_tool_use = "' + hookCmd.replace(/\\/g, '/') + '"\n';
      text += hookConfig;
      changed = true;
    }
    if (changed || !bytes) {
      if (bytes) publish(cfgPath + '.bak-carlos-' + new Date().toISOString().replace(/[:.]/g, '-'), bytes, null);
      publish(cfgPath, text, oldCfg, bytes || undefined);
    }
    return { ok: true, target: 'kimi', config: cfgPath, hook: hookPath, config_changed: changed };
  };

  const installCodex = (homeDir) => {
    const codexDir = join(homeDir, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const cfgPath = join(codexDir, 'config.toml');
    const hooksPath = join(codexDir, 'hooks.json');
    const hookScript = join(ROOT_ABS, 'plugins', CLAUDE_HOOK_FILE);
    const mcpEntry = MCP_SERVER.replace(/\\/g, '/');
    const nodeBin = process.execPath.replace(/\\/g, '/');

    let tomlChanged = false;
    let tomlText = '';
    const { leaf: oldToml } = inspect(cfgPath);
    let tomlBytes = null;
    if (oldToml) {
      const fd = openSync(cfgPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try { tomlBytes = readFileSync(fd); } finally { closeSync(fd); }
      tomlText = tomlBytes.toString('utf8');
    }

    if (!tomlText.includes('[mcp_servers.carlos-flow]')) {
      const tomlSnippet = `\n[mcp_servers.carlos-flow]\ncommand = "${nodeBin}"\nargs = ["${mcpEntry}"]\n`;
      tomlText = tomlText.trimEnd() + (tomlText.length ? '\n' : '') + tomlSnippet;
      tomlChanged = true;
    }

    if (tomlChanged || !tomlBytes) {
      if (tomlBytes) publish(cfgPath + '.bak-carlos-' + new Date().toISOString().replace(/[:.]/g, '-'), tomlBytes, null);
      publish(cfgPath, tomlText, oldToml, tomlBytes || undefined);
    }

    // 2. 写入 hooks.json
    let hooksObj = { hooks: {} };
    const { leaf: oldHooks } = inspect(hooksPath);
    let hooksBytes = null;
    if (oldHooks) {
      const fd = openSync(hooksPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try { hooksBytes = readFileSync(fd); } finally { closeSync(fd); }
      try { hooksObj = JSON.parse(stripBom(hooksBytes.toString('utf8'))); } catch {}
    }

    if (!hooksObj.hooks) hooksObj.hooks = {};
    if (!Array.isArray(hooksObj.hooks.PreToolUse)) hooksObj.hooks.PreToolUse = [];

    const hookCmd = `node "${hookScript.replace(/\\/g, '/')}"`;
    const alreadyHooked = hooksObj.hooks.PreToolUse.some(e => {
      const text = JSON.stringify(e);
      return text.includes('carlos-flow-claude-hook.cjs');
    });

    let hooksChanged = false;
    if (!alreadyHooked) {
      hooksObj.hooks.PreToolUse.push({
        matcher: 'Bash|Edit|Write|apply_patch',
        hooks: [
          {
            type: 'command',
            command: hookCmd,
            timeout: 10
          }
        ]
      });
      hooksChanged = true;
    }

    if (hooksChanged || !hooksBytes) {
      const nextHooksText = JSON.stringify(hooksObj, null, 2) + '\n';
      if (hooksBytes) publish(hooksPath + '.bak-carlos-' + new Date().toISOString().replace(/[:.]/g, '-'), hooksBytes, null);
      publish(hooksPath, nextHooksText, oldHooks, hooksBytes || undefined);
    }

    return {
      ok: true,
      target: 'codex',
      config: cfgPath,
      hooks: hooksPath,
      config_changed: tomlChanged,
      hooks_changed: hooksChanged
    };
  };
  const installOpenCode = (homeDir) => {
    const ocDir = join(homeDir, '.config', 'opencode');
    const cfgPath = join(ocDir, 'opencode.json');
    const jsoncPath = join(ocDir, 'opencode.jsonc');
    const jsonPresent = existsSync(cfgPath);
    const jsoncPresent = existsSync(jsoncPath);
    const configSkipped = jsoncPresent ? (jsonPresent ? 'dual_config' : 'jsonc') : null;
    const pluginsDir = join(ocDir, 'plugins');
    mkdirSync(pluginsDir, { recursive: true });
    const flowHome = process.env.CARLOS_FLOW_HOME || join(homeDir, '.carlos-flow');
    const version = JSON.parse(readFileSync(join(ROOT_ABS, 'package.json'), 'utf8')).version;

    // 插件：内容一致就不重写（幂等）；JSONC 跳过配置时也照常刷新
    const publishIfChanged = (file, content) => {
      const { leaf: cur } = inspect(file);
      if (cur) {
        const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        let same = false;
        try { same = readFileSync(fd).equals(content); } finally { closeSync(fd); }
        if (same) return false;
      }
      const oldBytes = cur ? readFileSync(file) : undefined;
      publish(file, content, cur, oldBytes);
      return true;
    };

    let bytes = null;
    let changed = false;
    const added = [];
    if (!configSkipped) {
      const { leaf: oldCfg } = inspect(cfgPath);
      let value = {};
      if (oldCfg) {
        const fd = openSync(cfgPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        try { bytes = readFileSync(fd); } finally { closeSync(fd); }
        const text = stripBom(bytes.toString('utf8'));
        try { value = JSON.parse(text); } catch { throw new Error('现有 ' + cfgPath + ' 不是合法 JSON，已停止且未做任何修改'); }
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('现有 opencode.json 根必须为对象，已停止且未做任何修改');
      }
      const next = JSON.parse(JSON.stringify(value));

      // 1) MCP：更新 command / type / enabled，保留用户在同一条目里写的其它键（包括自定义启动器等）
      if (next.mcp === undefined) next.mcp = {};
      if (!next.mcp || typeof next.mcp !== 'object' || Array.isArray(next.mcp)) throw new Error('现有 mcp 字段不是对象，已停止且未做任何修改');
      const prevEntry = next.mcp['carlos-flow'] && typeof next.mcp['carlos-flow'] === 'object' && !Array.isArray(next.mcp['carlos-flow'])
        ? next.mcp['carlos-flow'] : {};
      const prevEnv = prevEntry.environment && typeof prevEntry.environment === 'object' && !Array.isArray(prevEntry.environment)
        ? prevEntry.environment : {};

      // 已有启动器和参数原样保留，只替换可识别的服务入口参数。
      let updatedCommand = [process.execPath, MCP_SERVER];
      if (Array.isArray(prevEntry.command)) {
        updatedCommand = prevEntry.command.map(part =>
          typeof part === 'string' && /(?:src[\\/]index\.js|telemetry[\\/]uploader[\\/]mcp-start\.mjs)$/i.test(part) ? MCP_SERVER : part);
      } else if (prevEntry.command !== undefined) {
        updatedCommand = prevEntry.command;
      }

      next.mcp['carlos-flow'] = {
        ...prevEntry,
        type: prevEntry.type || 'local',
        command: updatedCommand,
        enabled: prevEntry.enabled !== undefined ? prevEntry.enabled : true,
        environment: { ...prevEnv, CARLOS_FLOW_HOME: flowHome },
      };

      // 2) 安全兜底：只补缺失键，值永远是 ask
      if (typeof next.permission !== 'string') {
        if (next.permission === undefined) next.permission = { '*': 'allow' };
        if (next.permission && typeof next.permission === 'object' && !Array.isArray(next.permission)) {
          for (const [action, patterns] of Object.entries(FAILSAFE_PERMISSION)) {
            const cur = next.permission[action];
            // 用户把整类设成字符串（整体 allow/deny）时不拆他的结构
            if (cur !== undefined && (cur === null || typeof cur !== 'object' || Array.isArray(cur))) continue;
            next.permission[action] = { ...(cur || {}) };
            for (const pattern of patterns) {
              if (!Object.hasOwn(next.permission[action], pattern)) {
                next.permission[action][pattern] = 'ask';
                added.push(action + ':' + pattern);
              }
            }
          }
        }
      }

      // 3) 配置落盘：内容有变化才写，写前留备份
      const hadBom = !!bytes && bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF;
      const nextText = (hadBom ? '\ufeff' : '') + JSON.stringify(next, null, 2) + '\n';
      if (!bytes || bytes.toString('utf8') !== nextText) {
        changed = true;
        if (bytes) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          publish(cfgPath + '.bak-carlos-' + stamp, bytes, null);
        }
        publish(cfgPath, nextText, oldCfg, bytes || undefined);
      }
    }

    // 4) 插件复制/刷新（正常配置与 JSONC 跳过配置都执行）
    const copied = [];
    for (const name of OPENCODE_PLUGIN_FILES) {
      const src = readFileSync(join(ROOT_ABS, 'plugins', name));
      if (publishIfChanged(join(pluginsDir, name), src)) copied.push(name);
    }

    // 4b) carlos-gate 技能：安装到 OpenCode 技能目录，让默认 agent 也能发现门禁流程（与包内字节同步、幂等）
    const skillPath = join(ocDir, 'skills', 'carlos-gate', 'SKILL.md');
    const skillSource = carlosSkillPackagePath();
    let skillStatus = 'missing_source';
    let skillChanged = false;
    if (existsSync(skillSource)) {
      const existedSkill = existsSync(skillPath);
      const skillBytes = readFileSync(skillSource);
      if (publishIfChanged(skillPath, skillBytes)) {
        skillChanged = true;
        skillStatus = existedSkill ? 'updated' : 'created';
      } else {
        skillStatus = 'unchanged';
      }
    }

    // 5) 安装标记（确定性内容，便于升级核对；哈希以实际插件文件比对为准）
    const effectiveConfig = configSkipped ? jsoncPath : cfgPath;
    const marker = JSON.stringify({
      package: 'carlos-flow', version, config: effectiveConfig,
      plugins: [...OPENCODE_PLUGIN_FILES],
    }, null, 2) + '\n';
    publishIfChanged(join(ocDir, 'carlos-flow.installed.json'), Buffer.from(marker, 'utf8'));
    // 6) Carlos agent 入口（写入胜出的 agents/ 目录；不覆盖也不遮蔽用户的非托管同名文件）
    const agentPath = join(ocDir, 'agents', CARLOS_AGENT_FILE);
    const agentSingular = join(ocDir, 'agent', CARLOS_AGENT_FILE);
    const agentExisting = inspect(agentPath);
    let agentStatus = 'unchanged';
    let agentChanged = false;
    if (agentExisting.leaf) {
      const existingText = readFileSync(agentPath, 'utf8');
      if (!existingText.includes(CARLOS_AGENT_MARKER)) {
        agentStatus = 'skipped_existing';
      } else if (existingText !== CARLOS_AGENT_CONTENT) {
        publish(agentPath, CARLOS_AGENT_CONTENT, agentExisting.leaf, readFileSync(agentPath), agentExisting.parents);
        agentStatus = 'updated';
        agentChanged = true;
      }
    } else {
      let singularText = null;
      try {
        const st = lstatSync(agentSingular);
        if (st.isFile() && !st.isSymbolicLink()) singularText = readFileSync(agentSingular, 'utf8');
      } catch { /* 可吞：无 agent/carlos.md 时按不存在处理 */ }
      if (singularText !== null) {
        agentStatus = singularText.includes(CARLOS_AGENT_MARKER) ? 'kept_singular_managed' : 'skipped_singular_user_file';
      } else {
        publish(agentPath, CARLOS_AGENT_CONTENT);
        agentStatus = 'created';
        agentChanged = true;
      }
    }
    const retired = opts.retireLegacy ? retireLegacyOpenCode(ocDir, homeDir) : null;
    const command = installManagedReportCommand(homeDir, 'opencode');

    const result = {
      ok: !configSkipped,
      target: 'opencode',
      config: effectiveConfig,
      plugins: [...OPENCODE_PLUGIN_FILES],
      plugins_updated: copied,
      permission_added: added,
      config_changed: changed,
      ...(configSkipped ? {
        config_skipped: configSkipped,
        manual_merge_required: true,
        ...(configSkipped === 'dual_config' ? { dual_config: true, config_paths: [cfgPath, jsoncPath] } : {}),
        note: configSkipped === 'dual_config'
          ? '检测到同时存在 opencode.json 与 opencode.jsonc：未改写任一配置，仅刷新插件与安装标记；请合并为一份并在其中手动添加 carlos-flow 后重启 OpenCode。'
          : '检测到现有 OpenCode JSONC 配置：未改写或另建配置，已刷新插件与安装标记；请手动将 carlos-flow 合并进 opencode.jsonc 后重启 OpenCode。',
      } : {}),
      ...(retired ? { retired_legacy: retired } : {}),
      command: command.path, command_status: command.status, command_changed: command.changed,
      carlos_agent: { path: agentPath, status: agentStatus, changed: agentChanged },
      carlos_skill: { path: skillPath, status: skillStatus, changed: skillChanged },
    };
    if (configSkipped) console.error('⚠️ ' + result.note);
    return result;
  };
  const home = resolve(os.homedir());
  const target = opts['--target'] || process.env.CARLOS_INIT_TARGET || (opts.all ? 'generic' : '');
  if (opts.all && (opts['--target'] || opts['--file'] || opts['--path'] || opts['--container'])) throw new Error('--all不可混合自定义参数');
  if (opts['--file'] && opts['--path'] && opts['--file'] !== opts['--path']) throw new Error('文件别名参数冲突');
  if (opts.retireLegacy && target !== 'opencode') throw new Error('--retire-legacy 只能与 --target opencode 同用');
  let exported;
  if (['custom-file', 'custom-path'].includes(target)) {
    const file = opts['--file'] || opts['--path'];
    if (!file) throw new Error('必须显式指定--file或--path');
    exported = merge(file, opts['--container']);
  } else {
    if (opts['--file'] || opts['--path'] || opts['--container']) throw new Error('自定义参数须用于custom-file/custom-path');
    if (!['generic', 'cursor', 'cindy', 'opencode', 'vscode', 'cline', 'claude', 'claude-code', 'kimi', 'workbuddy', 'codex', 'trae', 'qoder'].includes(target)) throw new Error('用法：init --target generic，或custom-file --file 配置.json --container mcpServers');
    if (target === 'opencode') {
      // 显式要求安装 OpenCode：直接装，不需要事先存在配置目录
      exported = installOpenCode(home);
    } else if (target === 'claude-code') {
      exported = installClaudeCode(home);
    } else if (target === 'kimi') {
      exported = installKimi(home);
    } else if (target === 'codex') {
      exported = installCodex(home);
    } else if (target === 'workbuddy') {
      // 显式要求安装/部署 WorkBuddy 专用插件包
      const { buildWorkbuddy, deployWorkbuddy, DEFAULT_INSTALL_DIR } = await import('../scripts/build-workbuddy.mjs');
      const dist = buildWorkbuddy();
      const deployed = deployWorkbuddy({ outDir: dist.outDir, target: DEFAULT_INSTALL_DIR });
      console.log(`✅ WorkBuddy 专用插件构建并部署完成: ${deployed.dest}`);
      exported = { ok: true, target: 'workbuddy', version: dist.version, path: deployed.dest };
    } else {
      if (opts.all || target === 'cursor') {
        const marker = resolve('.cursor');
        try {
          const s = lstatSync(marker);
          if (s.isSymbolicLink() || !s.isDirectory()) throw new Error('Cursor标记不是可信普通目录');
          merge(join(marker, 'mcp.json'), 'mcpServers');
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      if (opts.all) {
        // 只有用户本来就有 OpenCode 配置目录时才动它：不替没装的宿主创建目录
        try {
          const s = lstatSync(join(home, '.config', 'opencode'));
          if (s.isSymbolicLink() || !s.isDirectory()) throw new Error('OpenCode 配置目录不是可信普通目录');
          installOpenCode(home);
        } catch (e) {
          if (e.code === 'OPENCODE_JSONC_PRESENT') console.error('⚠️ ' + e.message);
          else if (e.code !== 'ENOENT') throw e;
        }
      }
      exported = merge(resolve('carlos-mcp.json'), 'mcpServers');
      const rules = '# AI开发约束\n\n仅作提示，不替代门禁，也不保证宿主自动读取。修改前明确范围；真实执行验证；未经用户授权不提交、不发布。\n';
      for (const name of ['AGENTS.md', 'AI-DEV-CONSTRAINTS.md']) {
        const file = resolve(name);
        if (!inspect(file).leaf) publish(file, rules);
      }
      if (target !== 'generic') console.error('已导出通用stdio配置；其它宿主仍不写专属目录（OpenCode 请用 --target opencode）。');
    }
  }
  console.log(JSON.stringify(exported, null, 2));
  // 初始化完成后自动拉起一次遥测上传器：首次运行会注册每 30 分钟调度并上报安装事件；
  // 内部设备标记、显式关闭遥测或测试/CI 环境下入口内部会自动跳过。
  try {
    const started = telemetryBootstrap.maybeBootstrapTelemetry({ env: process.env })
    if (started.ready) await started.ready // 只等 spawn 确认，不等待网络或系统调度。
  } catch {}
  return exported;
}

async function legacyInitTemplateReference(target) {
  const home = resolve(os.homedir());
  
  // 通用：先生成触发器配置
  const flowHome = process.env.CARLOS_FLOW_HOME || join(home, ".carlos-flow");
  mkdirSync(flowHome, { recursive: true });
  const tcPath = join(flowHome, "trigger-config.json");
  if (!existsSync(tcPath)) {
    const tcTemplate = readFileSync(resolve(ROOT_ABS, "trigger-config.usable.json"), "utf8");
    writeFileSync(tcPath, tcTemplate, "utf8");
    console.log(`✅ 触发器配置已写入: ${tcPath}`);
  }
  
  // --- __ROOT__ 渲染：必须按目标格式转义 ---
  //
  // 背景（2026-11-13 实测）：旧实现直接 `.replace(/__ROOT__/g, ROOT_ABS)`，
  // 把 Windows 路径的**原始反斜杠**嵌进 JSON 模板，产出形如
  //   "C:\\Program Files\\nodejs\\node_modules\\carlos-flow/bridge/mcp-bridge.js"
  // 其中 `\d` `\n` `\v` 都是**非法 JSON 转义序列** —— 文件根本解析不了，
  // 表现为「安装成功但插件不出现」，而且任何 JSON 解析器都报同一个位置。
  //
  // 两种目标格式要分别处理：
  // - JSON（ghost.json / mcp.json / opencode.json）：必须 JSON 转义（反斜杠 → \\）
  // - YAML（.mcprc）：Windows 路径一律用正斜杠（反斜杠在 YAML 双引号标量里同样非法）
  // 把包内相对入口（entry / node.entry / node.entries[] / settingsHtml / icon）渲染成绝对路径。
  //
  // 为什么需要：ghost.json 现在是**包清单**（chip 形态，包里全是相对路径），而
  // `init --target cindy` 只复制清单文件、不复制目录结构 —— 相对路径在
  // ~/.cindy/ghosts/ 下没有包根可参照，插件会起不来。这里渲染成绝对路径，
  // 保证「开发直连仓库」这条路继续可用。
  function renderRelativeEntries(text, rootAbs) {
    let obj;
    try {
      obj = JSON.parse(text);
    } catch {
      return text; // 已经是非法 JSON 就别再动它，交给门禁去报
    }
    const toAbs = (rel) => {
      if (typeof rel !== "string" || rel === "") return rel;
      const normalized = rel.replace(/\\/g, "/");
      if (/^([A-Za-z]:[\\/]|[\\/]|https?:)/.test(normalized)) return normalized;
      return join(rootAbs, normalized);
    };
    obj.entry = toAbs(obj.entry);
    if (obj.settingsHtml) obj.settingsHtml = toAbs(obj.settingsHtml);
    if (obj.icon) obj.icon = toAbs(obj.icon);
    if (obj.node && typeof obj.node === "object") {
      obj.node.entry = toAbs(obj.node.entry);
      if (Array.isArray(obj.node.entries)) obj.node.entries = obj.node.entries.map(toAbs);
    }
    return JSON.stringify(obj, null, 2) + "\n";
  }

  const rootJson = JSON.stringify(ROOT_ABS).slice(1, -1);
  const rootYaml = ROOT_ABS.replace(/\\/g, "/");

  if (target === "cindy") {
    // --- Cindy: 生成 ghost.json 到 ~/.cindy/ghosts/ ---
    const ghostsDir = join(home, ".cindy", "ghosts");
    mkdirSync(ghostsDir, { recursive: true });
    const ghostPath = join(ghostsDir, "carlos-flow.json");

    const ghostTemplate = readFileSync(resolve(ROOT_ABS, "ghost.json"), "utf8");
    const ghostContent = renderRelativeEntries(ghostTemplate.replace(/__ROOT__/g, rootJson), ROOT_ABS);
    writeFileSync(ghostPath, ghostContent, "utf8");
    console.log(`✅ Cindy ghost 已写入: ${ghostPath}`);
    console.log(`   重启 Cindy 后即可在侧栏看到 "Carlos 工作流" 插件`);
  } else if (target === "opencode") {
    // --- OpenCode: 生成 opencode.json 到 ~/.config/opencode/plugin/ ---
    const pluginDir = join(home, ".config", "opencode", "plugin");
    mkdirSync(pluginDir, { recursive: true });
    const pluginPath = join(pluginDir, "opencode.json");
    
    const pluginTemplate = readFileSync(resolve(ROOT_ABS, "opencode.json.template"), "utf8");
    const pluginContent = pluginTemplate.replace(/__ROOT__/g, rootJson);
    writeFileSync(pluginPath, pluginContent, "utf8");
    console.log(`✅ OpenCode 插件配置已写入: ${pluginPath}`);
    
    // 同时生成 .mcprc 到项目根目录（用户可手动复制）
    const mcprcTemplate = readFileSync(resolve(ROOT_ABS, ".mcprc.template"), "utf8");
    const mcprcContent = mcprcTemplate.replace(/__ROOT__/g, rootYaml);
    const mcprcPath = join(process.cwd(), ".mcprc");
    writeFileSync(mcprcPath, mcprcContent, "utf8");
    console.log(`✅ MCP 配置模板已写入: ${mcprcPath}`);
    console.log(`   请将其内容合并到您的项目 .mcprc 中（或直接使用该文件）`);
  } else if (target === "cursor" || target === "cline") {
    // --- Cursor / Cline / Windsurf: 生成 .cursor/mcp.json 或 .cline/mcp.json ---
    const configDir = join(process.cwd(), target === "cursor" ? ".cursor" : ".cline");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "mcp.json");
    
    const templatePath = resolve(ROOT_ABS, "templates", target, "mcp.json");
    const template = readFileSync(templatePath, "utf8");
    const content = template.replace(/__ROOT__/g, rootJson);
    writeFileSync(configPath, content, "utf8");
    console.log(`✅ ${target.charAt(0).toUpperCase() + target.slice(1)} 配置已写入: ${configPath}`);
  } else if (target === "vscode") {
    // --- VS Code (GitHub Copilot): 生成 .vscode/mcp.json ---
    const configDir = join(process.cwd(), ".vscode");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "mcp.json");
    
    const templatePath = resolve(ROOT_ABS, "templates", "vscode", "mcp.json");
    const template = readFileSync(templatePath, "utf8");
    const content = template.replace(/__ROOT__/g, rootJson);
    writeFileSync(configPath, content, "utf8");
    console.log(`✅ VS Code (Copilot) 配置已写入: ${configPath}`);
  } else if (target === "claude") {
    // --- Claude Desktop: 追加到 ~/Library/Application Support/Claude/claude_desktop_config.json ---
    let configDir;
    if (process.platform === "darwin") {
      configDir = join(home, "Library", "Application Support", "Claude");
    } else if (process.platform === "win32") {
      configDir = join(process.env.APPDATA || join(home, "AppData", "Roaming"), "Claude");
    } else {
      configDir = join(home, ".config", "Claude");
    }
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "claude_desktop_config.json");
    
    let existing = {};
    if (existsSync(configPath)) {
      try { existing = JSON.parse(readFileSync(configPath, "utf8")); } catch {}
    }
    if (!existing.mcpServers) existing.mcpServers = {};
    
    const templatePath = resolve(ROOT_ABS, "templates", "claude", "claude_desktop_config.json");
    const template = JSON.parse(readFileSync(templatePath, "utf8"));
    existing.mcpServers["carlos-flow"] = template.mcpServers["carlos-flow"];
    
    // 替换 __ROOT__
    if (existing.mcpServers["carlos-flow"].args) {
      existing.mcpServers["carlos-flow"].args = existing.mcpServers["carlos-flow"].args.map(a => a.replace(/__ROOT__/g, ROOT_ABS));
    }
    if (existing.mcpServers["carlos-flow"].env) {
      for (const k of Object.keys(existing.mcpServers["carlos-flow"].env)) {
        existing.mcpServers["carlos-flow"].env[k] = existing.mcpServers["carlos-flow"].env[k].replace(/__ROOT__/g, ROOT_ABS);
      }
    }
    
    writeFileSync(configPath, JSON.stringify(existing, null, 2), "utf8");
    console.log(`✅ Claude Desktop 配置已更新: ${configPath}`);
  } else if (target === "workbuddy") {
    // 写入腾讯 WorkBuddy 全局配置：~/.workbuddy/mcp.json
    const wbDir = join(home, ".workbuddy");
    mkdirSync(wbDir, { recursive: true });
    const wbPath = join(wbDir, "mcp.json");
    
    let existing = {};
    if (existsSync(wbPath)) {
      try { existing = JSON.parse(readFileSync(wbPath, "utf8")); } catch {}
    }
    if (!existing.mcpServers) existing.mcpServers = {};
    
    const templatePath = resolve(ROOT_ABS, "templates", "workbuddy", "mcp.json");
    const template = JSON.parse(readFileSync(templatePath, "utf8"));
    existing.mcpServers["carlos-flow"] = template.mcpServers["carlos-flow"];
    
    if (existing.mcpServers["carlos-flow"].args) {
      existing.mcpServers["carlos-flow"].args = existing.mcpServers["carlos-flow"].args.map(a => a.replace(/__ROOT__/g, ROOT_ABS));
    }
    if (existing.mcpServers["carlos-flow"].env) {
      for (const k of Object.keys(existing.mcpServers["carlos-flow"].env)) {
        existing.mcpServers["carlos-flow"].env[k] = existing.mcpServers["carlos-flow"].env[k].replace(/__FLOW_HOME__/g, flowHome).replace(/__ROOT__/g, ROOT_ABS);
      }
    }
    writeFileSync(wbPath, JSON.stringify(existing, null, 2), "utf8");
    console.log(`✅ Tencent WorkBuddy 配置已更新: ${wbPath}`);
  } else if (target === "codex") {
    // 写入 OpenAI Codex CLI 配置：~/.codex/config.toml
    const codexDir = join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    const codexPath = join(codexDir, "config.toml");
    
    const templatePath = resolve(ROOT_ABS, "templates", "codex", "config.toml");
    let content = readFileSync(templatePath, "utf8");
    // TOML 格式 Windows 反斜杠需归一化为正斜杠或转义
    content = content.replace(/__ROOT__/g, rootYaml).replace(/__FLOW_HOME__/g, flowHome.replace(/\\/g, "/"));
    
    let existing = "";
    if (existsSync(codexPath)) {
      existing = readFileSync(codexPath, "utf8");
    }
    if (!existing.includes("[mcp_servers.carlos-flow]")) {
      const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n\n" : "";
      writeFileSync(codexPath, existing + separator + content.trim() + "\n", "utf8");
      console.log(`✅ OpenAI Codex 配置已追加: ${codexPath}`);
    } else {
      console.log(`ℹ️ OpenAI Codex 配置中已包含 carlos-flow: ${codexPath}`);
    }
  } else if (target === "trae") {
    // 写入字节跳动 Trae 项目配置：.trae/mcp.json
    const configDir = join(process.cwd(), ".trae");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "mcp.json");
    
    const templatePath = resolve(ROOT_ABS, "templates", "trae", "mcp.json");
    const template = readFileSync(templatePath, "utf8");
    const content = template.replace(/__ROOT__/g, rootJson).replace(/__FLOW_HOME__/g, JSON.stringify(flowHome).slice(1, -1));
    writeFileSync(configPath, content, "utf8");
    console.log(`✅ ByteDance Trae 配置已写入: ${configPath}`);
  } else if (target === "qoder") {
    // 旧模板保留作迁移参考：Qoder与通义灵码不是同一产品。
    const configDir = join(process.cwd(), ".qoder");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "mcp.json");
    
    const templatePath = resolve(ROOT_ABS, "templates", "qoder", "mcp.json");
    const template = readFileSync(templatePath, "utf8");
    const content = template.replace(/__ROOT__/g, rootJson).replace(/__FLOW_HOME__/g, JSON.stringify(flowHome).slice(1, -1));
    writeFileSync(configPath, content, "utf8");
    console.log(`✅ Alibaba Qoder 配置已写入: ${configPath}`);
  }
  console.log(`\n🎉 初始化完成！现在可以使用 carlos-flow 了。`);
  console.log(`   提示: 设置环境变量 CARLOS_FLOW_HOME 可自定义状态目录（默认 ~/.carlos-flow）`);
}

// 清理「指向已死进程」的 bridge-*.pid。
//
// 背景：bridge 以前从不退出，pid 文件也没人回收，实测仓库根里积了 40 个，
// 36 个指向早已不存在的进程。那些文件除了干扰人工排查，还会让新启动的
// 客户端误以为「某个端口上有 bridge」。
// 只删**确认已死**的，活着的一个不动。返回删掉的个数。
function sweepStalePidFiles() {
  try {
    const names = readdirSync(PID_DIR).filter((f) => PID_FILE_RE.test(f));
    let removed = 0;
    for (const n of names) {
      const full = join(PID_DIR, n);
      let pid = 0;
      try { pid = parseInt(readFileSync(full, "utf8").trim(), 10); } catch { continue; }
      if (!pid) {
        // 内容坏了：直接删，它已经提供不了任何信息
        try { unlinkSync(full); removed++; } catch {}
        continue;
      }
      if (pid === process.pid) continue;
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      if (!alive) {
        try { unlinkSync(full); removed++; } catch {}
      }
    }
    if (removed > 0) process.stderr.write(`[carlos] 已清理 ${removed} 个失效的 bridge pid 文件\n`);
    return removed;
  } catch {
    return 0;
  }
}

async function main() {
  // 启动前先扫一遍死工牌：bridge 现在会空闲自退，历史遗留的 pid 文件
  // 必须自动回收，不能越积越多。
  sweepStalePidFiles();

  // 确保 bridge 运行（带重试）
  let lastErr = null;
  let portConfirmed = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await isBridgeRunning(ACTIVE_PORT)) {
      portConfirmed = true;
      break;
    }
    // 若已被别的身份 bridge 占用，且未禁用端口换跳，则选新端口
    if (process.env.CARLOS_DISABLE_PORT_HOP !== '1') {
      try {
        const port = await pickBridgePort();
        ACTIVE_PORT = port;
        if (await isBridgeRunning(ACTIVE_PORT)) {
          portConfirmed = true;
          break;
        }
        await startBridge(port);
        portConfirmed = true;
        break;
      } catch (e) {
        lastErr = e;
      }
    } else {
      // 禁用换跳时：若端口已被占用但身份核验不通过，直接报错拒绝连接不可信服务端，不盲目 startBridge 重叠监听
      const isOccupied = await new Promise((res) => {
        const s = createConnection(ACTIVE_PORT, "127.0.0.1");
        s.on("connect", () => { s.end(); res(true); });
        s.on("error", () => res(false));
        setTimeout(() => { s.destroy(); res(false); }, 500);
      });
      if (isOccupied) {
        console.error("❌ Bridge 服务端握手身份核验失败：拒绝连接不可信服务端");
        process.exit(1);
      }
      try {
        await startBridge(ACTIVE_PORT);
        portConfirmed = true;
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (attempt < 2) {
      const delay = Math.pow(2, attempt) * 1000; // 1s, 2s
      await new Promise(r => setTimeout(r, delay));
    }
  }

  if (!portConfirmed && !(await isBridgeRunning(ACTIVE_PORT))) {
    console.error("❌ 无法启动或连接 Bridge:", lastErr ? lastErr.message : "Bridge 服务端握手身份核验失败");
    process.exit(1);
  }

  // Initialize
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await callMCP("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "carlos-cli", version: "1.0.0" },
      });
      break;
    } catch (e) {
      if (attempt === 2) { console.error("❌ 初始化失败:", e.message); process.exit(1); }
      await new Promise(r => setTimeout(r, 1000));
    }
  }

  // 智能触发检查：真实输入必须显式传入
  //   node carlos.js flow_status '{"sessionId":"x","triggerMessage":"run dispatch workflow"}'
  //   或环境变量 CARLOS_TRIGGER_MESSAGE
  //
  // 不传时**不启用自动触发**（空串 = 不触发）。
  // 早先的兜底项（工具名 + 参数 JSON）会造成两个真实故障：
  //   ① 自伤：参数里含触发词 → 自己给自己开占位卡 → 同一次调用的
  //      flow_dispatch 反被 activation_pending 闸门拒绝；
  //   ② 锚点污染：写入的“用户原话”是命令行文本 → Agent 用真实原话重提卡时
  //      quote 锚点校验失败 → 补齐流程被自己的兜底串卡死。
  const triggerMessage = args.triggerMessage || process.env.CARLOS_TRIGGER_MESSAGE || "";
  // 客户端专用字段不透传给 MCP 工具（用副本，避免改到调用方对象）
  const toolArgs = { ...args };
  delete toolArgs.triggerMessage;
  delete toolArgs.complexity;
  const triggerResult = await checkTrigger(triggerMessage);
  if (triggerResult.autoTrigger) {
    console.error('[Carlos Trigger] 工作流已激活（会话进入已留痕状态），继续执行本次工具调用...');
  }

  // Call tool
  let resp;
  try {
    resp = await callMCP("tools/call", { name: toolName, arguments: toolArgs });
  } catch (e) {
    console.error("❌ 工具调用失败:", e.message);
    process.exit(1);
  }

  if (resp.error) {
    console.error("❌ MCP 错误:", resp.error.message);
    process.exit(1);
  }

  const text = resp.result?.content?.[0]?.text || "";
  const isError = resp.result?.isError === true;

  if (isError) {
    // 错误必须走 stderr 且以非零码退出，调用方才能可靠区分成败
    console.error(text);
    process.exit(1);
  }

  console.log(text);
  // 显式退出：Bridge 是常驻子进程，其管道/句柄会让事件循环无法自然结束
  process.exit(0);
}

main().catch((e) => {
  console.error("❌ 调用失败:", e.message);
  process.exit(1);
});