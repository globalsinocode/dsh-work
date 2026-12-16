import { hasAdminModuleAccess } from '../../domain/admin-permissions.ts'
import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { LOCAL_PERMISSIONS } from '../identity/types.ts'


/**
 * 知识库权限（RO8，RO-S5b）：查看只看可见范围；维护文档的是每个知识库指定的维护人；
 * 新建、改名、调整可见部门、删除知识库属于知识库模块管理员（`admin:knowledge:write`）。
 * 原 `knowledge:view|docs|bases` 权限码已删除。
 */
export type KnowledgeLevel = 'none' | 'view' | 'bases'

/**
 * 员工可见的知识库 ID（5.3）：员工所属每个有效部门上的授权，加上其上级部门中勾选了
 * “包含下级”的授权；再加上管理员授给“全体员工”或直接授给本人的可见范围（RO-S2，VIS-03），
 * 本人担任维护人的知识库（RO-S5b），以及 `owner_user_id` 为当前员工的个人库（WK7）。只用有效的部门与授权；
 * 没有部门的员工没有部门库，但仍能看到自己的个人库。
 */
export function visibleBaseIdsSql(database: DatabaseClient, userId: string) {
  return database`
    select g.knowledge_base_id
      from org_department_members m
      join org_departments d on d.tenant_id = m.tenant_id and d.id = m.department_id and d.status = 'active'
      join external_knowledge_base_grants g on g.tenant_id = m.tenant_id and g.status = 'active'
      join org_departments gd on gd.tenant_id = g.tenant_id and gd.id = g.department_id and gd.status = 'active'
     where m.tenant_id = ${tenantId} and m.user_id = ${userId}
       and (gd.id = d.id or (g.include_descendants and left(d.path, length(gd.path)) = gd.path))
    union
    select kb.id
      from external_knowledge_bases kb
     where kb.tenant_id = ${tenantId} and kb.owner_user_id = ${userId}
    union
    select v.resource_id
      from resource_visibility_grants v
      join users u on u.tenant_id = v.tenant_id and u.id = ${userId} and u.status = 'active'
     where v.tenant_id = ${tenantId} and v.resource_type = 'knowledge_base'
       and (v.subject_type = 'all' or (v.subject_type = 'user' and v.subject_id = ${userId}))
    union
    select mt.knowledge_base_id
      from external_knowledge_base_maintainers mt
      join users u on u.tenant_id = mt.tenant_id and u.id = mt.user_id and u.status = 'active'
     where mt.tenant_id = ${tenantId} and mt.user_id = ${userId}
  `
}

/**
 * 员工的知识库权限：在职且有员工端准入为“查看”（具体能看哪些由可见范围决定）；
 * 另持有知识库模块修改权限的为“管理知识库”。
 */
export async function knowledgeLevelOf(database: DatabaseClient, userId: string): Promise<KnowledgeLevel> {
  const [row] = await database<{ permissions: string[] | null }[]>`
    select array_agg(distinct permission.value) as permissions
      from users u
      join user_roles ur on ur.tenant_id = u.tenant_id and ur.user_id = u.id
       and (ur.valid_until is null or ur.valid_until > now())
      join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id and r.status = 'active'
      cross join lateral jsonb_array_elements_text(coalesce(r.permissions, '[]')) permission(value)
     where u.tenant_id = ${tenantId} and u.id = ${userId} and u.status = 'active'
  `
  const permissions = row?.permissions ?? []
  if (!permissions.includes(LOCAL_PERMISSIONS.workbenchUse)) return 'none'
  return hasAdminModuleAccess(permissions, 'knowledge', 'write') ? 'bases' : 'view'
}

/** SQL 条件：该员工当前有员工端准入（在职、持有 `workbench:use`），即可检索自己可见的知识库。 */
export function employeeCanRetrieveSql(database: DatabaseClient, userId: string) {
  return database`exists (
    select 1 from users u
      join user_roles ur on ur.tenant_id = u.tenant_id and ur.user_id = u.id
       and (ur.valid_until is null or ur.valid_until > now())
      join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id and r.status = 'active'
     where u.tenant_id = ${tenantId} and u.id = ${userId} and u.status = 'active'
       and r.permissions ? ${LOCAL_PERMISSIONS.workbenchUse}
  )`
}
