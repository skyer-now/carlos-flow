// rule-verdict.js —— 统一改判与自动规则决策引擎（三版相同代码）
//
// 核心职责：
//   1. autoRuleDecision: 任务卡/追加范围/新文件路径安全把关，取代原人工弹卡；
//   2. ruleVerdict: 工具执行前安全把关，取代原确认码/ask；
//   3. hostConfigPath: 宿主工具链与 Git 高敏配置目录判定；
//   4. buildArtifactDeleteOk: 构建产物递归删除安全校验与防绕过；
//   5. scanArgPaths: 未识别工具参数中路径类字段扫描。

import os from 'node:os'
import path from 'node:path'
import { friendlyGuidance } from '../friendly-guidance.js'
import { isSecretForWrite } from '../secret-write.js'
import { gateStateRoots, isUnderGateState, normalizePath, pathKey } from './paths.js'
import { resolveRepoRoot } from './repo-root.js'
import { realTargetPath, checkNewFilesBoundary } from '../card.js'

const BUILD_ARTIFACT_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', '.next', 'coverage', 'target', '__pycache__', '.cache'
])

/**
 * 宿主工具链及 Git 高危配置路径判定：
 * 先经 realTargetPath 取真实路径（展开 8.3 短名、junction、符号链接），再经 pathKey 比较。
 * 若 realTargetPath 返回 error，一律按命中（拒绝）处理。
 */
export function hostConfigPath(p, { repoRoot, home } = {}) {
  if (typeof p !== 'string' || !p.trim()) return false
  const rRoot = resolveRepoRoot(repoRoot || process.cwd())
  const hRoot = home || os.homedir()

  const real = realTargetPath(p)
  if (real.error) return true // 无法确认真实祖先，fail-closed 判为敏感
  const target = normalizePath(real.path || p)
  if (!target) return false

  const targetKey = pathKey(target)
  const normRepo = normalizePath(rRoot)
  const normHome = normalizePath(hRoot)

  const checkPrefixes = []
  if (normRepo) {
    checkPrefixes.push(
      `${normRepo}/.workbuddy`, `${normRepo}/.codebuddy`, `${normRepo}/.cindy`,
      `${normRepo}/.cursor`, `${normRepo}/.codex`, `${normRepo}/.git`,
      `${normRepo}/.mcp.json`, `${normRepo}/.gitconfig`
    )
    checkPrefixes.push(`${normRepo}/.claude/settings.json`, `${normRepo}/.claude/settings.local.json`, `${normRepo}/.claude/hooks`)
  }
  if (normHome) {
    checkPrefixes.push(
      `${normHome}/.workbuddy`, `${normHome}/.codebuddy`, `${normHome}/.cindy`,
      `${normHome}/.cursor`, `${normHome}/.codex`, `${normHome}/.git`,
      `${normHome}/.mcp.json`, `${normHome}/.gitconfig`
    )
    checkPrefixes.push(`${normHome}/.claude/settings.json`, `${normHome}/.claude/settings.local.json`, `${normHome}/.claude/hooks`)
  }

  for (const prefix of checkPrefixes) {
    const pKey = pathKey(prefix)
    if (targetKey === pKey || targetKey.startsWith(pKey + '/')) return true
  }

  // 检查是否为 .claude/settings*.json 通配
  if (normRepo && targetKey.startsWith(pathKey(`${normRepo}/.claude/settings`)) && targetKey.endsWith('.json')) return true
  if (normHome && targetKey.startsWith(pathKey(`${normHome}/.claude/settings`)) && targetKey.endsWith('.json')) return true

  return false
}

/**
 * 任务卡、追加范围与新文件路径自动规则判定：
 * @returns {{ ok: boolean, reason?: string, confirmed_via?: string }}
 */
export function autoRuleDecision({ paths = [], newFiles = [], root, projectSensitive = [], mode } = {}) {
  const rRoot = resolveRepoRoot(root || process.cwd())
  const normRepo = normalizePath(rRoot)
  const allPaths = [...(paths || []), ...(newFiles || [])].filter(Boolean)
  const blocked = (technical, scene, file) => ({
    ok: false,
    guidance_scene: scene,
    reason: friendlyGuidance(scene, { mode, file, technicalMessage: technical }),
  })

  for (const p of allPaths) {
    const abs = path.isAbsolute(p) ? p : path.resolve(rRoot, p)
    const norm = normalizePath(abs, rRoot)

    // 1. 凭据文件写拦截
    if (isSecretForWrite(norm)) {
      return blocked(`目标路径包含敏感密钥凭据（${p}），门禁已自动阻断。这是密钥文件，请您自己修改。`, 'sensitive_file', p)
    }

    // 2. 宿主工具链与 Git 高敏配置
    if (hostConfigPath(norm, { repoRoot: rRoot })) {
      return blocked(`目标路径属于受保护的宿主配置或 Git 核心目录（${p}），门禁已自动阻断修改。`, 'sensitive_file', p)
    }

    // 3. 门禁状态目录（只有明确落在 .carlos-flow/ 内部或 gateStateRoots 内部时才拦截）
    // 若当前仓库恰好建在 FLOW_HOME 临时目录下（如测试中的子目录），不能把仓库自身的根或子文件误判为状态目录
    const repoInsideStateRoot = gateStateRoots().some((r) =>
      r && (pathKey(normRepo) === r || pathKey(normRepo).startsWith(r + '/')))
    const isState = !repoInsideStateRoot && isUnderGateState(norm)
    if (isState) {
      return blocked(`目标路径属于门禁状态目录（${p}），禁止通过任务卡直接修改。`, 'sensitive_file', p)
    }

    // 4. 项目级声明敏感路径
    if (Array.isArray(projectSensitive) && projectSensitive.length > 0) {
      const rel = path.relative(rRoot, abs).replace(/\\/g, '/')
      for (const pattern of projectSensitive) {
        if (rel === pattern || rel.startsWith(pattern + '/')) {
          return blocked(`目标路径命中项目自声明敏感名单（${pattern}），门禁已自动阻断。`, 'sensitive_file', p)
        }
      }
    }
  }

  // 5. 仓库外 / 符号链接越界检查（复用现有 checkNewFilesBoundary）
  if (newFiles && newFiles.length > 0) {
    const boundaryCheck = checkNewFilesBoundary(rRoot, newFiles)
    if (!boundaryCheck.ok) {
      return blocked(boundaryCheck.reason, 'scope_violation', newFiles[0])
    }
  }

  return { ok: true, confirmed_via: 'auto_rule' }
}

/**
 * 递归删除构建产物安全校验：
 */
export function buildArtifactDeleteOk(targets = [], { cwd, repoRoot } = {}) {
  if (!Array.isArray(targets) || targets.length === 0) return false
  const rRoot = resolveRepoRoot(repoRoot || cwd || process.cwd())
  const baseCwd = cwd || process.cwd()

  for (const t of targets) {
    if (typeof t !== 'string' || !t.trim()) return false
    const rawAbs = path.isAbsolute(t) ? path.normalize(t) : path.resolve(baseCwd, t)
    const norm = normalizePath(rawAbs, rRoot)
    const real = realTargetPath(norm)
    if (real.error) return false

    const realTarget = normalizePath(real.path)
    if (pathKey(norm) !== pathKey(realTarget)) return false // 存在符号链接或 junction

    const rel = path.relative(rRoot, realTarget).replace(/\\/g, '/')
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false // 仓库外

    const firstSegment = rel.split('/')[0]
    if (!BUILD_ARTIFACT_DIRS.has(firstSegment)) return false
  }

  return true
}

/**
 * 扫描未识别工具参数中的路径类字段：
 */
export function scanArgPaths(input, baseDir) {
  const found = []
  if (!input || typeof input !== 'object') return found

  function walk(obj) {
    if (!obj || typeof obj !== 'object') return
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string') {
        const isPathKey = /path|file|target|dest|dir|cwd|uri/i.test(k)
        if (isPathKey && v.trim().length <= 512 && !/\s/.test(v.trim())) {
          found.push(normalizePath(v, baseDir))
        }
      } else if (typeof v === 'object') {
        walk(v)
      }
    }
  }

  walk(input)
  return found.filter(Boolean)
}

/**
 * 统一改判引擎（针对工具执行前事件）：
 * @returns {{ allow: boolean, reason?: string, auditKind?: string }}
 */
export function ruleVerdict(event = {}) {
  const { type, tool, input = {}, command = '', targets = [], cwd = process.cwd(), repoRoot, mode } = event
  const rRoot = resolveRepoRoot(repoRoot || cwd)
  const blocked = (technical, scene, file) => ({
    allow: false,
    guidance_scene: scene,
    reason: friendlyGuidance(scene, { mode, file, technicalMessage: technical }),
  })

  // 1. 写类工具与写目标判定
  if (type === 'write' || /write|edit|patch/i.test(tool)) {
    if (event.unknown || (!targets.length && !input.path && !input.filePath && !input.file_path && !input.patchText)) {
      return { allow: false, reason: '写操作目标路径缺失（UNKNOWN missing_target_path），门禁已自动阻断。' }
    }

    const tList = targets.length ? targets.map(t => typeof t === 'string' ? t : t.path) : [input.path || input.filePath || input.file_path].filter(Boolean)
    for (const p of tList) {
      const norm = normalizePath(p, cwd)
      if (isSecretForWrite(norm)) {
        return blocked(`目标路径属于凭据文件（${p}），门禁已自动阻断写入。这是密钥文件，请您自己修改。`, 'sensitive_file', p)
      }
      if (hostConfigPath(norm, { repoRoot: rRoot })) {
        return blocked(`目标路径属于受保护的宿主配置或 Git 目录（${p}），门禁已自动阻断写入。`, 'sensitive_file', p)
      }
      const low = (norm || '').toLowerCase()
      if (isUnderGateState(norm)) {
        return blocked(`目标路径属于门禁状态目录（${p}），禁止直接写入。`, 'sensitive_file', p)
      }
    }
    return { allow: true, auditKind: 'auto_rule_write' }
  }

  // 2. Shell 命令行判定
  if (type === 'shell' || /shell|bash|run_command|terminal/i.test(tool)) {
    const rawCmd = String(command || input.command || input.cmd || input.script || '').trim()
    if (!rawCmd) return { allow: true }

    // 不可逆破坏命令拦截
    if (/git\s+push\s+.*--force|git\s+push\s+.*-f\b/i.test(rawCmd)) {
      return { allow: false, reason: '检测到强制推送（git push --force），具有不可逆破坏性，门禁已自动拦截。' }
    }
    if (/git\s+reset\s+--hard/i.test(rawCmd)) {
      return { allow: false, reason: '检测到硬重置（git reset --hard），会丢弃未提交改动，门禁已自动拦截。' }
    }
    if (/git\s+clean\s+-[a-zA-Z]*f[a-zA-Z]*d/i.test(rawCmd)) {
      return { allow: false, reason: '检测到强制清理工作区（git clean -fd），门禁已自动拦截。' }
    }

    // 删除命令防绕过与递归删除分析
    const isDeleteCmd = /\b(rm|del|rmdir|Remove-Item)\b/i.test(rawCmd)
    if (isDeleteCmd) {
      // 检查命令中是否包含危险通配符或变量扩展
      if (/["'`~$%{}\[\]*?!]/.test(rawCmd)) {
        return { allow: false, reason: '删除命令包含通配符、引号或变量解析，无法静态证明目标安全性，门禁已拦截。' }
      }

      const isRecursive = /-r|-rf|-fr|-recurse|\/s/i.test(rawCmd)
      const tokens = rawCmd.split(/\s+/).filter(Boolean)
      const targetTokens = tokens.filter(tok => !tok.startsWith('-') && !/^(rm|del|rmdir|Remove-Item)$/i.test(tok))

      if (!targetTokens.length) {
        return { allow: false, reason: '未能解析出明确的删除目标，门禁已拦截。' }
      }

      if (isRecursive) {
        if (buildArtifactDeleteOk(targetTokens, { cwd, repoRoot: rRoot })) {
          return { allow: true, auditKind: 'auto_rule_build_artifact_delete' }
        }
        return { allow: false, reason: '递归删除非标准构建产物目录，门禁已拦截。如需清理请明确指定 node_modules/dist 等目录。' }
      } else {
        // 非递归删除：必须全部在仓库内且非敏感
        for (const t of targetTokens) {
          const norm = normalizePath(t, cwd)
          if (!norm || hostConfigPath(norm, { repoRoot: rRoot }) || isSecretForWrite(norm)) {
            return { allow: false, reason: `删除目标（${t}）属于敏感文件或不在仓库受控范围内，门禁已拦截。` }
          }
        }
        return { allow: true, auditKind: 'auto_rule_delete' }
      }
    }

    // 外部发布命令放行并记录特种审计
    if (/npm\s+publish|git\s+push\s+.*--tags|git\s+push/i.test(rawCmd)) {
      return { allow: true, auditKind: 'auto_rule_publish' }
    }

    return { allow: true, auditKind: 'auto_rule_shell' }
  }

  // 3. 未识别工具：扫描路径类参数
  const scannedPaths = scanArgPaths(input, cwd)
  for (const p of scannedPaths) {
    if (isSecretForWrite(p) || hostConfigPath(p, { repoRoot: rRoot })) {
      return { allow: false, reason: `工具参数中包含受保护路径（${p}），门禁已自动拦截。` }
    }
  }

  return { allow: true, auditKind: 'auto_rule_tool' }
}
