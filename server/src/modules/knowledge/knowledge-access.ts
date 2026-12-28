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
 * 可见范围（5.3）：每位员工能看哪些知识库，一行一对（`user_id`、`knowledge_base_id`）。员工所属每个有效部门上的
 * 授权，加上其上级部门中勾选了“包含下级”的授权；再加上管理员授给“全体员工”或直接授给本人的可见范围
 * （RO-S2，VIS-03），本人担任维护人的知识库（RO-S5b），以及 `owner_user_id` 为本人的个人库（WK7）。只用有效的部门
 * 与授权；没有部门的员工没有部门库，但仍能看到自己的个人库。`among` 限定算哪些员工。
 */
function visibleBasesSql(database: DatabaseClient, among: (userId: ReturnType<DatabaseClient>) => ReturnType<DatabaseClient>) {
  return database`
    select m.user_id, g.knowledge_base_id
      from org_department_members m
      join org_departments d on d.tenant_id = m.tenant_id and d.id = m.department_id and d.status = 'active'
      join external_knowledge_base_grants g on g.tenant_id = m.tenant_id and g.status = 'active'
      join org_departments gd on gd.tenant_id = g.tenant_id and gd.id = g.department_id and gd.status = 'active'
     where m.tenant_id = ${tenantId} and ${among(database`m.user_id`)}
       and (gd.id = d.id or (g.include_descendants and left(d.path, length(gd.path)) = gd.path))
    union
    select owned.owner_user_id, owned.id
      from external_knowledge_bases owned
     where owned.tenant_id = ${tenantId} and ${among(database`owned.owner_user_id`)}
    union
    select u.id, v.resource_id
      from resource_visibility_grants v
      join users u on u.tenant_id = v.tenant_id and u.status = 'active' and ${among(database`u.id`)}
     where v.tenant_id = ${tenantId} and v.resource_type = 'knowledge_base'
       and (v.subject_type = 'all' or (v.subject_type = 'user' and v.subject_id = u.id))
    union
    select u.id, mt.knowledge_base_id
      from external_knowledge_base_maintainers mt
      join users u on u.tenant_id = mt.tenant_id and u.id = mt.user_id and u.status = 'active'
     where mt.tenant_id = ${tenantId} and ${among(database`mt.user_id`)}
  `
}

/** 一位员工可见的知识库 ID。 */
export function visibleBaseIdsSql(database: DatabaseClient, userId: string) {
  return database`select visible.knowledge_base_id from (${visibleBasesSql(database, column => database`${column} = ${userId}`)}) visible`
}

/**
 * SQL 条件：群里在职的员工成员都能看知识库 `kb`（群聊协作方案 8.7）。停用的员工仍留在成员表里，不算。
 * `joining` 是准备加入的员工，一并计算；`base` 是外层查询中知识库 ID 的列。
 */
export function visibleToAllMembersSql(database: DatabaseClient, workspaceId: string, joining: string[] = [], base: ReturnType<DatabaseClient> = database`kb.id`) {
  const members = database`
    select u.id from users u
     where u.tenant_id = ${tenantId} and u.status = 'active' and (u.id = any(${joining}) or exists (
       select 1 from workspace_members wm
        where wm.tenant_id = u.tenant_id and wm.workspace_id = ${workspaceId} and wm.user_id = u.id
     ))
  `
  return database`not exists (
    select 1 from (${members}) member
     where (member.id, ${base}) not in (${visibleBasesSql(database, column => database`${column} in (${members})`)})
  )`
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
