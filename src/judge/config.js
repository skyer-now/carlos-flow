// 判定核心的配置：<家目录>/judge.json + 环境变量总开关。
//
// 设计原则：
//   · 默认值即推荐值；配置缺失、损坏、字段非法一律退回默认，**不会因配置问题放宽**；
//   · 每个能力三档：off（关）/ shadow（只记录"本会怎么做"，不拦不改）/ enforce（生效）；
//   · 环境变量 CARLOS_JUDGE=off|shadow|enforce 一键覆盖全部能力（总开关，便于紧急回退）；
//   · 项目级设置（verifyCmd、scaleN）只认用户自己的 judge.json 里的 projects 表，
//     **不从仓库文件读取**：否则克隆来的陌生仓库放一个文件就能让本机自动执行命令。
import fs from 'node:fs'
import path from 'node:path'
import { judgeHome, flowHome } from './home.js'
import { pathKey } from './paths.js'

export const MODES = ['off', 'shadow', 'enforce']

export const DEFAULT_CONFIG = Object.freeze({
  features: Object.freeze({
    preWrite: 'enforce', // 凭证写入 / 危险命令：拦一次并要求先向用户确认
    scale: 'shadow', //     规模升级：同会话累计代码文件达阈值时拦一次（默认只记录，待校准）
    checkpoint: 'enforce', // 回合末检查点（L1）：失败才打扰，通过则静默
    emotion: 'enforce', //   情绪姿态：只收紧
    exitRewrite: 'shadow', // Cindy 出口钩子：把检查点问题追加到回复末尾（改写用户可见回复，默认只记录）
  }),
  scaleN: 5,
  strictScaleN: 2,
  postureTurns: 3,
  nagTtlMs: 10 * 60 * 1000,
  bypassTtlMs: 30 * 60 * 1000,
  maxInjectPerTurn: 2,
  maxInjectPerSession: 5,
  verifyTimeoutMs: 60000,
  // 兼容保留字段：写前判定不再按该表跳过凭证、门禁状态、越界或危险命令检查。
  governedAgents: Object.freeze(['carlos', 'executor']),
  skipAgents: Object.freeze(['auditor', 'explore']),
  bypassWords: Object.freeze(['直接干', '跳过门禁', '免检']),
})

function pickMode(v, fallback) {
  return MODES.includes(v) ? v : fallback
}

function pickInt(v, fallback, min, max) {
  return Number.isInteger(v) && v >= min && v <= max ? v : fallback
}

function pickList(v, fallback) {
  if (!Array.isArray(v)) return fallback
  const out = v.filter((x) => typeof x === 'string' && x.trim() && x.length <= 40).map((x) => x.trim())
  return out.length ? Object.freeze(out) : fallback
}

/** 读 judge.json（容忍 UTF-8 BOM）；读不到或坏了返回 null 与原因，由调用方退回默认。 */
function readConfigFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '')
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { value: parsed } : { error: 'not_object' }
  } catch (e) {
    return e && e.code === 'ENOENT' ? { value: null } : { error: 'unreadable_or_invalid' }
  }
}

/**
 * 加载配置。返回的对象恒为完整合法配置（带 degraded 说明，便于上层记事件）。
 * @param {{env?: object, home?: string}} [opts]
 */
export function loadConfig(opts = {}) {
  const env = opts.env || process.env
  const file = path.join(opts.home || flowHome(env), 'judge.json')
  const read = readConfigFile(file)
  const raw = read.value || {}
  const f = raw.features && typeof raw.features === 'object' ? raw.features : {}
  const d = DEFAULT_CONFIG
  const cfg = {
    features: {
      preWrite: pickMode(f.preWrite, d.features.preWrite),
      scale: pickMode(f.scale, d.features.scale),
      checkpoint: pickMode(f.checkpoint, d.features.checkpoint),
      emotion: pickMode(f.emotion, d.features.emotion),
      exitRewrite: pickMode(f.exitRewrite, d.features.exitRewrite),
    },
    scaleN: pickInt(raw.scaleN, d.scaleN, 1, 50),
    strictScaleN: pickInt(raw.strictScaleN, d.strictScaleN, 1, 50),
    postureTurns: pickInt(raw.postureTurns, d.postureTurns, 1, 20),
    nagTtlMs: pickInt(raw.nagTtlMs, d.nagTtlMs, 1000, 24 * 3600 * 1000),
    bypassTtlMs: pickInt(raw.bypassTtlMs, d.bypassTtlMs, 1000, 24 * 3600 * 1000),
    maxInjectPerTurn: pickInt(raw.maxInjectPerTurn, d.maxInjectPerTurn, 0, 10),
    maxInjectPerSession: pickInt(raw.maxInjectPerSession, d.maxInjectPerSession, 0, 50),
    verifyTimeoutMs: pickInt(raw.verifyTimeoutMs, d.verifyTimeoutMs, 1000, 100000),
    governedAgents: pickList(raw.governedAgents, d.governedAgents),
    skipAgents: pickList(raw.skipAgents, d.skipAgents),
    bypassWords: pickList(raw.bypassWords, d.bypassWords),
    projects: raw.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects) ? raw.projects : {},
    degraded: read.error ? read.error : null,
  }
  // 严格姿态的阈值不能比常规更宽：取较小者（只收紧）。
  cfg.strictScaleN = Math.min(cfg.strictScaleN, cfg.scaleN)

  const override = String(env.CARLOS_JUDGE || '').trim().toLowerCase()
  if (MODES.includes(override)) {
    for (const k of Object.keys(cfg.features)) cfg.features[k] = override
    cfg.overriddenBy = 'env'
  }
  return cfg
}

/**
 * 取某个工作目录对应的项目级设置（只来自 judge.json 的 projects 表，按最长目录前缀匹配）。
 * 返回 { verifyCmd?, scaleN? }；scaleN 只允许比全局更小（更严），更大的值被忽略。
 */
export function projectSettings(cfg, cwd) {
  const out = {}
  if (!cwd || !cfg || !cfg.projects) return out
  const here = pathKey(path.resolve(cwd))
  let best = null
  for (const [dir, val] of Object.entries(cfg.projects)) {
    if (!val || typeof val !== 'object') continue
    const key = pathKey(path.resolve(dir))
    if ((here === key || here.startsWith(key + '/')) && (!best || key.length > best.key.length)) best = { key, val }
  }
  if (!best) return out
  if (typeof best.val.verifyCmd === 'string' && best.val.verifyCmd.trim() && best.val.verifyCmd.length <= 500) {
    out.verifyCmd = best.val.verifyCmd.trim()
  }
  if (Number.isInteger(best.val.scaleN) && best.val.scaleN >= 1 && best.val.scaleN < cfg.scaleN) {
    out.scaleN = best.val.scaleN
  }
  return out
}

export { judgeHome }
