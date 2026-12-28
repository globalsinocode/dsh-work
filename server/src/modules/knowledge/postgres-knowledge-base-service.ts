import { tenantId } from '../../domain/tenant.ts'
import { randomUUID } from 'node:crypto'

import { inspectDocumentRetrieval, invalidateDocumentRetrieval } from './document-retrieval-health.ts'

import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import type { AuditTrail } from '../../domain/audit-trail.ts'
import { accessDenied, dependencyUnavailable, invalidRequest, notFound, RequestError, stateConflict } from '../../domain/request-errors.ts'
import { knowledgeLevelOf, visibleBaseIdsSql, type KnowledgeLevel } from './knowledge-access.ts'
import {
  maxKnowledgeTreeDepth,
  maxKnowledgeUploadBytes,
  maxSessionKnowledgeBases,
  type KnowledgeBaseAncestorView,
  type KnowledgeBaseService,
  type KnowledgeBaseView,
  type KnowledgeDepartmentOption,
  type KnowledgeDocumentStatus,
  type KnowledgeDocumentView,
  type KnowledgeGrantView,
  type KnowledgeStatusView,
  type SessionKnowledgeBaseView,
} from './knowledge-base-service.ts'
import type { PostgresEncryptedCredentialStore } from '../tool/postgres-encrypted-credential-store.ts'
import type { PostgresKnowledgeConnection } from './knowledge-connection.ts'
import { deleteKnowledgeBaseWithPlaceholder } from './knowledge-deleting.ts'
import { expandKnowledgeScope, normalizeSessionKnowledgeBases } from './knowledge-scope.ts'
import { summarizeKnowledgeTree, type KnowledgeSubtreeStatistics } from './knowledge-tree-statistics.ts'
import { WeKnoraRequestError, WeKnoraUnavailableError, type WeKnoraClient, type WeKnoraDocument } from './weknora-client.ts'

const levelRank: Record<KnowledgeLevel, number> = { none: 0, view: 1, bases: 2 }
const maxPreviewBytes = 200 * 1024

interface BaseRow {
  id: string
  externalId: string
  connectionId: string
  name: string
  description: string
  scope: 'department' | 'personal'
  ownerDepartmentId: string | null
  ownerDepartmentName: string | null
  ownerUserId: string | null
  ownerName: string | null
  ownedByMe: boolean
  parentId: string | null
  maintainedByMe: boolean
}

interface GrantRow extends KnowledgeGrantView {
  knowledgeBaseId: string
}

/** 租户内知识库的真实 parent_id 结构；只用于计算真实深度，与可见性无关。 */
interface TreeRow {
  id: string
  parentId: string | null
  name: string
}

/** 服务端计算的树形展示字段（D1 只表达展示与管理资格，不表达检索展开）。 */
interface TreeFields {
  parentId: string | null
  parentName: string | null
  hasHiddenParent: boolean
  ancestors: KnowledgeBaseAncestorView[]
  depth: number
  trueDepth: number
  canCreateChild: boolean
  visibleChildCount: number
}

/** 建库前固定的连接快照；远端建库后必须在树锁事务内复核，变化则不插入新库。 */
interface ConnectionSnapshot {
  connectionId: string
  baseUrl: string
  configurationRevision: number
  embeddingModelId: string | null
  credentialRef: string | null
  credentialHint: string | null
  credentialVersion: number | null
}

interface ConnectionRowSnapshot {
  baseUrl: string
  configurationRevision: number
  embeddingModelId: string | null
  credentialRef: string | null
  credentialHint: string | null
  status: string
}

/** 移动时按 id 顺序 FOR UPDATE 锁到的库行。 */
interface MoveLockRow {
  id: string
  status: string
  connectionId: string
  ownerDepartmentId: string | null
  ownerUserId: string | null
  parentId: string | null
  name: string
}

const maxAncestorGuard = 32


/**
 * 员工端知识库与文档管理（功能规则第 11 节）。权限全部由平台校验：查看要求
 * 知识库当前对员工可见，管理要求知识库归属员工直接所属的部门且具备对应级别（5.2）；文档 ID
 * 必须属于该知识库。WeKnora 只做存储与解析，员工浏览器不直接访问它。
 */
export class PostgresKnowledgeBaseService implements KnowledgeBaseService {
  private readonly database: DatabaseClient
  private readonly audit: AuditTrail
  private readonly connection: PostgresKnowledgeConnection
  private readonly credentials: PostgresEncryptedCredentialStore | undefined

  constructor(
    database: DatabaseClient,
    audit: AuditTrail,
    connection: PostgresKnowledgeConnection,
    credentials?: PostgresEncryptedCredentialStore,
  ) {
    this.database = database
    this.audit = audit
    this.connection = connection
    this.credentials = credentials
  }

  async status(userId: string): Promise<KnowledgeStatusView> {
    const level = await knowledgeLevelOf(this.database, userId)
    return { enabled: level !== 'none' && await this.connectionActive(), level }
  }

  /** 与执行前检索同一口径：未配置、凭据不可读或连接被停用时，员工端不显示入口、接口回答不可用。 */
  private async connectionActive(): Promise<boolean> {
    return (await this.connection.client()) !== null
  }

  /** 新建与授权可选的部门：本人直接所属的部门，不含根部门（WK11）。 */
  async listDepartments(userId: string): Promise<KnowledgeDepartmentOption[]> {
    return this.myDepartments(userId, { excludeRoot: true })
  }

  async list(userId: string, options: { withStats?: boolean } = {}): Promise<KnowledgeBaseView[]> {
    const level = await this.requireLevel(userId, 'view')
    const visible = await this.visibleBases(userId)
    if (!visible.length) return []
    const tree = await this.treeFieldsOf(visible, level)
    // 员工端列表只展示根库与“上级不可见”的子库；有可见父库的子库由详情页知识库树读取。
    const rows = visible.filter(row => tree.get(row.id)!.parentId === null)
    // 对话中的“添加知识库”只需要名称与归属部门，不读取 WeKnora 统计：WeKnora 暂不可用时也能选择。
    const stats = new Map(options.withStats === false
      ? []
      : (await this.call(client => client.listKnowledgeBases())).map(item => [item.id, item]))
    const grants = await this.grantsOf(rows.map(row => row.id))
    const summaries = summarizeKnowledgeTree(visible, options.withStats === false ? undefined : stats)
    return rows.map(row => this.view(row, level, grants, stats.get(row.externalId), tree.get(row.id)!, summaries.get(row.id)))
  }

  async listChildren(userId: string, knowledgeBaseId: string, options: { withStats?: boolean } = {}): Promise<KnowledgeBaseView[]> {
    const level = await this.requireLevel(userId, 'view')
    const visible = await this.visibleBases(userId)
    if (!visible.some(row => row.id === knowledgeBaseId)) throw notFound('知识库不存在或你没有查看权限')
    const tree = await this.treeFieldsOf(visible, level)
    const rows = visible.filter(row => tree.get(row.id)!.parentId === knowledgeBaseId)
    if (!rows.length) return []
    const stats = new Map(options.withStats === false
      ? []
      : (await this.call(client => client.listKnowledgeBases())).map(item => [item.id, item]))
    const grants = await this.grantsOf(rows.map(row => row.id))
    const summaries = summarizeKnowledgeTree(visible, options.withStats === false ? undefined : stats)
    return rows.map(row => this.view(row, level, grants, stats.get(row.externalId), tree.get(row.id)!, summaries.get(row.id)))
  }

  async get(userId: string, knowledgeBaseId: string, options: { withStats?: boolean } = {}): Promise<KnowledgeBaseView> {
    const level = await this.requireLevel(userId, 'view')
    const rows = await this.visibleBases(userId)
    const row = rows.find(item => item.id === knowledgeBaseId)
    // 不可见与不存在同样回答，不泄露知识库名称。
    if (!row) throw notFound('知识库不存在或你没有查看权限')
    // 与 list 相同：带入对话只需要名称，不读取 WeKnora 统计，WeKnora 暂不可用时“用这个知识库提问”仍能带上知识库。
    const stats = new Map(options.withStats === false
      ? []
      : (await this.call(client => client.listKnowledgeBases())).map(item => [item.id, item]))
    const tree = await this.treeFieldsOf(rows, level)
    return this.view(row, level, await this.grantsOf([row.id]), stats.get(row.externalId), tree.get(row.id)!,
      summarizeKnowledgeTree(rows, options.withStats === false ? undefined : stats).get(row.id))
  }

  /**
   * 新建根库/子库（D1）。远端建库前固定连接快照并校验身份、权限与父库；远端建库后在树锁事务内
   * 复核连接与权限，变化时只用创建时的原客户端补偿删除，不把旧实例的知识库插成新连接下的 active。
   */
  async create(userId: string, input: { name: string; description?: string; ownerDepartmentId?: string; includeDescendants?: boolean; parentId?: string }) {
    await this.requireLevel(userId, 'bases')
    const name = requireName(input.name)
    const description = (input.description ?? '').trim()
    if (description.length > 200) throw invalidRequest('说明不能超过 200 个字')
    const parentId = input.parentId?.trim() || null
    const parent = parentId ? await this.requireManage(userId, parentId, 'bases') : undefined
    let department: KnowledgeDepartmentOption | undefined
    let ownerDepartmentId: string | null = null
    if (parent) {
      if (parent.scope === 'personal') {
        // 个人库树只允许员工本人在员工端创建；requireManage 已保证当前用户是所有者。
        if (input.ownerDepartmentId) throw invalidRequest('个人库的子库不能指定归属部门')
        if (parent.ownerUserId !== userId) throw accessDenied('只有个人库所有者本人可以新建子库')
      } else {
        if (input.ownerDepartmentId !== undefined && input.ownerDepartmentId !== parent.ownerDepartmentId) {
          throw invalidRequest('子库必须与父库属于同一部门')
        }
        if (!parent.ownerDepartmentId) throw stateConflict('父库归属已变化，请刷新后重试')
        // 部门子库继承父库归属；创建人必须仍是该部门成员。
        if (!await this.isDepartmentMember(userId, parent.ownerDepartmentId)) {
          throw accessDenied('只能管理归属你所在部门的知识库')
        }
        department = { id: parent.ownerDepartmentId, name: parent.ownerDepartmentName ?? '', primary: false }
        ownerDepartmentId = parent.ownerDepartmentId
      }
      if (await this.trueDepth(this.database, parentId!) >= maxKnowledgeTreeDepth - 1) {
        throw invalidRequest('子库最多 3 层')
      }
    } else {
      department = input.ownerDepartmentId
        ? (await this.myDepartments(userId, { excludeRoot: true })).find(item => item.id === input.ownerDepartmentId)
        : undefined
      if (input.ownerDepartmentId && !department) throw invalidRequest('归属部门必须是你所属的部门（不能是根部门）')
      ownerDepartmentId = department?.id ?? null
    }
    const ownerUserId = department ? null : userId
    const includeDescendants = input.includeDescendants ?? true
    // 先固定连接快照与客户端，再调用远端；事务内复核同一个快照，外部调用不在持锁期间执行。
    const snapshot = await this.connectionSnapshot()
    if (!snapshot) throw dependencyUnavailable('企业知识库尚未配置或已停用')
    if (!snapshot.embeddingModelId) throw dependencyUnavailable('尚未配置统一嵌入模型，暂不能新建知识库，请联系管理员')
    const client = await this.connection.client()
    if (!client) throw dependencyUnavailable('企业知识库尚未配置或已停用')
    const created = await this.callWithClient(client, () => client.createKnowledgeBase({ name, description, embeddingModelId: snapshot.embeddingModelId! }))
    const id = `knowledge-base-${randomUUID()}`
    try {
      await this.database.begin(async transaction => {
        const query = transaction as unknown as DatabaseClient
        await this.lockTree(transaction)
        // 锁顺序：树锁 → 连接行 → 按 id 锁涉及的库行。远端调用已经结束，持锁期间不发远端请求。
        await this.requireConnectionUnchanged(query, snapshot)
        await this.requireActorStillEligible(query, userId, ownerDepartmentId)
        if (parentId) {
          await this.requireParentStillManageable(query, userId, parentId, snapshot.connectionId, ownerDepartmentId, ownerUserId)
          if (await this.trueDepth(query, parentId) >= maxKnowledgeTreeDepth - 1) {
            throw invalidRequest('子库最多 3 层')
          }
        }
        await query`
          insert into external_knowledge_bases (
            id, tenant_id, connection_id, external_id, name, description, owner_department_id, owner_user_id,
            embedding_model_id, created_by, updated_by, parent_id
          ) values (
            ${id}, ${tenantId}, ${snapshot.connectionId}, ${created.id}, ${name}, ${description}, ${ownerDepartmentId}, ${ownerUserId},
            ${snapshot.embeddingModelId}, ${userId}, ${userId}, ${parentId}
          )
        `
        if (department) {
          await query`
            insert into external_knowledge_base_grants (id, tenant_id, knowledge_base_id, department_id, include_descendants, granted_by, granted_via)
            values (${`knowledge-grant-${randomUUID()}`}, ${tenantId}, ${id}, ${department.id}, ${includeDescendants}, ${userId}, 'employee')
          `
        }
        // 员工端新建的部门库由创建人维护文档（RO-S5b），之后由管理员在管理端调整维护人。
        // 个人库不登记维护人：所有者本人就能管理；平台管理员转为部门库后，原所有者不因残留的维护人身份继续可见。
        if (department) {
          await query`
            insert into external_knowledge_base_maintainers (tenant_id, knowledge_base_id, user_id, assigned_by)
            values (${tenantId}, ${id}, ${userId}, ${userId})
          `
        }
      })
    } catch (error) {
      // 平台侧没有记录，就只用创建时的原客户端删除新建的远端库；失败或结果未知时登记受控孤库对账事实。
      await this.compensateRemoteCreate(userId, client, created.id, name)
      throw error
    }
    await this.record(userId, 'knowledge.base.create', id, createAuditDetail(name, parent, department, includeDescendants))
    return this.get(userId, id)
  }

  /**
   * 调整上级（D1）。移动不调用 WeKnora：平台只改 parent_id。同一租户树锁内复核当前权限、
   * 部门成员关系、目标父库资格、同 connection/scope/owner 与整棵子树深度后才写入。
   */
  async move(userId: string, knowledgeBaseId: string, input: { parentId: string | null }) {
    const current = await this.requireManage(userId, knowledgeBaseId, 'bases')
    const parentId = input.parentId
    let target: BaseRow | undefined
    if (parentId !== null) {
      if (parentId === current.id) throw stateConflict('不能把知识库移动到它自己下面')
      target = await this.requireManage(userId, parentId, 'bases')
      await this.requireMoveAllowed(current, target)
    } else {
      await this.requireMoveDepth(current.id, null)
    }
    const connectionId = current.connectionId
    await this.database.begin(async transaction => {
      const query = transaction as unknown as DatabaseClient
      await this.lockTree(transaction)
      const [lockedConnection] = await query<{ id: string }[]>`
        select id from external_knowledge_connections
         where tenant_id = ${tenantId} and id = ${connectionId} for update
      `
      if (!lockedConnection) throw stateConflict('知识库连接已变化，请刷新后重试')
      const ids = [...new Set([current.id, ...(parentId ? [parentId] : [])])].sort()
      // 等待树锁期间权限/部门成员/父库可能已被修改：锁内必须按当前状态重新验证，不能沿用事务前检查。
      const rows = await query<MoveLockRow[]>`
        select id, status, connection_id as "connectionId", owner_department_id as "ownerDepartmentId",
               owner_user_id as "ownerUserId", parent_id as "parentId", name
          from external_knowledge_bases
         where tenant_id = ${tenantId} and id in ${query(ids)}
         order by id
         for update
      `
      const currentRow = rows.find(row => row.id === current.id)
      if (!currentRow || currentRow.status !== 'active' || currentRow.connectionId !== connectionId) {
        throw stateConflict('知识库状态或归属已变化，请刷新后重试')
      }
      await this.requireActorStillEligible(query, userId, currentRow.ownerDepartmentId)
      await this.requireRowStillManageable(query, userId, currentRow)
      let targetRow: MoveLockRow | undefined
      if (parentId !== null) {
        targetRow = rows.find(row => row.id === parentId)
        if (!targetRow || targetRow.status !== 'active' || targetRow.connectionId !== connectionId) {
          throw stateConflict('目标知识库状态或归属已变化，请刷新后重试')
        }
        await this.requireRowStillManageable(query, userId, targetRow)
        requireSameTreeScope(currentRow, targetRow)
        if (await this.isDescendantOf(query, targetRow.id, currentRow.id)) {
          throw stateConflict('不能把知识库移动到它自己的子库下')
        }
      }
      await this.requireMoveDepth(current.id, parentId, query)
      await query`
        update external_knowledge_bases
           set parent_id = ${parentId}, updated_by = ${userId}, updated_at = now()
         where tenant_id = ${tenantId} and id = ${current.id}
      `
    })
    await this.record(userId, 'knowledge.base.move', current.id, target
      ? `把知识库“${current.name}”移动到“${target.name}”下`
      : `把知识库“${current.name}”设为顶级库`)
    return this.get(userId, current.id)
  }

  async update(userId: string, knowledgeBaseId: string, input: { name?: string; description?: string }) {
    const row = await this.requireManage(userId, knowledgeBaseId, 'bases')
    const name = input.name === undefined ? row.name : requireName(input.name)
    const description = input.description === undefined ? row.description : input.description.trim()
    if (description.length > 200) throw invalidRequest('说明不能超过 200 个字')
    await this.call(client => client.updateKnowledgeBase(row.externalId, { name, description }))
    await this.database`
      update external_knowledge_bases set name = ${name}, description = ${description}, updated_by = ${userId}, updated_at = now()
       where tenant_id = ${tenantId} and id = ${row.id}
    `
    await this.record(userId, 'knowledge.base.update', row.id, `修改知识库“${row.name}”的名称或说明`)
    return this.get(userId, row.id)
  }

  /**
   * 员工删除知识库（D1）：与管理员共用同一条删除状态机（knowledge-deleting）——树锁内叶子检查、从 active
   * 进入 deleting 占位、固定连接修订/加密旧端点/受管凭据版本、审计，事务外只用固定旧客户端调用 WeKnora
   * 并收敛。外部效果未知时保持 deleting 等待平台管理员受控对账；员工不能恢复或再次删除占位。
   */
  async remove(userId: string, knowledgeBaseId: string): Promise<'deleted' | 'deleting' | 'active' | 'unavailable'> {
    const row = await this.requireManage(userId, knowledgeBaseId, 'bases')
    const result = await deleteKnowledgeBaseWithPlaceholder({
      database: this.database,
      audit: this.audit,
      credentials: this.credentials,
      actorId: userId,
      connectionId: this.connection.connectionId,
      base: { id: row.id, externalId: row.externalId, name: row.name },
    })
    return result.outcome
  }

  async addGrant(userId: string, knowledgeBaseId: string, input: { departmentId: string; includeDescendants?: boolean }) {
    const row = await this.requireManage(userId, knowledgeBaseId, 'bases')
    if (row.scope === 'personal') throw stateConflict('个人库只能自己使用；如需共享请联系平台管理员转为部门库')
    // WK11：员工只能授给自己直接所属的部门，且不能是根部门；跨部门由平台管理员在管理端操作。
    const department = (await this.myDepartments(userId, { excludeRoot: true })).find(item => item.id === input.departmentId)
    if (!department) throw accessDenied('只能授给你所属的部门；授给其他部门或全公司请联系平台管理员')
    const inserted = await this.database`
      insert into external_knowledge_base_grants (id, tenant_id, knowledge_base_id, department_id, include_descendants, granted_by, granted_via)
      values (${`knowledge-grant-${randomUUID()}`}, ${tenantId}, ${row.id}, ${department.id}, ${input.includeDescendants ?? true}, ${userId}, 'employee')
      on conflict (tenant_id, knowledge_base_id, department_id) where status = 'active' do nothing
    `
    if (inserted.count) {
      await this.record(userId, 'knowledge.grant.add', row.id, `把知识库“${row.name}”授给${department.name}${input.includeDescendants === false ? '' : '（含下级）'}`)
    }
    return this.get(userId, row.id)
  }

  async revokeGrant(userId: string, knowledgeBaseId: string, grantId: string) {
    const row = await this.requireManage(userId, knowledgeBaseId, 'bases')
    const grant = (await this.grantsOf([row.id])).find(item => item.id === grantId)
    if (!grant) throw notFound('授权不存在')
    if (grant.grantedVia === 'admin') throw accessDenied('平台管理员授予的可见范围只能由平台管理员撤销')
    // 计数与撤销在同一事务中，锁住知识库行：并发撤销不会撤到没有任何授权。
    await this.database.begin(async transaction => {
      await transaction`select id from external_knowledge_bases where tenant_id = ${tenantId} and id = ${row.id} for update`
      // 功能规则第 11 节：只统计所在部门仍有效的授权，与可见范围的计算口径一致，避免撤到实际无人可见。
      const [{ count }] = await transaction<{ count: number }[]>`
        select count(*)::int as count from external_knowledge_base_grants g
          join org_departments d on d.tenant_id = g.tenant_id and d.id = g.department_id and d.status = 'active'
         where g.tenant_id = ${tenantId} and g.knowledge_base_id = ${row.id} and g.status = 'active'
      `
      if (count <= 1) throw stateConflict('至少保留一个可见部门')
      await transaction`
        update external_knowledge_base_grants set status = 'invalid', invalidated_at = now()
         where tenant_id = ${tenantId} and id = ${grant.id} and status = 'active'
      `
    })
    await this.record(userId, 'knowledge.grant.revoke', row.id, `撤销知识库“${row.name}”对${grant.departmentName}的授权`)
    return this.get(userId, row.id)
  }

  async listDocuments(userId: string, knowledgeBaseId: string, input: { keyword?: string; status?: string; page?: number; pageSize?: number }) {
    await this.requireLevel(userId, 'view')
    const row = await this.requireVisible(userId, knowledgeBaseId)
    const page = input.page ?? 1
    const pageSize = input.pageSize ?? 20
    if (!Number.isInteger(page) || page < 1) throw invalidRequest('page 必须为正整数')
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50) throw invalidRequest('pageSize 必须为 1 到 50 之间的整数')
    const parseStatuses = input.status === undefined || input.status === '' || input.status === 'all'
      ? undefined
      : documentStatusFilters[input.status]
    if (input.status && input.status !== 'all' && !parseStatuses) throw invalidRequest('status 必须为 all、parsing、completed 或 failed')
    const keyword = input.keyword?.trim().slice(0, 100) || undefined
    const { result, retrievalStates } = await this.call(async client => {
      const result = await listByStatuses(client, row.externalId, { keyword, parseStatuses, page, pageSize })
      const retrievalStates = await inspectDocumentRetrieval(client, result.items)
      return { result, retrievalStates: new Map(result.items.map((document, index) => [document.id, retrievalStates[index]!])) }
    })
    const documents = result.items.filter(item => item.parseStatus !== 'deleting')
    const uploaders = await this.uploaders(documents.map(item => item.id))
    // “删除中”的文档不显示，总数随之扣除本页去掉的条数（其他页的删除中文档由 WeKnora 清理后自然消失）。
    const total = Math.max(result.total - (result.items.length - documents.length), documents.length)
    return { items: documents.map(item => ({ ...toDocumentView(item, uploaders.get(item.id) ?? null), retrievalState: retrievalStates.get(item.id) ?? 'unknown' })), total, page, pageSize }
  }

  async uploadDocument(userId: string, knowledgeBaseId: string, input: { fileName: string; mimeType: string; read: () => Promise<Buffer> }) {
    // 先校验权限与文件名，再接收文件内容：没有上传权限的请求不必先收下整份文件。
    const row = await this.requireManage(userId, knowledgeBaseId, 'docs')
    const fileName = input.fileName.trim()
    if (!fileName || fileName.length > 200 || /[\\/]/.test(fileName)) throw invalidRequest('文件名无效')
    const bytes = await input.read()
    if (!bytes.length) throw invalidRequest('文件为空')
    if (bytes.length > maxKnowledgeUploadBytes) throw invalidRequest('文件超过 50 MB 限制')
    const document = await this.call(
      client => client.uploadDocument(row.externalId, { fileName, mimeType: input.mimeType, bytes }),
      { conflict: '该文档已存在' },
    )
    const visible = row.scope === 'personal'
      ? '仅自己可见'
      : (await this.grantsOf([row.id])).map(grant => grant.departmentName).join('、') || '无'
    await this.record(userId, 'knowledge.document.upload', document.id, `上传“${fileName}”到知识库“${row.name}”，可见部门：${visible}`, 'knowledge_document', row.id)
    return toDocumentView(document, await this.displayName(userId))
  }

  async updateDocument(userId: string, knowledgeBaseId: string, documentId: string, input: { title: string }) {
    const row = await this.requireManage(userId, knowledgeBaseId, 'docs')
    const title = input.title.trim()
    if (!title || title.length > 200) throw invalidRequest('标题长度为 1～200 个字')
    const document = await this.requireDocument(row, documentId)
    await this.call(client => client.updateDocumentTitle(document.id, title))
    await this.record(userId, 'knowledge.document.update', document.id, `修改知识库“${row.name}”中“${document.fileName}”的标题`, 'knowledge_document', row.id)
  }

  async reparseDocument(userId: string, knowledgeBaseId: string, documentId: string) {
    const row = await this.requireManage(userId, knowledgeBaseId, 'docs')
    const document = await this.requireDocument(row, documentId)
    await this.call(async client => { await client.reparseDocument(document.id); invalidateDocumentRetrieval(client, document.id) })
    await this.record(userId, 'knowledge.document.reparse', document.id, `重新解析知识库“${row.name}”中的“${document.fileName}”`, 'knowledge_document', row.id)
  }

  async deleteDocument(userId: string, knowledgeBaseId: string, documentId: string) {
    const row = await this.requireManage(userId, knowledgeBaseId, 'docs')
    const document = await this.requireDocument(row, documentId)
    await this.call(async client => { await client.deleteDocument(document.id); invalidateDocumentRetrieval(client, document.id) })
    await this.record(userId, 'knowledge.document.delete', document.id, `删除知识库“${row.name}”中的“${document.fileName}”`, 'knowledge_document', row.id)
  }

  async downloadDocument(userId: string, knowledgeBaseId: string, documentId: string) {
    await this.requireLevel(userId, 'view')
    const row = await this.requireVisible(userId, knowledgeBaseId)
    const document = await this.requireDocument(row, documentId)
    const file = await this.call(client => client.downloadDocument(document.id))
    await this.record(userId, 'knowledge.document.download', document.id, `下载知识库“${row.name}”中的“${document.fileName}”`, 'knowledge_document', row.id)
    return { fileName: document.fileName || `${document.title || document.id}`, mimeType: 'application/octet-stream', bytes: file.bytes }
  }

  async previewDocument(userId: string, knowledgeBaseId: string, documentId: string) {
    await this.requireLevel(userId, 'view')
    const row = await this.requireVisible(userId, knowledgeBaseId)
    const document = await this.requireDocument(row, documentId)
    const file = await this.call(client => client.previewDocument(document.id))
    // 只返回文本类预览（纯文本、HTML、Markdown、JSON），按纯文本显示，不在员工端渲染 HTML；
    // 其他类型（如原始 PDF、Office 二进制）不做预览，提示下载查看。
    if (!/^(text\/|application\/(json|xml|markdown))/i.test(file.mimeType)) {
      throw new RequestError(422, 'preview_unsupported', '该文件暂不支持在线预览，请下载查看', '下载原文件查看。')
    }
    const truncated = file.bytes.length > maxPreviewBytes
    return { text: file.bytes.subarray(0, maxPreviewBytes).toString('utf8'), truncated }
  }

  async sessionKnowledgeBases(userId: string, sessionId: string): Promise<SessionKnowledgeBaseView[]> {
    await this.requirePersonalSession(userId, sessionId)
    return this.sessionKnowledgeBaseViews(userId, sessionId)
  }

  async setSessionKnowledgeBases(userId: string, sessionId: string, knowledgeBaseIds: string[]) {
    await this.requireLevel(userId, 'view')
    await this.requirePersonalSession(userId, sessionId)
    const requested = [...new Set(knowledgeBaseIds)]
    const current = await this.selectedSessionRows(userId, sessionId)
    const currentIds = new Set(current.map(item => item.id))
    // 只能添加当前可见的知识库；保留已不可见的旧选择不会让员工重新获得访问。
    const visible = new Set((await this.visibleBases(userId)).map(row => row.id))
    if (requested.some(id => !currentIds.has(id) && !visible.has(id))) throw notFound('知识库不存在或你没有查看权限')
    // D2（计划 6.4）：保存前归一化——用户可见的祖先覆盖其显式选中的后代时只保留祖先；持久化归一化结果。
    const normalized = await normalizeSessionKnowledgeBases(this.database, {
      userId,
      selectedBaseIds: requested,
      connectionId: this.connection.connectionId,
    })
    // D2：按展开后的可见总数校验 20 上限（父库 + 当前可见子库）；失败时不写入任何选择。
    const scope = await expandKnowledgeScope(this.database, {
      userId,
      selectedBaseIds: normalized,
      connectionId: this.connection.connectionId,
    })
    if (scope.total > maxSessionKnowledgeBases) {
      throw invalidRequest(`选择的知识库及其可见子库共 ${scope.total} 个，超过单次对话 ${maxSessionKnowledgeBases} 个上限，请改选子库`)
    }
    const wanted = new Set(normalized)
    const added = normalized.filter(id => !currentIds.has(id))
    const removed = current.filter(item => !wanted.has(item.id))
    await this.database.begin(async transaction => {
      if (removed.length) {
        await transaction`
          delete from session_knowledge_bases
           where tenant_id = ${tenantId} and session_id = ${sessionId}
             and knowledge_base_id in ${transaction(removed.map(item => item.id))}
        `
      }
      for (const id of added) {
        await transaction`
          insert into session_knowledge_bases (tenant_id, session_id, knowledge_base_id, added_by, added_at)
          values (${tenantId}, ${sessionId}, ${id}, ${userId}, clock_timestamp())
          on conflict do nothing
        `
      }
    })
    if (added.length || removed.length) {
      await this.record(userId, 'knowledge.session.update', sessionId, `对话中添加 ${added.length} 个、移除 ${removed.length} 个知识库`, 'session')
    }
    return this.sessionKnowledgeBaseViews(userId, sessionId)
  }

  private async requireLevel(userId: string, minimum: KnowledgeLevel): Promise<KnowledgeLevel> {
    if (!await this.connectionActive()) throw dependencyUnavailable('企业知识库尚未配置或已停用')
    const level = await knowledgeLevelOf(this.database, userId)
    if (levelRank[level] < levelRank[minimum]) {
      throw accessDenied(minimum === 'view' ? '你没有查看企业知识库的权限' : '你没有执行此操作的知识库权限')
    }
    return level
  }

  private async visibleBases(userId: string): Promise<BaseRow[]> {
    return this.database<BaseRow[]>`
      select kb.id, kb.external_id as "externalId", kb.connection_id as "connectionId",
             kb.name, kb.description, kb.parent_id as "parentId",
             case when kb.owner_user_id is not null then 'personal' else 'department' end as "scope",
             kb.owner_department_id as "ownerDepartmentId", d.name as "ownerDepartmentName",
             kb.owner_user_id as "ownerUserId", u.display_name as "ownerName",
             (
               exists (
                 select 1 from org_department_members m
                   join org_departments md on md.tenant_id = m.tenant_id and md.id = m.department_id and md.status = 'active'
                  where m.tenant_id = kb.tenant_id and m.user_id = ${userId} and m.department_id = kb.owner_department_id
               )
               or coalesce(kb.owner_user_id = ${userId}, false)
             ) as "ownedByMe",
             (
               exists (
                 select 1 from external_knowledge_base_maintainers mt
                  where mt.tenant_id = kb.tenant_id and mt.knowledge_base_id = kb.id and mt.user_id = ${userId}
               )
               or coalesce(kb.owner_user_id = ${userId}, false)
             ) as "maintainedByMe"
        from external_knowledge_bases kb
        left join org_departments d on d.tenant_id = kb.tenant_id and d.id = kb.owner_department_id
        left join users u on u.tenant_id = kb.tenant_id and u.id = kb.owner_user_id
       where kb.tenant_id = ${tenantId} and kb.status = 'active' and kb.connection_id = ${this.connection.connectionId}
         and kb.id in (${visibleBaseIdsSql(this.database, userId)})
       order by kb.created_at, kb.id
    `
  }

  private async requireVisible(userId: string, knowledgeBaseId: string): Promise<BaseRow> {
    const row = (await this.visibleBases(userId)).find(item => item.id === knowledgeBaseId)
    // 不可见与不存在同样回答，不泄露知识库名称。
    if (!row) throw notFound('知识库不存在或你没有查看权限')
    return row
  }

  /**
   * 文档管理只属于该知识库的维护人（RO8）；知识库管理（改名、可见部门、删除）属于知识库模块管理员，
   * 员工端只对归属本人直接所属部门的知识库开放，其余在管理端“企业知识库”处理（5.2）。
   */
  private async requireManage(userId: string, knowledgeBaseId: string, minimum: 'docs' | 'bases'): Promise<BaseRow> {
    const level = await this.requireLevel(userId, 'view')
    const row = await this.requireVisible(userId, knowledgeBaseId)
    if (minimum === 'docs' && !row.maintainedByMe) throw accessDenied('只有该知识库的维护人可以管理文档')
    if (minimum === 'bases' && (level !== 'bases' || !row.ownedByMe)) throw accessDenied('只能管理归属你所在部门的知识库')
    return row
  }


  /**
   * 文档必须属于这个知识库：先向 WeKnora 查询文档所属知识库，再执行操作（第 11 节）。用文档元数据批量
   * 接口查询：它已确认只需检索能力（retrieve），而单篇读取接口的 API Key 能力未在文档中声明。
   */
  private async requireDocument(row: BaseRow, documentId: string): Promise<Pick<WeKnoraDocument, 'id' | 'title' | 'fileName'>> {
    const [document] = await this.call(client => client.knowledgeBatch([documentId]))
    if (!document || document.id !== documentId || document.knowledge_base_id !== row.externalId || document.parse_status === 'deleting') {
      throw notFound('文档不存在')
    }
    return { id: document.id, title: document.title, fileName: document.file_name }
  }

  private async requirePersonalSession(userId: string, sessionId: string) {
    const [session] = await this.database<{ workspaceType: string }[]>`
      select w.workspace_type as "workspaceType"
        from sessions s
        join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
       where s.tenant_id = ${tenantId} and s.id = ${sessionId} and s.created_by = ${userId} and s.status = 'active'
    `
    if (!session) throw notFound('对话不存在')
    if (session.workspaceType !== 'personal') throw invalidRequest('目前只能在个人空间的对话中添加知识库')
  }

  private async selectedSessionRows(userId: string, sessionId: string): Promise<Array<{ id: string; name: string; available: boolean }>> {
    return this.database<Array<{ id: string; name: string; available: boolean }>>`
      select kb.id, kb.name,
             (kb.status = 'active' and kb.id in (${visibleBaseIdsSql(this.database, userId)})) as available
        from session_knowledge_bases skb
        join external_knowledge_bases kb on kb.tenant_id = skb.tenant_id and kb.id = skb.knowledge_base_id
       where skb.tenant_id = ${tenantId} and skb.session_id = ${sessionId}
       order by skb.added_at, kb.id
    `
  }

  /**
   * D2 会话选择视图：每个显式所选库附带 `includedCount`（自身 + 当前可见 active 后代数，最小 1），
   * 整个会话的展开结果超过 20 个时附带 `truncated`，不可用的选择附带 `hiddenParentSkipped`。
   * `includedCount` 与截断状态都按实时可见性计算，隐藏/已删除/不可用的库不计入。
   */
  private async sessionKnowledgeBaseViews(userId: string, sessionId: string): Promise<SessionKnowledgeBaseView[]> {
    const rows = await this.selectedSessionRows(userId, sessionId)
    const scope = await expandKnowledgeScope(this.database, {
      userId,
      selectedBaseIds: rows.map(row => row.id),
      connectionId: this.connection.connectionId,
    })
    return rows.map(row => ({
      id: row.id,
      name: row.name,
      available: row.available,
      includedCount: scope.includedCounts.get(row.id) ?? 1,
      ...(scope.truncated ? { truncated: true } : {}),
      ...(row.available ? {} : { hiddenParentSkipped: true }),
    }))
  }

  private async myDepartments(userId: string, options: { excludeRoot?: boolean } = {}): Promise<KnowledgeDepartmentOption[]> {
    const rows = await this.database<(KnowledgeDepartmentOption & { root: boolean })[]>`
      select d.id, d.name, m.is_primary as primary, d.parent_id is null as root
        from org_department_members m
        join org_departments d on d.tenant_id = m.tenant_id and d.id = m.department_id and d.status = 'active'
        join users u on u.tenant_id = m.tenant_id and u.id = m.user_id and u.status = 'active'
       where m.tenant_id = ${tenantId} and m.user_id = ${userId}
       order by m.is_primary desc, d.path
    `
    return rows.filter(row => !(options.excludeRoot && row.root)).map(({ root: _root, ...row }) => row)
  }

  private async grantsOf(knowledgeBaseIds: string[]): Promise<GrantRow[]> {
    if (!knowledgeBaseIds.length) return []
    return this.database<GrantRow[]>`
      select g.id, g.knowledge_base_id as "knowledgeBaseId", g.department_id as "departmentId",
             case when d.parent_id is null then '全公司' else d.name end as "departmentName",
             g.include_descendants as "includeDescendants", g.granted_via as "grantedVia"
        from external_knowledge_base_grants g
        join org_departments d on d.tenant_id = g.tenant_id and d.id = g.department_id and d.status = 'active'
       where g.tenant_id = ${tenantId} and g.status = 'active' and g.knowledge_base_id in ${this.database(knowledgeBaseIds)}
       order by g.created_at, g.id
    `
  }

  private view(
    row: BaseRow,
    level: KnowledgeLevel,
    grants: GrantRow[],
    stats: { knowledgeCount: number; processingCount: number; updatedAt: string | null } | undefined,
    tree: TreeFields,
    summary?: KnowledgeSubtreeStatistics,
  ): KnowledgeBaseView {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      scope: row.scope,
      ownerDepartmentId: row.ownerDepartmentId,
      ownerDepartmentName: row.ownerDepartmentName,
      ownerUserId: row.ownerUserId,
      ownerName: row.ownerName,
      // 维护人（RO-S5b）管理文档；个人库的所有者始终能管理自己库里的文档。
      canManageDocuments: row.maintainedByMe,
      canManageBase: row.ownedByMe && level === 'bases',
      subtreeDocumentCount: summary?.subtreeDocumentCount ?? null,
      subtreeProcessingCount: summary?.subtreeProcessingCount ?? null,
      documentCount: stats?.knowledgeCount ?? 0,
      processingCount: stats?.processingCount ?? 0,
      updatedAt: stats?.updatedAt ?? null,
      grants: grants.filter(grant => grant.knowledgeBaseId === row.id).map(({ knowledgeBaseId: _id, ...grant }) => grant),
      ...tree,
    }
  }

  /**
   * 计算列表/详情的树形展示字段。真实深度来自租户内完整 parent_id 链（不受可见性影响）；
   * parentId/parentName/ancestors 只包含当前用户可见的上级，隐藏上级不返回名称。
   */
  private async treeFieldsOf(rows: BaseRow[], level: KnowledgeLevel): Promise<Map<string, TreeFields>> {
    const visibleIds = new Set(rows.map(row => row.id))
    const rowsById = new Map(rows.map(row => [row.id, row]))
    const structure = await this.database<TreeRow[]>`
      select id, parent_id as "parentId", name
        from external_knowledge_bases
       where tenant_id = ${tenantId}
    `
    const structureById = new Map(structure.map(row => [row.id, row]))
    const trueDepthOf = (id: string) => {
      let depth = 0
      let current = structureById.get(id)?.parentId ?? null
      const seen = new Set<string>([id])
      while (current && depth < maxAncestorGuard && !seen.has(current)) {
        seen.add(current)
        depth += 1
        current = structureById.get(current)?.parentId ?? null
      }
      return depth
    }
    const visibleChildCounts = new Map<string, number>()
    for (const row of rows) {
      const parentId = structureById.get(row.id)?.parentId ?? row.parentId
      if (parentId && visibleIds.has(parentId)) visibleChildCounts.set(parentId, (visibleChildCounts.get(parentId) ?? 0) + 1)
    }
    const fields = new Map<string, TreeFields>()
    for (const row of rows) {
      const realParentId = structureById.get(row.id)?.parentId ?? row.parentId
      const parentVisible = realParentId !== null && visibleIds.has(realParentId)
      // 可见祖先始终按真实链计算，只收录当前用户可见的上级；隐藏祖先被跳过且绝不返回名称。
      const ancestors: KnowledgeBaseAncestorView[] = []
      if (realParentId) {
        let current: string | null = realParentId
        const chain: KnowledgeBaseAncestorView[] = []
        const seen = new Set<string>()
        while (current && !seen.has(current) && chain.length < maxAncestorGuard) {
          seen.add(current)
          const visibleRow = rowsById.get(current)
          if (visibleRow) chain.push({ id: visibleRow.id, name: visibleRow.name })
          current = structureById.get(current)?.parentId ?? null
        }
        ancestors.push(...chain.reverse())
      }
      const trueDepth = trueDepthOf(row.id)
      fields.set(row.id, {
        parentId: parentVisible ? realParentId : null,
        parentName: parentVisible ? rowsById.get(realParentId!)?.name ?? structureById.get(realParentId!)?.name ?? null : null,
        hasHiddenParent: realParentId !== null && !parentVisible,
        ancestors,
        depth: ancestors.length,
        trueDepth,
        canCreateChild: row.ownedByMe && level === 'bases' && trueDepth < maxKnowledgeTreeDepth - 1,
        visibleChildCount: visibleChildCounts.get(row.id) ?? 0,
      })
    }
    return fields
  }

  /** 固定建库使用的连接快照：地址、单调修订、嵌入模型与凭据引用/版本；连接停用或缺失时没有快照。 */
  private async connectionSnapshot(): Promise<ConnectionSnapshot | undefined> {
    const [row] = await this.database<ConnectionRowSnapshot[]>`
      select base_url as "baseUrl", configuration_revision as "configurationRevision",
             embedding_model_id as "embeddingModelId", credential_ref as "credentialRef",
             credential_hint as "credentialHint", status
        from external_knowledge_connections
       where tenant_id = ${tenantId} and id = ${this.connection.connectionId}
    `
    if (!row || row.status !== 'active') return undefined
    return {
      connectionId: this.connection.connectionId,
      baseUrl: row.baseUrl,
      configurationRevision: Number(row.configurationRevision),
      embeddingModelId: row.embeddingModelId,
      credentialRef: row.credentialRef,
      credentialHint: row.credentialHint,
      credentialVersion: row.credentialRef ? await this.credentialVersion(this.database, row.credentialRef) : null,
    }
  }

  private async credentialVersion(database: DatabaseClient, credentialRef: string): Promise<number | null> {
    const [row] = await database<{ version: number }[]>`
      select version from credential_secrets
       where tenant_id = ${tenantId} and credential_ref_id = ${credentialRef}
    `
    return row ? Number(row.version) : null
  }

  /** 树锁（与创建/移动、管理员删除及各连接变更入口共用同一租户级锁）。 */
  private async lockTree(transaction: DatabaseTransaction) {
    await transaction`
      select pg_advisory_xact_lock(hashtextextended(${`knowledge-tree:${tenantId}`}, 0::bigint))
    `
  }

  /**
   * 远端建库后在树锁事务内复核连接快照：地址、连接修订、嵌入模型、受管凭据引用/版本
   * （env-only 连接以凭据 hint 作为受控指纹）。任一变化都拒绝提交，防止旧实例库变成新连接下的 active 库。
   */
  private async requireConnectionUnchanged(database: DatabaseClient, snapshot: ConnectionSnapshot) {
    const [row] = await database<ConnectionRowSnapshot[]>`
      select base_url as "baseUrl", configuration_revision as "configurationRevision",
             embedding_model_id as "embeddingModelId", credential_ref as "credentialRef",
             credential_hint as "credentialHint", status
        from external_knowledge_connections
       where tenant_id = ${tenantId} and id = ${snapshot.connectionId}
       for update
    `
    if (!row || row.status !== 'active') throw stateConflict('知识库连接已变化，本次操作未保存，请重试')
    const currentVersion = row.credentialRef ? await this.credentialVersion(database, row.credentialRef) : null
    if (row.baseUrl !== snapshot.baseUrl
      || Number(row.configurationRevision) !== snapshot.configurationRevision
      || row.embeddingModelId !== snapshot.embeddingModelId
      || row.credentialRef !== snapshot.credentialRef
      || row.credentialHint !== snapshot.credentialHint
      || currentVersion !== snapshot.credentialVersion) {
      throw stateConflict('知识库连接已变化，本次操作未保存，请重试')
    }
  }

  /** 锁内复核操作者当前有效权限与部门成员关系（撤销先提交时拒绝）。 */
  private async requireActorStillEligible(database: DatabaseClient, userId: string, ownerDepartmentId: string | null) {
    const level = await knowledgeLevelOf(database, userId)
    if (levelRank[level] < levelRank.bases) throw accessDenied('你没有执行此操作的知识库权限')
    if (ownerDepartmentId && !await this.isDepartmentMemberIn(database, userId, ownerDepartmentId)) {
      throw accessDenied('只能管理归属你所在部门的知识库')
    }
  }

  private async isDepartmentMember(userId: string, departmentId: string): Promise<boolean> {
    return this.isDepartmentMemberIn(this.database, userId, departmentId)
  }

  private async isDepartmentMemberIn(database: DatabaseClient, userId: string, departmentId: string): Promise<boolean> {
    const [row] = await database<{ exists: boolean }[]>`
      select exists (
        select 1
          from org_department_members m
          join org_departments d on d.tenant_id = m.tenant_id and d.id = m.department_id and d.status = 'active'
          join users u on u.tenant_id = m.tenant_id and u.id = m.user_id and u.status = 'active'
         where m.tenant_id = ${tenantId} and m.user_id = ${userId} and m.department_id = ${departmentId}
      ) as exists
    `
    return row?.exists ?? false
  }

  /** 锁内复核父库仍 active、同连接、对当前用户可见且当前用户仍有管理资格，且归属与预检查一致。 */
  private async requireParentStillManageable(
    database: DatabaseClient,
    userId: string,
    parentId: string,
    connectionId: string,
    ownerDepartmentId: string | null,
    ownerUserId: string | null,
  ) {
    const [row] = await database<MoveLockRow[]>`
      select id, status, connection_id as "connectionId", owner_department_id as "ownerDepartmentId",
             owner_user_id as "ownerUserId", parent_id as "parentId", name
        from external_knowledge_bases
       where tenant_id = ${tenantId} and id = ${parentId}
       for update
    `
    if (!row || row.status !== 'active' || row.connectionId !== connectionId) {
      throw stateConflict('父知识库状态或归属已变化，请刷新后重试')
    }
    await this.requireRowStillManageable(database, userId, row)
    if (ownerDepartmentId) {
      if (row.ownerDepartmentId !== ownerDepartmentId) throw stateConflict('父知识库归属已变化，请刷新后重试')
    } else if (row.ownerUserId !== ownerUserId) {
      throw stateConflict('父知识库归属已变化，请刷新后重试')
    }
  }

  /** 锁内复核某库仍 active、对当前用户可见且当前用户仍有管理资格（部门成员或个人库所有者）。 */
  private async requireRowStillManageable(database: DatabaseClient, userId: string, row: MoveLockRow) {
    const [visible] = await database<{ visible: boolean }[]>`
      select exists (
        select 1 from (${visibleBaseIdsSql(database, userId)}) visible
         where visible.knowledge_base_id = ${row.id}
      ) as visible
    `
    if (!visible?.visible) throw notFound('知识库不存在或你没有查看权限')
    const owned = row.ownerUserId !== null
      ? row.ownerUserId === userId
      : Boolean(row.ownerDepartmentId) && await this.isDepartmentMemberIn(database, userId, row.ownerDepartmentId!)
    if (!owned) throw accessDenied('只能管理归属你所在部门的知识库')
  }

  /** 真实 parent_id 链深度（根 0）；按租户内全部行计算，不受可见性影响。 */
  private async trueDepth(database: DatabaseClient, knowledgeBaseId: string): Promise<number> {
    const [row] = await database<{ depth: number }[]>`
      with recursive chain as (
        select id, parent_id, 0 as depth
          from external_knowledge_bases
         where tenant_id = ${tenantId} and id = ${knowledgeBaseId}
        union all
        select parent.id, parent.parent_id, chain.depth + 1
          from external_knowledge_bases parent
          join chain on parent.tenant_id = ${tenantId} and parent.id = chain.parent_id
         where chain.depth < ${maxAncestorGuard}
      )
      select coalesce(max(depth), 0)::int as depth from chain
    `
    return Number(row?.depth ?? 0)
  }

  /** 当前库为根的子树最大真实深度（叶子 0）。 */
  private async subtreeHeight(database: DatabaseClient, knowledgeBaseId: string): Promise<number> {
    const [row] = await database<{ height: number }[]>`
      with recursive subtree as (
        select id, 0 as depth
          from external_knowledge_bases
         where tenant_id = ${tenantId} and id = ${knowledgeBaseId}
        union all
        select child.id, subtree.depth + 1
          from external_knowledge_bases child
          join subtree on child.tenant_id = ${tenantId} and child.parent_id = subtree.id
         where subtree.depth < ${maxAncestorGuard}
      )
      select coalesce(max(depth), 0)::int as height from subtree
    `
    return Number(row?.height ?? 0)
  }

  /** target 是否位于 ancestor 的真实子树内（用于拒绝成环移动）。 */
  private async isDescendantOf(database: DatabaseClient, targetId: string, ancestorId: string): Promise<boolean> {
    if (targetId === ancestorId) return true
    const [row] = await database<{ descendant: boolean }[]>`
      with recursive chain as (
        select id, parent_id, 0 as depth
          from external_knowledge_bases
         where tenant_id = ${tenantId} and id = ${targetId}
        union all
        select parent.id, parent.parent_id, chain.depth + 1
          from external_knowledge_bases parent
          join chain on parent.tenant_id = ${tenantId} and parent.id = chain.parent_id
         where chain.depth < ${maxAncestorGuard}
      )
      select exists (select 1 from chain where chain.depth > 0 and chain.id = ${ancestorId}) as descendant
    `
    return row?.descendant ?? false
  }

  private async requireMoveAllowed(current: BaseRow, target: BaseRow) {
    requireSameTreeScope(current, target)
    if (await this.isDescendantOf(this.database, target.id, current.id)) {
      throw stateConflict('不能把知识库移动到它自己的子库下')
    }
    await this.requireMoveDepth(current.id, target.id)
  }

  /**
   * 移动后的整棵子树深度：新库深度 = 目标真实深度 + 1（设为顶级为 0），加上原子树高度后不能超过 3 层。
   * 可传入事务连接，在树锁内用同一事务重新计算。
   */
  private async requireMoveDepth(knowledgeBaseId: string, parentId: string | null, database: DatabaseClient = this.database) {
    const targetDepth = parentId ? await this.trueDepth(database, parentId) : 0
    const newDepth = parentId ? targetDepth + 1 : 0
    const height = await this.subtreeHeight(database, knowledgeBaseId)
    if (newDepth + height > maxKnowledgeTreeDepth - 1) {
      throw invalidRequest('移动后知识库层级超过 3 层')
    }
  }

  /** 远端补偿：只用创建时的原客户端删除新建库；失败/结果未知时登记受控孤库对账事实。 */
  private async compensateRemoteCreate(userId: string, client: WeKnoraClient, externalId: string, name: string) {
    let compensated = false
    try {
      await client.deleteKnowledgeBase(externalId)
      compensated = true
    } catch {
      compensated = false
    }
    await this.audit.appendAudit(
      userId,
      compensated ? 'knowledge.base.create.compensate' : 'knowledge.base.orphan',
      externalId,
      compensated ? 'success' : 'failed',
      `trace-knowledge-${randomUUID()}`,
      compensated
        ? `新建知识库“${name}”提交前连接或权限已变化，已用创建时的原客户端删除远端库`
        : `新建知识库“${name}”提交前连接或权限已变化，原客户端补偿删除失败，需受控对账清理远端孤库`,
      'external_knowledge_base',
    ).catch(() => undefined)
  }

  /** 上传人：WeKnora 不记录平台员工身份，从平台审计取（第 8 节）。 */
  private async uploaders(documentIds: string[]): Promise<Map<string, string>> {
    if (!documentIds.length) return new Map()
    const rows = await this.database<{ objectId: string; name: string }[]>`
      select distinct on (a.object_id) a.object_id as "objectId", u.display_name as name
        from audit_events a
        join users u on u.tenant_id = a.tenant_id and u.id = a.actor_id
       where a.tenant_id = ${tenantId} and a.action = 'knowledge.document.upload' and a.result = 'success'
         and a.object_id in ${this.database(documentIds)}
       order by a.object_id, a.occurred_at desc
    `
    return new Map(rows.map(row => [row.objectId, row.name]))
  }

  private async displayName(userId: string): Promise<string | null> {
    const [row] = await this.database<{ name: string }[]>`
      select display_name as name from users where tenant_id = ${tenantId} and id = ${userId}
    `
    return row?.name ?? null
  }

  private async record(userId: string, action: string, objectId: string, detail: string, objectType = 'knowledge_base', knowledgeBaseId?: string) {
    await this.audit.appendAudit(
      userId, action, objectId, 'success', `trace-knowledge-${randomUUID()}`,
      knowledgeBaseId ? `${detail}（${knowledgeBaseId}）` : detail, objectType,
    )
  }

  /** 把 WeKnora 的错误翻译成员工能理解的提示，不带 API Key、请求或响应正文。 */
  private async call<T>(operation: (client: WeKnoraClient) => Promise<T>, messages: { conflict?: string } = {}): Promise<T> {
    const client = await this.connection.client()
    if (!client) throw dependencyUnavailable('企业知识库尚未配置或已停用')
    return this.callWithClient(client, () => operation(client), messages)
  }

  /** 用已固定的客户端执行远端操作（建库的远端调用与补偿必须使用同一个客户端）。 */
  private async callWithClient<T>(_client: WeKnoraClient, operation: () => Promise<T>, messages: { conflict?: string } = {}): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      if (error instanceof WeKnoraUnavailableError) throw dependencyUnavailable('知识库服务暂不可用，请稍后重试')
      if (error instanceof WeKnoraRequestError) {
        if (error.status === 409) throw stateConflict(messages.conflict ?? '知识库服务中已有同名对象，请换一个名称')
        if (error.status === 404) throw notFound('知识库服务中找不到该对象')
        throw invalidRequest('知识库服务拒绝了这个请求')
      }
      throw error
    }
  }
}

function requireName(value: string) {
  const name = value.trim()
  if (!name || name.length > 60) throw invalidRequest('名称长度为 1～60 个字')
  return name
}

/** 新建审计详情：带父库名称（计划 6.3）。 */
function createAuditDetail(
  name: string,
  parent: BaseRow | undefined,
  department: KnowledgeDepartmentOption | undefined,
  includeDescendants: boolean,
): string {
  const visibility = department
    ? `可见部门：${department.name}${includeDescendants ? '（含下级）' : ''}`
    : '仅自己可见'
  return parent ? `新建子库“${name}”于“${parent.name}”下，${visibility}` : `新建知识库“${name}”，${visibility}`
}

type TreeScopeRow = Pick<MoveLockRow, 'connectionId' | 'ownerDepartmentId' | 'ownerUserId'>

/** 移动的两端必须同 connection、同 scope、同归属（部门相同或同一个人）。 */
function requireSameTreeScope(current: TreeScopeRow, target: TreeScopeRow) {
  if (current.connectionId !== target.connectionId) {
    throw invalidRequest('只能在同一个知识库连接内调整上级')
  }
  const currentPersonal = current.ownerUserId !== null
  const targetPersonal = target.ownerUserId !== null
  if (currentPersonal !== targetPersonal) {
    throw invalidRequest('个人库与部门库不能互相调整上级')
  }
  if (currentPersonal ? current.ownerUserId !== target.ownerUserId : current.ownerDepartmentId !== target.ownerDepartmentId) {
    throw invalidRequest('只能移动到同一部门或同一个人的知识库下')
  }
}

/** 员工端筛选与 WeKnora 解析状态的对应，与 toDocumentStatus 的显示一致（WeKnora 一次只按一个状态筛选）。 */
const documentStatusFilters: Record<string, string[]> = {
  parsing: ['pending', 'processing', 'finalizing'],
  completed: ['completed'],
  failed: ['failed', 'cancelled'],
}

/** WeKnora 文档列表 `page_size` 的上限（v0.9.0 实测：超过即返回 400）。 */
const weknoraMaxPageSize = 1000

/**
 * 按一组解析状态分页：WeKnora 一次只按一个状态筛选，每个状态各取到本页末尾为止的文档，
 * 按 WeKnora 自身的顺序（创建时间倒序）合并、按 ID 去重（查询间隙里状态变化的文档只算一次）后截取本页。
 * 只有一个状态（或不筛选）时直接交给 WeKnora 分页。
 */
async function listByStatuses(
  client: WeKnoraClient,
  knowledgeBaseId: string,
  input: { keyword?: string; parseStatuses?: string[]; page: number; pageSize: number },
): Promise<{ items: WeKnoraDocument[]; total: number }> {
  const { keyword, parseStatuses, page, pageSize } = input
  if (!parseStatuses || parseStatuses.length === 1) {
    return client.listDocuments(knowledgeBaseId, { keyword, parseStatus: parseStatuses?.[0], page, pageSize })
  }
  const window = page * pageSize
  if (window > weknoraMaxPageSize) throw invalidRequest(`按解析状态筛选时只能查看前 ${weknoraMaxPageSize} 篇，请用关键词缩小范围`)
  const results = await Promise.all(parseStatuses.map(parseStatus => client.listDocuments(knowledgeBaseId, { keyword, parseStatus, page: 1, pageSize: window })))
  const unique = new Map(results.flatMap(result => result.items).map(item => [item.id, item]))
  const items = [...unique.values()]
    .sort((left, right) => (right.createdAt ?? '').localeCompare(left.createdAt ?? '') || left.id.localeCompare(right.id))
  const duplicates = results.reduce((sum, result) => sum + result.items.length, 0) - unique.size
  return { items: items.slice((page - 1) * pageSize, window), total: results.reduce((sum, result) => sum + result.total, 0) - duplicates }
}

function toDocumentStatus(parseStatus: string): KnowledgeDocumentStatus {
  if (parseStatus === 'completed') return 'completed'
  if (parseStatus === 'failed' || parseStatus === 'cancelled') return 'failed'
  return 'parsing'
}

function toDocumentView(document: WeKnoraDocument, uploadedBy: string | null): KnowledgeDocumentView {
  return {
    id: document.id,
    title: document.title || document.fileName,
    fileName: document.fileName,
    fileSize: document.fileSize,
    status: toDocumentStatus(document.parseStatus),
    errorMessage: document.errorMessage,
    uploadedBy,
    updatedAt: document.updatedAt,
  }
}
