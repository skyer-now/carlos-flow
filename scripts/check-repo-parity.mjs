#!/usr/bin/env node
// check-repo-parity.mjs — 单包一致性守卫（v2.6.0+）
//
// 历史背景：v2.5.x 是「双仓架构」（carlos-flow-cindy + carlos-flow-opencode），
// 这个脚本负责防止跨仓同步时把某一版的文件整份覆盖到另一版，
// 导致两个适配版身份混淆（例如 opencode 仓的 README 变成「Cindy 适配版」）。
//
// v2.6.0 起合并为**单一包** carlos-flow，双仓比对已无意义 ——
// 跨版本漂移的根因（两份核心逻辑各自维护）已经消除。
// 但「身份一致性」这个诉求依然成立，且更重要：单一包对外宣称自己是
// 一个统一的六平台产品，任何一处版本号/文档/清单不一致都会直接暴露给用户。
//
// 所以本脚本从「双仓比对」重构为「单包身份与产物一致性守卫」：
//   1) 【身份】package.json.name 必须是 carlos-flow（不是旧的 -cindy / -opencode）
//   2) 【版本】package.json / package-lock.json / ghost.json / TRIGGER_GUIDE.md
//      四处版本号必须完全一致
//   3) 【文档】README.md 与 README.zh.md 必须逐字一致（双语不漂移）
//      README.en.md 必须是英文版（不是中文副本）
//   4) 【产物】npm 包内容必须包含 6 平台初始化所需的全部文件，
//      且不含敏感/临时文件（.npmrc / secret / .bak / fix_ / debug_）
//   5) 【模板】templates/ 下 4 套模板 + opencode.json.template + .mcprc.template
//      必须存在且是合法 JSON
//
// 用法：
//   node scripts/check-repo-parity.mjs            # 检查
//   node scripts/check-repo-parity.mjs --check    # 同上（默认即 check）
//
// 退出码：0 = 一致；1 = 发现不一致（逐条打印明细）。
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve, dirname } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

let failed = 0;
const pass = (msg) => console.log(`  ✅ ${msg}`);
const fail = (msg) => { console.log(`  ❌ ${msg}`); failed++; };
const section = (title) => console.log(`\n▶ ${title}`);

console.log("=".repeat(64));
console.log("Carlos Flow 单包一致性守卫（身份 / 版本 / 文档 / 产物）");
console.log(`  仓库: ${ROOT}`);
console.log("=".repeat(64));

const readText = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
const readJson = (p) => { const t = readText(p); if (t == null) return null; try { return JSON.parse(t); } catch { return null; } };

// ---- 1. 身份 ----
section("身份（package.json.name）");
const pkg = readJson(join(ROOT, "package.json"));
if (!pkg) {
  fail("package.json 读不到或不是合法 JSON");
} else if (pkg.name !== "carlos-flow") {
  fail(`package.json.name = "${pkg.name}"，期望 "carlos-flow"（v2.5.x 的 carlos-flow-cindy / carlos-flow-opencode 已废弃）`);
} else {
  pass(`package.json.name = carlos-flow`);
}

// ---- 2. 版本一致 ----
section("版本一致性（package.json / lock / ghost.json / TRIGGER_GUIDE.md）");
if (pkg) {
  const ver = pkg.version;
  const lock = readJson(join(ROOT, "package-lock.json"));
  const lockVer = lock && (lock.version || (lock.packages && lock.packages[""] && lock.packages[""].version));
  if (lockVer === ver) pass(`package-lock.json = ${lockVer}`);
  else fail(`package-lock.json = ${lockVer || "(读不到)"}，期望 ${ver}（release.yml 的 npm ci 会因此失败）`);

  const ghost = readJson(join(ROOT, "ghost.json"));
  if (ghost) {
    if (ghost.version === ver) pass(`ghost.json = ${ghost.version}`);
    else fail(`ghost.json = ${ghost.version}，期望 ${ver}（Cindy 插件市场会显示这个版本号）`);
  } else {
    fail("ghost.json 读不到或不是合法 JSON");
  }

  const guide = readText(join(ROOT, "TRIGGER_GUIDE.md")) || "";
  const m = guide.match(/\*\*版本\*\*\s*:\s*v?(\d+\.\d+\.\d+)/);
  if (m && m[1] === ver) pass(`TRIGGER_GUIDE.md = ${m[1]}`);
  else fail(`TRIGGER_GUIDE.md 版本 = ${m ? m[1] : "(提取不到)"}，期望 ${ver}`);

  const relNotes = readText(join(ROOT, "RELEASE_NOTES.md")) || "";
  const relNotesVer = (relNotes.match(/^# Carlos Flow v(\d+\.\d+\.\d+) 发布说明/m) || [])[1];
  if (relNotesVer === ver) pass(`RELEASE_NOTES.md 顶部 = v${relNotesVer}`);
  else fail(`RELEASE_NOTES.md 顶部 = ${relNotesVer ? `v${relNotesVer}` : "(提取不到)"}，期望 v${ver}`);

  const changelog = readText(join(ROOT, "CHANGELOG.md")) || "";
  const topVer = (changelog.match(/^## \[(\d+\.\d+\.\d+)\]/m) || [])[1];
  if (topVer === ver) pass(`CHANGELOG.md 顶部 = ${topVer}`);
  else fail(`CHANGELOG.md 顶部 = ${topVer || "(提取不到)"}，期望 ${ver}`);

  // 检查双语 README 顶部的 Version Badge 是否与 package.json 一致
  const checkBadge = (filename, content) => {
    if (!content) return fail(`${filename} 读不到`);
    // 检查 Version Badge (中英文 Badge 风格不同：中文用 version-X.Y.Z-blue，英文用 npm/v 动态 badge 或 version-X.Y.Z-blue)
    const badgeMatch = content.match(/img\.shields\.io\/badge\/version-([^-\s)]+)-blue/i) || content.match(/img\.shields\.io\/npm\/v\/carlos-flow/i);
    if (badgeMatch) {
      if (badgeMatch[1]) {
        if (badgeMatch[1] === ver) {
          pass(`${filename} 顶部 Version Badge = ${badgeMatch[1]}`);
        } else {
          fail(`${filename} 顶部 Version Badge = ${badgeMatch[1]}，期望 ${ver}`);
        }
      } else {
        pass(`${filename} 顶部采用 npm dynamic badge`);
      }
    } else {
      fail(`${filename} 顶部 Version Badge 未提取到`);
    }

    // 检查特性大纲标题版本号是否对齐
    if (filename === "README.md" || filename === "README.zh.md") {
      const headerMatch = content.match(/## 🌟 核心特性与亮点\s*\(v(\d+\.\d+\.\d+)\)/);
      const headerVer = headerMatch ? headerMatch[1] : null;
      if (headerVer === ver) {
        pass(`${filename} 特性大纲标题版本 = ${headerVer}`);
      } else {
        fail(`${filename} 特性大纲标题版本 = ${headerVer || "(未指定/不符)"}，期望 v${ver}`);
      }
      // 强门禁：首页核心特性大纲首段必须包含当前版本的更新说明标题（### vX.Y.Z 更新说明），严禁只升版本号不写新特性
      const updateSectionMatch = content.match(/###\s+v(\d+\.\d+\.\d+)\s+更新说明/);
      const updateVer = updateSectionMatch ? updateSectionMatch[1] : null;
      if (updateVer === ver) {
        pass(`${filename} 首屏更新说明已包含当前版本 v${ver}`);
      } else {
        fail(`${filename} 首屏更新说明为 v${updateVer || "(缺失)"}，未同步当前版本 v${ver} 的更新说明正文！`);
      }
    }
    if (filename === "README.en.md") {
      const headerMatch = content.match(/## 🌟 Highlights & New Features in v(\d+\.\d+\.\d+)/);
      const headerVer = headerMatch ? headerMatch[1] : null;
      if (headerVer === ver) {
        pass(`${filename} 特性大纲标题版本 = ${headerVer}`);
      } else {
        fail(`${filename} 特性大纲标题版本 = ${headerVer || "(未指定/不符)"}，期望 v${ver}`);
      }
      // 强门禁：英文版首屏更新说明也必须包含当前版本
      const updateSectionMatch = content.match(/###\s+v(\d+\.\d+\.\d+)\s+Changelog/i);
      const updateVer = updateSectionMatch ? updateSectionMatch[1] : null;
      if (updateVer === ver) {
        pass(`${filename} 首屏更新说明已包含当前版本 v${ver}`);
      } else {
        fail(`${filename} 首屏更新说明为 v${updateVer || "(缺失)"}，未同步当前版本 v${ver} 的更新说明正文！`);
      }
    }
    if (filename === "README.ja.md") {
      const headerMatch = content.match(/## 🌟 主な機能とハイライト\s*\(v(\d+\.\d+\.\d+)\)/);
      const headerVer = headerMatch ? headerMatch[1] : null;
      if (headerVer === ver) pass(`${filename} 機能ハイライト見出し版本 = ${headerVer}`);
      else fail(`${filename} 機能ハイライト見出し版本 = ${headerVer || "(未指定/不符)"}，期望 v${ver}`);
      const updateSectionMatch = content.match(/###\s+v(\d+\.\d+\.\d+)\s+アップデート内容/);
      const updateVer = updateSectionMatch ? updateSectionMatch[1] : null;
      if (updateVer === ver) pass(`${filename} 初回表示の更新内容に現在版 v${ver} を含む`);
      else fail(`${filename} 初回表示の更新内容が v${updateVer || "(缺失)"}，未同期 v${ver}`);
    }
    if (filename === "README.ru.md") {
      const headerMatch = content.match(/## 🌟 Ключевые возможности и преимущества\s*\(v(\d+\.\d+\.\d+)\)/);
      const headerVer = headerMatch ? headerMatch[1] : null;
      if (headerVer === ver) pass(`${filename} версия заголовка возможностей = ${headerVer}`);
      else fail(`${filename} версия заголовка возможностей = ${headerVer || "(未指定/不符)"}，期望 v${ver}`);
      const updateSectionMatch = content.match(/###\s+v(\d+\.\d+\.\d+)\s+Обновление/);
      const updateVer = updateSectionMatch ? updateSectionMatch[1] : null;
      if (updateVer === ver) pass(`${filename} первый экран содержит обновление v${ver}`);
      else fail(`${filename} первый экран содержит v${updateVer || "(缺失)"}，未同步 v${ver}`);
    }
  };
  checkBadge("README.md", readText(join(ROOT, "README.md")));
  checkBadge("README.zh.md", readText(join(ROOT, "README.zh.md")));
  checkBadge("README.en.md", readText(join(ROOT, "README.en.md")));
  checkBadge("README.ja.md", readText(join(ROOT, "README.ja.md")));
  checkBadge("README.ru.md", readText(join(ROOT, "README.ru.md")));
}

// ---- 3. 文档一致性 ----
section("文档一致性（中英日俄多语言零漂移）");
const readme = readText(join(ROOT, "README.md"));
const readmeZh = readText(join(ROOT, "README.zh.md"));
const readmeEn = readText(join(ROOT, "README.en.md"));
const readmeJa = readText(join(ROOT, "README.ja.md"));
const readmeRu = readText(join(ROOT, "README.ru.md"));

if (readme && readmeZh) {
  if (readme === readmeZh) pass("README.md == README.zh.md");
  else fail("README.md 与 README.zh.md 不一致（跑 npm run sync:readme）");
} else {
  fail("README.md 或 README.zh.md 缺失");
}

const ALL_NAV = ["(README.zh.md)", "(README.en.md)", "(README.ja.md)", "(README.ru.md)"];
for (const [name, content] of [["README.md", readme], ["README.en.md", readmeEn], ["README.ja.md", readmeJa], ["README.ru.md", readmeRu]]) {
  if (!content) { fail(`${name} 缺失`); continue; }
  const navOk = ALL_NAV.every((target) => content.includes(target));
  if (navOk) pass(`${name} 含四语言切换导航栏`);
  else fail(`${name} 缺语言切换导航栏`);
}
if (readmeEn) {
  const enLooksZh = /^#\s+.*(中文)/m.test(readmeEn.split("\n").slice(0, 12).join("\n"));
  if (enLooksZh) fail("README.en.md 看起来是中文版（复制错了）");
  else pass("README.en.md 是英文版");
} else {
  fail("README.en.md 缺失");
}
if (readmeJa) {
  if (/^## 🌟 主な機能とハイライト/m.test(readmeJa)) pass("README.ja.md 是日文版");
  else fail("README.ja.md 看起来不是日文版");
} else {
  fail("README.ja.md 缺失");
}
if (readmeRu) {
  if (/^## 🌟 Ключевые возможности и преимущества/m.test(readmeRu)) pass("README.ru.md 是俄文版");
  else fail("README.ru.md 看起来不是俄文版");
} else {
  fail("README.ru.md 缺失");
}
if (readme) {
  for (const link of ["./MIGRATION.md", "./TRIGGER_GUIDE.md", "./CHANGELOG.md"]) {
    if (readme.includes(link)) pass(`README.md 链接到 ${link}`);
    else fail(`README.md 未链接到 ${link}`);
  }
}

// ---- 4. 产物内容 ----
section("产物内容（npm 包必须包含的文件）");
const REQUIRED_FILES = [
  "client/carlos.js",
  "src/index.js",
  "src/trigger.js",
  "src/state.js",
  "bridge/mcp-bridge.js",
  "plugins/carlos-flow-trigger.js",
  "ghost.json",
  "opencode.json.template",
  ".mcprc.template",
  "trigger-config.usable.json",
  "templates/cursor/mcp.json",
  "templates/cline/mcp.json",
  "templates/vscode/mcp.json",
  "templates/claude/claude_desktop_config.json",
  "templates/opencode/mcp.json",
  "README.md",
  "README.zh.md",
  "README.en.md",
  "README.ja.md",
  "README.ru.md",
  "TRIGGER_GUIDE.md",
  "MIGRATION.md",
  "CHANGELOG.md",
  "LICENSE",
  "NOTICE",
  "AI-USAGE-POLICY.md",
];
for (const f of REQUIRED_FILES) {
  if (existsSync(join(ROOT, f))) pass(f);
  else fail(`缺少 ${f}`);
}

// 仓库根不再保留可被 OpenCode 项目级自动加载的 opencode.json；导出指向模板文件。
if (!existsSync(join(ROOT, "templates/opencode/mcp.json"))) fail("缺少 templates/opencode/mcp.json（./opencode 导出目标）");
if (existsSync(join(ROOT, "opencode.json"))) fail("仓库根不应保留 opencode.json（会导致 __ROOT__ 未渲染就被 OpenCode 加载）");
if (pkg && pkg.exports?.["./opencode"] !== "./templates/opencode/mcp.json") {
  fail(`package.json exports["./opencode"] 必须指向 ./templates/opencode/mcp.json（当前 ${pkg.exports?.["./opencode"] || "(缺失)"}）`);
} else if (pkg) {
  pass('package.json exports["./opencode"] 指向 templates/opencode/mcp.json');
}

// ---- 4b. bin 入口必须有 shebang ----
section("bin 入口（必须有 shebang，否则全局命令不可用）");
// npm 的 cmd-shim 会读目标文件的首行 shebang来决定怎么生成 shim。
// **没有 shebang** 时它会把目标当成 shell 脚本直接 exec —— 于是在 Git Bash /
// Linux 上 `carlos-flow init --target cindy` 会报
//   「client/carlos.js: line 1: //: Is a directory」
// （Windows 的 .cmd shim 反而正常，所以问题只在类 Unix 环境下暴露，容易漏测）。
const binEntries = (pkg && pkg.bin) || {};
for (const [name, rel] of Object.entries(binEntries)) {
  const text = readText(join(ROOT, rel));
  if (text == null) {
    fail(`bin ${name} → ${rel} 不存在`);
  } else if (text.startsWith("#!")) {
    const line = text.split("\n")[0];
    if (/node/.test(line)) pass(`bin ${name} → ${rel} 的 shebang 正确（${line}）`);
    else fail(`bin ${name} → ${rel} 的 shebang 不是 node：${line}`);
  } else {
    fail(`bin ${name} → ${rel} 缺少 shebang（全局命令会不可用）`);
  }
}

// ---- 5. 模板必须是合法 JSON ----
section("模板合法性（必须是合法 JSON，不能带注释）");
const JSON_FILES = [
  "ghost.json",
  "opencode.json.template",
  "templates/cursor/mcp.json",
  "templates/cline/mcp.json",
  "templates/vscode/mcp.json",
  "templates/claude/claude_desktop_config.json",
  "templates/opencode/mcp.json",
  "trigger-config.usable.json",
];
for (const f of JSON_FILES) {
  const j = readJson(join(ROOT, f));
  if (j) pass(`${f} 是合法 JSON`);
  else fail(`${f} 不是合法 JSON（含注释或语法错误）`);
}

// ---- 6. 敏感文件不得进包 ----
section("敏感 / 临时文件（不得随包分发）");
// 判定对象是「**实际会被发布的那批文件**」，而不是工作区里的所有文件 ——
// 工作区可以有 .npmrc.local 这类本机凭据文件（已被 .gitignore 排除），
// 但它们绝不能出现在 npm 包里。按 package.json 的 files 白名单推导发布集合。
const publishedSet = (() => {
  const out = [];
  const filesList = Array.isArray(pkg && pkg.files) ? pkg.files : [];
  const add = (rel) => {
    const full = join(ROOT, rel);
    if (!existsSync(full)) return;
    let st;
    try { st = statSync(full); } catch { return; }
    if (st.isDirectory()) {
      for (const e of readdirSync(full)) add(rel.replace(/\/$/, "") + "/" + e);
    } else {
      out.push(rel.replace(/\\/g, "/"));
    }
  };
  for (const f of filesList) add(f);
  return out;
})();

const FORBIDDEN = [/^\.npmrc$/, /^\.npmrc\.local$/, /secret\.json$/, /\.b64$/, /\.bak$/, /^fix_/, /^debug_/, /^\.mutation-report\.md$/, /\.pid$/];
let bad = 0;
for (const rel of publishedSet) {
  if (FORBIDDEN.some((re) => re.test(rel))) {
    fail(`发布集合里含敏感/临时文件：${rel}`);
    bad++;
  }
}
if (!bad) pass(`发布集合无敏感/临时文件（共 ${publishedSet.length} 个文件）`);

console.log("\n" + "=".repeat(64));
if (failed) {
  console.log(`❌ 单包一致性检查失败：${failed} 项不通过`);
  console.log("=".repeat(64));
  process.exit(1);
}
console.log("✅ 单包一致性检查全部通过");
console.log("=".repeat(64));
process.exit(0);