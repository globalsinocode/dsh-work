import { randomUUID } from 'node:crypto'

import type { AuditTrail } from '../../domain/audit-trail.ts'
import { accessDenied, dependencyUnavailable, invalidRequest, notFound, stateConflict } from '../../domain/request-errors.ts'
import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { knowledgeLevelOf, visibleBaseIdsSql, visibleToAllMembersSql } from './knowledge-access.ts'
import { maxSessionKnowledgeBases } from './knowledge-base-service.ts'
import type { PostgresKnowledgeConnection } from './knowledge-connection.ts'

/** 群里的一个知识库。`paused`：有在职成员看不到，暂停检索；全体都能看时自动恢复。 */
export interface WorkspaceKnowledgeBase {
  id: string
  name: string
  paused: boolean
}

export interface WorkspaceKnowledgeBases {
  items: WorkspaceKnowledgeBase[]
  /** 本人看不到的有几个：必然处于暂停，只给数量，不给名称。 */
  hiddenCount: number
}

/** 可以添加到群里的知识库。`available` 为 false 时有成员看不到，不能添加。 */
export interface WorkspaceKnowledgeCandidate {
  id: string
  name: string
  available: boolean
}

/** 群知识库的读写端口（群聊协作方案 8.7）。调用方已确认本人是群成员；P0 冒烟服务提供内存实现。 */
export interface WorkspaceKnowledgeService {
  list(userId: string, workspaceId: string): Promise<WorkspaceKnowledgeBases>
  candidates(userId: string, workspaceId: string): Promise<WorkspaceKnowledgeCandidate[]>
  add(userId: string, workspaceId: string, knowledgeBaseId: string): Promise<WorkspaceKnowledgeBases>
  remove(userId: string, workspaceId: string, knowledgeBaseId: string): Promise<WorkspaceKnowledgeBases>
  /** 添加这些员工后会暂停检索的知识库名称。 */
  pausedByJoining(workspaceId: string, userIds: string[]): Promise<string[]>
}

/**
 * 群知识库（GC-S4）：任一成员可添加全体成员都能看的知识库，能看到它的成员都可以移除。是否暂停不落库，读取和
 * 检索时都按当时在职的成员计算（knowledge-access 的 `visibleToAllMembersSql`）。已删除或换过连接的库不列出。
 */
export class PostgresWorkspaceKnowledgeService implements WorkspaceKnowledgeService {
  private readonly database: DatabaseClient
  private readonly audit: AuditTrail
  private readonly connection: PostgresKnowledgeConnection

  constructor(database: DatabaseClient, audit: AuditTrail, connection: PostgresKnowledgeConnection) {
    this.database = database
    this.audit = audit
    this.connection = connection
  }

  async list(userId: string, workspaceId: string): Promise<WorkspaceKnowledgeBases> {
    const rows = await this.database<(WorkspaceKnowledgeBase & { visible: boolean })[]>`
      select kb.id, kb.name, kb.id in (${visibleBaseIdsSql(this.database, userId)}) as visible,
             not ${visibleToAllMembersSql(this.database, workspaceId)} as paused
        from workspace_knowledge_bases wkb
        join external_knowledge_bases kb on kb.tenant_id = wkb.tenant_id and kb.id = wkb.knowledge_base_id
       where wkb.tenant_id = ${tenantId} and wkb.workspace_id = ${workspaceId} and ${this.searchable()}
       order by wkb.added_at, kb.id
    `
    const visible = rows.filter(row => row.visible)
    return {
      items: visible.map(({ id, name, paused }) => ({ id, name, paused })),
      hiddenCount: rows.length - visible.length,
    }
  }

  async candidates(userId: string, workspaceId: string): Promise<WorkspaceKnowledgeCandidate[]> {
    await this.requireViewer(userId)
    return this.database<WorkspaceKnowledgeCandidate[]>`
      select kb.id, kb.name, ${visibleToAllMembersSql(this.database, workspaceId)} as available
        from external_knowledge_bases kb
       where kb.tenant_id = ${tenantId} and ${this.searchable()}
         and kb.id in (${visibleBaseIdsSql(this.database, userId)})
         and not exists (
           select 1 from workspace_knowledge_bases wkb
            where wkb.tenant_id = kb.tenant_id and wkb.workspace_id = ${workspaceId} and wkb.knowledge_base_id = kb.id
         )
       order by available desc, kb.created_at, kb.id
    `
  }

  async add(userId: string, workspaceId: string, knowledgeBaseId: string): Promise<WorkspaceKnowledgeBases> {
    await this.requireViewer(userId)
    const [base] = await this.database<{ available: boolean; added: number }[]>`
      select ${visibleToAllMembersSql(this.database, workspaceId)} as available,
             -- 已删除或换过连接的不列出，也不占名额。
             (select count(*)::integer from workspace_knowledge_bases wkb
                join external_knowledge_bases other on other.tenant_id = wkb.tenant_id and other.id = wkb.knowledge_base_id
               where wkb.tenant_id = ${tenantId} and wkb.workspace_id = ${workspaceId}
                 and other.status = 'active' and other.connection_id = ${this.connection.connectionId}) as added
        from external_knowledge_bases kb
       where kb.tenant_id = ${tenantId} and kb.id = ${knowledgeBaseId} and ${this.searchable()}
         and kb.id in (${visibleBaseIdsSql(this.database, userId)})
    `
    // 不可见与不存在同样回答，不泄露知识库名称。
    if (!base) throw notFound('知识库不存在或你没有查看权限')
    if (!base.available) throw stateConflict('部分成员无权访问这个知识库，不能添加到群里')
    if (base.added >= maxSessionKnowledgeBases) throw invalidRequest(`一个群最多添加 ${maxSessionKnowledgeBases} 个知识库`)
    const added = await this.database`
      insert into workspace_knowledge_bases (tenant_id, workspace_id, knowledge_base_id, added_by)
      values (${tenantId}, ${workspaceId}, ${knowledgeBaseId}, ${userId})
      on conflict do nothing
    `
    if (added.count) await this.record(userId, 'knowledge.workspace.add', workspaceId, `群里添加知识库（${knowledgeBaseId}）`)
    return this.list(userId, workspaceId)
  }

  async remove(userId: string, workspaceId: string, knowledgeBaseId: string): Promise<WorkspaceKnowledgeBases> {
    const removed = await this.database`
      delete from workspace_knowledge_bases wkb
       where wkb.tenant_id = ${tenantId} and wkb.workspace_id = ${workspaceId} and wkb.knowledge_base_id = ${knowledgeBaseId}
         and wkb.knowledge_base_id in (${visibleBaseIdsSql(this.database, userId)})
    `
    if (!removed.count) throw notFound('知识库不存在或你没有查看权限')
    await this.record(userId, 'knowledge.workspace.remove', workspaceId, `群里移除知识库（${knowledgeBaseId}）`)
    return this.list(userId, workspaceId)
  }

  async pausedByJoining(workspaceId: string, userIds: string[]): Promise<string[]> {
    if (!userIds.length) return []
    const rows = await this.database<{ name: string }[]>`
      select kb.name
        from workspace_knowledge_bases wkb
        join external_knowledge_bases kb on kb.tenant_id = wkb.tenant_id and kb.id = wkb.knowledge_base_id
       where wkb.tenant_id = ${tenantId} and wkb.workspace_id = ${workspaceId} and ${this.searchable()}
         -- 现在没有暂停的，全体成员（包括查看的人）都看得到，返回名称不会泄露。
         and ${visibleToAllMembersSql(this.database, workspaceId)}
         and not ${visibleToAllMembersSql(this.database, workspaceId, userIds)}
       order by wkb.added_at, kb.id
    `
    return rows.map(row => row.name)
  }

  /** 与检索同一口径：只认当前连接上有效的知识库。 */
  private searchable() {
    return this.database`kb.status = 'active' and kb.connection_id = ${this.connection.connectionId}`
  }

  private async requireViewer(userId: string) {
    if (await this.connection.client() === null) throw dependencyUnavailable('企业知识库尚未配置或已停用')
    if (await knowledgeLevelOf(this.database, userId) === 'none') throw accessDenied('你没有查看企业知识库的权限')
  }

  private record(userId: string, action: string, workspaceId: string, detail: string) {
    return this.audit.appendAudit(userId, action, workspaceId, 'success', `trace-knowledge-${randomUUID()}`, detail, 'workspace')
  }
}
