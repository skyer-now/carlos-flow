// Carlos 工作流智能触发引擎
// 三层智能触发系统：动态上限、评分系统、决策引擎

import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

// 触发器状态/配置目录：与 state.js 的 FLOW_HOME 保持同一约定，避免污染仓库目录
const TRIGGER_HOME = (() => {
  // 与 state.js 同一套 `~` 展开：否则 CARLOS_FLOW_HOME=~/.carlos-flow 不会被展开，
  // 触发器状态/配置会写到「当前目录下的一个名叫 ~ 的目录」里。
  const raw = process.env.CARLOS_FLOW_HOME || process.env.CARLOS_FLOW_ROOT || join(os.homedir(), '.carlos-flow');
  if (typeof raw !== 'string' || raw === '') return join(os.homedir(), '.carlos-flow');
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(os.homedir(), raw.slice(2));
  return raw;
})();
const CONFIG_PATH = join(TRIGGER_HOME, 'trigger-config.json');
const STATE_DIR = join(TRIGGER_HOME, 'trigger-state');
const DEFAULT_STATE_PATH = join(TRIGGER_HOME, 'trigger-state.json');

// 按会话隔离状态文件：不同会话的触发历史 / 限流状态互不影响。
// sessionId 会被清洗成安全的文件名，避免路径穿越。
// Windows 保留设备名（CON / PRN / AUX / NUL / COM1-9 / LPT1-9 …）
// 即便带扩展名（CON.json）在 NTFS 上也无法创建，必须避开。
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function sanitizeSessionId(sessionId) {
  const raw = String(sessionId || 'default');
  // 1) 清洗路径分隔符与非法字符（斜杠、背杠、冒号等）
  let safe = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48);
  // 2) 不允许以点开头（避免 "." / ".." 语义）
  safe = safe.replace(/^\.+/, '_');
  if (!safe) safe = 'default';
  // 3) 避开 Windows 保留设备名
  if (WINDOWS_RESERVED.test(safe)) safe = '_' + safe;
  // 3) 追加原始 id 的短哈希：清洗后可能撞名（"a/b" 与 "a_b" 都会变成 "a_b"），
  //    用哈希保证不同 session 不会共用同一份状态文件
  let h = 0;
  for (let i = 0; i < raw.length; i++) {
    h = (h * 31 + raw.charCodeAt(i)) >>> 0;
  }
  const suffix = h.toString(16).padStart(8, '0').slice(0, 8);
  return safe + '-' + suffix;
}

function statePathFor(sessionId) {
  if (!sessionId || sessionId === 'default') return DEFAULT_STATE_PATH;
  return join(STATE_DIR, sanitizeSessionId(sessionId) + '.json');
}

// 确保目录存在（FLOW_HOME 可能尚未创建）
function ensureHome() {
  try { mkdirSync(TRIGGER_HOME, { recursive: true }); } catch { /* 目录已存在或不可写 */ }
}
const DEFAULT_CONFIG = {
  // 动态上限参数
  baseTriggerLimit: 5,              // 基础触发上限
  maxTriggerLimit: 15,              // 最大触发上限
  sessionLengthCoeff: 0.5,          // 会话时长系数（每小时增加 0.5 个）
  complexityCoeff: 2,               // 任务复杂度系数
  historyCoeff: 0.3,                // 历史触发频率系数（惩罚项）

  // 评分参数
  // 关键词表：收录高频工程交付动词与流程控制词（中英同权）
  keywordWeights: {
    'work': 3, 'flow': 3, 'carlos': 4, 'dispatch': 3,
    'trigger': 2, 'start': 1, 'run': 1, 'execute': 2,
    // 中文流程词
    '工作流': 3, '门禁': 4, '任务卡': 3, '派发': 3, '子代理': 3,
    '流程': 2, '触发': 2, '执行': 2, '调度': 2,
    '审计': 2, '复核': 2, '留痕': 2, '裁定': 2,
    // 真实开发与工程交付高频动作词（基于700条语料库挖掘对齐）
    '提交': 4, '推送': 4, '发布': 4, '发版': 4, '上线': 4,
    '同步': 3, '落地': 3, '接入': 3, '重构': 4, '修复': 3,
    '更新': 2, '修改': 2, '改动': 2, '回滚': 3, '撤销': 3,
    'commit': 3, 'push': 3, 'release': 4, 'publish': 4, 'deploy': 3,
    // 2026-12-01 补词：实测漏报的 6 类高频动作（自动场景 +6 条触发）
    '改成': 3, '实现': 3, '新增': 3, '优化': 3, '清理': 2,
    '删除': 3, '写个': 2, '修一下': 3, '补齐': 3,
    // 英文交付动作补齐（原表只有 commit/push/release/publish/deploy）
    'fix': 4, 'update': 4, 'refactor': 3, 'implement': 3,
    'add': 2, 'change': 2, 'modify': 2,
    // 中文“直接更新”短语：单靠“更新”(2) 只能得 5 分、永远过不了阈值 17，
    // 而“直接更新最新的吧 / 如有新的版本，请直接更新”是明确授权动作。
    '直接更新': 5,
  },
  contextRelevanceWeight: 0.3,
  userIntentWeight: 0.2,

  // 情绪与怀疑度感知参数 (Sentiment & Doubt Perception)
  sentimentWeights: {
    // 强烈不满与直接否定 (中文 · 高权重 +15~25)
    '根本不对': 20, '完全错了': 20, '非常不满意': 25, '很失望': 20,
    '在说谎': 25, '在吹牛': 20, '不要瞎改': 25, '全搞崩了': 25,
    '不行不行': 20, '差评': 20, '怎么搞的': 18, '你在干嘛': 18,
    '不要只凭': 15, '胡说八道': 25, '全部报错': 20, '根本没有跑通': 25,
    '重做': 20, '给我重做': 25, '重新搞': 20, '重新做': 20,

    // 强烈不满与直接否定 (英文 · English Negation & Frustration)
    'totally wrong': 20, 'completely wrong': 20, 'very disappointed': 25, 'terrible': 20,
    'stop lying': 25, 'you are lying': 25, 'broken everything': 25, 'completely broken': 25,
    'dont break': 20, 'dont mess': 20, 'messing up': 20, 'bullshit': 25, 'nonsense': 20,
    'not working at all': 20, 'what are you doing': 18,

    // 质问与怀疑句式 (中文 · 中高权重 +10~18)
    '你确定': 15, '真的跑通': 18, '到底有没有': 15, '为什么还没有': 15,
    '怎么可能': 12, '有没有核对': 15, '不要只凭口头': 18, '到底改了没有': 18,
    '连这都不知道': 15, '为什么还在报错': 18, '反复': 10,

    // 质问与怀疑句式 (英文 · English Doubt & Questioning)
    'are you sure': 15, 'did you even test': 18, 'did you test': 15, 'did you verify': 15,
    'why is it still failing': 18, 'why is it failing': 15, 'how is that possible': 12,
    'have you checked': 15, 'dont just claim': 18, 'did you actually fix': 18,
    'did you actually change': 18, 'not even aware': 15, 'repeatedly': 10,

    // 连续标点情绪强化 (+8~15)
    '？？？': 15, '???': 15, '！！！': 10, '!!!': 10,
    '？？': 10, '??': 10, '！！': 8, '!!': 8
  },
  sentimentWeight: 0.25,            // 综合评分中情绪维度的权重

  // 决策阈值
  triggerThreshold: 15,             // 触发阈值（0-100）
  autoTriggerThreshold: 25,         // 自动触发阈值（高中意图时）
  lowConfidenceThreshold: 10,       // 低置信度阈值
  placeholderTtlMs: 5 * 60 * 1000,  // 占位卡自动老化窗口（5分钟）

  // 语义副作用分级矩阵 (LEVEL_0: READ_ONLY, LEVEL_1: EPHEMERAL, LEVEL_2: MUTATING)
  ephemeralActionWords: [
    'log', 'print', 'test:run', 'debug', 'trace', 'echo', 'status', 'check',
    '加日志', '打印', '跑单测', '排查', '调试', '查状态', '跑一下测试', '测一下', '单测',
  ],

  // 只读意图识别：命中只读词且**不含**改动动词 → 不进入工作流门禁。
  // 原因：占位卡恒为 read_only 档（scope=[]），若一个只需要只读调研的任务
  // 被激活，它的待补项（scope/acceptance/verify.cmd）永远无法被满足 ——
  // 因为只读任务本来就不需要改文件 —— 该会话会被永久锁死。
  readOnlyIntentWords: [
    'explain', 'describe', 'analyse', 'analyze', 'summarize', 'summarise',
    'what', 'why', 'how', 'understand', 'overview', 'compare', 'inspect',
    'read', '查找', '解释', '分析', '总结', '为什么', '是什么', '调研', '对比', '了解', '查看', '读一下', '看看',
    '看一下', '看下', '参考', '浏览', '评估'
  ],
  mutatingActionWords: [
    'fix', 'refactor', 'change', 'update', 'implement', 'add', 'remove',
    'modify', 'rewrite', 'migrate', 'patch', 'upgrade', 'rename', 'commit', 'push', 'release', 'publish', 'deploy',
    '修复', '重构', '修改', '更新', '实现', '新增', '删除', '重写', '迁移', '改造', '写一个', '写个',
    '提交', '推送', '发布', '发版', '上线', '接入', '同步', '改动', '改成', '替换', '落地', '清理',
    // 2026-12-01 补词：与 keywordWeights 对齐，避免“能加分但不豁免只读”的不对称
    '优化', '提升', '整理', '补齐', '核查', '收敛', '排查', '修一下',
    '一行都没变', '没变', '根本没改', '重做', '重新搞', '重新做', '搞砸', 'broken', 'nothing works', 'not working'
  ],

  // 用户反馈学习
  feedbackLearningRate: 0.1,
  feedbackLearningCycle: 10,        // 每累积多少条反馈重新学习一次
  feedbackThresholdOffset: 0,       // 学习结果：负反馈多 → 抬高触发阈值
  positiveFeedbackWeight: 1.5,
  negativeFeedbackWeight: 0.7,

  // 触发窗口
  triggerWindowMinutes: 60,         // 触发窗口期（分钟）——需 ≥ 最长间隔×窗口倍数，
                                     // 否则「窗口内次数达上限」分支永远不可达
  minTriggerIntervalSeconds: 300    // 最少触发间隔（秒）
};

// 加载配置文件
//
// 词表类字段必须做**合并**而不是整体替换。
// 原实现 `config = { ...DEFAULT_CONFIG, ...loaded }` 是浅合并 —— 用户一旦写了
// `keywordWeights`，就会把默认词表（含内置的中文流程词）**整个丢掉**，
// 于是「我只是加一个自定义词」反而让所有默认词失效，中文场景重新变回 0 分。
// 语义修正：
//   · keywordWeights：对象 → 合并（用户词覆盖同名默认词，其余默认词保留）
//   · readOnlyIntentWords / mutatingActionWords：数组 → 追加去重（“扩展”而非“替换”）
//   · 其余标量字段：覆盖（阈值、权重等本来就是单值）
let config = DEFAULT_CONFIG;
if (existsSync(CONFIG_PATH)) {
  try {
    const loaded = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    config = { ...DEFAULT_CONFIG, ...loaded };
    // keywordWeights 必须是**对象**才能合并。
    // 浅合并会把 null / 数组 / 数字一并带进 config.keywordWeights，
    // 而下面的 if 因假值跳过深合并 → config.keywordWeights 保持非法值 →
    // buildKeywordIndex() 的 Object.entries(null) 抛 TypeError →
    // 触发引擎在该进程内**每次调用都失败**（客户端 catch 掉 → 静默失去自动触发）。
    // 所以：类型不对就丢弃用户值、回退默认表，并在合并后再兜一次底。
    if (loaded.keywordWeights !== undefined) {
      if (loaded.keywordWeights && typeof loaded.keywordWeights === 'object' && !Array.isArray(loaded.keywordWeights)) {
        config.keywordWeights = { ...DEFAULT_CONFIG.keywordWeights, ...loaded.keywordWeights };
      } else {
        console.warn('[Carlos Trigger] keywordWeights 必须是对象，已忽略该配置项（使用默认词表）');
        config.keywordWeights = { ...DEFAULT_CONFIG.keywordWeights };
      }
    }
    for (const key of ['readOnlyIntentWords', 'mutatingActionWords']) {
      if (Array.isArray(loaded[key]) && Array.isArray(DEFAULT_CONFIG[key])) {
        config[key] = [...new Set([...DEFAULT_CONFIG[key], ...loaded[key]])];
      } else if (loaded[key] !== undefined) {
        console.warn(`[Carlos Trigger] ${key} 必须是数组，已忽略该配置项（使用默认词表）`);
        config[key] = [...DEFAULT_CONFIG[key]];
      }
    }
  } catch (e) {
    console.warn('[Carlos Trigger] 配置加载失败:', e.message);
  }
}

// ============ 激活动作辅助 ============

/**
 * 只读意图识别。
 *
 * 命中只读词（explain/analyze/调研/看看…）且**不含**改动动词
 * （fix/refactor/修改/修复…）→ 判定为只读调研。
 *
 * 为什么要单独识别：智能触发引擎开的占位卡恒为 read_only 档（scope=[]），
 * 其待补项是 scope/acceptance/verify.cmd。如果一个**只需要只读调研**的任务
 * 被激活，这三项永远无法被满足（只读任务本来就不改文件）——
 * 该会话会被永久锁死，且没有任何合法路径解闸。
 */
/**
 * 复合名词与伪改动词清洗列表（如“开源实现/方案设计/架构实现/如何实现”，属于只读名词短语）
 */
const COMPOUND_NOUN_PHRASES = [
  /开源实现/g, /技术实现/g, /功能实现/g, /架构实现/g, /如何实现/g, /怎么实现/g,
  /方案设计/g, /系统设计/g, /设计方案/g, /重构计划/g, /修改建议/g, /更新说明/g,
  // 咨询式提问（“如何发布 npm 包”）：把“如何/怎么 + 交付动词”当成名词短语洗掉，
  // 否则纯咨询会因为含交付动词被当成改动意图。
  /(如何|怎么|怎样|为什么|为啥|要不要)(发布|发版|提交|推送|上线|部署|修改|重构|改|删|新建)/g
];

/**
 * 全局严格否定与禁止修改前缀（全局绝对静默）
 */
const STRICT_NEGATION_PATTERNS = [
  '先别改代码', '千万不要改', '绝对不要动代码', '只是讨论', '随便问问', '不用动代码', '仅分析', '别执行',
  '不用启动工作流', '不要动任何文件', 'dont touch code', "don't touch any code", 'do not modify any files', 'do not change'
];

/**
 * 局部否定副词（单向后置修饰，仅作用于所属子句 VP）
 */
const LOCAL_NEGATION_WORDS = [
  '先别', '别', '不要', '暂不', '不用', '切勿', '无需', 'dont', "don't", 'not',
  '禁止', '不准', '不得', '不能', '严禁', '不必', '不想', 'never', 'do not', 'no need to'
];

// 否定后重新肯定的标记：出现这些词说明后面的动词是「允许做的」。
const REAFFIRM_WORDS = ['允许', '可以', '请', '帮我', '必须', '记得', '还是', '改为', '而是'];

// 宽松编辑动词（用于否定祈使句兜底：“不要改代码”里的“改”不在改动词表里）。
const LOOSE_EDIT_VERBS = [
  '改', '动', '碰', '删', '加', '写', '换', '提交', '推送', '发布', '发版', '上线',
  '重构', '修', '更新', '实现', '新增', '删除', '重写', '迁移', '改造', '替换',
  '同步', '接入', '落地', '清理', '部署',
  'edit', 'change', 'modify', 'write', 'delete', 'remove', 'touch',
  'commit', 'push', 'release', 'publish', 'deploy'
];

/**
 * 强代码实体名词（实体槽 Target Slot）
 */
const CODE_ENTITY_TARGETS = [
  '代码', '文件', '分支', '仓库', '配置', '接口', '模块', '单测', '测试', '版本', '版本号', '文档', 'readme', 'tag', 'pr', 'commit', 'diff', '依赖', 'package'
];

/**
 * 纯只读疑问引导词（如未携带改动意图，属于只读探讨）
 */
const READONLY_QUESTION_PREFIXES = [
  '怎么看', '如何看待', '是什么', '什么原因', 'what is', 'how does', 'explain'
];

const LEARNED_RULES_FILE = join(TRIGGER_HOME, 'learned-rules.json');

// 真实的开发失败上下文：带这些词时，用户的质问属于“交付出了问题的核查请求”，
// 不能被“为什么/看看”这类只读词一律压成静默（保留已批准的自动核查能力）。
const DEV_FAILURE_WORDS = [
  '失败', '报错', '没通过', '跑不', '没过', '没变', '没改', '不对', '坏了', '异常',
  '崩溃', '回滚', '漏了', '少了', 'broken', 'error', 'fail', 'crash', 'exception', 'regression'
];

/**
 * 本地学习管理器（v3.6.0 重做：只收紧，不自动放松）
 *
 * v3.5.x 的问题（见 docs/ACTIVATION.md）：
 *   · 撤卡 / 免检一律记为“误触发”，把句子前 30 字写进 suppressed_patterns，之后同类句子强制静默；
 *     本机实测 16 条抑制规则里至少 10 条是真实的改代码指令 —— 学习方向是错的，且属于“放宽”；
 *   · threshold_offset / boosted_patterns 只写不读。
 *
 * v3.6.0 规则：
 *   1. 抑制池不再参与任何放行判断（isSuppressed 恒为 false）；
 *   2. 首次加载旧版（version 1）文件时做一次性迁移：原文件完整备份到
 *      $CARLOS_FLOW_HOME/backups/learned-rules.v1-<时间戳>.json，再清空抑制池 / 强化池 / 阈值偏移；
 *   3. 撤卡、免检、PASS 只计数（供“放松建议”统计），不改变任何判定；
 *   4. 自动学习只允许收紧（tighten_patterns，见 P3）；放松只能由用户在对话里显式确认。
 */
export class LearnedRulesManager {
  static emptyV2(now = Date.now()) {
    return { version: 2, tighten_patterns: [], signals: { negative: 0, positive: 0, last_ts: 0 }, migrated: null, created_ts: now }
  }

  /**
   * 一次性迁移旧版学习文件。返回迁移信息（未迁移返回 null）。
   * 备份失败时**不清空**原文件（宁可保留旧数据，也不丢证据）；但无论如何旧抑制池都不再参与判定。
   */
  static migrateIfLegacy(data, now = Date.now()) {
    if (!data || typeof data !== 'object' || data.version === 2) return null
    const backupDir = join(TRIGGER_HOME, 'backups')
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
    const backup = join(backupDir, `learned-rules.v1-${stamp}.json`)
    try {
      mkdirSync(backupDir, { recursive: true })
      writeFileSync(backup, JSON.stringify(data, null, 2), 'utf8')
    } catch {
      return { ok: false, reason: 'backup_failed' }
    }
    const next = this.emptyV2(now)
    next.migrated = {
      from_version: Number(data.version) || 1,
      at: now,
      backup,
      cleared: {
        suppressed_patterns: Array.isArray(data.suppressed_patterns) ? data.suppressed_patterns.length : 0,
        boosted_patterns: Array.isArray(data.boosted_patterns) ? data.boosted_patterns.length : 0,
        threshold_offset: Number(data.threshold_offset) || 0,
      },
    }
    this.save(next)
    return { ok: true, backup, cleared: next.migrated.cleared }
  }

  static load() {
    try {
      if (existsSync(LEARNED_RULES_FILE)) {
        const data = JSON.parse(readFileSync(LEARNED_RULES_FILE, 'utf8'))
        if (data && data.version === 2) return data
        const m = this.migrateIfLegacy(data)
        if (m && m.ok) return JSON.parse(readFileSync(LEARNED_RULES_FILE, 'utf8'))
        return this.emptyV2()
      }
    } catch { /* 损坏：按空处理（不放宽，只是少了收紧规则） */ }
    return this.emptyV2()
  }

  static save(data) {
    try {
      ensureHome()
      writeFileSync(LEARNED_RULES_FILE, JSON.stringify(data, null, 2), 'utf8')
    } catch { /* 不可写：本次不持久化 */ }
  }

  static bump(kind) {
    const data = this.load()
    if (!data.signals || typeof data.signals !== 'object') data.signals = { negative: 0, positive: 0, last_ts: 0 }
    data.signals[kind] = (Number(data.signals[kind]) || 0) + 1
    data.signals.last_ts = Date.now()
    this.save(data)
    return data.signals
  }

  /** 负向信号（撤卡 / 免检）：只计数，不再写抑制规则、不再抬阈值。 */
  static recordNegativeFeedback(triggerMessage) {
    if (!String(triggerMessage || '').trim()) return null
    return this.bump('negative')
  }

  /** 正向信号（PASS 裁定）：只计数。 */
  static recordPositiveFeedback(triggerMessage) {
    if (!String(triggerMessage || '').trim()) return null
    return this.bump('positive')
  }

  /** 冻结：抑制池不再参与放行（v3.6.0）。保留方法以兼容旧调用点。 */
  static isSuppressed() {
    return false
  }
}

/**
 * 语义副作用分级识别
 * LEVEL_0: READ_ONLY (只读/闲聊，0分静默)
 * LEVEL_1: EPHEMERAL (轻量排查/单测/打印，记录流水不建卡)
 * LEVEL_2: MUTATING (真实改动/重构/新增，进入工作流门禁)
 */
export function classifySideEffect(message, context = {}) {
  const s = String(message || '').toLowerCase();
  if (!s) return 'LEVEL_0';

  // 0.（v3.6.0 删除）在线学习抑制规则不再参与判定：它属于“放宽”，且实测多为真实工作指令。

  // 分句：逗号/分号/句号/转折词。"但"单字也算分隔符，否则
  // 「不要推送但可以提交」会被当成一个被否定的分句。
  const clauses = s.split(/[,，;；。!?！？\n\r]|但是|不过|然而|而且|但|而是/).map((c) => c.trim()).filter(Boolean);

  const mut = config.mutatingActionWords || [];
  const ro = config.readOnlyIntentWords || [];
  const eph = config.ephemeralActionWords || [];

  // 返回该分句里最早的否定词位置；-1 表示无否定。
  // ASCII 否定词必须按词边界匹配：knot / notice / annotated 里的 not 不是否定。
  const isAscii = (t) => /^[\x00-\x7F]+$/.test(t);
  const atWordBoundary = (clause, at, token) => {
    if (!isAscii(token)) return true;
    const isAlnum = (ch) => !!ch && /[a-z0-9]/i.test(ch);
    return !isAlnum(clause[at - 1]) && !isAlnum(clause[at + token.length]);
  };
  const negationIndex = (clause) => {
    let best = -1;
    for (const neg of LOCAL_NEGATION_WORDS) {
      const token = String(neg).toLowerCase();
      let from = 0;
      for (;;) {
        const at = clause.indexOf(token, from);
        if (at < 0) break;
        // "not only" 是肯定式，不算否定
        if (token === 'not' && clause.slice(at, at + 9).startsWith('not only')) {
          from = at + 8;
          continue;
        }
        if (!atWordBoundary(clause, at, token)) {
          from = at + 1;
          continue;
        }
        if (best < 0 || at < best) best = at;
        from = at + token.length;
      }
    }
    return best;
  };

  // 否定祈使句：“不要改代码 / 别动文件”里的“改/动”不在改动词表里。
  const negatedEditClause = (clause) => {
    const at = negationIndex(clause);
    if (at < 0) return false;
    const rest = clause.slice(at);
    return LOOSE_EDIT_VERBS.some((v) => {
      const token = String(v).toLowerCase();
      let from = 0;
      for (;;) {
        const hit = rest.indexOf(token, from);
        if (hit < 0) return false;
        if (atWordBoundary(rest, hit, token)) return true;
        from = hit + 1;
      }
    });
  };

  // 存在“没被否定管住的编辑动词”才算肯定式改动分句。
  const affirmativeEditClause = (clause) => {
    const negAt = negationIndex(clause);
    for (const v of LOOSE_EDIT_VERBS) {
      const token = String(v).toLowerCase();
      let from = 0;
      let hit = -1;
      for (;;) {
        const found = clause.indexOf(token, from);
        if (found < 0) break;
        if (atWordBoundary(clause, found, token)) { hit = found; break; }
        from = found + 1;
      }
      if (hit < 0) continue;
      if (negAt < 0 || hit < negAt) return true;
      const between = clause.slice(negAt, hit);
      if (REAFFIRM_WORDS.some((w) => between.includes(w))) return true;
    }
    return false;
  };
  // 咨询式提问里“发布/提交”是名词性对象，不是祈使动作：计算肯定式改动前先剔掉。
  const stripConsultation = (text) =>
    String(text).replace(/(如何|怎么|怎样|为什么|为啥|要不要)(发布|发版|提交|推送|上线|部署|修改|重构|改|删|新建)/g, '');
  const isConsultation = stripConsultation(s) !== s;
  const hasAffirmativeEdit = clauses.some((c) => affirmativeEditClause(stripConsultation(c)));

  // 1. 严格否定模式：只在没有任何“肯定式改动分句”时才整句静默。
  // 修正：“先别改代码，但请更新文档” 不能因为命中一个严格否定短语就被整句抹掉。
  if (!hasAffirmativeEdit && STRICT_NEGATION_PATTERNS.some((q) => s.includes(q.toLowerCase()))) {
    return 'LEVEL_0';
  }

  // 2. 纯标点刷屏或 why 刷屏：本身不携带任何开发上下文，不应当仅凭情绪建卡。
  if (/^[?？\s!！why]+$/i.test(s.trim())) {
    const recent = Array.isArray(context.recentMessages) ? context.recentMessages.slice(-5) : [];
    const hasRecentFailure = recent.some((text) => typeof text === 'string' &&
      DEV_FAILURE_WORDS.some((word) => text.toLowerCase().includes(word)));
    return hasRecentFailure ? 'LEVEL_2' : 'LEVEL_0';
  }

  // 2.5 咨询式提问（如何发布 / 怎么提交 / 为啥要改…）：整句在问方法，
  // 且没有另一个明确“帮我做”的祈使分句 → 只读，不建卡。
  // 必须在槽位级联前判定，否则“发布”会被当成改动动词提前返回。
  const isConsultationQuery = isConsultation;
  if (isConsultationQuery && !hasAffirmativeEdit) {
    return 'LEVEL_0';
  }

  let highestLevel = 'LEVEL_0';
  let hasValidMutatingClause = false;

  for (const clause of clauses) {
    // 复合名词清洗
    let cleanClause = clause;
    for (const reg of COMPOUND_NOUN_PHRASES) {
      cleanClause = cleanClause.replace(reg, '');
    }

    const negIndex = negationIndex(cleanClause);
    // 否定只作用于它后面的动词；动词在否定词之前仍按改动算。
    // 关键修正：实体名词不再能绕过否定 —— “不要修改代码”曾被判为改动意图。
    const isNegated = (verbAt) => {
      if (negIndex < 0 || verbAt < 0 || verbAt < negIndex) return false;
      const between = cleanClause.slice(negIndex, verbAt);
      return !REAFFIRM_WORDS.some((w) => between.includes(w));
    };

    const mutatingAt = (() => {
      let best = -1;
      for (const w of mut) {
        const at = cleanClause.indexOf(String(w).toLowerCase());
        if (at >= 0 && (best < 0 || at < best)) best = at;
      }
      return best;
    })();

    // 如果子句包含改动动词，且该动词未被同子句否定词管住，判定为有效改动分句
    if (mutatingAt >= 0 && !isNegated(mutatingAt)) {
      hasValidMutatingClause = true;
      highestLevel = 'LEVEL_2';
      break;
    }

    if (eph.some((w) => clause.includes(String(w).toLowerCase()))) {
      if (highestLevel === 'LEVEL_0') highestLevel = 'LEVEL_1';
    }
  }

  if (hasValidMutatingClause) return 'LEVEL_2';

  // 3.5 否定祈使句兜底：只有**所有**分句都是否定祈使时才整句静默。
  //
  // 2026-12-01 FIX-3：原逻辑是 some()，导致“门禁通过了就拿我这句话实际触发一次
  // carlos，给我看任务卡；先别提交或推送”被压成 LEVEL_0 —— 前半句是明确指令，
  // 后半句只是安全边界。安全边界不得抵销前面的工作指令。
  const negatedCount = clauses.filter(negatedEditClause).length;
  if (!hasAffirmativeEdit && negatedCount > 0 && negatedCount === clauses.length) {
    return 'LEVEL_0';
  }

  // 4. 纯只读疑问引导词判断（若不含改动动词且无强烈质问标点，判定为 LEVEL_0）
  const hasDevFailure = /[?？!！]{2,}/.test(s) && DEV_FAILURE_WORDS.some((w) => s.includes(w));
  if (READONLY_QUESTION_PREFIXES.some((q) => s.startsWith(q.toLowerCase()) || s.includes(q.toLowerCase()))) {
    const hasMut = mut.some((w) => s.includes(String(w).toLowerCase()));
    if (!hasMut && !/[?？]{2,}/.test(message) && !hasDevFailure) {
      return 'LEVEL_0';
    }
  }

  if (highestLevel !== 'LEVEL_0') return highestLevel;

  // 5. 兜底只读意图判断（有开发失败上下文时不静默）
  // 5. 兜底只读意图判断（有开发失败上下文时不静默）
  //
  // 2026-12-01 FIX-4：只读词必须在**句首前 8 字内**或**独占一个短分句**才算只读引导。
  // 原逻辑全句 includes，导致「以当前源码…再评估 Phase 3 的必要性…完成代码、测试及文档」
  // 这种明确开发请求只因句中出现“评估”就被判只读（实测“评估”一词误杀 6 条）。
  const readOnlyAtHead = ro.some((w) => {
    const token = String(w).toLowerCase();
    const at = s.indexOf(token);
    if (at < 0) return false;
    if (at < 8) return true;
    // 或该词所在的单个分句本身很短（≤该词长度+4），说明是纯提问而不是长指令里的插词
    return clauses.some((c) => c.includes(token) && c.length <= token.length + 4);
  });
  if (readOnlyAtHead && !hasDevFailure) return 'LEVEL_0';

  return 'LEVEL_2';
}

function isReadOnlyIntent(message, context = {}) {
  return classifySideEffect(message, context) === 'LEVEL_0';
}

/**
 * 从用户原话与命中关键词推导一个粗粒度目标。
 * 引擎无法知道真实目标，因此这只是**占位推断**，必须由 Agent 确认或改写。
 */
function deriveGoal(message, matchedKeywords = []) {
  const text = String(message || '').trim();
  const head = text.split(/[\n\r。.;；!?！？]/)[0].trim();
  const kw = matchedKeywords.length ? `（命中：${matchedKeywords.join(', ')}）` : '';
  const base = head ? head.slice(0, 60) : '待补充目标';
  return `执行 Carlos 工作流任务：${base}${kw}`;
}

/**
 * 生成给 Agent 的补全指令（激活后的第一件事）。
 */
function buildActivationPrompt(result, goal, matchedKeywords, mode = 'auto') {
  const isAuto = mode === 'auto';
  return [
    isAuto ? '【Carlos 触发引擎已激活工作流】' : '【Carlos 触发引擎建议手动启动门禁】',
    '',
    `判定：${result.decision}（评分 ${result.score} / 置信度 ${result.confidence}）`,
    `命中关键词：${matchedKeywords.length ? matchedKeywords.join(', ') : '（无直接关键词命中）'}`,
    `推断目标（占位，需确认或改写）：${goal}`,
    '',
    isAuto
      ? '已完成：用户原话已留痕，占位任务卡已提交，会话已进入门禁状态。'
      : '尚未执行任何动作（未留痕、未开卡）—— 本次评分未达自动激活条件，请自行决定是否启动门禁。',
    '',
    '接下来请：',
    '1. 与用户确认上面的目标描述是否准确；',
    isAuto
      ? '2. 补齐 scope（只准改动的文件）、acceptance（可判定的验收标准）、verify.cmd（验证命令）；'
      : '2. 若决定启动门禁：先 flow_add_user_msg 留痕，再 flow_submit_requirement 提交任务卡（需含 scope / acceptance / verify.cmd）；',
    isAuto
      ? '3. 重新调用 flow_submit_requirement 提交完整任务卡（会替换占位卡）；'
      : '3. 再调用 flow_claim / flow_dispatch 派发。',
    isAuto
      ? '4. 再调用 flow_claim / flow_dispatch 派发。'
      : '',
    '',
    isAuto
      ? '注意：在 scope / acceptance / verify.cmd 补齐之前，flow_claim 与 flow_dispatch 会拒绝派发。'
      : '注意：本次建议不会自动提交任何卡片。',
  ].join('\n');
}

// ============ 状态管理 ============
class TriggerState {
  constructor(sessionId = 'default') {
    this.sessionId = sessionId;
    this.triggerHistory = [];
    this.sessionStartTime = Date.now();
    this.lastTriggerTime = 0;
    this.impressionCount = 0; // 关联 impressionId
    this.feedback = { positive: 0, negative: 0 }; // 用户反馈（持久化）
  }

  getSessionAgeHours() {
    return (Date.now() - this.sessionStartTime) / (1000 * 60 * 60);
  }

  save() {
    ensureHome();
    const target = statePathFor(this.sessionId);
    try {
      mkdirSync(dirname(target), { recursive: true });
    } catch { /* 目录已存在或不可写 */ }
    try {
      writeFileSync(target, JSON.stringify(this, null, 2));
    } catch (e) {
      // 状态落盘失败（如保留设备名、权限不足、磁盘满）不能让引擎整体崩掉：
      // 降级为「本次不持久化」，主流程继续。
      try {
        process.stderr.write(`[carlos-trigger] 状态保存失败（${this.sessionId}）：${e && e.message ? e.message : e}
`);
      } catch { /* stderr 不可写 */ }
    }
  }

  static load(sessionId = 'default') {
    const target = statePathFor(sessionId);
    if (existsSync(target)) {
      try {
        const loaded = JSON.parse(readFileSync(target, 'utf8'));
        const state = new TriggerState(sessionId);
        Object.assign(state, loaded);
        // sessionId 由调用方决定，不允许被持久化文件覆盖
        state.sessionId = sessionId;
        return state;
      } catch (e) {
        // 状态文件损坏时降级为新状态，不阻断主流程
      }
    }
    return new TriggerState(sessionId);
  }
}

// ============ L1: DynamicTriggerManager ============
class DynamicTriggerManager {
  constructor(state = null) {
    this.state = state || TriggerState.load();
    this.triggerCache = new Map();
  }

  /**
   * 计算当前动态触发上限
   * 基于会话时长、任务复杂度和历史触发频率
   *
   * 设计要点：
   * - 会话越长、任务越复杂 → 上限越高（允许更多触发）
   * - 近期触发越频繁 → 上限越低（收敛打扰），否则上限会被历史反向抬高而永不生效
   */
  calculateDynamicLimit(sessionComplexity = 1.0) {
    const sessionAge = this.state.getSessionAgeHours();
    const recentCount = this.countTriggersInWindow();

    // 上限 = 基础 + 会话时长增益 + 复杂度增益 - 近期频繁触发惩罚
    const rawLimit =
      config.baseTriggerLimit +
      (sessionAge * config.sessionLengthCoeff) +
      (sessionComplexity * config.complexityCoeff) -
      (recentCount * config.historyCoeff);

    const dynamicLimit = Math.max(1, Math.min(rawLimit, config.maxTriggerLimit));

    return Math.floor(dynamicLimit);
  }

  /**
   * 统计触发窗口内的实际触发次数（原始计数，用于上限判定）
   */
  countTriggersInWindow() {
    const windowStart = Date.now() - (config.triggerWindowMinutes * 60 * 1000);
    return this.state.triggerHistory.filter(t => t.timestamp > windowStart).length;
  }

  /**
   * 记录触发事件
   */
  recordTrigger(triggerData = {}) {
    this.state.triggerHistory.push({
      timestamp: Date.now(),
      impulseScore: triggerData.impulseScore || 0,
      context: triggerData.context || 'unknown',
      userResponse: triggerData.userResponse || 'pending',
      user_msg: triggerData.user_msg || (triggerData.context && triggerData.context.message) || null,
      ...triggerData,
    });

    this.state.lastTriggerTime = Date.now();
    this.state.impressionCount++;
    this.state.save();

    // 清理过期记录
    this.cleanupHistory();
  }

  /**
   * 清理过期历史数据
   */
  cleanupHistory() {
    const cutoff = Date.now() - (24 * 60 * 60 * 1000); // 24小时
    this.state.triggerHistory = this.state.triggerHistory.filter(
      t => t.timestamp > cutoff
    );
    this.state.save();
  }

  /**
   * 检查是否可以触发
   */
  canTrigger(sessionComplexity = 1.0) {
    // 检查最小时间间隔
    const timeSinceLastTrigger = Date.now() - this.state.lastTriggerTime;
    if (timeSinceLastTrigger < config.minTriggerIntervalSeconds * 1000) {
      return { can: false, reason: '时间间隔不足' };
    }

    // 检查动态上限：用窗口内的实际触发次数与上限比较
    const currentLimit = this.calculateDynamicLimit(sessionComplexity);
    const triggerCountInWindow = this.countTriggersInWindow();
    
    if (triggerCountInWindow >= currentLimit) {
      return { can: false, reason: `触发次数已达上限 (${triggerCountInWindow}/${currentLimit})` };
    }

    return { can: true, limit: currentLimit, count: triggerCountInWindow };
  }

  reset() {
    this.state.triggerHistory = [];
    this.state.lastTriggerTime = 0;
    this.state.save();
  }
}

// ============ L2: TriggerScorer ============
class TriggerScorer {
  constructor() {
    this.keywordIndex = new Map();
    this.buildKeywordIndex();
  }

  /**
   * 构建关键词索引
   */
  buildKeywordIndex() {
    Object.entries(config.keywordWeights).forEach(([keyword, weight]) => {
      this.keywordIndex.set(keyword.toLowerCase(), weight);
    });
  }

  /**
   * 计算关键词匹配分数
   */
  calculateKeywordScore(message) {
    const lowerMsg = message.toLowerCase();
    let score = 0;
    let matchedKeywords = [];

    this.keywordIndex.forEach((weight, keyword) => {
      if (lowerMsg.includes(keyword)) {
        score += weight;
        matchedKeywords.push(keyword);
      }
    });

    // 标准化到 0-50 范围
    const normalizedScore = Math.min(score * 5, 50);

    return {
      score: normalizedScore,
      matchedKeywords,
      maxKeywordScore: 50
    };
  }

  /**
   * 计算上下文相关性分数
   */
  calculateContextRelevance(message, context = {}) {
    // 简单实现：基于工作流相关关键词
    const workFlowKeywords = ['work', 'flow', 'dispatch', 'executor', 'auditor',
      '工作流', '门禁', '派发', '审计', '复核', '任务卡'];
    const lowerMsg = message.toLowerCase();
    
    let contextScore = 0;
    let matchedContext = [];
    
    workFlowKeywords.forEach(keyword => {
      if (lowerMsg.includes(keyword)) {
        contextScore += 3;
        matchedContext.push(keyword);
      }
    });

    // 基于上下文复杂度调整
    if (context.complexity) {
      contextScore *= context.complexity;
    }

    // 标准化到 0-30 范围
    const normalizedScore = Math.min(contextScore * 3, 30);

    return {
      score: normalizedScore,
      matchedContext,
      maxContextScore: 30
    };
  }

  /**
   * 计算用户意图分数
   *
   * @param {string} message 用户输入
   * @param {number} historyCount 当前会话的触发历史条数（由 L3 传入）
   *        —— 评分层不再自己去磁盘读状态，避免与 L1 读到不同会话
   */
  calculateUserIntent(message, historyCount = 0) {
    // 简单实现：基于用户行为模式
    const userIntentCandidates = {
      'workflow': ['dispatch', 'run', 'execute', 'trigger', 'start', '执行', '派发', '触发', '工作流', '门禁'],
      'automation': ['auto', 'automate', 'workflow', 'process', '自动', '流程', '调度'],
      'management': ['manage', 'control', 'monitor', 'track', '管理', '监控']
    };

    const lowerMsg = message.toLowerCase();
    let intentScore = 0;
    let intentType = 'generic';

    Object.entries(userIntentCandidates).forEach(([type, keywords]) => {
      const hasKeyword = keywords.some(k => lowerMsg.includes(k));
      if (hasKeyword) {
        intentScore += 20;
        intentType = type;
      }
    });

    // 基于会话历史调整（活跃用户意图分上浮）
    if (historyCount > 10) {
      intentScore *= 1.2; // 活跃用户
    }

    // 标准化到 0-20 范围
    const normalizedScore = Math.min(intentScore, 20);

    return {
      score: normalizedScore,
      intentType,
      maxIntentScore: 20
    };
  }

  /**
   * 计算情绪与怀疑度分数 (Sentiment & Doubt Scorer)
   *
   * @param {string} message 用户输入
   * @param {string[]} [recentMessages] 上下文最近历史消息（用于追问/疲劳强化）
   */
  calculateSentimentScore(message, recentMessages = []) {
    const lowerMsg = String(message || '').toLowerCase();
    let score = 0;
    let matchedPatterns = [];

    // 1. 词表匹配
    if (config.sentimentWeights) {
      Object.entries(config.sentimentWeights).forEach(([keyword, weight]) => {
        if (lowerMsg.includes(keyword.toLowerCase())) {
          score += weight;
          matchedPatterns.push(keyword);
        }
      });
    }

    // 2. 连续质问标点强化（如？？？、？？、！！！）
    if (/[?？]{2,}/.test(message)) {
      score += 15;
      matchedPatterns.push('连续问号');
    }
    if (/^[?？\s!！]+$/.test(message.trim())) {
      score += 15; // 纯标点质问刷屏
      matchedPatterns.push('标点刷屏');
    }

    // 3. 上下文反复追问强化：若上一轮也是质问/否定，追加怀疑权重 (+10)
    if (Array.isArray(recentMessages) && recentMessages.length > 0) {
      const lastMsg = String(recentMessages[recentMessages.length - 1] || '');
      if (/[?？]|不行|不对|怎么|为什么|搞什么|错误|改了没有|why|wrong|failing|error|broken|sure|again/i.test(lastMsg)) {
        score += 10;
        matchedPatterns.push('连续追问上下文');
      }
    }

    // 标准化到 0-40 范围
    const normalizedScore = Math.min(score, 40);

    return {
      score: normalizedScore,
      rawScore: score,
      matchedPatterns,
      level: normalizedScore >= 20 ? 'high_doubt' : (normalizedScore > 0 ? 'mild_doubt' : 'neutral'),
      maxSentimentScore: 40
    };
  }

  /**
   * 综合评分
   *
   * @param {string} message 用户输入
   * @param {object} context 上下文（complexity, recentMessages 等）
   * @param {number} historyCount 当前会话触发历史条数（由 L3 传入，保证与 L1 同会话）
   */
  calculateImpulseScore(message, context = {}, historyCount = 0) {
    const keywordResult = this.calculateKeywordScore(message);
    const contextResult = this.calculateContextRelevance(message, context);
    const intentResult = this.calculateUserIntent(message, historyCount);
    const sentimentResult = this.calculateSentimentScore(message, context.recentMessages || []);

    // 基础三项权重（保持与原基线完全一致，不压缩流程词权重）
    const baseScore = 
      keywordResult.score * (1 - config.contextRelevanceWeight - config.userIntentWeight) +
      contextResult.score * config.contextRelevanceWeight +
      intentResult.score * config.userIntentWeight;

    // 情绪与怀疑度额外叠加增益（0-15分），在用户不满或质问时为触发增力
    const sentimentBonus = (sentimentResult.score / (sentimentResult.maxSentimentScore || 40)) * 15;
    const totalScore = Math.min(100, Math.round(baseScore + sentimentBonus));

    return {
      score: totalScore,
      breakdown: {
        keyword: keywordResult,
        context: contextResult,
        intent: intentResult,
        sentiment: sentimentResult
      },
      confidence: this.calculateConfidence(keywordResult, contextResult, intentResult, sentimentResult)
    };
  }

  /**
   * 计算置信度
   */
  calculateConfidence(keyword, context, intent, sentiment = null) {
    const allMatched = keyword.matchedKeywords.length + 
                      context.matchedContext.length + 
                      (intent.intentType !== 'generic' ? 1 : 0) +
                      (sentiment && sentiment.matchedPatterns.length > 0 ? 1 : 0);
    
    if (allMatched === 0) return 0.3; // 低置信度
    if (allMatched <= 2) return 0.6;  // 中等置信度
    return 0.9; // 高置信度
  }
}

// ============ L3: TriggerDecisionEngine ============
class TriggerDecisionEngine {
  constructor(triggerManager = null, scorer = null, sessionId = null) {
    this.triggerManager = triggerManager || new DynamicTriggerManager();
    this.scorer = scorer || new TriggerScorer();
    // 会话维度：L1（上限/历史）与 L2（评分）必须读同一个会话，
    // 否则会出现「上限算的是 A 会话、历史算的是 B 会话」的串扰。
    this.sessionId = sessionId || (this.triggerManager && this.triggerManager.state && this.triggerManager.state.sessionId) || 'default';
  }

  /**
   * 主触发决策
   * 基于评分和动态上限决定是否触发
   *
   * @param {string} message 用户输入
   * @param {object} context 上下文
   * @param {string} [sessionId] 会话 ID；省略时使用引擎实例自己的会话
   */
  shouldTrigger(message, context = {}, sessionId = null) {
    // 会话统一到一处：显式传入 > 引擎实例会话 > default
    const sid = sessionId || this.sessionId;
    // 1. 先计算触发评分（即使被限流，评分与置信度也要如实返回，不能丢成 0/undefined）
    const historyCount = Array.isArray(this.triggerManager.state.triggerHistory)
      ? this.triggerManager.state.triggerHistory.length
      : 0;
    const impulseResult = this.scorer.calculateImpulseScore(message, context, historyCount);
    const score = impulseResult.score;

    // 2. 检查是否可以触发（上限和时间间隔）
    const complexity = Number(context.complexity) || 1.0;
    const canTrigger = this.triggerManager.canTrigger(complexity);
    if (!canTrigger.can) {
      const throttled = {
        shouldTrigger: false,
        reason: canTrigger.reason,
        score,
        confidence: impulseResult.confidence,
        breakdown: impulseResult.breakdown,
        decision: 'throttled',
        action: null,
      };
      // 被限流时不激活（决策不是 trigger）
      throttled.activationPlan = this.buildActivationPlan(throttled, message, sid, context);
      return throttled;
    }

    // 3. 决策逻辑
    let baseThreshold = score >= config.autoTriggerThreshold && impulseResult.confidence >= 0.8
      ? config.autoTriggerThreshold
      : config.triggerThreshold;

    // 情绪与怀疑度自适应：高怀疑度时（high_doubt）自动下调阈值 20%，让防线更敏锐
    const sentimentLevel = impulseResult.breakdown?.sentiment?.level;
    if (sentimentLevel === 'high_doubt') {
      baseThreshold = Math.max(8, baseThreshold - 5);
    }

    // 反馈学习：负反馈多 → 抬高触发阈值（更保守）；正反馈多 → 降低阈值（更灵敏）
    // 两个来源：当前会话即时反馈 + 配置持久化偏移
    const feedbackAdj = this.getFeedbackThresholdAdjustment() + (Number(config.feedbackThresholdOffset) || 0);
    const effectiveThreshold = Math.max(1, baseThreshold + feedbackAdj);

    let decision;
    let action = null;

    if (isReadOnlyIntent(message, context)) {
      decision = 'ignore';
      action = null;
    } else if (score >= effectiveThreshold) {
      decision = 'trigger';
      action = this.buildTriggerAction(impulseResult);
    } else if (score < config.lowConfidenceThreshold) {
      decision = 'ignore';
    } else {
      decision = 'review';
    }

    // 4. 记录触发历史
    if (decision === 'trigger') {
      this.triggerManager.recordTrigger({
        impulseScore: score,
        context,
        userResponse: 'pending'
      });
    }

    // 5. 空闲时异步调度自动归档（7天终态会话无感冷冻）
    try {
      import('./storage.js').then((m) => m.scheduleAutoPrune?.()).catch(() => {});
    } catch {}

    const outcome = {
      shouldTrigger: decision === 'trigger',
      decision,
      score,
      confidence: impulseResult.confidence,
      action,
      breakdown: impulseResult.breakdown,
      reason: decision === 'trigger'
        ? '触发评分达标'
        : (isReadOnlyIntent(message, context)
            ? '只读意图保护：检测为只读/排查咨询，免开卡打扰'
            : (decision === 'throttled'
                ? '时间间隔不足（限流中）'
                : (decision === 'review'
                    ? `评分${score}接近阈值${effectiveThreshold}（建议手动触发）`
                    : `评分${score}低于阈值${effectiveThreshold}`)))
    };
    // 决策 → 激活：把判定翻译成可执行的 MCP 动作序列
    outcome.activationPlan = this.buildActivationPlan(outcome, message, sid, context);
    return outcome;
  }

  /**
   * 构建触发动作
   */
  buildTriggerAction(impulseResult) {
    const { score, breakdown } = impulseResult;
    
    return {
      type: 'workflow_trigger',
      score,
      triggeredBy: breakdown.keyword.matchedKeywords.join(', '),
      confidence: impulseResult.confidence,
      // 自动档需要「分数达标」且「置信度足够」两道条件
      recommendedAction: (score >= config.autoTriggerThreshold && impulseResult.confidence >= 0.8) ? 'auto' : 'manual'
    };
  }

  /**
   * 构建激活计划（动态决策 → 判断 → 激活 的最后一跳）
   *
   * 判断层已经决定了「要不要触发」，这一层把决定翻译成**可执行的 MCP 动作序列**：
   *   - 自动步骤（auto: true）：参数完整，可直接执行
   *   - 引导步骤（auto: false）：需要 Agent 补齐字段后再执行
   *
   * 激活后不会直接放开派发：占位卡会被标记 activation_pending，
   * 在 scope / acceptance / verify.cmd 补齐之前，flow_claim / flow_dispatch 一律拒绝。
   */
  buildActivationPlan(result, message, sessionId = 'default', context = {}) {
    if (!result || result.decision !== 'trigger') {
      return { activated: false, reason: '决策不是 trigger，不激活' };
    }

    // 只读调研不进入工作流门禁（否则该会话永远无法解闸，见 isReadOnlyIntent 注释）
    if (isReadOnlyIntent(message, context)) {
      return {
        activated: false,
        reason: '只读调研意图，不进入工作流门禁（占位卡的待补项对只读任务永远无法满足）',
        decision: result.decision,
        score: result.score,
        confidence: result.confidence,
        steps: [],
        pendingFields: [],
      };
    }

    const matched = (result.breakdown && result.breakdown.keyword &&
      result.breakdown.keyword.matchedKeywords) || [];
    const goal = deriveGoal(message, matched);

    // 自动步骤 1：写入用户原话（quote 锚点的唯一数据源，必须先于开卡）
    const steps = [
      {
        tool: 'flow_add_user_msg',
        auto: true,
        reason: '写入用户原话，作为任务卡 quote 锚点校验的数据源',
        args: { sessionId, text: String(message || '') },
      },
      // 自动步骤 2：提交 read_only 占位卡 —— 会话进入「已留痕」门禁态
      {
        tool: 'flow_submit_requirement',
        auto: true,
        reason: '开卡：将会话置为已留痕状态，审计链记录 activation 事件',
        args: {
          sessionId,
          goal,
          quote: String(message || ''),
          scope: [],
          acceptance: [],
          confirmed: false,
          activation: true,
        },
      },
      // 引导步骤：Agent 补齐后重新提交完整卡
      {
        tool: 'flow_submit_requirement',
        auto: false,
        reason: '补齐字段后重新提交完整任务卡，替换占位卡',
        needsFill: ['scope', 'acceptance', 'verify.cmd'],
        args: {
          sessionId,
          goal,
          quote: String(message || ''),
          scope: ['<只准改动的文件>'],
          acceptance: ['<可判定的验收标准>'],
          verify: { cmd: '<验证命令>' },
          confirmed: false,
        },
      },
    ];

    return {
      activated: true,
      decision: result.decision,
      score: result.score,
      confidence: result.confidence,
      matchedKeywords: matched,
      goal,
      steps,
      pendingFields: ['scope', 'acceptance', 'verify.cmd'],
      prompt: buildActivationPrompt(
        result, goal, matched,
        (result.action && result.action.recommendedAction) === 'auto' ? 'auto' : 'manual'
      ),
    };
  }

  /**
   * 记录用户反馈（持久化到会话状态，进程退出也不丢）
   *
   * feedbackType: 'positive'（用户接受了这次触发）/ 'negative'（拒绝了）
   */
  recordFeedback(feedbackType) {
    const type = feedbackType === 'positive' ? 'positive' : 'negative';
    const state = this.triggerManager.state;
    if (!state.feedback) state.feedback = { positive: 0, negative: 0 };
    state.feedback[type] = (Number(state.feedback[type]) || 0) + 1;
    state.save();

    // 达到一个学习周期就自动更新阈值（之前是无调用点的死代码）
    const total = state.feedback.positive + state.feedback.negative;
    if (total >= config.feedbackLearningCycle) {
      this.updateFeedbackWeights();
    }
    return { ok: true, feedback: { ...state.feedback }, thresholdAdjustment: this.getFeedbackThresholdAdjustment() };
  }

  /**
   * 根据正/负反馈计算触发阈值的调整量
   * 负反馈多 → 抬高阈值（更保守）；正反馈多 → 降低阈值（更灵敏）
   */
  getFeedbackThresholdAdjustment() {
    const fb = this.triggerManager.state.feedback || { positive: 0, negative: 0 };
    const positive = Number(fb.positive) || 0;
    const negative = Number(fb.negative) || 0;
    const total = positive + negative;
    if (total === 0) return 0;
    // 净负反馈比例 → 调整量（范围约 [-learningRate*10, +learningRate*10]）
    const negativeRatio = negative / total;
    const adj = Math.round((negativeRatio - 0.5) * 2 * config.feedbackLearningRate * 10);
    // v3.6.0：自动学习只允许收紧 —— 正反馈多时可以降低阈值（更灵敏），
    // 负反馈多时**不再**自动抬高阈值（那是放宽），只作为“放松建议”的统计依据。
    return Math.min(0, adj);
  }

  /**
   * 更新反馈学习结果：把正/负反馈比写回配置里的阈值偏移
   */
  updateFeedbackWeights() {
    const fb = this.triggerManager.state.feedback || { positive: 0, negative: 0 };
    const total = (Number(fb.positive) || 0) + (Number(fb.negative) || 0);
    if (total === 0) return { ok: false, reason: '尚无反馈记录' };

    const negativeRatio = (Number(fb.negative) || 0) / total;
    // v3.6.0：负反馈占多数时只给出“放松建议”，不再自动写回配置抬高阈值。
    // 放松必须由用户在对话里显式确认后、通过用户自己的 trigger-config.json 生效。
    const suggested = Math.max(0, Math.round((negativeRatio - 0.5) * 2 * config.feedbackLearningRate * 10));
    return { ok: true, applied: false, suggestedThresholdOffset: suggested, positive: fb.positive, negative: fb.negative };
  }

  saveConfig() {
    ensureHome();
    writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  }

  /**
   * 从当前会话历史中提取代码文件路径（多轮上下文消解，供手机端简短指令继承）
   */
  resolveContextScope(sessionId, cwd = null) {
    if (!sessionId) return [];
    try {
      const hist = this.triggerManager.state;
      const recent = (hist.triggerHistory || []).slice(-10);
      const candidates = new Set();
      // 正则匹配源码相对路径（如 src/auth.js, client/carlos.js, package.json 等）
      const pathRegex = /(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]+/g;
      
      for (const item of recent) {
        const text = JSON.stringify(item);
        let m;
        while ((m = pathRegex.exec(text)) !== null) {
          const p = m[0];
          if (!p.startsWith('http://') && !p.startsWith('https://')) {
            candidates.add(p);
          }
        }
      }
      return Array.from(candidates);
    } catch {
      return [];
    }
  }

  /**
   * 检查并老化未派发的过期占位卡（与 TriggerEngine.canRetireAutoPlaceholder 同一口径）
   */
  checkPlaceholderExpiry(sessionId, state, opts = {}) {
    const verdict = canRetireAutoPlaceholder(state, opts);
    if (verdict.retire !== true) return { expired: false, reason: verdict.reason };
    return { expired: true, cardTs: verdict.cardTs, elapsedMs: verdict.ageMs };
  }

  /**
   * 获取触发统计
   */
  getStats() {
    return {
      totalTriggers: this.triggerManager.state.triggerHistory.length,
      currentLimit: this.triggerManager.calculateDynamicLimit(),
      recentActivity: this.triggerManager.state.triggerHistory.slice(-10)
    };
  }
}

// ============ 导出接口 ============
export { TriggerScorer, TriggerDecisionEngine, DynamicTriggerManager };

/**
 * 能否安全清退一张过期占位卡。
 *
 * 只在「可证明是自动触发产生、且从未被用户确认/认领/派发/写入」时才允许：
 * 任何一项证据缺失或不成立（包括字段缺失、NaN、负值、未来时间）均不退出。
 */
export function canRetireAutoPlaceholder(state, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const s = state && typeof state === 'object' ? state : null;
  if (!s || !s.card) return { retire: false, reason: 'no_card' };
  // 可信自动来源：老状态没有这个标记，宁可不清退（缺证据不退出）。
  if (s.activation_source !== 'auto_trigger') return { retire: false, reason: 'source_untrusted' };
  if (s.activation_activated !== true) return { retire: false, reason: 'not_activated' };
  if (!Array.isArray(s.activation_pending) || s.activation_pending.length === 0) {
    return { retire: false, reason: 'no_pending' };
  }
  // 严格数字零：缺失/NaN/负值/字符串都不算“未派发、未写入”。
  if (typeof s.dispatch_count !== 'number' || s.dispatch_count !== 0) return { retire: false, reason: 'dispatched' };
  if (typeof s.write_files !== 'number' || s.write_files !== 0) return { retire: false, reason: 'writes' };
  if (s.claimed !== false || s.claimed_role !== null) return { retire: false, reason: 'claimed' };
  if (s.confirmed === true) return { retire: false, reason: 'confirmed' };

  const card = s.card;
  if (card.confirmed === true) return { retire: false, reason: 'card_confirmed' };
  if (!Array.isArray(card.scope)) return { retire: false, reason: 'scope_unknown' };
  if (card.scope.length > 0) return { retire: false, reason: 'scope_filled' };
  if (!Array.isArray(card.acceptance)) return { retire: false, reason: 'acceptance_unknown' };
  if (card.acceptance.length > 0) return { retire: false, reason: 'acceptance_filled' };
  const verifyCmd = card.verify && typeof card.verify.cmd === 'string' ? card.verify.cmd.trim() : '';
  if (verifyCmd !== '') return { retire: false, reason: 'verify_filled' };

  const cardTs = s.card_ts;
  if (typeof cardTs !== 'number' || !Number.isFinite(cardTs) || cardTs <= 0) return { retire: false, reason: 'bad_ts' };
  // 未来时间（时钟漂移/手改）保守拒退，不给宽容窗口。
  if (cardTs > now) return { retire: false, reason: 'future_ts' };
  // 验证证据归属：last_verify 可能继承旧卡。属于当前卡或归属不明 → 拒退（不清历史换可退）。
  if (s.last_verify && typeof s.last_verify === 'object') {
    const lvTs = s.last_verify.card_ts;
    if (typeof lvTs !== 'number' || !Number.isFinite(lvTs)) {
      return { retire: false, reason: 'verify_evidence_unknown' };
    }
    if (lvTs === cardTs) return { retire: false, reason: 'verify_evidence_present' };
  }
  // 锁内复核：观察到的卡已被换成另一张，不能按旧判断清退。
  if (opts.expectedCardTs !== undefined && cardTs !== opts.expectedCardTs) {
    return { retire: false, reason: 'card_changed' };
  }
  const ttl = Number(config.placeholderTtlMs) || 300000;
  if (now - cardTs <= ttl) return { retire: false, reason: 'not_expired' };
  return { retire: true, cardTs, ageMs: now - cardTs, ttl };
}

/**
 * 兼容旧调用点：只做判定，不碰磁盘、不建引擎实例。
 */
export function checkPlaceholderExpiry(sessionId, state, opts = {}) {
  const verdict = canRetireAutoPlaceholder(state, opts);
  if (verdict.retire !== true) return { expired: false, reason: verdict.reason };
  return { expired: true, cardTs: verdict.cardTs, elapsedMs: verdict.ageMs };
}

export const TriggerEngine = {
  /**
   * 创建触发引擎实例
   */
  create(sessionId = 'default') {
    const state = TriggerState.load(sessionId);
    return new TriggerDecisionEngine(
      new DynamicTriggerManager(state),
      new TriggerScorer(),
      sessionId
    );
  },

  /**
   * 用户消息处理（单例模式）
   * sessionId 优先取 context.sessionId，默认 'default'
   */
  processUserMessage(message, context = {}) {
    const sessionId = context.sessionId || 'default';
    const engine = this.create(sessionId);
    return engine.shouldTrigger(message, context, sessionId);
  },

  /**
   * 获取当前配置
   */
  getConfig() {
    return { ...config };
  },

  /**
   * 语义副作用分级
   */
  classifySideEffect(message) {
    return classifySideEffect(message);
  },

  /**
   * 会话上下文路径提取
   */
  resolveContextScope(sessionId, cwd = null) {
    const engine = this.create(sessionId);
    return engine.resolveContextScope(sessionId, cwd);
  },

  /**
   * 检查占位卡是否老化
   */
  checkPlaceholderExpiry(sessionId, state, opts = {}) {
    return checkPlaceholderExpiry(sessionId, state, opts);
  },

  /**
   * 能否安全清退一张“纯自动、未确认、未派发、无写入”的过期占位卡。
   * 缺任何一项证据都返回 retire=false（宁可不退，也不误清用户任务）。
   * @param {object} state 会话状态
   * @param {{now?: number, expectedCardTs?: number}} [opts]
   */
  canRetireAutoPlaceholder(state, opts = {}) {
    return canRetireAutoPlaceholder(state, opts);
  },

  /**
   * 只读意图判定（供测试与外部查询）
   */
  isReadOnlyIntent(message) {
    return isReadOnlyIntent(message);
  },

  /**
   * 重置引擎状态
   * 默认只重置 'default' 会话；传 sessionId 可重置指定会话；
   * 传 '*' 重置全部会话（包含 trigger-state/ 目录下的所有会话文件）。
   */
  reset(sessionId = 'default') {
    if (sessionId === '*') {
      // 清空所有会话文件（默认会话 + trigger-state/ 目录）
      try { rmSync(DEFAULT_STATE_PATH, { force: true }); } catch { /* 不存在 */ }
      try {
        if (existsSync(STATE_DIR)) {
          for (const f of readdirSync(STATE_DIR)) {
            if (f.endsWith('.json')) {
              try { rmSync(join(STATE_DIR, f), { force: true }); } catch { /* 忽略 */ }
            }
          }
        }
      } catch { /* 目录不存在 */ }
      return { ok: true, scope: 'all' };
    }
    TriggerState.load(sessionId).reset();
    return { ok: true, scope: sessionId };
  },

  /**
   * 获取统计信息
   */
  getStats() {
    const engine = this.create();
    return engine.getStats();
  }
};

// ============ 命令行接口 ============
// import.meta.url 是 file:// URL，process.argv[1] 是本地路径，不能直接 endsWith 比较
const isCliEntry = (() => {
  try {
    const selfPath = fileURLToPath(import.meta.url);
    const entry = process.argv[1];
    return !!entry && resolve(selfPath) === resolve(entry);
  } catch {
    return false;
  }
})();

if (isCliEntry) {
  // 测试模式
  const testMessage = process.argv[2] || '运行 carlos 工作流';
  const context = { complexity: 1.2 };
  
  console.log('[Carlos Trigger] 测试模式');
  console.log('输入:', testMessage);

  const engine = TriggerEngine.create();
  const result = engine.shouldTrigger(testMessage, context);

  console.log('\n决策结果:');
  console.log('- 是否触发:', result.shouldTrigger ? '是' : '否');
  console.log('- 决策:', result.decision);
  console.log('- 评分:', result.score);
  console.log('- 置信度:', result.confidence);
  console.log('- 理由:', result.reason);

  if (result.action) {
    console.log('\n触发动作:');
    console.log('- 类型:', result.action.type);
    console.log('- 推荐操作:', result.action.recommendedAction);
  }
}

export default TriggerEngine;
