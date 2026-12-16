import { resolve } from 'node:path'
import { AttemptExecutionContainers, assertExclusiveToolScheduling, resolveExecutionContainerUser } from './attempt-execution-containers.ts'
import { DockerExecutionBackend } from './docker-execution-backend.ts'
import { ExecutionEgress, type ExecutionEgressOptions } from './execution-egress-network.ts'
import { DshAcpRuntimeAdapter } from './dsh-acp-runtime-adapter.ts'
import { preflightDshRuntime, withExecutionContainerOverlay, type DshRuntimeInstallation } from './dsh-runtime-installation.ts'
import type { DiskThresholds } from './workspace-usage.ts'

/**
 * Execution container startup check (execution isolation plan 4.9), shared by the server and the real-DSH
 * acceptance probes so both run DSH the same way: check the execution image's toolchain, add the execution
 * container overlay, re-run the DSH preflight with it, and require DSH to schedule bash and write tools
 * exclusively (plan 3.7). Throws on any failure; the caller decides whether that makes the Runtime
 * unavailable (server) or aborts (probe). Never falls back to running DSH on the host.
 */
export async function startExecutionContainers(
  base: DshRuntimeInstallation,
  options: {
    projectRoot: string
    dataRoot: string
    image: string | undefined
    diskThresholds?: () => DiskThresholds
    /** 与首次 DSH 探针相同的预检预算；省略时保持历史 30 秒默认值。 */
    preflightTimeoutMs?: number
    /** 出站白名单（执行容器出站白名单方案 5.2）：未提供时执行容器一律不能联网。 */
    egress?: Pick<ExecutionEgressOptions, 'store' | 'uploadLimitBytes' | 'hostPorts'>
  },
): Promise<{ containers: AttemptExecutionContainers; installation: DshRuntimeInstallation; egress: ExecutionEgress | null }> {
  const user = resolveExecutionContainerUser()
  const egress = options.egress ? new ExecutionEgress({
    ...options.egress,
    image: options.image ?? '',
    user,
    directory: resolve(options.dataRoot, 'egress'),
    scriptDirectory: resolve(options.projectRoot, 'server/config/egress-proxy'),
  }) : null
  const containers = new AttemptExecutionContainers(new DockerExecutionBackend(), {
    image: options.image ?? '',
    user,
    ...(options.diskThresholds ? { diskThresholds: options.diskThresholds } : {}),
    ...(egress ? { egress } : {}),
  })
  await containers.preflight()
  // 出站启动失败不影响执行容器：只是本进程内所有 Attempt 不能联网（原因见健康检查与出站白名单页）。
  await egress?.start()
  const installation = await withExecutionContainerOverlay(base, { projectRoot: options.projectRoot })
  await preflightDshRuntime(installation, options.preflightTimeoutMs)
  const catalog = await new DshAcpRuntimeAdapter({
    runtimeId: 'execution-container-admission',
    runtimeRoot: resolve(options.dataRoot, 'dsh-attempts'),
    dshRepository: installation.home,
    process: installation.process,
  }).listTools()
  assertExclusiveToolScheduling(catalog)
  return { containers, installation, egress }
}
