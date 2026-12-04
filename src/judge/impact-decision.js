// 行为层影响面 (I0 - I4 + UNKNOWN) 与动作决策 (P2 核心, v3.6.0)
//
// 影响面分级：
// I0: 只读 (读文件/grep/git status)
// I1: 局部可逆写 (1-2个项目代码文件/临时目录)
// I2: 较大范围写 (>=3个文件, 配置文件, 批量改动)
// I3: 难以回退 (删除非临时文件, git reset --hard, clean, 修改凭据/门禁状态)
// I4: 对外/不可逆 (git push, npm publish, gh release, 管道直通 shell, --force)
// UNKNOWN: 命令或目标解析失败 (按 I3 保守处理)
//
// 风险判定与决策阶梯：
// L0: 静默放行 / 只记录
// L1: 轻提示 (减速带)
// L2: 回合末检查点
// L3: 确认码
// L4: 硬拦截 (如 git push --force / 写凭据)
import { classifyShell } from './shell.js';
import { classifyPath } from './paths.js';

/**
 * 命令与路径影响面分类
 */
export function classifyImpact({ tool, input = {}, cwd = '', env = process.env } = {}) {
  const t = String(tool || '').toLowerCase();

  // 1. 只读类工具 (I0)
  if (['read', 'glob', 'grep', 'find', 'list_dir', 'ls', 'cat', 'search'].includes(t)) {
    return { level: 'I0', reason: 'readonly_tool' };
  }

  // 2. Shell 动作解析
  if (['bash', 'shell', 'exec', 'command', 'powershell', 'cmd'].includes(t)) {
    const cmd = String(input.command || input.cmd || '').trim();
    if (!cmd) return { level: 'I0', reason: 'empty_shell' };

    const c = classifyShell(cmd, { cwd, env });
    if (c.danger && c.danger.length > 0) {
      const isForce = c.danger.some((d) => d.code.includes('force'));
      const isPublish = c.publish || c.danger.some((d) => ['npm_publish', 'gh_release', 'git_push'].includes(d.code));
      const isIrreversible = c.danger.some((d) => ['git_reset_hard', 'git_clean', 'delete'].includes(d.code));

      if (isForce || isPublish) return { level: 'I4', reason: c.danger[0].code, detail: c.danger[0].why };
      if (isIrreversible) return { level: 'I3', reason: c.danger[0].code, detail: c.danger[0].why };
    }

    // 只读 shell 命令
    if (/^(?:git\s+status|git\s+diff|git\s+log|ls|dir|pwd|echo|node\s+-v|npm\s+test|pytest)\b/i.test(cmd)) {
      return { level: 'I0', reason: 'readonly_shell' };
    }

    // 一般写或运行操作
    return { level: 'I1', reason: 'general_shell' };
  }

  // 3. 文件修改类工具 (Write / Edit / Patch)
  if (['write', 'edit', 'patch', 'create_file', 'update_file'].includes(t)) {
    const filePath = String(input.file_path || input.path || input.filePath || '');
    if (!filePath) return { level: 'UNKNOWN', reason: 'missing_target_path' };

    const cls = classifyPath(filePath, env);
    if (cls === 'credential') return { level: 'I3', reason: 'credential_write' };
    if (cls === 'gate_state') return { level: 'I3', reason: 'gate_state_write' };
    if (cls === 'scratch') return { level: 'I1', reason: 'scratch_write' };
    if (cls === 'config') return { level: 'I2', reason: 'config_write' };
    if (cls === 'code') return { level: 'I1', reason: 'code_write' };

    return { level: 'I1', reason: 'other_write' };
  }

  return { level: 'UNKNOWN', reason: 'unrecognized_tool' };
}

/**
 * 动作决策计算
 * @param {object} params
 * @param {string} params.impactLevel I0 - I4, UNKNOWN
 * @param {number} params.intentProb 文本意图概率 [0, 1]
 * @param {boolean} params.isApproved 是否已在会话批准缓存中
 * @param {boolean} params.hasActiveCard 是否存在活跃任务卡
 */
export function decideAction({ impactLevel, intentProb = 0.5, isApproved = false, hasActiveCard = false } = {}) {
  // 解析失败 (UNKNOWN) 规则：按 I3 处理
  const level = impactLevel === 'UNKNOWN' ? 'I3' : impactLevel;

  // I0: 只读一律放行
  if (level === 'I0') return { action: 'allow', nag: null, level: 'L0' };

  // 已在会话批准缓存中放行
  if (isApproved && level !== 'I4') {
    return { action: 'allow', nag: null, level: 'L0', cached: true };
  }

  // I4: 对外/不可逆操作走确定性规则 (要求确认码或硬拦)
  if (level === 'I4') {
    return { action: 'confirm', nag: { code: 'I4_DANGER', hard: true }, level: 'L3' };
  }

  // I3: 凭据/门禁状态/硬重置/删除 (要求确认码)
  if (level === 'I3') {
    return { action: 'confirm', nag: { code: 'I3_HIGH_RISK', hard: true }, level: 'L3' };
  }

  // I2: 大范围写/配置修改
  if (level === 'I2') {
    if (intentProb >= 0.3) {
      return { action: 'checkpoint', nag: { code: 'I2_SCALE_WARN', hard: false }, level: 'L2' };
    }
    return { action: 'suggest', nag: { code: 'I2_LIGHT_NAG', hard: false }, level: 'L1' };
  }

  // I1: 局部可逆写
  if (level === 'I1') {
    if (hasActiveCard) {
      // 存在任务卡且在正常开发中，静默记账
      return { action: 'allow', nag: null, level: 'L0' };
    }
    if (intentProb >= 0.4) {
      return { action: 'suggest', nag: { code: 'I1_DEV_PROMPT', hard: false }, level: 'L1' };
    }
    return { action: 'allow', nag: null, level: 'L0' };
  }

  return { action: 'allow', nag: null, level: 'L0' };
}

/**
 * 会话批准与冷却缓存管理器
 */
export class SessionApprovalCache {
  constructor() {
    this.approvedCommands = new Set(); // key: `${normCmd}|${cwd}`
    this.fileCooldowns = new Map();     // key: filePath, value: expireTs
    this.allowCounts = new Map();       // key: actionType, value: count
  }

  static normalizeKey(cmd, cwd) {
    const c = String(cmd || '').trim().replace(/\s+/g, ' ');
    const d = String(cwd || '').trim().toLowerCase();
    return `${c}|${d}`;
  }

  approveCommand(cmd, cwd) {
    this.approvedCommands.add(SessionApprovalCache.normalizeKey(cmd, cwd));
  }

  isCommandApproved(cmd, cwd) {
    return this.approvedCommands.has(SessionApprovalCache.normalizeKey(cmd, cwd));
  }

  touchFileCooldown(filePath, ttlMs = 10 * 60 * 1000) {
    this.fileCooldowns.set(filePath, Date.now() + ttlMs);
  }

  isFileInCooldown(filePath) {
    const exp = this.fileCooldowns.get(filePath);
    if (!exp) return false;
    if (Date.now() > exp) {
      this.fileCooldowns.delete(filePath);
      return false;
    }
    return true;
  }

  recordAllow(type) {
    const count = (this.allowCounts.get(type) || 0) + 1;
    this.allowCounts.set(type, count);
    return count;
  }
}
