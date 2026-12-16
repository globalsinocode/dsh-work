import { randomUUID } from 'node:crypto'

import { tenantId } from '../domain/tenant.ts'
import type { DatabaseClient, DatabaseTransaction } from '../infrastructure/postgres/database.ts'
import type { VisibilityResourceType } from '../modules/authorization/resource-visibility.ts'

/**
 * 测试夹具：按旧的“可见角色”写法设置可见范围（RO-S2），转换规则与迁移 0157 相同：
 * 含员工角色即全体员工；其余角色换成当前在职的持有人；空列表即无人可见。
 */
export async function grantRoleVisibility(
  sql: DatabaseClient | DatabaseTransaction,
  type: VisibilityResourceType,
  resourceId: string,
  roleIds: readonly string[],
) {
  await sql`
    delete from resource_visibility_grants
     where tenant_id = ${tenantId} and resource_type = ${type} and resource_id = ${resourceId}
  `
  if (roleIds.includes('role-employee')) {
    await sql`
      insert into resource_visibility_grants (id, tenant_id, resource_type, resource_id, subject_type, subject_id)
      values (${`visibility-${randomUUID()}`}, ${tenantId}, ${type}, ${resourceId}, 'all', null)
    `
    return
  }
  if (!roleIds.length) return
  await sql`
    insert into resource_visibility_grants (id, tenant_id, resource_type, resource_id, subject_type, subject_id)
    select 'visibility-' || gen_random_uuid()::text, ${tenantId}, ${type}, ${resourceId}, 'user', holders.user_id
      from (
        select distinct ur.user_id
          from user_roles ur
          join users u on u.tenant_id = ur.tenant_id and u.id = ur.user_id and u.status = 'active'
         where ur.tenant_id = ${tenantId} and ur.role_id in ${sql([...roleIds])}
           and (ur.valid_until is null or ur.valid_until > now())
      ) holders
  `
}

/** 全体员工可见。 */
export function grantAllVisibility(sql: DatabaseClient | DatabaseTransaction, type: VisibilityResourceType, resourceId: string) {
  return grantRoleVisibility(sql, type, resourceId, ['role-employee'])
}
