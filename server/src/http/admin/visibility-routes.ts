import type { VisibilityOptions } from '../../modules/authorization/visibility-options.ts'
import type { VisibilityAudience } from '../../modules/authorization/visibility-audience.ts'
import { envelope, requireRequestIdentity, routeValidationFailed, type Router } from '../router.ts'

/**
 * 可见范围选择器的候选（角色与组织架构方案 RO5，RO-S2）。Agent、Skill、知识库共用；
 * 任一模块管理员可读，只返回部门名与员工姓名，不需另授组织架构的查看权限。
 */
export function registerVisibilityRoutes(
  router: Router,
  options: {
    list(): Promise<VisibilityOptions>
    /** 预览可见范围覆盖的在职员工人数与操作人本人是否在内；未提供时不注册该接口。 */
    audience?(visibility: unknown, actor: string): Promise<VisibilityAudience>
  },
  adapter: 'postgres' | 'prototype-memory' = 'postgres',
) {
  router.get('/api/admin/v1/visibility-options', async () => envelope('admin', await options.list(), adapter))
  const audience = options.audience
  if (audience) {
    // 只读预览：可见范围以 JSON 放在查询参数 visibility 中（GET，任一模块管理员可读）。
    router.get('/api/admin/v1/visibility-options/audience', async (_request, context) => {
      let visibility: unknown
      try {
        visibility = JSON.parse(context.url.searchParams.get('visibility') ?? '')
      } catch {
        throw routeValidationFailed('可见范围参数无效')
      }
      return envelope('admin', await audience(visibility, requireRequestIdentity(context, 'admin').userId), adapter)
    })
  }
}
