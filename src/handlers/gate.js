// gate 领域汇总：各工具按领域拆到 gate-submit / gate-claim / gate-dispatch / gate-verdict。
import { TOOLS as SUBMIT_TOOLS } from './gate-submit.js'
import { TOOLS as CLAIM_TOOLS } from './gate-claim.js'
import { TOOLS as DISPATCH_TOOLS } from './gate-dispatch.js'
import { TOOLS as VERDICT_TOOLS } from './gate-verdict.js'

const TOOLS = [...SUBMIT_TOOLS, ...CLAIM_TOOLS, ...DISPATCH_TOOLS, ...VERDICT_TOOLS]

export { TOOLS }
