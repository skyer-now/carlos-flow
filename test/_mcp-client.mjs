// 极简 MCP stdio 客户端（测试专用）
//
// 用途：给 test/mcp-stdio.mjs 与 test/cindy-dispatch.mjs 共用。
// 只实现本仓库需要的子集：起进程、发请求、收响应、发通知。
// 刻意**不依赖 @modelcontextprotocol/sdk**：那正是被测代码重新实现的部分，
// 用同一个 SDK 来测等于自证。
import { spawn } from "node:child_process";

// 解析 stdout 缓冲中的 JSONL：合法行交 onMessage，坏行交 onNoise，绝不静默吞掉。
// state 需带 buffer 字段；按 \n 切分，保留最后一个不完整片段。
export function parseStdioLines(state, chunk, { onMessage, onNoise }) {
  state.buffer += chunk;
  let idx;
  while ((idx = state.buffer.indexOf("\n")) >= 0) {
    const line = state.buffer.slice(0, idx).trim();
    state.buffer = state.buffer.slice(idx + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      onNoise(line, error);
      continue;
    }
    onMessage(message);
  }
}

// surface: 'legacy'（默认，覆盖 26 个底层操作）或 'default'（不注入，验证 v3 默认四门面）。
export function startMcpClient({ entry, cwd, env = {}, surface = 'legacy', nodeArgs = [], serverArgs = [], strictConfirm = false }) {
  const baseEnv = { ...process.env };
  // 历史用例大多在直连模式下用 confirmed=true 驱动「路径/新文件校验规则」本身。
  // 直连模式没有宿主可验证的确认入口，需用户启动时显式设置信任开关；这里默认打开以保留这些规则用例，
  // 专门验证「确认来源」的用例传 strictConfirm:true（见 test/user-confirm-source.test.mjs）。
  delete baseEnv.CARLOS_FLOW_TRUST_AGENT_CONFIRM;
  if (!strictConfirm) baseEnv.CARLOS_FLOW_TRUST_AGENT_CONFIRM = '1';
  delete baseEnv.CARLOS_FLOW_TOOL_SURFACE;
  baseEnv.CARLOS_FLOW_TEST_MODE = '1';
  if (surface === 'legacy') baseEnv.CARLOS_FLOW_TOOL_SURFACE = 'legacy';
  const child = spawn(process.execPath, [...nodeArgs, entry, ...serverArgs], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...baseEnv, ...env },
    windowsHide: true,
  });

  const stream = { buffer: "" };
  const waiting = new Map(); // id -> { resolve, reject, timer }
  const stderr = [];
  let nextId = 1;
  const noise = [];
  const client = {
    child,
    request,
    notify,
    initialize,
    close,
    stderr,
    noise,
    onMessage: null,
  };

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on("data", (d) => {
    parseStdioLines(stream, d, {
      onMessage(msg) {
        if (msg.id === undefined || msg.id === null) {
          if (typeof client.onMessage === "function") client.onMessage(msg);
          return; // 通知
        }
        const w = waiting.get(msg.id);
        if (!w) return;
        waiting.delete(msg.id);
        clearTimeout(w.timer);
        w.resolve(msg);
      },
      onNoise(line) {
        noise.push(line); // stdout 里出现非协议内容 = 违规
      },
    });
  });
  child.stderr.on("data", (d) => stderr.push(d));

  function write(obj) {
    child.stdin.write(JSON.stringify(obj) + "\n");
  }

  function request(method, params, timeoutMs = 60000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error("MCP 请求超时：" + method));
      }, timeoutMs);
      waiting.set(id, { resolve, reject, timer });
      write({ jsonrpc: "2.0", id, method, params: params === undefined ? {} : params });
    });
  }

  function notify(method, params) {
    write({ jsonrpc: "2.0", method, params: params === undefined ? {} : params });
  }

  async function initialize() {
    const res = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.0.0" },
    });
    notify("notifications/initialized");
    return res;
  }

  async function close() {
    for (const [, w] of waiting) clearTimeout(w.timer);
    waiting.clear();
    try { child.stdin.end(); } catch { /* ignore */ }
    await new Promise((r) => {
      if (child.exitCode !== null || child.signalCode !== null) return r();
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(grace);
        clearTimeout(hard);
        r();
      };
      const grace = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 1000);
      // 等进程真正退出再返回，避免 Windows 上测试清理目录撞 EBUSY（handle 尚未释放）。
      const hard = setTimeout(finish, 6000);
      child.once("exit", finish);
    });
  }

  return client;
}

// 以「宿主托管工作进程」方式启动服务端的 node 参数（预加载 test/fixtures/host-managed.mjs）。
// 只有这样启动，params.carlosContext 才会被当作宿主上下文；直连启动时一律丢弃。
export const HOST_MANAGED_NODE_ARGS = [
  "--import",
  new URL("./fixtures/host-managed.mjs", import.meta.url).href,
];
