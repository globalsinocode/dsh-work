import { randomUUID } from 'node:crypto'

import type { EgressAllowlistEntry } from '../../domain/execution-egress.ts'
import type { EgressAttemptSession } from '../../modules/egress/postgres-egress-allowlist-service.ts'
import { envelope, httpResult, readJsonBody, requireRequestIdentity, type RouteContext, type Router } from '../router.ts'

export interface EgressAllowlistPort {
  list(actorId: string): Promise<EgressAllowlistEntry[]>
  canEdit(actorId: string): Promise<boolean>
  runEgress(runId: string): Promise<Array<{ attemptId: string; attemptNo: number; egress: EgressAttemptSession | null }>>
  create(input: { host: unknown; ports: unknown; note?: unknown }, actorId: string, traceId: string): Promise<EgressAllowlistEntry>
  update(id: string, input: { ports: unknown; note?: unknown }, actorId: string, traceId: string): Promise<EgressAllowlistEntry>
  remove(id: string, actorId: string, traceId: string): Promise<void>
}

const root = '/api/admin/v1/platform-config/egress-allowlist'

function actor(context: RouteContext): string {
  return requireRequestIdentity(context, 'admin').userId
}

/**
 * 出站白名单（执行容器出站白名单方案 5.4）：路由归“平台配置”模块（查看按 `admin:config:read`），
 * 新增、编辑、删除由服务层在事务内只认平台管理员（EG1）。响应附带当前执行容器是否支持出站。
 */
export function registerEgressAllowlistRoutes(router: Router, service: EgressAllowlistPort, options: {
  /** 执行容器启动检查得出的出站可用性；不可用时页面仍可维护条目，运行不会出站。 */
  availability: () => { available: boolean; reason: string | null }
}) {
  router.get(root, async (_request, context) => envelope('admin', {
    entries: await service.list(actor(context)),
    canEdit: await service.canEdit(actor(context)),
    availability: options.availability(),
  }, 'postgres'))
  // 运行详情的出站连接（方案 5.4）：错误记录与 Session 列表共用，归运维模块（路由对照表 `error-records`）。
  router.get('/api/admin/v1/error-records/runs/:runId/egress', async (_request, context) => {
    actor(context)
    return envelope('admin', { attempts: await service.runEgress(context.params.runId ?? '') }, 'postgres')
  })
  router.post(root, async (request, context) => {
    const body = await readJsonBody<{ host?: unknown; ports?: unknown; note?: unknown }>(request) ?? {}
    return httpResult(201, envelope('admin', await service.create(
      { host: body.host, ports: body.ports, note: body.note }, actor(context), `trace-egress-${randomUUID()}`,
    ), 'postgres'))
  })
  router.patch(`${root}/:entryId`, async (request, context) => {
    const body = await readJsonBody<{ ports?: unknown; note?: unknown }>(request) ?? {}
    return envelope('admin', await service.update(
      context.params.entryId ?? '', { ports: body.ports, note: body.note }, actor(context), `trace-egress-${randomUUID()}`,
    ), 'postgres')
  })
  router.delete(`${root}/:entryId`, async (_request, context) => {
    await service.remove(context.params.entryId ?? '', actor(context), `trace-egress-${randomUUID()}`)
    return envelope('admin', { deleted: true }, 'postgres')
  })
}
