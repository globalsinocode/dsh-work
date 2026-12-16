import { randomUUID } from 'node:crypto'

import type { PendingQuery, Row } from 'postgres'

import { invalidRequest } from '../../domain/request-errors.ts'
import type { ResourceVisibility } from '../../domain/types.ts'
import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'

/**
 * 可见范围（角色与组织架构权限方案 RO5，RO-S2）：Agent、Skill、企业知识库共用一套规则。
 * 全体员工，或部门（默认含下级）与指定人员的组合。每次请求实时计算，只计有效部门；
 * 账号是否在职、是否有员工端准入由调用方另行检查。
 *
 * 企业知识库的部门授权仍在 external_knowledge_base_grants（含员工授予的），本表只为知识库补充
 * 全体员工与指定人员；Agent、Skill 的全部可见范围都在本表。
 */
export type VisibilityResourceType = 'agent' | 'skill' | 'knowledge_base'

export type Visibility = ResourceVisibility

export interface VisibilityInput {
  all?: boolean
  departments?: Array<{ id: string; includeDescendants?: boolean }>
  userIds?: string[]
}

type Sql = DatabaseClient | DatabaseTransaction

const MAX_ENTRIES = 500

export const emptyVisibility = (): Visibility => ({ all: false, departments: [], users: [] })

/** 审计与提示用的文字描述，例如“销售部（含下级）、林岚”。 */
export function describeVisibility(value: Visibility) {
  if (value.all) return '全体员工'
  const parts = [
    ...value.departments.map(item => item.includeDescendants ? `${item.name}（含下级）` : item.name),
    ...value.users.map(item => item.name),
  ]
  return parts.length ? parts.join('、') : '无人'
}

/** SQL 条件：本表中别名为 `alias` 的授权对该员工生效。 */
export function grantMatchesUserSql(sql: Sql, alias: string, userId: string | PendingQuery<Row[]>) {
  const g = sql(alias)
  return sql`(
    ${g}.subject_type = 'all'
    or (${g}.subject_type = 'user' and ${g}.subject_id = ${userId})
    or (${g}.subject_type = 'department' and exists (
      select 1 from org_department_members vm
        join org_departments vd on vd.tenant_id = vm.tenant_id and vd.id = vm.department_id and vd.status = 'active'
        join org_departments vgd on vgd.tenant_id = ${g}.tenant_id and vgd.id = ${g}.subject_id and vgd.status = 'active'
       where vm.tenant_id = ${g}.tenant_id and vm.user_id = ${userId}
         and (vgd.id = vd.id or (${g}.include_descendants and left(vd.path, length(vgd.path)) = vgd.path))
    ))
  )`
}

function grantMatchesUser(sql: Sql, alias: string, userId: string | PendingQuery<Row[]>) {
  return grantMatchesUserSql(sql, alias, userId)
}

/** 子查询：该员工可见的某类资源 ID。 */
export function visibleResourceIdsSql(sql: Sql, type: VisibilityResourceType, userId: string) {
  return sql`
    select vg.resource_id from resource_visibility_grants vg
     where vg.tenant_id = ${tenantId} and vg.resource_type = ${type} and ${grantMatchesUser(sql, 'vg', userId)}
  `
}

/** SQL 条件：`resourceIdColumn`（如 a.id）对该员工可见。 */
export function visibleToUserSql(sql: Sql, type: VisibilityResourceType, resourceIdColumn: string, userId: string) {
  return sql`exists (
    select 1 from resource_visibility_grants vg
     where vg.tenant_id = ${tenantId} and vg.resource_type = ${type}
       and vg.resource_id = ${sql(resourceIdColumn)} and ${grantMatchesUser(sql, 'vg', userId)}
  )`
}

export async function isVisibleToUser(sql: Sql, type: VisibilityResourceType, resourceId: string, userId: string) {
  const [row] = await sql<{ visible: boolean }[]>`
    select exists (
      select 1 from resource_visibility_grants vg
       where vg.tenant_id = ${tenantId} and vg.resource_type = ${type} and vg.resource_id = ${resourceId}
         and ${grantMatchesUser(sql, 'vg', userId)}
    ) as visible
  `
  return Boolean(row?.visible)
}

/** 读取若干资源的可见范围；没有任何授权的资源返回空范围（无人可见）。 */
export async function readVisibility(sql: Sql, type: VisibilityResourceType, resourceIds: string[]): Promise<Map<string, Visibility>> {
  const result = new Map(resourceIds.map(id => [id, emptyVisibility()]))
  if (!resourceIds.length) return result
  const rows = await sql<{
    resourceId: string; subjectType: 'all' | 'department' | 'user'; subjectId: string | null
    includeDescendants: boolean; name: string | null; active: boolean
  }[]>`
    select g.resource_id as "resourceId", g.subject_type as "subjectType", g.subject_id as "subjectId",
           g.include_descendants as "includeDescendants",
           coalesce(d.name, u.display_name, g.subject_id) as name,
           case g.subject_type when 'department' then coalesce(d.status = 'active', false)
                               when 'user' then coalesce(u.status = 'active', false) else true end as active
      from resource_visibility_grants g
      left join org_departments d on g.subject_type = 'department' and d.tenant_id = g.tenant_id and d.id = g.subject_id
      left join users u on g.subject_type = 'user' and u.tenant_id = g.tenant_id and u.id = g.subject_id
     where g.tenant_id = ${tenantId} and g.resource_type = ${type} and g.resource_id in ${sql(resourceIds)}
     order by g.created_at, g.id
  `
  for (const row of rows) {
    const entry = result.get(row.resourceId)!
    if (row.subjectType === 'all') entry.all = true
    else if (row.subjectType === 'department') {
      entry.departments.push({ id: row.subjectId!, name: row.name ?? row.subjectId!, includeDescendants: row.includeDescendants, active: row.active })
    } else entry.users.push({ id: row.subjectId!, name: row.name ?? row.subjectId!, active: row.active })
  }
  return result
}

export async function readOneVisibility(sql: Sql, type: VisibilityResourceType, resourceId: string) {
  return (await readVisibility(sql, type, [resourceId])).get(resourceId)!
}

export interface NormalizedVisibility {
  all: boolean
  departments: Array<{ id: string; includeDescendants: boolean }>
  userIds: string[]
}

/**
 * 校验并规整提交的可见范围：全体员工时忽略部门与人员；部门须有效，人员须存在且在职。
 * `dropInactive` 用于只读预览：已删除的部门、已停用的人员直接略去（员工端判定同样忽略它们），不报错。
 */
export async function normalizeVisibility(
  sql: Sql, input: unknown, label = '可见范围', options: { dropInactive?: boolean } = {},
): Promise<NormalizedVisibility> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidRequest(`${label}参数无效`)
  const value = input as VisibilityInput
  if (value.all !== undefined && typeof value.all !== 'boolean') throw invalidRequest(`${label}参数无效`)
  if (value.all) return { all: true, departments: [], userIds: [] }
  const departments = value.departments ?? []
  const userIds = value.userIds ?? []
  if (!Array.isArray(departments) || !Array.isArray(userIds)
    || departments.length + userIds.length > MAX_ENTRIES
    || departments.some(item => !item || typeof item.id !== 'string' || !item.id.trim()
      || (item.includeDescendants !== undefined && typeof item.includeDescendants !== 'boolean'))
    || userIds.some(id => typeof id !== 'string' || !id.trim())) {
    throw invalidRequest(`${label}参数无效`)
  }
  const byDepartment = new Map<string, boolean>()
  for (const item of departments) byDepartment.set(item.id.trim(), item.includeDescendants ?? true)
  let people = [...new Set(userIds.map(id => id.trim()))]
  if (byDepartment.size) {
    const found = await sql<{ id: string }[]>`
      select id from org_departments where tenant_id = ${tenantId} and status = 'active' and id in ${sql([...byDepartment.keys()])}
    `
    if (options.dropInactive) {
      const active = new Set(found.map(row => row.id))
      for (const id of [...byDepartment.keys()]) if (!active.has(id)) byDepartment.delete(id)
    } else if (found.length !== byDepartment.size) throw invalidRequest(`${label}包含不存在或已删除的部门`)
  }
  if (people.length) {
    const found = await sql<{ id: string }[]>`
      select id from users where tenant_id = ${tenantId} and status = 'active' and id in ${sql(people)}
    `
    if (options.dropInactive) {
      const active = new Set(found.map(row => row.id))
      people = people.filter(id => active.has(id))
    } else if (found.length !== people.length) throw invalidRequest(`${label}包含不存在或已停用的人员`)
  }
  return {
    all: false,
    departments: [...byDepartment.entries()].map(([id, includeDescendants]) => ({ id, includeDescendants })).sort((a, b) => a.id.localeCompare(b.id)),
    userIds: people.sort(),
  }
}

export function isEmptyVisibility(value: NormalizedVisibility) {
  return !value.all && !value.departments.length && !value.userIds.length
}

/** 当前已存的可见范围，规整为可比较的形状。 */
export async function readNormalizedVisibility(sql: Sql, type: VisibilityResourceType, resourceId: string): Promise<NormalizedVisibility> {
  const current = await readOneVisibility(sql, type, resourceId)
  return {
    all: current.all,
    departments: current.departments.map(item => ({ id: item.id, includeDescendants: item.includeDescendants })).sort((a, b) => a.id.localeCompare(b.id)),
    userIds: current.users.map(item => item.id).sort(),
  }
}

/** 比较两个可见范围：新范围是否让此前看不到的人可能看到（用于“放宽才复核”）。 */
export function visibilityWidened(before: NormalizedVisibility, after: NormalizedVisibility) {
  if (after.all) return !before.all
  if (before.all) return false
  const departments = new Map(before.departments.map(item => [item.id, item.includeDescendants]))
  return after.departments.some(item => !departments.has(item.id) || (item.includeDescendants && !departments.get(item.id)))
    || after.userIds.some(id => !before.userIds.includes(id))
}

export function visibilityDiff(before: NormalizedVisibility, after: NormalizedVisibility) {
  const key = (item: { id: string; includeDescendants: boolean }) => `${item.id}${item.includeDescendants ? '' : ':only'}`
  const beforeDepartments = new Set(before.departments.map(key))
  const afterDepartments = new Set(after.departments.map(key))
  return {
    all: before.all === after.all ? undefined : { from: before.all, to: after.all },
    departments: {
      added: [...afterDepartments].filter(item => !beforeDepartments.has(item)),
      removed: [...beforeDepartments].filter(item => !afterDepartments.has(item)),
    },
    users: {
      added: after.userIds.filter(id => !before.userIds.includes(id)),
      removed: before.userIds.filter(id => !after.userIds.includes(id)),
    },
  }
}

/**
 * 整体替换某资源的可见范围（只操作本表）。企业知识库只经本函数保存全体员工与指定人员，
 * 部门授权仍走知识库自己的授权表，因此知识库调用时须传 departments 为空。
 */
export async function replaceVisibility(
  transaction: DatabaseTransaction,
  type: VisibilityResourceType,
  resourceId: string,
  value: NormalizedVisibility,
  actorId: string | null,
) {
  await transaction`
    delete from resource_visibility_grants
     where tenant_id = ${tenantId} and resource_type = ${type} and resource_id = ${resourceId}
  `
  const rows = [
    ...(value.all ? [{ subject_type: 'all', subject_id: null as string | null, include_descendants: true }] : []),
    ...value.departments.map(item => ({ subject_type: 'department', subject_id: item.id as string | null, include_descendants: item.includeDescendants })),
    ...value.userIds.map(id => ({ subject_type: 'user', subject_id: id as string | null, include_descendants: true })),
  ]
  if (!rows.length) return
  await transaction`
    insert into resource_visibility_grants ${transaction(rows.map(row => ({
      id: `visibility-${randomUUID()}`, tenant_id: tenantId, resource_type: type, resource_id: resourceId,
      granted_by: actorId, ...row,
    })))}
  `
}

/**
 * 可见范围内在职员工持有的、启用且非管理类的角色（RO-S2 期间的“员工侧上限”）。
 * 管理类角色不会因员工持有而进入 Agent 的验证上限。
 */
export async function audienceRoleIds(sql: Sql, type: 'agent' | 'skill', resourceId: string): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    select distinct r.id
      from users u
      join user_roles ur on ur.tenant_id = u.tenant_id and ur.user_id = u.id
       and (ur.valid_until is null or ur.valid_until > now())
      join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id and r.status = 'active'
     where u.tenant_id = ${tenantId} and u.status = 'active'
       and not exists (
         select 1 from jsonb_array_elements_text(coalesce(r.permissions, '[]'::jsonb)) permission(code)
          where permission.code like 'admin:%' or permission.code like 'audit:%' or permission.code like 'data-protection:%'
       )
       and exists (
         select 1 from resource_visibility_grants vg
          where vg.tenant_id = u.tenant_id and vg.resource_type = ${type} and vg.resource_id = ${resourceId}
            and ${grantMatchesUser(sql, 'vg', sql`u.id`)}
       )
     order by r.id
  `
  return rows.map(row => row.id)
}

/** 读到的可见范围转成写入时的参数形状（编辑时原样回传用）。 */
export function toVisibilityInput(value: Visibility): VisibilityInput {
  return {
    all: value.all,
    departments: value.departments.map(item => ({ id: item.id, includeDescendants: item.includeDescendants })),
    userIds: value.users.map(item => item.id),
  }
}
