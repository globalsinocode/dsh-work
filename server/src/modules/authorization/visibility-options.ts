import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'

/** 可见范围选择器的候选（RO-S2）：有效部门（带上级，前端拼树）与在职员工（带主部门名）。 */
export interface VisibilityOptions {
  departments: Array<{ id: string; parentId: string | null; name: string }>
  /** departmentId：主部门（全公司根节点下直属的员工为 null），管理端按部门展开到人员。 */
  employees: Array<{ id: string; name: string; departmentId: string | null; departmentName: string | null }>
}

export async function listVisibilityOptions(database: DatabaseClient): Promise<VisibilityOptions> {
  const departments = await database<VisibilityOptions['departments']>`
    select id, parent_id as "parentId", case when parent_id is null then '全公司' else name end as name
      from org_departments
     where tenant_id = ${tenantId} and status = 'active'
     order by path, sort_order, name
  `
  const employees = await database<VisibilityOptions['employees']>`
    select u.id, u.display_name as name, d.id as "departmentId", d.name as "departmentName"
      from users u
      left join org_department_members m on m.tenant_id = u.tenant_id and m.user_id = u.id and m.is_primary
      left join org_departments d on d.tenant_id = m.tenant_id and d.id = m.department_id and d.status = 'active' and d.parent_id is not null
     where u.tenant_id = ${tenantId} and u.status = 'active'
     order by u.display_name, u.id
  `
  return { departments, employees }
}
