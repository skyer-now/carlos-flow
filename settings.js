#!/usr/bin/env node
// settings.js — Carlos 工作流配置页逻辑
// 作为 Cindy bin 别名的迁移提示入口：在 Node 中运行只输出迁移指引，不写任何文件。
const CINDY_RETIRED_NOTICE = `Carlos Flow 公版已退出 Cindy 官方支持，不再提供 Cindy 安装入口或写入任何配置。
请前往 Cindy 插件市场安装「Carlos 工作流」专版（原 Cindy 版）。
公版不会自动删除旧的 Cindy 直连配置；如曾安装旧版，请先自行停用或删除 ~/.cindy/ghosts/carlos-flow.json 后重启 Cindy，避免与市场专版同时加载。`;

const $ = (s) => document.querySelector(s);

// 默认值：不得包含任何开发者的本机路径。
//   · mcpRoot 留空 → 留空即可（插件会回退到包内自带的 src/）
//   · flowHome 用平台无关的写法（~/.carlos-flow 由运行时展开）
const DEFAULTS = {
  mcpRoot: '',
  flowHome: '~/.carlos-flow',
  bridgePort: 19099
};

async function load() {
  try {
    const cfg = await (await fetch('/config')).json();
    $('#mcpRoot').value = cfg.CARLOS_FLOW_MCP_ROOT || DEFAULTS.mcpRoot;
    $('#flowHome').value = cfg.CARLOS_FLOW_HOME || DEFAULTS.flowHome;
    $('#bridgePort').value = cfg.BRIDGE_PORT || DEFAULTS.bridgePort;
    status('已加载当前配置');
  } catch (e) {
    reset();
    status('使用默认值');
  }
}

function status(text) {
  $('#status').textContent = text;
}

function reset() {
  $('#mcpRoot').value = DEFAULTS.mcpRoot;
  $('#flowHome').value = DEFAULTS.flowHome;
  $('#bridgePort').value = DEFAULTS.bridgePort;
}

function setupSettings() {
  $('#settings-shell').hidden = false;
  $('#save').onclick = async () => {
    const payload = {
      CARLOS_FLOW_MCP_ROOT: $('#mcpRoot').value.trim() || DEFAULTS.mcpRoot,
      CARLOS_FLOW_HOME: $('#flowHome').value.trim() || DEFAULTS.flowHome,
      BRIDGE_PORT: parseInt($('#bridgePort').value, 10) || DEFAULTS.bridgePort
    };
    status('保存中…');
    try {
      const r = await fetch('/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (r.ok) {
        status('已保存，重启 Cindy 生效');
      } else {
        status(`保存失败（HTTP ${r.status}）`);
      }
    } catch (e) {
      status('保存失败');
    }
  };

  $('#reset').onclick = () => {
    reset();
    status('已恢复默认值');
  };

  load();
}


if (typeof document === 'undefined' && typeof process !== 'undefined' && process.versions && process.versions.node) {
  console.log(CINDY_RETIRED_NOTICE);
} else {
  setupSettings();
}
