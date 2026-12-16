import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { isEgressEligiblePurpose, type EgressTarget } from '../../domain/execution-egress.ts'
import { brief, removalSucceeded, runCommand } from './docker-execution-backend.ts'

/**
 * 执行容器出站白名单（docs/design/execution-egress-allowlist-plan.md 5.1、5.2）：
 * 启动时核实内部网络确实隔离，再启动常驻出站代理容器；有出站授权的 Attempt 在第一条命令时获得自己的内部网络与令牌，
 * Attempt 结束时删除令牌、断开代理、删除网络并导入代理日志。任何一步失败都只让该 Attempt 回到 `--network none`。
 */

export const EGRESS_PROXY_NAME = 'dsh-egress-proxy'
export const EGRESS_PROXY_PORT = 3128
const NETWORK_LABEL = 'dsh-work.egress-network=1'
const PROXY_LABEL = 'dsh-work.egress-proxy=1'
const NETWORK_PATTERN = /^dsh-egress-[0-9a-f]{16}$/
const DOCKER_TIMEOUT_MS = 30_000
const PROBE_TIMEOUT_MS = 60_000
/** 令牌文件的到期时间只是兜底：正常情况下 Attempt 结束即删除。 */
const TOKEN_TTL_SECONDS = 24 * 3600
const LOG_SWEEP_INTERVAL_MS = 5 * 60_000
const DOCKER_DESKTOP_HOST_RANGE = '192.168.65.0/24'
const DOCKER_DESKTOP_HOST_IP = '192.168.65.254'
/** 代理写的 `<attemptId>.jsonl`，或导入中改名的 `<attemptId>.jsonl.<hex>.importing`。 */
const LOG_FILE = /^(.+?)\.jsonl(\.[0-9a-f]{8}\.importing)?$/

/** 内部网络隔离检查（方案 5.1）：外部域名解析、外部地址与宿主机端口都必须不可达。 */
const ISOLATION_PROBE = `
import socket, sys
targets = [t for t in sys.argv[1].split(",") if t]
leaks = []
try:
    socket.getaddrinfo("example.com", 443)
    leaks.append("dns")
except OSError:
    pass
for target in targets:
    host, port = target.rsplit(":", 1)
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(3)
    try:
        s.connect((host, int(port)))
        leaks.append(target)
    except OSError:
        pass
    finally:
        s.close()
print("isolated" if not leaks else "leak:" + ",".join(leaks))
`

export interface EgressGrant {
  attemptId: string
  runId: string
  targets: EgressTarget[]
  uploadLimitBytes: number
}

export interface EgressAttachment {
  network: string
  proxyUrl: string
}

export interface EgressAvailability {
  available: boolean
  reason: string | null
}

export interface EgressStore {
  currentTargets(): Promise<EgressTarget[]>
  recordSession(input: { attemptId: string; runId: string; allowlist: EgressTarget[]; uploadLimitBytes: number }): Promise<void>
  importConnections(attemptId: string, records: Array<{
    recordId: string; host: string | null; port: number | null; ip: string | null; bytesUp: number; bytesDown: number
    result: 'allowed' | 'denied' | 'closed'; reason: string | null; startedAt: Date; endedAt: Date
  }>): Promise<number>
}

export interface ExecutionEgressOptions {
  image: string
  user: string
  /** 与代理交换数据的目录（`<dataRoot>/egress`）。 */
  directory: string
  /** 代理程序所在目录（`server/config/egress-proxy`），只读挂载。 */
  scriptDirectory: string
  store: EgressStore
  /** 每次运行出站上行上限（平台配置 `egress.max_upload_mb`），授权时读取并固定。 */
  uploadLimitBytes: () => number
  /** 宿主机上本服务监听的端口：隔离检查确认它们从内部网络不可达。 */
  hostPorts?: number[]
  command?: string
}

interface Attached {
  grant: EgressGrant
  tokenPath: string
  network?: string
}

export class ExecutionEgress {
  private readonly options: ExecutionEgressOptions
  private readonly command: string
  private state: EgressAvailability = { available: false, reason: '出站代理尚未启动' }
  private targets: EgressTarget[] = []
  private readonly attempts = new Map<string, Attached>()
  private readonly pendingNetworks = new Set<string>()
  private dockerDesktop = false
  private sweepTimer: NodeJS.Timeout | undefined
  private allowlistWrite: Promise<void> = Promise.resolve()

  constructor(options: ExecutionEgressOptions) {
    this.options = options
    this.command = options.command ?? 'docker'
  }

  availability(): EgressAvailability {
    return { ...this.state }
  }

  /**
   * 启动：隔离检查 → 清理遗留网络与令牌 → 写白名单与禁止地址段 → 启动代理 → 导入遗留日志。
   * 不抛错：失败时出站不可用（运行照常、按 `--network none` 执行），原因供健康检查与管理端展示。
   */
  async start(): Promise<EgressAvailability> {
    try {
      await mkdir(join(this.options.directory, 'tokens'), { recursive: true, mode: 0o700 })
      await mkdir(join(this.options.directory, 'log'), { recursive: true, mode: 0o700 })
      const info = await this.docker(['info', '--format', '{{.OperatingSystem}}'])
      this.dockerDesktop = /docker desktop/i.test(info)
      await this.removeOrphans()
      await this.probeIsolation()
      this.targets = await this.options.store.currentTargets()
      await this.writeAllowlist()
      await this.writeBlockedRanges()
      await this.startProxy()
      await this.sweepLogs()
      this.state = { available: true, reason: null }
    } catch (error) {
      this.state = { available: false, reason: error instanceof Error ? error.message : String(error) }
      console.warn(`execution egress unavailable: ${this.state.reason}`)
    }
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => { void this.maintain() }, LOG_SWEEP_INTERVAL_MS)
      this.sweepTimer.unref()
    }
    return this.availability()
  }

  close() {
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    this.sweepTimer = undefined
  }

  /** 白名单修改后由白名单服务调用：重写代理读取的文件，删除与去掉的端口立即生效（EG6）。 */
  async setTargets(targets: EgressTarget[]) {
    this.targets = targets.map(target => ({ host: target.host, ports: [...target.ports] }))
    // 按调用顺序写文件：后一次写入总是反映最后一次设置的白名单。
    const write = this.allowlistWrite.then(() => this.writeAllowlist())
      .catch(error => console.warn(`egress allowlist write failed: ${error instanceof Error ? error.message : String(error)}`))
    this.allowlistWrite = write
    await write
  }

  /**
   * Attempt 开始时固定的出站授权（EG3、EG6、EG7）：只有符合用途、出站可用且白名单不为空时有授权。
   * 授权只登记快照；网络与令牌在第一条命令时才创建（只对话不执行命令的 Attempt 不占网络）。
   */
  grant(input: { attemptId: string; runId: string; purpose: string | undefined }): EgressGrant | null {
    if (!this.state.available || !isEgressEligiblePurpose(input.purpose) || this.targets.length === 0) return null
    const grant: EgressGrant = {
      attemptId: input.attemptId,
      runId: input.runId,
      targets: this.targets.map(target => ({ host: target.host, ports: [...target.ports] })),
      uploadLimitBytes: this.options.uploadLimitBytes(),
    }
    this.attempts.set(input.attemptId, { grant, tokenPath: '' })
    return grant
  }

  hasGrant(attemptId: string): boolean {
    return this.attempts.has(attemptId)
  }

  /** 第一条命令前调用：新建内部网络、接入代理、写令牌、登记会话。失败返回 null（本 Attempt 不出站）。 */
  async attach(attemptId: string): Promise<EgressAttachment | null> {
    const attached = this.attempts.get(attemptId)
    if (!attached || !this.state.available) return null
    const network = `dsh-egress-${randomBytes(8).toString('hex')}`
    try {
      await this.docker(['network', 'create', '--internal', '--label', NETWORK_LABEL, network])
      attached.network = network
      const subnet = (await this.docker(['network', 'inspect', '-f', '{{range .IPAM.Config}}{{.Subnet}} {{end}}', network])).trim().split(/\s+/)[0]
      if (!subnet) throw new Error(`未能读取出站网络地址段：${network}`)
      await this.ensureProxyRunning()
      await this.docker(['network', 'connect', network, EGRESS_PROXY_NAME])
      const proxyIp = (await this.docker(['inspect', '-f', `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, EGRESS_PROXY_NAME])).trim()
      if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(proxyIp)) throw new Error(`未能读取出站代理地址：${network}`)
      const secret = randomBytes(32).toString('hex')
      attached.tokenPath = join(this.options.directory, 'tokens', `${createHash('sha256').update(secret).digest('hex')}.json`)
      await this.writeBlockedRanges()
      await atomicWrite(attached.tokenPath, JSON.stringify({
        attempt_id: attemptId,
        subnet,
        expires_at: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
        snapshot: attached.grant.targets,
        upload_limit_bytes: attached.grant.uploadLimitBytes,
      }))
      await this.options.store.recordSession({
        attemptId, runId: attached.grant.runId, allowlist: attached.grant.targets, uploadLimitBytes: attached.grant.uploadLimitBytes,
      })
      return { network, proxyUrl: `http://egress:${secret}@${proxyIp}:${EGRESS_PROXY_PORT}` }
    } catch (error) {
      console.warn(`execution egress attach failed; the Attempt runs without egress: ${error instanceof Error ? error.message : String(error)}`)
      await this.teardown(attached)
      attached.network = undefined
      attached.tokenPath = ''
      return null
    }
  }

  /** Attempt 结束（执行容器已删除）后调用：删除令牌、断开代理、删除网络，再导入日志。 */
  async detach(attemptId: string) {
    const attached = this.attempts.get(attemptId)
    if (!attached) return
    this.attempts.delete(attemptId)
    await this.teardown(attached)
    await this.importLog(attemptId).catch(error => console.warn(`egress log import failed: ${error instanceof Error ? error.message : String(error)}`))
  }

  /** 导入本进程已不再执行的 Attempt 的日志（含结束后才补写的行），并重试失败的网络删除。 */
  async maintain() {
    await this.sweepLogs().catch(() => undefined)
    for (const network of [...this.pendingNetworks]) {
      if (await this.removeNetwork(network)) this.pendingNetworks.delete(network)
    }
  }

  private async teardown(attached: Attached) {
    if (attached.tokenPath) await unlink(attached.tokenPath).catch(() => undefined)
    if (attached.network && !(await this.removeNetwork(attached.network))) this.pendingNetworks.add(attached.network)
  }

  private async removeNetwork(network: string): Promise<boolean> {
    if (!NETWORK_PATTERN.test(network)) return true
    await runCommand(this.command, ['network', 'disconnect', '-f', network, EGRESS_PROXY_NAME], DOCKER_TIMEOUT_MS).catch(() => undefined)
    const removed = await runCommand(this.command, ['network', 'rm', network], DOCKER_TIMEOUT_MS).catch(() => null)
    return Boolean(removed && (removed.exitCode === 0 || /not found|No such network/i.test(removed.stderr)))
  }

  private async sweepLogs() {
    const directory = join(this.options.directory, 'log')
    const names = await readdir(directory).catch(() => [] as string[])
    for (const name of names) {
      const match = LOG_FILE.exec(name)
      if (!match || this.attempts.has(match[1]!)) continue
      await this.importLog(match[1]!, match[2] ? name : undefined)
    }
  }

  /**
   * 先改名再读取：代理在令牌删除后最多一秒内仍可能补写“断开”行，改名后补写的行落到新文件，由下次清扫导入，不会丢。
   * 导入失败时改名后的文件保留，下次清扫重试。
   */
  private async importLog(attemptId: string, claimed?: string) {
    const directory = join(this.options.directory, 'log')
    let name = claimed
    if (!name) {
      name = `${attemptId}.jsonl.${randomBytes(4).toString('hex')}.importing`
      try {
        await rename(join(directory, `${attemptId}.jsonl`), join(directory, name))
      } catch {
        return
      }
    }
    const path = join(directory, name)
    const text = await readFile(path, 'utf8').catch(() => null)
    if (text === null) return
    await this.options.store.importConnections(attemptId, parseEgressLog(text))
    await unlink(path).catch(() => undefined)
  }

  /** 上次进程留下的出站网络与令牌（执行容器已由执行器的遗留清理删除）。代理容器在启动时重建。 */
  private async removeOrphans() {
    await runCommand(this.command, ['rm', '-f', EGRESS_PROXY_NAME], DOCKER_TIMEOUT_MS).catch(() => undefined)
    const listed = await this.docker(['network', 'ls', '--filter', `label=${NETWORK_LABEL}`, '--format', '{{.Name}}'])
    for (const network of listed.split('\n').map(line => line.trim()).filter(name => NETWORK_PATTERN.test(name))) {
      if (!(await this.removeNetwork(network))) this.pendingNetworks.add(network)
    }
    await rm(join(this.options.directory, 'tokens'), { recursive: true, force: true })
    await mkdir(join(this.options.directory, 'tokens'), { recursive: true, mode: 0o700 })
  }

  /** 方案 5.1：在内部网络上用执行镜像核实外部解析、外部地址与宿主机端口都不可达；做不到则不启用出站。 */
  private async probeIsolation() {
    const network = `dsh-egress-${randomBytes(8).toString('hex')}`
    await this.docker(['network', 'create', '--internal', '--label', NETWORK_LABEL, network])
    try {
      const gateway = (await this.docker(['network', 'inspect', '-f', '{{range .IPAM.Config}}{{.Gateway}} {{end}}', network])).trim().split(/\s+/)[0]
      const targets = ['1.1.1.1:443', '8.8.8.8:53', '223.5.5.5:443']
      for (const port of this.options.hostPorts ?? []) {
        if (gateway) targets.push(`${gateway}:${port}`)
        if (this.dockerDesktop) targets.push(`${DOCKER_DESKTOP_HOST_IP}:${port}`)
      }
      const probe = await runCommand(this.command, [
        'run', '--rm', '--pull', 'never', '--network', network, '--read-only', '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges', '--user', this.options.user,
        '--entrypoint', 'python3', this.options.image, '-I', '-c', ISOLATION_PROBE, targets.join(','),
      ], PROBE_TIMEOUT_MS)
      const verdict = probe.stdout.trim()
      if (probe.exitCode !== 0) throw new Error(`内部网络隔离检查未能运行：${brief(probe.stderr)}`)
      if (verdict !== 'isolated') throw new Error(`内部网络未隔离（${verdict.replace(/^leak:/, '')}），不启用出站`)
    } finally {
      if (!(await this.removeNetwork(network))) this.pendingNetworks.add(network)
    }
  }

  private async startProxy() {
    await runCommand(this.command, ['rm', '-f', EGRESS_PROXY_NAME], DOCKER_TIMEOUT_MS).catch(() => undefined)
    await this.docker([
      'run', '-d', '--name', EGRESS_PROXY_NAME, '--label', PROXY_LABEL, '--init', '--pull', 'never', '--restart', 'on-failure',
      '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--pids-limit', '128', '--memory', '256m', '--cpus', '1', '--user', this.options.user,
      '--mount', `type=bind,src=${this.options.scriptDirectory},dst=/opt/dsh-egress,readonly`,
      '--mount', `type=bind,src=${this.options.directory},dst=/egress,readonly`,
      '--mount', `type=bind,src=${join(this.options.directory, 'log')},dst=/egress/log`,
      '--entrypoint', 'python3', this.options.image,
      '-I', '-B', '/opt/dsh-egress/egress_proxy.py', '--dir', '/egress', '--listen', `0.0.0.0:${EGRESS_PROXY_PORT}`,
    ])
    await this.ensureProxyRunning()
  }

  private async ensureProxyRunning() {
    for (let attempt = 0; attempt < 20; attempt++) {
      const running = await runCommand(this.command, ['inspect', '-f', '{{.State.Running}}', EGRESS_PROXY_NAME], DOCKER_TIMEOUT_MS).catch(() => null)
      if (running?.exitCode === 0 && running.stdout.trim() === 'true') return
      await new Promise(done => setTimeout(done, 250))
    }
    throw new Error('出站代理容器未运行')
  }

  private async writeAllowlist() {
    await atomicWrite(join(this.options.directory, 'allowlist.json'), JSON.stringify({ targets: this.targets }))
  }

  /** 代理拒绝连接的地址段（方案 5.2 第 3 步）：所有 Docker 网络的地址段，Docker Desktop 另加宿主机地址段。 */
  private async writeBlockedRanges() {
    const ids = (await this.docker(['network', 'ls', '-q'])).split('\n').map(line => line.trim()).filter(Boolean)
    // 逐个读取：列出与读取之间被删除的网络（例如别的 Attempt 结束）跳过，不让本次接入失败。
    const inspected = await Promise.all(ids.map(id =>
      runCommand(this.command, ['network', 'inspect', '-f', '{{range .IPAM.Config}}{{.Subnet}} {{end}}', id], DOCKER_TIMEOUT_MS).catch(() => null)))
    const subnets = inspected.flatMap(result => result?.exitCode === 0 ? result.stdout.split(/\s+/).filter(Boolean) : [])
    const blocked = [...new Set([...subnets, ...(this.dockerDesktop ? [DOCKER_DESKTOP_HOST_RANGE] : [])])]
    await atomicWrite(join(this.options.directory, 'config.json'), JSON.stringify({ blocked_cidrs: blocked }))
  }

  private async docker(args: string[]): Promise<string> {
    const result = await runCommand(this.command, args, DOCKER_TIMEOUT_MS)
    if (result.exitCode !== 0 && !(args[0] === 'rm' && removalSucceeded(result))) {
      throw new Error(`docker ${args.slice(0, 2).join(' ')} 失败：${brief(result.stderr) || result.exitCode}`)
    }
    return result.stdout
  }
}

/** 代理日志行（`egress_proxy.py` 的 `State.log`）；字段不合规的行跳过。 */
export function parseEgressLog(text: string) {
  const records: Parameters<EgressStore['importConnections']>[1] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let value: Record<string, unknown>
    try { value = JSON.parse(line) as Record<string, unknown> } catch { continue }
    const result = value.result
    if (typeof value.id !== 'string' || !/^[0-9a-f]{32}$/.test(value.id)) continue
    if (result !== 'allowed' && result !== 'denied' && result !== 'closed') continue
    const started = Number(value.started_at), ended = Number(value.ended_at)
    if (!Number.isFinite(started) || !Number.isFinite(ended)) continue
    const text = (field: unknown, max: number) => typeof field === 'string' ? field.slice(0, max) : null
    const count = (field: unknown) => Number.isSafeInteger(field) && (field as number) >= 0 ? field as number : 0
    records.push({
      recordId: value.id,
      host: text(value.host, 253),
      port: Number.isInteger(value.port) ? value.port as number : null,
      ip: text(value.ip, 64),
      bytesUp: count(value.bytes_up),
      bytesDown: count(value.bytes_down),
      result,
      reason: text(value.reason, 64),
      startedAt: new Date(started * 1000),
      endedAt: new Date(ended * 1000),
    })
  }
  return records
}

async function atomicWrite(path: string, content: string) {
  const temporary = `${path}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temporary, content, { mode: 0o600 })
  await rename(temporary, path)
}
