import type { PendingQuery, Row } from 'postgres'

import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import type { VisibilityResourceType } from './resource-visibility.ts'

/**
 * “可见资源 / 可以使用”（RO-S4b）：从部门或员工反查哪些 Agent、Skill、企业知识库对其可见，以及经由哪条可见范围。
 * 只读，规则与可见范围本身一致（resource-visibility.ts、knowledge-access.ts）：只计有效部门；
 * Agent 与 Skill 只列已发布的，知识库只列可用的。部门视图不含“指定人员”授权，员工视图含。
 */
export type VisibleResourceReason =
  | { kind: 'all' }
  | { kind: 'department'; departmentId: string; departmentName: string; includeDescendants: boolean }
  | { kind: 'user' }

export interface VisibleResource {
  type: VisibilityResourceType
  id: string
  name: string
  reasons: VisibleResourceReason[]
}

interface Row_ {
  type: VisibilityResourceType
  id: string
  name: string
  subjectType: 'all' | 'department' | 'user'
  departmentId: string | null
  departmentName: string | null
  includeDescendants: boolean
}

const TYPE_ORDER: Record<VisibilityResourceType, number> = { agent: 0, skill: 1, knowledge_base: 2 }

function grantsWithResources(database: DatabaseClient) {
  return database`
    with grants as (
      select resource_type, resource_id, subject_type, subject_id, include_descendants
        from resource_visibility_grants where tenant_id = ${tenantId}
      union all
      select 'knowledge_base', knowledge_base_id, 'department', department_id, include_descendants
        from external_knowledge_base_grants where tenant_id = ${tenantId} and status = 'active'
    ), resources as (
      select 'agent'::text as type, a.id, coalesce(av.agent_spec #>> '{metadata,name}', a.id) as name
        from agents a join agent_versions av on av.tenant_id = a.tenant_id and av.id = a.active_version_id
       where a.tenant_id = ${tenantId} and a.status = 'published'
      union all
      select 'skill', s.id, coalesce(sv.name, s.name)
        from skills s left join skill_versions sv on sv.tenant_id = s.tenant_id and sv.id = s.active_version_id
       where s.tenant_id = ${tenantId} and s.status = 'published'
      union all
      select 'knowledge_base', kb.id, kb.name from external_knowledge_bases kb
       where kb.tenant_id = ${tenantId} and kb.status = 'active'
    )
  `
}

function select(database: DatabaseClient, match: PendingQuery<Row[]>) {
  return database<Row_[]>`
    ${grantsWithResources(database)}
    select r.type, r.id, r.name, g.subject_type as "subjectType",
           gd.id as "departmentId", gd.name as "departmentName", g.include_descendants as "includeDescendants"
      from grants g
      join resources r on r.type = g.resource_type and r.id = g.resource_id
      left join org_departments gd on g.subject_type = 'department' and gd.tenant_id = ${tenantId}
       and gd.id = g.subject_id and gd.status = 'active'
     where ${match}
  `
}

function group(rows: Row_[]): VisibleResource[] {
  const byKey = new Map<string, VisibleResource>()
  for (const row of rows) {
    const key = `${row.type}:${row.id}`
    const entry = byKey.get(key) ?? { type: row.type, id: row.id, name: row.name, reasons: [] }
    byKey.set(key, entry)
    const reason: VisibleResourceReason = row.subjectType === 'department'
      ? { kind: 'department', departmentId: row.departmentId!, departmentName: row.departmentName!, includeDescendants: row.includeDescendants }
      : { kind: row.subjectType }
    const same = (item: VisibleResourceReason) => item.kind === reason.kind
      && (item.kind !== 'department' || reason.kind !== 'department' || item.departmentId === reason.departmentId)
    if (!entry.reasons.some(same)) entry.reasons.push(reason)
  }
  // 理由排序：本人、部门、全体员工；资源按类型与名称。
  const rank = { user: 0, department: 1, all: 2 }
  return [...byKey.values()]
    .map(entry => ({ ...entry, reasons: entry.reasons.sort((a, b) => rank[a.kind] - rank[b.kind]) }))
    .sort((a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || a.name.localeCompare(b.name, 'zh-Hans-CN'))
}

/** 部门成员经部门或全体员工可见的资源：授给本部门，或授给上级且含下级。部门不存在或已删除时返回空。 */
export async function departmentVisibleResources(database: DatabaseClient, departmentId: string) {
  const rows = await select(database, database`
    exists (select 1 from org_departments d where d.tenant_id = ${tenantId} and d.id = ${departmentId} and d.status = 'active')
    and (
      g.subject_type = 'all'
      or (gd.id is not null and exists (
        select 1 from org_departments d where d.tenant_id = ${tenantId} and d.id = ${departmentId}
           and (gd.id = d.id or (g.include_descendants and left(d.path, length(gd.path)) = gd.path))
      ))
    )
  `)
  return group(rows)
}

/** 员工可以使用的资源：全体员工、授给本人、授给所在有效部门（或其上级且含下级）。停用账号返回空。 */
export async function userUsableResources(database: DatabaseClient, userId: string) {
  const rows = await select(database, database`
    exists (select 1 from users u where u.tenant_id = ${tenantId} and u.id = ${userId} and u.status = 'active')
    and (
      g.subject_type = 'all'
      or (g.subject_type = 'user' and g.subject_id = ${userId})
      or (gd.id is not null and exists (
        select 1 from org_department_members m
          join org_departments d on d.tenant_id = m.tenant_id and d.id = m.department_id and d.status = 'active'
         where m.tenant_id = ${tenantId} and m.user_id = ${userId}
           and (gd.id = d.id or (g.include_descendants and left(d.path, length(gd.path)) = gd.path))
      ))
    )
  `)
  return group(rows)
}
