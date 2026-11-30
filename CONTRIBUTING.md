# 贡献指南

感谢您考虑为 Carlos 工作流做贡献！

## 🚀 快速开始

```bash
# 1. Fork 并克隆（单一仓库，Cindy / OpenCode 共用）
git clone https://github.com/skyer-now/carlos-flow.git

# 2. 安装依赖
npm install

# 3. 运行测试
npm test
```

## 📋 开发规范

### 分支策略
- `main` - 稳定发布分支，仅接受 PR 合并
- `develop` - 开发分支（如有）
- `feature/*` - 新功能
- `fix/*` - Bug 修复
- `docs/*` - 文档更新

### 提交规范
遵循 [Conventional Commits](https://www.conventionalcommits.org/)：
```
feat: 添加新工具 flow_xxx
fix: 修复 Bridge 启动竞态
docs: 更新 README 安装说明
test: 增加冒烟测试用例
refactor: 重构 state.js 审计链逻辑
```

### 代码风格
- ESM 模块 (`type: "module"`)
- 2 空格缩进
- 单引号字符串
- 尾逗号（多行对象/数组）
- 无分号（JS 标准风格）

## 🧪 测试要求

所有 PR 必须通过：
```bash
npm test          # 冒烟测试（隔离临时目录）
npm run test:e2e  # 端到端测试（需配置环境变量）
```

新增功能需添加对应测试用例。

## 🔒 安全相关

- 发现安全漏洞请**私下报告**（见 SECURITY.md）
- 不要在代码/测试/提交中包含真实密钥、Token、路径
- 所有敏感配置必须走环境变量或 Cindy 密钥库

## 📦 发布流程与排障指南

维护者操作：
1. 更新版本号：`npm version patch|minor|major`
2. 推送标签：`git push origin main --tags`
3. GitHub Actions 自动执行门禁并发布到 npm，生成 GitHub Release

### ⚠️ GitHub Releases `latest` 标记冲突与列表倒挂排障

**现象**：
- 发布新版本后，`/releases` 页面首条被旧版本占据，或异常版本在未登录访客视图中被整条隐藏；
- 根因：GitHub Releases 的 `make_latest` 指针在历史 patch 编辑后未正确更新，导致 release 列表索引与 `isLatest` 对象冲突。

**修复规程**：
- 发布流水线已内置 `scripts/check-release-order.mjs`，在创建 Release 后刚性断言列表首条；
- 若需手动自愈，可在 Actions 中运行 `Release Order Guard` 工作流（`.github/workflows/release-order-guard.yml`），通过 `PATCH make_latest` 指针一键复位，绝不修改发布内容或删除历史版本。

## 🤝 行为准则

请遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

---

**单一仓库**：v2.6.0 起已合并为单一仓库 `carlos-flow`，本文件适用于全部支持的平台。