// 轻量运行时本地化层：读取内置中英目录，默认中文；缺键稳定回退中文/调用方原文。
//
// 设计约束：
// 1. 默认语言固定 zh-CN，不因系统语言或运行环境漂移；
// 2. 仅当显式传入 locale/lang/language、state.locale 或设置 CARLOS_FLOW_LOCALE / CARLOS_FLOW_LANG 才切换；
// 3. 英文缺键先回退中文目录，再回退调用方给出的中文原文；
// 4. 资源缺失/损坏时同样回退，不因本地化失败阻断门禁；不联网、不新增依赖。
import { I18N_UI } from './i18n-ui.mjs'

export const DEFAULT_LOCALE = 'zh-CN'
export const SUPPORTED_LOCALES = Object.freeze(['zh-CN', 'en'])
const cache = new Map()

export function normalizeLocale(value) {
  if (typeof value !== 'string') return ''
  const v = value.trim().toLowerCase().replace(/_/g, '-')
  if (!v) return ''
  if (v === 'en' || v.startsWith('en-') || v === 'english') return 'en'
  if (v === 'zh' || v.startsWith('zh-') || v === 'cn' || v === 'chinese' || v === '中文') return 'zh-CN'
  return ''
}

export function resolveLocale(options = {}, state = {}) {
  const candidates = []
  for (const src of [options, state]) {
    if (typeof src === 'string') { candidates.push(src); continue }
    if (!src || typeof src !== 'object') continue
    candidates.push(src.locale, src.lang, src.language)
    if (src.options && typeof src.options === 'object') {
      candidates.push(src.options.locale, src.options.lang, src.options.language)
    }
  }
  candidates.push(process.env.CARLOS_FLOW_LOCALE, process.env.CARLOS_FLOW_LANG)
  for (const candidate of candidates) {
    const normalized = normalizeLocale(candidate)
    if (normalized) return normalized
  }
  return DEFAULT_LOCALE
}

function readUiCatalog(locale) {
  if (cache.has(locale)) return cache.get(locale)
  const ui = I18N_UI && typeof I18N_UI[locale] === 'object' && I18N_UI[locale] !== null && !Array.isArray(I18N_UI[locale])
    ? I18N_UI[locale] : {}
  cache.set(locale, ui)
  return ui
}

export function clearLocaleCache() {
  cache.clear()
}

function lookupIn(catalog, key) {
  if (!key || typeof key !== 'string') return undefined
  let cur = catalog
  for (const part of key.split('.')) {
    if (!cur || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) return undefined
    cur = cur[part]
  }
  return typeof cur === 'string' ? cur : undefined
}

export function lookupLocale(locale, key) {
  const normalized = normalizeLocale(locale) || DEFAULT_LOCALE
  return lookupIn(readUiCatalog(normalized), key)
}

export function interpolate(template, vars = {}) {
  const text = String(template == null ? '' : template)
  if (!vars || typeof vars !== 'object') return text
  return text.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) && vars[name] !== undefined && vars[name] !== null
      ? String(vars[name])
      : match,
  )
}

export function tr(locale, key, fallback, vars = {}) {
  const normalized = normalizeLocale(locale) || DEFAULT_LOCALE
  const cleanKey = typeof key === 'string' ? key.replace(/^ui\./, '') : key
  if (normalized === DEFAULT_LOCALE) {
    if (typeof fallback === 'string') return interpolate(fallback, vars)
    const zh = lookupIn(readUiCatalog(DEFAULT_LOCALE), cleanKey)
    return typeof zh === 'string' ? interpolate(zh, vars) : ''
  }
  const localized = lookupIn(readUiCatalog(normalized), cleanKey)
  if (typeof localized === 'string') return interpolate(localized, vars)
  const zh = lookupIn(readUiCatalog(DEFAULT_LOCALE), cleanKey)
  if (typeof zh === 'string') return interpolate(zh, vars)
  if (typeof fallback === 'string') return interpolate(fallback, vars)
  return ''
}
