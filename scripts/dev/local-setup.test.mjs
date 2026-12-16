import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import {
  DEV_DATABASE, devProjectName, diskLow, dshBuildEnv, dshMismatch, isDevDatabase, locateDsh, majorAtLeast, managedDshHome,
  nodeVersionSupported, parseEnv, pendingMigrations, prepareEnv, reviewEnv, runtimeTarget, setEnvValue, shouldInstallDsh,
} from './local-setup.mjs'

const root = resolve(import.meta.dirname, '../..')
const template = readFileSync(resolve(root, '.env.example'), 'utf8')
const lock = JSON.parse(readFileSync(resolve(root, 'server/config/dsh/runtime-lock.json'), 'utf8'))
const secrets = { databasePassword: 'dbpass', sessionSecret: 's'.repeat(64), credentialMasterKey: 'k'.repeat(44) }

test('parseEnv 与 node --env-file 读到的值一致', () => {
  assert.deepEqual(
    parseEnv('# A=1\nB=2\nC="x y"\nD=3 # note\nexport E=5\nF="x y" # note\nG=abc#def\n'),
    { B: '2', C: 'x y', D: '3', E: '5', F: 'x y', G: 'abc' },
  )
})

test('开发 compose 项目名按代码目录区分', () => {
  assert.match(devProjectName('/a/dsh-work'), /^dsh-work-dev-[0-9a-f]{8}$/)
  assert.notEqual(devProjectName('/a/dsh-work'), devProjectName('/b/dsh-work'))
  assert.equal(devProjectName('/a/dsh-work'), devProjectName('/a/dsh-work'))
})

test('setEnvValue 替换注释行，找不到时追加', () => {
  assert.equal(setEnvValue('# A=old\nB=1\n', 'A', 'new'), 'A=new\nB=1\n')
  assert.equal(setEnvValue('A_ID=v1\n', 'A', 'x'), 'A_ID=v1\nA=x\n')
  // 已有生效行时改最后一行（与 node --env-file 取值一致），不动注释示例。
  assert.equal(setEnvValue('# A=/example\nB=1\nA=/old\n', 'A', '/new'), '# A=/example\nB=1\nA=/new\n')
  assert.equal(setEnvValue('A=1\nA=2\n', 'A', '3'), 'A=1\nA=3\n')
  assert.equal(parseEnv(setEnvValue('# A=/example\nA=/old\n', 'A', '/new')).A, '/new')
  assert.equal(setEnvValue('B=1', 'A', '$&'), 'B=1\nA=$&\n')
})

test('没有 .env 时从模板生成可启动的配置', () => {
  const { text, created } = prepareEnv(template, null, lock, secrets)
  const values = parseEnv(text)
  assert.equal(created, true)
  assert.equal(values.DSH_WORK_DATABASE_URL, `postgres://dsh_work:dbpass@127.0.0.1:${DEV_DATABASE.port}/dsh_work`)
  assert.equal(values.DSH_WORK_TEST_DATABASE_URL, `postgres://dsh_work:dbpass@127.0.0.1:${DEV_DATABASE.port}/postgres`)
  assert.equal(values.DSH_WORK_SESSION_SECRET, secrets.sessionSecret)
  assert.equal(values.DSH_CREDENTIAL_MASTER_KEY, secrets.credentialMasterKey)
  assert.equal(values.DSH_CREDENTIAL_MASTER_KEY_ID, 'v1')
  assert.equal(values.DSH_RUNTIME_COMPATIBILITY, undefined)
  assert.equal(runtimeTarget(lock, values).version, lock.version)
  assert.equal(values.DSH_EXPECTED_VERSION, lock.version)
  assert.equal(values.DSH_EXPECTED_COMMIT, lock.commit)
  assert.deepEqual(reviewEnv(values), { errors: [], warnings: [] })
  assert.equal(values.DSH_WORK_DEV_POSTGRES, 'compose')
  assert.equal(isDevDatabase(values), true)
})

test('已有 .env 只追加缺失的密钥，不改已有值', () => {
  const existing = 'DSH_WORK_DATABASE_URL=postgres://u:p@db:5432/x\nDSH_WORK_SESSION_SECRET=keep-this-secret-value-of-32-chars!!\n'
  const result = prepareEnv(template, existing, lock, secrets)
  assert.ok(result.text.startsWith(existing))
  assert.deepEqual(result.added, ['DSH_CREDENTIAL_MASTER_KEY'])
  const values = parseEnv(result.text)
  assert.equal(values.DSH_WORK_SESSION_SECRET, 'keep-this-secret-value-of-32-chars!!')
  assert.equal(values.DSH_CREDENTIAL_MASTER_KEY_ID, 'v1')
  const again = prepareEnv(template, result.text, lock, secrets)
  assert.equal(again.text, result.text)
  assert.deepEqual(again.added, [])
})

test('reviewEnv 区分拒绝启动与警告', () => {
  const { errors, warnings } = reviewEnv({ DSH_WORK_SESSION_SECRET: 'replace-with-at-least-32-random-characters', DSH_WORK_AUTH_MODE: 'prototype', DSH_WORK_ADMIN_BOOTSTRAP_ENABLED: 'false' })
  assert.ok(errors.includes('缺少 DSH_WORK_DATABASE_URL'))
  assert.ok(errors.includes('DSH_WORK_SESSION_SECRET 仍是占位值'))
  assert.ok(errors.includes('删除 DSH_WORK_AUTH_MODE=prototype'))
  assert.ok(warnings.some(warning => warning.includes('DSH_WORK_ADMIN_BOOTSTRAP_ENABLED')))
  assert.ok(reviewEnv({ DSH_WORK_SESSION_SECRET: 'short' }).errors.includes('DSH_WORK_SESSION_SECRET 少于 32 个字符'))
})

test('模板不再包含已移除的变量或开发电脑路径', () => {
  assert.doesNotMatch(template, /DSH_WORK_ADMIN_BOOTSTRAP_ENABLED/)
  assert.doesNotMatch(template, /^[^#]*\/Users\//m)
})

test('版本、Runtime 目标、磁盘与迁移判断', () => {
  assert.equal(nodeVersionSupported('22.18.0'), false)
  assert.equal(nodeVersionSupported('22.19.0'), true)
  assert.equal(nodeVersionSupported('23.9.0'), false)
  assert.equal(nodeVersionSupported('v24.0.0'), true)
  assert.equal(majorAtLeast('26.1.4', 26), true)
  assert.equal(majorAtLeast('25.0.0', 26), false)
  assert.equal(runtimeTarget(lock, {}).version, lock.version)
  const [mode, target] = Object.entries(lock.compatibility)[0]
  assert.equal(runtimeTarget(lock, { DSH_RUNTIME_COMPATIBILITY: mode }).commit, target.commit)
  assert.throws(() => runtimeTarget(lock, { DSH_RUNTIME_COMPATIBILITY: 'missing' }))
  const gib = 1024 ** 3
  assert.equal(diskLow(15 * gib, 228 * gib), true)
  assert.equal(diskLow(30 * gib, 228 * gib), false)
  assert.equal(diskLow(9 * gib, 50 * gib), true)
  assert.deepEqual(pendingMigrations(['0002_b.sql', '0001_a.sql', 'README.md', '0003_c.sql'], ['0001_a.sql']), ['0002_b.sql', '0003_c.sql'])
  assert.equal(isDevDatabase({ DSH_WORK_DATABASE_URL: 'postgres://u:p@127.0.0.1:15433/x' }), false)
  assert.equal(isDevDatabase({ DSH_WORK_DEV_POSTGRES: 'compose', DSH_WORK_DATABASE_URL: 'postgres://u:p@db.internal:5432/x' }), false)
})

test('locateDsh 与服务端一致：命令优先，显式路径按 server/ 解析，缺省为仓库旁的 checkout', () => {
  assert.deepEqual(locateDsh('/r/dsh-work', { DSH_RUNTIME_COMMAND: '/opt/dsh', DSH_RUNTIME_HOME: '/x' }), { command: '/opt/dsh' })
  assert.deepEqual(locateDsh('/r/dsh-work', { DSH_RUNTIME_HOME: '../dsh' }), { home: '/r/dsh-work/dsh', configured: true })
  assert.deepEqual(locateDsh('/r/dsh-work', { DSH_REPOSITORY: '/abs/dsh' }), { home: '/abs/dsh', configured: true })
  assert.deepEqual(locateDsh('/r/dsh-work', {}), { home: '/r/deepseek-harness', configured: false })
  assert.deepEqual(locateDsh('/r/dsh-work', { DSH_RUNTIME_HOME: '' }), { home: '/r/dsh-work/server', configured: true })
  assert.equal(managedDshHome('/r/dsh-work', '0.1.2-rc.1'), '/r/dsh-work/.dsh/0.1.2-rc.1')
})

test('dshMismatch 依次检查是否存在、版本、提交', () => {
  const target = { version: '1.0.0', commit: 'abc' }
  assert.equal(dshMismatch({}, target), 'missing')
  assert.equal(dshMismatch({ version: '0.9.0', commit: 'abc' }, target), 'version')
  assert.equal(dshMismatch({ version: '1.0.0', commit: 'def' }, target), 'commit')
  assert.equal(dshMismatch({ version: '1.0.0', commit: 'abc' }, target), undefined)
})

test('shouldInstallDsh：已核验通过不装；未配置或缺失时装；不覆盖用户自己配置的其他 checkout', () => {
  const r = '/r/dsh-work'
  const unconfigured = { home: '/r/deepseek-harness', configured: false }
  const own = { home: '/opt/dsh', configured: true }
  const managedOld = { home: '/r/dsh-work/.dsh/0.1.1', configured: true }
  assert.equal(shouldInstallDsh(r, unconfigured, undefined), false)
  assert.equal(shouldInstallDsh(r, unconfigured, 'missing'), true)
  assert.equal(shouldInstallDsh(r, unconfigured, 'version'), true)
  assert.equal(shouldInstallDsh(r, own, 'missing'), true)
  assert.equal(shouldInstallDsh(r, own, 'version'), false)
  assert.equal(shouldInstallDsh(r, own, 'commit'), false)
  assert.equal(shouldInstallDsh(r, managedOld, 'version'), true)
  assert.equal(shouldInstallDsh(r, { home: '/r/dsh-work/.dsh-other/x', configured: true }, 'version'), false)
  assert.equal(shouldInstallDsh(r, { command: '/opt/dsh' }, 'missing'), false)
})

test('dshBuildEnv 去掉 pnpm 传入的变量与本仓库的 node_modules/.bin，保留镜像源与代理', () => {
  const env = dshBuildEnv({
    PATH: '/r/dsh-work/node_modules/.bin:/r/dsh-work/scripts/node_modules/.bin:/usr/bin:/r/other/node_modules/.bin',
    npm_config_frozen_lockfile: 'true',
    npm_package_name: 'dsh-work',
    PNPM_SCRIPT_SRC_DIR: '/r/dsh-work',
    npm_config_registry: 'https://registry.npmmirror.com/',
    'npm_config_@scope:registry': 'https://npm.example.com/',
    npm_config_https_proxy: 'http://proxy:8080',
    HOME: '/home/u',
  }, '/r/dsh-work')
  assert.deepEqual(env, {
    PATH: '/usr/bin:/r/other/node_modules/.bin',
    npm_config_registry: 'https://registry.npmmirror.com/',
    'npm_config_@scope:registry': 'https://npm.example.com/',
    npm_config_https_proxy: 'http://proxy:8080',
    HOME: '/home/u',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  })
})
