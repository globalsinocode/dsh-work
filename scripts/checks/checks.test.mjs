import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { verify } from '../verify.mjs'
import { workflowCommands } from './context.mjs'

const projectRoot = resolve(import.meta.dirname, '../..')
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-work-checks-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const path of [
    'AGENTS.md', 'README.md', 'package.json', '.env.example', '.github/workflows/ci.yml', 'docs',
    'server/package.json', 'server/config', 'server/src', 'server/migrations',
    'deploy/runtime.env.example', 'deploy/execution-image', '.github/workflows/execution-image.yml', 'scripts/deploy/preflight.sh',
    // 发布计划文档会链接到启动等待相关的部署脚本与配置，夹具必须提供这些路径。
    'deploy/compose.yaml', 'deploy/nginx/default.conf.template',
    'scripts/deploy/release.sh', 'scripts/deploy/release-wait.mjs',
    'scripts/release/build-release.sh', 'scripts/acceptance/c-tier-p2.mjs', 'scripts/runtime/probe.ts', 'scripts/runtime/run-timings.ts',
    'scripts/checks/contracts.mjs', 'scripts/testing/p0-smoke-server.ts',
    'scripts/knowledge/reranker/README.md',
    'apps/workbench-web/vitest.config.ts', 'apps/admin-web/vitest.config.ts', 'playwright.config.ts',
    'e2e/mvp-smoke.spec.ts', 'e2e/TEST-CATALOG.md', 'e2e/catalog', 'e2e/automation-smoke.spec.ts',
    'e2e/automation.integration.spec.ts', 'e2e/personal-integration/task-result.spec.ts',
    // 文档会链接到员工端与共享包的具体文件，
    // 夹具必须提供这些路径，否则 project 检查会把真实存在的链接报成悬空。
    'apps/workbench-web/src/stores/content.ts', 'apps/workbench-web/src/stores/tasks.ts',
    'apps/admin-web/src/views/AdminAssistantView.vue', 'apps/admin-web/src/stores/admin-assistant.ts',
    'apps/admin-web/src/components/SkillInstallationPanel.vue', 'apps/admin-web/src/components/SkillPackagePreview.vue',
    'apps/admin-web/src/types/domain.ts',
    'apps/workbench-web/src/views/WorkspaceDetailView.vue',
    'apps/workbench-web/src/views/ConversationView.vue',
    'apps/workbench-web/src/components/WorkspaceInfoPanel.vue', 'packages/ui-core/src/styles/tokens.css',
    // 架构与性能审核报告链接的前端、共享包与检查脚本。
    'apps/workbench-web/src/main.ts', 'apps/workbench-web/vite.config.ts', 'apps/workbench-web/src/api/client.ts',
    'apps/workbench-web/src/types/domain.ts', 'apps/workbench-web/src/components/ProjectTaskPanel.vue',
    'apps/workbench-web/src/components/collab/CollabAgentChat.vue', 'apps/workbench-web/src/components/collab/CollabGroupTimeline.vue',
    'apps/workbench-web/src/components/conversation/RunMessageList.vue',
    'apps/admin-web/src/main.ts', 'apps/admin-web/vite.config.ts', 'apps/admin-web/src/api/client.ts',
    'apps/admin-web/src/stores/content.ts',
    'apps/admin-web/src/views/CapabilityManagementView.vue', 'apps/admin-web/scripts/validate-ui-contract.mjs',
    'packages/ui-core/src/components/AssistantMessageContent.vue',
    'scripts/check-architecture.mjs', 'scripts/checks/project.mjs', 'scripts/checks/server-dependencies.mjs',
  ]) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    cpSync(join(projectRoot, path), join(root, path), { recursive: true })
  }
  return root
}
function editJson(root, path, edit) {
  const value = JSON.parse(readFileSync(join(root, path), 'utf8'))
  edit(value)
  writeFileSync(join(root, path), JSON.stringify(value))
}
const failures = (root, group) => verify(root, [group])[0].failures.join('\n')

test('current project passes every static group', () => {
  assert.deepEqual(verify(projectRoot).flatMap(result => result.failures), [])
})

test('missing or malformed contracts report failures instead of passing', t => {
  const root = fixture(t)
  rmSync(join(root, 'docs/development/run-event.schema.json'))
  writeFileSync(join(root, 'docs/development/runtime-manifest.schema.json'), '{')
  assert.match(failures(root, 'contracts'), /run-event.schema.json 无法读取/)
  assert.match(failures(root, 'contracts'), /runtime-manifest.schema.json 不是有效 JSON/)
})

test('runtime checks reject version drift and production compatibility', t => {
  const root = fixture(t)
  editJson(root, 'server/config/dsh/runtime-lock.json', lock => { lock.commit = 'changed'; lock.compatibility.broken = null })
  appendFileSync(join(root, 'deploy/runtime.env.example'), '\nDSH_RUNTIME_COMPATIBILITY=legacy\n')
  assert.match(failures(root, 'runtime'), /完整 Commit SHA/)
  assert.match(failures(root, 'runtime'), /生产 DSH Commit 与 Lock 不一致/)
  assert.match(failures(root, 'runtime'), /生产模板不得启用开发兼容模式/)
})

test('runtime checks reject unpinned execution image inputs', t => {
  const root = fixture(t)
  const dockerfile = join(root, 'deploy/execution-image/Dockerfile')
  writeFileSync(dockerfile, readFileSync(dockerfile, 'utf8')
    .replace(/^FROM (\S+)@sha256:\S+/m, 'FROM $1')
    .replace(/^ARG DEBIAN_SNAPSHOT=.*$/m, 'ARG DEBIAN_SNAPSHOT=latest')
    .replace('--require-hashes ', ''))
  appendFileSync(join(root, 'deploy/execution-image/requirements.lock'), '\nrequests>=2\n')
  appendFileSync(join(root, 'deploy/execution-image/requirements.in'), 'matplotlib\n')
  const workflow = join(root, '.github/workflows/execution-image.yml')
  writeFileSync(workflow, readFileSync(workflow, 'utf8').replace(/actions\/attest@\S+/, 'actions/attest@v4'))
  const result = failures(root, 'runtime')
  assert.match(result, /基础镜像必须按摘要锁定/)
  assert.match(result, /固定 Debian 快照时间/)
  assert.match(result, /校验哈希且只用 wheel/)
  assert.match(result, /依赖必须固定版本：requests>=2/)
  assert.match(result, /未包含 matplotlib/)
  assert.match(result, /Action 必须固定带版本注释的 Commit SHA：actions\/attest@v4/)
})

test('runtime checks require the locked version to match a version named in requirements.in', t => {
  const root = fixture(t)
  const requirements = join(root, 'deploy/execution-image/requirements.in')
  const pinned = /^onnxruntime==(\S+)$/m
  assert.match(readFileSync(requirements, 'utf8'), pinned)
  assert.doesNotMatch(failures(root, 'runtime'), /requirements\.lock/)
  writeFileSync(requirements, readFileSync(requirements, 'utf8').replace(pinned, 'onnxruntime==0.0.1'))
  assert.match(failures(root, 'runtime'), /未包含 onnxruntime==0\.0\.1/)
})

test('runtime checks reject a release bundle that leaves out runtime config', t => {
  const root = fixture(t)
  const build = join(root, 'scripts/release/build-release.sh')
  writeFileSync(build, readFileSync(build, 'utf8').split('\n').filter(line => !line.includes('dsh-work-remote-subprocess.js')).join('\n'))
  assert.match(failures(root, 'runtime'), /发布包未复制运行时配置 server\/config\/dsh\/dsh-work-remote-subprocess\.js/)
  assert.doesNotMatch(failures(root, 'runtime'), /dsh-work-remote-subprocess\.test\.js/, 'tests do not ship')
})

test('project checks reject dangling docs and tests disconnected from CI', t => {
  const root = fixture(t)
  assert.equal(failures(root, 'project'), '')
  appendFileSync(join(root, 'README.md'), '\n[missing](docs/deleted.md)\n')
  editJson(root, 'package.json', pkg => { pkg.scripts['ci:unit'] = pkg.scripts['ci:unit'].replace('pnpm test:unit && ', '') })
  const workflow = join(root, '.github/workflows/ci.yml')
  writeFileSync(workflow, readFileSync(workflow, 'utf8')
    .replace('run: pnpm test:integration', 'run: echo skipped')
    .replace('run: pnpm test:e2e:p1', 'run: echo skipped')
    .replace(/actions\/upload-artifact@[0-9a-f]{40}/, 'actions/upload-artifact@v7'))
  assert.match(failures(root, 'project'), /文档链接不存在：docs\/deleted.md/)
  assert.match(failures(root, 'project'), /test:unit 未接入 ci:check/)
  assert.match(failures(root, 'project'), /test:integration 未接入 GitHub CI/)
  assert.match(failures(root, 'project'), /test:e2e:p1 未接入 GitHub CI/)
  assert.match(failures(root, 'project'), /test:e2e:all 未接入 GitHub CI/)
  assert.match(failures(root, 'project'), /test:e2e:p1:workbench 未接入 GitHub CI/)
  assert.match(failures(root, 'project'), /CI 的 actions\/upload-artifact 必须固定带版本注释的 Commit SHA/)
})

test('project checks reject browser suite commands that name a missing Playwright project', t => {
  const root = fixture(t)
  editJson(root, 'package.json', pkg => { pkg.scripts['test:e2e:mcp-admin'] = 'playwright test --project=no-such-suite' })
  assert.match(failures(root, 'project'), /test:e2e:mcp-admin 引用的浏览器套件 no-such-suite 不在 playwright\.config\.ts 中/)
})

test('project checks reject duplicate migration numbers and database tests outside the integration job', t => {
  const root = fixture(t)
  writeFileSync(join(root, 'server/migrations/0001_duplicate_number.sql'), 'select 1;\n')
  writeFileSync(join(root, 'server/migrations/0999_undocumented_table.sql'), 'create table undocumented_table (id text);\ncreate table dropped_table (id text);\ndrop table dropped_table;\n')
  writeFileSync(join(root, 'server/src/http/misnamed.test.ts'), 'await createThrowawayDatabase()\n')
  writeFileSync(join(root, 'server/src/http/plain.test.ts'), 'export {}\n')
  assert.match(failures(root, 'project'), /迁移编号重复：0001_duplicate_number\.sql 与 0001_m2_platform\.sql/)
  assert.match(failures(root, 'project'), /server\/src\/http\/misnamed\.test\.ts 使用测试数据库，必须命名为 \*\.integration\.test\.ts/)
  assert.doesNotMatch(failures(root, 'project'), /plain\.test\.ts/)
  assert.match(failures(root, 'project'), /data-model\.md 未说明数据表 undocumented_table/)
  assert.doesNotMatch(failures(root, 'project'), /dropped_table/)
})

test('security checks reject external authorization calls and plaintext secret columns', t => {
  const root = fixture(t)
  appendFileSync(join(root, 'server/src/modules/identity/types.ts'), "\nexport const leaked = 'dsh_work.agent.read'\n")
  appendFileSync(join(root, 'server/migrations/0001_m2_platform.sql'), '\nALTER TABLE x ADD API_KEY TEXT;\n')
  assert.match(failures(root, 'security'), /不应包含 dsh_work\./)
  assert.match(failures(root, 'security'), /不得包含明文凭据列/)
  appendFileSync(join(root, 'server/src/modules/tool/postgres-tool-connector-service.ts'), "\nthrow Object.assign(new Error('x'), { status: 409, code: 'y' })\n")
  assert.match(failures(root, 'security'), /postgres-tool-connector-service\.ts 不得用 Object\.assign 拼装 HTTP 状态/)
})

test('CI command discovery handles run blocks and ignores step names and comments', () => {
  assert.deepEqual(workflowCommands(`
      - name: Set up pnpm and Node.js
        run: |
          # pnpm nonexistent
          pnpm verify
          pnpm run test:scripts
      - name: End
        run: pnpm test:e2e
  `), ['verify', 'test:scripts', 'test:e2e'])
})

test('verify CLI accepts a selected group and rejects typos', () => {
  const cli = join(projectRoot, 'scripts/verify.mjs')
  const selected = spawnSync(process.execPath, [cli, 'contracts'], { cwd: tmpdir(), encoding: 'utf8' })
  assert.equal(selected.status, 0, selected.stderr)
  assert.match(selected.stdout, /contracts 静态检查通过/)
  assert.doesNotMatch(selected.stdout, /runtime/)
  const invalid = spawnSync(process.execPath, [cli, 'contract'], { encoding: 'utf8' })
  assert.equal(invalid.status, 2)
})
