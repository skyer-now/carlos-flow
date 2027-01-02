// dispatch.js — Carlos 工作流：四段合同 prompt / 文件快照 / opencode 子进程 / 验证执行 / scope 校验（Node ESM）
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  RUNS_DIR,
  FLOW_HOME,
  sanitizeId,
  retryOwnReaperOperation,
  cleanupOwnReaperFiles,
  loadState,
} from './state.js'
// 路径键与真实路径解析与卡片层共用同一份（src/card.js）：
//   · pathKey —— win32 折叠大小写、其它平台敏感，授权写法与落盘写法必须同口径；
//   · realTargetPath —— 唯一一份「这条路径真实落在哪里」的解析。
import { pathKey, realTargetPath, isSecretBearingPath, findPosixEnvPrefixes } from './card.js'
import { isHostConfigPath } from './secret-paths.js'
import { isProtectedInstructionFile, scopeHasExactFile } from './judge/paths.js'
export { isSecretBearingPath }
import { hasSecretContent } from './secret-paths.js'
// 子 Agent 结果落盘前必须脱敏。此前只调用、没有导入，导致 saveAgentResult
// 在 try 里抛 ReferenceError 又被吞掉，静默返回 null —— 结果一份都没落盘。
import { redactCredentials } from './redact.js'
import { friendlyGuidance, guidanceSceneFor } from './friendly-guidance.js'

// 读取前校验统一由 read-guard.js 提供（快照/负对照/恢复/文档基线/指纹/审计共用一套）。
export { inspectReadTarget as inspectBackupTarget } from './read-guard.js'
import { inspectReadTarget } from './read-guard.js'
const inspectBackupTarget = inspectReadTarget // 兼容既有调用点的旧名字
import {
  loadProjectFailureMemory,
  saveProjectFailureMemory,
} from './failure-memory.js'
import { resolveTaskWorkdir } from './worktree.js'
import { createRequire } from 'node:module'

const _require = createRequire(import.meta.url)

export const MAX_DISPATCH = 5

// 通用设计基线（坏味道清单）—— Standards 轴的第二层基线。
//
// 出处与边界（重要，不要夸大）：
//   · 本表由 Carlos 项目自维护，**术语对齐** Fowler et al.《Refactoring:
//     Improving the Design of Existing Code》第二版第 3 章「Code Smells」；
//   · 但它**不是原书全表**，也不声称逐条等同原书 —— 原书两版条目数不同，
//     市面上流传的「Fowler 12 种坏味道」是二手博客的说法、不是书里的口径。
//     把一个无法核实的数字写进审计权威，subagent 就会拿着错的基准去判定。
//   · 显式化清单的价值不在「权威」，在**可枚举、可测试、口径一致**：
//     判定不再依赖模型记性，测试也能断言基线条目一条都没被静默删掉。
export const SMELL_BASELINE = [
  { name: 'Duplicated Code', desc: '同一段逻辑重复出现，改一处漏一处' },
  { name: 'Long Method', desc: '函数承担过多职责，应拆分' },
  { name: 'Long Parameter List', desc: '参数过多，应封装成对象' },
  { name: 'Large Class', desc: '类承担过多职责' },
  { name: 'Data Clumps', desc: '同一组字段/参数反复成组出现' },
  { name: 'Primitive Obsession', desc: '用基本类型代替领域对象' },
  { name: 'Feature Envy', desc: '方法比宿主对象更依赖别的对象的数据' },
  { name: 'Message Chains', desc: '过长的链式调用（a.getB().getC().getD()）' },
  { name: 'Middle Man', desc: '类/方法只做转发，自己没有职责' },
  { name: 'Divergent Change', desc: '一个类因多种不相关的原因被修改' },
  { name: 'Shotgun Surgery', desc: '一处逻辑改动要同步改多个文件' },
  { name: 'Speculative Generality', desc: '为尚不存在的需求预留扩展点' },
  { name: 'Temporary Field', desc: '字段只在某段流程内有值' },
  { name: 'Refused Bequest', desc: '子类继承父类却拒绝/覆盖其大部分行为' },
  { name: 'Data Class', desc: '只有数据没有行为' },
  { name: 'Lazy Class', desc: '只有方法没有实质职责' },
  { name: 'Comments', desc: '用注释掩盖代码本该表达的东西' },
  { name: 'Dead Code', desc: '永不可达的废弃代码' },
]

// 渲染审计 checklist 段：条目逐条编号，便于 subagent 按项检查、便于测试逐条断言。
function renderChecklist(checklist) {
  const items = (checklist.items || [])
    .map((it, i) => `${i + 1}. ${it.name} — ${it.desc}`)
    .join('\n')
  return `${checklist.title}（逐条检查，命中即给 file:line 证据）：\n${items}\n注：${checklist.note}`
}

// Dispatcher 配置：交叉复核审查 prompt 配置表。
// 新增轴只改这里，不动 buildContractPrompt 的函数体（避免分支膨胀）。
//
// 判定词表必须与 flow_audit_submit 的 enum（PASS / WARN / FAIL）对齐：
// 词表不一致时 subagent 会输出「通过/违规」这类自然语言，由主 Agent 手工映射，
// 而 FAIL（硬拦）与 WARN（不拦）的差别就在这一步 —— 映射错了硬拦就失效了。
const AXIS_PROMPTS = {
  standards: {
    objective: '审计：仓库代码规范与坏味道',
    format:
      '判定（PASS / WARN / FAIL） / 规范依据 / file:line 证据 / 是否硬违规',
    guidance:
      '两层基线同时执行：' +
      '① 仓库规范层：先在目标仓库内发现规范文件（eslint 配置、prettier 配置、editorconfig、' +
      'CONTRIBUTING.md、AGENTS.md、tsconfig 的 lint 选项、CI 里的 lint/test 命令），' +
      '把发现的规范文件清单写进报告，再逐条对照；' +
      '② 通用设计层：按下面的「坏味道基线」逐条检查。' +
      '只读取证 git diff，不轻信 executor 自述，每条命中都要给 file:line 证据。' +
      '判定口径：违反仓库明文规范判 FAIL；命中通用设计基线判 WARN。',
    boundaries: '零文件改动，只读取证',
    checklist: {
      title: '坏味道基线',
      items: SMELL_BASELINE,
      note: '本表由 Carlos 自维护，术语对齐 Fowler《Refactoring》第二版第 3 章 Code Smells，非原书全表',
    },
  },
  spec: {
    objective: '审计：任务卡验收标准忠实度',
    format:
      '判定（PASS / WARN / FAIL） / 验收标准逐条核对结果 / 越界改动（file:line）',
    guidance:
      '对照任务卡 goal/acceptance/scope，逐条核对卡上的验收标准，跑 flow_check_scope 校验越界，' +
      '独立跑验证命令取证。判定口径：验收标准全部满足且无越界判 PASS；未实现验收或越界改动判 FAIL；' +
      '仅部分存疑判 WARN。' +
      '【克制原则】仅核验与本次改动相关的最小验证集，禁止无理由扩全量；依赖宿主重启/外部授权时如实列【未验证】，禁止沙箱空转模拟。',
    boundaries: '零文件改动，只读取证',
  },
}

import { PROMPT_PROFILES } from './profiles.js'

/**
 * 本地错误自愈知识库 (Failure Memory & Self-Healing Guidelines)
 * 记录历史项目中踩过的坑与规则，避免重复犯错
 */
/**
 * 失败记忆：项目隔离存储（阶段二）。
 *
 * 旧实现在 FLOW_HOME 根下写单一 failure-memory.json，任何项目都读同一份，
 * 于是 A 仓库的坑会被注入到 B 仓库的派发 Prompt，且旧全局记录无法判断归属。
 * 现在改为按项目分区；仍复用同一个 CARLOS_FLOW_HOME，不建第二套知识库。
 * 旧全局文件只读统计（legacy.ignored），不自动归入任何项目、也不注入。
 */
function memoryOptions(options = {}) {
  return { flowHome: FLOW_HOME, cwd: options.cwd || process.cwd() }
}

export function loadFailureMemory(options = {}) {
  return loadProjectFailureMemory(memoryOptions(options))
}

export function saveFailureMemory(item, options = {}) {
  const saved = saveProjectFailureMemory(item, memoryOptions(options))
  if (!saved.ok) {
    // 调用方必须能知道没保存成功；旧接口返回 undefined，这里抛出可读错误由上层转为提示。
    const err = new Error(`失败记忆未保存：${saved.reason || '未知原因'}`)
    err.code = 'FAILURE_MEMORY_NOT_SAVED'
    throw err
  }
  return saved
}

/**
 * 根据 scope 文件类型推断事前最佳实践指南 (Proactive Guidelines)
 */
export function inferProactiveGuidelines(scope = [], options = {}) {
  const list = Array.isArray(scope) ? scope.map((s) => String(s).toLowerCase()) : []
  const tips = []

  // 0. 加载本项目错误自愈知识库（跨项目不串用）
  const mem = loadProjectFailureMemory(memoryOptions(options))
  if (Array.isArray(mem.rules) && mem.rules.length > 0) {
    // 超预算被裁剪时规则仍然有效：先注入，再附一句说明，不能整体作废。
    for (const r of mem.rules.slice(-3)) {
      tips.push(`• 历史避坑经验: ${r.text}`)
    }
    if (mem.degraded) {
      tips.push(`• 历史避坑经验: 已裁剪（${mem.degraded_reason || '超出预算'}）`)
    }
  } else if (mem.degraded) {
    tips.push(`• 历史避坑经验: 暂不可用（${mem.degraded_reason || '记忆文件损坏'}），已按无经验继续`)
  }

  if (list.length > 0) {
    // 1. API 接口 / Controller 相关
    if (list.some((f) => f.includes('api') || f.includes('route') || f.includes('controller') || f.includes('server') || f.includes('handler'))) {
      tips.push('• 接口安全：入参必须强类型校验，返回必须脱敏敏感字段，严格防范越界与空注入。')
    }

    // 2. 数据存储 / 状态 / 事务相关
    if (list.some((f) => f.includes('db') || f.includes('state') || f.includes('storage') || f.includes('lock') || f.includes('store') || f.includes('sql'))) {
      tips.push('• 存储与状态：并发写入必须加锁互斥，读写操作保证原子性与状态可回滚，禁止写死绝对路径。')
    }

    // 3. 工具链 / 跨平台 / CLI 相关
    if (list.some((f) => f.includes('cli') || f.includes('bridge') || f.includes('bin') || f.includes('script') || f.includes('spawn') || f.includes('process'))) {
      tips.push('• 跨平台健壮性：路径统一使用正斜杠或 path.join，子进程必须指定 windowsHide: true，杜绝控制台黑窗弹窗。')
    }

    // 4. 前端 / UI / 页面相关
    if (list.some((f) => f.includes('ui') || f.includes('html') || f.includes('css') || f.includes('view') || f.includes('page') || f.includes('component'))) {
      tips.push('• 界面体验：长文本输出默认折叠，移动端适配 <600px 响应式大触控区，关键报错转换为通俗人话。')
    }
  }

  return tips.length > 0 ? 'proactive guidelines (事前代码规范建议):\n' + tips.join('\n') : ''
}

// role ∈ "executor" | "auditor"
// options ∈ { axis?: "standards"|"spec", profile?: string }
export function buildContractPrompt(role, card, extra, options = {}) {
  const isAuditor = role === 'auditor'
  const isExecutor = role === 'executor'
  if (!isAuditor && !isExecutor) {
    throw new Error(
      `buildContractPrompt: 未知 role "${role}"（仅支持 executor/auditor）`,
    )
  }

  // 模式注入：指定了 axis/profile 就走配置表（覆盖式），否则走原有逻辑
  let objective, outputFormat, toolGuidance, taskBoundaries
  const { axis, profile } =
    typeof options === 'string' ? { axis: options } : options

  if (axis && AXIS_PROMPTS[axis]) {
    const cfg = AXIS_PROMPTS[axis]
    objective = `objective: ${cfg.objective}`
    outputFormat = `output format: ${cfg.format}`
    toolGuidance = `tool guidance: ${cfg.guidance}`
    taskBoundaries = `task boundaries: ${cfg.boundaries}`
  } else if (profile && PROMPT_PROFILES[profile]) {
    const cfg = PROMPT_PROFILES[profile]
    objective = `objective: ${cfg.objective}`
    outputFormat = `output format: ${cfg.format}`
    toolGuidance = `tool guidance: ${cfg.guidance}`
    taskBoundaries = isAuditor
      ? 'task boundaries: 零文件改动，只读取证'
      : 'task boundaries: 无文件可改，只读任务'
  } else {
    const c = card && typeof card === 'object' ? card : {}

    objective = `objective: ${c.goal || ''}`

    outputFormat = isExecutor
      ? 'output format: 报告 ≤300 字，四段：结论（一句话，做完/没做完） / 改动（file:line 逐条列出，没改写“无”） / 验证（命令 → 结果摘要，未跑写“未验证”） / 遗留风险'
      : 'output format: 报告 ≤200 字，五段：裁定（通过/不通过） / 失败类型（操作错误/环境问题/卡片问题） / scope 标注（是否越界改动） / 证据（file:line 或实跑命令输出） / 附注'

    const verifyCmd = c.verify && c.verify.cmd ? String(c.verify.cmd) : ''
    let guidance = verifyCmd || '未指定验证命令，用只读取证'
    if (isAuditor) {
      guidance +=
        '；独立跑 git status --porcelain 与 git diff 取证，不轻信 executor 自述'
    }
    toolGuidance = `tool guidance: ${guidance}`

    const scopeArr = Array.isArray(c.scope) ? c.scope.map(String) : []
    // 多 Agent 网格支持：若传入了特定的 subAgentName，提取该子 Agent 专属的 allowed_scope
    const agentMesh = c.agents && typeof c.agents === 'object' ? c.agents : null
    const subAgent = options.subAgent || options.agent
    let effectiveScope = scopeArr
    if (subAgent && agentMesh && agentMesh[subAgent] && Array.isArray(agentMesh[subAgent].allowed_scope)) {
      effectiveScope = agentMesh[subAgent].allowed_scope.map(String)
    }

    // 获授权可新建的文件（new_files）：必须与 scope 一起写进「任务边界」——
    // 执行者只看得到 prompt，看不到卡片字段；不列出来就等于没授权，
    // 而它新建的文件又会被越界检测当成越界改动。
    const newFilesArr = Array.isArray(c.new_files)
      ? c.new_files.map(String).filter((p) => p.trim() !== '')
      : []
    let boundaries
    if (isAuditor) {
      boundaries = '零文件改动，只读取证'
    } else {
      boundaries =
        effectiveScope.length > 0 ? effectiveScope.join(', ') : '无文件可改，只读任务'
    }
    if (newFilesArr.length) {
      boundaries +=
        (isAuditor ? '；获授权新建文件（只读核对，不得改动）：' : '；获授权新建文件：') +
        newFilesArr.join(', ')
    }
    taskBoundaries = `task boundaries: ${boundaries}`
  }

  // 任务卡绑定工作区时，明确告诉执行者“在哪个目录工作”，
  // 避免它按主仓库路径改文件、把快照与报告写回主工作区。
  const worktreePath = card && card.env && card.env.worktree
    ? (resolveTaskWorkdir(card, { flowHome: FLOW_HOME })?.path || null)
    : null
  if (worktreePath && isExecutor) {
    taskBoundaries += `；task workspace: ${worktreePath}（所有读写、测试与报告都在此目录）`
  }

  let prompt = [objective, outputFormat, toolGuidance, taskBoundaries].join(
    '\n',
  )

  // 事前代码规范注入：若是 executor 执行者，根据 scope 自动注入针对性编码最佳实践
  if (isExecutor && card && Array.isArray(card.scope) && card.scope.length > 0) {
    // 项目身份按本次派发的工作目录解析：拿不到真实工作目录就不注入，
    // 绝不回落到 MCP server 的启动目录（那会把记忆写进/读自错误项目）。
    const dispatchCwd = options.cwd || card.env?.worktree?.path || card.env?.project || card.verify?.cwd || null
    if (dispatchCwd) {
      const guidelines = inferProactiveGuidelines(card.scope, { cwd: dispatchCwd })
      if (guidelines) {
        prompt += '\n\n' + guidelines
      }
    }
  }

  // 轴模式：附上该轴的基线清单（Standards 轴的坏味道基线）。
  // 清单必须内联进 prompt —— 审计 subagent 跑在**目标仓库**里，
  // 读不到 carlos-flow 包内的文件，写成 docs/xxx.md 让它去读等于没写。
  const axisCfg = axis ? AXIS_PROMPTS[axis] : null
  if (axisCfg && axisCfg.checklist) {
    prompt += '\n\n' + renderChecklist(axisCfg.checklist)
  }

  if (extra && String(extra) !== '') {
    prompt += '\n\n' + String(extra) // 原样附在末尾
  }
  return prompt
}

// 每个 orig 保留几份历史快照。
//
// 为什么是 3：flow_revert_plan 的语义是「回到派发时」，多轮返工时真正需要的是
// 「最近几轮」；保留全部历史只有审计价值，却让 backup/ 随返工次数线性膨胀
// （实测单会话 94% 的目录占用都在 backup/）。改成 3 版后占用变成常数级上界。
export const SNAPSHOT_KEEP_VERSIONS = 3

// 内容寻址备份文件名：sha-<sha256 前 32 位><扩展名>。
//
// 为什么只带扩展名、不带原文件名：去重的关键是**内容**。实测里同内容的文件
// 常以不同文件名出现（a.txt / a.bak.txt / 改名后的同一份），带 basename 会让它们
// 各自占一份 blob，等于没去重。扩展名只用于肉眼分辨类型，不参与身份。
function backupFileNameFor(sha, orig) {
  const ext = path.extname(orig || '').toLowerCase()
  return `sha-${sha.slice(0, 32)}${ext}`
}

// 备份记录的 SHA-256 必须存在且是 64 位小写十六进制（F02：缺失/非法即拒，不允许条件式跳过校验）。
const BACKUP_SHA256_RE = /^[0-9a-f]{64}$/
function hasValidBackupSha(e) {
  return !!e && typeof e.sha === 'string' && BACKUP_SHA256_RE.test(e.sha)
}
function assertBackupSha(e) {
  if (!hasValidBackupSha(e))
    throw new Error('Backup record missing or invalid sha256')
}

// 同步接口遇锁冲突立即失败，不阻塞事件循环等待。
// 活跃或未知身份不按时间过期；死亡身份由回收竞争协议处理。
function backupHash(data) {
  return createHash('sha256').update(data).digest('hex')
}
function backupWrite(file, data, flag = 'w') {
  fs.writeFileSync(file, data, { flag })
  const fd = fs.openSync(file, 'r+')
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}
function backupSync(dir) {
  let fd
  try {
    fd = fs.openSync(dir, 'r')
    fs.fsyncSync(fd)
  } catch (e) {
    if (
      process.platform !== 'win32' ||
      !['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP'].includes(e.code)
    )
      throw e
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}
function backupPath(dir, file) {
  const full = path.resolve(file)
  if (
    path.dirname(full) !== path.resolve(dir) ||
    /^(manifest|\.backup)/.test(path.basename(full))
  )
    throw new Error('Unsafe backup path')
  if (fs.existsSync(full)) {
    const st = fs.lstatSync(full)
    if (!st.isFile() || st.isSymbolicLink() || (typeof st.nlink === 'number' && st.nlink > 1))
      throw new Error('Unsafe backup symlink/type')
  }
  return full
}

// 引用集合的键：必须与「删除判重」用同一个口径。
// Windows 文件系统大小写不敏感，而 Set 比较大小写敏感：同一份 blob 在 manifest 里写成
// `sha-ABC…`、在垃圾候选里写成 `sha-abc…` 时，旧实现会认定“没人引用”把它删掉。
function refKey(p) {
  const abs = path.resolve(String(p))
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}
export function prepareBackupBlob(dir, target, bytes) {
  backupPath(dir, target)
  const sha = backupHash(bytes)
  if (fs.existsSync(target)) {
    if (backupHash(fs.readFileSync(target)) !== sha)
      throw new Error('Existing backup hash mismatch')
    return
  }
  // 进程退出也不会暴露未写完整的内容寻址备份。
  const temp = target + '.' + randomBytes(16).toString('hex') + '.tmp'
  backupWrite(temp, bytes, 'wx')
  fs.renameSync(temp, target)
  backupSync(dir)
}
function backupText(dir) {
  try {
    return fs.readFileSync(path.join(dir, 'manifest.jsonl'), 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return ''
    throw e
  }
}
export function backupManifestEntries(dir, opts = {}) {
  const allowMissingSha = opts.allowMissingSha === true
  return backupText(dir)
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      let e
      try {
        e = JSON.parse(l)
      } catch {
        if (opts.strict === true) throw new Error('Invalid manifest record')
        return null
      }
      if (!e || typeof e !== 'object') {
        if (opts.strict === true) throw new Error('Invalid manifest record')
        return null
      }
      // 所有历史备份读取前统一排除凭据存储与宿主配置：这类条目一律不再读取或复用。
      // 只读核验里不做删除：副本由事务内的 pruneSnapshotsLocked 在确认无引用后清理。
      if (isSecretBearingPath(e.orig) || isHostConfigPath(e.orig)) return null
      if (e.backup) {
        if (!allowMissingSha) {
          if (!hasValidBackupSha(e)) {
            if (opts.strict === true) throw new Error('Backup record missing or invalid sha256')
            return null
          }
        }
        const bp = backupPath(dir, e.backup)
        if (!fs.existsSync(bp)) {
          if (opts.strict === true) throw new Error('Referenced backup missing')
          return null
        }
        const bytes = fs.readFileSync(bp)
        if (e.sha && backupHash(bytes) !== e.sha) {
          if (opts.strict === true) throw new Error('Backup hash mismatch')
          return null
        }
        if (hasSecretContent(bytes)) {
          if (opts.strict === true) throw new Error('Backup content contains secret')
          return null
        }
      }
      return e
    })
    .filter((e) => e !== null)
}
// 排除原因的中文可读类别（只用于提示，不改变任何排除判定；未知原因降级为自身）。
const EXCLUDED_REASON_LABELS = {
  secret_content: '疑似包含凭据或密钥内容',
  host_config: '宿主配置或门禁状态文件',
  secret: '凭据类文件',
  oversized_file: '文件超过单文件备份大小上限',
  session_budget: '会话备份总量超过上限',
  path_link: '路径含符号链接或目录别名',
  hard_link: '硬链接文件',
  not_regular_file: '不是普通文件',
  not_file: '不是普通文件',
  unreadable: '文件不可读',
  unresolved_path: '路径无法解析',
  unresolved_root: '仓库根无法解析',
  outside_workspace: '路径位于工作区之外',
}

export function excludedReasonLabel(reason) {
  const key = String(reason || '')
  return EXCLUDED_REASON_LABELS[key] || ('无法安全备份（' + (key || '未知原因') + '）')
}

/**
 * 校验单条备份记录的完整性与安全性（借 Cindy 完整性校验思路）：
 *   - 路径存在性、安全路径限制；
 *   - 备份内容 SHA-256 一致性；
 *   - 敏感凭据内容排查。
 */
export function validateBackupEntry(dir, entry, opts = {}) {
  if (!entry || typeof entry !== 'object') {
    return { ok: false, reason: 'invalid_entry', orig: null }
  }
  const orig = typeof entry.orig === 'string' ? entry.orig : null
  if (!orig) return { ok: false, reason: 'missing_orig', orig: null }

  if (entry.excluded) {
    return { ok: true, orig, excluded: String(entry.excluded) }
  }

  if (entry.created === true) {
    return { ok: true, orig, created: true }
  }

  if (!entry.backup) {
    return { ok: false, reason: 'missing_backup_target', orig }
  }

  let bp
  try {
    bp = backupPath(dir, entry.backup)
  } catch (err) {
    return { ok: false, reason: 'unsafe_backup_path', orig, error: err.message }
  }

  if (!fs.existsSync(bp)) {
    return { ok: false, reason: 'backup_file_missing', orig, backup: entry.backup }
  }

  let bytes
  try {
    bytes = fs.readFileSync(bp)
  } catch (err) {
    return { ok: false, reason: 'read_error', orig, error: err.message }
  }

  const actualSha = backupHash(bytes)
  if (entry.sha && actualSha !== entry.sha) {
    return { ok: false, reason: 'hash_mismatch', orig, expected: entry.sha, actual: actualSha }
  }

  if (hasSecretContent(bytes)) {
    return { ok: false, reason: 'secret_content_detected', orig }
  }

  return { ok: true, orig, sha: actualSha, bytes: bytes.length }
}

/**
 * 校验全量备份集合的完整性（借 Cindy 完整性校验思路）：
 * 逐目标核实是否存在、摘要是否匹配，返回完整性报告对象。
 */
export function validateBackupSet(dir, opts = {}) {
  const entries = backupManifestEntries(dir, opts)
  const results = []
  let allOk = true
  for (const e of entries) {
    const res = validateBackupEntry(dir, e, opts)
    if (!res.ok) allOk = false
    results.push(res)
  }
  return { ok: allOk, total: results.length, entries: results }
}

export function snapshotIdentity(sid, baseline = []) {
  try {
    const dir = path.join(RUNS_DIR, sanitizeId(sid), 'backup')
    const manifest = path.join(dir, 'manifest.jsonl')
    // 不把缺失清单伪装成空快照；只读，不触发事务恢复。
    const before = fs.readFileSync(manifest)
    const entries = backupManifestEntries(dir, { strict: true }).map((e) => {
      // 密钥材料不做副本：这类条目没有备份也没有 sha，属于预期的“已排除”状态。
      if (e && e.excluded && typeof e.orig === 'string' && e.orig) {
        return { orig: e.orig, backup: null, created: false, sha: null, backup_sha256: null, excluded: String(e.excluded) }
      }
      if (
        typeof e.orig !== 'string' ||
        !e.orig ||
        (e.created !== true && !e.backup)
      ) {
        throw new Error('快照记录无效')
      }
      const actualHash = e.backup
        ? backupHash(fs.readFileSync(backupPath(dir, e.backup)))
        : null
      if (e.backup) {
        assertBackupSha(e)
        if (actualHash !== e.sha) throw new Error('备份摘要不符')
      }
      return {
        orig: e.orig,
        backup: e.backup ?? null,
        created: e.created === true,
        sha: e.sha ?? null,
        backup_sha256: actualHash,
      }
    })
    const after = fs.readFileSync(manifest)
    if (!before.equals(after)) throw new Error('读取期间快照清单发生变化')
    return {
      ok: true,
      manifest_sha256: backupHash(before),
      dispatch_baseline_sha256: backupHash(JSON.stringify(baseline)),
      entries,
    }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
}

function recoverBackup(dir) {
  const journal = path.join(dir, '.backup-txn')
  if (!fs.existsSync(journal)) return
  if (!fs.lstatSync(journal).isFile())
    throw new Error('Unsafe recovery journal')
  const tx = JSON.parse(fs.readFileSync(journal, 'utf8'))
  if (
    tx.version !== 1 ||
    !Array.isArray(tx.garbage) ||
    !/^manifest-[a-f0-9]+\.tmp$/.test(tx.temp)
  )
    throw new Error('Invalid recovery journal')
  const garbage = tx.garbage.map((f) => backupPath(dir, f))
  const current = backupHash(backupText(dir))
  if (current !== tx.before && current !== tx.after)
    throw new Error('Ambiguous backup transaction')
  if (current === tx.after) {
    // 引用集合用与 prune 同一把 key，且允许历史条目缺 sha：
    // 恢复阶段只需“哪些 blob 还被引用”，不能因为一条旧记录缺摘要就把整个事务卡死。
    const refs = new Set(
      backupManifestEntries(dir, { allowMissingSha: true })
        .filter((e) => e.backup)
        .map((e) => refKey(e.backup)),
    )
    for (const f of garbage) {
      if (refs.has(refKey(f)))
        throw new Error('Recovery would delete referenced backup')
      try {
        fs.unlinkSync(f)
      } catch (e) {
        if (e.code !== 'ENOENT') throw e
      }
    }
  }
  try {
    fs.unlinkSync(path.join(dir, tx.temp))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  backupSync(dir)
  fs.unlinkSync(journal)
  backupSync(dir)
}
// Bakery 竞争声明只由创建者移除，避免共享回收锁的比较后删除竞态。
// 死亡声明仅忽略，不由竞争者删除，因此暂停进程不能误删后继身份（ABA）。
// PID 被复用时保守阻断，不猜测身份。
function withBackupReaper(dir, action) {
  const reap = path.join(dir, '.backup-reap')
  try {
    fs.mkdirSync(reap)
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
  }
  if (!fs.lstatSync(reap).isDirectory() || fs.lstatSync(reap).isSymbolicLink())
    throw new Error('Unknown backup reaper owner/type')
  const token = randomBytes(16).toString('hex')
  const claim = path.join(reap, `${process.pid}-${token}.json`)
  const owner = { pid: process.pid, token, ticket: 0 }
  const temp = path.join(dir, `.backup-reap-${token}.tmp`)
  const publish = () => {
    backupWrite(temp, JSON.stringify(owner), 'wx')
    retryOwnReaperOperation(() => fs.renameSync(temp, claim)) // 完整身份始终以原子方式可见。
  }
  const peers = () => {
    const live = []
    for (const name of fs.readdirSync(reap)) {
      const file = path.join(reap, name)
      let text
      try {
        if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink())
          throw new Error('Unknown backup reaper owner/type')
        text = fs.readFileSync(file, 'utf8')
      } catch (e) {
        if (e.code === 'ENOENT') continue
        throw e
      }
      let p
      try {
        p = JSON.parse(text)
      } catch {
        throw new Error('Unknown backup reaper owner')
      }
      if (
        !p ||
        typeof p !== 'object' ||
        !Number.isInteger(p.pid) ||
        p.pid <= 0 ||
        !/^[a-f0-9]{32}$/.test(p.token) ||
        name !== `${p.pid}-${p.token}.json` ||
        !Number.isSafeInteger(p.ticket) ||
        p.ticket < 0
      )
        throw new Error('Unknown backup reaper owner')
      try {
        process.kill(p.pid, 0)
      } catch (e) {
        if (e.code === 'ESRCH') continue
        throw e
      }
      if (file !== claim) live.push(p)
    }
    return live
  }
  try {
    publish()
    owner.ticket = Math.max(0, ...peers().map((p) => p.ticket)) + 1
    if (!Number.isSafeInteger(owner.ticket))
      throw new Error('Backup reaper ticket exhausted')
    publish()
    if (
      peers().some(
        (p) =>
          p.ticket === 0 ||
          p.ticket < owner.ticket ||
          (p.ticket === owner.ticket &&
            `${p.pid}-${p.token}` < `${owner.pid}-${owner.token}`),
      )
    )
      throw new Error('Backup reaper busy')
    return action()
  } finally {
    cleanupOwnReaperFiles([claim, temp])
  }
}
function releaseBackupOwner(lock, owner) {
  try {
    // Windows 上并发进程硬链接/删除同一个锁文件时，打开可能报 EPERM（共享冲突）而不是
    // ENOENT。这类瞬时占用必须重试，不能让它冒泡成假失败。
    retryOwnReaperOperation(() => {
      if (!fs.lstatSync(lock).isFile()) return
      if (fs.readFileSync(lock, 'utf8') === owner) fs.unlinkSync(lock)
    })
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
}
function publishBackupOwner(dir, lock, owner) {
  const temp = path.join(
    dir,
    `.backup-lock-${randomBytes(16).toString('hex')}.tmp`,
  )
  try {
    // 先同步完整身份；硬链接发布不覆盖现有主锁，且不产生空身份窗口。
    backupWrite(temp, owner, 'wx')
    // 并发进程同时删/建同一锁文件时，Windows 硬链接可能报 EPERM（共享冲突）；重试即可。
    retryOwnReaperOperation(() => fs.linkSync(temp, lock))
    backupSync(dir)
  } catch (e) {
    // 即便发布调用已生效后抛错，也只撤销本次临时文件对应的主锁。
    try {
      const prepared = fs.lstatSync(temp),
        published = fs.lstatSync(lock)
      if (
        prepared.isFile() &&
        published.isFile() &&
        prepared.dev === published.dev &&
        prepared.ino === published.ino
      )
        fs.unlinkSync(lock)
    } catch (cleanup) {
      if (cleanup.code !== 'ENOENT') throw cleanup
    }
    throw e
  } finally {
    try {
      fs.unlinkSync(temp)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
  }
}
export function withBackupTransaction(sid, action) {
  const dir = path.join(RUNS_DIR, sanitizeId(sid), 'backup')
  fs.mkdirSync(dir, { recursive: true })
  if (
    fs.lstatSync(dir).isSymbolicLink() ||
    path.dirname(path.dirname(fs.realpathSync(dir))) !==
      fs.realpathSync(RUNS_DIR)
  )
    throw new Error('Unsafe backup directory')
  const lock = path.join(dir, '.backup-lock')
  const owner = JSON.stringify({
    pid: process.pid,
    token: randomBytes(16).toString('hex'),
  })
  try {
    try {
      publishBackupOwner(dir, lock, owner)
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      withBackupReaper(dir, () => {
        // 锁文件被并发进程硬链接/删除时，Windows 上打开可能报 EPERM（共享冲突）。
        // 这类瞬时占用必须重试；重试后身份校验逻辑完全不变，不会放宽互斥。
        const old = retryOwnReaperOperation(() => fs.readFileSync(lock, 'utf8'))
        let previous
        try {
          previous = JSON.parse(old)
        } catch {
          throw new Error('Unknown backup lock owner')
        }
        if (!previous || typeof previous !== 'object')
          throw new Error('Unknown backup lock owner')
        const { pid, token } = previous
        if (!Number.isInteger(pid) || pid <= 0 || !/^[a-f0-9]{32}$/.test(token))
          throw new Error('Unknown backup lock owner')
        try {
          process.kill(pid, 0)
          throw new Error('Backup transaction busy')
        } catch (err) {
          if (err.code !== 'ESRCH') throw err
        }
        if (retryOwnReaperOperation(() => fs.readFileSync(lock, 'utf8')) !== old)
          throw new Error('Backup lock changed')
        retryOwnReaperOperation(() => fs.unlinkSync(lock))
        publishBackupOwner(dir, lock, owner)
      })
    }
  } catch (e) {
    releaseBackupOwner(lock, owner)
    throw e
  }
  try {
    recoverBackup(dir)
    return action(dir)
  } finally {
    releaseBackupOwner(lock, owner)
  }
}
export function commitBackupManifest(dir, entries, garbage = []) {
  const before = backupText(dir)
  const after =
    entries.map((e) => JSON.stringify(e)).join('\n') +
    (entries.length ? '\n' : '')
  for (const e of entries)
    if (e.backup) {
      assertBackupSha(e)
      const bytes = fs.readFileSync(backupPath(dir, e.backup))
      if (backupHash(bytes) !== e.sha)
        throw new Error('Prepared backup hash mismatch')
    }
  const temp = `manifest-${randomBytes(16).toString('hex')}.tmp`
  backupWrite(path.join(dir, temp), after, 'wx')
  const journalTemp = path.join(dir, temp + '.journal')
  backupWrite(
    journalTemp,
    JSON.stringify({
      version: 1,
      before: backupHash(before),
      after: backupHash(after),
      temp,
      garbage,
    }),
    'wx',
  )
  fs.renameSync(journalTemp, path.join(dir, '.backup-txn'))
  backupSync(dir)
  fs.renameSync(path.join(dir, temp), path.join(dir, 'manifest.jsonl'))
  backupSync(dir)
  recoverBackup(dir)
}

// 清理：每个 orig 只保留最近 maxVersions 条 manifest 记录，并删除不再被引用的 blob。
// 只在快照时调用（低频），不参与任何热路径。
// 不过滤的原始清单解析：只取路径与备份文件名，**不读取任何副本内容**。
// 用于让备份事务识别「被过滤掉的旧引用」，避免它们变成永久残留。
function rawManifestRefs(dir) {
  return backupText(dir)
    .split(String.fromCharCode(10))
    .filter((l) => l.trim())
    .map((l) => {
      try {
        const e = JSON.parse(l)
        if (!e || typeof e !== 'object') return null
        return { orig: e.orig || null, backup: e.backup || null }
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

function pruneSnapshotsLocked(dir, maxVersions, extraRawRefs = []) {
  if (!Number.isInteger(maxVersions) || maxVersions < 1)
    throw new Error('Invalid retention')
  const all = backupManifestEntries(dir, { allowMissingSha: true, strict: true })
  for (const e of all) {
    if (e && e.backup) {
      const bp = backupPath(dir, e.backup)
      if (!fs.existsSync(bp)) throw new Error('Referenced backup missing')
    }
  }
  const byOrig = new Map()
  for (const e of all) {
    if (!e || !e.orig) continue
    if (!byOrig.has(e.orig)) byOrig.set(e.orig, [])
    byOrig.get(e.orig).push(e)
  }
  const kept = all.filter((e) => !e.orig)
  let dropped = 0
  for (const [, list] of byOrig) {
    // 稳定排序：时间戳相同（同一次快照）时按写入顺序
    list.sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
    const keepFrom = Math.max(0, list.length - maxVersions)
    for (let i = 0; i < list.length; i++) {
      if (i >= keepFrom) kept.push(list[i])
      else dropped++
    }
  }
  const referenced = new Set()
  for (const e of kept) if (e.backup) referenced.add(refKey(e.backup))
  // 原始引用集合包含被过滤掉的旧条目：它们若不再被保留条目引用，就该作为垃圾清理。
  // 判重与 recoverBackup 共用 refKey（否则大小写/分隔符差异会让保留中的 blob 被误删）。
  // 过滤掉的旧条目已不在新 manifest 中；由调用方传入过滤前的原始引用，才能回收其孤立副本。
  const rawRefs = [...rawManifestRefs(dir), ...extraRawRefs]
  const garbage = [
    ...new Set(
      rawRefs
        .filter((e) => e.backup && !referenced.has(refKey(e.backup)))
        .map((e) => path.resolve(e.backup)),
    ),
  ]
  const filteredRaw = rawRefs.filter((e) => e.orig && (isSecretBearingPath(e.orig) || isHostConfigPath(e.orig))).length
  // 历史凭据/宿主配置条目已被过滤，即使没有超过版本上限也要重写清单并回收旧 blob。
  if (dropped > 0 || filteredRaw > 0 || garbage.length > 0) commitBackupManifest(dir, kept, garbage)
  return { kept: kept.length, dropped: dropped + filteredRaw, blobsRemoved: garbage.length }
}
export function pruneSnapshots(sid, maxVersions = SNAPSHOT_KEEP_VERSIONS) {
  return withBackupTransaction(sid, (dir) =>
    pruneSnapshotsLocked(dir, maxVersions),
  )
}

// 快照：存在→复制到 RUNS_DIR/<id>/backup/sha-<hash>_<name>（内容相同只存一份）；
// 不存在→created:true；复制失败→error 且不中断其余
export function snapshotFiles(sid, paths, cwd, cardTs = null) {
  return withBackupTransaction(sid, (bdir) => {
    const rawBefore = rawManifestRefs(bdir)
    const previous = backupManifestEntries(bdir, { allowMissingSha: true })
    const entries = []
    const list = Array.isArray(paths) ? paths : []
    // 备份体积预算：默认单文件 32MB / 单会话 128MB；环境变量设 0 = 关闭上限。
    const limitBytes = (name, defaultMb) => {
      const raw = process.env[name]
      if (raw === undefined || raw === '') return Math.floor(defaultMb * 1024 * 1024)
      const n = Number(raw)
      if (!Number.isFinite(n) || n < 0) return Math.floor(defaultMb * 1024 * 1024)
      return Math.floor(n * 1024 * 1024)
    }
    const fileLimit = limitBytes('CARLOS_FLOW_BACKUP_FILE_LIMIT_MB', 32)
    const sessionLimit = limitBytes('CARLOS_FLOW_BACKUP_SESSION_LIMIT_MB', 128)
    const seenBlobs = new Set()
    let usedBytes = 0
    for (const prev of previous) {
      if (!prev || typeof prev.backup !== 'string' || !prev.backup) continue
      const key = path.basename(prev.backup)
      if (seenBlobs.has(key)) continue
      seenBlobs.add(key)
      usedBytes += Number(prev.bytes) || 0
    }
    for (const p of list) {
      const ts = new Date().toISOString()
      const orig = path.isAbsolute(p) ? p : path.join(cwd || process.cwd(), p)
      if (isHostConfigPath(orig)) {
        const skipped = { ts, orig, backup: null, created: false, excluded: 'host_config' }
        if (cardTs) skipped.card_ts = cardTs
        entries.push(skipped)
        continue
      }
      // 统一读取前校验：凭据存储、父目录链接、越界路径、非普通文件一律不读。
      const rootDir = cwd || path.dirname(orig)
      const probe = inspectBackupTarget(orig, rootDir)
      if (!probe.ok) {
        const skipped = { ts, orig, backup: null, created: false, excluded: probe.excluded }
        if (probe.error) skipped.error_detail = String(probe.error).slice(0, 200)
        if (cardTs) skipped.card_ts = cardTs
        entries.push(skipped)
        continue
      }
      if (probe.missing) {
        const item = { ts, orig, backup: null, created: true }
        if (cardTs) item.card_ts = cardTs
        entries.push(item)
        continue
      }
      let fileSize = 0
      try { fileSize = fs.statSync(probe.realPath).size } catch { /* 可吞：取不到大小按 0 处理，后续读盘仍会失败关闭 */ }
      if (fileLimit > 0 && fileSize > fileLimit) {
        const skipped = { ts, orig, backup: null, created: false, excluded: 'oversized_file', bytes: fileSize, limit_bytes: fileLimit }
        if (cardTs) skipped.card_ts = cardTs
        entries.push(skipped)
        continue
      }
      if (sessionLimit > 0 && usedBytes + fileSize > sessionLimit) {
        const skipped = { ts, orig, backup: null, created: false, excluded: 'session_budget', bytes: fileSize, limit_bytes: sessionLimit, used_bytes: usedBytes }
        if (cardTs) skipped.card_ts = cardTs
        entries.push(skipped)
        continue
      }
      try {
        const buf = fs.readFileSync(probe.realPath)
        // 审核要求：不要仅凭路径和文件类型认定无凭据；含密钥或无法确认可安全备份的内容不得原样落盘
        if (hasSecretContent(buf)) {
          const skipped = { ts, orig, backup: null, created: false, excluded: 'secret_content' }
          if (cardTs) skipped.card_ts = cardTs
          entries.push(skipped)
          continue
        }
        const sha = createHash('sha256').update(buf).digest('hex')
        const backup = path.join(bdir, backupFileNameFor(sha, orig))
        let deduped = false
        backupPath(bdir, backup)
        if (fs.existsSync(backup)) {
          if (backupHash(fs.readFileSync(backup)) !== sha)
            throw new Error('Existing backup hash mismatch')
          deduped = true
        } else {
          prepareBackupBlob(bdir, backup, buf)
        }
        const item = {
          ts,
          orig,
          backup,
          created: false,
          sha,
          bytes: buf.length,
          deduped,
        }
        if (!deduped) usedBytes += buf.length
        if (cardTs) item.card_ts = cardTs
        entries.push(item)
      } catch (e) {
        entries.push({ ts, orig, error: String(e) })
      }
    }
    if (entries.some((e) => e.error))
      throw new Error('Snapshot preparation failed: ' + JSON.stringify(entries))
    commitBackupManifest(bdir, [...previous, ...entries])
    pruneSnapshotsLocked(bdir, SNAPSHOT_KEEP_VERSIONS, rawBefore)
    return entries
  })
}

// 备份来源校验：写回/读取的副本必须位于本会话运行目录（backup/ 或 negative_control/）内，
// 防止清单或日志被改成指向任意文件（例如凭据文件）后原样写回。
export function isSessionBackupPath(sid, p, expectedSha = null, diag = null) {
  // diag：可选数组，收集具体拒绝原因（只用于报错信息，不影响判定结果）
  const deny = (code) => { if (diag) diag.push(code); return false }
  if (typeof p !== 'string' || !p) return deny('路径为空')

  // 1. 恢复源先从未解析的原始字面路径检查 lstat：链接/非普通文件/硬链接立即拒绝
  const literal = path.resolve(p)
  try {
    const literalSt = fs.lstatSync(literal)
    if (literalSt.isSymbolicLink() || !literalSt.isFile()) return deny('不是普通文件或为符号链接')
    if (typeof literalSt.nlink === 'number' && literalSt.nlink > 1) return deny('硬链接')
  } catch {
    return deny('文件不存在')
  }

  // 2. 真实路径与会话备份子目录边界检查
  const base = path.join(RUNS_DIR, sanitizeId(sid))
  const realBase = realTargetPath(base)
  const realFile = realTargetPath(literal)
  if (realBase.error || realFile.error) return deny('真实路径解析失败')
  const b = pathKey(realBase.path)
  const f = pathKey(realFile.path)
  const backupPrefix = b + '/backup/'
  const ncPrefix = b + '/negative_control/'
  if (!f.startsWith(backupPrefix) && !f.startsWith(ncPrefix)) return deny(`不在会话备份目录内（base=${b} 实际=${f}）`)

  // 3. 统一读前校验入口（凭据路径、硬链接、单文件边界）
  const probe = inspectReadTarget(literal, realBase.path)
  if (!probe.ok || probe.missing) return false

  // 4. 打开文件复查副本正文：含凭据或无法判定的副本一律不得复用
  let buf = null
  try {
    buf = fs.readFileSync(probe.realPath)
    if (hasSecretContent(buf)) return false
  } catch {
    return false
  }

  // 5. 校验 SHA-256 摘要一致性
  if (expectedSha) {
    if (!/^[a-f0-9]{64}$/.test(String(expectedSha))) return false
    const got = createHash('sha256').update(buf).digest('hex')
    if (got !== expectedSha) return false
  }
  return true
}

export function readManifest(sid, filterCardTs = null) {
  const file = path.join(RUNS_DIR, sanitizeId(sid), 'backup', 'manifest.jsonl')
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const all = []
    for (const line of raw.split('\n')) {
      const t = line.trim()
      if (!t) continue
      try {
        const parsed = JSON.parse(t)
        // 当显式要求按卡号过滤时（例如负对照），必须精确匹配卡号；
        // 缺少 card_ts 的旧历史条目一律严格排除，绝不降级/回退为全历史放行。
        if (filterCardTs !== null && filterCardTs !== undefined) {
          if (!parsed || parsed.card_ts !== filterCardTs) {
            continue
          }
        }
        all.push(parsed)
      } catch {}
    }
    // 只返回每个 orig 的最新条目（按 ts 升序比较，同毫秒 tie 取在 manifest 中后出现的条目以保留最后实际派发基线）
    const latest = new Map()
    for (const e of all) {
      if (!e || !e.orig) continue
      // 旧快照重新校验：本修复前产生的密钥类条目可能已经把明文副本写进 backup/。
      // 这类条目一律不复用（避免拿旧副本还原/对比），并尽力删除遗留副本。
      // 只过滤不删除：副本清理由备份事务在确认无引用后统一处理。
      if (isSecretBearingPath(e.orig) || isHostConfigPath(e.orig)) continue
      const existing = latest.get(e.orig)
      if (!existing || e.ts >= existing.ts) {
        latest.set(e.orig, e)
      }
    }
    return Array.from(latest.values())
  } catch {
    return []
  }
}

// 读取 manifest 所有条目（不去重），用于回滚计划
export function readManifestAll(sid) {
  const file = path.join(RUNS_DIR, sanitizeId(sid), 'backup', 'manifest.jsonl')
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const all = []
    for (const line of raw.split('\n')) {
      const t = line.trim()
      if (!t) continue
      try {
        const parsed = JSON.parse(line)
        if (!parsed || typeof parsed !== 'object') continue
        if (parsed.orig && (isSecretBearingPath(parsed.orig) || isHostConfigPath(parsed.orig))) continue
        all.push(parsed)
      } catch {}
    }
    return all
  } catch {
    return []
  }
}

// 写入派发 prompt 到文件，供主 Agent（Cindy）读取后通过 subagent 工具派发。
// 返回 prompt 文件路径，主 Agent 读取后自行调用 subagent 工具。
export function writeDispatchPrompt(sid, role, message, cwd, options = {}) {
  try {
    const dir = path.join(RUNS_DIR, sanitizeId(sid), 'dispatch')
    fs.mkdirSync(dir, { recursive: true })
    const axisSuffix = options.axis ? `_${options.axis}` : ''
    const randSuffix = Math.random().toString(36).slice(2, 8)
    const file = path.join(dir, `${Date.now()}_${role}${axisSuffix}_${randSuffix}.prompt.txt`)
    const rawContent = message || ''
    const content = redactCredentials(rawContent)
    fs.writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' })
    return { file, content }
  } catch (e) {
    return {
      file: null,
      content: null,
      error: String(e && e.message ? e.message : e),
    }
  }
}

// 保存子 Agent 执行结果到会话目录
// ---------------------------------------------------------------------------
// 输出截断（子 Agent 结果落盘 / verify 命令输出共用）
// ---------------------------------------------------------------------------
//
// 为什么必须截断：flow_save_result 会把子 Agent 的**完整** stdout/stderr 落盘，
// flow_run_verify 会把命令输出原样回传。两条路都没有上限 —— 一次 50MB 的输出
// 足以把磁盘（落盘）或宿主进程内存（回传 JSON）一起打爆，而门禁信息量集中在
// 头尾（结论 + 报错尾部堆栈），中间多半是重复日志。
//
// 策略：头部 + 尾部 + 中间折叠，并**如实记录原始字节数**（截断不能静默）。
// 验证命令输出解码。
//
// 背景（Windows 实测）：cmd.exe 默认代码页是 936（GBK），npm / node / 编译器
// 的中文报错会以 GBK 字节写出。旧实现直接 d.toString()（UTF-8）解码，中文全成
// 乱码，既影响人看证据，也让失败分类拿到的是乱码文本。
//
// 做法（不改命令、不改 shell、不加 chcp —— 避免影响用户命令语义）：
//   1. 先按严格 UTF-8 解码：正常 UTF-8 输出行为完全不变；
//   2. 严格 UTF-8 失败时才按 GB18030（GBK 超集）解码；
//   3. 两者都不可用（Node 无 full-icu）时退回 UTF-8 容错解码。
// 可用 CARLOS_VERIFY_ENCODING=utf8|gb18030 强制指定。
export function decodeOutputBytes(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || [])
  if (buf.length === 0) return ''
  const forced = String(process.env.CARLOS_VERIFY_ENCODING || '').toLowerCase()
  const decodeUtf8 = (fatal) => new TextDecoder('utf-8', { fatal }).decode(buf)
  if (forced === 'utf8') return decodeUtf8(false)
  if (forced === 'gb18030') {
    try { return new TextDecoder('gb18030').decode(buf) } catch { return decodeUtf8(false) }
  }
  // BOM 优先
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return decodeUtf8(false).replace(/^﻿/, '')
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    try { return new TextDecoder('utf-16le').decode(buf) } catch { return decodeUtf8(false) }
  }
  try {
    return decodeUtf8(true)
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf)
    } catch {
      return decodeUtf8(false)
    }
  }
}

export const OUTPUT_KEEP_BYTES = 4 * 1024 // 头尾各留 4KB (对齐 8KB 内存窗口)

// 定长双指针流式收集器：单进程内存占用恒定 ≤ 8KB，防止大输出跑崩常驻 Node 进程
export class BoundedStreamCollector {
  constructor(keepBytes = OUTPUT_KEEP_BYTES) {
    this.keepBytes = keepBytes
    this.headBufs = []
    this.headBytes = 0
    this.tailBufs = []
    this.tailBytes = 0
    this.totalBytes = 0
  }

  write(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const len = buf.length
    this.totalBytes += len

    if (this.headBytes < this.keepBytes) {
      const take = Math.min(len, this.keepBytes - this.headBytes)
      this.headBufs.push(buf.subarray(0, take))
      this.headBytes += take
    }

    this.tailBufs.push(buf)
    this.tailBytes += len
    while (this.tailBufs.length > 1 && this.tailBytes - this.tailBufs[0].length >= this.keepBytes) {
      const dropped = this.tailBufs.shift()
      this.tailBytes -= dropped.length
    }
    // 如果首个/单个尾部 chunk 依然很大，直接做切片裁剪，确保 tailBytes 严格受控
    if (this.tailBufs.length === 1 && this.tailBytes > this.keepBytes) {
      const single = this.tailBufs[0]
      this.tailBufs[0] = single.subarray(single.length - this.keepBytes)
      this.tailBytes = this.keepBytes
    }
  }

  toTruncatedString() {
    if (this.totalBytes <= this.keepBytes * 2) {
      // 未发生截断时，headBufs 与 tailBufs 分别记录了前部与尾部数据，二者存在重叠，不能简单 concat。
      // 必须从所有累计写入的 tailBufs 或原始数据中重构长度为 totalBytes 的完整 Buffer。
      const tailFull = Buffer.concat(this.tailBufs)
      let full
      if (tailFull.length === this.totalBytes) {
        full = tailFull
      } else {
        const headFull = Buffer.concat(this.headBufs)
        if (headFull.length >= this.totalBytes) {
          full = headFull.subarray(0, this.totalBytes)
        } else {
          // totalBytes > keepBytes 且 <= keepBytes * 2：前 headBytes 字节来自 headFull，后 (totalBytes - headBytes) 字节来自 tailFull 尾部
          const remaining = this.totalBytes - this.headBytes
          const tailPart = tailFull.subarray(tailFull.length - remaining)
          full = Buffer.concat([headFull.subarray(0, this.headBytes), tailPart])
        }
      }
      // 通过 decodeOutputBytes 做智能编码回退解码（支持 GBK/GB18030）
      const s = decodeOutputBytes(full.subarray(0, this.totalBytes))
      return { text: s, bytes: this.totalBytes, truncated: false }
    }
    const headText = decodeOutputBytes(Buffer.concat(this.headBufs))
    const tailRaw = Buffer.concat(this.tailBufs)
    const tailStart = Math.max(0, tailRaw.length - this.keepBytes)
    const tailText = decodeOutputBytes(tailRaw.subarray(tailStart))
    const omitted = this.totalBytes - this.keepBytes * 2
    return {
      text: headText + '\n' + `…[已截断 ${omitted} 字节，原始 ${this.totalBytes} 字节]…` + '\n' + tailText,
      bytes: this.totalBytes,
      truncated: true,
      omitted_bytes: omitted,
    }
  }
}

export function truncateOutput(text, keepBytes = OUTPUT_KEEP_BYTES) {
  const s = typeof text === 'string' ? text : String(text == null ? '' : text)
  const bytes = Buffer.byteLength(s, 'utf8')
  if (bytes <= keepBytes * 2) return { text: s, bytes, truncated: false }
  const buf = Buffer.from(s, 'utf8')
  const head = buf.subarray(0, keepBytes).toString('utf8')
  const tail = buf.subarray(bytes - keepBytes).toString('utf8')
  const omitted = bytes - keepBytes * 2
  return {
    text:
      head +
      '\n' +
      `…[已截断 ${omitted} 字节，原始 ${bytes} 字节]…` +
      '\n' +
      tail,
    bytes,
    truncated: true,
    omitted_bytes: omitted,
  }
}

export function saveAgentResult(sid, role, stdout, stderr, code) {
  try {
    const dir = path.join(RUNS_DIR, sanitizeId(sid), 'dispatch')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${Date.now()}_${role}.result.json`)
    const rawOut = truncateOutput(stdout)
    const rawErr = truncateOutput(stderr)
    const out = { ...rawOut, text: redactCredentials(rawOut.text) }
    const err = { ...rawErr, text: redactCredentials(rawErr.text) }
    const rec = {
      ts: new Date().toISOString(),
      role,
      code: code ?? -1,
      // 截断结果 + 原始字节数：审计时能看出「这里被折叠了多少」，
      // 而不是以为子 Agent 只说了这么点。
      stdout: out.text,
      stderr: err.text,
      stdout_bytes: out.bytes,
      stderr_bytes: err.bytes,
      truncated: out.truncated || err.truncated,
    }
    fs.writeFileSync(file, JSON.stringify(rec, null, 2), 'utf8')
    return file
  } catch {
    return null
  }
}

// Phase 1-1: 执行验证命令并返回结果
//
// 跨平台：原先硬编码 `spawn("cmd", ["/c", cmd], { shell: true })` —— cmd.exe 只存在于 Windows，
// 在 Linux/macOS 上 `cmd` 不是可执行文件 → 命令根本没跑起来，
// exitCode=127（command not found），记 PASS 的前置证据永远拿不到，
// ubuntu CI 的 e2e 会整片变红。
//
// 现在按平台选 shell：
//   · Windows：cmd.exe /c + shell:true（实测 shell:false 会把带引号的
//     `node -e "process.exit(3)"` 的引号吃掉，退出码变成 0 而不是 3 ——
//     那样「验证失败必须拦住 PASS」的门禁就形同虚设）；
//   · POSIX：/bin/sh -c + shell:false（明确指定解释器，不依赖 PATH 里的 sh）。
// 结束整棵进程树。
//
// Windows：taskkill /T /F 才是真的「连子进程一起杀」；child.kill 只结束 cmd.exe 外壳，
// 命令派生的 node.exe 会变孤儿（实测残留进程长期占着端口与文件句柄，下一次验证因此 EBUSY）。
// POSIX：进程组杀（detached 启动时 child.pid 就是组长），拿不到就退回 kill。
function killProcessTree(child) {
  try {
    if (!child || !child.pid) return
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 10000,
      })
      return
    }
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      /* 可吞：已经退出 */
    }
  }
}

function validateVerifyOptions(options) {
  if (
    options.isolateHome !== undefined &&
    typeof options.isolateHome !== 'boolean'
  ) {
    throw new TypeError('isolateHome 必须是布尔值')
  }
  if (
    options.timeoutMs !== undefined &&
    (!Number.isInteger(options.timeoutMs) ||
      options.timeoutMs < 1000 ||
      options.timeoutMs > 600000)
  ) {
    throw new TypeError('timeoutMs 必须是 1000..600000 的整数')
  }
  if (
    options.cardTs !== undefined &&
    options.cardTs !== null &&
    (!Number.isSafeInteger(options.cardTs) || options.cardTs <= 0)
  ) {
    throw new TypeError('cardTs 必须是正安全整数')
  }
}

export async function runVerifyCommand(cmd, cwd, options = {}) {
  validateVerifyOptions(options)
  if (options.isolateHome !== true)
    return executeVerifyCommand(cmd, cwd, options)
  // 只覆盖子进程环境；整个 shell 宏及其 && 后继继承同一隔离目录。
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-verify-home-'))
  let executionResult
  try {
    const cache = path.join(home, 'npm-cache')
    const env = { ...process.env }
    // Windows 环境名不区分大小写，先移除已有同名变体。
    for (const key of Object.keys(env)) {
      if (
        [
          'home',
          'userprofile',
          'carlos_flow_home',
          'npm_config_cache',
        ].includes(key.toLowerCase())
      )
        delete env[key]
    }
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      CARLOS_FLOW_HOME: home,
      npm_config_cache: cache,
    })
    executionResult = await executeVerifyCommand(cmd, cwd, options, env)
    return executionResult
  } finally {
    try {
      fs.rmSync(home, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      })
    } catch (e) {
      const error = new Error(`验证隔离目录清理失败: ${e.message || e}`)
      // 清理失败不能吞掉已经取得的退出事实；由调用方按原证据身份条件作废。
      error.verifyResult = executionResult
      error.code = 'VERIFY_HOME_CLEANUP_FAILED'
      throw error
    }
  }
}

async function executeVerifyCommand(cmd, cwd, options, env) {
  if (options.signal?.aborted)
    return { ok: false, exitCode: -1, stdout: '', stderr: '验证命令已取消' }
  if (!cmd || !cmd.trim()) {
    return {
      ok: false,
      exitCode: -1,
      stdout: '',
      stderr: formatError('验证命令为空'),
    }
  }
  // 可选：拦截高危命令模式。
  //
  // 威胁模型说明（重要，不要夸大）：
  //   · verify.cmd 本质上就是「执行用户指定的验证命令」—— 它的设计目标就是能跑任意命令
  //     （`npm test` / `pytest` / `cargo build` …），所以**默认不拦**。
  //   · 真正的风险来源是「verify.cmd 的来源可信度」：
  //     - 人工填写的任务卡 → 可信，是用户/Agent 的本意
  //     - 自动激活产生的占位卡 → activation 时 scope/acceptance 为空、**没有 verify.cmd**，
  //       必须人工补齐才能过闸门 → 自动触发路径已被 activation 闸门挡住
  //   · 因此默认不拦是对的；把黑名单默认打开会误伤合法脚本
  //     （比如 `rm -rf node_modules` 出现在清理步骤里是完全合法的）。
  //   · 需要更严的用户可以打开 CARLOS_FLOW_BLOCK_DANGEROUS=1。
  if (process.env.CARLOS_FLOW_BLOCK_DANGEROUS === '1') {
    const dangerous =
      /\b(rm\s+-[rRf]{1,2}[^\s]*\s+\/|sudo\s|curl\s+[^|]*\|\s*(ba)?sh|mkfs(\.|\s)|dd\s+if=|:\(\)\{|>\s*\/dev\/sd[a-z])/i
    if (dangerous.test(cmd)) {
      return {
        ok: false,
        exitCode: -1,
        stdout: '',
        stderr: formatError(`验证命令包含高危模式，已拒绝执行：${cmd}`),
      }
    }
  }
  const isWindows = process.platform === 'win32'
  if (isWindows) {
    const prefixes = findPosixEnvPrefixes(cmd)
    if (prefixes.length > 0) {
      return {
        ok: false,
        exitCode: -1,
        stdout: '',
        stderr: formatError(
          `verify.cmd 使用了 POSIX 环境变量前缀（${prefixes.slice(0, 3).join('、')}），Windows cmd.exe 无法执行；请改为跨平台无前缀写法（在测试脚本内设置环境变量，或直接用 npm test / node test/xxx.mjs）`,
        ),
      }
    }
  }
  const shell = isWindows ? process.env.COMSPEC || 'cmd.exe' : '/bin/sh'
  const shellArgs = isWindows ? ['/c', cmd] : ['-c', cmd]
  // 安全修复：禁止 cwd = '.' 或空（这会在 Windows 上触发 %SystemDrive% 目录扩展，污染仓库）
  const safeCwd =
    typeof cwd === 'string' && cwd.length > 0 && cwd !== '.'
      ? cwd
      : process.cwd()
  return new Promise((resolve) => {
    const child = spawn(shell, shellArgs, {
      env,
      cwd: safeCwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: isWindows,
      windowsHide: true,
      // POSIX：让 shell 自成进程组组长，超时时才能 kill(-pid) 把命令派生的
      // 孙子进程一起结束（只杀 shell 会留下孤儿，实测在 CI 上就是这条挂了）。
      detached: !isWindows,
    })
    // 输出收集：使用定长流式双指针缓冲，峰值内存占用恒定 ≤ 8KB，彻底根治大输出 OOM
    const collectors = { stdout: new BoundedStreamCollector(OUTPUT_KEEP_BYTES), stderr: new BoundedStreamCollector(OUTPUT_KEEP_BYTES) }
    child.stdout.on('data', (d) => collectors.stdout.write(d))
    child.stderr.on('data', (d) => collectors.stderr.write(d))

    // 回调入参：{ ok, exitCode, stderrText（可选）, appendStderr（可选）, formatStderr（可选） }
    let settled = false
    let timeout
    let progress
    let heartbeatProgress
    const cleanupResources = () => {
      clearTimeout(timeout)
      clearInterval(progress)
      if (heartbeatProgress) clearInterval(heartbeatProgress)
      options.signal?.removeEventListener('abort', cancel)
      try {
        child.stdout.removeAllListeners('data')
        child.stderr.removeAllListeners('data')
        child.removeAllListeners('close')
        child.removeAllListeners('error')
      } catch {}
    }
    const cancel = () => {
      killProcessTree(child)
      finish({ ok: false, exitCode: -1, stderrText: '验证命令已取消' })
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      cleanupResources()
      const out = collectors.stdout.toTruncatedString()
      const rawErrObj = collectors.stderr.toTruncatedString()
      const rawErr = rawErrObj.text
      let errText
      if (result.stderrText !== undefined) errText = result.stderrText
      else if (result.formatStderr) errText = formatError(String(rawErr))
      else errText = rawErr
      if (result.appendStderr)
        errText = errText
          ? errText + result.appendStderr
          : String(result.appendStderr).replace(/^\n+/g, '')
      const err = truncateOutput(errText)
      resolve({
        ok: result.ok,
        exitCode: result.exitCode,
        stdout: out.text,
        stderr: err.text,
        stdout_bytes: out.bytes,
        stderr_bytes: err.bytes,
        output_truncated: out.truncated || err.truncated,
      })
    }

    // 超时上限可用 CARLOS_VERIFY_TIMEOUT_MS 覆盖（测试要能在秒级复现「超时必须整树回收」）
    const timeoutMs =
      options.timeoutMs ??
      (() => {
        const n = Number(process.env.CARLOS_VERIFY_TIMEOUT_MS)
        return Number.isFinite(n) && n >= 200 ? n : 120000
      })()
    const started = Date.now()
    if (typeof options.sendProgress === 'function' && options.progressToken !== undefined) {
      const progressIntervalMs = Number(process.env.CARLOS_PROGRESS_INTERVAL_MS) || 2500
      heartbeatProgress = setInterval(() => {
        try {
          const elapsedSec = Math.floor((Date.now() - started) / 1000)
          options.sendProgress(elapsedSec, undefined, `验证命令运行中 (${elapsedSec}s)`)
        } catch {}
      }, progressIntervalMs)
    }
    progress = setInterval(() => {
      try {
        process.stderr.write(
          `[flow-verify] 验证仍在运行，已等待 ${Math.floor((Date.now() - started) / 1000)} 秒\n`,
        )
      } catch {}
    }, 30000)
    timeout = setTimeout(() => {
      // Windows 上 child.kill 只杀 cmd.exe 外壳，命令真正派生的 node 子进程会变成孤儿
      // （实测残留 node.exe 能活很久，还占着端口/文件）。必须整棵进程树一起结束。
      killProcessTree(child)
      finish({
        ok: false,
        exitCode: -1,
        appendStderr: `\n验证命令超时 (${Math.round(timeoutMs / 1000)}s)`,
      })
    }, timeoutMs)

    options.signal?.addEventListener('abort', cancel, { once: true })
    if (options.signal?.aborted) cancel()
    child.on('close', (code) => {
      clearTimeout(timeout)
      if (code === 0) finish({ ok: true, exitCode: code })
      else finish({ ok: false, exitCode: code, formatStderr: true })
    })
    child.on('error', (err) => {
      clearTimeout(timeout)
      finish({ ok: false, exitCode: -1, stderrText: formatError(String(err)) })
    })
  })
}

// ---------------------------------------------------------------------------
// 输出指纹 + 负对照（negative control）
// ---------------------------------------------------------------------------

// 一次验证运行的输出指纹：exitCode + stdout + stderr。
//
// 为什么需要：裁定要绑定的是「一次可复现的运行」，而不是「我说测试过了」。
// 把输出哈希记进 last_verify，裁定时比对，就能发现「证据被换掉 / 命令不确定」。
export function computeOutputHash(exitCode, stdout, stderr) {
  try {
    const h = createHash('sha256')
    h.update(
      'exitCode=' +
        String(exitCode === undefined || exitCode === null ? -1 : exitCode),
    )
    h.update('\n')
    h.update(typeof stdout === 'string' ? stdout : '')
    h.update('\n')
    h.update(typeof stderr === 'string' ? stderr : '')
    return h.digest('hex')
  } catch {
    return ''
  }
}

// 用快照 manifest 还原「派发时（改动前）」的工作区状态。
//
// ---- 还原的口径：失败关闭 + 范围边界 + 事务记录 --------------------------
//
// 还原（把工作区恢复成派发时的状态）必须同时满足四条：
//   · **失败关闭**：任何一步删除/还原失败都被记账并如实报告；
//     不得吞错后继续、更不得对外宣称「已还原」——
//     半还原状态被当成「改动前态」去跑负对照，结论一律不成立；
//   · **范围边界**：只允许对任务卡登记项目（仓库根）内的路径执行还原，越界即拒；
//   · **只删普通文件**：目标是目录（含非空目录）或符号链接时拒绝，
//     不递归删除、不跟随符号链接去删别处内容；
//   · **事务记录**：每次动作与结果都写进 negative_control/<ts>/journal.json
//     （复用仓库既有的 journal 约定，不另造并行机制）。
//
// 边界判定、只删普通文件、失败记账、结果结构**只有一份实现**（restoreEntries），
// 四个调用点（manifest 还原 / 崩溃恢复 / 还原当前态 / 还原记录态）都调用它：
// 多份实现必然漂移 —— 写回分支一旦漏了符号链接防护，就会顺着符号链接把
// **仓库外**的文件改掉，而删除分支有；两份口径不一致 = 门禁有洞。

function isInsideRoot(root, target) {
  if (!root) return true
  const r = path.resolve(root)
  const t = path.resolve(target)
  if (r === t) return false
  const rel = path.relative(r, t)
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

// realpath（解析符号链接 / junction）；失败返回 null。
function realpathOrNull(p) {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return null
  }
}

// 两个路径是否指向同一个位置（win32 下大小写不敏感）。
function samePath(a, b) {
  if (!a || !b) return false
  return path.relative(path.resolve(a), path.resolve(b)) === ''
}

// 还原前的安全判定：**返回 null 表示可以执行**，否则返回拒绝原因。
//
// 三道闸（写回分支与删除分支**同一套**）：
//   ① 范围边界：目标必须落在任务卡登记项目（仓库根）内 —— 按 **realpath 解析后的
//      真实路径**判定（路径里只要有符号链接/junction，真实路径就会落到别处）；
//   ② 目标本身不能是符号链接：lstat 不跟随链接，删链接 ≠ 删链接指向的文件；
//   ③ 目标路径沿途的**父目录**不能是符号链接 / junction：否则写回会顺着链接
//      把仓库外（或别处）的文件改掉 —— 写回分支同样必须过这道闸。
function restoreGuard(root, target) {
  const abs = path.resolve(target)
  // 边界根是**必填**：缺了就无法判定「是否在登记项目范围内」。
  // 缺省放行 = fail-open（会把仓库外的文件改掉/删掉），所以缺根即拒绝。
  if (!root) {
    return {
      result: 'rejected',
      error: '缺少还原范围根（无法判定边界），拒绝还原',
    }
  }
  const rootAbs = path.resolve(root)
  if (!isInsideRoot(rootAbs, abs))
    return {
      result: 'out_of_scope',
      error: '路径不在任务卡登记的项目范围内，拒绝还原',
    }
  // 真实路径判定：仓库根解析后的真实位置 vs 目标解析后的真实位置
  const rootReal = realpathOrNull(rootAbs) || rootAbs
  const rel = path.relative(rootAbs, abs)
  const expected = path.join(rootReal, rel)
  // 真实路径解析只有一份（src/card.js 的 realTargetPath）：
  // 解析不出来就证明不了目标落在仓库内 —— 按保守口径拒绝。
  const actual = realTargetPath(abs)
  if (actual.error) {
    return {
      result: 'rejected',
      error:
        '目标路径无法解析真实路径（按保守口径拒绝）：' +
        actual.error,
    }
  }
  if (!samePath(expected, actual.path)) {
    return {
      result: 'rejected',
      error:
        '目标路径经过符号链接或 junction（真实路径 ' +
        actual.path +
        '），拒绝还原',
    }
  }
  // 目标本身：lstat（不跟随链接）
  let st = null
  try {
    st = fs.lstatSync(abs)
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      return {
        result: 'rejected',
        error: '目标路径无法读取：' + String((err && err.message) || err),
      }
    }
  }
  if (st && st.isSymbolicLink()) {
    return {
      result: 'rejected',
      error: '目标是符号链接，拒绝跟随链接还原',
    }
  }
  return null
}

// 还原条目：mode = 'delete'（删除普通文件）| 'write'（从备份写回）。
//
// options.root 是**必填**（边界根）：缺了时每一项都按「拒绝」记账，
// 返回 ok:false —— 绝不因为「没给根」就跳过边界判定（fail-open）。
//
// 导出理由：它是负对照还原的**唯一一份实现**，外部调用方（回归测试）需要
// 直接验证「缺根即拒绝」这个安全默认值。
export function restoreEntries(items, options = {}) {
  const root = options.root ? path.resolve(options.root) : null
  const actions = []
  const failures = []
  const record = (a) => {
    actions.push(a)
    if (typeof options.onAction === 'function') {
      try {
        options.onAction(a)
      } catch {
        /* 可吞：记账失败不覆盖原始动作结果 */
      }
    }
  }
  for (const item of items) {
    if (!item || typeof item.orig !== 'string' || !item.orig) continue
    const ts = new Date().toISOString()
    const orig = item.orig
    const mode = item.mode === 'write' ? 'write' : 'delete'
    // ① 边界与链接闸（两个分支同一套口径）
    const guard = restoreGuard(root, orig)
    if (guard) {
      const a = {
        ts,
        orig,
        action: mode,
        result: guard.result,
        error: guard.error,
      }
      record(a)
      failures.push(a)
      continue
    }
    if (mode === 'delete') {
      // ② 派发时该文件不存在 → 删除当前文件。
      let st = null
      try {
        st = fs.lstatSync(orig)
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          record({ ts, orig, action: 'delete', result: 'absent' })
          continue
        }
        const a = {
          ts,
          orig,
          action: 'delete',
          result: 'failed',
          error: String((err && err.message) || err),
        }
        record(a)
        failures.push(a)
        continue
      }
      // ③ 只删普通文件：目录 / 符号链接 / 其它一律失败关闭。
      //    lstat 不跟随符号链接 —— 不会顺着链接去删别处的内容。
      if (!st.isFile()) {
        const a = {
          ts,
          orig,
          action: 'delete',
          result: 'rejected',
          error: st.isDirectory()
            ? '目标是目录，拒绝递归删除'
            : '目标不是普通文件（可能是符号链接），拒绝删除',
        }
        record(a)
        failures.push(a)
        continue
      }
      try {
        fs.unlinkSync(orig)
        record({ ts, orig, action: 'delete', result: 'deleted' })
      } catch (err) {
        const a = {
          ts,
          orig,
          action: 'delete',
          result: 'failed',
          error: String((err && err.message) || err),
        }
        record(a)
        failures.push(a)
      }
      continue
    }
    // ④ 写回分支：从备份把内容写回原位。
    const source = item.source
    if (!source) {
      const a = {
        ts,
        orig,
        action: 'restore',
        result: 'failed',
        error: '缺少备份内容，无法还原',
      }
      record(a)
      failures.push(a)
      continue
    }
    try {
      fs.mkdirSync(path.dirname(orig), { recursive: true })
      fs.copyFileSync(source, orig)
      record({ ts, orig, action: 'restore', result: 'restored' })
    } catch (err) {
      const a = {
        ts,
        orig,
        action: 'restore',
        result: 'failed',
        error: String((err && err.message) || err),
      }
      record(a)
      failures.push(a)
    }
  }
  return { ok: failures.length === 0, actions, failures }
}

// 还原的边界根：优先取任务卡登记的项目目录，再取它的 git 仓库根；
// 都没有时用调用方给的 cwd。边界根取仓库根而不是项目子目录，
// 否则「cwd 是仓库子目录」的卡片会把 scope 里的文件误判成越界。
export function resolveRestoreRoot(sid, cwd) {
  let base = ''
  try {
    const st = loadState(sid)
    const project = st && st.card && st.card.env && st.card.env.project
    if (typeof project === 'string' && project.trim()) base = project
  } catch {
    /* 可吞：读不到卡片就用 cwd */
  }
  if (!base) base = cwd || process.cwd()
  let repo = ''
  try {
    const proc = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: base,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      shell: false,
    })
    if (proc.status === 0 && typeof proc.stdout === 'string')
      repo = proc.stdout.trim()
  } catch {
    /* 可吞：git 不可用：退回项目目录本身 */
  }
  return repo || path.resolve(base)
}

// 派发快照（manifest）→ 还原条目。
// created:true = 派发时该文件不存在 → 还原时删除它；
// 有 backup    = 派发时该文件存在   → 还原时把备份写回原位。
function manifestRestoreItems(entries) {
  const items = []
  for (const e of entries || []) {
    if (!e || !e.orig) continue
    if (e.created === true) {
      items.push({ orig: e.orig, mode: 'delete' })
      continue
    }
    if (e.backup) {
      items.push({ orig: e.orig, mode: 'write', source: e.backup })
    }
  }
  return items
}

// 还原「派发时（改动前）」的工作区状态。
// 边界判定 / 只删普通文件 / 失败记账 / 结果结构都在 restoreEntries 里（**唯一一份**）。
function restoreFromManifest(entries, options = {}) {
  return restoreEntries(manifestRestoreItems(entries), options)
}

// ---------------------------------------------------------------------------
// 负对照的状态工具：把「改动前态」「改动后态」显式化、可证明
// ---------------------------------------------------------------------------

// 文件内容摘要：存在→sha256 十六进制；不存在→"ABSENT"；无法读取→"UNKNOWN"
function digestOf(file) {
  if (!file) return 'ABSENT'
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return 'ABSENT'
    return 'UNKNOWN'
  }
}

// 状态指纹：一组 {文件路径: 摘要} → 稳定 sha256。
// 用途：证明「改动前」「改动后」确实是**两个可区分的状态**，而不是同一份内容跑两遍。
function fingerprintOfState(digests) {
  const lines = Object.keys(digests)
    .sort()
    .map((k) => k + '=' + digests[k])
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

// 比较「改动前」态与某个候选「改动后」态。
//   changed：内容确实不同的文件（= 本次改动留下的痕迹）
//   unknown：状态不可还原/不可读的文件（无法证明）
function diffStates(pre, post) {
  const changed = []
  const unknown = []
  for (const k of Object.keys(pre)) {
    const a = pre[k]
    const b = Object.prototype.hasOwnProperty.call(post, k)
      ? post[k]
      : 'UNKNOWN'
    if (a === 'UNKNOWN' || b === 'UNKNOWN') {
      unknown.push(k)
      continue
    }
    if (a !== b) changed.push(k)
  }
  for (const k of Object.keys(post)) {
    if (Object.prototype.hasOwnProperty.call(pre, k)) continue
    const b = post[k]
    if (b === 'UNKNOWN') {
      unknown.push(k)
      continue
    }
    if (b !== 'ABSENT') changed.push(k)
  }
  return { changed, unknown }
}

// 「改动后」态的**显式记录**文件。
//
// 为什么要单独一个文件：manifest.jsonl 的语义是「派发时的改动前快照」，
// restoreFromManifest() 完全依赖这个语义。把改动后态写进 manifest 会污染它，
// 导致「还原改动前」还原成「改动后」——负对照直接失效。
// 因此改动后态单独落在 backup/after_state.jsonl + backup/after_state_<ts>/ 目录。
function afterStateFile(sid) {
  return path.join(RUNS_DIR, sanitizeId(sid), 'backup', 'after_state.jsonl')
}

// 读取本会话最近一次记录的「改动后」态（按追加顺序，后写的覆盖先写的）
// 若传入 filterCardTs，则严格匹配 card_ts，排除无卡号或不同卡号的历史条目
function readAfterState(sid, filterCardTs = null) {
  const latest = new Map()
  try {
    const raw = fs.readFileSync(afterStateFile(sid), 'utf8')
    for (const line of raw.split('\n')) {
      const t = line.trim()
      if (!t) continue
      try {
        const e = JSON.parse(t)
        if (!e || !e.orig) continue
        if (filterCardTs !== null && filterCardTs !== undefined) {
          if (!e.card_ts || e.card_ts !== filterCardTs) continue
        }
        latest.set(e.orig, e)
      } catch {}
    }
  } catch {}
  return Array.from(latest.values())
}

// 追加记录「改动后」态（记录必须携带 card_ts）
function writeAfterState(sid, records, cardTs = null) {
  try {
    const file = afterStateFile(sid)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const recordsWithTs = records.map((r) => ({
      ...r,
      ...(cardTs && Number.isSafeInteger(cardTs) ? { card_ts: cardTs } : {}),
    }))
    const lines = recordsWithTs.map((r) => JSON.stringify(r)).join('\n') + '\n'
    fs.appendFileSync(file, lines, 'utf8')
  } catch (e) {
    try {
      process.stderr.write(
        `[flow-falsify] 记录改动后态失败: ${e && e.message ? e.message : e}\n`,
      )
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// 负对照的安全边界：崩溃恢复日志 + 还原结果可核验
// ---------------------------------------------------------------------------
//
// 背景（为什么需要这两个函数）：负对照的本质是**在真实工作区里临时把文件改回旧内容**，
// 跑一次验证，再把文件写回来。只靠 try/finally 只能保证「意图」，不能保证结果：
//   · 进程被强杀 / 断电 → finally 不执行 → 工作区停在「改动前」状态，
//     用户的改动看起来凭空消失（最坏情况：把已修好的验证脚本回滚成坏的）；
//   · finally 里某次 copyFileSync 失败（文件被占用、权限不足）→ 只写一行 stderr，
//     调用方拿到的仍是 ok:true，没人知道工作区已经不干净了。
// 现在补两条机械保证：
//   ① **进入前写日志**（negative_control/<ts>/journal.json）：记录每个文件的原位、
//      进入时备份、是否需要删除。下次调用负对照时先把残留日志里的状态恢复回去，
//      所以「上一次被中断」不会把脏状态带到下一次；
//   ② **还原后核对摘要**：逐文件比对内容哈希与「进入时」是否一致，结果写回返回值
//      （restore.ok / restore.mismatched），失败时明确告警而不是静默放过。

function negativeControlRoot(sid) {
  return path.join(RUNS_DIR, sanitizeId(sid), 'negative_control')
}

// 负对照失败证据的安全保留策略。
//
// 铁律与红线：
//   1. pending 与无 journal 的目录是崩溃恢复的唯一依据，绝不清理；
//   2. status === 'restore_failed' 的目录表示工作区存在尚未核验/恢复的失败证据，
//      finishedAt 仅表示单次负对照尝试结束，绝不代表还原失败已解决；
//   3. 在生产没有独立可信 resolved 证明前，对所有 restore_failed 证据保守零删除；
//   4. 正常成功恢复的目录由 recoverInterruptedNegativeControl 自行清理（!out.unresolved.length 时删除）。
export const NEGATIVE_CONTROL_KEEP_MAX = 3
export function pruneNegativeControlDirs(sid, keep = NEGATIVE_CONTROL_KEEP_MAX) {
  // 保守安全原则：不擅自删除任何未解决的 restore_failed 证据，返回 0 删除
  return { removed: 0, kept: 0 }
}

// 扫描并恢复被中断的负对照。返回 { dirs, files, unresolved, skipped }。
// 只处理「日志还标着 pending」且「card_ts 与当前要求一致」的目录：正常结束的目录在 finishJournal 里已被删除。
// 必须入口 loadState 确认真实 card 且权威 state.card_ts 有效；缺状态/unknown 直接拒绝；省略参数按当前卡过滤，绝不全历史。
/**
 * 只读扫描负对照事务状态：不执行写入或删除动作。
 * 审核要求：启动新一轮时只读检查旧事务，日志缺失、损坏或恢复未核验时应阻断；恢复作为单独操作。
 * 返回 { blocked: boolean, reason?: string, details?: any[] }
 */
export function inspectNegativeControlJournals(sid, targetCardTs) {
  if (!sid || sid === 'unknown') {
    return { blocked: false }
  }
  const root = negativeControlRoot(sid)
  let names = []
  try {
    names = fs.readdirSync(root)
  } catch {
    return { blocked: false }
  }

  for (const name of names) {
    const dir = path.join(root, name)
    try {
      const st = fs.lstatSync(dir)
      if (!st.isDirectory() || st.isSymbolicLink()) continue
    } catch {
      continue
    }

    const journalFile = path.join(dir, 'journal.json')
    let journal = null
    try {
      journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'))
    } catch (e) {
      // 存在负对照临时目录但 journal.json 缺失或损坏：无法确认工作区是否处于未核验中间状态，必须阻断
      return {
        blocked: true,
        reason: `检测到负对照历史事务目录 [${name}] 但还原日志 (journal.json) 缺失或损坏，无法确认工作区一致性，新一轮负对照已阻断。请检查修复或清理后重试。`,
        dir,
      }
    }

    // 仅针对当前卡号核验状态（旧卡日志保留，不跨卡阻塞）
    if (journal && journal.card_ts === targetCardTs) {
      // restoring / pending 都是「写删进行中或未核验」：一律视为未恢复。
      if (journal.status === 'pending' || journal.status === 'restoring') {
        return {
          blocked: true,
          reason: `检测到上一次负对照事务 [${name}] 处于未完成状态 (${journal.status})。为防止静默覆写或破坏工作区，新一轮负对照已阻断。请先显式确认并调用恢复操作后，再重新开始负对照；恢复材料已原地保留。`,
          dir,
          status: journal.status,
        }
      }
      if (journal.status === 'restore_failed' || (Array.isArray(journal.unresolved) && journal.unresolved.length > 0)) {
        const detail = (journal.unresolved || []).join('；') || '未解决项'
        return {
          blocked: true,
          reason: `检测到历史负对照还原失败证据 [${name}]（存在未解决文件：${detail}）。恢复未完成，新一轮负对照已阻断。请先排除写保护或文件占用后再次调用恢复。`,
          dir,
          status: journal.status,
          unresolved: journal.unresolved,
        }
      }
    }
  }

  return { blocked: false }
}

export function recoverInterruptedNegativeControl(sid, ...args) {
  if (!sid || sid === 'unknown') {
    return { dirs: 0, files: 0, unresolved: [], skipped: [] }
  }

  let stateCardTs = null
  let hasValidCard = false
  try {
    const st = loadState(sid)
    if (st && st.card && typeof st.card_ts === 'number' && Number.isSafeInteger(st.card_ts) && st.card_ts > 0) {
      stateCardTs = st.card_ts
      hasValidCard = true
    }
  } catch {}

  let targetCardTs = null
  if (args.length > 0) {
    const explicit = args[0]
    if (explicit === null || explicit === undefined || !Number.isSafeInteger(explicit) || explicit <= 0) {
      return { dirs: 0, files: 0, unresolved: [], skipped: [] }
    }
    if (!hasValidCard || explicit !== stateCardTs) {
      return { dirs: 0, files: 0, unresolved: [], skipped: [] }
    }
    targetCardTs = explicit
  } else {
    if (!hasValidCard) {
      return { dirs: 0, files: 0, unresolved: [], skipped: [] }
    }
    targetCardTs = stateCardTs
  }

  const root = negativeControlRoot(sid)
  const out = { dirs: 0, files: 0, unresolved: [], skipped: [] }
  let names = []
  try {
    names = fs.readdirSync(root)
  } catch {
    return out
  }
  for (const name of names) {
    const dir = path.join(root, name)
    const journalFile = path.join(dir, 'journal.json')
    let journal = null
    try {
      journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'))
    } catch {
      continue
    } // 没有日志（或坏了）：不是本机制写的目录，不碰

    // 严格按 card_ts 隔离：先做身份过滤，运行 B 任务不得自动恢复 A 任务或无卡号的旧日志，且不删除旧证据
    if (!journal || !journal.card_ts || journal.card_ts !== targetCardTs) {
      out.skipped.push({ dir, reason: 'card_ts_mismatch', journal_card_ts: journal?.card_ts })
      continue
    }

    if (journal.status === 'restored') {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {}
      continue
    }

    out.dirs++
    // 还原边界：只允许恢复任务卡登记项目（仓库根）内的路径。
    const restoreBoundary = resolveRestoreRoot(sid, journal.cwd)
    // 还原条目 → 交给**唯一一份**的还原实现（边界判定 / 只删普通文件 / 失败记账）。
    const items = []
    for (const e of Array.isArray(journal.saved) ? journal.saved : []) {
      if (!e || typeof e.orig !== 'string') continue
      // 旧恢复记录重新校验：凭据存储 / 父目录链接 / 越界一律不复用，按未恢复记。
      const journalProbe = inspectBackupTarget(e.orig, restoreBoundary)
      if (!journalProbe.ok) {
        out.unresolved.push(e.orig)
        continue
      }
      if (e.existed === true && e.savedPath) {
        // 缺摘要就停止自动写回：无法证明内容一致时必须人工处理，不能猜。
        if (!e.sha) {
          out.unresolved.push(e.orig)
          continue
        }
        if (!isSessionBackupPath(sid, e.savedPath, e.sha)) {
          out.unresolved.push(e.orig)
          continue
        }
        items.push({ orig: e.orig, mode: 'write', source: e.savedPath })
        continue
      }
      if (e.existed !== true) {
        // 进入时不存在 → 现在应该不存在（只删普通文件）。
        items.push({ orig: e.orig, mode: 'delete' })
        continue
      }
      // 进入时有文件但备份丢了：无法还原，如实记账
      out.unresolved.push(e.orig)
    }
    const rec = restoreEntries(items, { root: restoreBoundary })
    for (const a of rec.actions) {
      if (
        a.result === 'restored' ||
        a.result === 'deleted' ||
        a.result === 'absent'
      ) {
        // 逐项比对期望摘要：不可读或不符都按未恢复记，保留日志与备份并阻断后续负对照。
        const expected = (Array.isArray(journal.saved) ? journal.saved : []).find(
          (x) => x && x.orig === a.orig,
        )
        let readable = true
        let matched = true
        if (a.result === 'restored') {
          const wantSha = expected && typeof expected.sha === 'string' ? expected.sha : null
          let got = 'UNKNOWN'
          try {
            got = fs.existsSync(a.orig) ? digestOf(a.orig) : 'ABSENT'
          } catch {
            got = 'UNKNOWN'
          }
          if (got === 'UNKNOWN' || got === 'ABSENT') readable = false
          else if (wantSha && got !== wantSha) matched = false
        }
        if (!readable || !matched) {
          out.unresolved.push(a.orig)
          continue
        }
        out.files++
        continue
      }
      out.unresolved.push(a.orig)
      try {
        process.stderr.write(
          `[flow-falsify] 恢复中断的负对照失败 ${a.orig}: ${a.error || a.result}\n`,
        )
      } catch {}
    }
    try {
      fs.writeFileSync(
        journalFile,
        JSON.stringify(
          {
            ...journal,
            status: out.unresolved.length ? 'restore_failed' : 'restored',
            unresolved: out.unresolved,
            recoveredAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        'utf8',
      )
      // 有未解决的条目 → **保留目录**（证据不删），让下一次还能接着恢复。
      if (!out.unresolved.length) fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
  // 失败证据只留最近 N 份：避免还原失败目录无界堆积（实测曾达 9 个 / 28MB）。
  try {
    pruneNegativeControlDirs(sid)
  } catch {
    /* 可吞：清理失败不影响恢复主流程 */
  }
  return out
}

// 还原后核对：逐文件比对内容摘要与「进入负对照时」是否一致。
// UNKNOWN（读不到）不算失配 —— 无法证明 ≠ 证明坏了，如实归到 unreadable。
function verifyRestoredState(saved, expectedDigests) {
  let checked = 0
  const mismatched = []
  const unreadable = []
  for (const s of saved) {
    if (!s || typeof s.orig !== 'string') continue
    const want = Object.prototype.hasOwnProperty.call(expectedDigests, s.orig)
      ? expectedDigests[s.orig]
      : null
    if (want === null) continue
    checked++
    let got
    try {
      got = fs.existsSync(s.orig) ? digestOf(s.orig) : 'ABSENT'
    } catch {
      got = 'UNKNOWN'
    }
    if (got === 'UNKNOWN' || want === 'UNKNOWN') {
      unreadable.push(s.orig)
      continue
    }
    if (got !== want) mismatched.push(s.orig)
  }
  // 摘要缺失/不可读不能算「通过」：无法证明已恢复就是未恢复。
  return { ok: mismatched.length === 0 && unreadable.length === 0, checked, mismatched, unreadable }
}

// 负对照：证明 verify.cmd 真的在测「本次改动」。
//
// 层次：这是「证据门禁」的执行侧 —— 不是让 LLM 声称「我试图证伪但没成功」，
// 而是让 harness 真的把工作区还原到改动前，跑同一命令，看它是否失败。
// 一个改动前就退 0 的测试是**空测试**，不构成任何证据（`|| true` / `echo ok` 就是这么漏过去的）。
//
// 判定依据（本次修复的核心 —— 去掉隐含前提）：
//   before 与 after 必须是**两个可区分的状态**，否则「前失败/后通过」就没有归因意义。
//   本实现把两态都显式构造出来，并逐文件比对内容摘要：
//     · 改动前态 = 派发快照 manifest 的备份（restoreFromManifest）；
//     · 改动后态 = ①当前工作区（显式捕获后再显式还原），
//                  ②本会话上次负对照**显式记录**下来的改动后态（backup/after_state.jsonl）；
//       当①与改动前态逐字节一致（=工作区里根本没有改动后状态，例如主 Agent 手工改动后
//       未走标准派发窗口、或改动被回退）时，才启用②作为改动后态；
//       两者都没有可用时，如实标注「前后是同一状态」，并按保守口径判负对照，
//       绝不把「同一状态跑两遍」当成 meaningful。
//   改动后态在每次负对照后被显式落盘记录（after_state.jsonl + after_state_<ts>/），
//   于是「改动后应有的状态」不再依赖「调用时工作区恰好已经是改动后」这个隐含前提。
//
// 安全：先把进入时的 scope 文件备份到临时目录，finally 里一定还原成进入时的样子；
// 即使 verify 命令本身改动文件，也不会把工作区留在改动前状态。
//
// 局限（如实说明）：快照只覆盖卡片 scope 内的文件。如果 verify.cmd 依赖 scope 外的
// 文件、而执行者又改了它们，「改动前」状态只是近似。此时负对照结论仅供参考。
export async function runNegativeControl(sid, cmd, cwd, options = {}) {
  validateVerifyOptions(options)
  if (!sid || sid === 'unknown') {
    return {
      ok: false,
      error: formatError('拒绝在 unknown 会话执行负对照（防止跨会话备份与还原串扰），请提供明确的 sessionId。'),
    }
  }

  // 负对照必须严格与当前任务卡绑定：
  // 1. 若显式提供 options.cardTs（使用 Object.hasOwn 区分未提供 vs 显式提供无效），显式无效（null/undefined/非正安全整数）写前直接拒绝；
  // 2. 必须要求服务端 loadState 存在有效真实 card，且 state.card_ts 必须为正安全整数；
  // 3. 若显式 cardTs 与状态中 state.card_ts 冲突，立即拒绝（防止拿 A 快照去 B 状态还原）。
  let activeCardTs = null
  let stateCardTs = null
  let stateDispatchCount = 0
  let hasValidCard = false
  let validCardObj = null
  try {
    const st = loadState(sid)
    stateDispatchCount = Number(st && st.dispatch_count) || 0
    if (st && st.card && typeof st.card_ts === 'number' && Number.isSafeInteger(st.card_ts) && st.card_ts > 0) {
      stateCardTs = st.card_ts
      hasValidCard = true
      validCardObj = st.card
    }
  } catch {}

  const hasExplicitCardTs = options && Object.hasOwn(options, 'cardTs')
  if (hasExplicitCardTs) {
    if (typeof options.cardTs === 'number' && Number.isSafeInteger(options.cardTs) && options.cardTs > 0) {
      if (!hasValidCard || options.cardTs !== stateCardTs) {
        return {
          ok: false,
          error: formatError(
            hasValidCard
              ? `传入的负对照卡号（cardTs=${options.cardTs}）与当前会话状态卡号（card_ts=${stateCardTs}）不一致，拒绝执行`
              : `会话状态中无有效任务卡或 state.card_ts 不可用，无法使用指定的卡号（cardTs=${options.cardTs}）执行负对照`,
          ),
        }
      }
      activeCardTs = options.cardTs
    } else {
      return {
        ok: false,
        error: formatError('显式传入的负对照卡号无效（cardTs 必须是正安全整数），拒绝执行'),
      }
    }
  } else {
    if (!hasValidCard) {
      return {
        ok: false,
        error: formatError('当前会话缺少有效任务卡或状态卡号（state.card_ts 为空），无法做负对照（请先 flow_dispatch）'),
      }
    }
    activeCardTs = stateCardTs
  }

  // 必须严格根据当前任务卡筛选快照，缺/非法卡号或无匹配快照必须拒绝，缺 card_ts 旧历史绝不混入
  const entries = readManifest(sid, activeCardTs)
  if (!entries.length) {
    const otherCardTs = readManifest(sid)
      .map((e) => Number(e && e.card_ts))
      .filter((ts) => Number.isSafeInteger(ts) && ts > 0 && ts !== activeCardTs)
    const latestOtherTs = otherCardTs.length ? Math.max(...otherCardTs) : null
    const cardTargets = hasValidCard && validCardObj
      ? [...(validCardObj.scope || []), ...(validCardObj.new_files || [])]
      : []
    let missingMsg
    if (latestOtherTs) {
      missingMsg = `当前任务卡在派发后有更新（当前 card_ts=${activeCardTs}）：未找到当前任务卡匹配的派发快照（已有派发快照属于旧卡 card_ts=${latestOtherTs}），旧派发快照不能复用作负对照；请对当前任务卡重新 flow_dispatch 后再 flow_falsify`
    } else if (hasValidCard && stateDispatchCount > 0) {
      // 已派发但当前卡没有可还原的清单条目：空 scope/new_files，或目标全部被安全策略排除。
      // 此时再提示“请先 flow_dispatch”会让 Agent 原地重派循环；直接指出真实缺口与修法。
      const detail = cardTargets.length === 0
        ? 'scope 与 new_files 均为空，没有授权任何可还原文件'
        : '目标文件全部因宿主配置/凭据保护被排除，没有可还原的备份'
      missingMsg = `当前任务卡（card_ts=${activeCardTs}）已派发但派发快照为空（${detail}），没有可还原的派发快照，无法做负对照；重复 flow_dispatch 不会产生可还原快照。请调整当前卡 scope（补充实际修改文件，或移除无法安全备份的文件）后重新提交卡片并派发，再做负对照。`
    } else {
      missingMsg = `未找到当前任务卡（card_ts=${activeCardTs}）的派发快照，无法做负对照（请先 flow_dispatch）`
    }
    return {
      ok: false,
      error: formatError(missingMsg),
    }
  }

  // 严格快照完整性检查：运行负对照前检查当前有效 card.scope + new_files 与同 card_ts 快照的规范路径集合完全一致。
  // 处理 # 符号级 AST Scope，使用与卡片层相同的平台感知 pathKey；基准目录按权威 validCardObj.env.project / resolveRestoreRoot 解析（与 snapshotFiles / gate 派发基准一致），不以外部 cwd 更换授权集合；遗漏或多余都写前拒绝，绝不读取旧卡补齐。
  if (hasValidCard && validCardObj) {
    const rawTargets = [...(validCardObj.scope || []), ...(validCardObj.new_files || [])]
    const cardBaseDir = (validCardObj.env && typeof validCardObj.env.project === 'string' && validCardObj.env.project.trim())
      ? validCardObj.env.project.trim()
      : resolveRestoreRoot(sid, cwd)
    const requiredKeys = new Set(
      rawTargets.map((p) => {
        if (typeof p !== 'string') return ''
        const base = p.split('#')[0].trim()
        const abs = path.isAbsolute(base) ? base : path.resolve(cardBaseDir, base)
        const real = realTargetPath(abs)
        if (real.error) throw new Error('无法规范化当前卡快照目标：' + real.error)
        return pathKey(real.path)
      }).filter(Boolean),
    )
    const entryKeys = new Set(
      entries.map((e) => {
        if (!e || typeof e.orig !== 'string') return ''
        const real = realTargetPath(path.resolve(e.orig))
        if (real.error) throw new Error('无法规范化已记录快照目标：' + real.error)
        return pathKey(real.path)
      }).filter(Boolean),
    )

    let missingCount = 0
    for (const reqKey of requiredKeys) {
      if (!entryKeys.has(reqKey)) missingCount++
    }
    let extraCount = 0
    for (const entKey of entryKeys) {
      if (!requiredKeys.has(entKey)) extraCount++
    }

    if (missingCount > 0 || extraCount > 0) {
      return {
        ok: false,
        error: formatError(
          `当前任务卡（card_ts=${activeCardTs}）的派发快照不完整或不匹配（缺失 ${missingCount} 项，多余 ${extraCount} 项）。` +
            '在追加范围（appendScope）或修改卡片范围后，必须在继续修改之前重新领取名额并执行 flow_dispatch 取得完整基线，方可执行负对照。',
        ),
      }
    }
  }
  // 审核要求：旧负对照恢复作为独立操作；启动新一轮时只读检查旧事务，日志缺失、损坏或恢复未核验时应阻断，绝不在新一轮自动写删。
  const inspection = inspectNegativeControlJournals(sid, activeCardTs)
  if (inspection.blocked) {
    return {
      ok: false,
      error: formatError(inspection.reason),
      inspection,
    }
  }

  // CF-01：派发快照包含被排除/无法安全备份的文件时，先明确拒绝负对照，
  // 避免误报成「没有快照」或让用户盲目重派（重新派发仍会再次排除同一文件）。
  // 提示只给可读类别与文件名（不给文件内容，也不泄露完整路径/匹配片段）；规则本身不变。
  const excludedSnapshotEntries = entries.filter((e) => e && e.excluded)
  if (excludedSnapshotEntries.length > 0) {
    const detail = excludedSnapshotEntries
      .slice(0, 5)
      .map((e) => `${excludedReasonLabel(e.excluded)}：${path.basename(e.orig || '') || '(未知文件)'}`)
      .join('、')
    const more = excludedSnapshotEntries.length > 5 ? ` 等 ${excludedSnapshotEntries.length} 个文件` : ''
    return {
      ok: false,
      error: formatError(
        `当前任务卡派发快照基线未通过全量安全核验，负对照拒绝执行：目标已被排除（${detail}${more}）。` +
          '请将这些无法安全备份的文件移出 scope 后重新提交卡片并派发，再做负对照。',
      ),
      snapshot_excluded: excludedSnapshotEntries.map((e) => ({
        path: e.orig,
        reason: String(e.excluded),
        file: path.basename(e.orig || ''),
        category: excludedReasonLabel(e.excluded),
      })),
    }
  }

  // 严格核验派发基线摘要：所有条目（无论是否存在）的派发备份/ABSENT 状态必须完备，且逐项与 manifest 中的 SHA-256 强比对
  for (const e of entries) {
    if (!e || !e.orig) continue
    // 密钥材料没有副本，属于预期的“已排除”：不参与备份核验，也不得伪造摘要。
    if (e.excluded) continue
    if (e.created !== true) {
      if (!e.backup) {
        return {
          ok: false,
          error: formatError(`当前任务卡派发快照中目标 [${e.orig}] 的备份文件路径缺失，无法安全还原改动前状态，负对照拒绝执行。`),
        }
      }
      const currentDigest = digestOf(e.backup)
      if (currentDigest === 'UNKNOWN') {
        return {
          ok: false,
          error: formatError(`当前任务卡派发快照中目标 [${e.orig}] 的备份文件 [${e.backup}] 无法读取，负对照拒绝执行。`),
        }
      }
      if (!hasValidBackupSha(e)) {
        return {
          ok: false,
          error: formatError(`当前任务卡派发快照中目标 [${e.orig}] 的备份记录缺少或含非法 SHA-256 摘要，无法核验派发基线，负对照拒绝执行。`),
        }
      }
      if (currentDigest !== e.sha) {
        return {
          ok: false,
          error: formatError(`当前任务卡派发快照中目标 [${e.orig}] 的备份文件摘要不匹配 (实际=${currentDigest}, 记录=${e.sha})，基线已损坏，负对照拒绝执行。`),
        }
      }
    }
  }

  const tmpDir = path.join(negativeControlRoot(sid), String(Date.now()))
  try {
    fs.mkdirSync(tmpDir, { recursive: true })
  } catch (e) {
    return {
      ok: false,
      error: formatError(
        '无法创建负对照临时目录：' + (e && e.message ? e.message : e),
      ),
    }
  }

  // ---- 状态 A：改动前态（派发时的快照，来自 manifest 备份） ----
  const preDigests = {}
  const excludedSecret = []
  for (const e of entries) {
    if (!e || !e.orig) continue
    // 密钥材料未做副本，也就不参与“改动前态”的摘要比对。
    if (e.excluded) { excludedSecret.push(e.orig); continue }
    if (e.created === true) preDigests[e.orig] = 'ABSENT'
    else if (e.backup) preDigests[e.orig] = digestOf(e.backup)
    else preDigests[e.orig] = 'UNKNOWN' // 备份缺失 → 改动前态无法完整还原
  }

  // ---- 状态 B：改动后候选① —— 当前工作区（显式捕获，之后显式还原） ----
  const saved = []
  const backupFailures = []
  const falsifyRoot = resolveRestoreRoot(sid, cwd)
  for (const e of entries) {
    if (!e || !e.orig) continue
    // 密钥材料：进入负对照前也不做原样副本（市场准入硬要求）。
    if (e.excluded) continue
    const orig = e.orig
    // 统一读取前校验：凭据存储 / 父目录链接 / 越界 / 非普通文件，一律不复制。
    const probe = inspectBackupTarget(orig, falsifyRoot)
    if (!probe.ok) {
      excludedSecret.push(orig)
      continue
    }
    let existed = false
    let isDir = false
    let isSymlink = false
    try {
      const st = fs.lstatSync(orig)
      existed = true
      isDir = st.isDirectory()
      isSymlink = st.isSymbolicLink()
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
        existed = false
      } else {
        backupFailures.push({ orig, error: `检查文件状态失败: ${e && e.message ? e.message : e}` })
        continue
      }
    }

    if (existed && isSymlink) {
      backupFailures.push({ orig, error: '目标路径是符号链接或 junction，为防止破坏外部文件，负对照拒绝执行' })
      continue
    }

    if (existed && isDir) {
      backupFailures.push({ orig, error: '目标路径是目录而非普通文件，负对照拒绝执行' })
      continue
    }

    let savedPath = null
    if (existed) {
      try {
        const buf = fs.readFileSync(probe.realPath)
        // 审核要求：不要仅凭路径和文件类型认定无凭据；含密钥内容不得原样落盘，也不得进入负对照写删流程
        if (hasSecretContent(buf)) {
          excludedSecret.push(orig)
          continue
        }
        savedPath = path.join(tmpDir, `${saved.length}_${path.basename(orig)}`)
        fs.writeFileSync(savedPath, buf, { flag: 'wx' })
        // 强核验：备份文件必须可读且 SHA-256 摘要与原工作区文件严格一致
        const origDigest = digestOf(orig)
        const savedDigest = digestOf(savedPath)
        if (origDigest === 'UNKNOWN' || savedDigest === 'UNKNOWN' || origDigest !== savedDigest) {
          backupFailures.push({ orig, error: `备份摘要核验不一致 (原文件=${origDigest}, 备份=${savedDigest})` })
          continue
        }
      } catch (err) {
        backupFailures.push({ orig, error: `备份当前文件失败: ${err && err.message ? err.message : err}` })
        continue
      }
    }
    const currentSha = savedPath ? digestOf(savedPath) : null
    saved.push({ orig, savedPath, existed, isDir: false, sha: currentSha })
  }

  if (backupFailures.length > 0) {
    const detail = backupFailures.map((f) => `${f.orig}（${f.error}）`).join('；')
    return {
      ok: false,
      error: formatError(`负对照前置备份核验失败，已立即中止且未改动工作区：${detail}`),
      backup_failures: backupFailures,
    }
  }

  const currentDigests = {}
  for (const s of saved) {
    if (!s.existed) currentDigests[s.orig] = 'ABSENT'
    else if (s.savedPath) currentDigests[s.orig] = digestOf(s.savedPath)
    else currentDigests[s.orig] = 'UNKNOWN'
  }
  // ---- 状态 C：改动后候选② —— 本会话显式记录过的改动后态（按 activeCardTs 精确过滤） ----
  const recorded = readAfterState(sid, activeCardTs)
  const recordedMap = new Map()
  const recordedDigests = {}
  for (const r of recorded) {
    if (!r || !r.orig) continue
    recordedMap.set(r.orig, r)
    recordedDigests[r.orig] = r.absent === true ? 'ABSENT' : digestOf(r.backup)
  }
  // 只有当记录覆盖了本次快照的全部文件时，才敢把它当作完整的「改动后态」
  const recordedCoversAll = entries.every(
    (e) => e && e.orig && recordedMap.has(e.orig),
  )

  // ---- 选定改动后态：优先当前工作区；当前工作区与改动前态完全一致时，退回显式记录 ----
  const curDiff = diffStates(preDigests, currentDigests)
  const recDiff = diffStates(preDigests, recordedDigests)
  let afterSource = 'workspace'
  let afterDigests = currentDigests
  let changedFiles = curDiff.changed
  let unknownFiles = curDiff.unknown
  if (
    curDiff.changed.length === 0 &&
    recordedCoversAll &&
    recDiff.changed.length > 0
  ) {
    afterSource = 'recorded'
    afterDigests = recordedDigests
    changedFiles = recDiff.changed
    unknownFiles = recDiff.unknown
  }

  // 还原「改动后」状态（无论后续发生什么）
  // 失败必须被记账并如实返回（不再 catch{} 吞掉后继续宣称还原成功）。
  const restoreCurrent = () => {
    const failures = []
    // 还原条目 → 交给**唯一一份**的还原实现（与删除分支同一套边界与链接闸）。
    const items = []
    for (const s of saved) {
      if (s.existed && s.savedPath) {
        // 来源必须是本会话负对照目录里的普通文件，否则拒绝写回。
        const diag = []
        if (!isSessionBackupPath(sid, s.savedPath, s.sha || null, diag)) {
          failures.push({ orig: s.orig, error: `备份来源不在本会话备份目录内或摘要不匹配，拒绝写回（${diag.join('；') || '摘要不匹配'}）` })
          continue
        }
        items.push({ orig: s.orig, mode: 'write', source: s.savedPath })
        continue
      }
      if (!s.existed) {
        // 当前状态里该文件不存在（executor 删了它）→ 保持删除
        items.push({ orig: s.orig, mode: 'delete' })
        continue
      }
      // 进入时存在但备份没抓到：无法还原，如实记账（不静默跳过）
      failures.push({ orig: s.orig, error: '缺少进入负对照时的备份，无法还原' })
    }
    const rec = restoreEntries(items, { root: restoreRoot })
    for (const f of rec.failures) {
      failures.push({ orig: f.orig, error: f.error || f.result })
      try {
        process.stderr.write(
          `[flow-falsify] 还原当前文件失败 ${f.orig}: ${f.error || f.result}` + String.fromCharCode(10),
        )
      } catch {}
    }
    return failures
  }

  // 还原「显式记录的改动后态」：只允许恢复本次 entries 授权范围内的路径
  const restoreRecorded = () => {
    // 与还原当前态走**同一份**实现（边界判定 / 只删普通文件 / 失败记账）。
    const authorizedOrigs = new Set(entries.map((e) => e && e.orig).filter(Boolean))
    const items = []
    for (const r of recorded) {
      if (!r || !r.orig) continue
      if (!authorizedOrigs.has(r.orig)) continue
      if (r.absent === true) {
        items.push({ orig: r.orig, mode: 'delete' })
        continue
      }
      if (r.backup) {
        items.push({ orig: r.orig, mode: 'write', source: r.backup })
      }
    }
    const rec = restoreEntries(items, { root: restoreRoot })
    const failures = rec.failures.map((f) => ({
      orig: f.orig,
      error: f.error || f.result,
    }))
    for (const f of failures) {
      try {
        process.stderr.write(
          `[flow-falsify] 还原记录的改动后态失败 ${f.orig}: ${f.error}` + String.fromCharCode(10),
        )
      } catch {}
    }
    return failures
  }

  // ---- 进入「会改动工作区」的临界区之前，先把还原所需信息落盘 ----
  // 这一步是崩溃恢复的唯一依据：进程被强杀时，下次调用靠它把工作区还原回去。
  const journalFile = path.join(tmpDir, 'journal.json')
  // 还原事务记录：每次动作与结果都追加到这里（复用仓库既有的 journal 约定）。
  const restoreLog = []
  const writeJournal = (status, extra) => {
    try {
      fs.writeFileSync(
        journalFile,
        JSON.stringify(
          {
            sid,
            card_ts: activeCardTs,
            ts: new Date().toISOString(),
            cwd: cwd || null,
            status,
            saved: saved.map((x) => ({
              orig: x.orig,
              savedPath: x.savedPath,
              existed: x.existed,
              // 期望摘要：中断恢复后要逐项比对，证明真的回到了「改动后态」。
              sha: x.savedPath ? digestOf(x.savedPath) : null,
            })),
            restore_log: restoreLog,
            ...(extra || {}),
          },
          null,
          2,
        ),
        'utf8',
      )
      return true
    } catch (e) {
      try {
        process.stderr.write(
          `[flow-falsify] 写还原日志失败: ${e && e.message ? e.message : e}\n`,
        )
      } catch {}
      return false
    }
  }
  // 事务记录写不下去 = 无法保证崩溃可恢复 → 失败关闭，不许静默继续。
  if (!writeJournal('pending'))
    return {
      ok: false,
      error: formatError(
        '无法写入负对照还原日志（journal.json），为保证崩溃可恢复，本次负对照拒绝执行。',
      ),
    }

  // ---- 把选定的「改动后态」显式落盘记录（让下次负对照能按记录还原，而不是靠隐含前提） ----
  try {
    const afterDir = path.join(
      RUNS_DIR,
      sanitizeId(sid),
      'backup',
      'after_state_' + Date.now(),
    )
    fs.mkdirSync(afterDir, { recursive: true })
    const ts = new Date().toISOString()
    const records = []
    for (const s of saved) {
      let backup = null
      let absent = false
      if (afterSource === 'recorded') {
        const r = recordedMap.get(s.orig)
        if (r) {
          absent = r.absent === true
          backup = r.absent === true ? null : r.backup
        }
      } else if (!s.existed) {
        absent = true
      } else if (s.savedPath) {
        backup = path.join(
          afterDir,
          `${records.length}_${path.basename(s.orig)}`,
        )
        fs.copyFileSync(s.savedPath, backup)
      }
      records.push({ ts, orig: s.orig, backup, absent })
    }
    writeAfterState(sid, records, activeCardTs)
  } catch (e) {
    try {
      process.stderr.write(
        `[flow-falsify] 快照改动后态失败: ${e && e.message ? e.message : e}\n`,
      )
    } catch {}
  }

  let before = null
  let after = null
  let restoreReport = { ok: true, checked: 0, mismatched: [], unreadable: [] }
  let preRestore = null
  let restoreFailure = null
  // 还原边界：只允许动任务卡登记项目（仓库根）内的路径。
  const restoreRoot = resolveRestoreRoot(sid, cwd)
  try {
    // 1. 还原「改动前」（派发快照）—— 必须失败
    //    失败关闭：还原失败就如实报告，**不拿半还原状态去跑对照**。
    preRestore = restoreFromManifest(entries, {
      root: restoreRoot,
      onAction: (a) => {
        restoreLog.push(a)
        writeJournal('restoring', { restore_log: restoreLog })
      },
    })
    if (!preRestore.ok) {
      const detail = preRestore.failures
        .map((f) => f.orig + '（' + (f.error || f.result) + '）')
        .join('；')
      restoreFailure = new Error(
        '还原改动前态失败：' + detail + '。工作区未回到派发时的状态，' +
          '负对照结论不可信，本次负对照失败关闭。',
      )
      throw restoreFailure
    }
    before = await runVerifyCommand(cmd, cwd, options)
    // 2. 显式还原「改动后」态再跑第二次 —— 必须通过
    //    还原失败同样失败关闭：拿不到「改动后态」就跑第二次对照 = 结论不可信。
    const afterFailures =
      afterSource === 'recorded' ? restoreRecorded() : restoreCurrent()
    if (afterFailures && afterFailures.length) {
      restoreFailure = new Error(
        '还原改动后态失败：' +
          afterFailures
            .map((f) => f.orig + '（' + (f.error || '未知错误') + '）')
            .join('；'),
      )
      throw restoreFailure
    }
    after = await runVerifyCommand(cmd, cwd, options)
  } catch (err) {
    if (!restoreFailure) restoreFailure = err
    try {
      process.stderr.write(
        `[flow-falsify] 负对照中止: ${(err && err.message) || err}\n`,
      )
    } catch {
      /* 可吞：stderr 不可写时无第二条上报通道，原始错误已在返回值里 */
    }
  } finally {
    // 无论如何都把工作区还原成进入负对照时的样子。
    // 还原后必须**核对摘要**：只靠 try/finally 是意图保证，
    // 一次失败的文件写回会让用户改动静默消失，而调用方还以为一切正常。
    const finalFailures = restoreCurrent()
    restoreReport = verifyRestoredState(saved, currentDigests)
    if (finalFailures && finalFailures.length) {
      restoreReport.errors = finalFailures
      // 还原动作失败 = 工作区没能回到进入负对照时的状态：
      // restore.ok 必须置 false（否则调用方会以为还原干净了）。
      restoreReport.ok = false
    }
    // 最终 journal 写盘失败必须**如实报告**（不得静默忽略）：
    // journal.json 是崩溃恢复的唯一依据，写不下去 = 下次调用救不回工作区。
    const journalWritten = writeJournal(
      restoreReport.ok && !(preRestore && !preRestore.ok)
        ? 'restored'
        : 'restore_failed',
      {
        restore: restoreReport,
        restore_log: restoreLog,
        pre_restore: preRestore
          ? { ok: preRestore.ok, failures: preRestore.failures }
          : null,
        finishedAt: new Date().toISOString(),
      },
    )
    if (!journalWritten) {
      restoreReport.ok = false
      restoreReport.journal_write_failed = true
      restoreReport.journal_error = '最终还原日志（journal.json）写入失败'
      try {
        process.stderr.write(
          '[flow-falsify] ⚠️ 最终还原日志写入失败：崩溃恢复依据缺失，工作区状态无法核验\n',
        )
      } catch {
        /* 可吞：stderr 不可写时无第二条上报通道，还原报告已随返回值返回 */
      }
    }
    if (!restoreReport.ok) {
      try {
        process.stderr.write(
          '[flow-falsify] ⚠️ 工作区还原不完整，以下文件与进入负对照前不一致：' +
            restoreReport.mismatched.join(', ') +
            '（备份保留在 ' +
            tmpDir +
            '，下次调用 flow_falsify 会先尝试恢复）\n',
        )
      } catch {
        /* 可吞：stderr 不可写时无第二条上报通道，还原报告已随返回值返回 */
      }
    }
  }

  // 失败关闭：还原失败 → 如实报告失败，绝不宣称「已还原」。
  if (restoreFailure) {
    return {
      ok: false,
      verdict: 'restore_failed',
      error: formatError(
        '负对照失败（还原失败关闭）：' + (restoreFailure.message || restoreFailure),
      ),
      reason:
        '还原改动前态失败，负对照未执行 —— 工作区未回到派发时的状态，' +
        '不能拿它当「改动前态」跑对照。',
      restore: {
        ok: false,
        checked: restoreReport.checked,
        mismatched: restoreReport.mismatched,
        unreadable: restoreReport.unreadable,
        failures: preRestore ? preRestore.failures : [],
      },
      pre_restore: preRestore
        ? { ok: preRestore.ok, failures: preRestore.failures }
        : null,
      recovered: { dirs: 0, files: 0, unresolved: [] },
    }
  }

  // 最终 journal 写盘失败 → 失败关闭：崩溃恢复依据缺失，结论不可信。
  if (restoreReport.journal_write_failed) {
    return {
      ok: false,
      verdict: 'restore_failed',
      error: formatError(
        '负对照失败（还原失败关闭）：' +
          (restoreReport.journal_error || '最终还原日志写入失败') +
          '。工作区已尝试还原，但崩溃恢复依据缺失，本次负对照结论不可信。',
      ),
      reason:
        '最终还原日志（journal.json）写入失败，负对照的崩溃恢复依据缺失 —— ' +
        '不能把它当成有效的判别力证据。',
      restore: restoreReport,
      pre_restore: preRestore
        ? { ok: preRestore.ok, failures: preRestore.failures }
        : null,
      recovered: { dirs: 0, files: 0, unresolved: [] },
    }
  }

  const beforeHash = computeOutputHash(
    before.exitCode,
    before.stdout,
    before.stderr,
  )
  const afterHash = computeOutputHash(
    after.exitCode,
    after.stdout,
    after.stderr,
  )
  const beforeStateHash = fingerprintOfState(preDigests)
  const afterStateHash = fingerprintOfState(afterDigests)

  // 两态是否可区分 —— 判定的前提，必须写进 reason（不能靠隐含假设）
  const stateNote =
    changedFiles.length > 0
      ? '；改动后态来源=' +
        (afterSource === 'recorded'
          ? '上次负对照显式记录的改动后态'
          : '当前工作区') +
        '，检出改动文件 ' +
        changedFiles.length +
        ' 个：' +
        changedFiles.join(', ')
      : unknownFiles.length > 0
        ? '；无法确认改动后态：' +
          unknownFiles.length +
          ' 个文件状态不可还原/不可读（' +
          unknownFiles.join(', ') +
          '）'
        : '；未检出任何改动：工作区与派发快照逐字节一致，「改动前」「改动后」是同一状态'

  let verdict = ''
  let reason = ''
  if (before.ok === true) {
    // 改动前就通过 → 空测试
    verdict = 'vacuous'
    reason =
      'verify.cmd 在改动前就通过（exitCode=' +
      before.exitCode +
      '）—— 它没有测本次改动，是空测试' +
      stateNote
  } else if (after.ok !== true) {
    verdict = 'not_passing'
    reason =
      'verify.cmd 在改动后未通过（exitCode=' +
      after.exitCode +
      '）—— 改动本身有问题' +
      stateNote
  } else if (changedFiles.length > 0) {
    verdict = 'meaningful'
    reason =
      '改动前失败（exitCode=' +
      before.exitCode +
      '）+ 改动后通过（exitCode=' +
      after.exitCode +
      '）—— 测试有判别力' +
      stateNote
  } else {
    // 两次运行处于同一状态 → 结果差异不可能来自本次改动（只可能来自命令本身的不确定）
    verdict = 'vacuous'
    reason =
      '改动前失败（exitCode=' +
      before.exitCode +
      '）+ 改动后通过（exitCode=' +
      after.exitCode +
      '），' +
      '但两次运行处于同一状态（未检出任何改动文件）—— 结果差异无法归因于本次改动，' +
      '不能证明该命令在测本次改动，按保守口径记为空测试' +
      stateNote
  }

  // 还原不完整 → 结论不可信：不能记为 meaningful。
  //
  // 「改动前失败 + 改动后通过」只说明命令有区分度；如果工作区**没能完整回到**
  // 进入负对照时的状态（文件没写回 / 写回后摘要不一致），那「改动后」这一态
  // 根本不是我们以为的那一态，结论就不成立 —— 按保守口径降级。
  if (!restoreReport.ok) {
    verdict = 'restore_failed'
    reason =
      '工作区还原未通过核对（' +
      ((restoreReport.mismatched || []).join(', ') ||
        (restoreReport.errors || [])
          .map((e) => e.orig + '（' + (e.error || e.result) + '）')
          .join('；') ||
        '未知原因') +
      '）—— 结论不可信，不能记为 meaningful' +
      stateNote
  }

  // 清理临时目录：**只有还原被核对通过时才删**。
  // 还原失败时保留备份与日志 —— 下一次 flow_falsify 会先用它把工作区救回来，
  // 删掉就等于把用户改动的唯一副本扔了。
  if (restoreReport.ok && !(preRestore && !preRestore.ok)) {
    try {
      fs.rmSync(tmpDir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      })
    } catch {}
  }

  return {
    ok: true,
    verdict,
    reason,
    before: {
      exitCode: before.exitCode,
      ok: before.ok,
      hash: beforeHash,
      stdout: before.stdout,
      stderr: before.stderr,
      state_hash: beforeStateHash,
    },
    after: {
      exitCode: after.exitCode,
      ok: after.ok,
      hash: afterHash,
      stdout: after.stdout,
      stderr: after.stderr,
      state_hash: afterStateHash,
    },
    // 还原结果可核验：ok=false 表示工作区没能完整回到进入负对照前的状态
    restore: restoreReport,
    // 本次负对照未覆盖的密钥材料（从未复制，因此也未还原）
    excluded_sensitive: excludedSecret,
    // 本次调用开始时顺手恢复掉的「上一次被中断的负对照」残留
    recovered: { dirs: 0, files: 0, unresolved: [] },
  }
}
// B11：报错层收敛——统一转调 friendlyGuidance，不再维护第二份人类文案表。
export function formatError(err) {
  const msg =
    typeof err === 'string' ? err : String((err && err.message) || err)
  if (msg.includes('【发生了什么】')) return msg
  const scene = guidanceSceneFor(msg)
  return scene ? friendlyGuidance(scene, { mode: 'pro', technicalMessage: msg }) : msg
}
//   - scope: 卡片中的 scope 白名单
//   - cwd:   仓库根目录（用于跑 git diff）
//   - diffFiles?: 可选，外部传入的改动文件列表；不传则自动跑 `git diff --name-only`
// 返回：{ ok, violations[], message? }
//
// 设计：
//   · 空 scope = 白名单为空 = fail-closed（所有变更都算越界）
//   · 无变更（diffFiles 为空）= 直接 ok
//   · 自动跑 `git diff --name-only`：派发前快照 vs 当前工作区
//   · 精确匹配 + 父目录匹配：scope 内文件及其子目录均算通过
// 取 git 仓库根（拿不到就返回空串）。
function gitTopLevel(cwd) {
  try {
    const proc = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: cwd || process.cwd(),
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      shell: false,
    })
    if (proc.status === 0 && typeof proc.stdout === 'string')
      return proc.stdout.trim()
  } catch {
    /* 可吞：git 不可用 */
  }
  return ''
}

// 未跟踪文件里要排除的「Carlos 自己的状态目录」（若它落在仓库内）。
// 不排除的话：状态/审计文件会被当成「未跟踪的新文件」→ 自我误报成越界。
// 只在它**严格位于仓库根之下**时排除（等于仓库根时不排除）。
function flowHomePrefix(cwd) {
  const home = process.env.CARLOS_FLOW_HOME
  if (!home) return ''
  const top = gitTopLevel(cwd)
  if (!top) return ''
  // 比较前两边都取规范长名：Windows 上 CARLOS_FLOW_HOME 可能是 8.3 短名（RUNNER~1），
  // 而 git 给出的仓库根是长名（runneradmin）。不归一的话 path.relative 会算出
  // “../../runneradmin/...” 这种跨盘似的路径，前缀排除静默失效，
  // 于是状态目录（.flowhome/...）被当成越界改动，正常的 PASS 全被拦住。
  const canon = (p) => {
    try { return fs.realpathSync.native(p) } catch {
      try { return fs.realpathSync(p) } catch { return p }
    }
  }
  const topCanon = canon(path.resolve(top))
  const homeCanon = canon(path.resolve(home))
  const rel = path.relative(topCanon, homeCanon)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return ''
  // 路径键用**平台感知**的那一把（card.js 的 pathKey）：
  // win32 上大小写不敏感、其它平台敏感 —— 无条件小写会在 POSIX 上
  // 把大小写不同的路径当成同一个，从而漏掉真正的越界文件。
  return pathKey(path.resolve(top, rel))
}

// 返回：仓库根相对路径列表（去重）。
//   · 已跟踪文件的改动：`git diff --name-only`（既有语义，**不变**）；
//   · 未跟踪的新文件：`git ls-files --others --exclude-standard`
//     （尊重 .gitignore：被忽略的文件不算改动）。
// 只看 `git diff --name-only` 不够 —— 它**只含已跟踪文件**，
// 于是「新建一个没授权的文件」在越界检测里完全看不见（漏了最大的一类）。
export function enforceScope(scope, cwd, diffFiles) {
  // diffFiles 可选：外部传入的改动文件列表；不传则自动跑 `git diff --name-only` + `git diff --name-only --cached` + `git ls-files --others`
  // cwd: 仓库根目录（用于跑 git diff）
  let autoCollected = false
  if (!diffFiles) {
    autoCollected = true
    const collectedSet = new Set()
    const targetCwd = cwd || process.cwd()

    // 1. 工作区已跟踪文件的未暂存改动（-z 避免含空格/特殊字符文件名被拆分或截断）
    try {
      const proc = spawnSync('git', ['diff', '--name-only', '-z'], {
        cwd: targetCwd,
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
      })
      if (proc.status === 0 && typeof proc.stdout === 'string') {
        // G02：-z 输出只按 NUL 拆分、保留原始路径（文件名可含前导/尾随空格），绝不 trim，
        // 否则「 evil.txt」会被误当成「evil.txt」而与授权范围错位匹配。
        for (const t of proc.stdout.split('\0')) {
          if (t) collectedSet.add(t)
        }
      } else {
        // Git 退出码非 0（非 Git 仓库 / 目录不存在等）：fail-closed 拒绝，防止漏报
        return {
          ok: false,
          violations: [],
          checked: [],
          message: formatError(
            `Git 工作区检查异常（status=${proc.status}），无法完成范围比对。` +
              '若当前目录不是 Git 仓库，越界判定与验证指纹都以仓库根为基准，' +
              '请先 git init && git add -A && git commit，或改用 kind:"doc" 文档卡。',
          ),
        }
      }
    } catch (e) {
      return {
        ok: false,
        violations: [],
        checked: [],
        message: formatError(`执行 Git 检查失败：${e && e.message ? e.message : String(e)}`),
      }
    }

    // 2. 暂存区已跟踪文件的暂存改动（git add 后的越界必须能被检出，-z 分隔）
    try {
      const proc = spawnSync('git', ['diff', '--name-only', '--cached', '-z'], {
        cwd: targetCwd,
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
      })
      if (proc.status === 0 && typeof proc.stdout === 'string') {
        // G02：-z 输出只按 NUL 拆分、保留原始路径（文件名可含前导/尾随空格），绝不 trim，
        // 否则「 evil.txt」会被误当成「evil.txt」而与授权范围错位匹配。
        for (const t of proc.stdout.split('\0')) {
          if (t) collectedSet.add(t)
        }
      } else {
        return {
          ok: false,
          violations: [],
          checked: [],
          message: formatError(`Git 暂存区检查异常（status=${proc.status}），无法完成范围比对`),
        }
      }
    } catch (e) {
      return {
        ok: false,
        violations: [],
        checked: [],
        message: formatError(`执行 Git 暂存区检查失败：${e && e.message ? e.message : String(e)}`),
      }
    }

    // 3. 未跟踪的新文件：同样属于「本次改动」，必须纳入越界判定。
    try {
      const proc = spawnSync(
        'git',
        ['ls-files', '--others', '--exclude-standard', '-z'],
        {
          cwd: targetCwd,
          encoding: 'utf8',
          timeout: 10000,
          windowsHide: true,
          shell: false,
        },
      )
      if (proc.status === 0 && typeof proc.stdout === 'string') {
        const top = gitTopLevel(targetCwd)
        const homePrefix = flowHomePrefix(targetCwd)
        for (const rel of proc.stdout.split('\0')) {
          if (!rel) continue
          if (homePrefix && top) {
            const abs = pathKey(path.resolve(top, rel))
            const prefix = homePrefix.endsWith('/') ? homePrefix : homePrefix + '/'
            if (abs.startsWith(prefix)) continue
          }
          collectedSet.add(rel)
        }
      } else {
        return {
          ok: false,
          violations: [],
          checked: [],
          message: formatError(`Git 未跟踪文件检查异常（status=${proc.status}），无法完成范围比对`),
        }
      }
    } catch (e) {
      return {
        ok: false,
        violations: [],
        checked: [],
        message: formatError(`执行 Git 未跟踪文件检查失败：${e && e.message ? e.message : String(e)}`),
      }
    }

    diffFiles = Array.from(collectedSet)
  }

  // 没有任何变更 → 无需判定
  if (!Array.isArray(diffFiles) || diffFiles.length === 0) {
    return { ok: true, violations: [], checked: [] }
  }

  // 空 scope = 白名单为空 = **不允许改动任何文件**。
  // 早期实现直接 return { ok: true }，等于「白名单为空 → 随便改」，
  // 是 fail-open 漏洞；这里改为 fail-closed：所有变更都算越界。
  if (!Array.isArray(scope) || scope.length === 0) {
    return {
      ok: false,
      violations: diffFiles.slice(),
      checked: diffFiles.slice(),
      message: formatError(
        `越界改动（卡片 scope 为空，不允许修改任何文件）：${diffFiles.join(', ')}`,
      ),
    }
  }

  // 允许集比对用**与卡片层同一把路径键**（pathKey）：
  // 分隔符统一 + win32 折叠大小写 —— 授权写法与落盘写法大小写不同时
  // （授权 "Docs/Guide.md"、落盘 "docs/guide.md"）不得误判越界。
  const fileLevelScopes = []
  const symbolLevelScopes = new Map() // filePath -> Set<symbolName>

  for (const s of scope) {
    const raw = String(s || '').trim()
    if (!raw) continue
    const hashIdx = raw.indexOf('#')
    if (hashIdx > 0) {
      const filePath = raw.slice(0, hashIdx).trim()
      const symbol = raw.slice(hashIdx + 1).trim()
      const fKey = pathKey(filePath)
      if (!symbolLevelScopes.has(fKey)) symbolLevelScopes.set(fKey, new Set())
      symbolLevelScopes.get(fKey).add(symbol)
    } else {
      fileLevelScopes.push(pathKey(raw))
    }
  }

  const scopeSet = new Set(fileLevelScopes)
  const violations = []
  const targetCwd = cwd || process.cwd()

  for (const file of diffFiles) {
    const fileKey = pathKey(file)
    // 提示指令文件必须被精确文件条目授权，目录级 scope 前缀不算。
    if (isProtectedInstructionFile(file) && !scopeHasExactFile(scope, file, targetCwd)) {
      violations.push(`${file}（提示指令文件必须精确列入 scope，目录前缀无效）`)
      continue
    }
    // 1. 检查是否在普通文件级/目录级 scope 内
    let allowed = false
    for (const scopePath of scopeSet) {
      const prefix = scopePath.endsWith('/') ? scopePath : scopePath + '/'
      if (fileKey === scopePath || fileKey.startsWith(prefix)) {
        allowed = true
        break
      }
    }

    // 2. 如果不在文件级 scope，但存在符号级 (AST) scope 声明（如 "file.js#myFunc"）
    if (!allowed && symbolLevelScopes.has(fileKey)) {
      const allowedSymbols = symbolLevelScopes.get(fileKey)
      const absFile = path.resolve(targetCwd, file)
      const astCheck = verifyAstSymbolScope(absFile, targetCwd, file, allowedSymbols)
      if (astCheck.ok) {
        allowed = true
      } else {
        violations.push(`${file} (${astCheck.reason || '超出符号级 AST 范围'})`)
        continue
      }
    }

    if (!allowed) {
      violations.push(file)
    }
  }

  if (violations.length > 0) {
    const msg = `越界改动（超出 scope）：${violations.join(', ')}`
    return {
      ok: false,
      violations,
      checked: diffFiles.slice(),
      message: formatError(msg),
    }
  }
  return { ok: true, violations: [], checked: diffFiles.slice() }
}

/**
 * 校验指定文件的 Diff 改动是否严格限制在允许的 AST 符号/函数区间内
 */
function verifyAstSymbolScope(absFile, cwd, relFile, allowedSymbols) {
  if (!fs.existsSync(absFile)) {
    return { ok: false, reason: '文件在磁盘上不存在' }
  }

  // 1. 获取该文件在 Git 中的 Diff hunk 行号范围（支持未暂存和已暂存）
  let diffHunks = []
  try {
    // 1. 获取该文件在 Git 中的 Diff hunk 行号范围（支持未暂存和已暂存，NUL 分隔）
    const diffProc = spawnSync('git', ['diff', 'HEAD', '-U0', '--no-color', '--', relFile], {
      cwd,
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
      shell: false,
    })
    if (diffProc.status !== 0 || diffProc.error) {
      return {
        ok: false,
        reason: `Git Diff 取证失败 (status=${diffProc.status}, error=${diffProc.error?.message || diffProc.stderr?.trim() || '未知错误'})，无法判定符号级范围，严格阻断`,
      }
    }

    const out = diffProc.stdout || ''
    for (const line of out.split('\n')) {
      if (line.startsWith('@@')) {
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
        if (m) {
          const newStart = Number(m[3])
          const newCount = m[4] === undefined ? 1 : Number(m[4])
          const newEnd = newCount === 0 ? newStart : newStart + newCount - 1
          diffHunks.push({ start: newStart, end: newEnd })
        }
      }
    }

    // 若 git diff -U0 未解析出任何 hunk，进一步使用 git diff --name-only -z 校验该文件是否实际有变动
    if (diffHunks.length === 0) {
      const nameProc = spawnSync('git', ['diff', 'HEAD', '--name-only', '-z', '--', relFile], {
        cwd,
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        shell: false,
      })
      if (nameProc.status !== 0 || nameProc.error) {
        return {
          ok: false,
          reason: `Git 变动校验异常 (status=${nameProc.status})，无法判定符号范围，严格阻断`,
        }
      }
      // G02：-z 输出只按 NUL 拆分、保留原始路径（文件名可含前导/尾随空格），绝不 trim。
      const changedList = nameProc.stdout ? nameProc.stdout.split('\0').filter(Boolean) : []
      if (changedList.includes(relFile)) {
        // 文件在 Git 中被检测为有变动，但无法取得可靠的逐行 hunk 差异（如二进制改动或异常格式）：Fail-Closed 严格拒绝
        return {
          ok: false,
          reason: `文件 [${relFile}] 已检测到变动但无法取得可靠的符号级 Diff 行区间（如二进制或非文本改动），无法判定符号范围，严格阻断`,
        }
      }

      // 核查该文件是否为未跟踪的新建文件（用 -z NUL 分隔精确读取）
      const lsProc = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', relFile], {
        cwd,
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        shell: false,
      })
      if (lsProc.status !== 0 || lsProc.error) {
        return {
          ok: false,
          reason: `Git 未跟踪文件核查异常 (status=${lsProc.status})，无法判定符号级范围，严格阻断`,
        }
      }
      const rawLs = lsProc.stdout ? lsProc.stdout.split('\0').filter(Boolean) : []
      if (rawLs.includes(relFile)) {
        // 未跟踪的新建文件：整文件全部为新增代码，必须将全部行数纳入改动区间核验
        let lineCount = 1
        try {
          const fc = fs.readFileSync(absFile, 'utf8')
          lineCount = Math.max(1, fc.split(/\r?\n/).length)
        } catch (e) {
          return { ok: false, reason: `读取未跟踪文件行数失败: ${e.message}，无法判定符号范围，严格阻断` }
        }
        diffHunks.push({ start: 1, end: lineCount })
      }
    }
  } catch (e) {
    return { ok: false, reason: `读取 Git Diff 发生异常: ${e.message}，严格阻断` }
  }

  // 没有任何改动行且非未跟踪文件，判定通过
  if (diffHunks.length === 0) return { ok: true }

  // 2. 读取文件源码并用 acorn 解析 AST
  let content = ''
  try {
    content = fs.readFileSync(absFile, 'utf8')
  } catch (e) {
    return { ok: false, reason: `读取源码失败: ${e.message}` }
  }

  let ast
  try {
    const parse = getAcornParser()
    if (!parse) {
      return { ok: false, reason: '未找到纯 JS AST 解析器 (acorn)' }
    }
    ast = parse(content, { ecmaVersion: 'latest', sourceType: 'module', locations: true })
  } catch (e) {
    // 无法解析 JS AST（例如非 JS 源码或语法错误），fail-closed 拒绝符号级豁免
    return { ok: false, reason: `AST 解析失败: ${e.message}` }
  }

  // 3. 提取所有被允许的符号在当前文件中的 AST 节点行号范围
  const symbolRanges = []
  function walkNodes(node) {
    if (!node || typeof node !== 'object') return
    if (node.loc) {
      let name = null
      if (node.type === 'FunctionDeclaration' && node.id?.name) {
        name = node.id.name
      } else if (node.type === 'VariableDeclarator' && node.id?.name && (node.init?.type === 'FunctionExpression' || node.init?.type === 'ArrowFunctionExpression')) {
        name = node.id.name
      } else if (node.type === 'MethodDefinition' && node.key?.name) {
        name = node.key.name
      } else if (node.type === 'ClassDeclaration' && node.id?.name) {
        name = node.id.name
      }
      if (name && allowedSymbols.has(name)) {
        symbolRanges.push({ name, start: node.loc.start.line, end: node.loc.end.line })
      }
    }
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'range') continue
      const val = node[k]
      if (Array.isArray(val)) {
        for (const child of val) walkNodes(child)
      } else if (val && typeof val === 'object') {
        walkNodes(val)
      }
    }
  }

  walkNodes(ast)

  if (symbolRanges.length === 0) {
    return { ok: false, reason: `在 AST 中未找到任何声明的符号 [${Array.from(allowedSymbols).join(', ')}]` }
  }

  // 4. 校验每一个 Diff hunk 是否完整落在某个允许的符号区间内（允许前后 1 行空行/花括号边界容差）
  for (const hunk of diffHunks) {
    const inside = symbolRanges.some((r) => hunk.start >= r.start - 1 && hunk.end <= r.end + 1)
    if (!inside) {
      return {
        ok: false,
        reason: `改动行区间 L${hunk.start}-L${hunk.end} 超出允许的符号 [${Array.from(allowedSymbols).join(', ')}]`,
      }
    }
  }

  return { ok: true }
}

let _cachedAcorn = null
function getAcornParser() {
  if (_cachedAcorn) return _cachedAcorn
  try {
    const mod = _require('../vendor/acorn.mjs')
    if (mod && typeof mod.parse === 'function') {
      _cachedAcorn = mod.parse
      return _cachedAcorn
    }
  } catch {}
  return null
}
