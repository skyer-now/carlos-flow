// 请求级上下文（AsyncLocalStorage 单例）。从 shared.js 拆出：
// 拆成独立模块是为了让 projection / guide 等模块能直接引用，避免循环导入。
import { AsyncLocalStorage } from 'node:async_hooks'

const auditRequests = new AsyncLocalStorage()

export { auditRequests }
