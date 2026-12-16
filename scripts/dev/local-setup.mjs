// 本地开发环境准备与自检的纯函数部分：解析 .env、补全生成值、版本比较与 Runtime 目标选择。
// 不读写文件、不启动进程，便于 local-setup.test.mjs 覆盖。

import { createHash, randomBytes } from 'node:crypto'
import { delimiter, relative, resolve, sep } from 'node:path'
import { parseEnv as nodeParseEnv } from 'node:util'

/** pnpm dev:setup 自动安装 DSH 的来源，DSH_GIT_URL 可改用镜像。 */
export const DSH_GIT_URL = 'https://github.com/deepseek-ai/deepseek-harness.git'

/** 开发 PostgreSQL（scripts/dev/compose.yaml）的默认参数。 */
export const DEV_DATABASE = { host: '127.0.0.1', port: 15439, user: 'dsh_work', database: 'dsh_work' }

/** 平台读取的必填项；缺失时服务拒绝启动。 */
export const REQUIRED_KEYS = [
  'DSH_WORK_DATABASE_URL',
  'DSH_WORK_SESSION_SECRET',
  'DSH_WORK_WORKBENCH_ORIGINS',
  'DSH_WORK_ADMIN_ORIGINS',
  'DSH_WORK_EXECUTION_IMAGE',
]

const ignoredLegacy = /^(?:AI_HUB_[A-Z0-9_]+|DSH_WORK_OIDC_[A-Z0-9_]+|DSH_WORK_DIRECTORY_SYNC_INTERVAL_SECONDS|DSH_WORK_ADMIN_BOOTSTRAP_ENABLED)$/
const placeholderSecret = /replace-with|change-me|<[^>]+>/

/** 用 Node 自己的 dotenv 解析器，与服务端 node --env-file 读到的值完全一致。 */
export function parseEnv(text) {
  return { ...nodeParseEnv(text) }
}

/** 开发 compose 项目名按代码目录区分，同一台电脑上的多个 checkout 各用各的容器与数据卷。 */
export function devProjectName(root) {
  return `dsh-work-dev-${createHash('sha256').update(root).digest('hex').slice(0, 8)}`
}

/**
 * 把 KEY 设为 value：有生效的同名行时替换最后一行（node --env-file 取最后一行）；
 * 否则替换第一处注释掉的同名行；都没有就追加到末尾。
 */
export function setEnvValue(text, key, value) {
  const active = new RegExp(`^\\s*(?:export\\s+)?${key}=.*$`, 'gm')
  const matches = [...text.matchAll(active)]
  if (matches.length > 0) {
    const last = matches.at(-1)
    return `${text.slice(0, last.index)}${key}=${value}${text.slice(last.index + last[0].length)}`
  }
  const commented = new RegExp(`^#\\s*${key}=.*$`, 'm')
  if (commented.test(text)) return text.replace(commented, () => `${key}=${value}`)
  return `${text.replace(/\n*$/, '\n')}${key}=${value}\n`
}

export function generatedSecrets(random = randomBytes) {
  return {
    databasePassword: random(18).toString('hex'),
    sessionSecret: random(48).toString('base64'),
    credentialMasterKey: random(32).toString('base64'),
  }
}

function devDatabaseUrl(password, database = DEV_DATABASE.database) {
  return `postgres://${DEV_DATABASE.user}:${password}@${DEV_DATABASE.host}:${DEV_DATABASE.port}/${database}`
}

/**
 * 生成或补全 .env。
 * 没有 .env 时从模板创建，数据库指向开发 PostgreSQL，DSH 目标取 Runtime Lock，并写入随机生成的密钥；
 * 已有 .env 时只追加缺失的 Session Secret 与凭据主密钥，其他已有值一律不改。
 */
export function prepareEnv(template, existing, lock, secrets = generatedSecrets()) {
  if (existing === null) {
    // 新环境按 Runtime Lock 的正式版本（DSH Runtime 指南安装的版本），不沿用模板里的开发兼容模式。
    let text = template.replace(/^DSH_RUNTIME_COMPATIBILITY=/m, '# DSH_RUNTIME_COMPATIBILITY=')
    text = setEnvValue(text, 'DSH_EXPECTED_VERSION', lock.version)
    text = setEnvValue(text, 'DSH_EXPECTED_COMMIT', lock.commit)
    text = setEnvValue(text, 'DSH_WORK_DATABASE_URL', devDatabaseUrl(secrets.databasePassword))
    text = text.replace(/^DSH_WORK_DATABASE_URL=.*$/m, line => `${line}\n# pnpm dev:setup 用 scripts/dev/compose.yaml 管理这个库；改用自己的数据库时删除下一行。\nDSH_WORK_DEV_POSTGRES=compose`)
    text = setEnvValue(text, 'DSH_WORK_TEST_DATABASE_URL', devDatabaseUrl(secrets.databasePassword, 'postgres'))
    text = setEnvValue(text, 'DSH_WORK_SESSION_SECRET', secrets.sessionSecret)
    text = setEnvValue(text, 'DSH_CREDENTIAL_MASTER_KEY', secrets.credentialMasterKey)
    text = setEnvValue(text, 'DSH_CREDENTIAL_MASTER_KEY_ID', 'v1')
    return { text, created: true, added: ['DSH_WORK_DATABASE_URL', 'DSH_WORK_TEST_DATABASE_URL', 'DSH_WORK_SESSION_SECRET', 'DSH_CREDENTIAL_MASTER_KEY'] }
  }
  const values = parseEnv(existing)
  const additions = []
  if (!values.DSH_WORK_SESSION_SECRET) additions.push(['DSH_WORK_SESSION_SECRET', secrets.sessionSecret])
  if (!values.DSH_CREDENTIAL_MASTER_KEY) {
    additions.push(['DSH_CREDENTIAL_MASTER_KEY', secrets.credentialMasterKey])
    if (!values.DSH_CREDENTIAL_MASTER_KEY_ID) additions.push(['DSH_CREDENTIAL_MASTER_KEY_ID', 'v1'])
  }
  if (additions.length === 0) return { text: existing, created: false, added: [] }
  const block = additions.map(([key, value]) => `${key}=${value}`).join('\n')
  const text = `${existing.replace(/\n*$/, '\n')}\n# Added by pnpm dev:setup\n${block}\n`
  return { text, created: false, added: additions.map(([key]) => key).filter(key => key !== 'DSH_CREDENTIAL_MASTER_KEY_ID') }
}

/** 检查 .env 取值：返回服务会拒绝启动的问题与只会产生警告的问题。 */
export function reviewEnv(values) {
  const errors = []
  const warnings = []
  for (const key of REQUIRED_KEYS) if (!values[key]) errors.push(`缺少 ${key}`)
  const secret = values.DSH_WORK_SESSION_SECRET
  if (secret && secret.length < 32) errors.push('DSH_WORK_SESSION_SECRET 少于 32 个字符')
  else if (secret && placeholderSecret.test(secret)) errors.push('DSH_WORK_SESSION_SECRET 仍是占位值')
  if (values.DSH_WORK_AUTH_MODE === 'prototype') errors.push('删除 DSH_WORK_AUTH_MODE=prototype')
  if (!values.DSH_CREDENTIAL_MASTER_KEY) warnings.push('未设置 DSH_CREDENTIAL_MASTER_KEY，无法保存 MCP、知识库与钉钉凭据')
  const legacy = Object.keys(values).filter(key => ignoredLegacy.test(key) || (key === 'DSH_WORK_AUTH_MODE' && values[key] !== 'prototype'))
  if (legacy.length > 0) warnings.push(`已不再读取，可删除：${legacy.join('、')}`)
  return { errors, warnings }
}

/** DSH 要求 Node 22.19+ 或 24+。 */
export function nodeVersionSupported(version) {
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number)
  if (major === 22) return minor >= 19
  return major >= 24
}

export function majorAtLeast(version, minimum) {
  const major = Number(/^v?(\d+)/.exec(version ?? '')?.[1])
  return Number.isFinite(major) && major >= minimum
}

/** 按 DSH_RUNTIME_COMPATIBILITY 从 Runtime Lock 选出本地目标。 */
export function runtimeTarget(lock, env) {
  const mode = env.DSH_RUNTIME_COMPATIBILITY
  if (!mode) return { name: 'lock', ...lock }
  const target = lock.compatibility?.[mode]
  if (!target) throw new Error(`Runtime Lock 没有兼容模式 ${mode}`)
  return { name: mode, ...target }
}

/** 与 workspace-usage.ts 的默认门槛一致：max(10 GiB, 总容量 10%)。 */
export function diskLow(freeBytes, totalBytes) {
  return freeBytes < Math.max(10 * 1024 ** 3, 0.1 * totalBytes)
}

export function formatGiB(bytes) {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`
}

/** 数据库是否由开发 compose 管理：.env 带 DSH_WORK_DEV_POSTGRES=compose 且地址在本机回环。 */
export function isDevDatabase(values) {
  if (values.DSH_WORK_DEV_POSTGRES !== 'compose') return false
  try {
    return ['127.0.0.1', 'localhost'].includes(new URL(values.DSH_WORK_DATABASE_URL).hostname)
  } catch {
    return false
  }
}

export function pendingMigrations(files, applied) {
  const done = new Set(applied)
  return files.filter(file => /^\d{4}_[a-z0-9_]+\.sql$/.test(file) && !done.has(file)).sort()
}

/**
 * 按服务端（resolveDshRuntimeInstallation）的规则找 DSH：DSH_RUNTIME_COMMAND 优先；
 * 否则 DSH_RUNTIME_HOME / DSH_REPOSITORY（相对路径按服务进程的工作目录 server/ 解析）；
 * 都没有时是仓库旁的 ../deepseek-harness。
 */
export function locateDsh(root, env) {
  if (env.DSH_RUNTIME_COMMAND) return { command: env.DSH_RUNTIME_COMMAND }
  // 与服务端一样用 ??：设为空值时解析为 server/ 本身，而不是退回缺省位置。
  const configured = env.DSH_RUNTIME_HOME ?? env.DSH_REPOSITORY
  return {
    home: configured !== undefined ? resolve(root, 'server', configured) : resolve(root, '../deepseek-harness'),
    configured: configured !== undefined,
  }
}

/** dev:setup 自动安装的位置：仓库内 .dsh/<version>，不放平台数据根 .runtime/。 */
export function managedDshHome(root, version) {
  return resolve(root, '.dsh', version)
}

/** 与 Runtime 目标不符的原因：missing、version、commit；一致时返回 undefined。 */
export function dshMismatch(found, target) {
  if (!found.version) return 'missing'
  if (found.version !== target.version) return 'version'
  if (found.commit !== target.commit) return 'commit'
  return undefined
}

/**
 * 是否由 dev:setup 安装到 .dsh/：没找到、未显式配置，或显式配置指向 .dsh/ 下的旧版本时安装；
 * 显式配置的其他 checkout 版本不符时不覆盖，由用户处理。
 */
export function shouldInstallDsh(root, location, mismatch) {
  if (!mismatch || location.command) return false
  if (!location.configured || mismatch === 'missing') return true
  const fromManaged = relative(resolve(root, '.dsh'), location.home)
  return fromManaged !== '' && !fromManaged.startsWith('..') && !fromManaged.startsWith(sep)
}

/** 构建 DSH 时保留的网络设置：镜像源、代理与证书。 */
const keptNpmConfig = /^npm_config_(?:registry|@[^:]+:registry|proxy|https_proxy|http_proxy|noproxy|no_proxy|strict_ssl|cafile|ca)$/i

/**
 * 构建 DSH 时的子进程环境：去掉 pnpm 传给 dev:setup 的 npm_* / pnpm_* 变量（保留镜像源、代理与证书）
 * 与本仓库的 node_modules/.bin，让 DSH 只按它自己的 package.json 与锁文件安装；关闭 corepack 下载确认。
 */
export function dshBuildEnv(processEnv, root) {
  const env = {}
  for (const [key, value] of Object.entries(processEnv)) {
    if (/^(?:npm|pnpm)_/i.test(key) && !keptNpmConfig.test(key)) continue
    env[key] = value
  }
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  env[pathKey] = (env[pathKey] ?? '').split(delimiter)
    .filter(entry => entry && !(entry.startsWith(root + sep) && entry.includes(`${sep}node_modules${sep}`)))
    .join(delimiter)
  env.COREPACK_ENABLE_DOWNLOAD_PROMPT = '0'
  return env
}
