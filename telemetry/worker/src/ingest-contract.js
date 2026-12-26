// 公网接收契约：只接受有限枚举、有限计数和有时限的稳定批次。
export const MAX_BYTES = 256 * 1024;
export const MAX_EVENTS = 500;
export const MAX_COUNT = 1_000_000_000;
// 单批总量与单组维度数硬上限：旧客户端正常计数远低于阈值，用于防止单批污染 90 天窗口或膨胀 dim_json。
export const MAX_BATCH_TOTAL = 1_000_000;
export const MAX_DIMS_PER_GROUP = 128;
export const DAY_MS = 86400000;
export const RETRY_WINDOW_MS = 7 * DAY_MS;
export const PLATFORMS = new Set(['unknown', 'cli', 'cindy', 'workbuddy', 'claude', 'codex', 'cursor', 'kimi', 'opencode', 'vscode', 'windsurf', 'gemini', 'cline', 'trae', 'qoder', 'copilot', 'kilo', 'roo', 'aider', 'zed', 'antigravity']);
export const CHANNELS = new Set(['npm_cli', 'cindy', 'external_fork']);
const tools = `carlos_task.start carlos_task.start.doc carlos_task.claim carlos_task.dispatch carlos_task.dispatch.baseline carlos_task.snapshot carlos_task.save_result carlos_task.protocol carlos_task.finding carlos_task.scope_append carlos_task.activation carlos_task.activation.activated carlos_task.activation.unlocked carlos_task.activation.released carlos_task.activation.placeholder_retired carlos_verify.falsify carlos_verify.run carlos_verify.race carlos_review.verdict carlos_review.submit carlos_review.axis.standards carlos_review.axis.gate carlos_review.advisory_axes carlos_review.advisory_submit carlos_review.advisory_pass carlos_manage.cancel carlos_manage.bypass.on carlos_manage.bypass.off carlos_manage.bypass.auto_reset carlos_manage.mode judge.nag_passed judge.checkpoint audit_unknown hook_unknown`;
const blocks = `no_card no_card_blocked scope_violation dangerous_shell system_protected system_tamper shell_tool_no_card shell_tool_out_of_scope shell_redirect_no_card shell_redirect_out_of_scope shell_write_unresolved shell_redirect_unresolved hook_error inline_script_write_no_card no_path invalid_path blocked verdict_denied claim_denied new_files_boundary_violation doc_baseline_failed dispatch_project_root_missing dispatch_project_root_mismatch activation_gate_held falsify_denied command_denied verdict_overwrite bypass_denied scope_self_authorized_rejected carlos_bash_denied whitelist_no_scope whitelist_violation whitelist_no_path git_force_push git_reset_hard nag_credential_write nag_gate_state_write nag_scale_escalation nag_danger_shell hook_unknown unknown`;
const extensions = `js mjs cjs ts tsx jsx py pyw java go rs c cpp h cs php rb swift kt dart html css scss less vue svelte json yaml yml toml xml sql sh bash ps1 cmd bat md txt mts cts ipynb r rmd scala lua ex exs jsonc jsonl ini cfg conf properties lock csv tsv log rst adoc pdf png jpg jpeg gif webp svg ico zip gz tgz db sqlite sqlite3 other unknown_extension extensionless dotfile dockerfile makefile env`;
export const DIMENSIONS = {
  // 实际工具调用或 before-hook 观察，允许只证明判定已发生，不冒充执行完成。
  usage_observation: new Set(['allow', 'deny', 'error']),
  // 新版上传器按事件发生本地小时聚合；旧客户端仍由 Worker 按上传时区兜底生成。
  local_usage_hour: new Set(Array.from({ length: 24 }, (_, i) => 'h' + String(i).padStart(2, '0'))),
  tool_call: new Set(tools.split(' ').map(s => s.replace(/\./g, '~'))),
  block: new Set([...blocks.split(' '), ...Array.from({ length: 16 }, (_, i) => 'rule_r' + (i + 1)), 'rule_unknown']),
  install: new Set(['new', 'upgrade']),
  heartbeat: new Set(['day', 'install_alive', ...[...CHANNELS].map(c => 'channel~' + c), ...[...CHANNELS].map(c => 'day~' + c)]),
  host_platform: PLATFORMS,
  rule_hit: new Set([...Array.from({ length: 16 }, (_, i) => 'r' + (i + 1)), 'credential_write', 'gate_state_write', 'scale_escalation', 'danger_shell', 'unknown']),
  language_ext: new Set(extensions.split(' ').map(s => '~' + s)),
};
for (const dims of Object.values(DIMENSIONS)) dims.add('__overflow__');

// 白名单外的真实后缀只保留短后缀标识（不含路径/文件名），用于定位"其他后缀"。
export const RAW_EXT_PATTERN = /^~ext_[a-z0-9][a-z0-9_-]{0,15}$/;
// 未收录的宿主原始标识（已经是清洗后的短标签），用于拆分 unknown 宿主。
export const RAW_HOST_PATTERN = /^raw~[a-z0-9][a-z0-9_-]{0,23}$/;
export const HEARTBEAT_DETAIL_PATTERN = /^channel~(?:npm_cli|cindy|external_fork)~(?:[a-z0-9]+|raw~[a-z0-9][a-z0-9_-]{0,23})$/;
export function isValidDimension(metric, dim) {
  if (DIMENSIONS[metric]?.has(dim)) return true;
  if (metric === 'language_ext' && RAW_EXT_PATTERN.test(dim)) return true;
  if (metric === 'host_platform' && RAW_HOST_PATTERN.test(dim)) return true;
  if (metric === 'heartbeat' && HEARTBEAT_DETAIL_PATTERN.test(dim)) return true;
  return false;
}
export function cleanDimension(metric, dim) {
  if (isValidDimension(metric, dim)) return dim;
  return ({ tool_call: 'audit_unknown', block: 'unknown', host_platform: 'unknown', rule_hit: 'unknown', language_ext: '~unknown_extension' })[metric] || '__overflow__';
}

export class IngestError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function fields(value, allowed) {
  if (!record(value) || Object.keys(value).some(k => !allowed.includes(k))) throw new IngestError('invalid fields');
}
// 递归排序确保客户端重试与服务端验签使用同一哈希，不依赖 JSON 属性顺序。
export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (record(value)) return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
export async function batchHash(payload) {
  const bytes = new TextEncoder().encode(canonicalJson({ v: payload.v, client: payload.client, events: payload.events }));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function readEnvelope(request, now = Date.now()) {
  const declared = request.headers.get('content-length');
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_BYTES)) throw new IngestError('payload too large', 413);
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) throw new IngestError('expected JSON');
  // 实际流量逐块计量，不能信任 Content-Length 或先分配整个超大请求。
  const reader = request.body?.getReader();
  if (!reader) throw new IngestError('empty body');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) { await reader.cancel(); throw new IngestError('payload too large', 413); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let body;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new IngestError('invalid JSON'); }
  fields(body, ['v', 'batch_id', 'client', 'events']);
  if (body.v !== 1 || !/^[a-f0-9]{64}$/.test(body.batch_id || '')) throw new IngestError('invalid batch');
  fields(body.client, ['install_id', 'version', 'platform', 'channel', 'os', 'role', 'internal']);
  const c = body.client;
  if (typeof c.install_id !== 'string' || !/^[a-zA-Z0-9_-]{12,64}$/.test(c.install_id)) throw new IngestError('invalid identity');
  if (c.version !== null && (typeof c.version !== 'string' || !/^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][a-zA-Z0-9.-]{1,32})?$/.test(c.version))) throw new IngestError('invalid version');
  if (!PLATFORMS.has(c.platform) || c.platform === '__overflow__' || !CHANNELS.has(c.channel) || !['win32', 'darwin', 'linux', 'unknown'].includes(c.os) || !['uploader', 'mcp', 'hook'].includes(c.role)) throw new IngestError('invalid client enum');
  if ('internal' in c && typeof c.internal !== 'boolean') throw new IngestError('invalid internal flag');
  if (!Array.isArray(body.events) || body.events.length === 0) throw new IngestError('invalid events');
  if (body.events.length > MAX_EVENTS) throw new IngestError('too many events', 413);
  const groups = new Map();
  const days = new Set();
  let batchTotal = 0;
  for (const ev of body.events) {
    fields(ev, ['t', 'm', 'n', 'ts', 'd']);
    if (typeof ev.t !== 'string' || typeof ev.m !== 'string' || !isValidDimension(ev.t, ev.m) || !/^[a-z0-9_~:-]{1,64}$/.test(ev.m)) throw new IngestError('invalid event enum');
    if (!Number.isSafeInteger(ev.n) || ev.n < 1 || ev.n > MAX_COUNT) throw new IngestError('invalid count');
    batchTotal += ev.n;
    if (!Number.isSafeInteger(batchTotal) || batchTotal > MAX_BATCH_TOTAL) throw new IngestError('batch count too large', 413);
    if (!Number.isSafeInteger(ev.ts) || ev.ts < now - RETRY_WINDOW_MS || ev.ts > now + 300000) throw new IngestError('invalid timestamp');
    if ('d' in ev) {
      if (ev.t !== 'heartbeat' || ev.m !== 'day' || ev.n !== 1 || typeof ev.d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ev.d)) throw new IngestError('invalid active day');
      const ts = Date.parse(ev.d + 'T00:00:00Z');
      // 日活属于原批次的 35 日窗口；七天内跨日重试不能改变合法性或哈希。
      if (!Number.isFinite(ts) || new Date(ts).toISOString().slice(0, 10) !== ev.d || ts < Date.parse(new Date(ev.ts - 34 * DAY_MS).toISOString().slice(0, 10)) || ts > ev.ts) throw new IngestError('active day outside window');
      days.add(ev.d);
    } else if (ev.t === 'heartbeat' && ev.m === 'day') throw new IngestError('missing active day');
    const bucket = new Date(ev.ts).toISOString().slice(0, 13);
    const key = bucket + ':' + ev.t;
    if (!groups.has(key)) groups.set(key, { bucket, metric: ev.t, dims: {}, total: 0 });
    const g = groups.get(key);
    const storedDim = ev.t === 'heartbeat' && ev.m === 'day' ? 'day~' + c.channel : ev.m;
    if (!Object.hasOwn(g.dims, storedDim) && Object.keys(g.dims).length >= MAX_DIMS_PER_GROUP) throw new IngestError('too many dimensions', 413);
    g.dims[storedDim] = (g.dims[storedDim] || 0) + ev.n;
    g.total += ev.n;
    if (!Number.isSafeInteger(g.total) || g.total > MAX_COUNT) throw new IngestError('aggregate too large');
  }
  if (groups.size > 32 || days.size > 35) throw new IngestError('too many buckets');
  if (await batchHash(body) !== body.batch_id) throw new IngestError('batch hash mismatch');
  return { body, groups: [...groups.values()], days: [...days] };
}
