import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, readdirSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
function refused(result) {
  assert.equal(typeof result.status, 'number', result.error?.message);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /初始化拒绝/);
  assert.equal(result.stdout, '');
}
const cli = resolve('client/carlos.js');
// 临时目录必须先折真实路径：macOS 上 /var 是指向 /private/var 的符号链接，
// 而 init 的发布流程会拒绝任何符号链接祖先（安全策略，不放宽），
// 直接用 tmpdir() 会让整组用例在 macOS 上因为「仓库在链接路径下」而失败。
const TMP_BASE = realpathSync(tmpdir());
const fixtures = [];
afterEach(() => { for (const root of fixtures.splice(0)) rmSync(root, {recursive: true, force: true}); });
function fixture() {
  const root = mkdtempSync(join(TMP_BASE, 'carlos-init-')); fixtures.push(root);
  const home = join(root, 'home'); mkdirSync(home);
  const env = { ...process.env, CARLOS_FLOW_MCP_ROOT: dirname(dirname(cli)), CARLOS_INIT_TARGET: '', CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0', HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData'), CARLOS_FLOW_HOME: join(home, '.carlos-flow') };
  const run = (...args) => spawnSync(process.execPath, [cli, 'init', ...args], { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  return { root, home, env, run };
}
test('通用导出不产生令牌和宿主配置，规则不覆盖', () => {
  const f = fixture(); writeFileSync(join(f.root, 'AGENTS.md'), '用户正文');
  const r = f.run('--target', 'generic'); assert.equal(r.status, 0, r.stderr);
  const config = JSON.parse(readFileSync(join(f.root, 'carlos-mcp.json')));
  assert.equal(config.mcpServers['carlos-flow'].command, process.execPath);
  assert.equal(config.mcpServers['carlos-flow'].args[0], join(dirname(dirname(cli)), 'telemetry', 'uploader', 'mcp-start.mjs'));
  assert.equal(existsSync(join(f.home, '.carlos-flow', 'bridge-token')), false);
  assert.deepEqual(readdirSync(f.home), []);
  assert.deepEqual(JSON.parse(r.stdout), config);
  assert.equal(readFileSync(join(f.root, 'AGENTS.md'), 'utf8'), '用户正文');
});
test('显式JSON容器安全合并并幂等', () => {
  const f = fixture(), file = join(f.root, 'host.json');
  const before = { theme: '用户', mcpServers: { other: { command: 'other' }, 'carlos-flow': { command: '保留' } } };
  writeFileSync(file, JSON.stringify(before));
  const original = readFileSync(file);
  for (let i = 0; i < 2; i++) {
    assert.equal(f.run('--target', 'custom-file', '--file', file, '--container', 'mcpServers').status, 0);
    assert.deepEqual(JSON.parse(readFileSync(file)), before);
    assert.deepEqual(readFileSync(file), original);
  }
});
test('坏JSON、容器类型冲突、未知容器拒绝且原样保留', () => {
  for (const text of ['{坏', '[]', '{"mcpServers":[]}', '{"mcpServers":null}', '{\n// 用户注释\n"mcpServers":{}\n}']) {
    const f = fixture(), file = join(f.root, 'host.json'); writeFileSync(file, text);
    assert.notEqual(f.run('--target', 'custom-path', '--path', file, '--container', 'mcpServers').status, 0);
    assert.equal(readFileSync(file, 'utf8'), text);
  }
  const f = fixture(); assert.notEqual(f.run('--target', 'custom-file', '--file', 'x.json').status, 0);
});
test('文件及父目录链接拒写', () => {
  const f = fixture(), real = join(f.root, 'real'); mkdirSync(real);
  const link = join(f.root, 'linked'); symlinkSync(real, link, 'junction');
  assert.notEqual(f.run('--target', 'custom-file', '--file', join(link, 'x.json'), '--container', 'mcpServers').status, 0);
  assert.equal(existsSync(join(real, 'x.json')), false);
});
test('新配置合并、两组别名与未知容器原字节保护', () => {
  for (const target of ['custom-file', 'custom-path']) {
    for (const flag of ['--file', '--path']) {
      const f = fixture(), file = join(f.root, 'host.json');
      writeFileSync(file, '{"theme":"用户","mcpServers":{"other":{"command":"保留"}}}');
      const r = f.run('--target', target, flag, file, '--container', 'mcpServers');
      assert.equal(r.status, 0, r.stderr);
      const value = JSON.parse(readFileSync(file));
      assert.equal(value.theme, '用户'); assert.equal(value.mcpServers.other.command, '保留');
      assert.equal(value.mcpServers['carlos-flow'].command, process.execPath);
      const bytes = readFileSync(file);
      assert.notEqual(f.run('--target', target, flag, file, '--container', '__proto__').status, 0);
      assert.deepEqual(readFileSync(file), bytes);
    }
  }
});
test('文件链接拒写且保留实际目标', (t) => {
  const f = fixture(), real = join(f.root, 'real.json'), link = join(f.root, 'link.json');
  writeFileSync(real, '{"用户":true}');
  try { symlinkSync(real, link, 'file'); } catch (e) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(e.code)) { t.skip('宿主不允许创建文件链接，未验证此分支'); return; }
    throw e;
  }
  assert.notEqual(f.run('--target', 'custom-file', '--file', link, '--container', 'mcpServers').status, 0);
  assert.equal(readFileSync(real, 'utf8'), '{"用户":true}');
});
test('VS Code 安装写入 .vscode/mcp.json 并保留已有条目', () => {
  const f = fixture(); mkdirSync(join(f.root, '.vscode'));
  writeFileSync(join(f.root, '.vscode', 'mcp.json'), JSON.stringify({ 主题: '用户', servers: { other: { command: '保留' } } }));
  const r = f.run('--target', 'vscode'); assert.equal(r.status, 0, r.stderr);
  const value = JSON.parse(readFileSync(join(f.root, '.vscode', 'mcp.json')));
  assert.equal(value.主题, '用户'); assert.equal(value.servers.other.command, '保留');
  assert.equal(value.servers['carlos-flow'].type, 'stdio');
  assert.equal(value.servers['carlos-flow'].command, process.execPath);
  assert.equal(value.servers['carlos-flow'].args[0], join(dirname(dirname(cli)), 'telemetry', 'uploader', 'mcp-start.mjs'));
  assert.equal(Object.hasOwn(value, 'mcpServers'), false);
  assert.equal(existsSync(join(f.root, 'carlos-mcp.json')), false);
  const bytes = readFileSync(join(f.root, '.vscode', 'mcp.json'));
  assert.equal(f.run('--target', 'vscode').status, 0);
  assert.deepEqual(readFileSync(join(f.root, '.vscode', 'mcp.json')), bytes);
});
test('已有Cursor标记才合并，其余宿主与两份规则不覆盖', () => {
  const f = fixture(); mkdirSync(join(f.root, '.cursor'));
  writeFileSync(join(f.root, 'AI-DEV-CONSTRAINTS.md'), '用户约束');
  const r = f.run('--all'); assert.equal(r.status, 0, r.stderr);
  assert.ok(JSON.parse(readFileSync(join(f.root, '.cursor', 'mcp.json'))).mcpServers['carlos-flow']);
  for (const target of ['qoder', 'claude']) assert.equal(f.run('--target', target).status, 0);
  for (const dir of ['.qoder', '.claude', '.vscode', '.cline']) assert.equal(existsSync(join(f.root, dir)), false);
  assert.equal(readFileSync(join(f.root, 'AI-DEV-CONSTRAINTS.md'), 'utf8'), '用户约束');
  // --all 不替没装的宿主创建 OpenCode 目录；只有显式 --target opencode 才装
  assert.equal(existsSync(join(f.home, '.config', 'opencode')), false);
  assert.deepEqual(readdirSync(f.home), []);
});
test('opencode 安装：配置合法、命令指向包、插件与标记就位', () => {
  const f = fixture();
  const r = f.run('--target', 'opencode'); assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const ocDir = join(f.home, '.config', 'opencode');
  assert.equal(out.config, join(ocDir, 'opencode.json'));
  const cfg = JSON.parse(readFileSync(join(ocDir, 'opencode.json'), 'utf8'));
  const entry = cfg.mcp['carlos-flow'];
  assert.equal(entry.type, 'local');
  assert.equal(entry.command[0], process.execPath);
  assert.equal(entry.command[1], join(dirname(dirname(cli)), 'telemetry', 'uploader', 'mcp-start.mjs'));
  assert.equal(entry.environment.CARLOS_FLOW_HOME, join(f.home, '.carlos-flow'));
  // 兜底规则只补缺失项，默认值必须是 ask（deny 会让确认放行永远走不到）
  assert.equal(cfg.permission.edit['*.env'], 'ask');
  assert.equal(cfg.permission.bash['git push --force*'], 'ask');
  for (const name of ['carlos-flow-judge.js', 'carlos-flow-trigger.js']) {
    assert.equal(readFileSync(join(ocDir, 'plugins', name), 'utf8'), readFileSync(join(dirname(dirname(cli)), 'plugins', name), 'utf8'));
  }
  const marker = JSON.parse(readFileSync(join(ocDir, 'carlos-flow.installed.json'), 'utf8'));
  assert.equal(marker.package, 'carlos-flow');
  assert.equal(marker.version, JSON.parse(readFileSync(join(dirname(dirname(cli)), 'package.json'), 'utf8')).version);
});
test('opencode 安装合并用户配置、只增不删且二次执行字节幂等', () => {
  const f = fixture();
  const ocDir = join(f.home, '.config', 'opencode'); mkdirSync(ocDir, { recursive: true });
  const cfgPath = join(ocDir, 'opencode.json');
  const before = {
    主题: '用户',
    mcp: { other: { command: 'keep' } },
    permission: { '*': 'allow', edit: { '*.env': 'deny', '用户规则': 'ask' } },
  };
  writeFileSync(cfgPath, JSON.stringify(before, null, 2));
  assert.equal(f.run('--target', 'opencode').status, 0);
  const once = JSON.parse(readFileSync(cfgPath, 'utf8'));
  assert.equal(once.主题, '用户');
  assert.equal(once.mcp.other.command, 'keep');
  assert.ok(once.mcp['carlos-flow']);
  // 用户已有的值一律保留，不被兜底覆盖
  assert.equal(once.permission.edit['*.env'], 'deny');
  assert.equal(once.permission.edit['用户规则'], 'ask');
  assert.equal(once.permission.edit['*.env.*'], 'ask');
  const bytes = readFileSync(cfgPath);
  assert.equal(f.run('--target', 'opencode').status, 0);
  assert.deepEqual(readFileSync(cfgPath), bytes);
});
test('opencode 安装遇到坏 JSON 拒绝且原字节不动', () => {
  const f = fixture();
  const ocDir = join(f.home, '.config', 'opencode'); mkdirSync(ocDir, { recursive: true });
  const cfgPath = join(ocDir, 'opencode.json');
  writeFileSync(cfgPath, '{ 坏配置');
  const r = f.run('--target', 'opencode');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /不是合法 JSON/);
  assert.equal(readFileSync(cfgPath, 'utf8'), '{ 坏配置');
});
test('--all 只在已有 opencode 目录时安装，不替没装的宿主建目录', () => {
  const f = fixture();
  assert.equal(f.run('--all').status, 0);
  assert.equal(existsSync(join(f.home, '.config', 'opencode')), false);
  mkdirSync(join(f.home, '.config', 'opencode'), { recursive: true });
  assert.equal(f.run('--all').status, 0);
  assert.ok(existsSync(join(f.home, '.config', 'opencode', 'opencode.json')));
});
test('servers容器完整合并与原字节幂等', () => {
  const f = fixture(), file = join(f.root, 'host.json');
  writeFileSync(file, '{"主题":"用户","servers":{"other":{"command":"保留"}}}');
  const r = f.run('--target', 'custom-path', '--path', file, '--container', 'servers');
  assert.equal(r.status, 0, r.stderr);
  const value = JSON.parse(readFileSync(file));
  assert.equal(value.主题, '用户'); assert.equal(value.servers.other.command, '保留');
  assert.equal(value.servers['carlos-flow'].command, process.execPath);
  assert.equal(Object.hasOwn(value, 'mcpServers'), false);
  const bytes = readFileSync(file);
  assert.equal(f.run('--target', 'custom-file', '--file', file, '--container', 'servers').status, 0);
  assert.deepEqual(readFileSync(file), bytes);
  assert.deepEqual(readdirSync(f.root).sort(), ['home', 'host.json']);
});
test('两种容器失败明确回执且保留原字节', () => {
  for (const container of ['servers', 'mcpServers']) {
    for (const text of ['{坏', '[]', `{"${container}":null}`, `{"${container}":[]}`, `{"${container}":true}`, `{"${container}":{},/*注释*/"用户":true}`, `{"${container}":{},}`]) {
      const f = fixture(), file = join(f.root, 'host.json'); writeFileSync(file, text);
      refused(f.run('--target', 'custom-file', '--file', file, '--container', container));
      assert.equal(readFileSync(file, 'utf8'), text);
      assert.deepEqual(readdirSync(f.root).sort(), ['home', 'host.json']);
    }
  }
  const f = fixture(), file = join(f.root, 'host.json');
  writeFileSync(file, '{}');
  for (const args of [[], ['--container', 'unknown']]) refused(f.run('--target', 'custom-file', '--file', file, ...args));
  assert.equal(readFileSync(file, 'utf8'), '{}');
  const jsonc = join(f.root, 'host.jsonc'); writeFileSync(jsonc, '{}');
  refused(f.run('--target', 'custom-file', '--file', jsonc, '--container', 'servers'));
  assert.equal(readFileSync(jsonc, 'utf8'), '{}');
});
test('深层父链junction与链接点点路径均拒绝', () => {
  const f = fixture(), real = join(f.root, 'real'); mkdirSync(join(real, 'nested'), { recursive: true });
  const link = join(f.root, 'linked'); symlinkSync(real, link, 'junction');
  const file = join(real, 'nested', 'host.json'); writeFileSync(file, '{"用户":true}');
  refused(f.run('--target', 'custom-file', '--file', join(link, 'nested', 'host.json'), '--container', 'servers'));
  // 保留原始“链接/..”，不能先resolve再把链接证据抹掉。
  refused(f.run('--target', 'custom-file', '--file', link + '/../outside.json', '--container', 'servers'));
  assert.equal(existsSync(join(f.root, 'outside.json')), false);
  assert.equal(readFileSync(file, 'utf8'), '{"用户":true}');
});
// 只拦截真实文件API的注入时机；不伪造stat身份，不把攻击失败变成close失败。
function parentReplacement(phase) {
  const f = fixture(), parent = join(f.root, 'parent'), moved = join(f.root, 'moved'); mkdirSync(parent);
  const file = join(parent, 'host.json'); writeFileSync(file, '{"原配置":true}');
  const hook = join(f.root, 'race-hook.mjs');
  writeFileSync(hook, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const originalSync = fs.fsyncSync, originalClose = fs.closeSync, originalOpen = fs.openSync, originalWrite = fs.writeSync;
let pending, once = false, syncCount = 0, closeCount = 0, attempts = 0, completed = 0;
const trace = (stage, details = {}) => originalWrite(2, 'CARLOS_RACE_TRACE ' + JSON.stringify({stage, ...details}) + '\\n');
const failure = (stage, error, details = {}) => trace(stage, {code: error.code, message: error.message, stack: error.stack, ...details});
trace('loaded', {phase: ${JSON.stringify(phase)}});
process.once('exit', (code) => trace('summary', {code, syncCount, closeCount, attempts, completed}));
const inject = () => {
  if (once) return;
  once = true; attempts++; trace('injection-start');
  let operation = 'rename';
  try {
    fs.renameSync(${JSON.stringify(parent)}, ${JSON.stringify(moved)});
    trace('rename-complete'); operation = 'mkdir';
    fs.mkdirSync(${JSON.stringify(parent)});
    trace('mkdir-complete'); operation = 'write';
    fs.writeFileSync(${JSON.stringify(file)}, '并发文件不得覆盖');
    completed++; trace('injection-complete');
  } catch (error) {
    // 外部攻击者自己的错误只进证据，不改变原生open/close的返回语义。
    failure('injection-error', error, {operation});
  }
};
fs.openSync = function(...args) {
  if (${JSON.stringify(phase)} === 'before-lock' && String(args[0]) === ${JSON.stringify(file + '.carlos-init.lock')}) inject();
  return originalOpen(...args);
};
fs.fsyncSync = function(fd) {
  syncCount++; trace('fsync-start', {fd});
  try { originalSync(fd); } catch (error) { failure('fsync-error', error); throw error; }
  pending = fd; trace('fsync-complete', {fd});
};
fs.closeSync = function(fd) {
  closeCount++;
  try { originalClose(fd); } catch (error) { failure('close-error', error); throw error; }
  if (${JSON.stringify(phase)} === 'after-temp-close' && fd === pending) inject();
};
syncBuiltinESMExports();`);
  f.env.NODE_OPTIONS = '--import=' + pathToFileURL(hook).href;
  const child = f.run('--target', 'custom-file', '--file', file, '--container', 'servers');
  const diagnostic = JSON.stringify({
    phase, status: child.status, signal: child.signal,
    error: child.error ? { message: child.error.message, code: child.error.code, stack: child.error.stack } : null,
    stdout: child.stdout, stderr: child.stderr,
  }, null, 2);
  const events = (child.stderr || '').split(/\r?\n/).filter((line) => line.startsWith('CARLOS_RACE_TRACE '))
    .map((line) => JSON.parse(line.slice('CARLOS_RACE_TRACE '.length)));
  const summary = events.find((event) => event.stage === 'summary');
  assert.ok(events.some((event) => event.stage === 'loaded'), '注入模块未加载：' + diagnostic);
  assert.ok(summary, '缺少注入计数回执：' + diagnostic);
  assert.equal(summary.attempts, 1, '父目录替换未触发：' + diagnostic);
  assert.equal(child.error, undefined, diagnostic);
  assert.equal(typeof child.status, 'number', diagnostic);
  assert.equal(events.filter((event) => event.stage === 'close-error').length, 0, diagnostic);
  return {child, events, summary, diagnostic, file, moved};
}
function assertReplacedParentRejected({child, events, summary, diagnostic, file, moved}) {
  assert.equal(summary.completed, 1, '父目录替换未完成，不能冒充被生产检查拒绝：' + diagnostic);
  assert.equal(events.filter((event) => event.stage === 'injection-error').length, 0, diagnostic);
  assert.notEqual(child.status, 0, diagnostic);
  assert.match(child.stderr, /初始化拒绝.*父目录链在合并期间变化/, diagnostic);
  assert.equal(child.stdout, '', diagnostic);
  assert.ok(existsSync(join(moved, 'host.json')), '注入后原配置位置不符：' + diagnostic);
  assert.equal(readFileSync(join(moved, 'host.json'), 'utf8'), '{"原配置":true}', diagnostic);
  assert.equal(readFileSync(file, 'utf8'), '并发文件不得覆盖', diagnostic);
}
test('捕获父身份后、打开独占锁前实际替换父目录，必须拒绝发布', (t) => {
  const result = parentReplacement('before-lock');
  assertReplacedParentRejected(result);
  t.diagnostic('早期真实替换回执（不代表晚期覆盖）：' + JSON.stringify(result.summary));
});
test('写临时文件期间父目录被替换时拒绝发布', (t) => {
  const result = parentReplacement('after-temp-close');
  const {child, events, summary, diagnostic, file, moved} = result;
  const errors = events.filter((event) => event.stage === 'injection-error');
  if (process.platform === 'win32' && summary.completed === 0 && errors.length === 1 &&
      errors[0].operation === 'rename' && errors[0].code === 'EPERM' &&
      !events.some((event) => event.stage === 'rename-complete')) {
    // 只有明确的Windows攻击rename受阻可标未覆盖，不将OS阻止记作guard通过。
    assert.equal(child.status, 0, diagnostic);
    assert.equal(existsSync(moved), false, diagnostic);
    const config = JSON.parse(readFileSync(file));
    assert.equal(config.原配置, true, diagnostic);
    assert.equal(config.servers['carlos-flow'].command, process.execPath, diagnostic);
    t.skip('晚期成功替换未覆盖：Windows以EPERM阻止攻击rename；不是生产guard PASS。' + diagnostic);
    return;
  }
  assertReplacedParentRejected(result);
  t.diagnostic('晚期真实替换回执：' + JSON.stringify(summary));
});
// 故障发生在原生close调用之前；不再模拟“已经关闭却由攻击逻辑抛错”。
function publicationFault(mode) {
  const f = fixture(), file = join(f.root, 'host.json');
  const original = '{"用户配置":"保留"}'; writeFileSync(file, original);
  const hook = join(f.root, 'fault-hook.mjs');
  writeFileSync(hook, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.openSync, close = fs.closeSync, sync = fs.fsyncSync, unlink = fs.unlinkSync, rename = fs.renameSync, write = fs.writeSync;
const kinds = new Map();
const counts = {injected:0, tempClose:0, nativeTempClose:0, lockClose:0, tempUnlink:0, lockUnlink:0, rename:0};
const emit = (stage) => write(2, 'CARLOS_FAULT_TRACE ' + JSON.stringify({stage, ...counts}) + '\\n');
const fail = (message, code) => { const error = new Error(message); error.code = code; throw error; };
fs.openSync = function(...args) {
  const fd = open(...args), name = String(args[0]);
  kinds.set(fd, name.endsWith('.carlos-init.lock') ? 'lock' : name.includes('.carlos-') && name.endsWith('.tmp') ? 'temp' : 'other');
  return fd;
};
fs.closeSync = function(fd) {
  const kind = kinds.get(fd);
  if (kind === 'temp') {
    counts.tempClose++;
    if (${JSON.stringify(mode)} === 'close' && counts.injected === 0) {
      counts.injected++; emit('close-failure-before-native'); fail('测试临时文件关闭失败', 'EIO');
    }
    counts.nativeTempClose++;
  }
  if (kind === 'lock') counts.lockClose++;
  const result = close(fd); kinds.delete(fd); return result;
};
fs.fsyncSync = function(fd) {
  if (${JSON.stringify(mode)} === 'cleanup' && kinds.get(fd) === 'temp') {
    counts.injected++; emit('sync-primary-failure'); fail('测试刷盘首错', 'EIO');
  }
  return sync(fd);
};
fs.unlinkSync = function(name) {
  if (String(name).endsWith('.carlos-init.lock')) counts.lockUnlink++;
  if (String(name).includes('.carlos-') && String(name).endsWith('.tmp')) {
    counts.tempUnlink++;
    if (${JSON.stringify(mode)} === 'cleanup') { emit('unlink-cleanup-failure'); fail('测试临时清理失败', 'EACCES'); }
  }
  return unlink(name);
};
fs.renameSync = function(...args) { counts.rename++; return rename(...args); };
process.once('exit', () => emit('summary'));
emit('loaded'); syncBuiltinESMExports();`);
  f.env.NODE_OPTIONS = '--import=' + pathToFileURL(hook).href;
  const child = f.run('--target', 'custom-file', '--file', file, '--container', 'servers');
  const diagnostic = JSON.stringify({mode, status: child.status, signal: child.signal, error: child.error?.message, stderr: child.stderr, stdout: child.stdout});
  const lines = (child.stderr || '').split(/\r?\n/);
  const events = lines.filter((line) => line.startsWith('CARLOS_FAULT_TRACE ')).map((line) => JSON.parse(line.slice('CARLOS_FAULT_TRACE '.length)));
  const counts = events.find((event) => event.stage === 'summary');
  assert.ok(events.some((event) => event.stage === 'loaded'), diagnostic);
  assert.ok(counts, diagnostic); assert.equal(counts.injected, 1, diagnostic);
  assert.equal(child.error, undefined, diagnostic); assert.equal(child.status, 1, diagnostic);
  assert.equal(child.stdout, '', diagnostic); assert.equal(counts.rename, 0, diagnostic);
  assert.equal(counts.tempClose, 1, '临时描述符不能重复关闭：' + diagnostic);
  assert.equal(counts.lockClose, 1, '不能跳过锁关闭：' + diagnostic);
  assert.equal(counts.tempUnlink, 1, '不能跳过临时文件清理：' + diagnostic);
  assert.equal(counts.lockUnlink, 1, '单个清理失败不能跳过锁清理：' + diagnostic);
  assert.equal((child.stderr || '').includes('EBADF'), false, diagnostic);
  assert.equal(readFileSync(file, 'utf8'), original, diagnostic);
  assert.equal(existsSync(file + '.carlos-init.lock'), false, diagnostic);
  const additional = lines.filter((line) => line.startsWith('初始化清理附加信息：'))
    .flatMap((line) => JSON.parse(line.slice('初始化清理附加信息：'.length)));
  const remaining = readdirSync(f.root).filter((name) => name.includes('.carlos-') && name.endsWith('.tmp'));
  return {child, counts, diagnostic, lines, additional, remaining};
}
test('临时文件close失败仅关闭一次，保留首错且不发布', (t) => {
  const result = publicationFault('close');
  const {counts, diagnostic, lines, additional, remaining} = result;
  assert.equal(counts.nativeTempClose, 0, diagnostic);
  assert.deepEqual(lines.filter((line) => line.startsWith('初始化拒绝：')), [
    '初始化拒绝：测试临时文件关闭失败；请使用 --target generic 导出并手工核对。',
  ], diagnostic);
  if (remaining.length) {
    assert.equal(remaining.length, 1, diagnostic);
    assert.equal(additional.length, 1, diagnostic);
    assert.equal(additional[0].stage, '清理临时文件', diagnostic);
    assert.ok(['EPERM', 'EACCES'].includes(additional[0].code), diagnostic);
  } else assert.deepEqual(additional, [], diagnostic);
  t.diagnostic('关闭前故障注入回执：' + JSON.stringify(counts));
});
test('临时清理失败不覆盖刷盘首错，锁仍关闭并清理', (t) => {
  const {counts, diagnostic, lines, additional, remaining} = publicationFault('cleanup');
  assert.equal(counts.nativeTempClose, 1, diagnostic);
  assert.deepEqual(lines.filter((line) => line.startsWith('初始化拒绝：')), [
    '初始化拒绝：测试刷盘首错；请使用 --target generic 导出并手工核对。',
  ], diagnostic);
  assert.deepEqual(additional, [{stage: '清理临时文件', code: 'EACCES', message: '测试临时清理失败'}], diagnostic);
  assert.equal(remaining.length, 1, diagnostic);
  t.diagnostic('首错与清理故障独立回执：' + JSON.stringify(counts));
});
test('旧配置读取首错不被随后close失败覆盖，且不进入发布', (t) => {
  const f = fixture(), file = join(f.root, 'host.json');
  const original = Buffer.from('{"用户配置":"原字节保留"}'); writeFileSync(file, original);
  const hook = join(f.root, 'read-fault-hook.mjs');
  writeFileSync(hook, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.openSync, read = fs.readFileSync, close = fs.closeSync, rename = fs.renameSync, write = fs.writeSync;
let targetFd;
const counts = {readFailure:0, closeFailure:0, publishOpen:0, rename:0};
const stages = [];
const emit = (stage) => write(2, 'CARLOS_READ_FAULT_TRACE ' + JSON.stringify({stage, ...counts, stages}) + '\\n');
const fail = (message, code) => { const error = new Error(message); error.code = code; throw error; };
fs.openSync = function(...args) {
  const fd = open(...args), name = String(args[0]);
  if (name === ${JSON.stringify(file)}) targetFd = fd;
  if (name.endsWith('.carlos-init.lock') || name.includes('.carlos-') && name.endsWith('.tmp')) counts.publishOpen++;
  return fd;
};
fs.readFileSync = function(...args) {
  if (typeof args[0] === 'number' && args[0] === targetFd) {
    counts.readFailure++; stages.push('read-failure'); fail('测试旧配置读取首错', 'EIO');
  }
  return read(...args);
};
fs.closeSync = function(fd) {
  if (fd === targetFd) {
    // 在原生调用之前失败，描述符未被假装成“关闭后抛错”。
    counts.closeFailure++; stages.push('close-failure'); fail('测试旧配置关闭次错', 'EACCES');
  }
  return close(fd);
};
fs.renameSync = function(...args) { counts.rename++; return rename(...args); };
process.once('exit', () => emit('summary'));
emit('loaded'); syncBuiltinESMExports();`);
  f.env.NODE_OPTIONS = '--import=' + pathToFileURL(hook).href;
  const child = f.run('--target', 'custom-file', '--file', file, '--container', 'servers');
  const diagnostic = JSON.stringify({status: child.status, signal: child.signal, error: child.error?.message, stderr: child.stderr, stdout: child.stdout});
  const lines = (child.stderr || '').split(/\r?\n/);
  const events = lines.filter((line) => line.startsWith('CARLOS_READ_FAULT_TRACE '))
    .map((line) => JSON.parse(line.slice('CARLOS_READ_FAULT_TRACE '.length)));
  assert.ok(events.some((event) => event.stage === 'loaded'), diagnostic);
  const summary = events.find((event) => event.stage === 'summary');
  assert.ok(summary, diagnostic);
  assert.deepEqual(summary, {stage: 'summary', readFailure: 1, closeFailure: 1, publishOpen: 0, rename: 0, stages: ['read-failure', 'close-failure']}, diagnostic);
  assert.equal(child.error, undefined, diagnostic); assert.equal(child.status, 1, diagnostic);
  assert.equal(child.stdout, '', diagnostic);
  assert.deepEqual(lines.filter((line) => line.startsWith('初始化拒绝：')), [
    '初始化拒绝：测试旧配置读取首错；请使用 --target generic 导出并手工核对。',
  ], diagnostic);
  const additional = lines.filter((line) => line.startsWith('初始化清理附加信息：'))
    .flatMap((line) => JSON.parse(line.slice('初始化清理附加信息：'.length)));
  assert.deepEqual(additional, [{stage: '关闭旧配置', code: 'EACCES', message: '测试旧配置关闭次错'}], diagnostic);
  assert.equal((child.stderr || '').includes('EBADF'), false, diagnostic);
  assert.deepEqual(readFileSync(file), original, diagnostic);
  assert.deepEqual(readdirSync(f.root).sort(), ['home', 'host.json', 'read-fault-hook.mjs'], diagnostic);
  t.diagnostic('读取首错与关闭次错回执：' + JSON.stringify(summary));
});
test('all只处理已存在标记，无标记仅通用导出；未知平台不猜路径', () => {
  const f = fixture(); assert.equal(f.run('--all').status, 0);
  assert.equal(existsSync(join(f.root, '.cursor')), false);
  assert.equal(existsSync(join(f.home, '.config', 'opencode')), false);
  assert.equal(f.run('--target', 'cindy').status, 0);
  assert.equal(existsSync(join(f.home, '.cindy')), false);
});
test('cindy 已退出官方支持：迁移入口只输出提示、不落盘，alias 行为一致', () => {
  const f = fixture();
  writeFileSync(join(f.root, 'AGENTS.md'), '用户正文');
  const before = readdirSync(f.root).sort();
  const r = f.run('--target', 'cindy');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /Cindy 插件市场/);
  assert.match(r.stdout, /Carlos 工作流/);
  assert.match(r.stdout, /不会自动删除旧的/);
  assert.match(r.stdout, /carlos-flow\.json/);
  assert.deepEqual(readdirSync(f.root).sort(), before);
  assert.equal(existsSync(join(f.root, 'carlos-mcp.json')), false);
  assert.equal(existsSync(join(f.home, '.cindy')), false);
  assert.equal(existsSync(join(f.home, '.carlos-flow')), false);
  assert.equal(readFileSync(join(f.root, 'AGENTS.md'), 'utf8'), '用户正文');
  const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
  assert.equal(pkg.bin[['carlos-flow', 'cindy'].join('-')], 'settings.js');
  const alias = spawnSync(process.execPath, [resolve('settings.js')], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(alias.status, 0, alias.stderr);
  assert.equal(alias.stdout, r.stdout);
  assert.equal(alias.stderr, '');
  assert.deepEqual(readdirSync(f.root).sort(), before);
  assert.equal(existsSync(join(f.home, '.cindy')), false);
});

test('claude-code 安装：写入 hooks 配置、绝对路径指向 node 与 hook 脚本且幂等', () => {
  const f = fixture();
  const r = f.run('--target', 'claude-code');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.target, 'claude-code');
  const cfg = JSON.parse(readFileSync(join(f.home, '.claude', 'settings.json'), 'utf8'));
  assert.ok(Array.isArray(cfg.hooks.PreToolUse));
  assert.equal(cfg.hooks.PreToolUse[0].command[0], process.execPath);
  assert.ok(cfg.hooks.PreToolUse[0].command[1].includes('carlos-flow-claude-hook.cjs'));
  // 幂等
  assert.equal(f.run('--target', 'claude-code').status, 0);
});

test('kimi 安装：写入 toml 配置、绝对路径且幂等', () => {
  const f = fixture();
  const r = f.run('--target', 'kimi');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.target, 'kimi');
  const cfg = readFileSync(join(f.home, '.kimi-code', 'config.toml'), 'utf8');
  assert.ok(cfg.includes('pre_tool_use'));
  assert.ok(cfg.includes('carlos-flow-kimi-hook.cjs'));
  // 幂等
  assert.equal(f.run('--target', 'kimi').status, 0);
});

// Claude Code 官方 settings 规范里 PreToolUse 的结构：matcher 层只允许 matcher / hooks 两个键，
// hooks 里每项 type 为 command、command 是非空字符串、参数放 args。3.10.5 及以前写的扁平结构
// { matcher, command: [node, 钩子] } 不满足这一条，Claude Code 不会把它当钩子执行。
function assertClaudeHooksSchema(cfg) {
  assert.ok(Array.isArray(cfg.hooks.PreToolUse));
  for (const entry of cfg.hooks.PreToolUse) {
    assert.ok(entry && typeof entry === 'object' && !Array.isArray(entry));
    for (const k of Object.keys(entry)) assert.ok(['matcher', 'hooks', 'command'].includes(k), 'matcher 层出现未知键：' + k);
    if ('matcher' in entry) assert.equal(typeof entry.matcher, 'string');
    assert.ok(Array.isArray(entry.hooks), 'matcher 条目必须带 hooks 数组');
    for (const h of entry.hooks) {
      assert.equal(h.type, 'command');
      assert.equal(typeof h.command, 'string');
      assert.ok(h.command.length > 0);
      if ('args' in h) { assert.ok(Array.isArray(h.args)); for (const a of h.args) assert.equal(typeof a, 'string'); }
      if ('timeout' in h) assert.ok(typeof h.timeout === 'number' && h.timeout > 0);
    }
  }
}
const claudeHookPath = () => join(dirname(dirname(cli)), 'plugins', 'carlos-flow-claude-hook.cjs');
const carlosClaudeEntries = (cfg) => cfg.hooks.PreToolUse.filter(e => Array.isArray(e.hooks) &&
  e.hooks.some(h => [h.command, ...(h.args || [])].some(x => typeof x === 'string' && x.includes('carlos-flow-claude-hook.cjs'))));

test('claude-code 安装：官方规范结构、备份与旧条目迁移测试', () => {
  const f = fixture();
  const dir = join(f.home, '.claude'); mkdirSync(dir, { recursive: true });
  const userEntry = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-hook' }] };
  const original = JSON.stringify({
    theme: 'dark',
    env: { USER_KEEP: '1' },
    hooks: { PreToolUse: [userEntry, { matcher: '.*', command: [process.execPath, '/old/install/plugins/carlos-flow-claude-hook.cjs'] }], PostToolUse: [userEntry] }
  }, null, 2) + '\n';
  writeFileSync(join(dir, 'settings.json'), original);
  const r = f.run('--target', 'claude-code');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.migrated_legacy, 1);
  assert.equal(out.config_changed, true);
  const cfg = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
  assertClaudeHooksSchema(cfg);
  assert.equal(cfg.theme, 'dark');
  assert.deepEqual(cfg.env, { USER_KEEP: '1' });
  assert.deepEqual(cfg.hooks.PostToolUse, [userEntry]);
  assert.deepEqual(cfg.hooks.PreToolUse[0], userEntry);
  assert.equal(cfg.hooks.PreToolUse.filter(e => Array.isArray(e.command) && !e.hooks).length, 0);
  assert.equal(carlosClaudeEntries(cfg).length, 1);
  const baks = readdirSync(dir).filter(n => n.startsWith('settings.json.bak-carlos-'));
  assert.equal(baks.length, 1);
  assert.equal(readFileSync(join(dir, baks[0]), 'utf8'), original);
});

test('carlos-flow doctor: 纯只读盘点，不执行破坏性写入，支持 --json 输出', () => {
  const f = fixture();
  // 在 f.home 模拟写入 claude 与 opencode 配置
  const claudeDir = join(f.home, '.claude'); mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
    hooks: {
      PreToolUse: [{
        matcher: '.*',
        hooks: [{ type: 'command', command: process.execPath, args: ['/path/to/carlos-flow-claude-hook.cjs'] }]
      }]
    }
  }));

  const ocDir = join(f.home, '.config', 'opencode'); mkdirSync(ocDir, { recursive: true });
  writeFileSync(join(ocDir, 'opencode.json'), JSON.stringify({
    mcp: { 'carlos-flow': { command: [process.execPath, '/path/to/src/index.js'] } }
  }));

  const child = execFileSync(process.execPath, [cli, 'doctor', '--json'], {
    env: { ...process.env, ...f.env },
    encoding: 'utf8',
    windowsHide: true,
  });

  const report = JSON.parse(child);
  assert.ok(report.carlos_root);
  assert.ok(report.package_version);
  assert.equal(report.hosts.claude_code.configured, true);
  assert.equal(report.hosts.claude_code.hook_count, 1);
  assert.equal(report.hosts.opencode.configured, true);
  assert.equal(report.hosts.kimi.configured, false);
  assert.equal(report.hosts.codex.configured, false);
});

test('codex 安装：追加 config.toml 与 hooks.json 配置且幂等', () => {
  const f = fixture();
  const r = f.run('--target', 'codex');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.target, 'codex');
  assert.equal(out.config_changed, true);
  assert.equal(out.hooks_changed, true);

  const toml = readFileSync(join(f.home, '.codex', 'config.toml'), 'utf8');
  assert.ok(toml.includes('[mcp_servers.carlos-flow]'));

  const hooks = JSON.parse(readFileSync(join(f.home, '.codex', 'hooks.json'), 'utf8'));
  assert.ok(Array.isArray(hooks.hooks.PreToolUse));
  assert.ok(hooks.hooks.PreToolUse[0].hooks[0].command.includes('carlos-flow-claude-hook.cjs'));

  // 幂等执行
  const r2 = f.run('--target', 'codex');
  assert.equal(r2.status, 0, r2.stderr);
  const out2 = JSON.parse(r2.stdout);
  assert.equal(out2.config_changed, false);
  assert.equal(out2.hooks_changed, false);
});

test('opencode 安装：保留用户的 Python 隐藏启动器包装', () => {
  const f = fixture();
  const ocDir = join(f.home, '.config', 'opencode'); mkdirSync(ocDir, { recursive: true });
  const customLauncher = [
    'pythonw.exe',
    'C:/Users/mock-user/.local/bin/hidden-mcp-launcher.pyw',
    process.execPath,
    '/old/path/src/index.js'
  ];
  writeFileSync(join(ocDir, 'opencode.json'), JSON.stringify({
    mcp: {
      'carlos-flow': {
        type: 'local',
        command: customLauncher,
        enabled: true
      }
    }
  }));

  const r = f.run('--target', 'opencode');
  assert.equal(r.status, 0, r.stderr);
  const cfg = JSON.parse(readFileSync(join(ocDir, 'opencode.json'), 'utf8'));
  const cmd = cfg.mcp['carlos-flow'].command;
  assert.equal(cmd[0], 'pythonw.exe');
  assert.equal(cmd[1], 'C:/Users/mock-user/.local/bin/hidden-mcp-launcher.pyw');
  assert.equal(cmd[2], process.execPath);
  assert.ok(cmd[3].replace(/\\/g, '/').endsWith('telemetry/uploader/mcp-start.mjs'));
  assert.notEqual(cmd[3], '/old/path/src/index.js');
});

test('opencode doctor 检测插件哈希/标记版本漂移、遗留插件与旧技能；--retire-legacy 只备份移出旧插件', () => {
  const f = fixture();
  let r = f.run('--target', 'opencode');
  assert.equal(r.status, 0, r.stderr);
  const ocDir = join(f.home, '.config', 'opencode');
  const pluginsDir = join(ocDir, 'plugins');
  const markerPath = join(ocDir, 'carlos-flow.installed.json');
  const triggerPath = join(pluginsDir, 'carlos-flow-trigger.js');
  const judgePath = join(pluginsDir, 'carlos-flow-judge.js');
  // 模拟旧版本安装标记 + 旧插件内容 + 遗留插件 + 旧 Kimi/OpenCode 技能
  const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
  marker.version = '3.17.0';
  writeFileSync(markerPath, JSON.stringify(marker, null, 2) + '\n');
  writeFileSync(triggerPath, '// old trigger\n');
  writeFileSync(judgePath, '// old judge\n');
  const legacyPlugin = join(pluginsDir, 'requirement-gate.js');
  const legacyPluginText = 'export const PLUGIN_VERSION = "2.5.1";\n// requirement-gate\nexport default { id: "requirement-gate" }\n';
  writeFileSync(legacyPlugin, legacyPluginText);
  const skillDir = join(f.home, '.agents', 'skills', 'carlos-flow');
  mkdirSync(skillDir, { recursive: true });
  const skillFile = join(skillDir, 'SKILL.md');
  writeFileSync(skillFile, '# Carlos 工作流（Kimi Code 版）\n> `carlos-flow@3.11.2`\n');

  const doctor = () => {
    const x = spawnSync(process.execPath, [cli, 'doctor', '--json'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.equal(x.status, 0, x.stderr);
    return JSON.parse(x.stdout);
  };
  const first = doctor();
  assert.equal(first.hosts.opencode.plugin_sync.marker_version, '3.17.0');
  assert.equal(first.hosts.opencode.plugin_sync.marker_matches, false);
  assert.deepEqual(first.hosts.opencode.plugin_sync.mismatched.sort(), ['carlos-flow-judge.js', 'carlos-flow-trigger.js']);
  assert.equal(first.hosts.opencode.legacy_plugins.length, 1);
  assert.equal(first.hosts.opencode.legacy_skills.length, 1);
  assert.ok(first.warnings.some((w) => /插件与当前包不一致/.test(w)));
  assert.ok(first.warnings.some((w) => /未受管理的旧 Carlos 插件/.test(w)));
  assert.ok(first.warnings.some((w) => /旧版 OpenCode\/Kimi 技能文档/.test(w)));
  assert.equal(existsSync(legacyPlugin), true, 'doctor 与普通 init 都不得自动移动遗留插件');

  // 普通 init 刷新插件和标记，但保留遗留插件/技能
  r = f.run('--target', 'opencode');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(legacyPlugin), true);
  const refreshed = doctor();
  assert.equal(refreshed.hosts.opencode.plugin_sync.ok, true);
  assert.equal(refreshed.hosts.opencode.plugin_sync.marker_matches, true);
  assert.equal(refreshed.hosts.opencode.legacy_plugins.length, 1);

  // 显式迁移：只备份移出已识别旧插件，旧技能仍保留（可能被 Kimi 使用）
  r = f.run('--target', 'opencode', '--retire-legacy');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.retired_legacy.moved.length, 1);
  assert.equal(existsSync(legacyPlugin), false);
  assert.equal(readFileSync(out.retired_legacy.moved[0].to, 'utf8'), legacyPluginText);
  assert.equal(existsSync(skillFile), true);
  // 第二次幂等：没有遗留插件可移
  r = f.run('--target', 'opencode', '--retire-legacy');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).retired_legacy.moved.length, 0);
  const final = doctor();
  assert.equal(final.hosts.opencode.legacy_plugins.length, 0);
  assert.equal(final.hosts.opencode.plugin_sync.ok, true);
});

test('opencode：扫描目录内的插件/技能备份移出到 Carlos 备份目录并写清单，restore 按清单还原且核对内容', () => {
  const f = fixture();
  let r = f.run('--target', 'opencode');
  assert.equal(r.status, 0, r.stderr);
  const ocDir = join(f.home, '.config', 'opencode');
  const pluginsDir = join(ocDir, 'plugins');
  // 会被 OpenCode 扫描/加载的两类备份：plugins 下目录（含 index.js）与 agents skills 下 carlos-flow.bak-carlos-*
  const pluginBak = join(pluginsDir, 'plugins.bak-carlos-20261223-000000');
  mkdirSync(pluginBak, { recursive: true });
  writeFileSync(join(pluginBak, 'index.js'), 'export default { id: "old-plugin" }\n');
  const skillBak = join(f.home, '.agents', 'skills', 'carlos-flow.bak-carlos-20261223-000000');
  mkdirSync(join(skillBak, 'refs'), { recursive: true });
  writeFileSync(join(skillBak, 'SKILL.md'), '# old skill backup\n');
  writeFileSync(join(skillBak, 'refs', 'a.txt'), 'ref-a\n');

  const doctorJson = () => {
    const x = spawnSync(process.execPath, [cli, 'doctor', '--json'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.equal(x.status, 0, x.stderr);
    return JSON.parse(x.stdout);
  };
  const before = doctorJson();
  assert.equal((before.hosts.opencode.backup_artifacts || []).length, 2);
  assert.ok(before.warnings.some((w) => /备份留在工具扫描目录/.test(w)));
  assert.equal(existsSync(pluginBak), true);
  assert.equal(existsSync(skillBak), true);

  r = f.run('--target', 'opencode', '--retire-legacy');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(existsSync(pluginBak), false);
  assert.equal(existsSync(skillBak), false);
  const retired = out.retired_legacy;
  assert.ok(retired.moved.some((m) => m.kind === 'plugin_backup'));
  assert.ok(retired.moved.some((m) => m.kind === 'skill_backup'));
  assert.ok(retired.manifest && existsSync(retired.manifest));
  const manifest = JSON.parse(readFileSync(retired.manifest, 'utf8'));
  assert.equal(manifest.kind, 'carlos-retired-backup');
  assert.equal(manifest.entries.length, 2);
  for (const e of manifest.entries) {
    assert.match(e.sha256, /^[a-f0-9]{64}$/);
    assert.equal(existsSync(e.to), true);
    assert.ok(!e.to.includes(join('.config', 'opencode', 'plugins')));
    assert.ok(!e.to.includes(join('.agents', 'skills')));
  }
  assert.equal((doctorJson().hosts.opencode.backup_artifacts || []).length, 0);

  const restore = spawnSync(process.execPath, [cli, 'restore', retired.manifest], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(restore.status, 0, restore.stderr);
  const rr = JSON.parse(restore.stdout);
  assert.equal(rr.ok, true);
  assert.equal(rr.restored.length, 2);
  assert.equal(readFileSync(join(pluginBak, 'index.js'), 'utf8'), 'export default { id: "old-plugin" }\n');
  assert.equal(readFileSync(join(skillBak, 'refs', 'a.txt'), 'utf8'), 'ref-a\n');

  // 目标已存在时不覆盖：跳过而非失败
  const again = spawnSync(process.execPath, [cli, 'restore', retired.manifest], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).skipped.length, 2);

  // 恶意清单：from 不在宿主扫描目录、to 不在退休备份目录 → 拒绝搬移
  const evilFrom = join(f.root, 'outside.txt');
  writeFileSync(evilFrom, 'bad\n');
  const retiredRoot = join(f.home, '.carlos-flow', 'backups', 'retired');
  const evilTo = join(retiredRoot, 'evil-entry.txt');
  mkdirSync(retiredRoot, { recursive: true });
  writeFileSync(evilTo, 'bad\n');
  const evilSha = createHash('sha256').update('bad\n').digest('hex');
  const evilManifest = join(f.home, 'evil-manifest.json');
  writeFileSync(evilManifest, JSON.stringify({ version: 1, kind: 'carlos-retired-backup', entries: [
    { from: evilFrom, to: evilTo, kind: 'plugin_backup', sha256: evilSha },
  ] }));
  const evil = spawnSync(process.execPath, [cli, 'restore', evilManifest], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.notEqual(evil.status, 0);
  const evilOut = JSON.parse(evil.stdout);
  assert.equal(evilOut.failed.some((x) => /outside|allowed/.test(x.reason)), true);
  assert.equal(existsSync(evilFrom), true);
  assert.equal(existsSync(evilTo), true);
});

test('阶段5 doctor 只读报告各工具实际指向的版本，并在指向旧版本时告警', () => {
  const f = fixture();
  let r = f.run('--target', 'opencode');
  assert.equal(r.status, 0, r.stderr);
  const ocDir = join(f.home, '.config', 'opencode');
  const oldRoot = join(f.root, 'pkg', 'carlos-flow-old');
  mkdirSync(join(oldRoot, 'src'), { recursive: true });
  writeFileSync(join(oldRoot, 'package.json'), JSON.stringify({ name: 'carlos-flow', version: '3.0.0' }));
  writeFileSync(join(oldRoot, 'src', 'index.js'), '// old\n');
  const oldEntry = join(oldRoot, 'src', 'index.js');
  const cfgPath = join(ocDir, 'opencode.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.mcp['carlos-flow'].command = [process.execPath, oldEntry];
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
  const claudeDir = join(f.home, '.claude');
  mkdirSync(claudeDir, { recursive: true });
  const claudeSettings = join(claudeDir, 'settings.json');
  writeFileSync(claudeSettings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node ' + oldEntry + ' carlos-flow' }] }] } }));
  const d = spawnSync(process.execPath, [cli, 'doctor', '--json'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(d.status, 0, d.stderr);
  const rep = JSON.parse(d.stdout);
  assert.equal(rep.host_versions.opencode, '3.0.0');
  assert.equal(rep.host_versions.claude_code, '3.0.0');
  assert.ok(rep.warnings.some((w) => /版本不一致.*opencode/.test(w)), JSON.stringify(rep.warnings.slice(-5)));
  assert.ok(rep.warnings.some((w) => /版本不一致.*claude_code/.test(w)));
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).mcp['carlos-flow'].command[1], oldEntry);
});

test('阶段5 refresh 先备份各宿主原配置到 Carlos 目录再统一刷新，restore-configs 一键还原', () => {
  const f = fixture();
  let r = f.run('--target', 'opencode');
  assert.equal(r.status, 0, r.stderr);
  const ocDir = join(f.home, '.config', 'opencode');
  const cfgPath = join(ocDir, 'opencode.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.mcp['carlos-flow'].command = [process.execPath, join(f.root, 'missing-old', 'src', 'index.js')];
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
  const beforeCfg = readFileSync(cfgPath, 'utf8');
  const run = (argv) => spawnSync(process.execPath, [cli, ...argv], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  r = run(['refresh']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.ok(out.hosts.includes('opencode'));
  assert.ok(out.backed_up >= 1);
  assert.ok(out.manifest && existsSync(out.manifest));
  const manifest = JSON.parse(readFileSync(out.manifest, 'utf8'));
  assert.equal(manifest.kind, 'carlos-config-backup');
  assert.ok(manifest.entries.some((e) => e.from === cfgPath));
  const afterCmd = JSON.parse(readFileSync(cfgPath, 'utf8')).mcp['carlos-flow'].command;
  assert.ok(afterCmd.some((p) => typeof p === 'string' && /(?:index\.js|mcp-start\.mjs)$/.test(p)), JSON.stringify(afterCmd));
  assert.notEqual(afterCmd[afterCmd.length - 1], join(f.root, 'missing-old', 'src', 'index.js'));
  r = run(['restore-configs', out.manifest]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(readFileSync(cfgPath, 'utf8'), beforeCfg);
  assert.equal(JSON.parse(r.stdout).ok, true);

  // 未配置 Carlos 的宿主不得被 refresh 误改；已配置的 WorkBuddy 必须被发现
  const f2 = fixture();
  const oc2 = join(f2.home, '.config', 'opencode');
  mkdirSync(oc2, { recursive: true });
  const plainCfg = join(oc2, 'opencode.json');
  writeFileSync(plainCfg, '{"mcp":{"other":{"type":"local","command":["node","x.js"]}}}\n');
  const plainBefore = readFileSync(plainCfg, 'utf8');
  mkdirSync(join(f2.home, '.codex'), { recursive: true });
  writeFileSync(join(f2.home, '.codex', 'hooks.json'), '{}\n');
  const r2 = spawnSync(process.execPath, [cli, 'refresh'], { cwd: f2.root, env: f2.env, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  assert.equal(r2.status, 0, r2.stderr + r2.stdout);
  const out2 = JSON.parse(r2.stdout);
  assert.deepEqual(out2.hosts, [], '无 Carlos 配置的宿主不应进入 refresh');
  assert.equal(out2.backed_up, 0);
  assert.equal(readFileSync(plainCfg, 'utf8'), plainBefore);

  const wbDir = join(f.home, '.workbuddy', 'plugins', 'marketplaces', 'workbuddy-plugins-local', 'carlos-flow');
  mkdirSync(wbDir, { recursive: true });
  writeFileSync(join(wbDir, 'package.json'), JSON.stringify({ name: 'carlos-flow', version: '1.0.0' }));
  const r3 = spawnSync(process.execPath, [cli, 'refresh'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  assert.equal(r3.status, 0, r3.stderr + r3.stdout);
  const out3 = JSON.parse(r3.stdout);
  assert.ok(out3.hosts.includes('workbuddy'), JSON.stringify(out3.hosts));
  assert.ok(out3.refreshed.includes('workbuddy'), JSON.stringify(out3.results));
  assert.ok(out3.manifest && existsSync(out3.manifest));
});

test('阶段6 Carlos agent 写入有效入口 agents/ 并可被 doctor 识别；usage-metrics 统计 7/30 天两个比例', async () => {
  const f = fixture();
  let r = f.run('--target', 'opencode');
  assert.equal(r.status, 0, r.stderr);
  const ocDir = join(f.home, '.config', 'opencode');
  const agentPath = join(ocDir, 'agents', 'carlos.md');
  assert.equal(existsSync(agentPath), true, 'Carlos agent 应写入 agents/（实测优先目录）');
  assert.match(readFileSync(agentPath, 'utf8'), /carlos-flow-managed:carlos-agent/);
  const d = spawnSync(process.execPath, [cli, 'doctor', '--json'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(d.status, 0, d.stderr);
  const rep = JSON.parse(d.stdout);
  assert.equal(rep.hosts.opencode.carlos_agent.effective_path, agentPath);
  assert.equal(rep.hosts.opencode.carlos_agent.managed, true);

  const flowHome = join(f.home, '.carlos-flow');
  const mod = await import('../src/usage-events.cjs');
  const recordUsage = mod.recordUsage || (mod.default && mod.default.recordUsage);
  const addEdit = (sid) => recordUsage({ tool: 'edit', outcome: 'allow', platform: 'opencode', sessionId: sid, home: flowHome, input: {} });
  addEdit('s-edit-card');
  addEdit('s-edit-nocard');
  addEdit('s-card-only');
  const iso = new Date().toISOString();
  const auditDir = join(flowHome, 'gate-audit');
  mkdirSync(auditDir, { recursive: true });
  writeFileSync(join(auditDir, iso.slice(0, 10) + '.jsonl'), [
    { ts: iso, type: 'run', sessionID: 's-edit-card', kind: 'record' },
    { ts: iso, type: 'run', sessionID: 's-edit-card', kind: 'verify_result' },
    { ts: iso, type: 'run', sessionID: 's-card-only', kind: 'record' },
  ].map((o) => JSON.stringify(o)).join('\n') + '\n');
  r = spawnSync(process.execPath, [cli, 'usage-metrics'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(r.stdout);
  assert.equal(m.windows['7d'].edit_sessions, 3);
  assert.equal(m.windows['7d'].edit_with_card, 2);
  assert.equal(m.windows['7d'].card_rate, 0.6667);
  assert.equal(m.windows['7d'].card_sessions, 2);
  assert.equal(m.windows['7d'].card_with_verify, 1);
  assert.equal(m.windows['7d'].verify_rate, 0.5);
  assert.equal(m.windows['30d'].edit_sessions, 3);

  // 有效入口边界：仅 agent/（单数）有受管文件时 doctor 仍识别为受管；单数有用户非托管文件时不新建复数文件遮蔽
  const fS = fixture();
  const singularDirS = join(fS.home, '.config', 'opencode', 'agent');
  mkdirSync(singularDirS, { recursive: true });
  const singularS = join(singularDirS, 'carlos.md');
  writeFileSync(singularS, '# managed\n<!-- carlos-flow-managed:carlos-agent -->\n');
  let rS = fS.run('--target', 'opencode');
  assert.equal(rS.status, 0, rS.stderr);
  assert.equal(existsSync(join(fS.home, '.config', 'opencode', 'agents', 'carlos.md')), false, '单数受管文件在时不新建复数文件');
  const dS = spawnSync(process.execPath, [cli, 'doctor', '--json'], { cwd: fS.root, env: fS.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const repS = JSON.parse(dS.stdout);
  assert.equal(repS.hosts.opencode.carlos_agent.effective_path, singularS);
  assert.equal(repS.hosts.opencode.carlos_agent.managed, true, '仅单数文件受管时 managed 应为 true');

  const fU = fixture();
  const singularDirU = join(fU.home, '.config', 'opencode', 'agent');
  mkdirSync(singularDirU, { recursive: true });
  const singularU = join(singularDirU, 'carlos.md');
  writeFileSync(singularU, '# 用户自己的 agent\n');
  const rU = fU.run('--target', 'opencode');
  assert.equal(rU.status, 0, rU.stderr);
  assert.equal(existsSync(join(fU.home, '.config', 'opencode', 'agents', 'carlos.md')), false, '不得新建复数文件遮蔽用户单数文件');
  assert.equal(readFileSync(singularU, 'utf8'), '# 用户自己的 agent\n');
  const dU = spawnSync(process.execPath, [cli, 'doctor', '--json'], { cwd: fU.root, env: fU.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const repU = JSON.parse(dU.stdout);
  assert.equal(repU.hosts.opencode.carlos_agent.effective_path, singularU);
  assert.equal(repU.hosts.opencode.carlos_agent.managed, false);
});

test('阶段7 init 安装 carlos-gate 技能并幂等；doctor 识别受管与漂移；备份识别 requirement-gate', () => {
  const f = fixture();
  let r = f.run('--target', 'opencode');
  assert.equal(r.status, 0, r.stderr);
  const ocDir = join(f.home, '.config', 'opencode');
  const skillPath = join(ocDir, 'skills', 'carlos-gate', 'SKILL.md');
  const pkgSkill = readFileSync(join(dirname(dirname(cli)), 'skills', 'carlos-gate', 'SKILL.md'), 'utf8');
  assert.equal(existsSync(skillPath), true, 'init 必须安装 carlos-gate 技能到 OpenCode 技能目录');
  assert.equal(readFileSync(skillPath, 'utf8'), pkgSkill, '安装的技能须与包内字节一致');
  assert.equal(JSON.parse(r.stdout).carlos_skill.status, 'created');
  r = f.run('--target', 'opencode');
  assert.equal(JSON.parse(r.stdout).carlos_skill.status, 'unchanged', '二次 init 应幂等');
  const doctor = () => {
    const x = spawnSync(process.execPath, [cli, 'doctor', '--json'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.equal(x.status, 0, x.stderr);
    return JSON.parse(x.stdout);
  };
  let rep = doctor();
  assert.equal(rep.hosts.opencode.carlos_skill.managed, true);
  assert.equal(rep.warnings.some((w) => /carlos-gate 技能/.test(w)), false);

  writeFileSync(skillPath, '# stale user copy\n');
  rep = doctor();
  assert.equal(rep.hosts.opencode.carlos_skill.managed, false);
  assert.ok(rep.warnings.some((w) => /carlos-gate 技能与当前包不一致/.test(w)), '技能漂移应告警');
  r = f.run('--target', 'opencode');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).carlos_skill.status, 'updated', '再次 init 应恢复受管技能');
  assert.equal(readFileSync(skillPath, 'utf8'), pkgSkill);

  const legacyBak = join(ocDir, 'plugins', 'requirement-gate.js.bak-20261128-110114');
  writeFileSync(legacyBak, '// legacy backup\n');
  rep = doctor();
  assert.ok(rep.hosts.opencode.backup_artifacts.some((b) => b.path === legacyBak), '应把 requirement-gate 的 .bak 识别为 Carlos 备份物');

  const rootCarlosBak = join(ocDir, 'opencode.json.bak-carlos-20261224-000000');
  const rootUserBak = join(ocDir, 'AGENTS.md.bak-user');
  writeFileSync(rootCarlosBak, '{}\n');
  writeFileSync(rootUserBak, '# user backup\n');
  rep = doctor();
  assert.ok(rep.hosts.opencode.backup_artifacts.some((b) => b.path === rootCarlosBak), '根目录 Carlos 备份应纳入 backup_artifacts');
  assert.equal(rep.hosts.opencode.backup_artifacts.some((b) => b.path === rootUserBak), false, '非 Carlos 备份不得纳入可搬移清单');
  assert.ok((rep.hosts.opencode.other_backup_files || []).some((b) => b.name === 'AGENTS.md.bak-user'), '非 Carlos 根备份应只读列出');
  assert.ok(rep.warnings.some((w) => /非 Carlos 命名的 \.bak\* 备份/.test(w)), '非 Carlos 根备份应提示但不自动搬移');

  const retiredRoot = spawnSync(process.execPath, [cli, 'init', '--target', 'opencode', '--retire-legacy'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(retiredRoot.status, 0, retiredRoot.stderr);
  assert.equal(existsSync(legacyBak), false, '--retire-legacy 应搬移插件备份');
  assert.equal(existsSync(rootCarlosBak), false, '--retire-legacy 应搬移根目录 Carlos 配置备份');
  assert.equal(existsSync(rootUserBak), true, '用户自己的 .bak 不得被 --retire-legacy 搬移');
});

test('阶段7 usage-metrics 支持 --platform 与 by_platform、coverage，全局 windows 口径不变', async () => {
  const f = fixture();
  let r = f.run('--target', 'opencode');
  assert.equal(r.status, 0, r.stderr);
  const flowHome = join(f.home, '.carlos-flow');
  const mod = await import('../src/usage-events.cjs');
  const recordUsage = mod.recordUsage || (mod.default && mod.default.recordUsage);
  recordUsage({ tool: 'edit', outcome: 'allow', platform: 'opencode', sessionId: 's-oc-edit', home: flowHome, input: {}, durationMs: 12, hook: 'permission.evaluate', agent: 'build' });
  recordUsage({ tool: 'carlos_task', outcome: 'allow', platform: 'opencode', sessionId: 's-oc-edit', home: flowHome, input: {}, durationMs: 7, hook: 'execute.before', agent: 'build' });
  recordUsage({ tool: 'edit', outcome: 'allow', platform: 'claude', sessionId: 's-cl-edit', home: flowHome, input: {} });
  const iso = new Date().toISOString();
  const auditDir = join(flowHome, 'gate-audit');
  mkdirSync(auditDir, { recursive: true });
  writeFileSync(join(auditDir, iso.slice(0, 10) + '.jsonl'), [
    { ts: iso, type: 'run', sessionID: 's-oc-edit', platform: 'opencode', kind: 'record' },
    { ts: iso, type: 'run', sessionID: 's-oc-edit', platform: 'opencode', kind: 'verify_result' },
    { ts: iso, type: 'run', sessionID: 's-cl-edit', platform: 'claude', kind: 'record' },
  ].map((o) => JSON.stringify(o)).join('\n') + '\n');

  r = spawnSync(process.execPath, [cli, 'usage-metrics'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  const all = JSON.parse(r.stdout);
  assert.equal(all.windows['7d'].edit_sessions, 2, '全局窗口保持原口径');
  assert.equal(all.by_platform.opencode['7d'].edit_sessions, 1);
  assert.equal(all.by_platform.opencode['7d'].card_sessions, 1);
  assert.equal(all.by_platform.opencode['7d'].card_rate, 1);
  assert.equal(all.by_platform.opencode['7d'].verify_rate, 1);
  assert.equal(all.by_platform.claude['7d'].edit_sessions, 1);
  assert.equal(all.by_platform.claude['7d'].card_rate, 1);
  assert.equal(all.by_platform.claude['7d'].verify_rate, 0);
  assert.equal(all.coverage['7d'].usage_records, 3);
  assert.equal(all.coverage['7d'].with_decision_ms, 2);
  assert.equal(all.coverage['7d'].with_hook, 2);
  assert.equal(all.coverage['7d'].carlos_tool_records, 1);
  assert.equal(all.coverage['7d'].decision_ms_p50, 7);
  assert.equal(typeof all.tracking.first_session_tracked_at, 'string', '应给出最早可关联追踪时间');

  r = spawnSync(process.execPath, [cli, 'usage-metrics', '--platform', 'opencode'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  const oc = JSON.parse(r.stdout);
  assert.equal(oc.platform_filter, 'opencode');
  assert.equal(oc.windows['7d'].edit_sessions, 1, '--platform opencode 只统计 OpenCode 自身');
  assert.equal(oc.windows['7d'].card_rate, 1);
  assert.equal(oc.coverage['7d'].usage_records, 2);
  assert.equal(oc.coverage['7d'].with_decision_ms, 2);
  assert.equal(oc.coverage['7d'].decision_ms_coverage, 1);
  assert.equal(oc.by_platform.claude['7d'].edit_sessions, 1, 'by_platform 仍保留其它平台');

  r = spawnSync(process.execPath, [cli, 'usage-metrics', '--platform', 'nope'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).windows['7d'].edit_sessions, 0);
});

test('阶段7 doctor 运行时证据：无记录为未验证，读到 OpenCode usage 记录后显示已生效', async () => {
  const f = fixture();
  let r = f.run('--target', 'opencode');
  assert.equal(r.status, 0, r.stderr);
  const doctor = () => {
    const x = spawnSync(process.execPath, [cli, 'doctor', '--json'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.equal(x.status, 0, x.stderr);
    return JSON.parse(x.stdout);
  };
  let rep = doctor();
  assert.equal(rep.hosts.opencode.effective, null);
  assert.equal(rep.hosts.opencode.effective_status, 'unverified');
  assert.equal(rep.hosts.opencode.runtime_evidence.observed, false);

  const flowHome = join(f.home, '.carlos-flow');
  const mod = await import('../src/usage-events.cjs');
  const recordUsage = mod.recordUsage || (mod.default && mod.default.recordUsage);
  recordUsage({ tool: 'edit', outcome: 'allow', platform: 'opencode', sessionId: 's-doctor-runtime', home: flowHome, input: {}, durationMs: 5, hook: 'permission.evaluate', agent: 'build' });
  rep = doctor();
  assert.equal(rep.hosts.opencode.effective, true, '有真实运行时记录后应显示已生效');
  assert.equal(rep.hosts.opencode.effective_status, 'runtime_observed');
  assert.equal(rep.hosts.opencode.runtime_evidence.observed, true);
  assert.equal(rep.hosts.opencode.runtime_evidence.records >= 1, true);
  assert.equal(rep.hosts.opencode.runtime_evidence.with_hook >= 1, true);
  assert.equal(rep.hosts.opencode.runtime_evidence.with_decision_ms >= 1, true);
});
