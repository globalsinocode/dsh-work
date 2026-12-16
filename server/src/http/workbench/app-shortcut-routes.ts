import type { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import type { PostgresAppShortcutService } from '../../modules/workbench/application/postgres-app-shortcut-service.ts'
import { envelope, requireRequestIdentity, sessionAuthorizationContext, type Router } from '../router.ts'

const basePath = '/api/workbench/v1'

type WorkbenchAccess = Pick<PostgresAuthorizationService, 'authorizeWorkbench'>
type AppShortcutStore = Pick<PostgresAppShortcutService, 'listByOwner' | 'deleteById'>

/**
 * 个人应用目录（功能规则 5.7）：仅读写当前登录员工本人的应用入口。
 * 删除不存在或属于他人的记录一律返回 404，避免暴露他人记录的存在性。
 */
export function registerAppShortcutRoutes(
  router: Router,
  shortcuts: AppShortcutStore,
  authorization?: WorkbenchAccess,
  adapter: 'postgres' | 'prototype-memory' = 'postgres',
) {
  const authorize = async (identity: ReturnType<typeof requireRequestIdentity>) => {
    await authorization?.authorizeWorkbench({ userId: identity.userId, ...sessionAuthorizationContext(identity) })
  }

  router.get(`${basePath}/app-shortcuts`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    await authorize(identity)
    return envelope('workbench', await shortcuts.listByOwner(identity.userId), adapter)
  })

  router.delete(`${basePath}/app-shortcuts/:shortcutId`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    await authorize(identity)
    return envelope('workbench', await shortcuts.deleteById(identity.userId, context.params['shortcutId'] ?? ''), adapter)
  })
}
