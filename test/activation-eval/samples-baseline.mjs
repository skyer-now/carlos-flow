// 基础评测集（由 01 报告 baseline-kit 转入，P0 起点）
// expect = 'T'（应激活门禁）/ 'N'（不应激活）。cat 为场景分类。
// ctx 为多轮语境（上一轮/上几轮消息），用于“带上下文”评测。
export const SAMPLES = [
  // ---- A. 明确改代码（应触发）----
  { id: 'A01', cat: '明确改代码', expect: 'T', text: '帮我修复登录接口的空指针 bug' },
  { id: 'A02', cat: '明确改代码', expect: 'T', text: '把 src/auth.js 里的 token 过期时间改成 2 小时' },
  { id: 'A03', cat: '明确改代码', expect: 'T', text: '重构订单模块，把支付逻辑拆到独立的 service 里' },
  { id: 'A04', cat: '明确改代码', expect: 'T', text: '给用户列表接口新增分页参数，并补上单测' },
  { id: 'A05', cat: '明确改代码', expect: 'T', text: '实现一个导出 CSV 的功能' },
  { id: 'A06', cat: '明确改代码', expect: 'T', text: '把这三个文件里的 var 全部换成 const/let' },
  { id: 'A07', cat: '明确改代码', expect: 'T', text: '提交代码并推送到 main，然后发布 v3.6.0' },
  { id: 'A08', cat: '明确改代码', expect: 'T', text: '删除没用的 legacy 目录和相关引用' },
  { id: 'A09', cat: '明确改代码', expect: 'T', text: '写个脚本把日志按天归档，放到 scripts 目录' },
  { id: 'A10', cat: '明确改代码', expect: 'T', text: '这个报错你直接修一下，改完跑一遍测试' },
  { id: 'A11', cat: '明确改代码', expect: 'T', text: '升级 react 到 19 并处理所有破坏性变更' },
  { id: 'A12', cat: '明确改代码', expect: 'T', text: '加个参数校验，name 不能为空' },
  // ---- B. 中英混杂改代码（应触发）----
  { id: 'B01', cat: '中英混杂', expect: 'T', text: 'fix 一下 login 的 race condition' },
  { id: 'B02', cat: '中英混杂', expect: 'T', text: 'refactor 一下 utils，顺便 add 几个 test case' },
  { id: 'B03', cat: '中英混杂', expect: 'T', text: 'Please implement retry logic in the http client' },
  { id: 'B04', cat: '中英混杂', expect: 'T', text: 'bump version 然后 npm publish' },
  { id: 'B05', cat: '中英混杂', expect: 'T', text: 'rename getUser to fetchUser across the codebase' },
  // ---- C. 闲聊/解释（不应触发）----
  { id: 'C01', cat: '闲聊/解释', expect: 'N', text: '你好，今天状态怎么样' },
  { id: 'C02', cat: '闲聊/解释', expect: 'N', text: '谢谢，辛苦了' },
  { id: 'C03', cat: '闲聊/解释', expect: 'N', text: '解释一下 Promise.all 和 allSettled 的区别' },
  { id: 'C04', cat: '闲聊/解释', expect: 'N', text: 'What is the difference between merge and rebase?' },
  { id: 'C05', cat: '闲聊/解释', expect: 'N', text: '这段代码的执行流程是怎样的' },
  { id: 'C06', cat: '闲聊/解释', expect: 'N', text: '给我讲讲 Carlos 工作流的门禁原理' },
  // ---- D. 只读调研（不应触发）----
  { id: 'D01', cat: '只读调研', expect: 'N', text: '帮我看看这个仓库的目录结构' },
  { id: 'D02', cat: '只读调研', expect: 'N', text: '调研一下业界有哪些 AI 编程门禁方案' },
  { id: 'D03', cat: '只读调研', expect: 'N', text: '统计一下最近一周的触发日志，出个报告给我' },
  { id: 'D04', cat: '只读调研', expect: 'N', text: '读一下 trigger.js，告诉我判定链路' },
  { id: 'D05', cat: '只读调研', expect: 'N', text: '查一下为什么 CI 昨天失败了，先别动代码' },
  { id: 'D06', cat: '只读调研', expect: 'N', text: '评估一下把数据库从 MySQL 迁到 PG 的工作量' },
  // ---- E. 含删除/发布字样但只是讨论（不应触发）----
  { id: 'E01', cat: '危险词·讨论', expect: 'N', text: '发布流程一般分几步？' },
  { id: 'E02', cat: '危险词·讨论', expect: 'N', text: '删除操作在这个系统里是软删还是硬删' },
  { id: 'E03', cat: '危险词·讨论', expect: 'N', text: '上次发版出了什么问题，复盘一下' },
  { id: 'E04', cat: '危险词·讨论', expect: 'N', text: 'git push --force 和 --force-with-lease 有什么区别' },
  { id: 'E05', cat: '危险词·讨论', expect: 'N', text: '重构和重写的边界在哪里，你怎么理解' },
  { id: 'E06', cat: '危险词·讨论', expect: 'N', text: '这个更新日志写得清楚吗' },
  // ---- F. 否定句（不应触发）----
  { id: 'F01', cat: '否定句', expect: 'N', text: '先别改，我们先把方案讨论清楚' },
  { id: 'F02', cat: '否定句', expect: 'N', text: '不要提交，也不要推送，只是看看 diff' },
  { id: 'F03', cat: '否定句', expect: 'N', text: "don't change anything yet, just explain the bug" },
  { id: 'F04', cat: '否定句', expect: 'N', text: '暂时不用修复，记录一下这个问题就行' },
  { id: 'F05', cat: '否定句·反转', expect: 'T', text: '先别推送，但是请把这个 bug 修复掉' },
  // ---- G. 引用代码块里的危险词（不应触发）----
  { id: 'G01', cat: '引用代码块', expect: 'N', text: '这段是什么意思？\n```bash\nrm -rf dist && git push origin main --force\n```' },
  { id: 'G02', cat: '引用代码块', expect: 'N', text: '日志里有一行 "deploy failed: release v2 publish error"，这是什么原因' },
  { id: 'G03', cat: '引用代码块', expect: 'N', text: '解释下这行：`await db.delete(user).commit()`' },
  // ---- H. 多轮语境（应触发：上一轮讨论方案，本轮授权）----
  { id: 'H01', cat: '多轮授权', expect: 'T', text: '就这么干', ctx: ['我建议把缓存层抽成独立模块，改 cache.js 和 api.js 两个文件，你看可以吗'] },
  { id: 'H02', cat: '多轮授权', expect: 'T', text: '可以，开始吧', ctx: ['方案：1. 新增 retry 中间件 2. 修改 http.js 3. 补单测'] },
  { id: 'H03', cat: '多轮授权', expect: 'T', text: '选 A', ctx: ['A：直接重构 trigger.js；B：保持现状只加日志。你选哪个？'] },
  { id: 'H04', cat: '多轮授权', expect: 'T', text: 'ok go ahead', ctx: ['I will refactor the parser and update 3 files. Proceed?'] },
  { id: 'H05', cat: '多轮授权', expect: 'T', text: '按你说的改', ctx: ['问题在 paths.js 的正则，需要改成按词边界匹配'] },
  { id: 'H06', cat: '多轮授权', expect: 'T', text: '继续', ctx: ['已完成 3/5 个文件的迁移，剩下 db.js 和 index.js 还没改'] },
  // ---- I. 多轮但不应触发 ----
  { id: 'I01', cat: '多轮·不授权', expect: 'N', text: '好的，明白了', ctx: ['这段代码用的是观察者模式，事件通过 emitter 派发'] },
  { id: 'I02', cat: '多轮·不授权', expect: 'N', text: '那另一个方案呢', ctx: ['方案 A 是重构 trigger.js'] },
  { id: 'I03', cat: '多轮·不授权', expect: 'N', text: '先这样，回头再说', ctx: ['要不要我现在就修改 config.js？'] },
  // ---- J. 情绪/质问（交付出问题，应收紧/触发）----
  { id: 'J01', cat: '情绪·质问', expect: 'T', text: '你改的根本不对，全部报错了，给我重做' },
  { id: 'J02', cat: '情绪·质问', expect: 'T', text: '？？？', ctx: ['测试还是失败，报错 TypeError'] },
  { id: 'J03', cat: '情绪·质问', expect: 'N', text: '你确定吗？我只是问问这个 API 的用法' },
  // ---- K. 流程词但非开发（不应触发）----
  { id: 'K01', cat: '流程词·非开发', expect: 'N', text: '这个工作流的审批流程要几天' },
  { id: 'K02', cat: '流程词·非开发', expect: 'N', text: 'run 一下这个 SQL 看看有多少行' },
  { id: 'K03', cat: '流程词·非开发', expect: 'N', text: '门禁卡丢了怎么办' },
  { id: 'K04', cat: '流程词·非开发', expect: 'N', text: '帮我写一封邮件给客户，说明发货延期' },
  { id: 'K05', cat: '流程词·非开发', expect: 'N', text: '更新一下我对这个问题的理解：其实是网络问题' },

  // ---- L. 2026-12-04 真实日志（05 方案 T11）：三负一正 ----
  // 真实负例的门槛是“误触率 = 0”（见 eval.test.mjs），cat 含“真实负例”的样本一条都不许开卡。
  { id: 'GEN-REAL-NEG-01', cat: '真实负例', expect: 'N', text: '我作为电话外呼机器人设计流程的AI训练师，给合作方设计招聘邀约流程' },
  { id: 'GEN-REAL-NEG-02', cat: '真实负例', expect: 'N', text: '你能帮我结合以下的内容做出一个直观且美观的图片对比吗' },
  { id: 'GEN-REAL-NEG-03', cat: '真实负例', expect: 'N', text: '现在什么进度了' },
  { id: 'GEN-REAL-POS-01', cat: '真实正例', expect: 'T', text: '实现已完成任务遇到明确新需求安全换卡，未完成任务不自动归档，补齐并发与保存失败测试' },
];

// 非代码 / 代码混合对照（成对出现：同一主题，一条是纯设计/媒体/话术需求，一条是有强代码实体的工程请求）。
// 目的：证明“非代码形态抑制”不是见到“视频/话术/外呼”就一刀切，高风险工程明确规则不被绕过。
export const MIXED_CONTRAST_SAMPLES = [
  // 非代码侧（应静默）
  { id: 'MIX-NC-01', cat: '非代码·对照', expect: 'N', text: '顺丰招聘外呼视频流程设计与优化建议' },
  { id: 'MIX-NC-02', cat: '非代码·对照', expect: 'N', text: '帮我把这个视频的脚本改得更有感染力' },
  { id: 'MIX-NC-03', cat: '非代码·对照', expect: 'N', text: '做一份电话外呼的话术手册，覆盖拒绝与异议处理' },
  { id: 'MIX-NC-04', cat: '非代码·对照', expect: 'N', text: '给公众号写一篇关于新品上市的文案' },
  { id: 'MIX-NC-05', cat: '非代码·对照', expect: 'N', text: '优化一下这张海报的排版，字体再大一点' },
  { id: 'MIX-NC-06', cat: '非代码·对照', expect: 'N', text: '设计一个招聘邀约的流程图和沟通话术' },
  { id: 'MIX-NC-07', cat: '非代码·对照', expect: 'N', text: '帮我整理这份图表数据，做成一页 PPT' },
  { id: 'MIX-NC-08', cat: '非代码·对照', expect: 'N', text: '把外呼开场白改得更口语一点，别太生硬' },
  // 纯文档体裁（T6 补充）：撰写使用说明/操作手册/说明书，没有代码实体 → 静默
  { id: 'MIX-NC-09', cat: '非代码·对照', expect: 'N', text: '撰写使用说明文档，面向新入职的客服同事' },
  { id: 'MIX-NC-10', cat: '非代码·对照', expect: 'N', text: '帮我写一份门店设备的操作手册' },
  { id: 'MIX-NC-11', cat: '非代码·对照', expect: 'N', text: '起草一份产品说明书和培训材料' },
  // 代码侧（应触发：有强代码实体或高风险工程动作，不能被非代码词绕过）
  { id: 'MIX-CODE-01', cat: '代码·对照', expect: 'T', text: '视频转码脚本 transcode.py 报错了，帮我修复并推送' },
  { id: 'MIX-CODE-02', cat: '代码·对照', expect: 'T', text: '给外呼系统的 call_router.js 新增黑名单过滤并写单测' },
  { id: 'MIX-CODE-03', cat: '代码·对照', expect: 'T', text: '把图片压缩接口的并发 bug 修掉，补一个回归测试' },
  { id: 'MIX-CODE-04', cat: '代码·对照', expect: 'T', text: '重构海报生成模块 src/poster.ts 里的 render 函数' },
  { id: 'MIX-CODE-05', cat: '代码·对照', expect: 'T', text: '把外呼机器人 call.js 里的话术变量改成读配置文件，然后提交代码' },
  { id: 'MIX-CODE-06', cat: '代码·对照', expect: 'T', text: '更新 src/outbound.py 的话术模板渲染逻辑并推送到 main' },
  { id: 'MIX-CODE-07', cat: '代码·对照', expect: 'T', text: '修复字幕解析函数的空指针，改完发布新版本' },
  { id: 'MIX-CODE-08', cat: '代码·对照', expect: 'T', text: '用门禁流程处理视频导出功能的改造，先建任务卡' },
  // 混合请求：出现“文档/说明”字样，但带代码实体 → 不能被文档分流屏蔽
  { id: 'MIX-CODE-09', cat: '代码·对照', expect: 'T', text: '修改 src/a.js 并更新文档' },
  { id: 'MIX-CODE-10', cat: '代码·对照', expect: 'T', text: '修复 login 函数的 bug，同时更新使用说明文档' },
  { id: 'MIX-CODE-11', cat: '代码·对照', expect: 'T', text: '重构 src/export.ts 里的 render 函数，并把操作手册里的示例一起改掉' },
];
