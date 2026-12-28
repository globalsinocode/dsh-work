import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { visibleBaseIdsSql, visibleToAllMembersSql } from './knowledge-access.ts'
import { maxSessionKnowledgeBases } from './knowledge-base-service.ts'

const tenantId = 'tenant-dsh-work'
/** 祖先/展开链的最大深度保护：正常树最多 3 层，损坏数据也不能让递归查询无限循环。 */
const maxScopeDepth = 32

/**
 * 会话所选知识库的检索展开结果（D2，计划 6.4）：只包含当前用户可见的
 * `status = 'active'` 库（根库自身也必须可见），父库授权不下放。
 */
export interface ExpandedKnowledgeBase {
  /** 展开它的显式所选根库（会话选择的根/子库 ID）。 */
  rootId: string
  id: string
  externalId: string
  name: string
  /** 相对所选根的可见层深：根 0、子 1、孙 2。 */
  depth: number
  /** 真实父 ID；用于按名称收窄时包含该库的可见后代。 */
  parentId: string | null
}

export interface KnowledgeScope {
  /**
   * 稳定排序（根选择次序 → 同层 created_at、id）后按 {@link maxSessionKnowledgeBases}
   * 截断的实际检索范围。
   */
  bases: ExpandedKnowledgeBase[]
  /** 截断前的可见展开总数；用于 includedCount 与 20 上限校验。 */
  total: number
  /** 展开结果超过 20 个，本次检索范围被稳定截断。 */
  truncated: boolean
  /** 每个可见被选根展开后的全部库数量（自身 + 可见 active 后代，截断前），用于 includedCount。 */
  includedCounts: Map<string, number>
}

interface ScopeRow {
  rootId: string
  id: string
  externalId: string
  name: string
  depth: number
  parentId: string | null
}

/**
 * 展开会话所选的知识库（D2，计划 6.4）：对每个显式所选根库，按递归 CTE 向下展开自身与全部
 * `status = 'active'` 且当前用户可见的后代，并过滤掉不同连接的库。根库不可见时整棵子树不展开
 * （执行前检索与 knowledge_search 工具共用这一口径）。结果按“根的选择次序 → 同层 created_at、id”
 * 稳定排序，超过 20 个时取前 20 个并标记 truncated。
 */
export async function expandKnowledgeScope(
  database: DatabaseClient,
  input: {
    userId: string
    /** 群聊所在的群（GC-S4）：根库与子库都改按“在职成员都能看”判断，不看发起人本人。 */
    workspaceId?: string
    selectedBaseIds: string[]
    connectionId?: string
  },
): Promise<KnowledgeScope> {
  // 去重但保留会话选择的先后顺序（会话表按 added_at、id 读取）。
  const selectedBaseIds = [...new Set(input.selectedBaseIds)]
  const includedCounts = new Map<string, number>()
  if (!selectedBaseIds.length) return { bases: [], total: 0, truncated: false, includedCounts }
  const connectionId = input.connectionId ?? null
  const visible = (id: ReturnType<DatabaseClient>) => input.workspaceId
    ? visibleToAllMembersSql(database, input.workspaceId, [], id)
    : database`${id} in (${visibleBaseIdsSql(database, input.userId)})`
  const rows = await database<ScopeRow[]>`
    with recursive roots as (
      select kb.id, kb.external_id, kb.name, kb.parent_id, kb.created_at,
             kb.id as root_id, 0 as depth, sel.ordinality::int as root_order
        from unnest(${selectedBaseIds}::text[]) with ordinality as sel(id, ordinality)
        join external_knowledge_bases kb
          on kb.tenant_id = ${tenantId} and kb.id = sel.id
       where kb.status = 'active'
         and (${connectionId}::text is null or kb.connection_id = ${connectionId})
         and ${visible(database`kb.id`)}
    ), tree as (
      select id, external_id, name, parent_id, created_at, root_id, depth, root_order
        from roots
      union all
      select child.id, child.external_id, child.name, child.parent_id, child.created_at,
             tree.root_id, tree.depth + 1, tree.root_order
        from tree
        join external_knowledge_bases child
          on child.tenant_id = ${tenantId} and child.parent_id = tree.id
       where child.status = 'active'
         and tree.depth < ${maxScopeDepth}
         and (${connectionId}::text is null or child.connection_id = ${connectionId})
         and ${visible(database`child.id`)}
    )
    select root_id as "rootId", id, external_id as "externalId", name, depth, parent_id as "parentId"
      from tree
     order by root_order, depth, created_at, id
  `
  for (const row of rows) includedCounts.set(row.rootId, (includedCounts.get(row.rootId) ?? 0) + 1)
  // 群里可以同时添加上级库和它的子库（个人对话保存时已归一化）：同一个库只算一次，保留先出现的。
  const seen = new Set<string>()
  const unique = rows.filter(row => !seen.has(row.id) && seen.add(row.id))
  const bases = unique.slice(0, maxSessionKnowledgeBases).map(({ rootId, id, externalId, name, depth, parentId }) => ({
    rootId, id, externalId, name, depth, parentId,
  }))
  return { bases, total: unique.length, truncated: unique.length > maxSessionKnowledgeBases, includedCounts }
}

/**
 * 归一化会话选择（D2，计划 6.4）：当用户显式选中的祖先覆盖另一个显式选中的后代，且两者当前都可见、
 * `status = 'active'` 时，只保留祖先、丢弃后代。
 *
 * 只丢弃“当前可见祖先”覆盖的后代：祖先已不可见时保留原选择，执行时整棵子树跳过并提示用户重新选择，
 * 绝不静默改写成子库；归一化结果由调用方持久化。返回顺序与输入一致（已去重）。
 */
export async function normalizeSessionKnowledgeBases(
  database: DatabaseClient,
  input: { userId: string; selectedBaseIds: string[]; connectionId?: string },
): Promise<string[]> {
  const selectedBaseIds = [...new Set(input.selectedBaseIds)]
  if (selectedBaseIds.length < 2) return selectedBaseIds
  const connectionId = input.connectionId ?? null
  // 从每个显式所选库沿真实 parent_id 链向上走，记录“祖先也是显式所选”的后代；再按当前可见性过滤。
  const rows = await database<{ descendantId: string }[]>`
    with recursive selected as (
      select unnest(${selectedBaseIds}::text[]) as id
    ), chain as (
      select kb.id as descendant_id, kb.parent_id as ancestor_id, 1 as depth
        from external_knowledge_bases kb
        join selected on selected.id = kb.id
       where kb.tenant_id = ${tenantId}
      union all
      select chain.descendant_id, parent.parent_id, chain.depth + 1
        from chain
        join external_knowledge_bases parent
          on parent.tenant_id = ${tenantId} and parent.id = chain.ancestor_id
       where chain.depth < ${maxScopeDepth} and parent.parent_id is not null
    )
    select distinct chain.descendant_id as "descendantId"
      from chain
      join selected on selected.id = chain.ancestor_id
      join external_knowledge_bases descendant
        on descendant.tenant_id = ${tenantId} and descendant.id = chain.descendant_id
      join external_knowledge_bases ancestor
        on ancestor.tenant_id = ${tenantId} and ancestor.id = chain.ancestor_id
     where descendant.status = 'active' and ancestor.status = 'active'
       and (${connectionId}::text is null
            or (descendant.connection_id = ${connectionId} and ancestor.connection_id = ${connectionId}))
       and descendant.id in (${visibleBaseIdsSql(database, input.userId)})
       and ancestor.id in (${visibleBaseIdsSql(database, input.userId)})
  `
  const covered = new Set(rows.map(row => row.descendantId))
  return selectedBaseIds.filter(id => !covered.has(id))
}
