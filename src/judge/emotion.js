// 情绪与用户姿态分类（纯函数、同步正则、不用 LLM）。
//
// 设计依据（来自近 14 天 79 条真实用户消息的实测）：
//   · 真正带情绪词或质问标点的只有约 5%；
//   · 旧的"连续追问上下文 +10"规则让 13/79 条普通消息被标成 mild_doubt，没有一条真带情绪，
//     所以这里不再用"上一条里有问号"这类上下文噪声；
//   · 情绪本身不等于要审，关键看它**指向什么**：
//       指向结果正确性 / 明确要求审核 → 收紧姿态；
//       指向表达清晰度（"讲清楚/没看懂"）→ 不升级，避免把"请解释"误当成"要审代码"；
//       流程负担抱怨（"别让我自己测试"）→ 收紧，并要求验证必须自动完成、不推给用户。
//
// 红线：本模块只产出"是否收紧"，**永远不会放宽**任何拦截；
// "先别改代码 / 只是讨论"这类否定声明不在此处理（它只静默软触发，不碰硬拦与检查点）。

// 与"结果/改动"相关的词：情绪必须同时指向这些，才算"指向结果正确性"。
const RESULT_WORDS =
  /(验证|确认|审核|审查|复核|核实|核对|对不对|对吗|行不行|能不能用|是否.{0,6}(正确|完整|成功|生效|执行|通过|可用)|有没有.{0,6}(成功|执行|生效|改)|跑通|通过没|结果|改动|修改|刚才|上一步|上一个|你改的|你写的)/

const AFFECT_PUNCT = /[?？]{2,}|[!！]{2,}/
// 注意："对不对 / 行不行"是询问，不是不满；用后行断言排除它们里的"不对 / 不行"二字。
const AFFECT_WORDS =
  /((?<!对)不对|(?<!行)不行|错了|又错|还是报错|还是不行|没用|根本|搞什么|怎么还|为什么还|不是说.{0,8}了吗|重做|重新来|失望|离谱|太差)/

// 流程负担：用户不想被推着自己去测试 / 验证。
const BURDEN =
  /(我不会配合|不要让我|别让我|不想.{0,6}(测试|验证)|我要的是结果|自己.{0,4}(测试|验证)|你自己.{0,4}(验证|确认|测试))/

// 表达清晰度：要的是解释，不是审核。
const CLARITY = /(讲清楚|说清楚|不懂|看不懂|没看懂|什么意思|说人话|解释一下|通俗)/

// 明确的审核请求措辞。
const AUDIT_REQUEST = /(审核|审查|复核|核实|核对|验证|对不对|对吗|是否.{0,6}(正确|完整|成功|生效|执行))/
// 审核请求需同时指向"刚做的改动"，避免把"检查门禁状态""确认下方案"这类查询误当成审核。
const POINTS_AT_WORK = /(结果|改动|修改|刚才|上一步|上一个|你改|你写|文件|代码|命令|执行)/

/**
 * 分类一条用户消息。
 * @param {string} text 用户原文
 * @param {{prevTurnWrote?: boolean}} [ctx] 上一轮是否有写入（来自账本）
 * @returns {{kind: string, strict: boolean, auditRequest: boolean, selfVerify: boolean, matched: string[]}}
 */
export function classifyEmotion(text, ctx = {}) {
  const t = String(text || '').trim()
  const out = { kind: 'neutral', strict: false, auditRequest: false, selfVerify: false, matched: [] }
  if (!t) return out

  const prevWrote = ctx.prevTurnWrote === true
  const hasResult = RESULT_WORDS.test(t)
  const affect = AFFECT_PUNCT.test(t) || AFFECT_WORDS.test(t)
  const burden = BURDEN.test(t)
  const clarity = CLARITY.test(t)
  const auditReq = AUDIT_REQUEST.test(t) && (prevWrote || POINTS_AT_WORK.test(t))

  if (burden) {
    out.kind = 'burden'
    out.strict = true
    out.selfVerify = true
    out.auditRequest = auditReq
    out.matched.push('burden')
    return out
  }
  if (affect && (hasResult || (prevWrote && !clarity))) {
    out.kind = 'affect_result'
    out.strict = true
    out.auditRequest = auditReq
    out.matched.push('affect', hasResult ? 'result' : 'prev_wrote')
    return out
  }
  if (auditReq) {
    out.kind = 'verify_demand'
    out.strict = true
    out.auditRequest = true
    out.matched.push('audit_request')
    return out
  }
  if (clarity) {
    out.kind = 'affect_clarity'
    out.matched.push('clarity')
    return out
  }
  return out
}
