// 纯 JS 字符 n-gram 线性特征与多轮状态机模型（v3.6.0 起；v3.6.1 补任务形态/代码实体/进度询问特征并接入触发主链路）
// 零依赖、纯离线、极速 (<1ms)
// 包含：
// 1. 文本预处理：提取代码块/日志/引用实体并剥离正文，避免误匹配
// 2. 语气与意图特征提取：否定(NegEx/ConText)、假设、讨论、只读、明确改动、危险操作
// 3. 任务形态特征（v3.6.1）：非代码形态（视频/图片/话术/外呼/设计方案…）、强/弱代码实体、进度询问、短确认
// 4. 线性评分器：logit 加性模型，无 *5 封顶与 *0.5 天花板限制
// 5. 多轮五变量状态机 (proposal, grant, constraint, card, decay)，以及只靠 recentMessages 推断“方案语境”的保守推断器
//
// 红线：本模块只给“是否像一次工程改动请求”的概率与抑制建议，**永远不产生任何放行/授权**。
// 触发只意味着“开始留痕与进入门禁”，不决定能改哪些文件。

/**
 * 预处理：抽取实体后剥离代码块、行内代码与日志引用
 */
export function preprocessText(text) {
  const raw = String(text || '').trim();
  if (!raw) return { clean: '', extractedPaths: [], extractedCommands: [], isQuotingDangerous: false, hasCodeSpan: false };

  const extractedPaths = [];
  const extractedCommands = [];

  // 1. 提取文件路径与命令（行内代码或代码块内）
  const codeBlockRegex = /```[\s\S]*?```/g;
  const inlineCodeRegex = /`([^`]+)`/g;

  let isQuotingDangerous = false;
  let hasCodeSpan = false;
  const dangerousPatterns = /(?:rm\s+-rf|git\s+push\s+--force|npm\s+publish|delete|drop\s+database)/i;

  let m;
  while ((m = codeBlockRegex.exec(raw)) !== null) {
    hasCodeSpan = true;
    if (dangerousPatterns.test(m[0])) isQuotingDangerous = true;
  }
  while ((m = inlineCodeRegex.exec(raw)) !== null) {
    // 行内代码只有“长得像代码”（含括号/点/下划线/斜杠）才算代码实体，单个普通词加反引号不算。
    if (/[()._/\\\-=<>]/.test(m[1])) hasCodeSpan = true;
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

  return { clean, extractedPaths, extractedCommands, isQuotingDangerous, hasCodeSpan };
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

// ============ 语气特征词表 ============
const NEGATION_WORDS = ['别', '不要', '先别', '不用', '不用动', '切勿', '无需', '禁止', 'don\'t', 'do not', 'never', 'stop'];
const HYPOTHESIS_WORDS = ['如果', '假如', '要是', '万一', '假设', '理论上', 'if', 'would', 'should i'];
const DISCUSSION_WORDS = ['讨论', '怎么看', '如何看', '你觉得', '解释一下', '是什么意思', '区别', '优缺点', '利弊', '评估一下', '为什么', '什么原因', '讲讲', '怎么理解', '怎么办', '什么问题', '分几步', '哪些', 'what is', 'how does', 'explain'];
const READONLY_WORDS = ['查看', '看看', '看一下', '看一眼', '读一下', '查一下', '统计一下', '调研一下', '分析一下目录', '目录结构', '日志', '阅读', '告诉我', '统计', '搜索', '问问', '请问', '请教', '复盘', 'grep', 'search', 'find', 'read'];

// 祈使/请求口吻：明确在“请你做”而不是在聊。单独算一条触发证据（仍不够触发，只是不再被“证据不足封顶”压住）。
const IMPERATIVE_CUE = /(帮我|帮忙|请(?!问|教|解释|说明|告诉|分析|讲)|麻烦|替我|给我(?:改|修|做|写|弄|处理|实现|调整|优化)|直接|立即|马上|务必|必须|把[^，。,.]{1,20}(?:改|换|删|加|写|修|推|发|提|升级|替换|拆|重构)|please|could you|can you|go ahead|能不能(?:帮|给|把)|可不可以(?:帮|给|把))/i;

// 代码标识符（驼峰/下划线/函数调用）：getUser、fetch_user、foo()——出现即说明在谈代码对象。
const CODE_IDENT_RE = /\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[a-z0-9]+_[a-z0-9_]+\b|\b\w+\(\)/;

// ============ 改动动词（分强弱两档）============
// 强改动动词：本身就明确表示“要改东西”。
const STRONG_MUTATING_WORDS = [
  '修复', '修改', '改一下', '改下', '改改', '重构', '新增', '添加', '实现', '写个', '写一个', '替换', '升级', '加个', '加一行', '加几行',
  '创建', '新建', '迁移', '补充', '补齐', '解决', '改成', '改为', '换成', '接入', '落地', '拆分', '抽离', '封装', '重写', '改造',
  '修一下', '修掉', '改掉', '改好', '修好', '回滚', '部署',
  'fix', 'refactor', 'implement', 'add', 'create', 'rename', 'replace', 'bump', 'upgrade', 'patch', 'migrate', 'rewrite', 'deploy'
];

// 弱改动动词：在非工程语境里极常见（优化文案、处理流程、设计方案、更新理解），单独出现信息量低，权重远小于强动词。
const WEAK_MUTATING_WORDS = [
  '优化', '处理', '更新', '设计', '整理', '提升', '调整', '完善',
  'update', 'optimize', 'improve', 'design'
];

// 兼容旧导出语义：改动动词总表（强 + 弱）。
const MUTATING_WORDS = [...STRONG_MUTATING_WORDS, ...WEAK_MUTATING_WORDS];

const HIGH_RISK_WORDS = [
  '发布', '发版', '推送', '提交代码', '提交并推送', '上线', '删除', '清空', '重置', '建任务卡',
  'publish', 'release', 'push', 'commit', 'delete', 'remove', 'reset', 'drop'
];

// ============ 任务形态（v3.6.1 / 05 方案 T6、T9）============
// 非代码形态词：视频/音频/图片/文案/话术/外呼/PPT/海报/图表/设计方案……
// 命中且**没有强代码实体**时，消息属于“设计/媒体/文档类需求”，不应自动开代码门禁卡。
// 业务数据/运营材料形态：报表、对账、客户名单、工单、回访数据等业务整理请求，
// 无强代码实体且无工程上下文（弱实体/高风险动作/工具命令）时不自动开卡。
const BUSINESS_DATA_FORM_WORDS = [
  '报表', '数据报表', '统计报表', '财务报表', '对账', '对账单', '客户名单', '客户数据', '客户回访', '回访数据', '回访记录',
  '工单', '工单数据', '销售数据', '运营数据', '财务数据', '订单数据', '库存数据', '考勤数据', '数据核对', '名单核对',
  '数据整理', '表格整理', '销售报表', '运营报表',
];
const NON_CODE_FORM_WORDS = [
  '视频', '音频', '图片', '图像', '照片', '文案', '话术', '外呼', 'ppt', '幻灯片', '海报', '图表', '设计方案',
  '邀约', '招聘', '简历', '邮件', '公众号', '朋友圈', '配音', '字幕', '剪辑', '封面', '插画', '分镜', '口播', '对比图', '宣传', '营销方案',
  // 文档类形态：只收**明确的非代码文档体裁**（使用说明/操作手册/说明书/培训材料/纪要/周报…）。
  // 刻意不收单独的“文档”二字：“修改 src/a.js 并更新文档”是带代码的混合请求，不能因为出现“文档”就被屏蔽；
  // 即便命中这些体裁词，只要同时有强代码实体（路径/后缀/bug/函数/接口…）或显式门禁词，同样豁免。
  '使用说明', '说明文档', '操作手册', '用户手册', '用户指南', '说明书', '培训材料', '白皮书', '会议纪要', '周报', '日报', '述职报告', '宣传册',
  ...BUSINESS_DATA_FORM_WORDS,
];

// 强代码实体：出现即说明确在谈工程对象。用于 ① 豁免非代码形态抑制 ② 触发证据。
// 刻意保守：宁可少收，也不让“话术里恰好有个‘接口’”绕过抑制——所以只收明确的工程名词/工具名。
const STRONG_CODE_ENTITY_WORDS = [
  'bug', '报错', '堆栈', '函数', '接口', '代码', '源码', '仓库', '分支', '依赖', '编译', '中间件', '数据库',
  '配置文件', '组件', '正则', '变量', '算法', '类型错误', '空指针', '并发', '竞争', '迁移脚本',
  'git', 'npm', 'pnpm', 'yarn', 'api', 'sdk', 'commit', 'merge', 'rebase', 'diff', 'pr', 'ci', 'docker', 'lint', 'mcp', 'hook', 'stack trace',
  'service', 'controller', 'middleware', 'endpoint', 'schema', 'json', 'sql', 'regex', 'webpack', 'typescript', 'javascript', 'python', 'node',
  'codebase', 'repo', 'repository', 'function', 'method', 'race condition', 'deadlock', 'null pointer', 'memory leak', 'exception', 'http client',
];

// 强代码文件后缀：`foo.js`、`src/a.ts`、`package.json`
const CODE_FILE_EXT = /\b[\w-]+\.(?:js|mjs|cjs|jsx|ts|tsx|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|rb|sh|ps1|cmd|bat|sql|json|yaml|yml|toml|vue|css|html)\b/i;

// 弱代码实体：工程里常见，但在非工程语境里同样常见（“功能/模块/脚本/文档/配置/版本/目录”）。
// 只作为触发证据，**不**能豁免非代码形态抑制；脚本仅在没有非代码形态词时才算（视频脚本/话术脚本不是代码）。
// 测试类词（单测/单元测试/测试用例…）也归弱实体：“写一个单元测试”这种一句话请求信息量不足，不自动开卡。
const WEAK_CODE_ENTITY_WORDS = ['模块', '功能', '文件', '配置', '版本', '目录', '日志', '测试', '脚本', '文档', '逻辑', '参数', '校验', '服务', '页面', '单测', '单元测试', '测试用例', '回归测试', '基准测试', 'unit test', 'test case'];

// 进度询问：“现在什么进度了/做到哪了/好了没/status?”——只是问状态，不是新的改动请求。
const PROGRESS_QUERY = /(什么进度|进度(?:如何|怎么样|怎样|到哪|咋样|呢)|做到哪(?:了|儿)|完成(?:了)?(?:没|吗|多少)|怎么样了|好了(?:没|吗)|搞定了(?:吗|没)|有结果了(?:吗|没)|结果呢$|状态如何|还(?:要|需要)多久|how(?:'s| is) it going|any (?:update|progress)|are you done|done yet|^status\??$)/i;

// 带这些词的“进度”问句其实是在质问交付结果，不能当成单纯问状态。
const PROGRESS_FAIL_CUE = /(报错|失败|没变|没改|不对|错了|坏了|崩|为什么|怎么还|根本)/;

// 明确的 Carlos 工作流显式调用词：命中则说明用户就是要走门禁，非代码形态抑制不得拦截。
// 裸词「门禁 / 工作流」不豁免业务数据形态抑制。
const EXPLICIT_WORKFLOW_WORDS = ['carlos', '任务卡', '派发', '子代理', 'dispatch', 'executor', 'auditor'];

// 短确认（“就这么干/继续/选 A/ok go ahead”）：只有存在方案语境才有意义。
const SHORT_CONFIRM_RE = /^(?:就这么干|就按这个来|按你说的改|按方案来|按这个方案处理|按你建议的来|按计划来|选方案\s*[a-zA-Z0-9一二三四五六七八九十]+|直接改吧|好的?[，,]?\s*开始吧|可以[，,]?\s*开始吧|选\s*[a-zA-Z0-9一二三四五六七八九十]+|继续|开始吧|开始搞吧|搞起|搞吧|动手吧|上吧|照做|行[，,]?\s*做吧|做吧|没问题[，,]?\s*(?:开始|做|改)?吧?|同意|批准|ok[ ,.!]*(?:go ahead|proceed|do it)?|yes[ ,.!]*(?:do it|proceed|please)?|go ahead|proceed)[。.!！~\s]*$/i;
// 真实对话里的方案选择（“用 uiautomation + 方案 B”“用方案1吧”“就按方案 B”）：必须同时存在方案语境，
// 无语境时仍按普通短句低分，不会仅因出现“方案”就开卡。
const SHORT_CONFIRM_SELECTION_RE = /^(?:(?:用|采用|选|就|按|按照|照)[^，。！？；\n]{0,48}?(?:方案|选项)\s*[A-Za-z0-9一二三四五六七八九十]+[^，。！？；\n]{0,16}|(?:方案|选项)\s*[A-Za-z0-9一二三四五六七八九十]+(?:吧|就行|即可|可以|开始|直接|做|改)?)[。.!！~\s]*$/i;
// 日常口语里的接续短句（“改下”“可以”“在试试”“你你全部测试下”）：只有上一轮确实给了方案/改动建议时才算确认。
const SHORT_CONFIRM_TERSE_RE = /^(?:(?:改下|改一下|修改下|修改一下|调整下|调整一下|优化下|优化一下|修复下|修复一下|改改|弄下|弄一下|处理下|处理一下|更新下|更新一下)|(?:再|在|重新)?(?:试试?|试一下|试下)(?:看)?|你{0,3}(?:先|就|再|在)?(?:全部|全都|都|全|挨个)?(?:测试|测|验证)(?:一下|下|一?遍|试试?看?)?|(?:那|那就|先|再)?(?:跑|执行|走)(?:一下|一个|下|一遍)?(?:完整|整个)?(?:全流程|流程)(?:[^，。！？]{0,16})?(?:试试?看?)?)(?:[吧呗了呀啊])?[。.!！~\s]*$/i;

// 方案/计划语境标记（用于只靠 recentMessages 推断“上一轮是否真有方案”）
const PROPOSAL_MARKER_RE = /(方案|建议|计划|我(?:将|会|来|打算|准备)|准备(?:去)?(?:改|修|重构|新增)|需要(?:改|修改|调整|改动)|涉及|将(?:会)?(?:修改|重构|新增|改)|是否(?:执行|继续|开始|立即)|要不要我|可以吗|你看|proceed\??|shall i|i will|i'll|plan:|选哪个|需要你确认|还需要我|下一步.{0,30}(?:确认|选择|执行)|已完成\s*\d+\s*\/\s*\d+|剩下.{0,30}(?:没|未)改|还没改|未完成)/i;


/**
 * 否定词识别：单字「别」必须排除“特别/区别/差别/别人/别的…”这类复合词里的「别」，其余沿用词表。
 */
function hasNegationWord(low) {
  for (const w of NEGATION_WORDS) {
    if (w === '别') {
      if (/(?<![特区差分辨类个性告道识离国级派惜送])别(?!人|的|处|致|扭|墅|名|样|称|针)/.test(low)) return true;
      continue;
    }
    if (matchWordBoundary(low, w)) return true;
  }
  return false;
}

/**
 * 只靠 recentMessages 推断“方案语境”（宿主没有 proposal 字段时的唯一真实来源）。
 *
 * 保守规则：看最近 5 条（最新优先）；必须同时出现 ① 方案/计划/继续类标记 ② 改动动词或代码路径/强代码实体，
 * 才认为存在方案语境；任何一项缺失都返回 null（不乱造授权）。
 * 注意：recentMessages 只用于“触发判断”，**不是修改授权**，这里推断出的方案绝不进入任务卡 scope。
 */
export function inferProposalFromRecent(recentMessages) {
  if (!Array.isArray(recentMessages) || recentMessages.length === 0) return null;
  const tail = recentMessages.slice(-5).map((t) => String(t || '')).filter(Boolean).reverse();
  for (const text of tail) {
    if (!PROPOSAL_MARKER_RE.test(text)) continue;
    const { clean, extractedPaths } = preprocessText(text);
    const low = clean.toLowerCase();
    const hasVerb = MUTATING_WORDS.some((w) => matchWordBoundary(low, w)) || HIGH_RISK_WORDS.some((w) => matchWordBoundary(low, w)) || /改/.test(low);
    const hasEntity = extractedPaths.length > 0 || CODE_FILE_EXT.test(text) || STRONG_CODE_ENTITY_WORDS.some((w) => matchWordBoundary(low, w));
    if (!hasVerb && !hasEntity) continue;
    const risk = HIGH_RISK_WORDS.some((w) => matchWordBoundary(low, w)) ? 'high' : 'medium';
    return { hasProposal: true, risk, files: extractedPaths.slice(0, 20), summary: clean.slice(0, 200), source: 'recent_messages' };
  }
  return null;
}

/**
 * 任务形态嗅探（05 方案 T6）：判断一条消息是不是“非代码形态且没有强代码实体”的设计/媒体/文档类需求。
 * 返回详细依据，供触发器做 LEVEL_0 降级与评分抑制；高风险工程明确规则（强实体、显式 Carlos 工作流词）永远豁免。
 */
export function detectTaskForm(text) {
  const raw = String(text || '');
  const { clean, extractedPaths, hasCodeSpan } = preprocessText(raw);
  const low = clean.toLowerCase();
  const rawLow = raw.toLowerCase();

  const nonCodeHits = NON_CODE_FORM_WORDS.filter((w) => matchWordBoundary(low, w));
  const strongEntityHits = STRONG_CODE_ENTITY_WORDS.filter((w) => matchWordBoundary(rawLow, w));
  const hasFilePath = extractedPaths.length > 0 || CODE_FILE_EXT.test(raw);
  const explicitWorkflow = EXPLICIT_WORKFLOW_WORDS.some((w) => matchWordBoundary(low, w));
  // “脚本”只有在没有非代码形态词时才算弱实体；这里统计的是强实体，故不含脚本。
  const hasIdentifier = CODE_IDENT_RE.test(raw);
  const hasStrongEntity = strongEntityHits.length > 0 || hasFilePath || hasCodeSpan || hasIdentifier;
  // 业务数据形态只在“纯业务语境”下抑制；命中工程弱实体或高风险交付动作/显式工具词时仍按工程请求处理。
  const businessOnly = nonCodeHits.length > 0 && nonCodeHits.every((w) => BUSINESS_DATA_FORM_WORDS.includes(w));
  const engineeringCue = businessOnly && (
    WEAK_CODE_ENTITY_WORDS.some((w) => {
      if (w === '脚本' && nonCodeHits.some((x) => x !== '脚本')) return false;
      return matchWordBoundary(low, w);
    }) ||
    HIGH_RISK_WORDS.some((w) => matchWordBoundary(low, w)) ||
    explicitWorkflow
  );
  const nonCodeNoEntity = nonCodeHits.length > 0 && !hasStrongEntity && !explicitWorkflow && !engineeringCue;

  return {
    nonCodeHits,
    strongEntityHits,
    hasFilePath,
    hasCodeSpan,
    hasIdentifier,
    explicitWorkflow,
    hasStrongEntity,
    nonCodeNoEntity,
  };
}

// 独立出现的“改/弄”（如“只改 src/a.js”“改这个文件”）：排除“改进/改善/改下/改好”等已由词表覆盖或非改动的词。
const BARE_EDIT_RE = /(?:^|[，,。；;：:\s]|只|先|再|请|帮我|给我|麻烦|把|能|可以|直接|立即|马上)(?:改|弄)(?![变进善错天期名正装动下一成掉好为])/i;
const ACTION_NOUN_RE = /(?:改造|修改|优化|设计|重构|实现|测试|验证|升级|迁移|更新|发布|开发|研发)(?:方案|计划|建议|思路|步骤|说明|清单|指南|文档|报告)/gi;

function clauseNegationIndex(clause) {
  let best = -1;
  const low = String(clause || '').toLowerCase();
  for (const w of NEGATION_WORDS) {
    let idx = -1;
    if (w === '别') {
      const m = /(?<![特区差分辨类个性告道识离国级派惜送])别(?!人|的|处|致|扭|墅|名|样|称|针)/.exec(low);
      if (m) idx = m.index;
    } else {
      idx = low.indexOf(w.toLowerCase());
    }
    if (idx >= 0 && (best < 0 || idx < best)) best = idx;
  }
  return best;
}

function firstActionVerbIndex(clause) {
  let best = -1;
  for (const w of [...STRONG_MUTATING_WORDS, ...HIGH_RISK_WORDS]) {
    const i = clause.indexOf(String(w).toLowerCase());
    if (i >= 0 && (best < 0 || i < best)) best = i;
  }
  if (BARE_EDIT_RE.test(clause)) {
    const i = clause.search(BARE_EDIT_RE);
    if (i >= 0 && (best < 0 || i < best)) best = i;
  }
  return best;
}

/**
 * 是否有肯定式改动分句（否定只作用于它所在分句里的后续动词）。
 * 例：“修复这个 bug，不要提交”仍有肯定分句“修复这个 bug”；
 * “先别改代码，给我一个改造方案”中的“改造方案”是名词短语，不算改动请求。
 */
function hasAffirmativeActionClause(low) {
  const actionText = String(low || '').replace(ACTION_NOUN_RE, ' ');
  const clauses = actionText.split(/[，,。；;！!？?\n]+|(?:但是|不过|然而|但|而是)/).map((c) => c.trim()).filter(Boolean);
  for (const clause of clauses) {
    const vi = firstActionVerbIndex(clause);
    if (vi < 0) continue;
    const ni = clauseNegationIndex(clause);
    if (ni < 0 || vi < ni) return true;
  }
  return false;
}

/**
 * 提取文本多维语气与意图特征
 *
 * @param {string} text 用户本轮原文
 * @param {string[]} [recentMessages] 宿主提供的最近消息（真实原话）
 * @param {object|null} [proposalSummary] 显式方案摘要（宿主没有此字段时为空，由 recentMessages 保守推断）
 */
export function extractTextFeatures(text, recentMessages = [], proposalSummary = null) {
  const { clean, isQuotingDangerous } = preprocessText(text);
  const low = clean.toLowerCase();
  const form = detectTaskForm(text);

  // 1. 否定与转折识别
  const hasNegation = hasNegationWord(low);
  const hasHypothesis = HYPOTHESIS_WORDS.some((w) => matchWordBoundary(low, w));
  const hasDiscussion = DISCUSSION_WORDS.some((w) => matchWordBoundary(low, w));
  const hasReadOnly = READONLY_WORDS.some((w) => matchWordBoundary(low, w));

  // 2. 改动动词命中计数（强/弱分开）；“只改 a.js/改这个文件”的裸“改”也算强改动
  const matchedStrongMutating = STRONG_MUTATING_WORDS.filter((w) => matchWordBoundary(low, w));
  const matchedWeakMutating = WEAK_MUTATING_WORDS.filter((w) => matchWordBoundary(low, w));
  // 裸“改/弄”属于弱动词：有路径/强实体等第二证据才抬到触发线，避免“直接改吧”无上下文误触
  if (BARE_EDIT_RE.test(low) && !matchedStrongMutating.includes('改') && !matchedWeakMutating.includes('改')) matchedWeakMutating.push('改');
  const matchedMutating = [...matchedStrongMutating, ...matchedWeakMutating];
  const matchedHighRisk = HIGH_RISK_WORDS.filter((w) => matchWordBoundary(low, w));
  const hasAffirmativeAction = hasAffirmativeActionClause(low);

  // 3. 转折反转（如：“先别推送，但是请把这个 bug 修复掉”）
  const hasReaffirm = /(?:但是|不过|然而|但|反而|还是把|请把|请先).*?(?:修复|修改|改|实现|重构|fix|refactor)/i.test(low);

  // 4. 代码实体与任务形态
  const weakEntityHits = WEAK_CODE_ENTITY_WORDS.filter((w) => {
    if (w === '脚本' && form.nonCodeHits.length > 0) return false; // 视频脚本/话术脚本不是代码
    return matchWordBoundary(low, w);
  });
  const hasStrongEntity = form.hasStrongEntity;

  // 5. 进度询问：只是问状态，且不带改动请求
  //    必须是**短句**且不带失败/投诉口吻：“你不是说改好了吗？为什么代码一行都没变？？？”里也有“好了吗”，那是对已有交付的质问，不是问进度。
  const isProgressQuery =
    PROGRESS_QUERY.test(clean) &&
    clean.length <= 24 &&
    !PROGRESS_FAIL_CUE.test(clean) &&
    !/[?？]{2,}/.test(String(text || '')) &&
    matchedStrongMutating.length === 0 && matchedHighRisk.length === 0;

  // 6. 短指令多轮接续意图（“就这么干”、“选A”、“可以，开始吧”、“ok go ahead”、“继续”……）
  const isShortConfirmation = SHORT_CONFIRM_RE.test(clean) || SHORT_CONFIRM_SELECTION_RE.test(clean) || SHORT_CONFIRM_TERSE_RE.test(clean);

  // 7. 方案语境：显式摘要优先；否则只从 recentMessages 保守推断
  const inferred = (proposalSummary && proposalSummary.hasProposal) ? proposalSummary : inferProposalFromRecent(recentMessages);
  const hasProposal = !!(inferred && inferred.hasProposal);

  // 8. 情绪与质问
  const isEmotionalDoubt = /[?？]{2,}/.test(text) || /^[?？\s!！]+$/.test(text) || /(?:根本不对|全部报错|报错了|给我重做|重做)/.test(text);

  // 9. 非代码形态抑制建议：非代码形态词 + 无强实体 + 无显式工作流词，且不是在做短确认继续既有方案
  const nonCodeForm = form.nonCodeNoEntity && !(isShortConfirmation && hasProposal);
  // 弱动词（整理/更新/优化等）单独出现且无强实体/路径/高风险词/显式命令时，不自动激活；保留“直接更新”。
  const weakOnlyNoEntity =
    matchedWeakMutating.length > 0 && matchedStrongMutating.length === 0 && matchedHighRisk.length === 0 &&
    !hasStrongEntity && !form.hasFilePath && !form.explicitWorkflow && !/直接更新/.test(low) &&
    !(isShortConfirmation && hasProposal);
  const suppressActivation = nonCodeForm || isProgressQuery || weakOnlyNoEntity;

  // 9.5 祈使口吻
  const isImperative = IMPERATIVE_CUE.test(clean);

  // 10. 触发证据条数：用于置信度（命中项越多越确定）
  const evidenceCount =
    Math.min(matchedStrongMutating.length, 3) +
    matchedHighRisk.length +
    (hasStrongEntity ? 1 : 0) +
    (isImperative ? 1 : 0) +
    (isShortConfirmation && hasProposal ? 2 : 0);

  return {
    clean,
    hasNegation,
    hasHypothesis,
    hasDiscussion,
    hasReadOnly,
    matchedMutating,
    matchedStrongMutating,
    matchedWeakMutating,
    matchedHighRisk,
    hasReaffirm,
    isShortConfirmation,
    hasAffirmativeAction,
    isEmotionalDoubt,
    isQuotingDangerous,
    // v3.6.1 任务形态特征
    nonCodeForm,
    nonCodeHits: form.nonCodeHits,
    hasStrongEntity,
    strongEntityHits: form.strongEntityHits,
    hasFilePath: form.hasFilePath,
    weakEntityHits,
    isProgressQuery,
    isImperative,
    suppressActivation,
    evidenceCount,
    recentCount: Array.isArray(recentMessages) ? recentMessages.length : 0,
    hasProposal,
    proposal: inferred || null,
  };
}

/**
 * 纯 JS 线性逻辑特征模型（消除封顶与天花板）
 *
 * logit 加性结构（权重为手工设定的初值，需用影子日志校准；自动学习只允许收紧）：
 *   截距 -1.2（偏保守）
 *   + 强改动词 1.8/个（超过 2 个后每个 +0.8，避免长清单无限堆分）
 *   + 弱改动词 0.4/个（最多 2 个）
 *   + 高风险词 2.2/个
 *   + 强代码实体 1.2（首个）+ 0.5/个（最多再 2 个）
 *   + 文件路径/代码后缀 0.8
 *   + 弱代码实体 0.3/个（最多 2 个）
 *   + 情绪质问 1.5
 *   + 短确认：有方案语境 +3.5，无语境 -1.0
 *   - 否定 4.0 / 假设 2.5 / 讨论 3.5 / 只读 4.0 / 引述危险词 2.5
 *   - 非代码形态 4.0 / 进度询问 3.5
 * 证据不足封顶：没有第二条证据（第二个强动词/强弱动词并用/强代码实体/路径/高风险词/祈使口吻/方案语境确认/情绪投诉）时，
 * logit 封顶 -0.9（概率约 0.29，落在复核区以下）——单句“重构一下支付模块”这类低信息量请求不自动开卡，
 * 只会在有第二条证据（实体/路径/另一个动词/风险词）时才升到触发线。
 */
export function scoreIntentLinear(features, proposalSummary = null) {
  let logit = -1.2; // 基础截距（稍偏保守）

  const strong = (features.matchedStrongMutating || features.matchedMutating || []).length;
  const weak = (features.matchedWeakMutating || []).length;
  const risk = (features.matchedHighRisk || []).length;

  // 改动词：前 2 个强动词按 1.8 计，之后每个 0.8
  logit += Math.min(strong, 2) * 1.8 + Math.max(0, strong - 2) * 0.8;
  logit += Math.min(weak, 2) * 0.4;
  logit += risk * 2.2;

  // 代码实体：只有同时出现改动动词（或情绪投诉/方案确认）时才算证据——“这段代码的执行流程是怎样的”
  // 里的“代码”只是话题，不是改动请求。
  const hasVerb = strong + weak + risk > 0;
  const strongEntityCount = (features.strongEntityHits || []).length;
  if (hasVerb) {
    if (features.hasStrongEntity) {
      logit += 1.2 + Math.min(Math.max(0, strongEntityCount - 1), 2) * 0.5;
    }
    if (features.hasFilePath) logit += 0.8;
    logit += Math.min((features.weakEntityHits || []).length, 2) * 0.3;
  }

  // 情绪强化
  if (features.isEmotionalDoubt) logit += 1.5;

  // 多轮短确认：若前序有方案语境且用户发出确认短语，大幅推高；无语境的短句不加分
  const hasProposal = !!(features.hasProposal || (proposalSummary && proposalSummary.hasProposal));
  const confirmWithProposal = features.isShortConfirmation && hasProposal;
  if (features.isShortConfirmation) {
    if (hasProposal) {
      logit += 3.5;
    } else {
      logit -= 1.0;
    }
  }

  // 否定/假设/讨论/只读强烈抑制：否定只抑制没有肯定改动分句的整句请求
  // （“不要提交，但请修复 bug”/“修复 bug，不要提交”仍应识别为改动请求）
  if (features.hasNegation && !features.hasReaffirm && !features.hasAffirmativeAction && !confirmWithProposal) {
    logit -= 4.0;
  }
  if (features.hasHypothesis && strong + weak === 0) {
    logit -= 2.5;
  }
  if (features.hasDiscussion && !features.hasReaffirm && strong + weak <= 1) {
    logit -= 3.5;
  }
  if (features.hasReadOnly && strong + weak + risk === 0) {
    logit -= 4.0;
  }

  // 引用中的危险词（单纯引述日志/代码）不计为执行意图
  if (features.isQuotingDangerous && strong + weak === 0 && !features.hasReaffirm) {
    logit -= 2.5;
  }

  // v3.6.1：非代码形态 / 进度询问抑制（高风险工程明确规则已在特征层豁免：强实体、显式工作流词不会置 nonCodeForm）
  if (features.nonCodeForm) logit -= 4.0;
  if (features.isProgressQuery) logit -= 3.5;

  // 证据不足封顶（只收紧：只会压低低信息量请求，不会抬高任何分数）
  //   “第二条证据”可以是：第二个强动词、强+弱动词并用、强代码实体/路径、高风险词、祈使口吻、方案语境下的确认、情绪投诉。
  //   弱动词再多也不算（“优化并整理一下话术”不是工程请求）。
  const multiVerb = strong >= 2 || (strong >= 1 && weak >= 1);
  const lowEvidence =
    !multiVerb && !features.hasStrongEntity && !features.hasFilePath && risk === 0 &&
    !features.isImperative && !confirmWithProposal && !features.isEmotionalDoubt;
  if (lowEvidence && logit > -0.9) logit = -0.9;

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
