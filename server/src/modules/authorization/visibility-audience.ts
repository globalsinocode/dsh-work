import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { isEmptyVisibility, normalizeVisibility } from './resource-visibility.ts'

/** 一个可见范围覆盖的在职员工人数（去重），以及操作人本人是否在内。 */
export interface VisibilityAudience {
  userCount: number
  includesActor: boolean
}

/**
 * 预览可见范围覆盖的员工，口径与员工端“可以使用”的判定一致（`grantMatchesUserSql`）：
 * 全体员工、指定人员、所在有效部门（或其上级且含下级）。只统计在职账号；
 * 已删除的部门、已停用的人员略去不计。只读，不保存任何设置。
 * 管理端选择可见范围时据此提示“多少人可以使用、是否包含你”，避免管理员自己看不到刚发布的资源。
 */
export async function previewVisibilityAudience(database: DatabaseClient, input: unknown, actor: string): Promise<VisibilityAudience> {
  const visibility = await normalizeVisibility(database, input, '可见范围', { dropInactive: true })
  if (isEmptyVisibility(visibility)) return { userCount: 0, includesActor: false }
  const departments = JSON.stringify(visibility.departments)
  const [row] = await database<VisibilityAudience[]>`
    with chosen as (
      select d.id, d.path, c."includeDescendants" as include_descendants
        from jsonb_to_recordset(cast(${departments}::text as jsonb)) as c(id text, "includeDescendants" boolean)
        join org_departments d on d.tenant_id = ${tenantId} and d.id = c.id and d.status = 'active'
    )
    select count(*)::int as "userCount", coalesce(bool_or(u.id = ${actor}), false) as "includesActor"
      from users u
     where u.tenant_id = ${tenantId} and u.status = 'active'
       and (
         ${visibility.all}::boolean
         or u.id = any(${visibility.userIds}::text[])
         or exists (
           select 1 from org_department_members m
             join org_departments md on md.tenant_id = m.tenant_id and md.id = m.department_id and md.status = 'active'
             join chosen c on c.id = md.id or (c.include_descendants and left(md.path, length(c.path)) = c.path)
            where m.tenant_id = u.tenant_id and m.user_id = u.id
         )
       )
  `
  return { userCount: row?.userCount ?? 0, includesActor: row?.includesActor ?? false }
}
