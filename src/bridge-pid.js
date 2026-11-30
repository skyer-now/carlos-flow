// bridge-pid.js — Bridge pid 工牌路径的**唯一真源**（client 与测试共用）。
//
// 为什么不能放仓库根（这是本文件存在的全部理由）：
//   仓库根就是 Cindy Forge 的打包树。Forge 不读 .gitignore，
//   实测 carlos-flow-3.3.3.cindy 里混进了 21 个 bridge-*.pid。
//   pid 工牌是运行时产物，一旦落进仓库根就必然被打进插件包。
//
// 现在统一落到状态目录：`$CARLOS_FLOW_HOME/pids/bridge-<port>.pid`
// （默认 `~/.carlos-flow/pids/`），仓库里不再产生任何 pid 文件。
//
// 注意：`bridge/mcp-bridge.js` 为了保持「可单独拷走」的自包含性，
// 内部有一份等价实现，改动本文件时需同步那三行常量。
import os from 'node:os'
import path from 'node:path'

export const FLOW_HOME_DIR = process.env.CARLOS_FLOW_HOME
  ? path.resolve(process.env.CARLOS_FLOW_HOME)
  : path.join(os.homedir(), '.carlos-flow')

export const PID_DIR = path.join(FLOW_HOME_DIR, 'pids')

export function pidFile(port) {
  return path.join(PID_DIR, `bridge-${port}.pid`)
}

export const PID_FILE_RE = /^bridge-\d+\.pid$/
