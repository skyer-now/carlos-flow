// 测试家目录隔离：必须作为测试文件的**第一个** import。
//
// ESM 按 import 书写顺序求值兄弟模块，所以本模块会在被测模块（src/trigger.js 在加载时就
// 固定 TRIGGER_HOME）之前执行，把 CARLOS_FLOW_HOME 指向一次性临时目录。
//
// 规则：
//   · 外部已显式设置 CARLOS_FLOW_HOME 且不指向真实家目录下的 .carlos-flow → 尊重它（CI / 包装脚本统一隔离）；
//   · 否则一律改到新建的临时目录，测试永远不写真实的 ~/.carlos-flow。
// 由 scripts/check-test-home-isolation.mjs 守护（伪家目录下跑测试，断言零写入）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.CARLOS_FLOW_TEST_MODE = '1'
const real = path.resolve(os.homedir(), '.carlos-flow').toLowerCase()
const cur = process.env.CARLOS_FLOW_HOME ? path.resolve(process.env.CARLOS_FLOW_HOME).toLowerCase() : ''
if (!cur || cur === real || cur.startsWith('~')) {
  process.env.CARLOS_FLOW_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-test-home-'))
}
delete process.env.CARLOS_FLOW_ROOT
export const TEST_HOME = process.env.CARLOS_FLOW_HOME
