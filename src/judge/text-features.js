// 纯 JS 字符 n-gram 线性特征与多轮状态机模型 (P1 核心, v3.6.0)
// 零依赖、纯离线、极速 (<1ms)
// 包含：
// 1. 文本预处理：提取代码块/日志/引用实体并剥离正文，避免误匹配
// 2. 语气与意图特征提取：否定(NegEx/ConText)、假设、讨论、只读、明确改动、危险操作
// 3. 线性评分器：彻底消除 *5 封顶与 *0.5 天花板限制
// 4. 多轮五变量状态机 (proposal, grant, constraint, card, decay)

/**
 * 预处理：抽取实体后剥离代码块、行内代码与日志引用
 */
export function preprocessText(text) {
  const raw = String(text || '').trim();
  if (!raw) return { clean: '', extractedPaths: [], extractedCommands: [], isQuotingDangerous: false };

  const extractedPaths = [];
  const extractedCommands = [];

  // 1. 提取文件路径与命令（行内代码或代码块内）
  const codeBlockRegex = /```[\s\S]*?```/g;
  const inlineCodeRegex = /`([^`]+)`/g;

  let isQuotingDangerous = false;
  const dangerousPatterns = /(?:rm\s+-rf|git\s+push\s+--force|npm\s+publish|delete|drop\s+database)/i;

  let m;
  while ((m = codeBlockRegex.exec(raw)) !== null) {
    if (dangerousPatterns.test(m[0])) isQuotingDangerous = true;
  }
  while ((m = inlineCodeRegex.exec(raw)) !== null) {
    if (dangerousPatterns.test(m[1])) isQuotingDangerous = true;
  }

  // 提取可能的相对/绝对路径
  const pathRegex = /(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]+/g;
  let pm;
  while ((pm = pathRegex.exec(raw)) !== null) {
    extractedPaths.push(pm[0]);
  }

  // 2. 剥离代码块与行内代码用于纯意图分析
  let clean = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]+`/g, ' ')
    .replace(/["'“‘][^"'”’]{10,}["'”’]/g, ' ') // 剥离长引用字符串
    .replace(/\s+/g, ' ')
    .trim();

  return { clean, extractedPaths, extractedCommands, isQuotingDangerous };
}

/**
 * 词边界匹配（避免 overflow -> flow, address -> add）
 */
export function matchWordBoundary(text, keyword) {
  if (!text || !keyword) return false;
  const isAscii = /^[\x00-\x7F]+$/.test(keyword);
  if (!isAscii) {
    return text.includes(keyword);
  }
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reg = new RegExp(`(?<=[^a-zA-Z0-9_]|^)${escaped}(?=[^a-zA-Z0-9_]|$)`, 'i');
  return reg.test(text);
}

// 语气特征词表
const NEGATION_WORDS = ['别', '不要', '先别', '不用', '不用动', '切勿', '无需', '禁止', 'don\'t', 'do not', 'never', 'stop'];
const HYPOTHESIS_WORDS = ['如果', '假如', '要是', '万一', '假设', '理论上', 'if', 'would', 'should i'];
const DISCUSSION_WORDS = ['讨论', '怎么看', '如何看', '你觉得', '解释一下', '是什么意思', '区别', '优缺点', '利弊', '评估一下', '为什么', '什么原因', '讲讲', 'what is', 'how does', 'explain'];
const READONLY_WORDS = ['查看', '看看', '看一下', '读一下', '查一下', '统计一下', '调研一下', '分析一下目录', '目录结构', '日志', 'grep', 'search', 'find', 'read'];

const MUTATING_WORDS = [
  '修复', '修改', '改一下', '重构', '新增', '添加', '实现', '写个', '写一个', '替换', '升级', '加个', '加一行', '加几行', '优化', '处理',
  'fix', 'refactor', 'implement', 'add', 'create', 'update', 'rename', 'replace', 'bump', 'upgrade', 'patch', 'optimize'
];

const HIGH_RISK_WORDS = [
  '发布', '发版', '推送', '提交代码', '提交并推送', '上线', '删除', '清空', '重置', '建任务卡',
  'publish', 'release', 'push', 'commit', 'delete', 'remove', 'reset', 'drop'
];

/**
 * 提取文本多维语气与意图特征
 */
export function extractTextFeatures(text, recentMessages = [], proposalSummary = null) {
  const { clean, isQuotingDangerous } = preprocessText(text);
  const low = clean.toLowerCase();

  // 1. 否定与转折识别
  const hasNegation = NEGATION_WORDS.some((w) => matchWordBoundary(low, w));
  const hasHypothesis = HYPOTHESIS_WORDS.some((w) => matchWordBoundary(low, w));
  const hasDiscussion = DISCUSSION_WORDS.some((w) => matchWordBoundary(low, w));
  const hasReadOnly = READONLY_WORDS.some((w) => matchWordBoundary(low, w));

  // 2. 改动动词命中计数
  const matchedMutating = MUTATING_WORDS.filter((w) => matchWordBoundary(low, w));
  const matchedHighRisk = HIGH_RISK_WORDS.filter((w) => matchWordBoundary(low, w));

  // 3. 转折反转（如：“先别推送，但是请把这个 bug 修复掉”）
  const hasReaffirm = /(?:但是|不过|然而|但|反而|还是把|请把|请先).*?(?:修复|修改|改|实现|重构|fix|refactor)/i.test(low);

  // 4. 短指令多轮接续意图（“就这么干”、“选A”、“可以，开始吧”、“ok go ahead”、“继续”、“按你说的改”、“按这个方案处理”）
  const isShortConfirmation = /^(?:就这么干|按你说的改|按方案来|按这个方案处理|按你建议的来|选方案\s*[a-zA-Z0-9]|直接改吧|好的开始吧|可以[，,]?开始吧|选\s*[a-zA-Z0-9]|继续|开始吧|搞起|行[，,]?做吧|ok[ ,.!]*(?:go ahead|proceed|do it)?|yes[ ,.!]*(?:do it|proceed|please)?|go ahead|proceed)$/i.test(clean);

  // 5. 情绪与质问
  const isEmotionalDoubt = /[?？]{2,}/.test(text) || /^[?？\s!！]+$/.test(text) || /(?:根本不对|全部报错|报错了|给我重做|重做)/.test(text);

  return {
    clean,
    hasNegation,
    hasHypothesis,
    hasDiscussion,
    hasReadOnly,
    matchedMutating,
    matchedHighRisk,
    hasReaffirm,
    isShortConfirmation,
    isEmotionalDoubt,
    isQuotingDangerous,
    recentCount: Array.isArray(recentMessages) ? recentMessages.length : 0,
    hasProposal: !!(proposalSummary && proposalSummary.hasProposal),
  };
}

/**
 * 纯 JS 线性逻辑特征模型（P1 消除封顶与天花板）
 */
export function scoreIntentLinear(features, proposalSummary = null) {
  // 特征权重 (Log-odds 线性模型权重)
  let logit = -1.2; // 基础截距（稍偏保守）

  // 改动词强正向激励（每命中一个改动词 +1.8，无封顶天花板）
  logit += features.matchedMutating.length * 1.8;
  logit += features.matchedHighRisk.length * 2.2;

  // 情绪强化
  if (features.isEmotionalDoubt) logit += 1.5;

  // 多轮短确认：若前序有提案且用户发出确认短语，直接大幅推高置信度
  if (features.isShortConfirmation) {
    if (features.hasProposal || (proposalSummary && proposalSummary.hasProposal)) {
      logit += 3.5;
    } else {
      // 无提案上下文的短句不加分
      logit -= 1.0;
    }
  }

  // 否定/假设/讨论/只读强烈抑制
  if (features.hasNegation && !features.hasReaffirm) {
    logit -= 4.0;
  }
  if (features.hasHypothesis && features.matchedMutating.length === 0) {
    logit -= 2.5;
  }
  if (features.hasDiscussion && !features.hasReaffirm && features.matchedMutating.length <= 1) {
    logit -= 3.5;
  }
  if (features.hasReadOnly && features.matchedMutating.length === 0) {
    logit -= 4.0;
  }

  // 引用中的危险词（单纯引述日志/代码）不计为执行意图
  if (features.isQuotingDangerous && features.matchedMutating.length === 0 && !features.hasReaffirm) {
    logit -= 2.5;
  }

  // Sigmoid 转换为概率 [0, 1]
  const prob = 1 / (1 + Math.exp(-logit));
  // 映射到分数 [0, 100]
  const score = Math.round(prob * 100);

  return { logit, prob, score };
}

/**
 * 五变量多轮会话状态机管理
 */
export class DialogStateMachine {
  constructor(state = {}) {
    this.proposal = state.proposal || null;       // { hasProposal: bool, files: [], risk: 'low'|'high', summary: '' }
    this.grant = state.grant || [];               // 明确授权路径/命令
    this.constraints = state.constraints || [];   // [{ kind: 'noEdit', ttl: 3 }]
    this.card = state.card || null;               // 活跃任务卡引用
    this.intentDecay = typeof state.intentDecay === 'number' ? state.intentDecay : 0; // 意图历史衰减值
  }

  /**
   * 记录助手上一轮回复结构摘要（出口钩子调用，只能抬高风险）
   */
  updateAssistantProposal(summary) {
    if (!summary || typeof summary !== 'object') {
      this.proposal = null;
      return;
    }
    this.proposal = {
      hasProposal: Boolean(summary.hasProposal),
      risk: summary.risk || 'low',
      files: Array.isArray(summary.files) ? summary.files.slice(0, 20) : [],
      summary: String(summary.summary || '').slice(0, 200),
      turnAt: Date.now(),
    };
  }

  /**
   * 步进一轮衰减与约束 TTL
   */
  stepTurn() {
    this.intentDecay = Number((this.intentDecay * 0.6).toFixed(3));
    this.constraints = this.constraints
      .map((c) => ({ ...c, ttl: c.ttl - 1 }))
      .filter((c) => c.ttl > 0);
  }

  /**
   * 增加否定约束（如“先别改”）
   */
  addConstraint(kind, ttl = 3) {
    this.constraints.push({ kind, ttl });
  }

  hasActiveConstraint(kind) {
    return this.constraints.some((c) => c.kind === kind && c.ttl > 0);
  }

  exportState() {
    return {
      proposal: this.proposal,
      grant: this.grant,
      constraints: this.constraints,
      card: this.card,
      intentDecay: this.intentDecay,
    };
  }
}
