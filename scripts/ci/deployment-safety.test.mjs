import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const releasePath = join(projectRoot, 'scripts/deploy/release.sh')
const releaseWaitPath = join(projectRoot, 'scripts/deploy/release-wait.mjs')
const restorePath = join(projectRoot, 'scripts/deploy/restore.sh')
const backupPath = join(projectRoot, 'scripts/deploy/backup.sh')
const buildPath = join(projectRoot, 'scripts/release/build-release.sh')
const preflightPath = join(projectRoot, 'scripts/deploy/preflight.sh')
const composePath = join(projectRoot, 'deploy/compose.yaml')
const nginxTemplatePath = join(projectRoot, 'deploy/nginx/default.conf.template')
const endpointRendererPath = join(projectRoot, 'scripts/deploy/render-endpoint-compose.mjs')
const endpointConfiguratorPath = join(projectRoot, 'scripts/deploy/configure-macmini-endpoints.mjs')
const endpointWrapperPath = join(projectRoot, 'scripts/deploy/render-endpoint-compose.sh')
const releaseWorkflowPath = join(projectRoot, '.github/workflows/release.yml')

const [release, releaseWait, restore, backup, build, preflight, compose, nginxTemplate, endpointWrapper, releaseWorkflow] = await Promise.all([
  readFile(releasePath, 'utf8'),
  readFile(releaseWaitPath, 'utf8'),
  readFile(restorePath, 'utf8'),
  readFile(backupPath, 'utf8'),
  readFile(buildPath, 'utf8'),
  readFile(preflightPath, 'utf8'),
  readFile(composePath, 'utf8'),
  readFile(nginxTemplatePath, 'utf8'),
  readFile(endpointWrapperPath, 'utf8'),
  readFile(releaseWorkflowPath, 'utf8'),
])

const upgradeStart = release.indexOf('if [[ -n "${old_release}" && -d "${old_release}" ]]; then\n  # Rolling back')
const upgradeEnd = release.indexOf('\nnode_bin=', upgradeStart)
assert.notEqual(upgradeStart, -1, 'release upgrade block is missing')
assert.notEqual(upgradeEnd, -1, 'release upgrade block is incomplete')
const upgradeBlock = release.slice(upgradeStart, upgradeEnd)
assertOrder(upgradeBlock, 'drain_runtime "${service_target}"', 'if ! stop_launchd_job')
assertOrder(upgradeBlock, '/scripts/deploy/backup.sh', 'mark_attempted')
assertOrder(upgradeBlock, 'mark_attempted', 'run_compose "${compose_file}" up -d --wait postgres')

assertOrder(release, 'tar -xzf "${archive}"', 'if [[ -d "${release_dir}" ]]')
assert.match(release, /mv "\$\{release_dir\}" "\$\{stale_release\}"/)
assert.doesNotMatch(release, /if \[\[ ! -d "\$\{release_dir\}" \]\]; then\s+tar -xzf/)

const restoreOperationStart = restore.lastIndexOf('maintenance_started=true\ntrap cleanup EXIT')
assert.notEqual(restoreOperationStart, -1, 'restore maintenance block is missing')
const restoreOperation = restore.slice(restoreOperationStart)
assertOrder(restoreOperation, 'maintenance_started=true\ntrap cleanup EXIT', 'run_compose stop web')
assertOrder(restoreOperation, 'destructive_started=true', 'dropdb --if-exists --force')
assert.match(restore, /restore failed after database replacement began; services remain stopped/)

assert.doesNotMatch(build, /cp -R "\$\{project_root\}\/deploy\/\."/)
assert.match(build, /refusing to build beside sensitive deployment material/)
assert.match(build, /deploy\/runtime\.env\.example/)
assert.match(build, /acp-managed-credentials\.legacy\.cordis\.yml/)
assert.match(build, /audit-release\.mjs/)
assert.match(build, /release-integrity\.mjs/)
assertOrder(release, 'gh attestation verify "${archive}"', 'audit-release.mjs')
assertOrder(release, 'audit-release.mjs', 'if [[ -d "${release_dir}" ]]')
assert.match(release, /activated release integrity check passed/)
for (const check of [
  'Static checks and build',
  'Unit tests',
  'PostgreSQL integration tests (1/2)',
  'PostgreSQL integration tests (2/2)',
  'Browser tests (p0 1/2)',
  'Browser tests (p0 2/2)',
  'Browser tests (p1 workbench)',
  'Browser tests (p1 admin)',
]) {
  assert.ok(releaseWorkflow.includes(`"${check}"`), `release workflow does not require exact CI check: ${check}`)
}
assert.doesNotMatch(releaseWorkflow, /startsWith\(\$name \+ " \("\)/, 'release workflow must not accept an incomplete check prefix')

assert.match(preflight, /git -C "\$\{runtime_home\}" rev-parse --is-inside-work-tree/)
assert.doesNotMatch(preflight, /-d "\$\{runtime_home\}\/\.git"/)
assert.match(preflight, /offline CA private keys must never be stored on the Mac mini/)
// Execution isolation plan 4.9: the required execution image is pinned and already pulled before a deploy.
assert.match(preflight, /\^\(\[A-Za-z0-9\.\/:_-\]\+@\)\?sha256:\[a-f0-9\]\{64\}\$/)
assert.match(preflight, /docker image inspect "\$\{execution_image\}"/)
assert.doesNotMatch(preflight, /^\s*docker pull/m, 'preflight never pulls; the operator pulls by digest')
assert.match(preflight, /"\$\{candidate_endpoint_compose\}" "\$\{runtime_env\}"/)
assert.match(endpointWrapper, /runtime_env=\$\{4:-"\$\{deploy_root\}\/runtime\.env"\}/)
assert.match(backup, /DSH_WORK_OFF_HOST_BACKUP_DIRECTORY/)
assert.match(backup, /storage_class": "off-host"/)
assert.match(backup, /shasum -a 256 -c/)
assert.match(backup, /off-host backup filesystem changed while the backup was being written/)

// Startup wait budget: release.sh must delegate to release-wait.mjs (its budget covers the DSH
// and execution-container startup probes), the web healthcheck must stay a Nginx-only liveness
// probe, and the bundle must ship the helper.
assert.match(release, /release-wait\.mjs/)
assert.match(release, /release readiness check passed/)
assert.doesNotMatch(release, /for _attempt in \{1\.\.90\}/)
assert.doesNotMatch(release, /for _attempt in \{1\.\.30\}/)
assert.match(releaseWait, /RELEASE_HEALTH_BUDGET_SECONDS = 1500/)
assert.match(releaseWait, /health\/ready/)
assert.match(releaseWait, /executionContainer/)
assert.match(compose, /\/nginx-health/)
assert.doesNotMatch(compose, /\/health\/live/)
assert.match(nginxTemplate, /location = \/nginx-health/)
assert.match(build, /release-wait\.mjs/)
{
  // A tab opened before an upgrade lazy-loads chunks of the previous release. Those must 404 so the
  // page reloads, instead of falling back to index.html with 200 ("Failed to fetch dynamically imported module").
  const nginx = await readFile(join(projectRoot, 'deploy/nginx/default.conf.template'), 'utf8')
  const portalBlocks = nginx.split(/\nserver \{/).filter(block => /\n {2}root \/srv\/(workbench|admin);/.test(block))
  assert.equal(portalBlocks.length, 2, 'both portal server blocks must be present')
  for (const block of portalBlocks) {
    assert.match(block, /\n {2}location \/assets\/ \{\n {4}gzip on;\n {4}try_files \$uri =404;\n {2}\}\n/, 'missing hashed assets must return 404, not the SPA entry page')
    assert.match(block, /\n {2}location \/ \{\n {4}gzip on;\n {4}try_files \$uri \$uri\/ \/index\.html;\n {2}\}\n/, 'client routes still fall back to index.html')
    assert.doesNotMatch(block, /\n {4,}add_header /, 'add_header inside a location drops the server-level security headers')
    assert.equal(block.match(/gzip on;/g)?.length, 2, 'only static files are compressed, never proxied responses')
  }
}

{
  // The OAuth callback address carries a one-time authorization code: keep it out of the access log,
  // both as the request itself and as the Referer of the files that page loads.
  const nginx = await readFile(join(projectRoot, 'deploy/nginx/default.conf.template'), 'utf8')
  const workbench = nginx.split(/\nserver \{/).find(block => block.includes('\n  root /srv/workbench;'))
  assert.match(nginx, /map \$request_uri \$dsh_work_access_log \{\n {2}default 1;\n {2}~\^\/oauth\/mcp\/callback\\\? 0;\n\}/)
  assert.match(nginx, /map \$request_uri \$dsh_work_referrer_policy \{\n {2}default "same-origin";\n {2}~\^\/oauth\/mcp\/callback\\\? "strict-origin";\n\}/)
  assert.match(workbench, /\n {2}access_log \/var\/log\/nginx\/access\.log main if=\$dsh_work_access_log;\n/)
  assert.match(workbench, /\n {2}add_header Referrer-Policy \$dsh_work_referrer_policy always;\n/)
}

for (const [script, version] of [[buildPath, '0.1.0'], [releasePath, '2026.9.7-01']]) {
  const result = spawnSync('bash', [script, version], { encoding: 'utf8' })
  assert.notEqual(result.status, 0, `${script} accepted non-stable version ${version}`)
  assert.match(result.stderr, /invalid stable release version/)
}

const fixtureRoot = await mkdtemp(join(tmpdir(), 'dsh-work-deployment-safety.'))
try {
  await verifyDestructiveRestoreFailsClosed(join(fixtureRoot, 'restore'))
  await verifySameFilesystemBackupIsRejected(join(fixtureRoot, 'backup'))
  await verifyBackupWaitsForServerExit(join(fixtureRoot, 'backup-wait'))
  await verifySensitiveBuildInputIsRejected(join(fixtureRoot, 'build'), build)
  await verifyEndpointRenderer(join(fixtureRoot, 'endpoints'))
  await verifyEndpointConfigurator(join(fixtureRoot, 'endpoint-config'))
  await verifyEndpointRestartFailure(join(fixtureRoot, 'endpoint-restart'))
  await verifyNativeCertificateIssuance(join(fixtureRoot, 'certificates'))
  await verifyLaunchdReinstallWaitsForUnload(join(fixtureRoot, 'launchd'))
  await verifyReleaseWaitsForRunningTasks(join(fixtureRoot, 'drain'), upgradeBlock)
  for (const app of ['admin-web', 'workbench-web']) {
    const vite = await readFile(join(projectRoot, 'apps', app, 'vite.config.ts'), 'utf8')
    assert.doesNotMatch(vite, /changeOrigin: true/, 'development proxy must preserve the portal Host')
    assert.equal(vite.match(/changeOrigin: false/g)?.length, 2)
  }
  await verifyPortalCacheHeaders()
} finally {
  await rm(fixtureRoot, { recursive: true, force: true })
}

async function verifyPortalCacheHeaders() {
  // After an upgrade browsers must fetch the new index.html instead of reusing the previous
  // release's entry page through heuristic caching; hashed assets may be cached for a long time.
  const nginx = await readFile(join(projectRoot, 'deploy/nginx/default.conf.template'), 'utf8')
  const map = nginx.match(/map \$uri \$dsh_work_static_cache_control \{([^}]*)\}/)
  assert.ok(map, 'nginx template must map $uri to a Cache-Control value')
  assert.match(map[1], /default "";/, 'proxied responses must keep the server-provided Cache-Control')
  assert.match(map[1], /\/index\.html "no-cache";/, 'the SPA entry page must be revalidated on every load')
  assert.match(map[1], /~\^\/assets\/ "public, max-age=31536000, immutable";/)
  const portals = nginx.split(/\nserver \{/).filter(block => /\n {2}root \/srv\/(workbench|admin);/.test(block))
  assert.equal(portals.length, 2, 'both portal server blocks must be present')
  for (const portal of portals) {
    // Server level only: an add_header inside a location would drop the inherited security headers.
    assert.match(portal, /\n {2}add_header Cache-Control \$dsh_work_static_cache_control;\n/)
    assert.doesNotMatch(portal, /\n {4,}add_header /, 'add_header inside a location drops the server-level security headers')
    // Live-update streams (one SSE per running task and per open team space) must share one
    // HTTP/2 connection; over HTTP/1.1 they exhaust the browser's six connections per host.
    assert.match(portal, /\n {2}http2 on;\n/, 'portals must serve HTTP/2 so SSE streams do not exhaust browser connections')
  }
}

async function verifyReleaseWaitsForRunningTasks(fixture, block) {
  // Runs the real upgrade block of release.sh against a fake launchctl, drain command and backup.
  const calls = join(fixture, 'calls')
  const marker = join(fixture, 'marker')
  const loaded = join(fixture, 'loaded')
  const counts = join(fixture, 'counts')
  const bin = join(fixture, 'bin')
  const drain = join(fixture, 'new/server/dist/infrastructure/postgres/runtime-drain.js')
  await mkdir(bin, { recursive: true })
  await mkdir(dirname(drain), { recursive: true })
  await mkdir(join(fixture, 'old/scripts/deploy'), { recursive: true })
  await writeFile(drain, '')
  await writeExecutable(join(bin, 'sleep'), '#!/usr/bin/env bash\nexec /bin/sleep 0.1\n')
  await writeExecutable(join(bin, 'launchctl'), `#!/usr/bin/env bash
if [[ "$1" == print ]]; then [[ -f ${shellQuote(loaded)} ]]; exit; fi
echo stop >> ${shellQuote(calls)}
[[ -n "\${FAKE_STOP_FAILS:-}" ]] || rm -f ${shellQuote(loaded)}
`)
  await writeExecutable(join(bin, 'curl'), '#!/usr/bin/env bash\n[[ -z "${FAKE_UNRESPONSIVE:-}" && "${*: -1}" == http://127.0.0.1:4190/health/live ]]\n')
  await writeExecutable(join(bin, 'fake-node'), `#!/usr/bin/env bash
[[ "$2" ]] || { echo start >> ${shellQuote(calls)}; exit 0; }
[[ "$1" == "\${FAKE_DRAIN_JS:-$1}" ]] || exit 1
case "$2" in
  begin) echo begin >> ${shellQuote(calls)}; [[ -z "\${FAKE_BEGIN_FAILS:-}" ]] || exit 1; echo runtime > "$3" ;;
  resume) echo resume >> ${shellQuote(calls)}
    [[ -z "\${FAKE_RESUME_SLOW:-}" ]] || { trap '' TERM; /bin/sleep 1; }
    if [[ -f "$3.fail-once" ]]; then rm -f "$3.fail-once"; exit 1; fi
    rm -f "$3" ;;
  running) if [[ -f "$DROP_MARKER" ]]; then rm -f "$DROP_MARKER" ${shellQuote(marker)}; fi
    head -1 ${shellQuote(counts)}; if (($(wc -l < ${shellQuote(counts)}) > 1)); then sed -i.bak 1d ${shellQuote(counts)}; fi ;;
esac
`)
  await writeExecutable(join(fixture, 'old/scripts/deploy/backup.sh'), `#!/usr/bin/env bash\necho backup >> ${shellQuote(calls)}\n`)
  const harness = join(fixture, 'harness.sh')
  await writeFile(harness, `set -euo pipefail
source ${shellQuote(join(projectRoot, 'scripts/deploy/launchd-job.sh'))}
source ${shellQuote(join(projectRoot, 'scripts/deploy/release-drain.sh'))}
DSH_WORK_NODE_BIN=${shellQuote(join(bin, 'fake-node'))}
service_target=test old_release=${shellQuote(join(fixture, 'old'))} release_dir=${shellQuote(join(fixture, 'new'))}
deploy_root=${shellQuote(fixture)} compose_file=none drain_js='' drain_marker=${shellQuote(marker)} drain_seconds=\${FAKE_DRAIN_SECONDS:-30}
mark_attempted() { :; }; run_compose() { :; }; restart_old_release() { :; }
temporary_directory='' lock_directory=${shellQuote(join(fixture, 'lock'))}
${release.slice(release.indexOf('cleanup() {'), release.indexOf('trap cleanup EXIT'))}trap cleanup EXIT
${block}
`)
  const prepare = async (running, { serverLoaded = true } = {}) => {
    await writeFile(calls, '')
    await writeFile(counts, `${running.join('\n')}\n`)
    await rm(marker, { force: true })
    if (serverLoaded) await writeFile(loaded, '')
    else await rm(loaded, { force: true })
  }
  const env = extra => ({ ...process.env, DSH_WORK_SERVER_HOST: '', DSH_WORK_SERVER_PORT: '', PATH: `${bin}:${process.env.PATH}`, DSH_WORK_LAUNCHD_UNLOAD_WAIT_SECONDS: '0', DROP_MARKER: join(fixture, 'drop-marker'), ...extra })
  const run = extra => spawnSync('bash', [harness], { encoding: 'utf8', env: env(extra) })
  const callLog = async () => (await readFile(calls, 'utf8')).trim().split('\n').filter(Boolean)
  const markerExists = () => readFile(marker).then(() => true, () => false)

  // Waits for the running tasks, then stops; scheduling is handed back before the backup.
  await prepare([2, 1, 0])
  const drained = run()
  assert.equal(drained.status, 0, drained.stderr)
  assert.match(drained.stdout, /waiting up to 30s for 2 running task\(s\)[\s\S]*for 1 running[\s\S]*no task is running/)
  assert.deepEqual(await callLog(), ['begin', 'stop', 'resume', 'backup'])

  // The wait is bounded and never aborts the release.
  await prepare([1])
  const timedOut = run({ FAKE_DRAIN_SECONDS: '1' })
  assert.equal(timedOut.status, 0, timedOut.stderr)
  assert.match(timedOut.stderr, /1 task\(s\) still running after 1s/)
  assert.deepEqual(await callLog(), ['begin', 'stop', 'resume', 'backup'])

  // Not waiting: disabled, or the server is already down. A failing drain command does not block either.
  await prepare([1])
  assert.equal(run({ FAKE_DRAIN_SECONDS: '0' }).status, 0)
  assert.deepEqual(await callLog(), ['stop', 'backup'])
  await prepare([1], { serverLoaded: false })
  assert.equal(run().status, 0)
  assert.deepEqual(await callLog(), ['backup'])
  await prepare([1])
  const failed = run({ FAKE_BEGIN_FAILS: '1' })
  assert.equal(failed.status, 0, failed.stderr)
  assert.deepEqual(await callLog(), ['begin', 'stop', 'backup'])

  await prepare([1])
  const unresponsive = run({ FAKE_UNRESPONSIVE: '1' })
  assert.equal(unresponsive.status, 0, unresponsive.stderr)
  assert.match(unresponsive.stderr, /not responding; continuing without waiting/)
  assert.deepEqual(await callLog(), ['stop', 'backup'])

  // The server crashed while waiting and its restart resumed scheduling: pause it again.
  await prepare([1, 1, 0])
  await writeFile(join(fixture, 'drop-marker'), '')
  assert.equal(run().status, 0)
  assert.deepEqual(await callLog(), ['begin', 'begin', 'stop', 'resume', 'backup'])

  // A failed resume is retried.
  await prepare([0])
  await writeFile(`${marker}.fail-once`, '')
  assert.equal(run().status, 0)
  assert.deepEqual(await callLog(), ['begin', 'stop', 'resume', 'resume', 'backup'])

  // Rolling back to a release without the drain command uses the active one.
  const activeDrain = join(fixture, 'old/server/dist/infrastructure/postgres/runtime-drain.js')
  await mkdir(dirname(activeDrain), { recursive: true })
  await writeFile(activeDrain, '')
  await rm(drain)
  await prepare([0])
  assert.equal(run({ FAKE_DRAIN_JS: activeDrain }).status, 0)
  assert.deepEqual(await callLog(), ['begin', 'stop', 'resume', 'backup'])
  await writeFile(drain, '')

  // A marker left by a killed release is handed back first.
  await prepare([0])
  await writeFile(marker, 'runtime\n')
  assert.equal(run().status, 0)
  assert.deepEqual(await callLog(), ['resume', 'begin', 'stop', 'resume', 'backup'])

  // The service does not stop: the release aborts, but employees' tasks run again.
  await prepare([0])
  assert.notEqual(run({ FAKE_STOP_FAILS: '1' }).status, 0)
  assert.deepEqual(await callLog(), ['begin', 'stop', 'resume'])
  assert.equal(await markerExists(), false)

  // Interrupted while waiting, twice: scheduling still resumes and the service keeps running.
  await prepare([1])
  const child = spawn('bash', [harness], { env: env({ FAKE_RESUME_SLOW: '1' }), stdio: 'ignore' })
  const exited = new Promise(done => child.once('exit', done))
  for (let i = 0; i < 100 && !(await markerExists()); i++) await new Promise(done => setTimeout(done, 50))
  child.kill('SIGTERM')
  for (let i = 0; i < 100 && !(await callLog()).includes('resume'); i++) await new Promise(done => setTimeout(done, 20))
  child.kill('SIGTERM')
  await exited
  assert.deepEqual(await callLog(), ['begin', 'resume'])
  assert.equal(await markerExists(), false)

  // Killed release or power loss: a starting server resumes scheduling first, retrying while PostgreSQL starts.
  const root = join(fixture, 'root')
  const leftover = join(root, 'automation/state/release-drain')
  await mkdir(join(root, 'current/server/dist'), { recursive: true })
  await mkdir(join(root, 'current/scripts/deploy'), { recursive: true })
  await mkdir(dirname(leftover), { recursive: true })
  await writeFile(join(root, 'current/scripts/deploy/release-drain.sh'), await readFile(join(projectRoot, 'scripts/deploy/release-drain.sh')))
  await writeFile(join(root, 'runtime.env'), `DSH_WORK_DATA_ROOT=${shellQuote(join(root, 'data'))}
DSH_WORK_DSH_SESSIONS_ROOT=${shellQuote(join(root, 'sessions'))}
DSH_WORK_NODE_BIN=${shellQuote(join(bin, 'fake-node'))}
`)
  const start = () => spawnSync('bash', [join(projectRoot, 'scripts/deploy/run-server.sh'), root], { encoding: 'utf8', env: env() })
  await writeFile(calls, '')
  await writeFile(leftover, 'runtime\n')
  await writeFile(`${leftover}.fail-once`, '')
  const started = start()
  assert.equal(started.status, 0, started.stderr)
  assert.deepEqual(await callLog(), ['resume', 'resume', 'start'])
  await writeFile(calls, '')
  assert.equal(start().status, 0)
  assert.deepEqual(await callLog(), ['start'])
}

async function verifyLaunchdReinstallWaitsForUnload(fixture) {
  // Fake launchctl: bootout leaves the job visible for a few `print` calls (launchd unloads
  // asynchronously) and bootstrap fails with status 5 while the job is still visible.
  const bin = join(fixture, 'bin')
  const home = join(fixture, 'home')
  const deployRoot = join(fixture, 'deploy')
  const state = join(fixture, 'state')
  const calls = join(fixture, 'calls')
  await mkdir(bin, { recursive: true })
  await mkdir(home, { recursive: true })
  await mkdir(join(deployRoot, 'current/deploy/launchd'), { recursive: true })
  await writeFile(
    join(deployRoot, 'current/deploy/launchd/com.company.dsh-work.server.plist.template'),
    '<plist><string>__DEPLOY_ROOT__</string></plist>\n',
  )
  await writeExecutable(join(bin, 'plutil'), '#!/usr/bin/env bash\nexit 0\n')
  await writeExecutable(join(bin, 'launchctl'), `#!/usr/bin/env bash
set -u
state=${JSON.stringify(state)}
calls=${JSON.stringify(calls)}
echo "$1" >> "$calls"
current=$(cat "$state" 2>/dev/null || echo none)
case "$1" in
  print)
    case "$current" in
      loaded) exit 0 ;;
      unloading:0) echo none > "$state"; exit 113 ;;
      unloading:*) echo "unloading:$(( \${current#unloading:} - 1 ))" > "$state"; exit 0 ;;
      *) exit 113 ;;
    esac ;;
  bootout)
    if [[ -n "\${FAKE_BOOTOUT_FAIL:-}" ]]; then echo 'Boot-out failed: 1: Operation not permitted' >&2; exit 3; fi
    echo "unloading:\${FAKE_UNLOAD_PRINTS:-2}" > "$state"; exit 0 ;;
  bootstrap)
    if [[ -n "\${FAKE_BOOTSTRAP_ALWAYS_FAIL:-}" ]]; then echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; fi
    if [[ "$current" != none ]]; then echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; fi
    if [[ -f "$state.fail-once" ]]; then rm -f "$state.fail-once"; echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; fi
    echo loaded > "$state"; exit 0 ;;
  enable|kickstart) exit 0 ;;
esac
exit 2
`)
  // Ignore any tuning a developer exported locally so the defaults (e.g. 5 attempts) are tested.
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('DSH_WORK_LAUNCHD_')))
  const run = (extraEnv = {}) => spawnSync('bash', [join(projectRoot, 'scripts/deploy/install-launchd.sh'), deployRoot], {
    encoding: 'utf8',
    env: {
      ...baseEnv,
      HOME: home,
      PATH: `${bin}:${process.env.PATH}`,
      DSH_WORK_LAUNCHD_RETRY_DELAY_SECONDS: '0',
      ...extraEnv,
    },
  })
  const callLog = async () => (await readFile(calls, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)

  // A loaded job is booted out, the script waits until it disappears, then bootstraps once.
  await writeFile(state, 'loaded\n')
  const reinstall = run()
  assert.equal(reinstall.status, 0, reinstall.stderr)
  const reinstallCalls = await callLog()
  assert.equal(reinstallCalls.filter(call => call === 'bootstrap').length, 1, 'bootstrap ran while the old job was still unloading')
  assertOrder(reinstallCalls.join('\n'), 'bootout', 'bootstrap')
  assert.deepEqual(reinstallCalls.slice(-3), ['bootstrap', 'enable', 'kickstart'])
  assert.equal((await readFile(state, 'utf8')).trim(), 'loaded')

  // A transient bootstrap failure after the unload is retried instead of failing the release.
  await rm(calls, { force: true })
  await writeFile(state, 'none\n')
  await writeFile(`${state}.fail-once`, '')
  const transient = run()
  assert.equal(transient.status, 0, transient.stderr)
  assert.match(transient.stderr, /bootstrap attempt 1\/5 failed/)
  assert.equal((await callLog()).filter(call => call === 'bootstrap').length, 2)

  // A job that never leaves the domain fails closed within the configured wait.
  await rm(calls, { force: true })
  await writeFile(state, 'loaded\n')
  const stuck = run({ FAKE_UNLOAD_PRINTS: '1000', DSH_WORK_LAUNCHD_UNLOAD_WAIT_SECONDS: '2' })
  assert.notEqual(stuck.status, 0, 'install-launchd.sh succeeded although the old job never unloaded')
  assert.match(stuck.stderr, /still loaded 2s after bootout \(bootout exit status 0\)/)
  assert.ok(!(await callLog()).includes('bootstrap'), 'bootstrap must not run while the old job is still loaded')

  // A real bootout failure is reported with its exit status instead of looking like a slow unload.
  await rm(calls, { force: true })
  await writeFile(state, 'loaded\n')
  const bootoutFailure = run({ FAKE_BOOTOUT_FAIL: '1', DSH_WORK_LAUNCHD_UNLOAD_WAIT_SECONDS: '1' })
  assert.notEqual(bootoutFailure.status, 0)
  assert.match(bootoutFailure.stderr, /bootout exit status 3/)
  assert.ok(!(await callLog()).includes('bootstrap'))

  // Persistent bootstrap failures stop after the configured number of attempts.
  await rm(calls, { force: true })
  await writeFile(state, 'none\n')
  const persistent = run({ FAKE_BOOTSTRAP_ALWAYS_FAIL: '1', DSH_WORK_LAUNCHD_BOOTSTRAP_ATTEMPTS: '3' })
  assert.notEqual(persistent.status, 0)
  assert.match(persistent.stderr, /failed after 3 attempts/)
  assert.equal((await callLog()).filter(call => call === 'bootstrap').length, 3)

  // Malformed tuning values are rejected before launchd is touched, so the running job is never
  // booted out and the retry loop can never become unbounded.
  for (const [name, value] of [
    ['DSH_WORK_LAUNCHD_BOOTSTRAP_ATTEMPTS', '30s'],
    ['DSH_WORK_LAUNCHD_BOOTSTRAP_ATTEMPTS', '0'],
    ['DSH_WORK_LAUNCHD_UNLOAD_WAIT_SECONDS', 'abc'],
    ['DSH_WORK_LAUNCHD_RETRY_DELAY_SECONDS', '1.5'],
  ]) {
    await rm(calls, { force: true })
    await writeFile(state, 'loaded\n')
    const malformed = run({ [name]: value })
    assert.notEqual(malformed.status, 0, `${name}=${value} was accepted`)
    assert.match(malformed.stderr, new RegExp(name))
    assert.deepEqual(await callLog(), [], `${name}=${value} reached launchctl`)
    assert.equal((await readFile(state, 'utf8')).trim(), 'loaded', 'the running job must stay loaded')
  }
}

async function verifySameFilesystemBackupIsRejected(fixture) {
  const binRoot = join(fixture, 'bin')
  const currentRoot = join(fixture, 'current')
  const offHostRoot = join(fixture, 'off-host')
  const launchctlLog = join(fixture, 'launchctl.log')
  await mkdir(join(currentRoot, 'deploy'), { recursive: true })
  await mkdir(binRoot, { recursive: true })
  await mkdir(offHostRoot, { recursive: true })
  await writeFile(join(currentRoot, 'deploy/compose.yaml'), 'name: backup-test\nservices: {}\n')
  await writeFile(join(fixture, 'runtime.env'), [
    `PATH=${shellQuote(`${binRoot}:${process.env.PATH ?? '/usr/bin:/bin'}`)}`,
    `DSH_WORK_OFF_HOST_BACKUP_DIRECTORY=${shellQuote(offHostRoot)}`,
    `DSH_WORK_DATA_ROOT=${shellQuote(join(fixture, 'data'))}`,
    '',
  ].join('\n'), { mode: 0o600 })
  await writeExecutable(join(binRoot, 'df'), `#!/usr/bin/env bash
printf '%s\\n' 'Filesystem 1024-blocks Used Available Capacity Mounted on' '/dev/disk1 100 1 99 1% /'
`)
  await writeExecutable(join(binRoot, 'launchctl'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${shellQuote(launchctlLog)}
exit 0
`)

  const result = spawnSync('bash', [backupPath, fixture, currentRoot], { encoding: 'utf8' })
  assert.notEqual(result.status, 0, 'backup accepted storage on the deployment filesystem')
  assert.match(result.stderr, /must use a filesystem distinct/)
  const launchctlCalled = await readFile(launchctlLog, 'utf8').then(() => true, () => false)
  assert.equal(launchctlCalled, false, 'backup entered maintenance before validating off-host storage')
}

// Without ExitTimeOut launchd kills a stopping job after a system default (5 seconds where checked). The
// server exits on its own by the hard deadline in shutdown.ts, launchd must wait longer than that, and the
// scripts must in turn wait longer than launchd does.
{
  const plist = await readFile(join(projectRoot, 'deploy/launchd/com.company.dsh-work.server.plist.template'), 'utf8')
  assert.match(plist, /<key>ProcessType<\/key>\s*<string>Standard<\/string>/, 'macOS runs Background jobs and their children several times slower')
  const exitTimeout = Number(plist.match(/<key>ExitTimeOut<\/key>\s*<integer>(\d+)<\/integer>/)?.[1])
  const shutdownSource = await readFile(join(projectRoot, 'server/src/shutdown.ts'), 'utf8')
  const hardDeadline = Number(shutdownSource.match(/SHUTDOWN_HARD_DEADLINE_MS = ([\d_]+)/)?.[1].replaceAll('_', '')) / 1000
  assert.ok(exitTimeout > hardDeadline, 'the server must be able to finish its shutdown before launchd kills it')
  for (const script of ['install-launchd.sh', 'launchd-job.sh']) {
    const source = await readFile(join(projectRoot, 'scripts/deploy', script), 'utf8')
    const unloadWait = Number(source.match(/DSH_WORK_LAUNCHD_UNLOAD_WAIT_SECONDS:-(\d+)/)?.[1])
    assert.ok(unloadWait > exitTimeout, `${script} must wait longer than launchd's ExitTimeOut`)
  }
}

for (const [name, source] of [['release.sh', release], ['restore.sh', restore], ['backup.sh', backup]]) {
  assert.doesNotMatch(source, /launchctl bootout/, `${name} must stop the server through stop_launchd_job, which waits for it to exit`)
}

console.log('deployment safety contract tests passed')

function assertOrder(source, before, after) {
  const beforeIndex = source.indexOf(before)
  const afterIndex = source.indexOf(after)
  assert.notEqual(beforeIndex, -1, `missing deployment contract marker: ${before}`)
  assert.notEqual(afterIndex, -1, `missing deployment contract marker: ${after}`)
  assert.ok(beforeIndex < afterIndex, `deployment contract order is invalid: ${before} must precede ${after}`)
}

async function verifyDestructiveRestoreFailsClosed(fixture) {
  const binRoot = join(fixture, 'bin')
  const currentRoot = join(fixture, 'current')
  const backupRoot = join(fixture, 'backup')
  const dockerLog = join(fixture, 'docker.log')
  const installLog = join(fixture, 'install.log')
  await mkdir(join(currentRoot, 'deploy'), { recursive: true })
  await mkdir(join(currentRoot, 'scripts/deploy'), { recursive: true })
  await mkdir(binRoot, { recursive: true })
  await mkdir(backupRoot, { recursive: true })
  await writeFile(join(currentRoot, 'deploy/compose.yaml'), 'name: restore-test\nservices: {}\n')
  await writeFile(join(fixture, 'compose.endpoints.yaml'), 'services: {}\n')
  await writeFile(join(backupRoot, 'SHA256SUMS'), 'fixture\n')
  await writeFile(join(backupRoot, 'database.dump'), 'fixture\n')
  await writeFile(join(fixture, 'runtime.env'), [
    `PATH=${shellQuote(`${binRoot}:${process.env.PATH ?? '/usr/bin:/bin'}`)}`,
    'DSH_WORK_POSTGRES_USER=dsh_work',
    'DSH_WORK_POSTGRES_DB=dsh_work',
    `DSH_WORK_DATA_ROOT=${shellQuote(join(fixture, 'data'))}`,
    '',
  ].join('\n'), { mode: 0o600 })

  await writeExecutable(join(binRoot, 'docker'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${shellQuote(dockerLog)}
case "$*" in
  *pg_restore*) exit 42 ;;
  *) exit 0 ;;
esac
`)
  await writeExecutable(join(binRoot, 'launchctl'), `#!/usr/bin/env bash
[[ "\${1:-}" == print ]] && exit 1
exit 0
`)
  await writeExecutable(join(binRoot, 'shasum'), '#!/usr/bin/env bash\nexit 0\n')
  await writeExecutable(join(currentRoot, 'scripts/deploy/install-launchd.sh'), `#!/usr/bin/env bash
printf 'started\\n' >> ${shellQuote(installLog)}
`)
  await writeExecutable(join(currentRoot, 'scripts/deploy/render-endpoint-compose.sh'), `#!/usr/bin/env bash
printf '%s\\n' ${shellQuote(join(fixture, 'compose.endpoints.yaml'))}
`)

  const result = spawnSync('bash', [restorePath, fixture, backupRoot, '--confirm'], { encoding: 'utf8' })
  assert.notEqual(result.status, 0, 'restore unexpectedly succeeded after pg_restore failure')
  assert.match(result.stderr, /services remain stopped so partial data is not exposed/)
  const dockerCalls = await readFile(dockerLog, 'utf8')
  assert.doesNotMatch(dockerCalls, / up /, 'restore restarted web after destructive failure')
  assert.ok(dockerCalls.match(/ stop web/g)?.length === 2, 'restore did not stop web again after destructive failure')
  const installCalled = await readFile(installLog, 'utf8').then(() => true, () => false)
  assert.equal(installCalled, false, 'restore restarted launchd after destructive failure')
}

async function verifySensitiveBuildInputIsRejected(fixture, buildSource) {
  const fixtureBuild = join(fixture, 'scripts/release/build-release.sh')
  const outputRoot = join(fixture, 'output')
  await mkdir(dirname(fixtureBuild), { recursive: true })
  await mkdir(join(fixture, 'scripts/deploy'), { recursive: true })
  await mkdir(join(fixture, 'server'), { recursive: true })
  await mkdir(join(fixture, 'deploy'), { recursive: true })
  await writeFile(fixtureBuild, buildSource)
  await chmod(fixtureBuild, 0o755)
  await writeFile(join(fixture, 'server/package.json'), '{"version":"0.1.1","releaseVersion":"2026.09.07-01"}\n')
  await writeFile(
    join(fixture, 'scripts/deploy/release-version.sh'),
    await readFile(join(projectRoot, 'scripts/deploy/release-version.sh')),
    { mode: 0o755 },
  )
  await writeFile(join(fixture, 'deploy/runtime.env'), 'DSH_WORK_SESSION_SECRET=must-not-ship\n', { mode: 0o600 })

  const result = spawnSync('bash', [fixtureBuild, '2026.09.07-01', outputRoot], { encoding: 'utf8' })
  assert.notEqual(result.status, 0, 'release build accepted deploy/runtime.env')
  assert.match(result.stderr, /refusing to build beside sensitive deployment material/)
  const bundleExists = await readFile(join(outputRoot, 'dsh-work-v2026.09.07-01/release.json'), 'utf8')
    .then(() => true, () => false)
  assert.equal(bundleExists, false, 'failed sensitive build left a release payload behind')
}

async function verifyEndpointRenderer(fixture) {
  const validEnvironment = {
    ...process.env,
    NODE_ENV: 'production',
    DSH_WORK_BIND_ADDRESSES: '192.168.1.99,192.168.34.20',
    DSH_WORK_BIND_ADDRESS: '192.168.1.99',
    DSH_WORK_WORKBENCH_PORT: '4174',
    DSH_WORK_ADMIN_PORT: '4180',
    DSH_WORK_WORKBENCH_ORIGINS: [
      'https://192.168.1.99:4174',
      'https://192.168.34.20:4174',
      'https://work.example.com:4174',
    ].join(','),
    DSH_WORK_ADMIN_ORIGINS: [
      'https://192.168.1.99:4180',
      'https://192.168.34.20:4180',
      'https://work.example.com:4180',
    ].join(','),
  }
  const valid = spawnSync(
    process.execPath,
    [endpointRendererPath, fixture, projectRoot],
    { encoding: 'utf8', env: validEnvironment },
  )
  assert.equal(valid.status, 0, valid.stderr)
  const generated = await readFile(join(fixture, 'generated/compose.endpoints.yaml'), 'utf8')
  for (const mapping of [
    '192.168.1.99:4174:8443',
    '192.168.1.99:4180:8444',
    '192.168.34.20:4174:8443',
    '192.168.34.20:4180:8444',
  ]) {
    assert.ok(generated.includes(mapping), `endpoint override is missing ${mapping}`)
  }
  assert.match(generated, /DSH_WORK_WORKBENCH_SERVER_NAMES: .*work\.example\.com/)

  const publicAddress = spawnSync(
    process.execPath,
    [endpointRendererPath, join(fixture, 'invalid'), projectRoot],
    {
      encoding: 'utf8',
      env: {
        ...validEnvironment,
        DSH_WORK_BIND_ADDRESSES: '203.0.113.10',
        DSH_WORK_BIND_ADDRESS: '203.0.113.10',
      },
    },
  )
  assert.notEqual(publicAddress.status, 0, 'endpoint renderer accepted a public bind address')
  assert.match(publicAddress.stderr, /RFC1918/)

  const proxiedOrigins = {
    ...validEnvironment,
    DSH_WORK_WORKBENCH_ORIGINS: `${validEnvironment.DSH_WORK_WORKBENCH_ORIGINS},https://proxy.example.com`,
  }
  const extraPortRejected = spawnSync(
    process.execPath,
    [endpointRendererPath, join(fixture, 'extra-port-rejected'), projectRoot],
    { encoding: 'utf8', env: proxiedOrigins },
  )
  assert.notEqual(extraPortRejected.status, 0, 'endpoint renderer accepted a 443 Origin without DSH_WORK_MOBILE_PORT')
  assert.match(extraPortRejected.stderr, /DSH_WORK_WORKBENCH_ORIGINS 必须是不含路径的端口 4174 之一/)

  const extraPortFixture = join(fixture, 'extra-port')
  const extraPortAllowed = spawnSync(
    process.execPath,
    [endpointRendererPath, extraPortFixture, projectRoot],
    { encoding: 'utf8', env: { ...proxiedOrigins, DSH_WORK_MOBILE_PORT: '443' } },
  )
  assert.equal(extraPortAllowed.status, 0, extraPortAllowed.stderr)
  const extraPortGenerated = await readFile(join(extraPortFixture, 'generated/compose.endpoints.yaml'), 'utf8')
  assert.match(extraPortGenerated, /DSH_WORK_WORKBENCH_SERVER_NAMES: .*proxy\.example\.com/)
  assert.doesNotMatch(extraPortGenerated, /:443:/, 'the extra Origin port must not be published by the web container')

  const adminExtraPort = spawnSync(
    process.execPath,
    [endpointRendererPath, join(fixture, 'admin-extra-port'), projectRoot],
    {
      encoding: 'utf8',
      env: {
        ...validEnvironment,
        DSH_WORK_MOBILE_PORT: '443',
        DSH_WORK_ADMIN_ORIGINS: `${validEnvironment.DSH_WORK_ADMIN_ORIGINS},https://proxy.example.com`,
      },
    },
  )
  assert.notEqual(adminExtraPort.status, 0, 'DSH_WORK_MOBILE_PORT must not widen admin Origins')
}

async function verifyEndpointConfigurator(fixture) {
  await mkdir(fixture, { recursive: true })
  const runtimeEnv = join(fixture, 'runtime.env')
  const candidateEnv = join(fixture, 'candidate.env')
  await writeFile(runtimeEnv, [
    'DSH_WORK_BIND_ADDRESS=192.168.1.99',
    'DSH_WORK_WORKBENCH_PORT=4174',
    'DSH_WORK_ADMIN_PORT=4180',
    'DSH_WORK_POSTGRES_PASSWORD=preserve-this-secret',
    'AI_HUB_WORKBENCH_PORTAL_URL=https://192.168.1.99:4174',
    'AI_HUB_WORKBENCH_REDIRECT_URI=https://192.168.1.99:4174/auth/workbench/callback',
    '',
  ].join('\n'), { mode: 0o600 })
  const result = spawnSync(process.execPath, [
    endpointConfiguratorPath,
    '--env-file', runtimeEnv,
    '--output', candidateEnv,
    '--bind-address', '192.168.1.99',
    '--bind-address', '192.168.34.20',
    '--workbench-origin', 'https://192.168.1.99:4174',
    '--workbench-origin', 'https://192.168.34.20:4174',
    '--workbench-origin', 'https://work.example.com:4174',
    '--admin-origin', 'https://192.168.1.99:4180',
    '--admin-origin', 'https://192.168.34.20:4180',
    '--admin-origin', 'https://work.example.com:4180',
    '--workbench-default-origin', 'https://work.example.com:4174',
    '--admin-default-origin', 'https://work.example.com:4180',
  ], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const candidate = await readFile(candidateEnv, 'utf8')
  assert.match(candidate, /DSH_WORK_BIND_ADDRESSES=192\.168\.1\.99,192\.168\.34\.20/)
  assert.match(candidate, /DSH_WORK_WORKBENCH_DEFAULT_ORIGIN=https:\/\/work\.example\.com:4174/)
  assert.doesNotMatch(candidate, /AI_HUB_/, 'leftover AI Hub portal and callback variables are removed')
  assert.match(candidate, /DSH_WORK_POSTGRES_PASSWORD=preserve-this-secret/)
}

async function writeExecutable(path, content) {
  await writeFile(path, content)
  await chmod(path, 0o755)
}

async function verifyNativeCertificateIssuance(fixture) {
  const env = { ...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }
  const ca = spawnSync('/bin/bash', [join(projectRoot, 'scripts/deploy/init-intranet-ca.sh'),
    '--ca-dir', join(fixture, 'ca')], { encoding: 'utf8', env })
  assert.equal(ca.status, 0, ca.stderr)
  for (const [args, name] of [
    [['--ip', '192.168.1.99'], 'single'],
    [['--ip', '192.168.1.99', '--ip', '192.168.101.20',
      '--dns', 'work.example.com'], 'multi'],
  ]) {
    const output = join(fixture, name)
    const issued = spawnSync('/bin/bash', [join(projectRoot, 'scripts/deploy/issue-intranet-certificate.sh'),
      '--ca-dir', join(fixture, 'ca'), '--output-dir', output, ...args], { encoding: 'utf8', env })
    assert.equal(issued.status, 0, issued.stderr)
    const verified = spawnSync('/usr/bin/openssl', ['verify', '-CAfile', join(output, 'root-ca.crt'),
      join(output, 'server.crt')], { encoding: 'utf8', env })
    assert.equal(verified.status, 0, verified.stderr)
    const cert = spawnSync('/usr/bin/openssl', ['x509', '-in', join(output, 'server.crt'), '-noout', '-text'],
      { encoding: 'utf8', env })
    assert.equal(cert.status, 0, cert.stderr)
    assert.match(cert.stdout, /IP Address:192\.168\.1\.99/)
    if (name === 'multi') {
      assert.match(cert.stdout, /IP Address:192\.168\.101\.20/)
      assert.match(cert.stdout, /DNS:work\.example\.com/)
    }
  }
}

async function verifyEndpointRestartFailure(fixture) {
  const scripts = join(fixture, 'current/scripts/deploy')
  const bin = join(fixture, 'bin')
  await mkdir(scripts, { recursive: true })
  await mkdir(bin)
  await mkdir(join(fixture, 'generated'))
  const originalEnv = `DSH_WORK_NODE_BIN=${process.execPath}\n`
  await writeFile(join(fixture, 'runtime.env'), originalEnv)
  const originalCompose = 'services: {}\n'
  await writeFile(join(fixture, 'generated/compose.endpoints.yaml'), originalCompose)
  await writeFile(join(scripts, 'configure-macmini-endpoints.mjs'), `
import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync(process.argv[5], readFileSync(process.argv[3], 'utf8') + '# candidate\\n');
`)
  await writeExecutable(join(scripts, 'render-endpoint-compose.sh'), `#!/bin/bash
printf 'candidate compose\\n' > "$3"
`)
  await writeExecutable(join(scripts, 'preflight.sh'), '#!/bin/bash\nexit 0\n')
  await writeExecutable(join(scripts, 'install-launchd.sh'), `#!/bin/bash
printf 'install\\n' >> ${shellQuote(join(fixture, 'install.log'))}
if [[ ! -e ${shellQuote(join(fixture, 'failed-once'))} ]]; then
  touch ${shellQuote(join(fixture, 'failed-once'))}
  exit 42
fi
`)
  await writeExecutable(join(bin, 'docker'), `#!/bin/bash
printf 'docker\\n' >> ${shellQuote(join(fixture, 'docker.log'))}
`)
  await writeExecutable(join(bin, 'curl'), '#!/bin/bash\nexit 0\n')
  const result = spawnSync('/bin/bash', [join(projectRoot, 'scripts/deploy/set-macmini-endpoints.sh'),
    'apply', '--deploy-root', fixture, '--bind-address', '192.168.101.20', '--confirm'], {
    encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  })
  assert.notEqual(result.status, 0, 'failed launchd restart was reported as applied')
  assert.match(result.stderr, /endpoint apply failed; previous configuration restored/)
  assert.equal(await readFile(join(fixture, 'runtime.env'), 'utf8'), originalEnv)
  assert.equal(await readFile(join(fixture, 'generated/compose.endpoints.yaml'), 'utf8'), originalCompose)
  assert.equal(await readFile(join(fixture, 'install.log'), 'utf8'), 'install\ninstall\n')
  assert.equal(await readFile(join(fixture, 'docker.log'), 'utf8'), 'docker\n',
    'Compose should only run for the successful rollback restart')
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

async function verifyBackupWaitsForServerExit(fixture) {
  // launchd unloads asynchronously: bootout returns while `print` still finds the job for a few
  // calls. pg_dump must not start until the job has gone, or it races the server's shutdown writes.
  const binRoot = join(fixture, 'bin')
  const currentRoot = join(fixture, 'current')
  const offHostRoot = join(fixture, 'off-host')
  const log = join(fixture, 'calls.log')
  const state = join(fixture, 'launchd.state')
  await mkdir(join(currentRoot, 'deploy'), { recursive: true })
  await mkdir(join(currentRoot, 'scripts/deploy'), { recursive: true })
  await mkdir(binRoot, { recursive: true })
  await mkdir(offHostRoot, { recursive: true })
  await writeFile(join(currentRoot, 'deploy/compose.yaml'), 'name: backup-test\nservices: {}\n')
  await writeFile(state, 'loaded\n')
  // Left by a killed release: scheduling must be resumed before the dump.
  const marker = join(fixture, 'automation/state/release-drain')
  await mkdir(dirname(marker), { recursive: true })
  await writeFile(marker, 'runtime\n')
  await writeExecutable(join(binRoot, 'fake-node'), `#!/usr/bin/env bash\necho "$2" >> ${shellQuote(log)}\nrm -f "$3"\n`)
  await writeFile(join(fixture, 'runtime.env'), [
    `DSH_WORK_NODE_BIN=${shellQuote(join(binRoot, 'fake-node'))}`,
    `PATH=${shellQuote(`${binRoot}:${process.env.PATH ?? '/usr/bin:/bin'}`)}`,
    `DSH_WORK_OFF_HOST_BACKUP_DIRECTORY=${shellQuote(offHostRoot)}`,
    `DSH_WORK_DATA_ROOT=${shellQuote(join(fixture, 'data'))}`,
    'DSH_WORK_POSTGRES_USER=dsh_work',
    'DSH_WORK_POSTGRES_DB=dsh_work',
    '',
  ].join('\n'), { mode: 0o600 })
  await writeExecutable(join(binRoot, 'df'), `#!/usr/bin/env bash
case "$2" in
  ${shellQuote(offHostRoot)}) device=/dev/disk2 ;;
  *) device=/dev/disk1 ;;
esac
printf '%s\\n' 'Filesystem 1024-blocks Used Available Capacity Mounted on' "$device 100 1 99 1% /"
`)
  await writeExecutable(join(binRoot, 'launchctl'), `#!/usr/bin/env bash
state=${shellQuote(state)}
current=$(cat "$state")
case "$1" in
  print)
    case "$current" in
      loaded) echo print:loaded >> ${shellQuote(log)}; exit 0 ;;
      unloading:0) echo gone > "$state"; echo print:gone >> ${shellQuote(log)}; exit 113 ;;
      unloading:*) echo "unloading:$(( \${current#unloading:} - 1 ))" > "$state"; echo print:unloading >> ${shellQuote(log)}; exit 0 ;;
      *) echo print:gone >> ${shellQuote(log)}; exit 113 ;;
    esac ;;
  bootout) echo bootout >> ${shellQuote(log)}; echo unloading:2 > "$state"; exit 0 ;;
esac
exit 0
`)
  await writeExecutable(join(binRoot, 'docker'), `#!/usr/bin/env bash
echo docker >> ${shellQuote(log)}
exit 42
`)
  await writeExecutable(join(currentRoot, 'scripts/deploy/render-endpoint-compose.sh'), `#!/usr/bin/env bash
printf '%s\\n' ${shellQuote(join(fixture, 'compose.endpoints.yaml'))}
`)
  await writeExecutable(join(currentRoot, 'scripts/deploy/install-launchd.sh'), `#!/usr/bin/env bash
echo restart >> ${shellQuote(log)}
`)

  const result = spawnSync('bash', [backupPath, fixture, currentRoot], { encoding: 'utf8' })
  assert.notEqual(result.status, 0, 'the fake pg_dump fails, so the backup must fail')
  const calls = (await readFile(log, 'utf8')).trim().split('\n')
  assert.deepEqual(calls, ['print:loaded', 'print:loaded', 'bootout', 'print:unloading', 'print:unloading', 'print:gone', 'resume', 'docker', 'restart'],
    'backup must wait until launchd has unloaded the server before pg_dump, then restart it')
}
