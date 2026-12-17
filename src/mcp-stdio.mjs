// 最小 MCP stdio 服务端（零依赖）
//
// 为什么自己写而不继续用 @modelcontextprotocol/sdk：
// Cindy 插件（chip）要求随包 Node 程序**自带全部依赖** —— Forge 打包时会跳过
// node_modules，也禁止安装期/首跑期联网装依赖。SDK 一旦成为运行时依赖，
// 这个插件就不可能以 .cindy 形态装进 Cindy（只能靠绝对路径跑仓库里的副本）。
//
// 本实现只覆盖本插件真正用到的 MCP 子集：
//   握手（initialize）、初始化通知、心跳（ping）、工具目录与工具调用，
//   外加 resources/prompts 的空列表应答（宿主做能力探测时会问）。
// 传输形态：逐行 JSON-RPC 2.0（MCP stdio 规范），stdout 只写协议消息，日志走 stderr。
import { trustedHostContext, isHostManagedWorker } from './host-context.js'
import { recordVerifiedTurn, recordGrant } from './user-grants.js'
import { createQuickFillHostHandler } from '../ui/quick-fill-core.js'
import { onVerifiedUserMessage } from './judge/core.js'
import { applyVerifiedModeSwitch } from './mode-command.js'
import { hostAssistantTurn, hostToolEvent } from './judge/host-entry.js'
import readline from "node:readline";
import { captureHashContext } from './state.js'
import { setPlatform } from './platform.js'

// 宿主动作处理器按进程留存已填入建议集合；不访问文件/网络，不发送消息。
const handleQuickFillHostAction = createQuickFillHostHandler()

// 声明的协议版本：客户端请求里的版本若在支持列表内就回声，否则回最新的。
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_PROTOCOL = SUPPORTED_PROTOCOLS[0];

export class StdioServer {
  constructor({ name, version, tools, callTool, log }) {
    this.name = name;
    this.version = version;
    this.tools = tools;
    this.callTool = callTool;
    this.log = typeof log === "function" ? log : () => {};
    this.initialized = false;
    this.pending = new Set();
    this.pendingWrites = new Set();
    this.outputClosed = false;
  }

  reply(id, result) {
    if (id === undefined || id === null) return;
    this.write({ jsonrpc: "2.0", id, result });
  }

  replyError(id, code, message) {
    if (id === undefined || id === null) return;
    this.write({ jsonrpc: "2.0", id, error: { code, message } });
  }

  write(message) {
    if (this.outputClosed) return;
    let finish;
    let pending;
    const settle = () => {
      if (!pending) return;
      this.pendingWrites.delete(pending);
      finish();
    };
    try {
      // 序列化成功后才登记写入；同步异常与异步回调共用释放路径。
      const text = JSON.stringify(message) + "\n";
      pending = new Promise(resolve => { finish = resolve; });
      this.pendingWrites.add(pending);
      process.stdout.write(text, error => {
        settle();
        if (error) this.outputFailed(error);
      });
    } catch (e) {
      settle();
      this.outputFailed(e);
    }
  }

  outputFailed(e) {
    if (this.outputClosed) return;
    this.outputClosed = true;
    // write 的异步 error 与同步异常统一停写，但不取消已接收工具。
    try { this.log("stdout 写入失败：" + (e?.message || e)); } catch { /* 忽略日志故障 */ }
    this.stopOutput?.();
  }

  async handle(message, runtime) {
    const method = message && message.method;
    const id = message && message.id;
    if (typeof method !== "string") return; // 客户端回来的响应（本服务端不发反向请求）：忽略

    switch (method) {
      case "initialize": {
        const asked = message.params && message.params.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOLS.includes(asked) ? asked : LATEST_PROTOCOL;
        this.initialized = true;
        // 记录宿主平台标识（只取 clientInfo.name 并清洗），让审计事件可按平台统计。
        setPlatform(message.params && message.params.clientInfo && message.params.clientInfo.name);
        this.reply(id, {
          protocolVersion,
          // resources/list 与 resources/read 已实现，必须在握手里声明，否则遵循规范的客户端不会去读。
          capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
          serverInfo: { name: this.name, version: this.version },
        });
        return;
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        // 规范里这两个是**通知**（没有 id），我们不回复。
        // 但实测有客户端（包括本仓库自带的测试脚本）会带 id 发通知 ——
        // 那时若不回包，调用方就会**永久挂起**（比报错更难查）。
        // 因此：带 id 的「通知」按空结果应答，无 id 的照旧静默。
        this.reply(id, {});
        return;
      case "ping":
        this.reply(id, {});
        return;
      case "tools/list":
        this.reply(id, { tools: this.tools });
        return;
      case "resources/list":
        this.reply(id, {
          resources: [
            {
              uri: "carlos://state/current",
              name: "当前任务卡与门禁状态",
              mimeType: "application/json",
              description: "当前会话的任务目标、修改范围、验收标准与向导步骤摘要"
            },
            {
              uri: "carlos://rules/standards",
              name: "18项代码规范与坏味道基线",
              mimeType: "text/plain",
              description: "Carlos 工作流内置的 18 项 Fowler 代码规范与坏味道排查标准"
            },
            {
              uri: "carlos://audit/recent",
              name: "最近核心审计事件",
              mimeType: "application/json",
              description: "当前会话的核心密码学防篡改审计流水摘要"
            }
          ]
        });
        return;
      case "resources/templates/list":
        // 规范里 templates/list 与 list 是两件事：我们只提供固定资源、没有 URI 模板。
        // 必须回空列表 —— 之前没实现，OpenCode 每个会话都记一条 -32601 Method not found。
        this.reply(id, { resourceTemplates: [] });
        return;
      case "resources/read": {
        const uri = message.params && message.params.uri;
        if (uri === "carlos://rules/standards") {
          this.reply(id, {
            contents: [
              {
                uri,
                mimeType: "text/plain",
                text: "Carlos 18项代码坏味道基线：1.Duplicated Code 2.Long Method 3.Long Parameter List 4.Large Class 5.Data Clumps 6.Primitive Obsession 7.Feature Envy 8.Message Chains 9.Middle Man 10.Divergent Change 11.Shotgun Surgery 12.Speculative Generality 13.Temporary Field 14.Refused Bequest 15.Data Class 16.Lazy Class 17.Comments 18.Dead Code"
              }
            ]
          });
        } else if (uri === "carlos://audit/recent") {
          this.reply(id, {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify({ note: "请通过 carlos_review(action:'audit') 或 flow_audit 查询带校验的核心审计链" })
              }
            ]
          });
        } else {
          this.reply(id, {
            contents: [
              {
                uri: uri || "carlos://state/current",
                mimeType: "application/json",
                text: JSON.stringify({ note: "请通过 carlos_manage(action:'status') 或 flow_status 获取实时会话状态" })
              }
            ]
          });
        }
        return;
      }
      case "prompts/list":
        this.reply(id, {
          prompts: [
            {
              name: "carlos-start-task",
              description: "启动 Carlos 结构化开卡向导与安全守护",
              arguments: [
                { name: "goal", description: "本次任务的具体修改目标", required: true },
                { name: "scope", description: "只准修改的文件列表", required: false }
              ]
            }
          ]
        });
        return;
      case "prompts/get": {
        const pName = message.params && message.params.name;
        this.reply(id, {
          description: "Carlos 任务引导 Prompt",
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `走门禁：请帮我执行任务，目标：${(message.params && message.params.arguments && message.params.arguments.goal) || '代码重构'}。请在修改前留痕并遵循机械门禁边界。`
              }
            }
          ]
        });
        return;
      }
      case "tools/call": {
        const params = message.params || {};
        const name = params.name;
        const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments;
        let result;
        try {
          // 只接纳宿主托管进程收到的上下文（见 src/host-context.js）：直连 stdio 的调用方自报的
          // carlosContext 一律丢弃；arguments 内的同名字段从不读取。
          const c = trustedHostContext(params.carlosContext)
          const rawProgressToken = params?._meta?.progressToken
          const progressToken = (typeof rawProgressToken === 'string' && rawProgressToken.length > 0) ||
            (typeof rawProgressToken === 'number' && Number.isFinite(rawProgressToken))
              ? rawProgressToken
              : undefined
          const sendProgress = progressToken !== undefined
            ? (progress, total, msg) => {
                const notif = {
                  jsonrpc: "2.0",
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress: typeof progress === 'number' ? progress : 0,
                    ...(typeof total === 'number' ? { total } : {}),
                    ...(typeof msg === 'string' && msg ? { message: msg } : {}),
                  },
                }
                this.write(notif)
              }
            : undefined
          const context = c ? {
            session_id: c.session_id, workdir: c.workdir,
            workdir_is_local: c.workdir_is_local, workdir_is_read_only: c.workdir_is_read_only,
            ...(progressToken !== undefined ? { progressToken, sendProgress } : {}),
          } : (progressToken !== undefined ? { progressToken, sendProgress } : undefined)
          result = await this.callTool(name, args, context, runtime)
        } catch (e) {
          // 工具内部抛错 → 按 MCP 约定以「工具结果 + isError」返回，
          // 而不是 JSON-RPC 协议错误（后者会让宿主把整个会话当故障）。
          result = {
            content: [{ type: "text", text: "ERROR: " + (e && e.message ? e.message : String(e)) }],
            isError: true,
          };
        }
        this.reply(id, result);
        return;
      }
      case "carlos/user-turn":
      case "carlos/assistant-turn":
      case "carlos/tool-event":
      case "carlos/quick-fill":
      case "carlos/user-grant": {
        // 宿主私有方法：只在由 Cindy 宿主托管启动的进程里存在。此时 stdin 只有宿主在写，
        // 而宿主只会把 main.js 的请求送进来；Agent 的工具调用只会以 tools/call 形式到达，
        // 永远走不到这里。直连 stdio（任意 MCP 客户端可写 stdin）时按未知方法拒绝。
        if (!isHostManagedWorker()) {
          this.replyError(id, -32601, "Method not found: " + method);
          return;
        }
        const p = (message.params && typeof message.params === 'object') ? message.params : {};
        const sid = typeof p.sessionId === 'string' && p.sessionId.trim() && p.sessionId.length <= 256 ? p.sessionId : '';
        if (!sid) { this.replyError(id, -32602, "sessionId required"); return; }
        try {
          if (method === "carlos/user-turn") {
            const text = typeof p.text === 'string' ? p.text : '';
            recordVerifiedTurn(sid, text);
            const judge = onVerifiedUserMessage({ sid, platform: 'cindy', text });
            const modeSwitch = await applyVerifiedModeSwitch(sid, text);
            this.reply(id, {
              ok: true,
              reminder: judge && judge.reminder ? judge.reminder : null,
              ...(modeSwitch.matched ? { mode: modeSwitch.mode, mode_switched: modeSwitch.switched === true } : {}),
            });
          } else if (method === "carlos/assistant-turn") {
            // Cindy 出口钩子：回合末检查（较弱模式 + 当场收尾只在这条宿主私有通道生效）。
            this.reply(id, await hostAssistantTurn({ sid, platform: 'cindy', text: typeof p.text === 'string' ? p.text : '' }));
          } else if (method === "carlos/tool-event") {
            // Cindy did-tool-execution 旁听：只记账。
            this.reply(id, hostToolEvent({ sid, platform: 'cindy', event: p.event && typeof p.event === 'object' ? p.event : null }));
          } else if (method === "carlos/quick-fill") {
            // 宿主转交的快捷填入动作：只返回写入指令/拒绝原因，不代替宿主写入或发送。
            this.reply(id, await handleQuickFillHostAction({
              action: p.action,
              sessionId: sid,
              draft: p.draft,
              insights: p.insights,
              capabilities: p.capabilities,
              ...(Number.isFinite(p.cardTs) ? { cardTs: p.cardTs } : {}),
            }));
          } else {
            this.reply(id, recordGrant(sid, p.requestId));
          }
        } catch (e) {
          this.replyError(id, -32603, "user entry failed");
        }
        return;
      }
      default:
        // 带 id 的未知方法必须回错（否则客户端会一直等）；
        // 不带 id 的是通知，静默忽略。
        this.replyError(id, -32601, "Method not found: " + method);
    }
  }

  async start() {
    const input = process.stdin
    const rl = readline.createInterface({ input, crlfDelay: Infinity })
    let accepting = true
    let transportError
    let closeInput
    const stop = () => {
      if (!transportError) transportError = new Error('MCP输入传输失败，已等待在途操作收尾。')
      accepting = false
      rl.close()
      closeInput?.()
    }
    const outputError = e => this.outputFailed(e)
    this.stopOutput = stop
    process.stdout.on('error', outputError)
    // readline转发与输入流本身的error都收敛，关闭事件不能越过已接收操作的finally。
    rl.on('error', stop)
    input.on('error', stop)
    try {
      await new Promise(resolve => {
        closeInput = resolve
        rl.on('line', line => {
          if (!accepting) return
          const text = line.trim()
          if (!text) return
          let message
          try { message = JSON.parse(text) } catch {
            this.log('收到无法解析的 JSON-RPC 行，已忽略')
            return
          }
          // 在同步line回调内捕获，绝不借JSON中的rpcId/function/signal补身份。
          const runtime = message?.method === 'tools/call' ? captureHashContext() : undefined
          const p = this.handle(message, runtime)
            .catch(e => this.log('处理消息失败：' + (e && e.message ? e.message : e)))
            .finally(() => this.pending.delete(p))
          this.pending.add(p)
        })
        rl.on('close', () => { accepting = false; resolve() })
      })
      // 同步收行回调返回后pending已登记；正常EOF与传输故障均先等全部收尾。
      await Promise.allSettled([...this.pending])
      await Promise.allSettled([...this.pendingWrites])
      if (transportError) throw transportError
    } finally {
      input.off('error', stop)
      process.stdout.off('error', outputError)
      this.stopOutput = undefined
      rl.off('error', stop)
    }
  }
}

export function serveStdio(options) {
  return new StdioServer(options).start();
}