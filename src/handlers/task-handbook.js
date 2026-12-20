// task-handbook 领域：用户主动导出权威 PASS 后的确定性任务手册（原 B10）。
import { ok, fail, FLOW_HOME, loadState, isStale } from './shared.js'
import { isAuthoritativePassState } from '../acceptance-map.js'
import { exportTaskHandbook } from '../task-handbook.js'

const TOOLS = [
  {
    name: 'flow_task_handbook',
    description:
      '导出已取得当前权威 PASS 的任务手册 Markdown（确定性、脱敏、不调用大模型、不自动采集）。' +
      '只读本地已有任务卡/验证/负对照/交叉复核证据；输出在 CARLOS_FLOW_HOME/task-handbooks/ 下，' +
      '不写项目根；同一证据重复调用幂等，证据变化时追加编号条目并累计去重文件。' +
      '未取得当前权威 PASS 或证据已过期时拒绝。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '真实会话 ID（必填，不能为 unknown）' },
        cwd: { type: 'string', description: '项目工作目录（默认任务卡登记的项目目录）' },
      },
      required: ['sessionId'],
    },
    handler: async (args = {}) => {
      try {
        const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
        if (!sessionId || sessionId === 'unknown') return fail('导出任务手册需要真实 sessionId')
        const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : undefined
        const state = loadState(sessionId, cwd)
        if (!state || !state.card) return fail('无任务卡，无法导出任务手册')
        if (!isAuthoritativePassState(state) || isStale(state)) {
          return fail('任务尚未取得当前权威 PASS 或证据已过期，不能导出任务手册')
        }
        const res = exportTaskHandbook(state, {
          flowHome: FLOW_HOME,
          sessionId,
          cwd: cwd || state.card?.env?.project || process.cwd(),
        })
        if (!res.ok) return fail(res.reason || '任务手册导出失败')
        return ok(res)
      } catch (e) {
        return fail('任务手册导出失败：' + (e && e.message ? e.message : String(e)))
      }
    },
  },
]

export { TOOLS }
