import { tenantId } from '../../domain/tenant.ts'
import { createHash, randomUUID } from 'node:crypto'

import type { AuditTrail } from '../../domain/audit-trail.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { toolPreconditionFailed, toolUnavailable } from '../runtime/platform-tool-contract.ts'
import type { RuntimeKnowledgeDocument } from '../runtime/runtime-types.ts'
import { employeeCanRetrieveSql, visibleBaseIdsSql, visibleToAllMembersSql } from './knowledge-access.ts'
import { knowledgeApprovedSql } from '../authorization/agent-capability-approvals.ts'
import type { KnowledgeCitation, KnowledgeProvider, KnowledgeResolution, KnowledgeToolResult } from './knowledge-provider.ts'
import { maxSessionKnowledgeBases } from './knowledge-base-service.ts'
import type { KnowledgeRetrievalObservation, KnowledgeRetrievalObserver } from './knowledge-retrieval-observation.ts'
import type { KnowledgeRunEventPort } from './knowledge-run-event-port.ts'
import { expandKnowledgeScope, type ExpandedKnowledgeBase, type KnowledgeScope } from './knowledge-scope.ts'
import type { PostgresKnowledgeConnection } from './knowledge-connection.ts'
import { WeKnoraRequestError, WeKnoraUnavailableError, type WeKnoraClient, type WeKnoraFailureReason, type RetrievalBudget } from './weknora-client.ts'
import { knowledgeFooterHeading, knowledgeFooterNotes } from '../../domain/citation-footer.ts'

const maxContextDocuments = 6
const searchMatchCount = 16
/** Agent 知识检索工具每个 Attempt 最多调用的次数（KS3）。 */
export const maxKnowledgeToolCalls = 6
/**
 * WeKnora 分值在 0～1 之间（重排序或混合检索）。低于该值的分段不注入，避免每次都带上弱相关内容
 * （4.4 第 1 步）。2026-11-02 在 WeKnora v0.9.0、未配置重排序时校准：命中文档 0.56～0.83，无关提问最高
 * 0.36，相关提问中非目标文档最高 0.45。2026-11-11 启用重排序（qwen3-rerank）后复核：命中 0.62～0.91，非目标
 * 最高 0.43，无关提问最高 0.39，保持 0.5。契约测试中的“最低相关度”用例在升级或更换模型后复核。
 */
export const minimumRelevanceScore = 0.5
const maxExcerptLength = 4000
const maxSkippedBases = 20
const documentIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

/** 检索范围只要求平台库 ID、WeKnora 外部 ID 与名称。 */
type SearchBase = Pick<ExpandedKnowledgeBase, 'id' | 'externalId' | 'name'>

interface SelectedBaseRow {
  id: string
  externalId: string
  name: string
  visible: boolean
  /** 知识库因更换连接地址标为“原连接已更换”（功能规则第 11 节）。 */
  moved: boolean
}

/** 结果交付前复核的实时范围：全部不可用时按 skipped/unavailable 语义收敛，不交付旧片段。 */
type ScopeRecheck =
  | { state: 'ok'; baseIds: Set<string>; truncated: boolean }
  | { state: 'unavailable'; failureReason: 'not_configured' }
  /** 群聊中发起人或 Agent 已不能检索：按没有知识库执行，不逐条提示（GC-S4）。 */
  | { state: 'not_applicable' }
  | { state: 'skipped'; skippedBases: string[]; movedBases?: string[]; skippedReason?: 'agent_not_permitted' }

const baseNames = (bases: SelectedBaseRow[]) =>
  bases.map(base => base.name.trim()).filter(Boolean).slice(0, maxSkippedBases)

/**
 * 企业知识库接入 WeKnora（功能规则第 11 节）。可见范围按部门授权实时计算，
 * 检索范围 = 会话所选知识库 ∩ 当前可见知识库（5.7）；返回结果再按本次传入的知识库校验一次
 * （4.4 第 4 步）。员工与 Agent 都须具备查看级别（5.1、WK14）。
 */
/** 连续检索成功时，最多每隔这么久改写一次连接行的 last_success_at。 */
const successRecordIntervalMs = 60_000

export class WeKnoraKnowledgeProvider implements KnowledgeProvider {
  readonly connectionId: string
  private readonly database: DatabaseClient
  private readonly connection: PostgresKnowledgeConnection
  private readonly audit: AuditTrail | undefined
  private readonly observer: KnowledgeRetrievalObserver | undefined
  /** 工具侧截断事件经同一 Run 事件仓储写入（计算序号、触发 SSE），不另建写入链。 */
  private readonly runEvents: KnowledgeRunEventPort | undefined
  /** 本进程最近一次写入连接行的检索成功（见 recordSuccess）。 */
  private lastRecordedSuccess: { at: number; rerankOutcome: string | null } | null = null

  constructor(
    database: DatabaseClient,
    connection: PostgresKnowledgeConnection,
    audit?: AuditTrail,
    runEvents?: KnowledgeRunEventPort,
    observer?: KnowledgeRetrievalObserver,
  ) {
    this.database = database
    this.connection = connection
    this.connectionId = connection.connectionId
    this.audit = audit
    this.runEvents = runEvents
    this.observer = observer
  }

  /**
   * 执行前检索与知识检索工具共用的复核（5.1、5.3、5.7，WK14）：连接、员工与 Agent 的查看级别，
   * 以及会话所选知识库当前是否可见；群聊看群里添加的知识库，在职成员都能看才算可见（GC-S4）。
   * 每次调用都实时读取，不使用 Manifest 中冻结的结果。
   */
  private async evaluate(input: { sessionId: string; workspaceId?: string; userId: string; agentVersionId: string }) {
    const [levels] = await this.database<{ connection: boolean; employee: boolean; agent: boolean }[]>`
      select
        exists (
          select 1 from external_knowledge_connections c
           where c.tenant_id = ${tenantId} and c.id = ${this.connectionId} and c.status = 'active'
        ) as connection,
        ${employeeCanRetrieveSql(this.database, input.userId)} as employee,
        -- Agent 须已批准“检索企业知识库”（RO-S3），且执行身份有效。
        (${knowledgeApprovedSql(this.database, input.agentVersionId)} and exists (
          select 1 from agent_versions av
            join execution_principals ep on ep.tenant_id = av.tenant_id and ep.agent_id = av.agent_id
             and ep.kind = 'agent' and ep.status = 'active'
           where av.tenant_id = ${tenantId} and av.id = ${input.agentVersionId}
        )) as agent
    `
    const selected: SelectedBaseRow[] = input.workspaceId ? await this.database<SelectedBaseRow[]>`
      select kb.id, kb.external_id as "externalId", kb.name, false as moved,
             ${visibleToAllMembersSql(this.database, input.workspaceId)} as visible
        from workspace_knowledge_bases wkb
        join external_knowledge_bases kb on kb.tenant_id = wkb.tenant_id and kb.id = wkb.knowledge_base_id
       where wkb.tenant_id = ${tenantId} and wkb.workspace_id = ${input.workspaceId}
         -- 已删除或换过连接的库谁都检索不到，不算“因成员无权访问而暂停”。
         and kb.connection_id = ${this.connectionId} and kb.status = 'active'
       order by wkb.added_at, kb.id
    ` : await this.database<SelectedBaseRow[]>`
      select kb.id, kb.external_id as "externalId", kb.name,
             (kb.status = 'active' and kb.id in (${visibleBaseIdsSql(this.database, input.userId)})) as visible,
             kb.status = 'unavailable' as moved
        from session_knowledge_bases skb
        join external_knowledge_bases kb on kb.tenant_id = skb.tenant_id and kb.id = skb.knowledge_base_id
       where skb.tenant_id = ${tenantId} and skb.session_id = ${input.sessionId}
         and kb.connection_id = ${this.connectionId}
       order by skb.added_at, kb.id
    `
    return {
      levels: levels ?? { connection: false, employee: false, agent: false },
      selected,
    }
  }

  /** 个人对话按员工本人的可见范围展开；群聊的子库也须在职成员都能看（GC-S4）。 */
  private expandScope(input: { workspaceId?: string; userId: string }, selected: SelectedBaseRow[]): Promise<KnowledgeScope> {
    return expandKnowledgeScope(this.database, {
      userId: input.userId,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      selectedBaseIds: selected.map(base => base.id),
      connectionId: this.connectionId,
    })
  }

  /**
   * D2 结果交付前复核边界（计划 6.4）：重新读取当前员工/Agent 的 `knowledge:view`、连接状态、会话当前
   * 选择，并按同一展开规则 + 同一 20 上限重算检索范围。返回实时允许的知识库 ID 集合，供调用方剔除
   * 失权/移出范围的命中。
   *
   * 注意：这是“检索返回结果 → 平台写入引用/交给模型”之间的复核边界，**不是已证明的撤权交付栅栏**。
   * 它缩小了旧片段被交付的窗口，但不保证撤权提交与 DSH 实际 handoff 的线性化顺序；不能对外宣称
   * “撤权后不再交付”。
   */
  private async currentSearchScope(input: { sessionId: string; workspaceId?: string; userId: string; agentVersionId: string }): Promise<ScopeRecheck> {
    const { levels, selected } = await this.evaluate(input)
    if (!levels.connection) return { state: 'unavailable', failureReason: 'not_configured' }
    if (input.workspaceId) {
      if (!levels.employee || !levels.agent) return { state: 'not_applicable' }
      // 群里不带失权知识库的名称，回复全群可见。
      const expanded = await this.expandScope(input, selected)
      if (!expanded.bases.length) return { state: 'skipped', skippedBases: [] }
      return { state: 'ok', baseIds: new Set(expanded.bases.map(base => base.id)), truncated: expanded.truncated }
    }
    if (!levels.employee) return { state: 'skipped', skippedBases: baseNames(selected) }
    if (!levels.agent) return { state: 'skipped', skippedBases: [], skippedReason: 'agent_not_permitted' }
    const expanded = await this.expandScope(input, selected)
    const skippedBases = baseNames(selected.filter(base => !base.visible && !base.moved))
    const movedBases = baseNames(selected.filter(base => !base.visible && base.moved))
    const skips = { skippedBases, ...(movedBases.length ? { movedBases } : {}) }
    if (!expanded.bases.length) return { state: 'skipped', ...skips }
    return { state: 'ok', baseIds: new Set(expanded.bases.map(base => base.id)), truncated: expanded.truncated }
  }

  async resolveContext(input: {
    sessionId: string
    observationId?: string
    workspaceId?: string
    userId: string
    agentVersionId: string
    query: string
    fallbackQuery?: string
  }): Promise<KnowledgeResolution> {
    const empty = { documents: [], citations: [], skippedBases: [] }
    const { levels, selected } = await this.evaluate(input)
    if (input.workspaceId) {
      // 群里的知识库对每次 @Agent 都生效，不是为这一问添加的：没有添加，或发起人、这个 Agent 不能检索时，按没有知识库
      // 执行，不逐条提示。暂停的库不带名称，回复全群可见，看不到它的人也不该知道叫什么。
      if (!selected.length || !levels.employee || !levels.agent) return { status: 'not_applicable', ...empty }
      const client = levels.connection ? await this.connection.client() : null
      if (!client) return { status: 'unavailable', ...empty, failureReason: 'not_configured' }
      const scope = selected.filter(base => base.visible)
      const paused = scope.length < selected.length ? { groupPaused: true as const } : {}
      if (!scope.length) return { status: 'skipped', ...empty, ...paused }
      return this.retrieveContext(client, input, await this.expandScope(input, scope), { skippedBases: [], ...paused })
    }

    // Manifest 最多记 20 个名称；会话所选知识库没有数量上限，超出的不再逐一提示。
    const names = baseNames

    // 会话没有添加知识库：不具备检索条件时与之前相同，不进入 Manifest；否则按 WK18 提示添加知识库。
    if (!selected.length) {
      const ready = levels.connection && levels.employee && levels.agent && await this.connection.client() !== null
      return { status: ready ? 'not_selected' : 'not_applicable', ...empty }
    }
    // 功能规则第 11 节：员工添加了知识库但本次没有检索时，都要让模型与员工知道，不能静默按普通对话回答。
    // 连接停用、未配置或 API Key 读不出按不可用处理；这不是 WeKnora 故障，不写连接的失败记录。
    const client = levels.connection ? await this.connection.client() : null
    if (!client) return { status: 'unavailable', ...empty, failureReason: 'not_configured' }
    // 员工已不具备查看级别：所选知识库都按“你已无权查看”跳过。
    if (!levels.employee) return { status: 'skipped', ...empty, skippedBases: names(selected) }
    // Agent 的判断取其执行身份的全部岗位角色，不用与员工角色取交集后的权限（5.1、WK14）。
    if (!levels.agent) return { status: 'skipped', ...empty, skippedReason: 'agent_not_permitted' }

    // 原连接已更换的知识库单独提示，不说成“你已无权查看”，避免员工误以为被收回了权限。
    const skippedBases = names(selected.filter(base => !base.visible && !base.moved))
    const movedBases = names(selected.filter(base => !base.visible && base.moved))
    const skips = { skippedBases, ...(movedBases.length ? { movedBases } : {}) }
    // D2（计划 6.4）：检索范围 = 显式所选根库 + 各自当前可见的 active 后代，按根选择次序稳定排序后
    // 截断到 20 个；父库自身也参与检索。所选根不可见时整棵子树跳过（不静默改选子库）。
    const expanded = await this.expandScope(input, selected)
    if (!expanded.bases.length) return { status: 'skipped', documents: [], citations: [], ...skips, ...(expanded.truncated ? { truncated: true } : {}) }
    return this.retrieveContext(client, input, expanded, skips)
  }

  /** 执行前检索：先用本次提问，没有结果时补充检索一次；连不上时按不可用返回。 */
  private async retrieveContext(
    client: WeKnoraClient,
    input: { sessionId: string; observationId?: string; workspaceId?: string; userId: string; agentVersionId: string; query: string; fallbackQuery?: string },
    { bases: scope, truncated }: KnowledgeScope,
    skips: Pick<KnowledgeResolution, 'skippedBases' | 'movedBases' | 'groupPaused'>,
  ): Promise<KnowledgeResolution> {
    // 复核时才失权的命中：个人对话按名称提示，群聊只标记有知识库暂停。
    const withDropped = (names: string[]) => input.workspaceId
      ? { skippedBases: [], ...(names.length || skips.groupPaused ? { groupPaused: true as const } : {}) }
      : { skippedBases: [...new Set([...skips.skippedBases, ...names])].slice(0, maxSkippedBases) }
    // 补充检索（带上一条提问）共用一次检索超时的整体时限：首次检索照旧，补充检索只用剩余时间，
    // 发消息前最坏的同步等待不再叠加成两轮完整超时。
    const started = performance.now()
    const fallbackDeadline: RetrievalBudget = { deadline: Date.now() + client.searchTimeoutMs, retried: false }
    let retrieved: Awaited<ReturnType<WeKnoraKnowledgeProvider['retrieve']>>
    try {
      retrieved = await this.retrieve(client, input.query, scope, fallbackDeadline)
    } catch (error) {
      if (!(error instanceof WeKnoraUnavailableError || error instanceof WeKnoraRequestError)) throw error
      const failureReason = error instanceof WeKnoraUnavailableError ? error.reason : 'protocol'
      await this.recordFailure(failureReason, error instanceof WeKnoraUnavailableError ? error.rerankOutcome : null)
      await this.observe(input.observationId, started, {
        outcome: 'unavailable', reason: failureReason, rawHits: null, topScore: null, injectedDocuments: 0,
        searchedBaseIds: scope.map(base => base.id), matchedBaseIds: [], injectedBaseIds: [], unknownBaseAttribution: false,
      })
      return { status: 'unavailable', documents: [], citations: [], ...skips, failureReason, ...(truncated ? { truncated: true } : {}) }
    }
    // 功能规则第 11 节：本次提问没有结果时，再用“上一条提问 + 本次提问”检索一次，追问也能命中；两次结果不合并。
    // 第二次失败时保留第一次“没有找到”的结果，不算不可用。
    const fallbackQuery = input.fallbackQuery?.trim()
    if (!retrieved.documents.length && fallbackQuery && fallbackQuery !== input.query.trim()) {
      try {
        const second = await this.retrieve(client, fallbackQuery, scope, fallbackDeadline)
        retrieved = { ...second, rerankOutcome: second.rerankOutcome ?? retrieved.rerankOutcome }
      } catch (error) {
        if (!(error instanceof WeKnoraUnavailableError || error instanceof WeKnoraRequestError)) throw error
        console.warn('WeKnora fallback search failed; keeping the first empty result')
      }
    }
    await this.recordSuccess(retrieved.rerankOutcome)
    // D2 复核边界：WeKnora 搜索与文档元数据返回后、返回片段/引用前，按当前授权、连接状态、会话选择
    // 和同一展开/20 上限重新复核；失权或移出范围的命中一律丢弃，全失权时按 skipped/unavailable 收敛。
    const recheck = await this.currentSearchScope(input)
    if (recheck.state === 'unavailable') {
      return { status: 'unavailable', documents: [], citations: [], ...skips, failureReason: recheck.failureReason, ...(truncated ? { truncated: true } : {}) }
    }
    if (recheck.state === 'not_applicable') return { status: 'not_applicable', documents: [], citations: [], skippedBases: [] }
    if (recheck.state === 'skipped' && input.workspaceId) {
      return { status: 'skipped', documents: [], citations: [], skippedBases: [], groupPaused: true, ...(truncated ? { truncated: true } : {}) }
    }
    if (recheck.state === 'skipped') {
      return { status: 'skipped', documents: [], citations: [], skippedBases: recheck.skippedBases, ...(recheck.movedBases?.length ? { movedBases: recheck.movedBases } : {}), ...(recheck.skippedReason ? { skippedReason: recheck.skippedReason } : {}), ...(truncated ? { truncated: true } : {}) }
    }
    const keptIndexes: number[] = []
    const droppedNames: string[] = []
    retrieved.citations.forEach((citation, index) => {
      if (recheck.baseIds.has(citation.knowledgeBaseId)) keptIndexes.push(index)
      else droppedNames.push(citation.knowledgeBaseName)
    })
    // 命中的片段全部失权：不交付旧片段，按 skipped 语义收敛（避免页脚误报“没有找到相关内容”）。
    if (retrieved.citations.length && !keptIndexes.length) {
      return { status: 'skipped', documents: [], citations: [], ...withDropped(droppedNames), ...(truncated || recheck.truncated ? { truncated: true } : {}) }
    }
    const documents = keptIndexes.map(index => retrieved.documents[index]!)
    const citations = keptIndexes.map(index => retrieved.citations[index]!)
    const degradedReason = documents.length ? undefined : retrieved.rawHits === 0 ? 'no_results'
      : retrieved.topScore !== null && retrieved.topScore < minimumRelevanceScore ? 'below_threshold' : 'filtered_results'
    const searchedBaseIds = scope.filter(base => recheck.baseIds.has(base.id)).map(base => base.id)
    if (searchedBaseIds.length) {
      await this.observe(input.observationId, started, {
        outcome: 'ok', reason: degradedReason ?? null, rawHits: retrieved.rawHits, topScore: retrieved.topScore,
        injectedDocuments: documents.length, searchedBaseIds,
        matchedBaseIds: retrieved.matchedBaseIds.filter(id => recheck.baseIds.has(id)),
        injectedBaseIds: [...new Set(citations.map(citation => citation.knowledgeBaseId))],
        unknownBaseAttribution: retrieved.unknownBaseAttribution,
      })
    }
    return {
      status: 'ok',
      documents,
      citations,
      ...withDropped(droppedNames),
      diagnostics: {
        hits: retrieved.rawHits,
        topScore: retrieved.topScore,
        ...(degradedReason ? { degradedReason } : {}),
      },
      ...(skips.movedBases?.length ? { movedBases: skips.movedBases } : {}),
      ...(truncated || recheck.truncated ? { truncated: true } : {}),
    }
  }

  private async observe(
    attemptId: string | undefined,
    started: number,
    observation: Omit<KnowledgeRetrievalObservation, 'attemptId' | 'elapsedMs'>,
  ): Promise<void> {
    if (!attemptId || !this.observer) return
    try {
      await this.observer.record({ ...observation, attemptId, elapsedMs: Math.round(performance.now() - started) })
    } catch {
      console.warn('WeKnora retrieval observation write failed')
    }
  }

  /**
   * Agent 知识检索工具（功能规则第 11 节，KO9）：每次调用实时复核范围，筛选规则与执行前检索相同，
   * 结果写入引用快照并续编序号（KS5）。审计不记录检索词与摘录（KS6）；失败单独审计，不计入健康状态的
   * 检索与不可用次数（KS7）。
   */
  async searchForTool(input: {
    runId: string
    attemptId: string
    sessionId: string
    workspaceId?: string
    userId: string
    agentVersionId: string
    traceId: string
    query: string
    knowledgeBaseNames?: string[]
    callNumber: number
    signal?: AbortSignal
  }): Promise<KnowledgeToolResult> {
    if (input.callNumber > maxKnowledgeToolCalls) {
      throw toolPreconditionFailed(`本次回答的知识检索次数已用完（每次回答最多 ${maxKnowledgeToolCalls} 次），请依据已有资料回答或如实说明`)
    }
    const query = input.query.trim()
    if (!query) throw toolPreconditionFailed('检索词不能为空')
    const { levels, selected: added } = await this.evaluate(input)
    // 群聊只认在职成员都能看的，暂停的库连名称都不返回给 Agent。
    const selected = input.workspaceId ? added.filter(base => base.visible) : added
    if (!levels.employee || !levels.agent) {
      throw toolPreconditionFailed('当前不能检索企业知识库：员工或 AI 同事已没有知识库查看权限')
    }
    const client = levels.connection ? await this.connection.client() : null
    if (!client) throw toolUnavailable('企业知识库尚未配置或已停用，本次检索未执行')
    if (!selected.length) {
      throw toolPreconditionFailed(input.workspaceId ? '群里现在没有可以检索的知识库' : '这次对话没有添加知识库')
    }
    // D2（计划 6.4）：每次调用都按当前选择实时展开（显式所选根库 + 当前可见 active 后代），
    // 并按与执行前检索相同的稳定顺序截断到 20 个；工具不能沿用旧快照绕过当前上限。
    const expanded = await this.expandScope(input, selected)
    const place = input.workspaceId ? '群里' : '本次对话'
    const skippedRoots = selected.filter(base => !base.visible && !base.moved)
    const movedRoots = selected.filter(base => !base.visible && base.moved)
    let candidates = expanded.bases
    let skippedBases = baseNames(skippedRoots)
    let movedBases = baseNames(movedRoots)
    if (input.knowledgeBaseNames?.length) {
      const wanted = new Set(input.knowledgeBaseNames.map(name => name.trim()))
      const byName = new Map<string, ExpandedKnowledgeBase[]>()
      for (const base of expanded.bases) {
        const name = base.name.trim()
        byName.set(name, [...(byName.get(name) ?? []), base])
      }
      const unknown = [...wanted].filter(name => !byName.has(name))
      if (unknown.length) {
        throw toolPreconditionFailed(`这些知识库不在${place}添加的范围内：${unknown.join('、')}。可用的知识库：${[...byName.keys()].join('、')}`)
      }
      // 同名库明确拒绝歧义，不能因名称相同扩大检索范围；提示只列当前可见范围内的名称。
      const ambiguous = [...wanted].filter(name => (byName.get(name)?.length ?? 0) > 1)
      if (ambiguous.length) {
        throw toolPreconditionFailed(`这些知识库名称在${place}范围内有多个同名库，请改用唯一名称：${ambiguous.join('、')}`)
      }
      // 父库名展开其可见子树，子库名检索该子库及其可见后代（计划 6.4）；仍受当前 20 上限约束，
      // 因此不得用旧快照扩大范围。
      const children = new Map<string, ExpandedKnowledgeBase[]>()
      for (const base of expanded.bases) {
        if (!base.parentId) continue
        children.set(base.parentId, [...(children.get(base.parentId) ?? []), base])
      }
      const allowedIds = new Set<string>()
      const includeSubtree = (base: ExpandedKnowledgeBase) => {
        if (allowedIds.has(base.id)) return
        allowedIds.add(base.id)
        for (const child of children.get(base.id) ?? []) includeSubtree(child)
      }
      for (const name of wanted) for (const base of byName.get(name) ?? []) includeSubtree(base)
      candidates = expanded.bases.filter(base => allowedIds.has(base.id))
      skippedBases = baseNames(skippedRoots.filter(base => wanted.has(base.name.trim())))
      movedBases = baseNames(movedRoots.filter(base => wanted.has(base.name.trim())))
    }
    const scope = candidates
    if (!scope.length) throw toolPreconditionFailed('所选知识库当前都不可用（已删除、已无权查看或连接已更换）')
    input.signal?.throwIfAborted()
    const auditTarget = `Attempt ${input.attemptId}`

    let retrieved: Awaited<ReturnType<WeKnoraKnowledgeProvider['retrieve']>>
    try {
      retrieved = await this.retrieve(client, query, scope, { deadline: Date.now() + client.searchTimeoutMs, retried: false }, input.signal)
    } catch (error) {
      if (!(error instanceof WeKnoraUnavailableError || error instanceof WeKnoraRequestError)) throw error
      const reason = error instanceof WeKnoraUnavailableError ? error.reason : 'protocol'
      await this.recordFailure(reason, error instanceof WeKnoraUnavailableError ? error.rerankOutcome : null)
      await this.audit?.appendAudit(input.userId, 'knowledge.search.tool', input.runId, 'failed', input.traceId,
        `${auditTarget}：知识检索工具调用失败（${reason}），检索词 ${query.length} 字`, 'run')
      throw toolUnavailable('企业知识库暂不可用，本次检索未完成')
    }
    await this.recordSuccess(retrieved.rerankOutcome)
    // 工具超时或 Attempt 取消后不再写入引用：模型没有拿到的资料不能出现在页脚（评审 PR 118）。
    input.signal?.throwIfAborted()
    // D2 结果交付前复核边界（计划 6.4）：retrieve 之后、写引用/返回工具结果之前，按当前员工与 Agent
    // 授权、连接状态、会话选择及同一展开/20 上限重新复核；失权或移出范围的命中一律不写引用、不返回模型。
    // 这是复核边界，不是已证明的撤权交付栅栏，不宣称“撤权后不再交付”。
    const recheck = await this.currentSearchScope(input)
    if (recheck.state === 'unavailable') throw toolUnavailable('企业知识库尚未配置或已停用，本次检索未完成')
    if (recheck.state === 'not_applicable') throw toolPreconditionFailed('当前不能检索企业知识库：员工或 AI 同事已没有知识库查看权限')
    if (recheck.state === 'skipped') {
      throw toolPreconditionFailed(recheck.skippedReason
        ? '当前不能检索企业知识库：员工或 AI 同事已没有知识库查看权限'
        : '所选知识库当前都不可用（已删除、已无权查看或连接已更换）')
    }
    const citations = retrieved.citations.filter(citation => recheck.baseIds.has(citation.knowledgeBaseId))
    const truncated = expanded.truncated || recheck.truncated
    input.signal?.throwIfAborted()
    // D2：工具侧首次发生截断时，先把事件写入同一 Run 事件链，确认落库后才写引用/返回结果；
    // 失败即关闭：不把已截断结果当作正常成功交给模型。
    if (truncated) await this.confirmToolScopeTruncation(input)
    const ordinals = await this.appendToolCitations(input, citations)
    await this.audit?.appendAudit(input.userId, 'knowledge.search.tool', input.runId, 'success', input.traceId,
      `${auditTarget}：知识检索工具（第 ${input.callNumber} 次），检索词 ${query.length} 字，知识库 ${scope.map(base => base.id).join('、')}，`
        + `命中 ${citations.map(citation => `${citation.externalDocumentId}:${citation.relevanceScore.toFixed(3)}`).join('、') || '无'}`,
      'run')
    return {
      documents: citations.map((citation, index) => ({
        ordinal: ordinals[index]!,
        title: citation.title,
        knowledgeBaseName: citation.knowledgeBaseName,
        updatedDate: citation.documentUpdatedAt.slice(0, 10),
        excerpt: citation.excerpt,
      })),
      skippedBases,
      movedBases,
      remainingCalls: maxKnowledgeToolCalls - input.callNumber,
      ...(truncated ? { truncated: true } : {}),
    }
  }

  /**
   * 引用续编（KS5）：接在本 Attempt 已有引用之后编号；同一文档、同一校验值的分段已在本 Attempt 中出现时
   * 不新增行，沿用原序号。锁住 Attempt 行，序号分配与写入在同一事务中完成。
   */
  /** 工具侧截断事件确认：每 Attempt 只写一次；落库失败让工具明确失败，不静默返回截断结果。 */
  private async confirmToolScopeTruncation(input: { runId: string; attemptId: string; traceId: string }): Promise<void> {
    if (!this.runEvents) throw toolUnavailable('知识库检索范围截断状态无法确认，本次检索不返回结果')
    const [existing] = await this.database<{ exists: boolean }[]>`
      select exists (
        select 1 from run_events
         where tenant_id = ${tenantId} and attempt_id = ${input.attemptId}
           and event_type = 'knowledge.scope.truncated'
      ) as exists
    `
    if (existing?.exists) return
    try {
      await this.runEvents.appendSystemEvent({
        tenantId,
        runId: input.runId,
        attemptId: input.attemptId,
        eventType: 'knowledge.scope.truncated',
        displayMessage: '知识库检索范围已截断',
        safeMetadata: { limit: maxSessionKnowledgeBases },
        traceId: input.traceId,
        occurredAt: new Date().toISOString(),
      })
    } catch {
      throw toolUnavailable('知识库检索范围截断状态无法确认，本次检索不返回结果')
    }
  }

  private async appendToolCitations(input: { runId: string; attemptId: string }, citations: KnowledgeCitation[]): Promise<number[]> {
    if (!citations.length) return []
    return this.database.begin(async transaction => {
      await transaction`select id from run_attempts where tenant_id = ${tenantId} and id = ${input.attemptId} for update`
      const existing = await transaction<{ ordinal: number; externalDocumentId: string; contentChecksum: string }[]>`
        select ordinal, external_document_id as "externalDocumentId", content_checksum as "contentChecksum"
          from run_knowledge_citations where tenant_id = ${tenantId} and attempt_id = ${input.attemptId}
      `
      const known = new Map(existing.map(row => [`${row.externalDocumentId}|${row.contentChecksum}`, row.ordinal]))
      let next = existing.reduce((max, row) => Math.max(max, row.ordinal), 0) + 1
      const ordinals: number[] = []
      for (const citation of citations) {
        const key = `${citation.externalDocumentId}|${citation.contentChecksum}`
        const reused = known.get(key)
        if (reused !== undefined) {
          ordinals.push(reused)
          continue
        }
        await transaction`
          insert into run_knowledge_citations (
            id, tenant_id, run_id, attempt_id, ordinal, external_document_id, knowledge_base_id, knowledge_base_name,
            title, file_name, document_updated_at, content_checksum, excerpt, relevance_score, source
          ) values (
            ${`run-knowledge-${randomUUID()}`}, ${tenantId}, ${input.runId}, ${input.attemptId}, ${next},
            ${citation.externalDocumentId}, ${citation.knowledgeBaseId}, ${citation.knowledgeBaseName}, ${citation.title},
            ${citation.fileName}, ${citation.documentUpdatedAt}, ${citation.contentChecksum}, ${citation.excerpt},
            ${citation.relevanceScore}, 'tool'
          )
        `
        known.set(key, next)
        ordinals.push(next)
        next += 1
      }
      return ordinals
    })
  }

  async addCitationFooter(attemptId: string, answer: string): Promise<string> {
    // D2 截断方案 A：页脚判据优先本 Run 已确认落库的 knowledge.scope.truncated 事件，其次 Manifest
    // 顶层 knowledge_truncated。两者都不满足不显示截断提示；两条同时成立也只提示一次。
    const [attempt] = await this.database<{
      status: string | null; skipped: string[] | null; moved: string[] | null; reason: string | null
      truncated: boolean | null; truncationEvent: boolean; inGroup: boolean
    }[]>`
      select manifest->>'knowledge_status' as status, manifest ? 'group_context' as "inGroup", manifest->'knowledge_skipped_bases' as skipped,
             manifest->'knowledge_moved_bases' as moved,
             manifest->>'knowledge_skipped_reason' as reason,
             case when jsonb_typeof(manifest->'knowledge_truncated') = 'boolean'
                  then (manifest->>'knowledge_truncated')::boolean else null end as truncated,
             exists (
               select 1 from run_events e
                where e.tenant_id = ${tenantId} and e.attempt_id = ${attemptId}
                  and e.event_type = 'knowledge.scope.truncated'
                  and e.safe_metadata->>'late' is distinct from 'true'
             ) as "truncationEvent"
        from run_attempts where tenant_id = ${tenantId} and id = ${attemptId}
    `
    const citations = await this.database<{ ordinal: number; documentId: string; title: string; updatedAt: Date }[]>`
      select ordinal, external_document_id as "documentId", title, document_updated_at as "updatedAt"
        from run_knowledge_citations
       where tenant_id = ${tenantId} and attempt_id = ${attemptId}
       order by ordinal
    `
    const sections: string[] = []
    if (citations.length) {
      // 功能规则第 11 节：列出的是本次注入的全部资料，不代表模型都引用了。同一篇文档的多个分段合并为一行，
      // 列出它的全部序号（评审 PR 118：检索工具可能取到同一文档的另一个分段）。
      const documents = new Map<string, { ordinals: number[]; title: string; updatedAt: Date }>()
      for (const row of citations) {
        const entry = documents.get(row.documentId)
        if (entry) entry.ordinals.push(row.ordinal)
        else documents.set(row.documentId, { ordinals: [row.ordinal], title: row.title, updatedAt: row.updatedAt })
      }
      sections.push([knowledgeFooterHeading, ...[...documents.values()].map(document =>
        `- ${document.ordinals.map(ordinal => `【${ordinal}】`).join('')}${document.title}（更新于 ${formatDate(document.updatedAt)}）`)].join('\n'))
    } else if (attempt?.status === 'ok' && !attempt.inGroup) {
      // 群里的知识库对每次 @Agent 都生效，多数问题与它无关，不逐条写“没有找到”。
      sections.push(knowledgeFooterNotes.noMatch)
    }
    if (attempt?.truncated === true || attempt?.truncationEvent === true) {
      sections.push(knowledgeFooterNotes.scopeTruncated)
    }
    if (attempt?.reason === 'agent_not_permitted') {
      sections.push(knowledgeFooterNotes.agentNotPermitted)
    }
    for (const name of attempt?.skipped ?? []) sections.push(knowledgeFooterNotes.skipped(name))
    for (const name of attempt?.moved ?? []) sections.push(knowledgeFooterNotes.moved(name))
    if (attempt?.status === 'unavailable') sections.push(knowledgeFooterNotes.unavailable)
    if (!sections.length) return answer
    return answer.trim() ? `${answer.trim()}\n\n${sections.join('\n\n')}` : sections.join('\n\n')
  }

  private retrieve(client: WeKnoraClient, query: string, scope: SearchBase[], budget: RetrievalBudget, signal?: AbortSignal): ReturnType<WeKnoraKnowledgeProvider['retrieveDocuments']> {
    return client.withRetrieval(budget, signal, () => this.retrieveDocuments(client, query, scope, budget, signal))
  }

  private async retrieveDocuments(client: WeKnoraClient, query: string, scope: SearchBase[], budget: RetrievalBudget, signal?: AbortSignal): Promise<{
    documents: RuntimeKnowledgeDocument[]
    citations: KnowledgeCitation[]
    rerankOutcome: string | null
    rawHits: number
    topScore: number | null
    matchedBaseIds: string[]
    unknownBaseAttribution: boolean
  }> {
    const byExternalId = new Map(scope.map(base => [base.externalId, base]))
    const { results, rerankOutcome } = await client.search({
      query,
      knowledgeBaseIds: scope.map(base => base.externalId),
      matchCount: searchMatchCount,
      budget, deadline: budget.deadline,
      ...(signal === undefined ? {} : { signal }),
    })
    const eligible = results.filter(result => Number.isFinite(result.score) && (result.knowledge_base_id === undefined || byExternalId.has(result.knowledge_base_id)))
    const attributed = eligible.map(result => result.knowledge_base_id === undefined
      ? (scope.length === 1 ? scope[0]?.id : undefined)
      : byExternalId.get(result.knowledge_base_id)?.id)
    const diagnostics = {
      rawHits: eligible.length,
      topScore: eligible.length ? Math.max(...eligible.map(result => result.score)) : null,
      matchedBaseIds: [...new Set(attributed.filter((id): id is string => id !== undefined))],
      unknownBaseAttribution: attributed.includes(undefined),
    }
    // 4.4：去掉弱相关分段，每篇文档只留得分最高的分段；校验后取前 3 篇，被丢弃的由后面的候选补上。
    const best = new Map<string, typeof results[number]>()
    for (const result of [...results].sort((a, b) => b.score - a.score)) {
      if (!Number.isFinite(result.score) || result.score < minimumRelevanceScore || best.has(result.knowledge_id)) continue
      if (result.knowledge_base_id !== undefined && !byExternalId.has(result.knowledge_base_id)) {
        console.warn('WeKnora returned a chunk outside the requested knowledge bases; dropped')
        continue
      }
      best.set(result.knowledge_id, result)
    }
    if (!best.size) return { documents: [], citations: [], rerankOutcome, ...diagnostics }
    const metadata = new Map((await client.knowledgeBatch([...best.keys()], { budget, deadline: budget.deadline, ...(signal === undefined ? {} : { signal }) })).map(item => [item.id, item]))
    const documents: RuntimeKnowledgeDocument[] = []
    const citations: KnowledgeCitation[] = []
    for (const result of best.values()) {
      if (documents.length === maxContextDocuments) break
      const document = metadata.get(result.knowledge_id)
      // 单篇文档的元数据缺失（例如两次请求之间被删除）只丢弃这一篇；接口本身失败才算不可用（4.4 第 3 步）。
      if (!document) {
        console.warn('WeKnora document metadata is missing; dropped')
        continue
      }
      const base = byExternalId.get(document.knowledge_base_id)
      const documentId = `weknora:${result.knowledge_id}`
      if (!base || (result.knowledge_base_id !== undefined && result.knowledge_base_id !== document.knowledge_base_id)) {
        console.warn('WeKnora document belongs to a knowledge base outside the request; dropped')
        continue
      }
      if (!documentIdPattern.test(documentId)) {
        console.warn('WeKnora knowledge id does not match the platform ID format; dropped')
        continue
      }
      const updatedAt = new Date(document.updated_at)
      const title = result.knowledge_title.trim() || document.title.trim() || result.knowledge_filename.trim()
        || document.file_name.trim() || '未命名文档'
      const excerpt = truncateExcerpt(result.content)
      if (!excerpt.trim()) continue
      const contentChecksum = createHash('sha256').update(result.content).digest('hex')
      documents.push({
        documentId,
        title,
        version: formatVersion(updatedAt),
        effectiveDate: formatDate(updatedAt),
        source: `knowledge:${base.name}`,
        contentChecksum,
        excerpt,
      })
      citations.push({
        ordinal: citations.length + 1,
        externalDocumentId: result.knowledge_id,
        knowledgeBaseId: base.id,
        knowledgeBaseName: base.name,
        title,
        fileName: result.knowledge_filename || document.file_name,
        documentUpdatedAt: updatedAt.toISOString(),
        contentChecksum,
        excerpt,
        relevanceScore: result.score,
      })
    }
    return { documents, citations, rerankOutcome, ...diagnostics }
  }

  /** 记录成功与本次重排序结果（功能规则第 11 节）：WeKnora 重排序降级时检索照常返回，只能靠这里让管理员看到。 */
  private async recordSuccess(rerankOutcome: string | null) {
    // 审核报告 2.4.4：检索成功不必每次都改写连接行。管理端只用它显示“最近成功”与“暂不可用”是否已恢复，
    // 一分钟内重复成功、重排序结果也没变时跳过；本进程记过失败后的第一次成功照常立即写入。
    const now = Date.now()
    const last = this.lastRecordedSuccess
    if (last && now - last.at < successRecordIntervalMs && (rerankOutcome === null || rerankOutcome === last.rerankOutcome)) return
    this.lastRecordedSuccess = { at: now, rerankOutcome: rerankOutcome ?? last?.rerankOutcome ?? null }
    // 只是管理端的健康状态：写不进去不能让已经取回知识的对话失败，下次成功再补写。
    try {
      await this.database`
        update external_knowledge_connections
           set last_success_at = now(),
               last_rerank_outcome = coalesce(${rerankOutcome}, last_rerank_outcome),
               last_rerank_at = case when ${rerankOutcome}::text is null then last_rerank_at else now() end
         where tenant_id = ${tenantId} and id = ${this.connectionId}
      `
    } catch (error) {
      this.lastRecordedSuccess = last
      console.warn('WeKnora success status write failed', error)
    }
  }

  private async recordFailure(reason: WeKnoraFailureReason, rerankOutcome: string | null = null) {
    console.warn(`WeKnora unavailable: ${reason}`)
    this.lastRecordedSuccess = null
    await this.database`
      update external_knowledge_connections
         set last_failure_at = now(), last_failure_reason = ${reason},
             last_rerank_outcome = coalesce(${rerankOutcome}, last_rerank_outcome),
             last_rerank_at = case when ${rerankOutcome}::text is null then last_rerank_at else now() end
       where tenant_id = ${tenantId} and id = ${this.connectionId}
    `
  }
}

function formatDate(value: Date) {
  return value.toISOString().slice(0, 10)
}

/** WeKnora 文档没有版本号：用更新时间 YYYYMMDD.HHmm（4.5）。 */
function formatVersion(value: Date) {
  const iso = value.toISOString()
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}.${iso.slice(11, 13)}${iso.slice(14, 16)}`
}

/** 超过 4000 字时按码点截断并加“…”，不切开代理对，总长不超过编译校验的上限（4.5）。 */
function truncateExcerpt(content: string) {
  if (content.length <= maxExcerptLength) return content
  let excerpt = ''
  for (const character of content) {
    if (excerpt.length + character.length > maxExcerptLength - 1) break
    excerpt += character
  }
  return `${excerpt}…`
}
