// 测试夹具：模拟「由 Cindy 宿主托管启动」的 Node 工作进程。
// 真实宿主会注入 globalThis.__CINDY_NODE__（含 spawnEntry）；直连 stdio 客户端没有它，
// 此时 carlosContext 会被丢弃（见 src/host-context.js）。用法：node --import <本文件URL> src/index.js
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
globalThis.__CINDY_NODE__ = {
  spawnEntry: async (relative, args = []) =>
    spawn(process.execPath, [path.join(ROOT, relative), ...args], { stdio: 'pipe', windowsHide: true }),
}
