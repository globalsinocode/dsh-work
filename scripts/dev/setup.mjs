// 本地开发环境：pnpm dev:setup 准备，pnpm dev:doctor（--check）只检查、不做任何修改。
// 可以重复运行：已有 .env 的值、已有数据库与已初始化的管理员都不会被改动。
// --no-admin：没有管理员时只提示，不在终端创建（交给浏览器初始化）。
// --no-next：成功时不打印启动命令与访问地址（install.sh 会自己启动服务并打印）。

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { resolve } from 'node:path'
import {
  DEV_DATABASE, DSH_GIT_URL, devProjectName, diskLow, dshBuildEnv, dshMismatch, formatGiB, isDevDatabase, locateDsh,
  majorAtLeast, managedDshHome, nodeVersionSupported, parseEnv, pendingMigrations, prepareEnv, reviewEnv, runtimeTarget,
  setEnvValue, shouldInstallDsh,
} from './local-setup.mjs'

const root = resolve(import.meta.dirname, '../..')
const checkOnly = process.argv.includes('--check')
const noAdmin = process.argv.includes('--no-admin')
const noNext = process.argv.includes('--no-next')
const envPath = resolve(root, '.env')
const failures = []

const mark = { ok: '✓', fix: '+', warn: '!', fail: '✗', info: ' ' }
function report(kind, label, detail = '') {
  if (kind === 'fail') failures.push(label)
  console.log(`${mark[kind]} ${label}${detail ? `  ${detail}` : ''}`)
}

function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim()
  } catch {
    return undefined
  }
}

function runInherited(command, args, env) {
  return spawnSync(command, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } }).status === 0
}

// 1. 工具链与磁盘
const node = process.versions.node
if (nodeVersionSupported(node)) report('ok', `Node ${node}`)
else report('fail', `Node ${node}`, '需要 22.19+ 或 24+（更低版本 DSH 会报 no adapter registered for provider）')

const expectedPnpm = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).packageManager?.replace(/^pnpm@/, '')
const pnpm = run('pnpm', ['--version'])
if (!pnpm) report('fail', 'pnpm 未安装', `需要 ${expectedPnpm}：corepack enable`)
else if (pnpm !== expectedPnpm) report('warn', `pnpm ${pnpm}`, `仓库指定 ${expectedPnpm}`)
else report('ok', `pnpm ${pnpm}`)

const disk = statfsSync(root)
const freeBytes = disk.bavail * disk.bsize
const totalBytes = disk.blocks * disk.bsize
if (diskLow(freeBytes, totalBytes)) {
  report('warn', `磁盘剩余 ${formatGiB(freeBytes)}`, '低于 max(10 GiB, 10%)，Agent 的命令会被拒绝')
} else report('ok', `磁盘剩余 ${formatGiB(freeBytes)}`)

const dockerVersion = run('docker', ['version', '--format', '{{.Server.Version}}'])
const docker = Boolean(dockerVersion)
if (!run('docker', ['--version'])) report('fail', 'Docker 未安装', '执行容器与开发数据库都需要 Docker 26+')
else if (!docker) report('fail', 'Docker 未运行', '先启动 Docker Desktop')
else if (!majorAtLeast(dockerVersion, 26)) report('fail', `Docker ${dockerVersion}`, '需要 26+')
else report('ok', `Docker ${dockerVersion}`)

// 2. .env
const lock = JSON.parse(readFileSync(resolve(root, 'server/config/dsh/runtime-lock.json'), 'utf8'))
const template = readFileSync(resolve(root, '.env.example'), 'utf8')
const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8') : null
if (checkOnly) {
  if (existing === null) report('fail', '.env 不存在', '运行 pnpm dev:setup')
} else {
  const prepared = prepareEnv(template, existing, lock)
  if (prepared.created || prepared.added.length > 0) {
    writeFileSync(envPath, prepared.text, { mode: 0o600, flag: prepared.created ? 'wx' : 'w' })
    report('fix', prepared.created ? '已创建 .env' : '已补全 .env', prepared.added.join('、'))
  }
}
const fileValues = existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {}
// 与 node --env-file 一致：已有的进程环境变量优先于文件。
const env = { ...fileValues, ...process.env }
if (existsSync(envPath)) {
  const review = reviewEnv(env)
  for (const error of review.errors) report('fail', `.env：${error}`)
  for (const warning of review.warnings) report('warn', `.env：${warning}`)
  if (review.errors.length === 0) report('ok', '.env 必填项齐全')
}

// 3. 数据库、迁移与首个管理员
const serverRequire = createRequire(resolve(root, 'server/package.json'))
const postgres = serverRequire('postgres')
const databaseUrl = env.DSH_WORK_DATABASE_URL

async function connect() {
  const sql = postgres(databaseUrl, { max: 1, connect_timeout: 5, onnotice: () => undefined })
  try {
    await sql`select 1`
    return sql
  } catch (error) {
    await sql.end({ timeout: 1 }).catch(() => undefined)
    return { error }
  }
}

const devProject = devProjectName(root)
const devCompose = `docker compose -p ${devProject} -f scripts/dev/compose.yaml`

function composeEnv() {
  const url = new URL(databaseUrl)
  return {
    DSH_WORK_DEV_POSTGRES_DB: url.pathname.slice(1) || DEV_DATABASE.database,
    DSH_WORK_DEV_POSTGRES_USER: decodeURIComponent(url.username),
    DSH_WORK_DEV_POSTGRES_PASSWORD: decodeURIComponent(url.password),
    DSH_WORK_DEV_POSTGRES_PORT: url.port,
    // compose 不读仓库根目录的 .env，镜像覆盖从合并后的环境传入。
    ...(env.DSH_WORK_DEV_POSTGRES_IMAGE ? { DSH_WORK_DEV_POSTGRES_IMAGE: env.DSH_WORK_DEV_POSTGRES_IMAGE } : {}),
  }
}

function startDevDatabase() {
  return runInherited('docker', ['compose', '-p', devProject, '-f', 'scripts/dev/compose.yaml', 'up', '-d', '--wait'], composeEnv())
}

function portInUse(port) {
  return new Promise(resolvePort => {
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.setTimeout(1000)
    socket.once('connect', () => { socket.destroy(); resolvePort(true) })
    socket.once('error', () => resolvePort(false))
    socket.once('timeout', () => { socket.destroy(); resolvePort(false) })
  })
}

function devContainerRunning() {
  return Boolean(run('docker', ['compose', '-p', devProject, '-f', 'scripts/dev/compose.yaml', 'ps', '--status', 'running', '-q', 'postgres'], {
    env: { ...process.env, ...composeEnv() },
  }))
}

let sql
let portTaken = false
if (databaseUrl) {
  let connection = await connect()
  if (connection.error && !checkOnly && docker && isDevDatabase(env)) {
    const port = Number(new URL(databaseUrl).port)
    if (await portInUse(port) && !devContainerRunning()) {
      portTaken = true
      report('fail', `端口 ${port} 已被其他服务占用（可能是另一个 checkout 的开发库）`, '在 .env 的 DSH_WORK_DATABASE_URL 中换一个端口后重新运行')
    } else {
      report('fix', '启动开发 PostgreSQL', `127.0.0.1:${port}`)
      if (await startDevDatabase()) connection = await connect()
    }
  }
  if (connection.error && !portTaken) {
    let hint = isDevDatabase(env) ? (checkOnly ? '运行 pnpm dev:setup' : '') : '检查 DSH_WORK_DATABASE_URL 指向的数据库'
    // Postgres 只在数据卷首次初始化时设置密码：重新生成 .env 后新密码与已有数据卷不一致。
    if (isDevDatabase(env) && connection.error.code === '28P01') {
      hint = devContainerRunning()
        ? `本目录的开发数据卷是用另一个密码建的：恢复原来的 DSH_WORK_DATABASE_URL，或确认不要其中数据后运行 ${devCompose} down -v（会删除本目录开发库的全部数据）`
        : `端口 ${new URL(databaseUrl).port} 上是别的数据库（可能属于另一个 checkout）：在 .env 的 DSH_WORK_DATABASE_URL 中换一个端口后重新运行`
    }
    report('fail', `数据库无法连接：${connection.error.message}`, hint)
  } else if (!connection.error) {
    sql = connection
    const host = new URL(databaseUrl)
    report('ok', `数据库 ${host.hostname}:${host.port}${host.pathname}`)
  }
}

async function appliedMigrations() {
  const [table] = await sql`select to_regclass('schema_migrations') as name`
  if (!table.name) return []
  return (await sql`select version from schema_migrations`).map(row => row.version)
}

async function adminExists() {
  const [row] = await sql`
    select to_regclass('local_identity_bootstrap') is not null
      and (exists (select 1 from local_identity_bootstrap) or exists (select 1 from local_user_credentials)) as present
  `
  return Boolean(row.present)
}

if (sql) {
  const files = readdirSync(resolve(root, 'server/migrations'))
  let applied = await appliedMigrations()
  let pending = pendingMigrations(files, applied)
  if (pending.length === 0) report('ok', `迁移已是最新（${applied.length} 条）`)
  else if (applied.length === 0 && !checkOnly) {
    report('fix', `新数据库，执行 ${pending.length} 条迁移`)
    if (!runInherited('pnpm', ['--filter', '@dsh-work/server', 'db:migrate'])) report('fail', '迁移失败')
    applied = await appliedMigrations()
    pending = pendingMigrations(files, applied)
  } else {
    // 已有数据的库不在这里迁移：服务启动时会自动执行，执行前先自行备份。
    report('warn', `${pending.length} 条迁移待执行`, `最新 ${pending.at(-1)}；启动服务时自动执行，先备份数据库`)
  }

  // 账号表随迁移创建：迁移没完成时无法判断有没有管理员。
  if (pending.length > 0) report('info', '迁移完成后再检查管理员')
  else if (await adminExists()) report('ok', '已初始化管理员')
  else if (checkOnly) report('warn', '尚未初始化管理员', '运行 pnpm --filter @dsh-work/server auth:bootstrap')
  else if (noAdmin) report('info', '尚未初始化管理员')
  else if (!process.stdin.isTTY) report('warn', '尚未初始化管理员', '在终端运行 pnpm --filter @dsh-work/server auth:bootstrap')
  else {
    report('fix', '初始化第一位管理员')
    if (!runInherited('pnpm', ['--filter', '@dsh-work/server', 'auth:bootstrap'])) report('fail', '管理员初始化失败')
  }
  await sql.end({ timeout: 1 })
}

// 4. DSH Runtime
let target
try {
  target = runtimeTarget(lock, env)
} catch (error) {
  report('fail', error.message)
}
if (target) {
  const label = `DSH ${target.version}`
  if (env.DSH_EXPECTED_VERSION && env.DSH_EXPECTED_VERSION !== target.version) {
    report('fail', `.env 的 DSH_EXPECTED_VERSION=${env.DSH_EXPECTED_VERSION}`, `Runtime Lock（${target.name}）要求 ${target.version}`)
  }
  if (env.DSH_EXPECTED_COMMIT && env.DSH_EXPECTED_COMMIT !== target.commit) {
    report('fail', '.env 的 DSH_EXPECTED_COMMIT 与 Runtime Lock 不一致', target.commit.slice(0, 12))
  }
  const location = locateDsh(root, env)
  if (location.command) report('info', `${label}：使用 DSH_RUNTIME_COMMAND，启动时校验`)
  else {
    const guide = '见 docs/release/dsh-runtime-delivery.md'
    const found = inspectDsh(location.home)
    const mismatch = dshMismatch(found, target)
    if (!mismatch) report('ok', label, location.home)
    else if (checkOnly || !shouldInstallDsh(root, location, mismatch)) {
      if (mismatch === 'missing') report('fail', `${label}：找不到 DSH checkout ${location.home}`, '运行 pnpm dev:setup 自动安装')
      else if (mismatch === 'version') report('fail', `${label}：${location.home} 是 ${found.version}`, checkOnly ? '运行 pnpm dev:setup' : guide)
      else report('fail', `${label}：${location.home} 的提交 ${found.commit?.slice(0, 12) ?? '未知'}`, `需要 ${target.commit.slice(0, 12)}`)
    } else {
      const home = managedDshHome(root, target.version)
      if (installDsh(target, home)) {
        // 写绝对路径：相对路径会按服务进程的工作目录 server/ 解析。
        writeFileSync(envPath, setEnvValue(readFileSync(envPath, 'utf8'), 'DSH_RUNTIME_HOME', home), { mode: 0o600 })
        report('ok', label, home)
        if (process.env.DSH_RUNTIME_HOME !== undefined && process.env.DSH_RUNTIME_HOME !== home) {
          report('warn', '当前 Shell 设置的 DSH_RUNTIME_HOME 优先于 .env', '取消设置后服务才会使用新安装的 DSH')
        }
      }
    }
  }
}

function inspectDsh(home) {
  const pkgPath = resolve(home, 'package.json')
  const version = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, 'utf8')).version : undefined
  const commit = version ? run('git', ['rev-parse', 'HEAD'], { cwd: home }) : undefined
  return { version, commit }
}

/**
 * 按 Runtime Lock 安装 DSH 到 home：检出锁定提交、安装依赖、构建并核验。
 * 完成后在 .git 内写标记；没有标记的目录视为上次中断，删除重装。
 */
function installDsh(target, home) {
  const marker = resolve(home, '.git', 'dsh-work-installed')
  if (existsSync(marker) && !dshMismatch(inspectDsh(home), target)) return true
  if (!run('git', ['--version'])) {
    report('fail', `DSH ${target.version}：需要 git 才能自动安装`)
    return false
  }
  const free = statfsSync(root)
  if (free.bavail * free.bsize < 3 * 1024 ** 3) {
    report('fail', `DSH ${target.version}：磁盘剩余 ${formatGiB(free.bavail * free.bsize)}`, '安装占用约 2 GiB，需至少 3 GiB 可用')
    return false
  }
  const url = env.DSH_GIT_URL || DSH_GIT_URL
  report('fix', `下载 DSH ${target.version}`, `${url} → ${home}`)
  rmSync(home, { recursive: true, force: true })
  mkdirSync(home, { recursive: true })
  const buildEnv = dshBuildEnv(process.env, root)
  const step = (command, args) => spawnSync(command, args, { cwd: home, stdio: 'inherit', env: buildEnv }).status === 0
  const fetched = step('git', ['init', '-q'])
    && step('git', ['remote', 'add', 'origin', url])
    // 只取锁定提交；镜像不支持按提交获取时退回完整获取。
    && (step('git', ['fetch', '--depth', '1', 'origin', target.commit]) || step('git', ['fetch', 'origin']))
    && step('git', ['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', target.commit])
  if (!fetched) {
    report('fail', `DSH ${target.version}：下载失败`, '网络不通时在 .env 设置 DSH_GIT_URL 为镜像地址，或设置 DSH_RUNTIME_HOME 指向已有安装')
    return false
  }
  report('fix', `构建 DSH ${target.version}`, '安装依赖与构建需要几分钟')
  if (!step('pnpm', ['install', '--frozen-lockfile']) || !step('pnpm', ['run', 'build'])) {
    report('fail', `DSH ${target.version}：构建失败`, `查看上方输出；重新运行 pnpm dev:setup 会重新安装 ${home}`)
    return false
  }
  const mismatch = dshMismatch(inspectDsh(home), target)
  if (mismatch) {
    report('fail', `DSH ${target.version}：安装后核验失败（${mismatch}）`, home)
    return false
  }
  writeFileSync(marker, `${target.version} ${target.commit}\n`)
  return true
}

// 升级后 .dsh/ 下的旧版本保留以便回退，每个约 2 GiB：列出来，由用户决定何时删除。
if (target) {
  const managedRoot = resolve(root, '.dsh')
  const inUse = env.DSH_RUNTIME_HOME === undefined ? undefined : resolve(root, 'server', env.DSH_RUNTIME_HOME)
  const stale = existsSync(managedRoot)
    ? readdirSync(managedRoot).filter(name => name !== target.version && resolve(managedRoot, name) !== inUse)
    : []
  if (stale.length > 0) report('info', `.dsh/ 下保留旧版本 ${stale.join('、')}`, `确认不再回退后可删除，例如 rm -rf .dsh/${stale[0]}`)
}

// 5. 执行镜像
const image = env.DSH_WORK_EXECUTION_IMAGE
if (image && docker) {
  let present = Boolean(run('docker', ['image', 'inspect', '--format', '{{.Id}}', image]))
  if (!present && !checkOnly) {
    report('fix', '拉取执行镜像', image)
    present = runInherited('docker', ['pull', image])
  }
  if (present) report('ok', '执行镜像已在本机')
  else report('fail', '执行镜像不在本机', checkOnly ? `docker pull ${image}` : '')
}

console.log('')
if (failures.length > 0) {
  console.log(`${failures.length} 项未通过。处理后重新运行 pnpm ${checkOnly ? 'dev:doctor' : 'dev:setup'}。`)
  process.exitCode = 1
} else if (!noNext) {
  console.log('pnpm dev:all')
  console.log('  员工端 http://localhost:4174/workbench')
  console.log('  管理端 http://localhost:4180/overview')
  console.log('  后端   http://localhost:4190/health')
}
