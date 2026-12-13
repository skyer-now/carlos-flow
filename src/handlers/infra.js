// infra 领域：真实工具实现与原始契约。
import { requestDigest, userAuthorized } from '../user-grants.js'
import { realTargetPath, pathKey } from '../card.js'
import {
  audit,
  bindAuditVersion,
  readAuditState,
  archiveCardAudit,
  ok,
  fail,
  asStringArray,
  resolveRepoRoot,
  dispatchDirInsideProject,
  verifyPassed,
  verifyState,
  collectAxisWarnings,
  evidenceIdentity,
  introducedChanges,
  spawnSync,
  PROTOCOL,
  validateCard,
  validateNewFiles,
  riskTier,
  deriveWizardStatus,
  storageOverview,
  loadState,
  saveState,
  defaultState,
  writeUserMessage,
  gitHead,
  isStale,
  detectProjectTestCommand,
  calculateTaskReceipt,
  withStateLock,
  commitState,
  completedCardEligibility,
  observeDocAcceptance,
  switchCardCas,
  freshCardState,
  nextCardTs,
  FLOW_HOME,
  readManifest,
  saveAgentResult,
  snapshotIdentity,
  enforceScope,
  MAX_DISPATCH,
  path,
} from './shared.js'
import { TOOLS as STATUS_TOOLS } from './infra-status.js'
import { TOOLS as TASK_TOOLS } from './infra-task.js'
import { TOOLS as TRIGGER_TOOLS, classifyExplicitNewTask } from './infra-trigger.js'

// 工具定义已按领域拆分到 infra-status / infra-task / infra-trigger，
// 这里只做汇总，保持对外仍是一个 TOOLS 数组（顺序与拆分前一致）。
const TOOLS = [...STATUS_TOOLS, ...TASK_TOOLS, ...TRIGGER_TOOLS]

export { TOOLS, classifyExplicitNewTask }
