// OpenCode 原生权限兜底规则（单一真源）。
//
// 为什么需要兜底：门禁插件自己也可能没加载（升级不兼容、文件损坏、用户手工删了）。
// 那时如果没有配置层规则，最危险的几类操作就是完全裸奔。
//
// 为什么是 ask 而不是 deny：
//   · 配置层 deny 是终局，OpenCode 不会再调用 permission.evaluate，
//     于是「用户回复确认码后放行一次」这条正常路径永远走不到；
//   · ask 在插件正常时会被插件改判（不弹窗），插件不在时才弹原生确认 —— 正好是 fail-safe。
//
// 这里的匹配只用于判断「这条 ask 是不是我们自己加的兜底」，
// 是的话插件已经做过判定，可以改判 allow；不是的话必须原样保留，不能吞掉用户自己的 ask 规则。
export const FAILSAFE_PERMISSION = {
  edit: ['*.env', '*.env.*', '**/.env', '**/.env.*'],
  bash: ['git push --force*', 'git push -f*', 'git reset --hard*', 'git clean*'],
};

function baseName(p) {
  return String(p || '').replace(/\\/g, '/').split('/').pop();
}

function prefixGlob(pattern, value) {
  const p = String(pattern || '');
  const v = String(value || '');
  if (p.endsWith('*')) return v.startsWith(p.slice(0, -1));
  return v === p;
}

/**
 * 这条 ask 是否命中我们自己的兜底规则。
 * @param {string} action 宿主给的 action（edit / shell / ...）
 * @param {string[]} resources 宿主给的 resources
 */
export function matchesFailsafe(action, resources) {
  if (!Array.isArray(resources) || resources.length === 0) return false;
  if (action === 'edit') {
    // 按文件名判断：相对路径、绝对路径、带目录前缀都要认出来
    return resources.some((r) => {
      const b = baseName(r);
      return b === '.env' || b.startsWith('.env.');
    });
  }
  if (action === 'shell') {
    return resources.some((r) => FAILSAFE_PERMISSION.bash.some((pat) => prefixGlob(pat, r)));
  }
  return false;
}