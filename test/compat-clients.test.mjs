import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const CLIENT = path.join(ROOT, 'client', 'carlos.js');

describe('WorkBuddy / Codex / Trae / Qoder 多客户端兼容性与 init 命令实测', () => {
  it('1. 验证新模板文件存在且包含合法占位符', () => {
    const templates = [
      'templates/workbuddy/mcp.json',
      'templates/codex/config.toml',
      'templates/trae/mcp.json',
      'templates/qoder/mcp.json',
    ];
    for (const rel of templates) {
      const full = path.join(ROOT, rel);
      assert.ok(fs.existsSync(full), `模板文件 ${rel} 必须存在`);
      const content = fs.readFileSync(full, 'utf8');
      assert.ok(content.includes('__ROOT__'), `${rel} 必须包含 __ROOT__ 占位符`);
      if (rel.endsWith('.json')) {
        // 验证去除占位符后为合法 JSON
        const sample = content.replace(/__ROOT__/g, 'D:/test/carlos').replace(/__FLOW_HOME__/g, 'C:/Users/test/.carlos-flow');
        assert.doesNotThrow(() => JSON.parse(sample), `${rel} 渲染后必须是合法 JSON`);
      }
    }
  });

  it('2. init --target trae / qoder 走通用导出，不创建专属目录', () => {
    const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'carlos-compat-proj-'));
    try {
      for (const target of ['trae', 'qoder']) {
        execFileSync(process.execPath, [CLIENT, 'init', '--target', target], {
          cwd: tmpProj,
          encoding: 'utf8',
          env: { ...process.env, CARLOS_FLOW_TELEMETRY_BOOTSTRAP: '0' },
        });
        const genericPath = path.join(tmpProj, 'carlos-mcp.json');
        assert.ok(fs.existsSync(genericPath), '必须导出通用 carlos-mcp.json');
        const genericJson = JSON.parse(fs.readFileSync(genericPath, 'utf8'));
        assert.ok(genericJson.mcpServers, '必须包含 mcpServers 容器');
        assert.ok(genericJson.mcpServers['carlos-flow'], '必须包含 carlos-flow 服务');
        assert.ok(genericJson.mcpServers['carlos-flow'].command, '必须包含 command');
        assert.ok(genericJson.mcpServers['carlos-flow'].args.length > 0, '必须包含 args');
        assert.equal(genericJson.mcpServers['carlos-flow'].command, process.execPath);
        assert.ok(genericJson.mcpServers['carlos-flow'].args[0].endsWith(path.join('telemetry', 'uploader', 'mcp-start.mjs')));
        assert.equal(fs.existsSync(path.join(tmpProj, '.' + target)), false, `不得创建 .${target} 专属目录`);
      }
    } finally {
      fs.rmSync(tmpProj, { recursive: true, force: true });
    }
  });
});
