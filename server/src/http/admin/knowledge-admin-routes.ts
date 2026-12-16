import type { IncomingMessage } from 'node:http'

import type { PostgresKnowledgeAdminService } from '../../modules/knowledge/postgres-knowledge-admin-service.ts'
import { notFound, RequestError } from '../../domain/request-errors.ts'
import { envelope, readJsonBody, requireRequestIdentity, routeValidationFailed, type Router } from '../router.ts'

const basePath = '/api/admin/v1/knowledge'

type KnowledgeAdminStore = Pick<
  PostgresKnowledgeAdminService,
  'overview' | 'updateConnection' | 'testConnection' | 'verifyEmbeddingModel' | 'listBases' | 'departments'
  | 'createBase' | 'updateOwner' | 'addGrant' | 'setAudience' | 'setMaintainers' | 'revokeGrant' | 'deleteBase' | 'restoreBase'
> & Partial<Pick<PostgresKnowledgeAdminService, 'moveBase' | 'reconcileBase' | 'listDeletingBases'>>

/** 原型内存实现可能还没有树/对账能力：路由显式拒绝，而不是静默走错分支。 */
const unsupported = () => notFound('当前适配器不支持知识库树与删除对账接口')

/**
 * 管理端“企业知识库”（功能规则第 11 节，WK-S3）。读取需要管理读权限，写入由服务层再按平台管理员
 * 校验。API Key 只写不读：读取接口只返回末四位与到期时间。
 */
export function registerKnowledgeAdminRoutes(
  router: Router,
  knowledge: KnowledgeAdminStore,
  adapter: 'postgres' | 'prototype-memory' = 'postgres',
) {
  const actor = (context: Parameters<typeof requireRequestIdentity>[0]) => requireRequestIdentity(context, 'admin').userId
  const ok = <T>(data: T) => envelope('admin', data, adapter)

  router.get(basePath, async () => ok(await knowledge.overview()))

  router.put(`${basePath}/connection`, async (request, context) => {
    const body = await readJsonBody<Record<string, unknown>>(request)
    if (typeof body.baseUrl !== 'string') throw routeValidationFailed('baseUrl 必须为字符串')
    if (typeof body.enabled !== 'boolean') throw routeValidationFailed('enabled 必须为布尔值')
    return ok(await knowledge.updateConnection(actor(context), {
      baseUrl: body.baseUrl,
      enabled: body.enabled,
      ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
      ...(body.credentialExpiresAt === null || typeof body.credentialExpiresAt === 'string' ? { credentialExpiresAt: body.credentialExpiresAt } : {}),
      ...(body.embeddingModelId === null || typeof body.embeddingModelId === 'string' ? { embeddingModelId: body.embeddingModelId } : {}),
    }))
  })

  router.post(`${basePath}/connection/test`, async (request, context) => {
    const body = await readJsonBody<Record<string, unknown>>(request)
    return ok(await knowledge.testConnection(actor(context), {
      ...(typeof body.baseUrl === 'string' && body.baseUrl ? { baseUrl: body.baseUrl } : {}),
      ...(typeof body.apiKey === 'string' && body.apiKey ? { apiKey: body.apiKey } : {}),
    }))
  })

  router.post(`${basePath}/connection/verify-embedding-model`, async (request, context) => {
    const body = await readJsonBody<Record<string, unknown>>(request)
    if (typeof body.embeddingModelId !== 'string') throw routeValidationFailed('embeddingModelId 必须为字符串')
    return ok(await knowledge.verifyEmbeddingModel(actor(context), {
      embeddingModelId: body.embeddingModelId,
      ...(typeof body.baseUrl === 'string' && body.baseUrl ? { baseUrl: body.baseUrl } : {}),
      ...(typeof body.apiKey === 'string' && body.apiKey ? { apiKey: body.apiKey } : {}),
    }))
  })

  // 受控视图：`scope=personal`（平台管理员个人库治理，只读）与 `status=deleting`（删除占位对账）单独读取；
  // 普通列表仍排除个人库（非平台管理员）与 deleting。服务层校验平台管理员。
  router.get(`${basePath}/bases`, async (_request, context) => {
    const status = context.url.searchParams.get('status')
    const scope = context.url.searchParams.get('scope')
    if (status !== null && status !== 'deleting') throw routeValidationFailed('status 只支持 deleting')
    if (scope !== null && scope !== 'personal') throw routeValidationFailed('scope 只支持 personal')
    return ok(await knowledge.listBases(actor(context), {
      ...(status === 'deleting' ? { status: 'deleting' as const } : {}),
      ...(scope === 'personal' ? { scope: 'personal' as const } : {}),
    }))
  })

  // 受控对账视图（仅平台管理员，服务层校验）：只读展示删除占位的固定/当前连接修订与凭据版本匹配。
  router.get(`${basePath}/bases/deleting`, async (_request, context) => {
    if (!knowledge.listDeletingBases) throw unsupported()
    return ok(await knowledge.listDeletingBases(actor(context)))
  })

  router.get(`${basePath}/departments`, async () => ok(await knowledge.departments()))

  router.post(`${basePath}/bases`, async (request, context) => {
    const body = await readJsonBody<Record<string, unknown>>(request)
    if ('ownerUserId' in body || 'scope' in body) throw routeValidationFailed('管理端只能新建部门库，不能指定 ownerUserId 或 scope')
    if (typeof body.name !== 'string') throw routeValidationFailed('name 必须为字符串')
    if (body.parentId !== undefined && body.parentId !== null && typeof body.parentId !== 'string') {
      throw routeValidationFailed('parentId 必须为字符串或 null')
    }
    const parentId = typeof body.parentId === 'string' && body.parentId ? body.parentId : null
    if (!parentId && typeof body.ownerDepartmentId !== 'string') throw routeValidationFailed('新建顶级知识库须提供 ownerDepartmentId')
    if (body.ownerDepartmentId !== undefined && typeof body.ownerDepartmentId !== 'string') {
      throw routeValidationFailed('ownerDepartmentId 必须为字符串')
    }
    return ok(await knowledge.createBase(actor(context), {
      name: body.name,
      ...(typeof body.ownerDepartmentId === 'string' ? { ownerDepartmentId: body.ownerDepartmentId } : {}),
      ...(typeof body.description === 'string' ? { description: body.description } : {}),
      parentId,
    }))
  })

  // 调整上级（D1）：管理端只维护部门库树；parentId=null 表示设为顶级库。
  router.post(`${basePath}/bases/:knowledgeBaseId/move`, async (request, context) => {
    if (!knowledge.moveBase) throw unsupported()
    const body = await readJsonBody<Record<string, unknown>>(request)
    if (!('parentId' in body)) throw routeValidationFailed('parentId 必须提供（null 表示设为顶级库）')
    if (body.parentId !== null && typeof body.parentId !== 'string') throw routeValidationFailed('parentId 必须为字符串或 null')
    const parentId = typeof body.parentId === 'string' && body.parentId ? body.parentId : null
    return ok(await knowledge.moveBase(actor(context), context.params['knowledgeBaseId'] ?? '', parentId))
  })

  // 受控对账（仅平台管理员，服务层校验）：重试/旧实例证据收敛，不提供通用改状态接口。
  // 前端契约按 KnowledgeAdminBaseList：返回管理端列表，`reconcile` 附本次收敛结果（status/changed/detail）。
  // 不带 outcome 时默认为 retry（前端“对账收敛”按钮只发空 POST）。
  router.post(`${basePath}/bases/:knowledgeBaseId/reconcile`, async (request, context) => {
    if (!knowledge.reconcileBase) throw unsupported()
    const body = await readOptionalJsonBody(request)
    const outcome = body.outcome ?? 'retry'
    if (outcome !== 'retry' && outcome !== 'verified_deleted') {
      throw routeValidationFailed('outcome 必须为 retry 或 verified_deleted')
    }
    if (body.evidence !== undefined && typeof body.evidence !== 'string') throw routeValidationFailed('evidence 必须为字符串')
    if (body.confirmed !== undefined && typeof body.confirmed !== 'boolean') throw routeValidationFailed('confirmed 必须为布尔值')
    const actorId = actor(context)
    const result = await knowledge.reconcileBase(actorId, context.params['knowledgeBaseId'] ?? '', {
      outcome,
      ...(typeof body.evidence === 'string' ? { evidence: body.evidence } : {}),
      ...(typeof body.confirmed === 'boolean' ? { confirmed: body.confirmed } : {}),
    })
    return ok({ ...(await knowledge.listBases(actorId)), reconcile: result })
  })

  router.patch(`${basePath}/bases/:knowledgeBaseId`, async (request, context) => {
    const body = await readJsonBody<Record<string, unknown>>(request)
    if ('ownerUserId' in body || 'scope' in body) throw routeValidationFailed('归属由服务端管理，不能指定 ownerUserId 或 scope')
    if (typeof body.ownerDepartmentId !== 'string') throw routeValidationFailed('ownerDepartmentId 必须为字符串')
    if (body.convertToDepartment !== undefined && typeof body.convertToDepartment !== 'boolean') {
      throw routeValidationFailed('convertToDepartment 必须为布尔值')
    }
    return ok(await knowledge.updateOwner(
      actor(context), context.params['knowledgeBaseId'] ?? '', body.ownerDepartmentId, body.convertToDepartment === true,
    ))
  })

  router.delete(`${basePath}/bases/:knowledgeBaseId`, async (_request, context) =>
    ok(await knowledge.deleteBase(actor(context), context.params['knowledgeBaseId'] ?? '')))

  // 功能规则第 11 节：恢复“原连接已更换”的知识库，服务层先确认当前连接中存在该知识库。
  router.post(`${basePath}/bases/:knowledgeBaseId/restore`, async (_request, context) =>
    ok(await knowledge.restoreBase(actor(context), context.params['knowledgeBaseId'] ?? '')))

  router.post(`${basePath}/bases/:knowledgeBaseId/grants`, async (request, context) => {
    const body = await readJsonBody<Record<string, unknown>>(request)
    if (typeof body.departmentId !== 'string') throw routeValidationFailed('departmentId 必须为字符串')
    if (body.includeDescendants !== undefined && typeof body.includeDescendants !== 'boolean') throw routeValidationFailed('includeDescendants 必须为布尔值')
    return ok(await knowledge.addGrant(actor(context), context.params['knowledgeBaseId'] ?? '', {
      departmentId: body.departmentId,
      ...(typeof body.includeDescendants === 'boolean' ? { includeDescendants: body.includeDescendants } : {}),
    }))
  })

  // RO-S2（VIS-03）：全体员工与指定人员；部门授权仍走上面的 grants。
  router.put(`${basePath}/bases/:knowledgeBaseId/audience`, async (request, context) => {
    const body = await readJsonBody<Record<string, unknown>>(request)
    if (typeof body.allEmployees !== 'boolean') throw routeValidationFailed('allEmployees 必须为布尔值')
    if (!Array.isArray(body.userIds) || body.userIds.some(id => typeof id !== 'string')) throw routeValidationFailed('userIds 必须为字符串数组')
    return ok(await knowledge.setAudience(actor(context), context.params['knowledgeBaseId'] ?? '', {
      allEmployees: body.allEmployees, userIds: body.userIds as string[],
    }))
  })

  // RO-S5b（RO8）：维护人在员工端管理该知识库的文档，整体替换。
  router.put(`${basePath}/bases/:knowledgeBaseId/maintainers`, async (request, context) => {
    const body = await readJsonBody<Record<string, unknown>>(request)
    if (!Array.isArray(body.userIds) || body.userIds.some(id => typeof id !== 'string')) throw routeValidationFailed('userIds 必须为字符串数组')
    return ok(await knowledge.setMaintainers(actor(context), context.params['knowledgeBaseId'] ?? '', body.userIds as string[]))
  })

  router.delete(`${basePath}/bases/:knowledgeBaseId/grants/:grantId`, async (_request, context) =>
    ok(await knowledge.revokeGrant(actor(context), context.params['knowledgeBaseId'] ?? '', context.params['grantId'] ?? '')))
}

/**
 * 受控对账允许空 POST（前端“对账收敛”按钮不带请求体，默认 retry）；其余空体错误照常抛出。
 * 只在空请求体（readJsonBody 抛 409）时回退为 `{}`，不吞掉超大/非法请求体错误。
 */
async function readOptionalJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  try {
    return await readJsonBody<Record<string, unknown>>(request)
  } catch (error) {
    if (error instanceof RequestError && error.status === 409) return {}
    throw error
  }
}
