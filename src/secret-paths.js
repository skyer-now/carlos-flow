// secret-paths.js — 凭据路径与「读取前校验」的唯一真源。
//
// 为什么单独成文件：凭据名单必须只有一份（card / dispatch / state 三处都用），
// 但 state.js 不能直接 import card.js（会形成循环导入触发 TDZ）。
// 本模块不依赖任何本地模块，谁都可以安全引用。

export const SECRET_FILE_NAMES = new Set([
  '.env', '.env.local', '.env.development', '.env.production', '.env.test',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ed448',
  '.npmrc', '.netrc', '.pgpass', '.git-credentials', 'credentials', 'credentials.json',
  'auth.json', '.auth.json', 'tokens.json', 'cookies.json', 'keyring.json',
  'application_default_credentials.json',
  'secrets.json', 'secrets.yml', 'secrets.yaml',
  '.kdbx', '.kdb',
])

export const SECRET_DIR_SEGMENTS = new Set([
  '.ssh', '.aws', '.gnupg', '.azure', '.gcloud', '.docker', '.kube',
  'secrets', 'certs', '.config/gcloud',
])

export const SECRET_EXTENSIONS = [
  '.pem', '.key', '.p12', '.pfx', '.kdbx', '.gpg', '.asc', '.keystore',
]

const SEP = String.fromCharCode(92)

const SECRET_DIR_PATHS = [...SECRET_DIR_SEGMENTS].filter((seg) => seg.includes('/'))

export function isSecretBearingPath(p) {
  const normalized = String(p || '').split(SEP).join('/').toLowerCase()
  if (!normalized) return false
  const segments = normalized.split('/').filter((x) => x.length > 0)
  if (!segments.length) return false
  const base = segments[segments.length - 1]
  if (SECRET_FILE_NAMES.has(base)) return true
  if (base.startsWith('.env')) return true
  const dirSegments = segments.slice(0, -1)
  for (const seg of dirSegments) {
    if (SECRET_DIR_SEGMENTS.has(seg)) return true
  }
  const joined = dirSegments.join('/')
  for (const multi of SECRET_DIR_PATHS) {
    if (joined === multi || joined.endsWith('/' + multi) || joined.includes('/' + multi + '/') || joined.startsWith(multi + '/')) {
      return true
    }
  }
  for (const ext of SECRET_EXTENSIONS) {
    if (base.endsWith(ext)) return true
  }
  return false
}

export function isSecretName(p) {
  return isSecretBearingPath(p)
}
