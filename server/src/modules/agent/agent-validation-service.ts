import { tenantId } from '../../domain/tenant.ts'
import { randomUUID } from 'node:crypto'

import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import type { McpSkipReason } from '../../domain/types.ts'
import { requireAdminModuleActor } from '../authorization/admin-actor.ts'
import { assertAgentCapabilityWithinActor } from './agent-access-service.ts'
import type { PostgresSkillService } from '../skill/postgres-skill-service.ts'
import type { McpScopePort } from '../tool/postgres-mcp-connector-service.ts'
import type { PostgresAgentService } from './postgres-agent-service.ts'
import type { ReleaseTrialResult, ReleaseTrialRunner } from './release-trial-runner.ts'
import { agentVersionOrderDesc } from './agent-version-number.ts'
import { RequestError, invalidRequest, notFound, stateConflict } from '../../domain/request-errors.ts'
import { appendAgentAudit } from './agent-audit.ts'
import { assertAgentMutationRevision, retireAbandonedCandidates } from './agent-rows.ts'
import {
  evaluateReleaseChecks, failedChecksMessage, loadVersion, sameBehavior,
  type ReleaseCheck, type VersionShape,
} from './agent-release-checks.ts'
import { AGENT_RELEASE_LIMITS } from './agent-release-limits.ts'

export type { ReleaseCheck } from './agent-release-checks.ts'

const { maxTestCases: MAX_TEST_CASES, maxTestCaseChars: MAX_TEST_CASE_CHARS, maxNoteChars: MAX_NOTE_CHARS } = AGENT_RELEASE_LIMITS
/** Answers are kept in full for review up to this size. */
const MAX_OUTPUT_CHARS = 64 * 1024

export type ValidationCaseSource = 'example' | 'routine' | 'custom'
export type ValidationCaseStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted' | 'cancelled'
export type ValidationStatus = 'running' | 'completed' | 'superseded' | 'published'

/** The three fixed machine checks. A case cannot be judged passed unless all hold. */
export interface ValidationChecks {
  runRecorded: boolean
  executionSucceeded: boolean
  outputNonEmpty: boolean
}

export interface ValidationCase {
  id: string
  position: number
  source: ValidationCaseSource
  sourceRef: string | null
  prompt: string
  status: ValidationCaseStatus
  runId: string | null
  attemptId: string | null
  runCount: number
  checks: ValidationChecks | null
  output: string
  error: string | null
  verdict: 'passed' | 'failed' | null
  verdictNote: string | null
  verdictBy: string | null
  verdictAt: string | null
  startedAt: string | null
  finishedAt: string | null
  /** 没有加载的员工个人授权 MCP（MCP 员工个人授权方案 5.2）：按操作人自己的授权加载（UA7）。 */
  mcpSkips: Array<{ connectorId: string; name: string; reason: McpSkipReason; authorizable: boolean }>
}

export interface AgentValidation {
  id: string
  agentId: string
  agentVersionId: string
  version: string
  status: ValidationStatus
  createdBy: string
  createdAt: string
  completedAt: string | null
  cases: ValidationCase[]
  /** Every case finished and judged passed: the candidate can be published. */
  publishable: boolean
}

export interface PlannedCase {
  source: ValidationCaseSource
  sourceRef: string | null
  prompt: string
}

export interface AgentReleaseOverview {
  agentId: string
  /** agents.revision：放弃草稿等改动 Agent 的操作原样回传。 */
  revision: string
  activeVersion: { id: string; version: string } | null
  /** The editable working version (a draft, or the frozen candidate when nothing was edited since). */
  draft: { id: string; version: string; status: 'draft' | 'candidate' } | null
  /** The frozen version under validation, if any. */
  candidate: { id: string; version: string } | null
  /** A newer draft exists than the candidate under validation. */
  draftChanged: boolean
  /**
   * 工作版本与当前版本只有员工端展示内容（欢迎语、示例问题）不同：可以沿用当前版本的验证结果直接发布。
   * 值为沿用的当前版本号；行为有变化或尚未发布时为 null。
   */
  catalogOnlyChangeOf: string | null
  testCases: Array<{ id: string; prompt: string }>
  /** Cases the next validation would run, from the working version. */
  plannedCases: PlannedCase[]
  /** Checks of the working version; a validation starts only when all pass. */
  checks: ReleaseCheck[]
  /** MCP calls are not executed in validation runs. */
  usesMcp: boolean
  validation: AgentValidation | null
}

export interface AgentVersionHistoryItem {
  id: string
  version: string
  status: 'draft' | 'candidate' | 'published' | 'disabled'
  summary: string
  createdAt: string
  createdBy: string
  publishedAt: string | null
  publishedBy: string | null
  active: boolean
}

export interface AgentVersionHistoryPage {
  items: AgentVersionHistoryItem[]
  /** 下一页游标（本页最后一个版本的 id）；null 表示没有更多。 */
  nextCursor: string | null
}

const VERSION_HISTORY_PAGE_MAX = 100

interface CaseRow {
  id: string
  validationId: string
  position: number
  source: ValidationCaseSource
  sourceRef: string | null
  prompt: string
  status: ValidationCaseStatus
  runId: string | null
  attemptId: string | null
  runCount: number
  checks: Partial<ValidationChecks>
  output: string
  error: string | null
  verdict: 'passed' | 'failed' | null
  verdictNote: string | null
  verdictBy: string | null
  verdictAt: Date | null
  startedAt: Date | null
  finishedAt: Date | null
}

interface ValidationRow {
  id: string
  agentId: string
  agentVersionId: string
  version: string
  sessionId: string
  status: ValidationStatus
  createdBy: string
  createdAt: Date
  completedAt: Date | null
}

interface AgentPointers {
  revision: number
  activeVersionId: string | null
  activeVersion: string | null
  draftVersionId: string | null
}

function validationBlocked(message: string) {
  return new RequestError(409, 'validation_blocked', message)
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null
}

/** 自动判定通过时写入的判定说明；判定人为空，管理端和审计都能看出不是人工判定。 */
const AUTO_PASS_NOTE = '机器检查全部通过，自动判定'
const FAILED_CHECKS = { runRecorded: false, executionSucceeded: false, outputNonEmpty: false }

/**
 * S3 验证与发布：点「验证」时草稿原地冻结为不可变的 candidate，案例（示例问题、主动任务
 * 提示词、自定义测试问题）在后台经 Run/Attempt → Runtime Adapter → DSH 并行执行；
 * 每个案例留下固定三项机器检查，管理员判定，全部通过后发布。验证结论只绑定不可变的版本 ID。
 * 只改员工端展示内容（欢迎语、示例问题）时可沿用当前版本的验证结果直接发布。
 */
export class PostgresAgentValidationService {
  private readonly database: DatabaseClient
  private readonly agents: PostgresAgentService
  private readonly skills?: PostgresSkillService
  private readonly runner?: ReleaseTrialRunner
  private readonly mcp?: McpScopePort

  constructor(
    database: DatabaseClient,
    agents: PostgresAgentService,
    skills?: PostgresSkillService,
    runner?: ReleaseTrialRunner,
    mcp?: McpScopePort,
  ) {
    this.database = database
    this.agents = agents
    this.skills = skills
    this.runner = runner
    this.mcp = mcp
  }

  /* ---------- Reading ---------- */

  async getOverview(agentId: string): Promise<AgentReleaseOverview> {
    const agent = await this.readPointers(this.database, agentId)
    if (!agent) throw notFound(`Agent 不存在：${agentId}`)
    const validation = await this.latestValidation(agentId)
    const working = agent.draftVersionId ? await loadVersion(this.database, agent.draftVersionId) : undefined
    const editable = working && (working.status === 'draft' || working.status === 'candidate') ? working : undefined
    const candidate = working?.status === 'candidate'
      ? { id: working.id, version: working.version }
      : validation && ['running', 'completed'].includes(validation.status)
        ? { id: validation.agentVersionId, version: validation.version }
        : null
    const testCases = await this.listTestCases(agentId)
    return {
      agentId,
      revision: String(agent.revision),
      activeVersion: agent.activeVersionId ? { id: agent.activeVersionId, version: agent.activeVersion ?? '' } : null,
      draft: editable ? { id: editable.id, version: editable.version, status: editable.status as 'draft' | 'candidate' } : null,
      candidate,
      draftChanged: Boolean(candidate && working?.status === 'draft'),
      catalogOnlyChangeOf: editable ? await this.catalogOnlyChangeOf(this.database, agent, editable) : null,
      testCases,
      plannedCases: working ? await this.plannedCases(agentId, working, testCases) : [],
      checks: working ? await this.evaluate(this.database, agentId, working) : [],
      usesMcp: Boolean(working && working.mcpScope && working.mcpScope.mode !== 'none'),
      validation,
    }
  }

  async getValidation(agentId: string, validationId: string): Promise<AgentValidation> {
    const row = await this.requireValidation(agentId, validationId)
    if (row.status === 'running') {
      await this.reconcile(row.id)
      return this.toValidation(await this.requireValidation(agentId, validationId))
    }
    return this.toValidation(row)
  }

  /**
   * 版本历史，版本号从高到低，按游标分页：`before` 为上一页最后一个版本的 id，
   * `nextCursor` 为 null 表示没有更多。不传 `limit` 时返回全部。
   */
  async listVersions(agentId: string, options: { limit?: number; before?: string | null } = {}): Promise<AgentVersionHistoryPage> {
    const limit = options.limit === undefined ? undefined : Math.min(Math.max(Math.trunc(options.limit), 1), VERSION_HISTORY_PAGE_MAX)
    const before = options.before?.trim() || null
    if (before) {
      const [cursor] = await this.database<{ id: string }[]>`
        select id from agent_versions where tenant_id = ${tenantId} and agent_id = ${agentId} and id = ${before}
      `
      if (!cursor) throw invalidRequest('版本分页游标无效，请刷新后重试')
    }
    const rows = await this.database<(Omit<AgentVersionHistoryItem, 'createdAt' | 'publishedAt'> & {
      createdAt: Date; publishedAt: Date | null
    })[]>`
      select av.id, av.version, av.status, av.change_summary as summary,
             av.created_at as "createdAt", creator.display_name as "createdBy",
             av.published_at as "publishedAt", publisher.display_name as "publishedBy",
             (a.active_version_id = av.id) as active
        from agent_versions av
        join agents a on a.tenant_id = av.tenant_id and a.id = av.agent_id
        left join users creator on creator.tenant_id = av.tenant_id and creator.id = av.created_by
        left join users publisher on publisher.tenant_id = av.tenant_id and publisher.id = av.published_by
       where av.tenant_id = ${tenantId} and av.agent_id = ${agentId}
         ${before ? this.database`and (split_part(av.version, '.', 1)::integer, split_part(av.version, '.', 2)::integer,
                split_part(av.version, '.', 3)::integer) < (
           select split_part(c.version, '.', 1)::integer, split_part(c.version, '.', 2)::integer,
                  split_part(c.version, '.', 3)::integer
             from agent_versions c where c.tenant_id = ${tenantId} and c.id = ${before})` : this.database``}
       order by ${agentVersionOrderDesc(this.database, 'av.version')}
       ${limit ? this.database`limit ${limit + 1}` : this.database``}
    `
    const page = limit ? rows.slice(0, limit) : rows
    const items = page.map(row => ({
      ...row,
      createdBy: row.createdBy ?? '',
      createdAt: row.createdAt.toISOString(),
      publishedAt: iso(row.publishedAt),
      publishedBy: row.publishedBy ?? null,
      active: Boolean(row.active),
    }))
    return { items, nextCursor: limit && rows.length > limit ? items[items.length - 1]!.id : null }
  }

  /* ---------- Custom test questions ---------- */

  async replaceTestCases(agentId: string, userId: string, prompts: unknown): Promise<AgentReleaseOverview> {
    const actor = await requireAdminModuleActor(this.database, userId, 'agent', 'write')
    if (!Array.isArray(prompts) || prompts.length > MAX_TEST_CASES
      || prompts.some(item => typeof item !== 'string' || !item.trim() || item.length > MAX_TEST_CASE_CHARS)) {
      throw invalidRequest(`自定义测试问题最多 ${MAX_TEST_CASES} 条，每条 1～${MAX_TEST_CASE_CHARS} 字`)
    }
    const values = (prompts as string[]).map(item => item.trim())
    await this.database.begin(async tx => {
      const [agent] = await tx`select id from agents where tenant_id = ${tenantId} and id = ${agentId} for update`
      if (!agent) throw notFound(`Agent 不存在：${agentId}`)
      await tx`delete from agent_test_cases where tenant_id = ${tenantId} and agent_id = ${agentId}`
      if (values.length) await tx`
        insert into agent_test_cases ${tx(values.map((prompt, position) => ({
          id: `agent-test-case-${randomUUID()}`, tenant_id: tenantId, agent_id: agentId, position, prompt, created_by: actor.id,
        })))}
      `
      await appendAgentAudit(tx, { actorId: actor.id, action: 'agent.validation.test-cases', agentId, detail: `自定义测试问题 ${values.length} 条` })
    })
    return this.getOverview(agentId)
  }

  /* ---------- Drafts ---------- */

  /**
   * 放弃工作草稿，回到当前版本：可编辑草稿直接删除；已冻结的候选版本取消其进行中的验证并停用（内容保留）。
   * 从未发布的 Agent 只有这一个版本，不能放弃。
   */
  async discardDraft(agentId: string, userId: string, expectedRevision?: string): Promise<AgentReleaseOverview> {
    const actor = await requireAdminModuleActor(this.database, userId, 'agent', 'write')
    const cancelledRuns: string[] = []
    await this.database.begin(async tx => {
      const agent = await this.readPointers(tx, agentId, true)
      if (!agent) throw notFound(`Agent 不存在：${agentId}`)
      assertAgentMutationRevision(agent, expectedRevision)
      if (!agent.draftVersionId) throw stateConflict('当前没有待发布的草稿')
      if (!agent.activeVersionId) throw stateConflict('尚未发布的 Agent 只有这一个版本，不能放弃草稿')
      const working = await loadVersion(tx, agent.draftVersionId)
      await tx`
        update agents set draft_version_id = null, revision = revision + 1, updated_at = now()
         where tenant_id = ${tenantId} and id = ${agentId}
      `
      cancelledRuns.push(...await this.supersedeLiveValidations(tx, agentId, '草稿已放弃'))
      if (working?.status === 'draft') {
        // 未冻结的草稿没有验证记录，通常直接删除；若已被其他记录引用（例如主动任务选了它），改为停用保留。
        try {
          await tx.savepoint(sp => sp`delete from agent_versions where tenant_id = ${tenantId} and id = ${working.id} and status = 'draft'`)
        } catch (error) {
          if ((error as { code?: string }).code !== '23503') throw error
          await tx`update agent_versions set status = 'disabled' where tenant_id = ${tenantId} and id = ${working.id} and status = 'draft'`
        }
      }
      await retireAbandonedCandidates(tx, agentId)
      await appendAgentAudit(tx, {
        actorId: actor.id, action: 'agent.draft.discard', agentId,
        detail: `放弃待发布版本 v${working?.version ?? '—'}，回到当前版本 v${agent.activeVersion ?? '—'}`,
      })
    })
    await this.cancelRuns(cancelledRuns, '草稿已放弃，取消未完成的验证案例')
    return this.getOverview(agentId)
  }

  /* ---------- Validation ---------- */

  /**
   * Freezes the working version (unless it is already a frozen candidate), snapshots the
   * cases and starts them in the background. Returns as soon as the cases are queued.
   */
  async startValidation(agentId: string, userId: string): Promise<AgentReleaseOverview> {
    const actor = await requireAdminModuleActor(this.database, userId, 'agent', 'write')
    const agent = await this.readPointers(this.database, agentId)
    if (!agent) throw notFound(`Agent 不存在：${agentId}`)
    const working = agent.draftVersionId ? await loadVersion(this.database, agent.draftVersionId) : undefined
    if (!working || (working.status !== 'draft' && working.status !== 'candidate')) {
      throw stateConflict('当前 Agent 没有待验证的草稿；先编辑配置生成新版本')
    }
    const blocked = failedChecksMessage(await this.evaluate(this.database, agentId, working), '验证前检查未通过')
    if (blocked) throw validationBlocked(blocked)
    const cases = await this.plannedCases(agentId, working)

    const supersededRuns: string[] = []
    const validationId = await this.database.begin(async tx => {
      const [locked] = await tx<{ draftVersionId: string | null }[]>`
        select draft_version_id as "draftVersionId" from agents
         where tenant_id = ${tenantId} and id = ${agentId} for update
      `
      if (locked?.draftVersionId !== working.id) throw stateConflict('草稿已变化，请刷新后重新验证')
      if (working.status === 'draft') {
        const frozen = await tx`
          update agent_versions set status = 'candidate'
           where tenant_id = ${tenantId} and id = ${working.id} and status = 'draft'
          returning id
        `
        if (!frozen.length) throw stateConflict('草稿已变化，请刷新后重新验证')
      }
      supersededRuns.push(...await this.supersedeLiveValidations(tx, agentId, '已开始新的验证'))
      const sessionId = `admin-session-${randomUUID()}`
      await tx`
        insert into sessions (id, tenant_id, created_by, title, status, audience, workspace_id, agent_version_id)
        values (${sessionId}, ${tenantId}, ${actor.id}, ${`验证 ${agentId} v${working.version}`}, 'active', 'admin', null, null)
      `
      const id = `agent-validation-${randomUUID()}`
      await tx`
        insert into agent_validations (id, tenant_id, agent_id, agent_version_id, session_id, status, created_by)
        values (${id}, ${tenantId}, ${agentId}, ${working.id}, ${sessionId}, 'running', ${actor.id})
      `
      if (cases.length) await tx`
        insert into agent_validation_cases ${tx(cases.map((item, position) => ({
          id: `agent-validation-case-${randomUUID()}`, tenant_id: tenantId, validation_id: id, position,
          source: item.source, source_ref: item.sourceRef, prompt: item.prompt,
        })))}
      `
      await retireAbandonedCandidates(tx, agentId)
      await appendAgentAudit(tx, {
        actorId: actor.id, action: 'agent.validation.start', agentId,
        detail: `验证 v${working.version}（${working.id}），${cases.length} 个案例`,
      })
      return id
    })
    await this.cancelRuns(supersededRuns, '已开始新的验证，取消旧验证中未完成的案例')
    const rows = await this.caseRows(validationId)
    for (const row of rows) await this.startCase(validationId, row, actor.id)
    return this.getOverview(agentId)
  }

  async rerunCase(agentId: string, validationId: string, caseId: string, userId: string): Promise<AgentValidation> {
    const actor = await requireAdminModuleActor(this.database, userId, 'agent', 'write')
    const validation = await this.requireLiveValidation(agentId, validationId)
    if (validation.status === 'running') await this.reconcile(validation.id)
    const row = (await this.caseRows(validation.id)).find(item => item.id === caseId)
    if (!row) throw notFound(`验证案例不存在：${caseId}`)
    if (row.status === 'queued' || row.status === 'running') throw stateConflict('该案例仍在运行，结束后才能重跑')
    await this.database`
      update agent_validations set status = 'running', completed_at = null
       where tenant_id = ${tenantId} and id = ${validation.id} and status in ('running', 'completed')
    `
    await this.startCase(validation.id, row, actor.id)
    await appendAgentAudit(this.database, { actorId: actor.id, action: 'agent.validation.rerun', agentId, detail: `重跑案例 ${row.position + 1}` })
    return this.getValidation(agentId, validation.id)
  }

  async setVerdict(
    agentId: string, validationId: string, caseId: string, userId: string,
    input: { verdict: unknown; note?: unknown },
  ): Promise<AgentValidation> {
    const actor = await requireAdminModuleActor(this.database, userId, 'agent', 'write')
    if (input.verdict !== 'passed' && input.verdict !== 'failed') throw invalidRequest('判定只能是 passed 或 failed')
    const note = typeof input.note === 'string' ? input.note.trim() : ''
    if (note.length > MAX_NOTE_CHARS) throw invalidRequest(`判定说明最多 ${MAX_NOTE_CHARS} 字`)
    if (input.verdict === 'failed' && !note) throw invalidRequest('判为不通过时必须填写原因')
    const validation = await this.requireLiveValidation(agentId, validationId)
    if (validation.status === 'running') await this.reconcile(validation.id)
    const row = (await this.caseRows(validation.id)).find(item => item.id === caseId)
    if (!row) throw notFound(`验证案例不存在：${caseId}`)
    if (row.status === 'queued' || row.status === 'running') throw stateConflict('案例尚未运行结束，不能判定')
    if (input.verdict === 'passed' && !allChecksPassed(row)) {
      throw stateConflict('机器检查未全部通过（留下运行记录、执行成功、回答非空），不能判为通过')
    }
    await this.database.begin(async tx => {
      const updated = await tx`
        update agent_validation_cases
           set verdict = ${input.verdict as string}, verdict_note = ${note || null}, verdict_by = ${actor.id}, verdict_at = now()
         where tenant_id = ${tenantId} and id = ${caseId} and validation_id = ${validation.id}
           and status not in ('queued', 'running') and run_count = ${row.runCount}
        returning id
      `
      if (!updated.length) throw stateConflict('案例已重新运行，请刷新后再判定')
      await appendAgentAudit(tx, {
        actorId: actor.id, action: 'agent.validation.verdict', agentId,
        detail: `案例 ${row.position + 1} 判为${input.verdict === 'passed' ? '通过' : `不通过：${note}`}`,
      })
    })
    return this.getValidation(agentId, validation.id)
  }

  /**
   * Publishes the validated candidate. All checks run once, inside the transaction that holds the
   * Agent and principal locks; publication moves the current-version pointer and never changes the version.
   */
  async publish(agentId: string, userId: string, input: { validationId: unknown; note?: unknown }): Promise<AgentReleaseOverview> {
    const actor = await requireAdminModuleActor(this.database, userId, 'agent', 'write')
    if (typeof input.validationId !== 'string' || !input.validationId) throw invalidRequest('缺少验证标识')
    const note = readNote(input.note)
    const validation = await this.requireLiveValidation(agentId, input.validationId)
    if (validation.status === 'running') await this.reconcile(validation.id)

    await this.database.begin(async tx => {
      const agent = await this.readPointers(tx, agentId, true)
      if (!agent) throw notFound(`Agent 不存在：${agentId}`)
      const [locked] = await tx<{ status: ValidationStatus }[]>`
        select status from agent_validations
         where tenant_id = ${tenantId} and id = ${validation.id} for update
      `
      if (!locked || locked.status !== 'completed') throw stateConflict('验证尚未完成或已被新的验证取代')
      const candidate = await loadVersion(tx, validation.agentVersionId)
      if (!candidate || candidate.status !== 'candidate') throw stateConflict('待发布版本已变化，请重新验证')
      const cases = await tx<{ status: ValidationCaseStatus; verdict: string | null; checks: Partial<ValidationChecks> }[]>`
        select status, verdict, checks from agent_validation_cases
         where tenant_id = ${tenantId} and validation_id = ${validation.id}
      `
      if (!cases.length) throw stateConflict('验证没有案例，不能发布')
      if (cases.some(item => item.verdict !== 'passed' || !allChecksPassed(item))) {
        throw stateConflict('全部案例判定通过后才能发布')
      }
      await this.publishWithinTransaction(tx, actor.id, agentId, candidate)
      await tx`
        update agent_validations set status = 'published', completed_at = coalesce(completed_at, now())
         where tenant_id = ${tenantId} and id = ${validation.id}
      `
      await appendAgentAudit(tx, {
        actorId: actor.id, action: 'agent.release.publish', agentId,
        detail: `发布 v${candidate.version}（验证 ${validation.id}）${note ? `：${note}` : ''}`,
      })
    })
    return this.getOverview(agentId)
  }

  /**
   * 只改员工端展示内容（欢迎语、示例问题）的草稿：行为与当前版本相同，沿用当前版本的验证结果直接发布。
   * 发布复核（岗位权限、能力依赖、MCP 范围）照常在事务内执行。
   */
  async publishCatalogChange(agentId: string, userId: string, input: { note?: unknown } = {}): Promise<AgentReleaseOverview> {
    const actor = await requireAdminModuleActor(this.database, userId, 'agent', 'write')
    const note = readNote(input.note)
    const cancelledRuns: string[] = []
    await this.database.begin(async tx => {
      const agent = await this.readPointers(tx, agentId, true)
      if (!agent) throw notFound(`Agent 不存在：${agentId}`)
      const working = agent.draftVersionId ? await loadVersion(tx, agent.draftVersionId) : undefined
      if (!working || (working.status !== 'draft' && working.status !== 'candidate')) throw stateConflict('当前没有待发布的草稿')
      const reused = await this.catalogOnlyChangeOf(tx, agent, working)
      if (!reused) throw validationBlocked('草稿改动了员工端展示内容以外的配置，需要验证后发布')
      if (working.status === 'draft') {
        const frozen = await tx`
          update agent_versions set status = 'candidate'
           where tenant_id = ${tenantId} and id = ${working.id} and status = 'draft'
          returning id
        `
        if (!frozen.length) throw stateConflict('草稿已变化，请刷新后重试')
      }
      cancelledRuns.push(...await this.supersedeLiveValidations(tx, agentId, '已直接发布展示内容变更'))
      await this.publishWithinTransaction(tx, actor.id, agentId, { ...working, status: 'candidate' })
      await appendAgentAudit(tx, {
        actorId: actor.id, action: 'agent.release.publish', agentId,
        detail: `发布 v${working.version}：只改员工端展示内容（欢迎语、示例问题），沿用 v${reused} 的验证结果${note ? `：${note}` : ''}`,
      })
    })
    await this.cancelRuns(cancelledRuns, '已直接发布，取消未完成的验证案例')
    return this.getOverview(agentId)
  }

  /** Startup: cases queued before a crash never got a Run; mark them interrupted. */
  async recoverInterruptedValidations(): Promise<{ interrupted: number }> {
    const rows = await this.database<{ validationId: string }[]>`
      update agent_validation_cases
         set status = 'interrupted', error = '服务重启中断', finished_at = now(),
             checks = ${this.database.json(FAILED_CHECKS)}
       where tenant_id = ${tenantId} and status = 'queued' and run_id is null
      returning validation_id as "validationId"
    `
    for (const validationId of new Set(rows.map(row => row.validationId))) await this.finishIfDone(validationId)
    return { interrupted: rows.length }
  }

  /* ---------- Publication ---------- */

  /**
   * 发布事务的公共部分（已持有 Agent 行锁）：锁定执行身份，复核“授出不超过自身”与全部发布前检查，
   * 把候选版本标为已发布并移动当前版本指针，停用被丢下的候选版本。
   */
  private async publishWithinTransaction(tx: DatabaseTransaction, actorId: string, agentId: string, candidate: VersionShape) {
    await tx`
      select id from execution_principals where tenant_id = ${tenantId} and kind = 'agent'
        and agent_id = ${agentId} for update
    `
    // 发布把 Agent 的能力开放给可见角色：能力不能超过操作人（功能规则第 13 节）。
    await assertAgentCapabilityWithinActor(tx, actorId, agentId)
    const checks = (await this.evaluate(tx, agentId, candidate)).filter(check => check.id !== 'cases')
    const blocked = failedChecksMessage(checks, '发布前检查未通过')
    if (blocked) throw validationBlocked(blocked)
    const published = await tx`
      update agent_versions set status = 'published', published_at = now(), published_by = ${actorId}
       where tenant_id = ${tenantId} and id = ${candidate.id} and status = 'candidate'
      returning id
    `
    if (!published.length) throw stateConflict('待发布版本已变化，请刷新后重试')
    // Publication does not re-enable a disabled Agent; that stays a separate action.
    await tx`
      update agents a
         set active_version_id = av.id, name = av.agent_spec #>> '{metadata,name}',
             description = av.agent_spec #>> '{metadata,description}',
             welcome_message = coalesce(av.agent_spec #>> '{catalog,welcomeMessage}', ''),
             draft_version_id = case when a.draft_version_id = av.id then null else a.draft_version_id end,
             status = case when a.status = 'disabled' then 'disabled' else 'published' end,
             revision = a.revision + 1, updated_at = now()
        from agent_versions av
       where a.tenant_id = ${tenantId} and a.id = ${agentId}
         and av.tenant_id = a.tenant_id and av.id = ${candidate.id}
    `
    await retireAbandonedCandidates(tx, agentId)
  }

  /** 工作版本与当前版本只有展示内容不同时，返回沿用的当前版本号。 */
  private async catalogOnlyChangeOf(sql: DatabaseClient | DatabaseTransaction, agent: AgentPointers, working: VersionShape): Promise<string | null> {
    if (!agent.activeVersionId || working.id === agent.activeVersionId) return null
    const active = await loadVersion(sql, agent.activeVersionId)
    return active && sameBehavior(active, working) ? active.version : null
  }

  /** 取代进行中与已完成的验证，取消其未完成的案例；返回需要取消的 Run。 */
  private async supersedeLiveValidations(tx: DatabaseTransaction, agentId: string, reason: string): Promise<string[]> {
    const live = await tx<{ id: string }[]>`
      update agent_validations set status = 'superseded', completed_at = coalesce(completed_at, now())
       where tenant_id = ${tenantId} and agent_id = ${agentId} and status in ('running', 'completed')
      returning id
    `
    if (!live.length) return []
    const pending = await tx<{ runId: string | null }[]>`
      update agent_validation_cases set status = 'cancelled', finished_at = now(),
             error = coalesce(error, ${reason})
       where tenant_id = ${tenantId} and validation_id = any(${live.map(item => item.id)})
         and status in ('queued', 'running')
      returning run_id as "runId"
    `
    return pending.flatMap(item => item.runId ? [item.runId] : [])
  }

  private async cancelRuns(runIds: string[], reason: string) {
    for (const runId of runIds) {
      await this.runner?.systemCancelRun(runId, 'system_revoke', reason).catch(() => undefined)
    }
  }

  /* ---------- Case execution ---------- */

  private async startCase(validationId: string, row: CaseRow, actorId: string): Promise<void> {
    const runCount = row.runCount + 1
    const claimed = await this.database<{ sessionId: string; agentVersionId: string }[]>`
      update agent_validation_cases c
         set status = 'queued', run_id = null, attempt_id = null, run_count = ${runCount},
             checks = '{}'::jsonb, output = '', error = null, verdict = null, verdict_note = null,
             verdict_by = null, verdict_at = null, started_at = now(), finished_at = null
        from agent_validations v
       where c.tenant_id = ${tenantId} and c.id = ${row.id} and c.run_count = ${row.runCount}
         and v.tenant_id = c.tenant_id and v.id = c.validation_id
         and v.status = 'running' and c.status <> 'running'
      returning v.session_id as "sessionId", v.agent_version_id as "agentVersionId"
    `
    const target = claimed[0]
    if (!target) return
    if (!this.runner) {
      await this.failCase(row.id, runCount, '验证执行链路未接入：缺少 Run/Attempt 编排服务')
      await this.finishIfDone(validationId)
      return
    }
    try {
      // A routine case runs in the routine's schedule timezone, exactly as the routine will.
      const [routine] = row.source === 'routine' && row.sourceRef ? await this.database<{ timezone: string | null }[]>`
        select schedule->>'timezone' as timezone from agent_routines where tenant_id = ${tenantId} and id = ${row.sourceRef}
      ` : []
      const { runId } = await this.runner.startReleaseTrialCase({
        userId: actorId,
        sessionId: target.sessionId,
        agentVersionId: target.agentVersionId,
        message: row.prompt,
        idempotencyKey: `${row.id}-${runCount}`,
        ...(routine?.timezone ? { timezone: routine.timezone } : {}),
      })
      // 认领后验证被取代（supersede 会把案例改为 cancelled）：不再跟踪这次执行，立即取消刚创建的 Run。
      const assigned = await this.database<{ id: string }[]>`
        update agent_validation_cases set status = 'running', run_id = ${runId}
         where tenant_id = ${tenantId} and id = ${row.id} and run_count = ${runCount} and status = 'queued'
        returning id
      `
      if (!assigned.length) {
        await this.runner.systemCancelRun(runId, 'system_revoke', '验证已被取代，取消本次案例执行').catch(() => undefined)
      }
    } catch (error) {
      await this.failCase(row.id, runCount, error instanceof Error ? error.message : String(error))
      await this.finishIfDone(validationId)
    }
  }

  private async failCase(caseId: string, runCount: number, message: string) {
    await this.database`
      update agent_validation_cases
         set status = 'failed', error = ${message.slice(0, 2000)}, finished_at = now(),
             checks = ${this.database.json(FAILED_CHECKS)}
       where tenant_id = ${tenantId} and id = ${caseId} and run_count = ${runCount} and status in ('queued', 'running')
    `
  }

  /** Folds finished case Runs into their case rows. Safe to call repeatedly and concurrently. */
  private async reconcile(validationId: string): Promise<void> {
    if (!this.runner) return
    const running = await this.database<Pick<CaseRow, 'id' | 'runId' | 'runCount'>[]>`
      select id, run_id as "runId", run_count as "runCount" from agent_validation_cases
       where tenant_id = ${tenantId} and validation_id = ${validationId} and status = 'running' and run_id is not null
    `
    for (const row of running) {
      const result = await this.runner.getReleaseTrialResult(row.runId!)
      if (!result) {
        await this.failCase(row.id, row.runCount, '验证案例的执行记录不存在')
        continue
      }
      const outcome = caseOutcome(result)
      if (!outcome) continue
      // 三项机器检查全部通过的案例自动判定为通过（系统判定，判定人为空）；管理员仍可改判为不通过。
      const autoPass = outcome.status === 'succeeded' && allChecksPassed(outcome)
      await this.database.begin(async tx => {
        const [updated] = await tx<{ position: number; agentId: string }[]>`
          update agent_validation_cases c
             set status = ${outcome.status}, attempt_id = ${result.attemptId},
                 checks = ${tx.json(outcome.checks as never)},
                 output = ${result.output.slice(0, MAX_OUTPUT_CHARS)}, error = ${outcome.error},
                 finished_at = now(),
                 verdict = case when ${autoPass}::boolean then 'passed' else c.verdict end,
                 verdict_note = case when ${autoPass}::boolean then ${AUTO_PASS_NOTE} else c.verdict_note end,
                 verdict_by = case when ${autoPass}::boolean then null else c.verdict_by end,
                 verdict_at = case when ${autoPass}::boolean then now() else c.verdict_at end
            from agent_validations v
           where c.tenant_id = ${tenantId} and c.id = ${row.id} and c.run_id = ${row.runId}
             and c.run_count = ${row.runCount} and c.status = 'running'
             and v.tenant_id = c.tenant_id and v.id = c.validation_id
          returning c.position, v.agent_id as "agentId"
        `
        if (updated && autoPass) {
          await appendAgentAudit(tx, {
            actorType: 'system', actorId: 'system', action: 'agent.validation.auto_verdict', agentId: updated.agentId,
            detail: `案例 ${updated.position + 1} 机器检查全部通过，自动判为通过`,
          })
        }
      })
    }
    await this.finishIfDone(validationId)
  }

  private async finishIfDone(validationId: string) {
    await this.database`
      update agent_validations v set status = 'completed', completed_at = now()
       where v.tenant_id = ${tenantId} and v.id = ${validationId} and v.status = 'running'
         and not exists (
           select 1 from agent_validation_cases c
            where c.tenant_id = v.tenant_id and c.validation_id = v.id and c.status in ('queued', 'running')
         )
    `
  }

  /* ---------- Queries ---------- */

  private evaluate(sql: DatabaseClient | DatabaseTransaction, agentId: string, version: VersionShape) {
    return evaluateReleaseChecks({ agents: this.agents, skills: this.skills, mcp: this.mcp }, sql, agentId, version)
  }

  private async readPointers(sql: DatabaseClient | DatabaseTransaction, agentId: string, lock = false): Promise<AgentPointers | undefined> {
    const [agent] = await sql<AgentPointers[]>`
      select a.revision, a.active_version_id as "activeVersionId", active.version as "activeVersion",
             a.draft_version_id as "draftVersionId"
        from agents a
        left join agent_versions active on active.tenant_id = a.tenant_id and active.id = a.active_version_id
       where a.tenant_id = ${tenantId} and a.id = ${agentId}
       ${lock ? sql`for update of a` : sql``}
    `
    return agent
  }

  private async plannedCases(
    agentId: string, version: VersionShape, custom?: Array<{ id: string; prompt: string }>,
  ): Promise<PlannedCase[]> {
    const examples = version.examplePrompts.map(prompt => prompt.trim()).filter(Boolean)
      .map(prompt => ({ source: 'example' as const, sourceRef: null, prompt }))
    const routines = await this.database<{ id: string; prompt: string | null }[]>`
      select id, input_template->>'prompt' as prompt from agent_routines
       where tenant_id = ${tenantId} and agent_id = ${agentId} and status <> 'disabled'
       order by created_at
    `
    return [
      ...examples,
      ...routines.filter(item => item.prompt?.trim())
        .map(item => ({ source: 'routine' as const, sourceRef: item.id, prompt: item.prompt!.trim() })),
      ...(custom ?? await this.listTestCases(agentId)).map(item => ({ source: 'custom' as const, sourceRef: item.id, prompt: item.prompt })),
    ]
  }

  private async listTestCases(agentId: string) {
    return this.database<{ id: string; prompt: string }[]>`
      select id, prompt from agent_test_cases
       where tenant_id = ${tenantId} and agent_id = ${agentId} order by position
    `
  }

  private async latestValidation(agentId: string): Promise<AgentValidation | null> {
    const [row] = await this.database<{ id: string; status: ValidationStatus }[]>`
      select id, status from agent_validations where tenant_id = ${tenantId} and agent_id = ${agentId}
       order by (status in ('running', 'completed')) desc, created_at desc limit 1
    `
    if (!row) return null
    if (row.status === 'running') await this.reconcile(row.id)
    const validation = await this.validationRow(row.id)
    return validation ? this.toValidation(validation) : null
  }

  private async requireValidation(agentId: string, validationId: string): Promise<ValidationRow> {
    const row = await this.validationRow(validationId)
    if (!row || row.agentId !== agentId) throw notFound(`验证不存在：${validationId}`)
    return row
  }

  private async requireLiveValidation(agentId: string, validationId: string): Promise<ValidationRow> {
    const row = await this.requireValidation(agentId, validationId)
    if (row.status !== 'running' && row.status !== 'completed') throw stateConflict('该验证已被新的验证取代或已发布')
    return row
  }

  private async validationRow(validationId: string): Promise<ValidationRow | undefined> {
    const [row] = await this.database<ValidationRow[]>`
      select v.id, v.agent_id as "agentId", v.agent_version_id as "agentVersionId", av.version,
             v.session_id as "sessionId", v.status, coalesce(u.display_name, v.created_by) as "createdBy",
             v.created_at as "createdAt", v.completed_at as "completedAt"
        from agent_validations v
        join agent_versions av on av.tenant_id = v.tenant_id and av.id = v.agent_version_id
        left join users u on u.tenant_id = v.tenant_id and u.id = v.created_by
       where v.tenant_id = ${tenantId} and v.id = ${validationId}
    `
    return row
  }

  private async caseRows(validationId: string): Promise<CaseRow[]> {
    return this.database<CaseRow[]>`
      select c.id, c.validation_id as "validationId", c.position, c.source, c.source_ref as "sourceRef",
             c.prompt, c.status, c.run_id as "runId", c.attempt_id as "attemptId", c.run_count as "runCount",
             c.checks, c.output, c.error, c.verdict, c.verdict_note as "verdictNote",
             coalesce(u.display_name, c.verdict_by) as "verdictBy", c.verdict_at as "verdictAt",
             c.started_at as "startedAt", c.finished_at as "finishedAt"
        from agent_validation_cases c
        left join users u on u.tenant_id = c.tenant_id and u.id = c.verdict_by
       where c.tenant_id = ${tenantId} and c.validation_id = ${validationId}
       order by c.position
    `
  }

  private async mcpSkips(attemptIds: string[]): Promise<Map<string, ValidationCase['mcpSkips']>> {
    const byAttempt = new Map<string, ValidationCase['mcpSkips']>()
    if (!attemptIds.length) return byAttempt
    const rows = await this.database<Array<ValidationCase['mcpSkips'][number] & { attemptId: string }>>`
      select s.attempt_id as "attemptId", s.connector_id as "connectorId", c.name, s.reason,
             (c.deleted_at is null and c.status <> 'disabled') as authorizable
        from mcp_attempt_skips s
        join connectors c on c.tenant_id = s.tenant_id and c.id = s.connector_id
       where s.tenant_id = ${tenantId} and s.attempt_id = any(${attemptIds})
       order by c.name, c.id
    `
    for (const { attemptId, ...skip } of rows) byAttempt.set(attemptId, [...(byAttempt.get(attemptId) ?? []), skip])
    return byAttempt
  }

  private async toValidation(row: ValidationRow): Promise<AgentValidation> {
    const rows = await this.caseRows(row.id)
    const skips = await this.mcpSkips(rows.flatMap(item => item.attemptId ? [item.attemptId] : []))
    const cases = rows.map(item => toCase(item, skips.get(item.attemptId ?? '') ?? []))
    return {
      id: row.id,
      agentId: row.agentId,
      agentVersionId: row.agentVersionId,
      version: row.version,
      status: row.status,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
      completedAt: iso(row.completedAt),
      cases,
      publishable: row.status === 'completed' && cases.length > 0
        && cases.every(item => item.verdict === 'passed' && item.checks !== null
          && item.checks.runRecorded && item.checks.executionSucceeded && item.checks.outputNonEmpty),
    }
  }
}

function readNote(value: unknown) {
  return typeof value === 'string' ? value.trim().slice(0, MAX_NOTE_CHARS) : ''
}

function allChecksPassed(row: { checks: Partial<ValidationChecks> }) {
  return row.checks.runRecorded === true && row.checks.executionSucceeded === true && row.checks.outputNonEmpty === true
}

function caseOutcome(result: ReleaseTrialResult): {
  status: Extract<ValidationCaseStatus, 'succeeded' | 'failed' | 'interrupted' | 'cancelled'>
  checks: ValidationChecks
  error: string | null
} | undefined {
  if (result.status !== 'succeeded' && result.status !== 'failed' && result.status !== 'cancelled') return undefined
  const checks = {
    runRecorded: Boolean(result.attemptId),
    executionSucceeded: result.status === 'succeeded',
    outputNonEmpty: result.output.trim().length > 0,
  }
  if (result.status === 'succeeded') return { status: 'succeeded', checks, error: null }
  if (result.status === 'cancelled') return { status: 'cancelled', checks, error: '执行已取消' }
  if (result.errorCode === 'SERVICE_RESTARTED') return { status: 'interrupted', checks, error: '服务重启中断' }
  return { status: 'failed', checks, error: result.errorCode ? `执行失败（${result.errorCode}）` : '执行失败' }
}

function toCase(row: CaseRow, mcpSkips: ValidationCase['mcpSkips']): ValidationCase {
  const finished = !['queued', 'running'].includes(row.status)
  return {
    id: row.id,
    position: row.position,
    source: row.source,
    sourceRef: row.sourceRef,
    prompt: row.prompt,
    status: row.status,
    runId: row.runId,
    attemptId: row.attemptId,
    runCount: row.runCount,
    checks: finished ? {
      runRecorded: row.checks.runRecorded === true,
      executionSucceeded: row.checks.executionSucceeded === true,
      outputNonEmpty: row.checks.outputNonEmpty === true,
    } : null,
    output: row.output,
    error: row.error,
    verdict: row.verdict,
    verdictNote: row.verdictNote,
    verdictBy: row.verdictBy,
    verdictAt: iso(row.verdictAt),
    startedAt: iso(row.startedAt),
    finishedAt: iso(row.finishedAt),
    mcpSkips,
  }
}
