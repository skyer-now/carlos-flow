// Carlos Flow 协议 — 路由档位 / 四段合同 / 报告规格 / 错误分层 / 状态字段的唯一真源。
// 被协调器（coordinator）与各角色 Agent 共同引用。

// 状态字段从 defaultState() 生成，而不是手写常量 ——
// 手写副本会漂移（历史上就漏过 claimed / claimed_role / activation_* 等 9 个字段），
// 而协议是 Agent 运行时读取的权威依据，漂移会让 Agent 按错误的字段名做决策。
// 代价：protocol.js 依赖 state.js（纯数据模块，无副作用，无循环依赖），
// 并依赖 node:fs / node:path 读取项目级敏感规则配置（见文件末尾）。
import fs from "node:fs";
import path from "node:path";
import { defaultState } from "./state.js";

export const GUIDE_MODE = { ROSTER: "主agent(Orchestrator),开发(executor+developer),测试(executor+tester),审核(auditor+reviewer)", TALKING_POINTS: ["一次只说一件事", "术语给类比", "给选择题不抛开放式问题", "复述意图", "明示能力边界"], REPORT_TEMPLATE: "【在做什么】/【已经完成】/【要你选】/【还有什么风险】" };

export const PROTOCOL = {
  ROUTE_TABLE: `| 档 | 场景 | 动作 |
|---|---|---|
| T0 | 讨论 / 解释 / 概念澄清 | 直接答，不派发、不填卡，0 个子 Agent，无门禁 |
| T1 | 只读调研（摸清代码现状） | 派 explore，1 个子 Agent，免门禁 |
| T2 | 修改代码 / 配置 / 文档 | 留痕 → 派 executor → 派 2 个 auditor（Standards / Spec 交叉复核），3 个子 Agent；PASS 前两轴必须齐且无 FAIL |

判定口径：要写文件 = T2；要读文件但不写 = T1；两者都不需要 = T0。
调研/方案另有轻量互审（classifyAdvisory：常规核查 none、时效/排障 single、高风险/方案决策 dual），它不改变 T0/T1/T2 路由，也不替代 T2 的 PASS 交叉复核。`,

  FOUR_CONTRACT: `四段合同（每段一行，主 Agent 必须在任务卡里写全）：
1. objective：一句话目标。
2. output format：executor 报告 ≤300 字，四段式 —— 结论 / 改动（file:line 逐条）/ 验证结果 / 遗留风险。
3. tool guidance：验证命令由主 Agent 指定，executor 不得自选测试项。
4. task boundaries：只准改清单里的文件，一个不多；要改别的 → 停下来在报告里说明，不要自己扩大范围。`,

  REPORT_SPEC: `executor 报告 ≤300 字，四段式：结论 / 改动 / 验证 / 遗留风险。
auditor 报告 ≤200 字，五段式：裁定 / 失败类型 / scope 标注 / 证据 / 附注。`,

  ERROR_LAYERS: `| 层 | 触发 | 处置 |
|---|---|---|
| 基础设施故障 | 网络抖动、模型不可用、配额耗尽 | 静默降级或改用 Explore / 自读只读验证，不把原始错误喂回 |
| Agent 故障 | 工具名错、参数错 | 把错误喂回并附恢复指引 |
| 接管 | 同一子 Agent 连续 2 次失败 | 接管 = 只读验证，不写文件 |
| 门禁拒绝（非错误） | 闸门拦下当前动作（如 PASS 裁定角色不对、验证未跑通、验证已过期、scope 越界、交叉复核未齐） | **这不是工具坏了**，是门禁在正常工作。按错误信息里的下一步修正后重试：补齐缺失动作（如先 flow_claim role=auditor）再重试。**不要重试同一调用** |`,

  // 从 defaultState() 生成，保证与状态结构永远一致（漂移防护）。
  // 测试 test/protocol-consistency.mjs 会逐字段比对，手工改回常量会红。
  STATE_FIELDS: JSON.stringify(defaultState()),

  STALE_WIZARD: '仅PASS真实指纹STALE在本地可写且有限未来期限供三按钮卡；本实例内存绑定callId/SID/caseKey/期限，KV不可恢复资格。await后重核对象，view/retry同步领取各一次，未知不回滚重试，跨SID不更新真实卡。查看真票Agent continue原会话，新活跃工具先flow_status核当前卡再flow_diff_hunks读真实当前Git未暂存差异、非验证时快照；错误不称无变化，空结果不推断未跟踪/暂存无变化，摘要仅数量/行区间，不输出命令路径原始diff，不执行验证。暂缓终止后续交互、不撤已提交请求。重验真票continue携expected，无效绝不fallback，不复用旧callId。纯规则不变，Agent仅工具续接非新增决策层。不可变offer与永久wx claim按同旧验证代最多启动一次；满128代fail-closed，无GC，不封普通手动验证。未知不重放/PASS/falsify，不承诺硬件exactly-once；真实桌面手机点击未验。',

  AUDIT_EVENTS: `["run","finding","decision","resolution"]`,

  BYPASS_WORDS: `["直接干","跳过门禁","免检","别管流程","不用走流程"]`,

  CARD_TEMPLATE: `FLOW_CARD:{"goal":"一句话目标","quote":"用户原话摘录","scope":["只准改的文件"],"acceptance":["可判定的验收标准"],"unknowns":[],"assumptions":[],"files":[{"path":"a/b.py","line":1}],"verify":{"cmd":"pytest -q tests/x.py"},"confirmed":false}`,

  // 文档卡：kind 只改变「怎么验收」，不改变「能写哪些文件」。
  DOC_CARD: `文档卡（kind:"doc"，独立于风险档位）：纯文档任务用它避免被代码验证 / 负对照卡死。
1. 只能写明确文档后缀（.md/.markdown/.txt/.rst/.adoc）且通过路径保护的文件；scope 写已存在的文档，新文档逐路径写 newFiles（须 newFilesReason + 用户本人确认）。scope:[] 且无 newFiles = 零授权，会被拒绝。
2. 敏感/凭据/配置/代码/可执行文件、AGENTS.md/CLAUDE.md 等提示指令文件、包元数据、.github、.env、符号链接与硬链接、路径逃逸一律拒绝；不能靠自报 kind:"doc" 绕过——每条路径都会重新判定，裁定时再判定一次。
3. 不跑 verify / 负对照（卡内不得带 verify.cmd，PASS 结果里 code_checks=not_applicable，不会伪造 verify_passed）；范围检查、auditor 角色、两轴审查、派发留痕都照常要求。两轴 evidence 必须逐个包含授权文档「当前内容」的摘要令牌（<路径>@<sha256 前 12 位>，PASS 被拒时会列出），文档在审查之后再变就要重新审查——这只证明证据绑定了当前内容，不证明审查者独立。
4. 每个授权文档在 PASS 时必须真实存在且是普通文件（授权新建却没建出来、被删除、被换成链接都不放行）。派发前就已脏的 scope 外文件会在派发时记录内容摘要，PASS 时必须与之完全一致；夹带代码、越界、基线文件被改动一律不放行。
卡片示例：FLOW_CARD:{"kind":"doc","goal":"一句话目标","quote":"用户原话摘录","scope":["docs/a.md"],"acceptance":["可检查的内容验收标准"],"confirmed":false}`,
};

// 敏感文件名单（三种匹配方式：文件名命中 / 路径段命中 / 扩展名命中）
const SENSITIVE_NAMES = new Set([
  ".env", ".env.local", ".env.development", ".env.production", ".env.test",
  "settings.json", "settings.local.json",
  // 元数据级（package.json / 锁文件 / Dockerfile / Makefile）已从凭据级拆出：
  // 它们仍需用户确认（见 card.js 的 isMetadata），但不再触发 sensitive 档位硬拦截。
  // 凭证与私钥（2026-11-14 补）：此前 .ssh/id_rsa、.npmrc、.aws/credentials
  // 这类高价值目标一律放行，executor 改它们不会触发 confirmed 确认。
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_ed448",
  ".npmrc", ".netrc", ".pgpass", "credentials", "known_hosts", "authorized_keys",
]);

const SENSITIVE_SEGMENTS = new Set([
  "migrations", "deploy", "deployment", "k8s", "kube",
  ".github", ".gitlab", "secrets", "certs", "terraform",
  // 凭证目录（2026-11-14 补）：只检查目录段，所以 ".ssh" 能拦住 .ssh/id_rsa。
  ".ssh", ".aws", ".gnupg", ".docker", ".azure", ".gcloud",
]);

const SENSITIVE_EXTENSIONS = new Set([
  ".pem", ".key", ".p12", ".pfx", ".env",
  // 密码库与签名材料（2026-11-14 补）
  ".kdbx", ".kdb", ".gpg", ".asc", ".crt", ".cer", ".der",
]);

// ---- 项目级敏感路径扩展（只能追加，不能缩减）-------------------------------
//
// 为什么需要：内置名单（.env / 私钥 / 锁文件 / migrations 目录…）是**安全基线**，
// 但每个项目的敏感面并不相同 —— 有的私有证书目录叫 `secret_material/`，
// 有的对账账本放在 `billing/ledger/`。过去这些只能靠人肉提醒，
// 现在允许项目在仓库根放一个 `.carlos.json` 追加自己的规则：
//
//   { "sensitive": { "names": ["pay_api_key.txt"], "segments": ["ledger"],
//                     "extensions": [".vault"], "prefixes": ["billing/ledger/"] } }
//
// 红线（AGENTS.md 第 1 条「门禁只许收紧，不许放宽」）：
//   · 只能**追加**：本模块不提供任何删减 / 豁免 / 否定语法；
//   · 以 `!` 或 `-` 开头的条目一律忽略并写 stderr —— 防止有人用
//     `"!package.json"` 试图把内置基线里的项放出去；
//   · 配置读不到 / 解析失败 → 保持内置基线（不会因为配置坏了就放宽门禁）。
const PROJECT_CONFIG_FILE = ".carlos.json";
const MAX_CONFIG_WALK = 12; // 向上找配置的最大层数，防止符号链接成环

const EXTRA_SENSITIVE = {
  names: new Set(),
  segments: new Set(),
  extensions: new Set(),
  prefixes: [],
};
let extraConfigKey = "";
let extraConfigFile = "";

const normalizeRule = (v) => String(v == null ? "" : v).trim().replace(/\\/g, "/").toLowerCase();

function isNegated(rule) {
  return rule.startsWith("!") || rule.startsWith("-");
}

function addRules(list, target, kind) {
  let added = 0;
  let ignored = 0;
  for (const raw of Array.isArray(list) ? list : []) {
    const n = normalizeRule(raw);
    if (!n) continue;
    if (isNegated(n)) {
      // 不允许「取消敏感」语法：只提示，不生效（门禁只许收紧）
      ignored++;
      try {
        process.stderr.write(`[carlos-flow] 已忽略否定式敏感规则（不允许放宽门禁）：${raw}\n`);
      } catch { /* stderr 不可写时静默 */ }
      continue;
    }
    if (kind === "extension") {
      const ext = n.startsWith(".") ? n : "." + n;
      if (!target.has(ext)) { target.add(ext); added++; }
    } else if (kind === "prefix") {
      const p = n.endsWith("/") ? n : n + "/";
      if (!target.includes(p)) { target.push(p); added++; }
    } else if (!target.has(n)) {
      target.add(n);
      added++;
    }
  }
  return { added, ignored };
}

/** 清空项目级扩展，回到内置基线（测试与「换项目」场景用）。 */
export function resetSensitiveRules() {
  EXTRA_SENSITIVE.names.clear();
  EXTRA_SENSITIVE.segments.clear();
  EXTRA_SENSITIVE.extensions.clear();
  EXTRA_SENSITIVE.prefixes.length = 0;
  extraConfigKey = "";
  extraConfigFile = "";
}

/**
 * 追加一份项目级敏感规则（**只增不减**）。
 * 接受 `.carlos.json` 的整份内容（读 `sensitive` 键），也接受直接给出的规则对象。
 * 返回实际生效的条数与被忽略的否定式条数，便于 status / 测试断言「真的加上了」。
 */
export function addProjectSensitiveRules(cfg) {
  const root = cfg && typeof cfg === "object" && !Array.isArray(cfg) ? cfg : {};
  const s = root.sensitive && typeof root.sensitive === "object" && !Array.isArray(root.sensitive)
    ? root.sensitive
    : root;
  const out = { names: 0, segments: 0, extensions: 0, prefixes: 0, ignored: 0 };
  const n = addRules(s.names, EXTRA_SENSITIVE.names, "name");
  out.names = n.added; out.ignored += n.ignored;
  const sg = addRules(s.segments, EXTRA_SENSITIVE.segments, "segment");
  out.segments = sg.added; out.ignored += sg.ignored;
  const ex = addRules(s.extensions, EXTRA_SENSITIVE.extensions, "extension");
  out.extensions = ex.added; out.ignored += ex.ignored;
  const px = addRules(s.prefixes, EXTRA_SENSITIVE.prefixes, "prefix");
  out.prefixes = px.added; out.ignored += px.ignored;
  return out;
}

/** 当前生效的敏感规则快照（内置基线 + 项目扩展），用于诊断与测试。 */
export function sensitiveRulesSnapshot() {
  return {
    builtin: {
      names: SENSITIVE_NAMES.size,
      segments: SENSITIVE_SEGMENTS.size,
      extensions: SENSITIVE_EXTENSIONS.size,
    },
    extra: {
      names: Array.from(EXTRA_SENSITIVE.names).sort(),
      segments: Array.from(EXTRA_SENSITIVE.segments).sort(),
      extensions: Array.from(EXTRA_SENSITIVE.extensions).sort(),
      prefixes: EXTRA_SENSITIVE.prefixes.slice().sort(),
    },
    configFile: extraConfigFile || null,
  };
}

/**
 * 从 startDir 逐级向上找 `.carlos.json`，加载其中的 `sensitive` 规则。
 *
 * 缓存：按「文件路径 + mtime + size」判定是否重复加载 —— 每次工具调用都会走一遍，
 * 不做缓存的话每个请求都要重新读盘解析。
 * 找不到配置时**清空扩展**（回到内置基线），避免上一个项目追加的规则污染本项目。
 */
export function loadProjectSensitiveConfig(startDir) {
  const start = typeof startDir === "string" && startDir ? path.resolve(startDir) : process.cwd();
  let dir = start;
  for (let i = 0; i < MAX_CONFIG_WALK; i++) {
    const file = path.join(dir, PROJECT_CONFIG_FILE);
    try {
      const st = fs.statSync(file);
      const key = file + "|" + st.mtimeMs + "|" + st.size;
      if (key === extraConfigKey) {
        return { loaded: extraConfigFile === file, file, cached: true };
      }
      let parsed = null;
      let parseError = null;
      try {
        parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (e) {
        parseError = e && e.message ? e.message : String(e);
      }
      resetSensitiveRules();
      if (parseError) {
        // 配置坏了 → 保持内置基线，绝不因此放宽门禁
        try {
          process.stderr.write(`[carlos-flow] .carlos.json 解析失败，已退回内置敏感基线：${parseError}\n`);
        } catch { /* ignore */ }
        extraConfigKey = key;
        return { loaded: false, file, error: parseError };
      }
      const applied = addProjectSensitiveRules(parsed);
      // 若项目配置中含有自定义触发规则（trigger 字段），同步加载
      if (parsed && parsed.trigger && typeof parsed.trigger === 'object') {
        try {
          const { TriggerEngine } = require('./trigger.js')
          // 追加自定义项目词表
        } catch {}
      }
      extraConfigKey = key;
      extraConfigFile = file;
      return { loaded: true, file, applied };
    } catch (e) {
      if (!e || e.code !== "ENOENT") {
        // 权限等其它错误：保持当前规则继续向上找
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (extraConfigKey) resetSensitiveRules();
  return { loaded: false, file: null };
}

// 元数据级：依赖清单 / 容器与构建定义（需用户确认，可放行；与 card.js 同一份清单）。
const METADATA_NAMES = new Set([
  "package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml",
  "poetry.lock", "requirements.txt",
  "dockerfile", "docker-compose.yml", "docker-compose.yaml", "makefile",
]);

export function isMetadata(rel) {
  if (typeof rel !== "string" || rel.length === 0) return false;
  const normalized = rel.replace(/\\/g, "/").toLowerCase();
  const segments = normalized.split("/").filter((s) => s.length > 0);
  const base = segments.length ? segments[segments.length - 1] : normalized;
  return METADATA_NAMES.has(base);
}

export function needsConfirm(rel) {
  return isSensitive(rel) || isMetadata(rel);
}

export function isSensitive(rel) {
  if (typeof rel !== "string" || rel.length === 0) return false;
  const normalized = rel.replace(/\\/g, "/").toLowerCase();
  const segments = normalized.split("/").filter((s) => s.length > 0);
  const base = segments.length ? segments[segments.length - 1] : normalized;

  if (SENSITIVE_NAMES.has(base)) return true;
  // 只检查目录段（不含最后一段文件名）：与 card.js 保持一致
  for (const seg of segments.slice(0, -1)) {
    if (SENSITIVE_SEGMENTS.has(seg)) return true;
  }
  for (const ext of SENSITIVE_EXTENSIONS) {
    if (base.endsWith(ext)) return true;
  }

  // 项目级扩展（只能追加；为空时零开销）
  if (EXTRA_SENSITIVE.names.size && EXTRA_SENSITIVE.names.has(base)) return true;
  if (EXTRA_SENSITIVE.segments.size) {
    for (const seg of segments.slice(0, -1)) {
      if (EXTRA_SENSITIVE.segments.has(seg)) return true;
    }
  }
  if (EXTRA_SENSITIVE.extensions.size) {
    for (const ext of EXTRA_SENSITIVE.extensions) {
      if (base.endsWith(ext)) return true;
    }
  }
  for (const prefix of EXTRA_SENSITIVE.prefixes) {
    if (normalized === prefix.slice(0, -1) || normalized.startsWith(prefix)) return true;
  }
  return false;
}

// ---- 文档卡（kind:'doc'）的路径保护 -----------------------------------------
//
// 文档卡独立于风险档位：它只决定「验证方式」（免代码 verify / 负对照，改走内容验收），
// 不放宽任何范围授权。所以文档路径必须同时满足两层，缺一不可：
//   ① 后缀白名单：只认明确的普通文档后缀（.json / .yml 等配置后缀不在其中）；
//   ② 路径保护：敏感文件、凭据、CI/工作流、包元数据、Agent 提示指令文件、
//      隐藏文件、以及会被系统别名解析走的写法（NTFS 流、8.3 短名、设备名）一律拒绝。
// 这里只做**词法**判定（纯函数、无磁盘访问）；符号链接 / 硬链接 / 真实落点由 card.js 复核。
// 绝不信任 Agent 自报 kind:'doc'：卡内每一条路径都要重新过这两层。
export const DOC_EXTENSIONS = Object.freeze([".md", ".markdown", ".txt", ".rst", ".adoc"]);

// 文件名黑名单：Agent 提示 / 指令文件、构建脚本伪装成 .txt/.md 的常见名。
const DOC_DENY_NAMES = new Set([
  "agents.md", "claude.md", "gemini.md", "codex.md", "qwen.md", "copilot-instructions.md",
  "skill.md", "cmakelists.txt",
]);
// 目录段黑名单：Agent 配置 / 提示目录、版本控制与 CI、依赖与编辑器配置。
const DOC_DENY_SEGMENTS = new Set([
  ".git", ".github", ".gitlab", ".claude", ".cursor", ".windsurf", ".opencode", ".codex",
  ".agents", ".gemini", ".kiro", ".roo", ".clinerules", ".vscode", ".idea", ".husky",
  ".carlos", "node_modules",
]);
// Windows 设备名：写入它们不会得到文件，而是别名到设备。
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/**
 * 词法判定：这条「仓库根相对路径」能不能进文档卡。
 * 返回 { ok:true } 或 { ok:false, reason }；reason 是给人看的拒绝原因。
 */
export function classifyDocPath(rel) {
  if (typeof rel !== "string" || !rel.trim()) return { ok: false, reason: "路径为空" };
  const raw = rel.trim().replace(/\\/g, "/");
  if (raw.includes("#")) return { ok: false, reason: "文档卡不支持符号级（#）范围：" + rel };
  if (/[\u0000-\u001f<>"|?*:]/.test(raw)) {
    return { ok: false, reason: "路径含不允许的字符（控制符 / NTFS 流 / 通配）：" + rel };
  }
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    return { ok: false, reason: "文档卡路径必须是仓库内相对路径：" + rel };
  }
  const normalized = raw.toLowerCase();
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0) return { ok: false, reason: "路径为空" };
  if (segments.includes("..")) return { ok: false, reason: "路径越出仓库：" + rel };
  for (const seg of segments) {
    // 末尾点 / 空格会被 Windows 悄悄去掉，写入的其实是另一个名字。
    if (/[. ]$/.test(seg)) return { ok: false, reason: "路径段以点或空格结尾（会被系统改名）：" + rel };
    // 8.3 短名别名（PROGRA~1）：无法词法证明它指向哪里。
    if (/~[0-9]/.test(seg)) return { ok: false, reason: "路径含 8.3 短名别名：" + rel };
  }
  const base = segments[segments.length - 1];
  if (base.startsWith(".")) return { ok: false, reason: "不接受隐藏文件作为文档：" + rel };
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot) : "";
  if (!DOC_EXTENSIONS.includes(ext)) {
    return { ok: false, reason: "不是受支持的文档后缀（仅 " + DOC_EXTENSIONS.join(" / ") + "）：" + rel };
  }
  if (WINDOWS_DEVICE.test(base.slice(0, dot))) {
    return { ok: false, reason: "路径是 Windows 设备名：" + rel };
  }
  if (DOC_DENY_NAMES.has(base) || /^(requirements|constraints)[-_.a-z0-9]*\.txt$/.test(base)) {
    return { ok: false, reason: "该文件名属于提示指令 / 构建依赖文件，不能按文档处理：" + rel };
  }
  for (const seg of segments.slice(0, -1)) {
    if (DOC_DENY_SEGMENTS.has(seg)) {
      return { ok: false, reason: "路径位于受保护目录（" + seg + "）：" + rel };
    }
  }
  // 敏感名单（内置基线 + 项目 .carlos.json 追加规则）一律不当文档。
  if (isSensitive(raw)) return { ok: false, reason: "敏感路径不能按文档处理：" + rel };
  return { ok: true };
}

export function riskTier(scope) {
  if (!Array.isArray(scope) || scope.length === 0) return "read_only";
  if (scope.some((p) => isSensitive(p))) return "sensitive";
  if (scope.length === 1) return "single_file";
  return "cross_module";
}