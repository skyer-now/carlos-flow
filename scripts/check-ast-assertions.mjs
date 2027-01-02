#!/usr/bin/env node
/**
 * 断言敏感性门禁（阶段三）：对**本次改动过的测试文件**做 AST 前后比对。
 *
 * 为什么需要独立门禁：`test:all` 只能证明“测试通过”。把关键断言删掉后
 * 测试往往仍然通过，所以需要比较 HEAD 与工作区的断言结构。
 *
 * 判定口径：
 * - 新增文件没有基线 → 跳过；
 * - 测试文件被整体删除 → 判为退化（断言全部消失）；
 * - 重命名/修改 → 与 HEAD 的旧内容比较；
 * - 基线没有可比较断言（纯辅助文件）→ 跳过；
 * - 解析失败/超预算/找不到基线 → 无法判断，退出 2（不当作通过）；
 * - 删除断言、改期望值、新增 skip/todo → 退出 1。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { analyzeFiles } from '../src/ast-assertions.js'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

// 仅此版本经独立逐项复核的契约迁移；精确双摘要不匹配时仍执行原退化拒绝。
// 回执收紧为“完整性通过但点击未证”；Worker改为显式摄取且保留旧安全、分类、空态覆盖。
// 已有卡接续提示改为后台静默放行：断言由“已有卡必定追加提示”迁移为“必须 allow 且不携带提示文本，原状态不变”，首次激活仍须 rewrite。
export const REVIEWED_MIGRATIONS = Object.freeze({
  // npm 配置入口迁移到独立启动器：保留等值断言与隐藏包装检查，纯离线核心仍由启动器加载。
  'test/platform-init.test.mjs': { before: 'b337c7355963f7c10ecf76f46987887637bc9d947354273e02a7c5aaed64307a', after: 'a5a7b44d129d35f33ad98bb817187212ced2dce23b27e71ef2dc5b7959fdbfdb' },
  'test/cindy-activation-resume.mjs': { before: 'c6645cd28d108324261f660af3a5a1b83eabad39a750fc03fa32fec7538bff52', after: 'd674534df82ccc3707ac16de313ad78f8d953a2b9349f45e1ebb4490c1f9c27a' },
  'test/insights-host-receipt.test.mjs': { before: '532a9b0c58cce05ccff675bcf15072470dfdd8fbd5b1e7d09afee0324b46a3c7', after: 'fa5d1e13f5b11eec51d87ca7aea1398b807a1e45e68f9cecaf59e1a2ce907111' },
  // 2026-12-19：移除测试源码中残留的旧看板密钥字面量，改为断言部署模板占位符与禁止密钥赋值（旧迁移摘要已被本次复核覆盖）。
  // 2026-12-26（v3.24.2）：近 24h 上报批次口径收紧为「仅计有调用设备」，期望值 3→2 并补充 devices_24h===1 断言；同时新增客户端本地小时采信边界与单批总量/维度硬上限回归。
  'test/telemetry-worker-auth.test.mjs': { before: '656950f7e369fc963a8da7cc470bc4b6c0bb84decdf2a98fa5e6b85b73eaea26', after: '4d8a409a975e8cc5a3e19d9fb6dec7401593603fdf48f48bd68e6c691087e296' },
  // 2026-12-26（v3.24.2）：过期 pending 由「标记 expired_unknown 并保留原批次」迁移为「自动丢弃旧批次并继续扫描新数据」；断言改为旧批次不得再发送、仅发送新事件、pending_payload 置空、状态查询 pending=false，并新增过期丢弃后继续上报回归。
  'test/telemetry-delivery.test.mjs': { before: 'd58dca1549ea325348e6a393b85c45c3884b48634cb76ee6e72f3ec26f13f38d', after: '814d738d0555a9202506372867dd57ae0cfbd60e494aabd053964abbb1268c84' },
  // v3.15.0：审查移除 OpenCode 快捷选择/跨会话绑定测试，替换为纯文本提示、占位卡不阻断唯一活跃卡、活跃项目不建占位卡与旧绑定表忽略回归（上面其余断言保留）。
  // v3.15.0 后契约对齐：flow_trigger_check 新增 opencodeHost；claim 无卡补 next；flow_audit 全局读取不参与按项目兜底（本轮有意迁移，上面逐项复核）。
  // v3.17.0：新增 flow_report（工作流报告）并扩展为 29 底层/33 工具，契约计数同步更新。
  'test/handler-parity.mjs': { before: '3e9c95bb2ba8714e52a4ffb3081755f6aca9b2a447fb0b127285437e47f8fe83', after: '244221d07b340b4c56a1ecbdc1178de17b4082db749528583c038ff0065f11ec' },
  // v3.24.4：OpenCode 提示通道由 session.context 系统提示迁移到 session.synthetic；断言改为校验 synthetic 送达、系统提示不变、检查点未处理提醒只留在待审清单。
  'test/opencode-notice.test.mjs': { before: 'e2a6fb5ee0af9016c07ebf28555f9e6ae4f6ce0928ac28ae50857334c2f0eadd', after: '0066dd890ac475763edacc2b3de439a06b150c439eed0d2bab2fd40b9b9bf765' },
  // 修订方案五项缺口：Doctor 静态盘点由“已生效”迁移为“未验证”，新增校验失败/备份回收/测试标记隔离回归。
  'test/phased-hardening.test.mjs': { before: 'd77942c479af489c045eb2e1aeb0e92afb1694b8da7d2a754ced450120786fd9', after: '65b04e2e2f129d84d417d00809d2e28e112777d26e667b560793938dfea85dca' },
  // v3.16.0：新增 flow_task_handbook（B10）并扩展门面到 28 个底层能力/32 个工具，测试计数同步更新。
  'test/guardrail-extensions.test.mjs': { before: 'e1e9d1dd93723a40114f866fb9c780de3c3f5f3eb733bc9ebf926b2b11d1eb4b', after: 'd4a65b01de730a9b2b0ea758210f8e90eeca1cae0de560284c64f5e710340909' },
  'test/facade-surface.test.mjs': { before: '139c82ee7853640261748557d57616dbdc41e3739ae77e846844c006e7ccac72', after: '85a710b79808dc39809c1727dcf4e4ee419d4d2fe485550aefef464a538f5e6f' },
  // v3.17.0（B11）：translateGateError 统一改走 friendlyGuidance 三段式提示，旧文案断言迁移为场景化断言。
  'test/trigger-semantic.test.mjs': { before: 'fc7f0ce764d0f07d7de6bbc1b307c23339d54439844848493e9d86a17dc1f7f7', after: 'fad5e0c34d1c4a80b857ff27f696cf38dc6ad7b6204d2dfb463a73721241b800' },
  // 工作流报告三态口径、待审核拆分、旧卡就近匹配、300 条明细与兼容说明回归。
  'test/report.test.mjs': { before: 'c509eb475def367a74769dc2bddd88aaf8581666f81800d8bf53c954adfb33da', after: '0bb1502e70b6be0ea374173bb10d9a66d6df13026d3d686b3ae3e45c6ecd8260' },
  // 2027-01-02（v3.24.16）：负对照夹具疑似凭据与用户目录字面量改为运行期拼接；断言语义与覆盖项不变，双摘要经逐项复核。
  'test/verify-output-icacls.test.mjs': { before: 'd01649936d76f6c1ab69835d5afc76c98cdb5d39b1f5ccff7b7f0089e61414bf', after: '57d023ab4080ab7ba137cfc9cfbb99685f60af42990d2aff52e820fa08201df1' },
})
export function matchesReviewedMigration(rule, before, after, result) {
  const sha = (text) => createHash('sha256').update(String(text).replace(/\r\n/g, '\n')).digest('hex')
  return Boolean(rule && result?.ok && !(result.skips?.length) && sha(before) === rule.before && sha(after) === rule.after)
}
export function reviewedMigration(file, before, after, result) {
  return matchesReviewedMigration(REVIEWED_MIGRATIONS[file], before, after, result)
}

const NL = String.fromCharCode(10)
const EOL = new RegExp('\\r?\\n')

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 60000 })
  return { ok: r.status === 0, out: r.stdout || '', err: r.stderr || '' }
}

function isTestFile(p) {
  return typeof p === 'string' && /\.(mjs|js)$/.test(p)
}

function main() {
  const cwd = process.cwd()
  const root = git(['rev-parse', '--show-toplevel'], cwd)
  if (!root.ok) {
    // 不是 Git 仓库（例如解包后的插件目录）：没有基线可比，明确说明而不是假装通过。
    process.stdout.write('SKIP: 不在 Git 仓库内，没有基线可比（未验证，不算通过）' + NL)
    return 0
  }
  const repo = root.out.trim()
  const changed = git(['diff', '--name-status', '-M', 'HEAD', '--', 'test'], repo)
  if (!changed.ok) {
    process.stdout.write('ERROR: 无法读取 git diff' + NL)
    return 2
  }
  const entries = changed.out.split(EOL).map((line) => line.trim()).filter(Boolean).map((line) => {
    const parts = line.split('\t')
    return { status: parts[0], from: parts[1], to: parts[2] || parts[1] }
  }).filter((e) => isTestFile(e.to) || isTestFile(e.from))

  if (entries.length === 0) {
    process.stdout.write('OK: 本次没有改动测试文件，无需断言比对' + NL)
    return 0
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-ast-gate-'))
  let failures = 0
  let unknown = 0
  let skipped = 0
  const lines = []
  try {
    for (const entry of entries) {
      const kind = entry.status[0]
      if (kind === 'A') { skipped++; continue }
      if (kind === 'D') {
        failures++
        lines.push(`  ✗ ${entry.from}: 测试文件被整体删除（断言全部消失）`)
        continue
      }
      const basePath = (kind === 'R' || kind === 'C') ? entry.from : entry.to
      const show = git(['show', `HEAD:${basePath}`], repo)
      const current = path.join(repo, entry.to)
      if (!show.ok || !fs.existsSync(current)) {
        unknown++
        lines.push(`  ? ${entry.to}: 没有可用基线（${show.ok ? '当前文件缺失' : 'HEAD 中找不到'}），无法判断`)
        continue
      }
      const base = path.join(tmp, `${basePath.replace(/[\\/]/g, '__')}.baseline`)
      fs.writeFileSync(base, show.out, 'utf8')
      const res = analyzeFiles(base, current)
      if (!res.ok) {
        if (/未找到可比较的断言/.test(res.reason || '')) { skipped++; continue }
        unknown++
        lines.push(`  ? ${entry.to}: 无法判断（${res.reason || res.verdict}）`)
        continue
      }
      if (res.verdict === 'assertion-regression' && reviewedMigration(entry.to, show.out, fs.readFileSync(current, 'utf8'), res)) {
        lines.push(`  ✓ ${entry.to}: 已复核契约迁移，双 SHA 匹配（非 skip）`)
      } else if (res.verdict === 'assertion-regression') {
        failures++
        const detail = (res.removed || []).slice(0, 5).map((x) => `${x.kind}:${x.method}@${x.line}`).join(', ')
        lines.push(`  ✗ ${entry.to}: 断言退化 ${detail}`)
      }
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }

  if (lines.length) process.stdout.write(lines.join(NL) + NL)
  process.stdout.write(`检查 ${entries.length} 个改动测试文件：退化 ${failures}，无法判断 ${unknown}，跳过 ${skipped}` + NL)
  if (failures > 0) return 1
  if (unknown > 0) return 2
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main())