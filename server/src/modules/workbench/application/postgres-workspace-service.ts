import { tenantId } from '../../../domain/tenant.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../../infrastructure/postgres/database.ts'
import { authorizationDenied, workspaceAccessDenied } from '../../../domain/authorization-errors.ts'
import { normalizeWorkspaceId } from '../../../domain/workspace-id.ts'
import { notFound } from '../../../domain/request-errors.ts'


export type WorkspaceType = 'personal' | 'team'

export interface AccessibleWorkspace {
  id: string
  type: WorkspaceType
}

const KNOWN_PERSONAL_WORKSPACE_CACHE_MAX = 4_096

export class PostgresWorkspaceService {
  private readonly database: DatabaseClient
  /** 已确认拥有个人空间的 userId 集合（个人空间不可删除，仅用于跳过 listWorkspaces 的重复预检）。 */
  private readonly knownPersonalWorkspaces = new Set<string>()

  constructor(database: DatabaseClient) {
    this.database = database
  }

  hasKnownPersonalWorkspace(userId: string): boolean {
    return this.knownPersonalWorkspaces.has(userId)
  }

  private rememberPersonalWorkspace(userId: string) {
    if (this.knownPersonalWorkspaces.has(userId)) return
    if (this.knownPersonalWorkspaces.size >= KNOWN_PERSONAL_WORKSPACE_CACHE_MAX) {
      const oldest = this.knownPersonalWorkspaces.values().next()
      if (!oldest.done) this.knownPersonalWorkspaces.delete(oldest.value)
    }
    this.knownPersonalWorkspaces.add(userId)
  }

  async ensurePersonalWorkspace(userId: string): Promise<AccessibleWorkspace> {
    // 快路径：账号有效、个人空间与 owner 成员行都已就绪时只读一次，不再每次 GET /workspaces
    // 都插入空间并 DO UPDATE 成员行（这会把只读请求变成写事务）。缺任何一项才走下面的补齐。
    const [ready] = await this.database<{ id: string }[]>`
      select w.id
        from users u
        join tenants t on t.id = u.tenant_id and t.status = 'active'
        join lateral (
          select id from workspaces
           where tenant_id = u.tenant_id and workspace_type = 'personal'
             and created_by = u.id and status = 'active'
           order by created_at asc
           limit 1
        ) w on true
        join workspace_members m on m.tenant_id = u.tenant_id and m.workspace_id = w.id
         and m.user_id = u.id and m.member_role = 'owner'
       where u.tenant_id = ${tenantId} and u.id = ${userId} and u.status = 'active'
    `
    if (ready) {
      this.rememberPersonalWorkspace(userId)
      return { id: ready.id, type: 'personal' }
    }
    // An already-provisioned workspace does not override account/tenant revocation.
    const [actor] = await this.database`select u.id from users u join tenants t on t.id = u.tenant_id
      where u.tenant_id = ${tenantId} and u.id = ${userId} and u.status = 'active' and t.status = 'active'`
    if (!actor) throw authorizationDenied('当前用户不存在、已停用或所属企业不可用')
    const proposedId = personalWorkspaceIdFor(userId)
    await this.database`
      insert into workspaces (
        id, tenant_id, name, description, workspace_type, created_by, status
      )
      select ${proposedId}, u.tenant_id, '我的空间',
             '仅你可访问的默认工作空间，用于归档个人对话、文件和成果。',
             'personal', u.id, 'active'
        from users u
        join tenants t on t.id = u.tenant_id and t.status = 'active'
       where u.tenant_id = ${tenantId} and u.id = ${userId} and u.status = 'active'
      on conflict do nothing
    `

    const [workspace] = await this.database<{ id: string }[]>`
      select id from workspaces
       where tenant_id = ${tenantId} and workspace_type = 'personal'
         and created_by = ${userId} and status = 'active'
       order by created_at asc
       limit 1
    `
    if (!workspace) throw notFound('当前用户不存在、已停用或无法创建个人工作空间')

    await this.database`
      insert into workspace_members (
        tenant_id, workspace_id, user_id, member_role, added_by
      ) values (
        ${tenantId}, ${workspace.id}, ${userId}, 'owner', ${userId}
      )
      on conflict (tenant_id, workspace_id, user_id) do update
        set member_role = 'owner', added_by = excluded.added_by
    `
    this.rememberPersonalWorkspace(userId)
    return { id: workspace.id, type: 'personal' }
  }

  /**
   * Execution-track resolver (the default for every caller): an archived
   * workspace is rejected, even for its owner. Session creation, uploads and
   * logical file removal all resolve through here on purpose (3-T1).
   */
  async resolveAccessibleWorkspace(
    requestedWorkspaceId: string | null | undefined,
    userId: string,
  ): Promise<AccessibleWorkspace> {
    return this.resolveWorkspace(requestedWorkspaceId, userId, { allowArchived: false })
  }

  /**
   * Read-track resolver (batch 3 / 3-T1 归档 = 只读保留): current members keep
   * read/list access to an archived team workspace. Opt-in per call site —
   * read paths pass `allowArchived: true`, execution paths use
   * `resolveAccessibleWorkspace` and keep failing closed.
   *
   * Non-members and nonexistent workspaces deny with the same wording as the
   * execution track, so an archived workspace stays non-enumerable.
   */
  async resolveReadableWorkspace(
    requestedWorkspaceId: string | null | undefined,
    userId: string,
  ): Promise<AccessibleWorkspace> {
    return this.resolveWorkspace(requestedWorkspaceId, userId, { allowArchived: true })
  }

  private async resolveWorkspace(
    requestedWorkspaceId: string | null | undefined,
    userId: string,
    options: { allowArchived: boolean },
  ): Promise<AccessibleWorkspace> {
    const workspaceId = normalizeWorkspaceId(requestedWorkspaceId)
    if (!workspaceId) return this.ensurePersonalWorkspace(userId)

    const [workspace] = await this.database<{ id: string; type: WorkspaceType }[]>`
      select w.id, w.workspace_type as type
        from workspaces w
       where w.tenant_id = ${tenantId} and w.id = ${workspaceId}
         and ${options.allowArchived
           ? this.database.unsafe(`w.status in ('active', 'archived')`)
           : this.database.unsafe(`w.status = 'active'`)}
         and (
           (w.workspace_type = 'personal' and w.created_by = ${userId})
           or (
             w.workspace_type = 'team'
             and exists (
               select 1 from workspace_members wm
                where wm.tenant_id = w.tenant_id and wm.workspace_id = w.id
                  and wm.user_id = ${userId}
             )
           )
         )
    `
    if (!workspace) throw workspaceAccessDenied()
    return workspace
  }
}

export function personalWorkspaceIdFor(userId: string) {
  return `ws-personal-${userId}`
}

/** Shared SQL read predicate for alias `w`. It is a resource boundary, not a
 * replacement for HTTP/function permission checks. No caller-controlled SQL. */
export function readableWorkspacePredicate(sql: DatabaseClient | DatabaseTransaction, userId: string) {
  return sql`w.status in ('active', 'archived')
    and exists (select 1 from users actor join tenants tenant on tenant.id = actor.tenant_id
      where actor.tenant_id = w.tenant_id and actor.id = ${userId}
        and actor.status = 'active' and tenant.status = 'active')
    and ((w.workspace_type = 'personal' and w.created_by = ${userId})
      or (w.workspace_type = 'team' and exists (
        select 1 from workspace_members access_member
         where access_member.tenant_id = w.tenant_id and access_member.workspace_id = w.id
           and access_member.user_id = ${userId})))`
}
