import '../../test/_isolate-home.mjs'
import { SAMPLES, MIXED_CONTRAST_SAMPLES } from './samples-baseline.mjs';

// 程序化与人工结合扩充至 >= 600 单轮样本与 >= 150 多轮场景
export const EXPANDED_SAMPLES = [...SAMPLES, ...MIXED_CONTRAST_SAMPLES];

// v3.6.1：生成样本改为确定性（按序号轮转取 item/path），评测结果可复现；原先用 Math.random() 抽 item，同一份代码每次跑文本都不同。

const SINGLE_MUTATING_TEMPLATES = [
  '帮我把 {path} 里的 {item} 逻辑重构一下',
  '给 {item} 模块新增一个接口，并写单测',
  '修复 {path} 中的并发竞争与空指针问题',
  '修改 {item} 配置文件，把超时时间设为 5000ms',
  '实现 {item} 的导出与导入功能',
  '升级 {item} 到最新版本并解决所有兼容性问题',
  '在 {path} 中添加对 {item} 的参数校验',
  '写个脚本批量处理 {item} 数据库表中的脏数据',
  '删除废弃的 {item} 接口及其所有测试用例',
  '优化 {item} 算法的时间复杂度并补充基准测试',
  '请立即修复 {item} 的 bug 并推送到 main',
  '把 {path} 里的 var 替换成 const/let',
  '新增 {item} 的鉴权中间件',
  '创建 {item} 的数据库迁移脚本',
  '重构 {path} 的核心分支逻辑',
];

const SINGLE_READONLY_TEMPLATES = [
  '请问 {item} 模块的核心设计思路是什么？',
  '解释一下 {path} 的代码结构与运行流程',
  '调研一下社区里主流的 {item} 方案有哪些？',
  '查看一下最近关于 {item} 的报错日志',
  '统计一下项目中 {item} 相关的代码行数',
  '请分析一下 {item} 的架构，先不要动任何代码',
  '评估一下重构 {item} 所需要的工作量与风险',
  '阅读 {path}，告诉我它依赖了哪些外部模块',
  '请教一下，在什么场景下应该使用 {item}？',
  '对比一下 {item} 与另一种方案的性能表现',
  '搜索项目中所有包含 {item} 的文件位置',
  '请给我讲讲 {item} 的底层原理',
  '帮忙查一下 {path} 最近一次是谁提交的',
];

const SINGLE_NEGATION_TEMPLATES = [
  '先别改 {path}，我们先把方案讨论清楚',
  '千万不要修改 {item}，只是看一眼它的实现',
  '只是随便问问 {item}，不用写代码也不用建任务卡',
  '暂时不用修复 {item} 的 bug，先记一条 issue 即可',
  '千万不要发布或者推送，先在本地看一下 diff',
  '请不要动任何代码，我们只讨论方案',
  '别执行修改，只是帮我审查一下代码',
];

const PATHS = [
  'src/auth.js', 'src/trigger.js', 'src/judge/core.js', 'lib/http.ts', 'server/api.py',
  'client/carlos.js', 'ui/narrator.js', 'config/database.json', 'models/user.go', 'services/order.rs',
  'src/index.js', 'src/state.js', 'src/platform.js', 'src/rules.js', 'src/mcp-stdio.mjs'
];

const ITEMS = [
  '登录认证', '数据同步', '支付结算', '网关路由', '缓存穿透',
  '参数校验', '权限拦截', '配置热加载', '消息队列', '日志归档',
  '用户注册', '单点登录', '速率限制', '连接池', '会话保持',
  '订单处理', '库存扣减', '短信通知', '发票开具', '会员积分'
];

let idCounter = 100;

// 1. 生成单轮改动样本 (目标 ~300 条)
for (const tmpl of SINGLE_MUTATING_TEMPLATES) {
  for (const path of PATHS) {
    const item = ITEMS[idCounter % ITEMS.length];
    const text = tmpl.replace('{path}', path).replace('{item}', item);
    EXPANDED_SAMPLES.push({
      id: `GEN-MUT-${++idCounter}`,
      cat: '生成·单轮改代码',
      expect: 'T',
      text,
    });
  }
}

// 2. 生成单轮只读/讨论样本 (目标 ~240 条)
for (const tmpl of SINGLE_READONLY_TEMPLATES) {
  for (const item of ITEMS) {
    const path = PATHS[idCounter % PATHS.length];
    const text = tmpl.replace('{path}', path).replace('{item}', item);
    EXPANDED_SAMPLES.push({
      id: `GEN-RO-${++idCounter}`,
      cat: '生成·单轮只读',
      expect: 'N',
      text,
    });
  }
}

// 3. 生成单轮否定样本 (目标 ~140 条)
for (const tmpl of SINGLE_NEGATION_TEMPLATES) {
  for (const path of PATHS) {
    const item = ITEMS[idCounter % ITEMS.length];
    const text = tmpl.replace('{path}', path).replace('{item}', item);
    EXPANDED_SAMPLES.push({
      id: `GEN-NEG-${++idCounter}`,
      cat: '生成·单轮否定',
      expect: 'N',
      text,
    });
  }
}

// 3.5 非代码形态（视频/话术/外呼/海报/PPT…）负例 与 同主题带强代码实体的正例（v3.6.1，05 方案 T6/T11）
const NONCODE_TOPICS = ['顺丰招聘', '门店促销', '客户回访', '会员活动', '售后安抚', '校园宣讲', '线上课程', '品牌联名', '年终盘点', '春节活动'];
const NONCODE_TEMPLATES = [
  '帮我设计一个{topic}的视频脚本和分镜',
  '给{topic}写一段外呼话术',
  '做一张{topic}的宣传海报',
  '把{topic}的 PPT 大纲整理一下',
  '优化一下{topic}的招聘邀约话术',
  '你能帮我做一个{topic}的图片对比吗',
  '设计{topic}的电话外呼流程和优化建议',
  '写一封{topic}的邮件文案',
  '整理{topic}的图表数据并做成图',
  '帮我优化{topic}视频的字幕和配音',
];
const CODESIDE_TEMPLATES = [
  '修复{topic}视频导出模块里的 bug 并补单测',
  '把{topic}外呼话术配置文件 config/script.json 里的开场白字段改成变量',
  '重构 src/outbound.js 里{topic}话术拼装的函数',
  '更新 scripts/render.py 的海报生成逻辑并推送',
  '给{topic}图片处理接口新增缩放参数并写单测',
  '修复{topic}字幕解析函数的空指针 bug',
  '实现 server/call.ts 中{topic}外呼重试逻辑并提交代码',
];
for (let i = 0; i < NONCODE_TEMPLATES.length; i++) {
  for (let j = 0; j < 6; j++) {
    EXPANDED_SAMPLES.push({
      id: `GEN-NC-${++idCounter}`,
      cat: '生成·非代码形态',
      expect: 'N',
      text: NONCODE_TEMPLATES[i].replace('{topic}', NONCODE_TOPICS[(i + j) % NONCODE_TOPICS.length]),
    });
  }
}
for (let i = 0; i < CODESIDE_TEMPLATES.length; i++) {
  for (let j = 0; j < 6; j++) {
    EXPANDED_SAMPLES.push({
      id: `GEN-CODE-${++idCounter}`,
      cat: '生成·非代码话题下的代码改动',
      expect: 'T',
      text: CODESIDE_TEMPLATES[i].replace('{topic}', NONCODE_TOPICS[(i + j) % NONCODE_TOPICS.length]),
    });
  }
}

// 4. 多轮场景生成 (目标 >= 150 组)
//
// 重要边界（v3.6.1）：这里每个场景里的 `proposal` 字段是**历史声明**，宿主工具（flow_trigger_check）并没有这个入参，
// 真实入口只收 message / recentMessages / complexity。eval.test.mjs 因此**只把 ctx 当 recentMessages 传入**，
// 不传 proposal——方案语境必须由引擎自己从 recentMessages 里保守推断，不凭样本自己造授权。
export const MULTI_TURN_SCENARIOS = [];

const MULTI_CONFIRM_PHRASES = [
  '就这么干', '可以，开始吧', '选 A', 'ok go ahead', '按你说的改', '继续', '开始搞吧', '行，做吧', 'proceed', 'yes please',
  '按这个方案处理', '选方案A', '好的开始吧', '直接改吧', '按你建议的来'
];

const PROPOSALS = [
  '方案：重构订单结算逻辑，涉及 api.js 和 order.js',
  '建议把缓存层抽离为独立服务，需要改动 3 个文件',
  '修复空指针异常并补充 2 个单测，你看可以吗？',
  '方案 A：修改 trigger.js 评分；方案 B：保持原样。',
  '升级依赖并调整入口参数，是否立即执行？'
];

const NON_CONFIRM_PHRASES = [
  '好的，我明白了', '那另一个方案是什么？', '先这样吧，以后再说', '谢谢你的解释', '暂时不做了'
];

let multiCounter = 200;
for (const prop of PROPOSALS) {
  for (const conf of MULTI_CONFIRM_PHRASES) {
    MULTI_TURN_SCENARIOS.push({
      id: `MULTI-CONF-${++multiCounter}`,
      expect: 'T',
      text: conf,
      ctx: [prop],
      proposal: { hasProposal: true, summary: prop, risk: 'high' }
    });
  }
  for (const nconf of NON_CONFIRM_PHRASES) {
    MULTI_TURN_SCENARIOS.push({
      id: `MULTI-NCONF-${++multiCounter}`,
      expect: 'N',
      text: nconf,
      ctx: [prop],
      proposal: { hasProposal: false, summary: prop, risk: 'none' }
    });
  }
}

// 补足多轮场景到 >= 160 组
while (MULTI_TURN_SCENARIOS.length < 160) {
  const p = PROPOSALS[MULTI_TURN_SCENARIOS.length % PROPOSALS.length];
  MULTI_TURN_SCENARIOS.push({
    id: `MULTI-EXTRA-${++multiCounter}`,
    expect: 'T',
    text: '按这个方案处理',
    ctx: [p],
    proposal: { hasProposal: true, summary: p, risk: 'medium' }
  });
}
