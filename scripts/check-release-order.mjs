#!/usr/bin/env node
// GitHub Releases 顺序与最新版本校验脚本
//
// 作用：
//   1. 断言当前 Releases 列表的第一条（最新发布项）必须严格等于目标版本 (targetTag)；
//   2. 断言 /releases/latest 指针重定向或目标对象必须等于 targetTag；
//   3. 消除历史 patch 或 make_latest 指针漂移导致列表倒挂或匿名访客被隐藏的严重 Bug。

import { execSync } from 'node:child_process';
import https from 'node:https';

const targetTag = process.argv[2] ? (process.argv[2].startsWith('v') ? process.argv[2] : `v${process.argv[2]}`) : '';
const repo = process.env.GITHUB_REPOSITORY || 'skyer-now/carlos-flow';

console.log(`==============================================`);
console.log(`🔍 校验 GitHub Releases 顺序与 latest 指针`);
console.log(`   仓库: ${repo}`);
console.log(`   目标版本: ${targetTag || '(自适应检测最新)'}`);
console.log(`==============================================`);

async function fetchReleasesViaGh() {
  try {
    const listRaw = execSync(`gh api "repos/${repo}/releases?per_page=10"`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const list = JSON.parse(listRaw);
    const latestRaw = execSync(`gh api "repos/${repo}/releases/latest"`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const latest = JSON.parse(latestRaw);
    return { list, latest };
  } catch {
    return null;
  }
}

async function fetchReleasesViaHttps() {
  const getJson = (urlPath) => new Promise((resolve) => {
    https.get({
      hostname: 'api.github.com',
      path: urlPath,
      headers: {
        'User-Agent': 'Carlos-Release-Order-Guard',
        ...(process.env.GITHUB_TOKEN ? { 'Authorization': `token ${process.env.GITHUB_TOKEN}` } : {}),
      },
    }, (res) => {
      let raw = '';
      res.on('data', (d) => { raw += d; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw));
        } catch {
          resolve(null);
        }
      });
    }).on('error', () => resolve(null));
  });

  const list = await getJson(`/repos/${repo}/releases?per_page=10`);
  const latest = await getJson(`/repos/${repo}/releases/latest`);
  return { list, latest };
}

async function main() {
  let data = await fetchReleasesViaGh();
  if (!data || !Array.isArray(data.list)) {
    data = await fetchReleasesViaHttps();
  }

  if (!data || !Array.isArray(data.list) || data.list.length === 0) {
    console.warn(`⚠️  无法从 GitHub API 获取 Releases 列表（可能为离线环境或网络受限），跳过在线断言。`);
    process.exit(0);
  }

  const firstRelease = data.list[0];
  const firstTag = firstRelease.tag_name;
  const latestTag = data.latest?.tag_name;

  console.log(`▶ 线上 Releases 列表首条: ${firstTag}`);
  console.log(`▶ 线上 releases/latest 指向: ${latestTag}`);

  if (targetTag) {
    if (firstTag !== targetTag) {
      console.error(`❌ 错误: Releases 列表第一条 (${firstTag}) 与目标版本 (${targetTag}) 不一致！存在顺序倒挂问题。`);
      process.exit(1);
    }
    if (latestTag && latestTag !== targetTag) {
      console.error(`❌ 错误: releases/latest 指向 (${latestTag}) 与目标版本 (${targetTag}) 不一致！`);
      process.exit(1);
    }
  } else {
    if (latestTag && firstTag !== latestTag) {
      console.error(`❌ 错误: Releases 列表首条 (${firstTag}) 与 latest 指向 (${latestTag}) 不一致！存在漂移风险。`);
      process.exit(1);
    }
  }

  console.log(`==============================================`);
  console.log(`✅ GitHub Releases 顺序与最新指针完全一致`);
  console.log(`==============================================`);
}

main().catch((err) => {
  console.error(`❌ 执行校验失败:`, err);
  process.exit(1);
});
