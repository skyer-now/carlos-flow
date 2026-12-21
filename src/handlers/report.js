// report 领域：工作流报告（只读本地状态/审计，生成自包含 HTML/Markdown 文件）。
import { ok, fail, FLOW_HOME } from './shared.js'
import { generateWorkflowReport } from '../report.js'

const TOOLS = [
  {
    name: 'flow_report',
    description:
      '生成 Carlos 本机工作流报告（只读现有任务状态与审计日志，不联网、不新增遥测、不改门禁状态与审计）。' +
      '支持 range：今天/最近三天/最近一周/最近一月/安装以来（或 today/3d/week/month/all，缺省今天）；' +
      'format：html（缺省，自包含可离线打开）或 md/markdown。' +
      '返回摘要行、指标与报告文件路径（保存在 CARLOS_FLOW_HOME/reports/，保留最近 30 份）；不返回明细数组或 HTML/MD 全文。' +
      '自然语言或固定口令“/工作流报告 ...”是否触发由宿主/SKILL 约定，本工具本身只负责生成。',
    inputSchema: {
      type: 'object',
      properties: {
        range: { type: 'string', description: '时间范围：今天/最近三天/最近一周/最近一月/安装以来（也支持 today/3d/week/month/all；缺省 today）' },
        format: { type: 'string', description: '输出格式：html 或 md/markdown（缺省 html）' },
      },
    },
    handler: async (args = {}) => {
      try {
        const res = generateWorkflowReport({
          range: args.range,
          format: args.format,
          flowHome: FLOW_HOME,
        })
        if (!res || res.ok !== true) return fail(res?.reason || '工作流报告生成失败')
        return ok(res)
      } catch (e) {
        return fail('工作流报告生成失败：' + (e && e.message ? e.message : String(e)))
      }
    },
  },
]

export { TOOLS }
