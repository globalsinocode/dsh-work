import { formatMonthDayTimeZh } from '../../../domain/date-format.ts'
import { tenantId } from '../../../domain/tenant.ts'
import type { AttemptModelUsageLine } from '../../run/model-usage-meter-port.ts'
import { randomUUID } from 'node:crypto'

import { normalizeDisabledTools } from '../../runtime/builtin-tools.ts'
import type { BuiltinSkillCatalog } from '../../skill/builtin-skills.ts'
import type {
  AuditEvent,
  AuditEventListQuery,
  HealthComponent,
  ListPage,
  ManagedWorkspaceDefinition,
  OperationsSummary,
  RuntimeDefinition,
  SessionDefinition,
  SessionListPage,
  SessionListQuery,
  UpdateRuntimeConfigurationInput,
} from '../../../domain/types.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../../infrastructure/postgres/database.ts'
import type { RunAttemptRecord, RunRecord } from '../../run/run-types.ts'
import type { AgentRuntimePort } from '../../runtime/runtime-types.ts'
import type { PostgresAuthorizationService } from '../../authorization/postgres-authorization-service.ts'
import { requireAdminModuleActor } from '../../authorization/admin-actor.ts'
import { redactSensitiveText, sanitizeSafeMetadata } from '../../../security/safe-observability.ts'
import { dependencyUnavailable, invalidRequest, notFound, stateConflict } from '../../../domain/request-errors.ts'


export interface RuntimeMutationSnapshot {
  runtimeId: string
  maxConcurrentWorkers: number
  attemptTimeoutMinutes: number
  schedulingStatus: RuntimeDefinition['schedulingStatus']
  disabledTools: string[]
  /** 不参与计划比对：任何配置变更都会推进 revision。 */
  disabledBuiltinSkills?: string[]
  revision: number
}

export class PostgresOperationsService {
  private readonly database: DatabaseClient
  private readonly runtime?: AgentRuntimePort
  private readonly authorization?: PostgresAuthorizationService
  private readonly sso: 'mock' | 'local-password'
  private readonly builtinSkills?: BuiltinSkillCatalog

  constructor(
    database: DatabaseClient,
    runtime?: AgentRuntimePort,
    authorization?: PostgresAuthorizationService,
    sso: 'mock' | 'local-password' = 'mock',
    builtinSkills?: BuiltinSkillCatalog,
  ) {
    this.database = database
    this.runtime = runtime
    this.authorization = authorization
    this.sso = sso
    this.builtinSkills = builtinSkills
  }

  async getTaskSummaries() {
    return this.database<{ id: string; status: string }[]>`
      select id, status from runs where tenant_id = ${tenantId} order by created_at desc limit 100
    `
  }

  async getRuntimes(): Promise<RuntimeDefinition[]> {
    const liveHealth = await this.runtime?.health()
    const rows = await this.database<{
      id: string; nodeName: string; runtimeVersion: string; healthStatus: RuntimeDefinition['status'];
      schedulingStatus: RuntimeDefinition['schedulingStatus']; capacity: number; lastHeartbeatAt: Date | null;
      activeWorkers: number; queuedRuns: number; timeoutSeconds: number; disabledTools: string[]
      disabledBuiltinSkills: string[]
    }[]>`
      select r.id, r.node_name as "nodeName", r.runtime_version as "runtimeVersion",
             r.health_status as "healthStatus", r.scheduling_status as "schedulingStatus",
             r.capacity, r.last_heartbeat_at as "lastHeartbeatAt",
             coalesce(a.running, 0)::integer as "activeWorkers",
             coalesce(a.queued, 0)::integer as "queuedRuns",
             coalesce((select timeout_seconds from runtime_configurations c
                        where c.tenant_id = r.tenant_id and c.runtime_id = r.id
                        order by revision desc limit 1), 300)::integer as "timeoutSeconds",
             coalesce((select disabled_tools from runtime_configurations c
                        where c.tenant_id = r.tenant_id and c.runtime_id = r.id
                        order by revision desc limit 1), '[]'::jsonb) as "disabledTools",
             coalesce((select disabled_builtin_skills from runtime_configurations c
                        where c.tenant_id = r.tenant_id and c.runtime_id = r.id
                        order by revision desc limit 1), '[]'::jsonb) as "disabledBuiltinSkills"
        from runtimes r
        -- 只数进行中的 Attempt，不再把全部历史 Attempt 连进来再分组。
        left join lateral (
          select count(*) filter (where status = 'running') as running,
                 count(*) filter (where status = 'queued') as queued
            from run_attempts
           where tenant_id = r.tenant_id and runtime_id = r.id and status in ('running', 'queued')
        ) a on true
       where r.tenant_id = ${tenantId}
       order by r.id
    `
    return rows.map((row) => ({
      id: row.id,
      name: row.nodeName,
      environment: '本地环境',
      mode: 'dsh-worker',
      status: liveHealth?.runtimeId === row.id ? liveHealth.status : row.healthStatus,
      schedulingStatus: row.schedulingStatus,
      version: liveHealth?.runtimeId === row.id && liveHealth.runtimeVersion
        ? liveHealth.runtimeVersion
        : row.runtimeVersion,
      endpoint: 'ACP stdio（本机子进程）',
      maxConcurrentWorkers: row.capacity,
      activeWorkers: row.activeWorkers,
      queuedRuns: row.queuedRuns,
      attemptTimeoutMinutes: Math.ceil(row.timeoutSeconds / 60),
      disabledTools: row.disabledTools,
      disabledBuiltinSkills: row.disabledBuiltinSkills,
      lastHeartbeat: row.lastHeartbeatAt ? formatDateTime(row.lastHeartbeatAt) : '—',
      checkedAt: '刚刚',
      healthMessage: liveHealth?.runtimeId === row.id
        ? liveHealth.message
        : row.healthStatus === 'healthy'
          ? 'DSH Runtime 已登记，等待实时健康检查。'
          : 'Runtime 当前不可用。',
      capabilities: ['ACP stdio', 'DSH Agent Loop', '取消', '事件流', '工作区沙箱'],
    }))
  }

  async checkRuntime(input: { runtimeId: string; actor: string }) {
    const actor = await this.requireConnectorAdmin(input.actor)
    await this.requireRuntime(input.runtimeId)
    const health = await this.runtime?.health()
    const status = health?.runtimeId === input.runtimeId ? health.status : 'offline'
    await this.database`
      update runtimes set health_status = ${status}, last_heartbeat_at = now(),
                          runtime_version = coalesce(${health?.runtimeVersion ?? null}, runtime_version)
       where tenant_id = ${tenantId} and id = ${input.runtimeId}
    `
    await this.appendAudit(
      actor.id,
      'runtime.health.check',
      input.runtimeId,
      status === 'offline' ? 'failed' : 'success',
      `trace-runtime-${input.runtimeId}`,
      health?.message ?? 'Runtime Adapter 未连接',
    )
    return (await this.getRuntimes()).find((runtime) => runtime.id === input.runtimeId)
  }

  async getRuntimeMutationSnapshot(runtimeId: string): Promise<RuntimeMutationSnapshot> {
    const snapshot = await this.readRuntimeMutationSnapshot(this.database, runtimeId)
    if (!snapshot) throw notFound(`Runtime 不存在：${runtimeId}`)
    return snapshot
  }

  /**
   * Runtimes 页与管理助手的运行操作：调度状态、停用工具与停用内置 Skill。容量与单次执行超时已改在“平台配置”中修改
   * （运行参数配置方案 RP11、6.6.5）：带上与当前不同的值即拒绝（与当前相同时忽略，兼容旧客户端），写新修订时原样保留当前值。
   */
  async updateRuntimeConfiguration(input: UpdateRuntimeConfigurationInput, expected?: RuntimeMutationSnapshot) {
    const actor = await this.requireConnectorAdmin(input.actor)
    assertRuntimeConfiguration(input)
    let disabledTools: string[] | undefined
    try { disabledTools = input.disabledTools === undefined ? undefined : normalizeDisabledTools(input.disabledTools) }
    catch (error) { throw invalidRequest(error instanceof Error ? error.message : '停用工具清单无效') }
    let disabledBuiltinSkills: string[] | undefined
    if (input.disabledBuiltinSkills !== undefined) {
      if (!this.builtinSkills) throw dependencyUnavailable('平台内置 Skill 未加载，不能修改停用清单')
      try { disabledBuiltinSkills = this.builtinSkills.normalizeDisabled(input.disabledBuiltinSkills) }
      catch (error) { throw invalidRequest(error instanceof Error ? error.message : '停用内置 Skill 清单无效') }
    }
    let runtimeConfigurationStarted = false
    try {
      await this.database.begin(async (transaction) => {
        const runtime = await this.readRuntimeMutationSnapshot(transaction, input.runtimeId, true)
        if (!runtime) throw notFound(`Runtime 不存在：${input.runtimeId}`)
        if (expected && !sameRuntimeMutationSnapshot(runtime, expected)) {
          throw stateConflict('Runtime 状态已变化，请重新生成操作计划')
        }
        if ((input.maxConcurrentWorkers !== undefined && input.maxConcurrentWorkers !== runtime.maxConcurrentWorkers)
          || (input.attemptTimeoutMinutes !== undefined && input.attemptTimeoutMinutes !== runtime.attemptTimeoutMinutes)) {
          throw invalidRequest('Runtime 容量与单次执行超时已改在“平台配置”中修改')
        }

        if (input.schedulingStatus === 'accepting') {
          const health = await this.runtime?.health()
          if (!health || health.runtimeId !== input.runtimeId || health.status === 'offline') {
            throw dependencyUnavailable('Runtime 当前离线，不能切换为接收任务')
          }
        }

        const timeoutSeconds = await currentRuntimeTimeoutSeconds(transaction, input.runtimeId)
        await transaction`
          insert into runtime_configurations (
            tenant_id, runtime_id, revision, concurrency_limit, timeout_seconds, sandbox_policy, disabled_tools,
            disabled_builtin_skills, updated_by
          ) select ${tenantId}, ${input.runtimeId}, coalesce(max(revision), 0) + 1,
                   ${runtime.maxConcurrentWorkers}, ${timeoutSeconds},
                   '{"network":"deny","write":"workspace_only","approval":"risk_based"}',
                   ${transaction.json(disabledTools ?? runtime.disabledTools)},
                   ${transaction.json(disabledBuiltinSkills ?? runtime.disabledBuiltinSkills ?? [])}, ${actor.id}
            from runtime_configurations
           where tenant_id = ${tenantId} and runtime_id = ${input.runtimeId}
        `
        if (input.schedulingStatus === undefined) return
        const updated = await transaction`
          update runtimes set scheduling_status = ${input.schedulingStatus}
           where tenant_id = ${tenantId} and id = ${input.runtimeId}
           returning id
        `
        if (!updated.length) throw notFound(`Runtime 不存在：${input.runtimeId}`)

        // claimAttempt locks the same Runtime row before admitting work. Keep
        // the row lock while mirroring the state so no claim can observe a
        // half-applied scheduling transition.
        runtimeConfigurationStarted = true
        await this.runtime?.configureScheduling?.(input.schedulingStatus)
      })
    } catch (error) {
      if (runtimeConfigurationStarted) {
        await this.reconcileRuntimeScheduling(input.runtimeId).catch(() => undefined)
      }
      throw error
    }
    // 说明以调度状态开头：发版排空据此判断管理员是否改过调度（runtime-drain.ts）。
    await this.appendAudit(actor.id, 'runtime.configuration.update', input.runtimeId, 'success', `trace-runtime-${input.runtimeId}`, `${input.schedulingStatus ?? '调度不变'} · 停用工具 ${(disabledTools ?? []).join('、') || '无'}${disabledBuiltinSkills ? ` · 停用内置 Skill ${disabledBuiltinSkills.join('、') || '无'}` : ''}`)
    return (await this.getRuntimes()).find((runtime) => runtime.id === input.runtimeId)
  }

  async getRuntimePolicy(runtimeId: string) {
    const runtime = await this.requireRuntime(runtimeId)
    const [configuration] = await this.database<{
      revision: number
      concurrencyLimit: number
      timeoutSeconds: number
      sandboxPolicy: Record<string, unknown>
      disabledTools: string[]
      disabledBuiltinSkills: string[]
    }[]>`
      select revision, concurrency_limit as "concurrencyLimit",
             timeout_seconds as "timeoutSeconds", sandbox_policy as "sandboxPolicy",
             disabled_tools as "disabledTools", disabled_builtin_skills as "disabledBuiltinSkills"
        from runtime_configurations
       where tenant_id = ${tenantId} and runtime_id = ${runtimeId}
       order by revision desc limit 1
    `
    return {
      runtimeId,
      schedulingStatus: runtime.schedulingStatus,
      concurrencyLimit: configuration?.concurrencyLimit ?? runtime.capacity,
      timeoutSeconds: configuration?.timeoutSeconds ?? 300,
      revision: configuration?.revision ?? 0,
      sandboxPolicy: configuration?.sandboxPolicy ?? {},
      disabledTools: configuration?.disabledTools ?? [],
      disabledBuiltinSkills: configuration?.disabledBuiltinSkills ?? [],
    }
  }

  private async readRuntimeMutationSnapshot(
    database: DatabaseClient | DatabaseTransaction,
    runtimeId: string,
    lock = false,
  ): Promise<RuntimeMutationSnapshot | undefined> {
    const [row] = await database<{
      runtimeId: string
      maxConcurrentWorkers: number
      attemptTimeoutMinutes: number
      schedulingStatus: RuntimeDefinition['schedulingStatus']
      disabledTools: string[]
      disabledBuiltinSkills: string[]
      revision: number
    }[]>`
      select r.id as "runtimeId", r.capacity as "maxConcurrentWorkers",
             r.scheduling_status as "schedulingStatus",
             ceil(coalesce(configuration.timeout_seconds, 300) / 60.0)::integer as "attemptTimeoutMinutes",
             coalesce(configuration.disabled_tools, '[]'::jsonb) as "disabledTools",
             coalesce(configuration.disabled_builtin_skills, '[]'::jsonb) as "disabledBuiltinSkills",
             coalesce(configuration.revision, 0)::integer as revision
        from runtimes r
        left join lateral (
          select revision, timeout_seconds, disabled_tools, disabled_builtin_skills
            from runtime_configurations
           where tenant_id = r.tenant_id and runtime_id = r.id
           order by revision desc limit 1
        ) configuration on true
       where r.tenant_id = ${tenantId} and r.id = ${runtimeId}
       ${lock ? database`for update of r` : database``}
    `
    return row
  }

  async getSessions(input: SessionListQuery = {}): Promise<SessionListPage> {
    // 按运行或会话定位时忽略其余筛选，免得“已定位”却被员工、状态等筛选挡掉。
    const targeted = Boolean(input.runId?.trim() || input.sessionId?.trim())
    const query = targeted ? '' : input.query?.trim().slice(0, 100) ?? ''
    const status = !targeted && sessionStatusFilters.has(input.status ?? '') ? (input.status ?? '') : ''
    const workspace = targeted ? '' : input.workspace?.trim().slice(0, 100) ?? ''
    const user = targeted ? '' : input.user?.trim().slice(0, 100) ?? ''
    // 按运行编号或会话编号定位（错误记录定位优化 EL3）：只列该运行所在的会话；找不到时列表为空。
    const runId = input.runId?.trim().slice(0, 128) ?? ''
    const sessionId = input.sessionId?.trim().slice(0, 128) ?? ''
    const page = clampInteger(input.page, 1, 1_000_000, 1)
    const pageSize = clampInteger(input.pageSize, 1, 500, 10)
    const offset = (page - 1) * pageSize
    const like = `%${query}%`
    // 接口沿用 awaiting_approval，库里的等待态是 'waiting'（0061 迁移约束），此前该计数与筛选恒为 0。
    const dbStatus = status === 'awaiting_approval' ? 'waiting' : status
    return this.database.begin(async (transaction) => {
      let target = sessionId
      let located: SessionListPage['located']
      if (runId) {
        const [run] = await transaction<{ sessionId: string }[]>`
          select session_id as "sessionId" from runs where tenant_id = ${tenantId} and id = ${runId}`
        target = run?.sessionId ?? '#none'
        located = run ? { runId, sessionId: run.sessionId } : null
      } else if (sessionId) {
        const [session] = await transaction<{ id: string }[]>`select id from sessions where tenant_id = ${tenantId} and id = ${sessionId}`
        located = session ? { runId: null, sessionId: session.id } : null
      }
      const [summary] = await transaction<{
        total: number; active: number; awaitingApproval: number; failed: number
      }[]>`
        select count(*)::integer as total,
               -- “活动 Session”只数真有排队或执行中 Run 的未归档会话；还没发过消息的空会话（没有 Run）
               -- 和已归档会话不算。
               count(*) filter (where s.status = 'active' and latest.status in ('queued', 'running'))::integer as active,
               count(*) filter (where latest.status = 'waiting')::integer as "awaitingApproval",
               count(*) filter (where latest.status = 'failed')::integer as failed
          from sessions s
          left join lateral (select id, status from runs where tenant_id = s.tenant_id and session_id = s.id order by created_at desc limit 1) latest on true
         where s.tenant_id = ${tenantId}
      `
      const [count] = await transaction<{ total: number }[]>`
        select count(*)::integer as total
          from (
            select s.id
              from sessions s
              join users u on u.tenant_id = s.tenant_id and u.id = s.created_by
              left join agent_versions av on av.tenant_id = s.tenant_id and av.id = s.agent_version_id
              left join agents a on a.tenant_id = av.tenant_id and a.id = av.agent_id
              join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
              left join lateral (select id, status from runs where tenant_id = s.tenant_id and session_id = s.id order by created_at desc limit 1) latest on true
              left join lateral (select trace_id from run_events where tenant_id = s.tenant_id and run_id = latest.id order by stream_position desc limit 1) ev on true
             where s.tenant_id = ${tenantId}
               and (${workspace} = '' or s.workspace_id = ${workspace})
               and (${user} = '' or s.created_by = ${user}
                    or exists (select 1 from runs ur where ur.tenant_id = s.tenant_id and ur.session_id = s.id and ur.requested_by = ${user}))
               and (${target} = '' or s.id = ${target})
               and (${dbStatus} = '' or coalesce(latest.status, 'not_started') = ${dbStatus})
               and (${query} = '' or s.title ilike ${like} or s.id ilike ${like}
                    or u.display_name ilike ${like} or a.name ilike ${like}
                    or latest.id ilike ${like} or ev.trace_id ilike ${like})
          ) filtered
      `
      const rows = await transaction<{
        id: string; title: string; user: string; workspaceId: string; workspaceName: string;
        agentId: string | null; agentName: string | null; agentVersion: string | null; runId: string | null; status: SessionDefinition['status'] | 'waiting' | null;
        runCount: number; messageCount: number; tokenUsage: number; createdAt: Date; updatedAt: Date;
        traceId: string | null
      }[]>`
        select s.id, s.title, u.display_name as "user", s.workspace_id as "workspaceId",
               w.name as "workspaceName",
               a.id as "agentId", a.name as "agentName", av.version as "agentVersion",
               latest.id as "runId", latest.status, counts.runs as "runCount",
               counts.messages as "messageCount",
               coalesce(usage.tokens, 0)::integer as "tokenUsage",
               s.created_at as "createdAt", s.last_active_at as "updatedAt", ev.trace_id as "traceId"
          from sessions s
          join users u on u.tenant_id = s.tenant_id and u.id = s.created_by
          -- 未绑默认 Agent 的团队会话也要列出（原内连接会漏掉）。
          left join agent_versions av on av.tenant_id = s.tenant_id and av.id = s.agent_version_id
          left join agents a on a.tenant_id = av.tenant_id and a.id = av.agent_id
          join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
          left join lateral (select id, status, current_attempt_id from runs where tenant_id = s.tenant_id and session_id = s.id order by created_at desc limit 1) latest on true
          -- Run 数与消息数各自计数，避免 runs × messages 的乘积再 count(distinct)。
          left join lateral (
            select (select count(*) from runs r where r.tenant_id = s.tenant_id and r.session_id = s.id)::integer as runs,
                   (select count(*) from messages m where m.tenant_id = s.tenant_id and m.session_id = s.id)::integer as messages
          ) counts on true
          -- 会话 Token 合计单独汇总：与 runs/messages 的连接会把用量行重复，sum(distinct) 又会吞掉数值相同的行。
          left join lateral (
            select sum(mu.input_tokens + mu.output_tokens) as tokens
              from runs ur
              join model_usage_events mu on mu.tenant_id = ur.tenant_id and mu.run_id = ur.id
             where ur.tenant_id = s.tenant_id and ur.session_id = s.id
          ) usage on true
          left join lateral (select trace_id from run_events where tenant_id = s.tenant_id and run_id = latest.id order by stream_position desc limit 1) ev on true
         where s.tenant_id = ${tenantId}
           and (${workspace} = '' or s.workspace_id = ${workspace})
           and (${user} = '' or s.created_by = ${user}
                or exists (select 1 from runs ur where ur.tenant_id = s.tenant_id and ur.session_id = s.id and ur.requested_by = ${user}))
           and (${target} = '' or s.id = ${target})
           and (${dbStatus} = '' or coalesce(latest.status, 'not_started') = ${dbStatus})
           and (${query} = '' or s.title ilike ${like} or s.id ilike ${like}
                or u.display_name ilike ${like} or a.name ilike ${like}
                or latest.id ilike ${like} or ev.trace_id ilike ${like})
         order by s.last_active_at desc
         limit ${pageSize} offset ${offset}
      `
      const workspaces = await transaction<{ id: string; name: string }[]>`
        select distinct w.id, w.name
          from sessions s
          join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
         where s.tenant_id = ${tenantId}
         order by w.name
      `
      const [filterUser] = user
        ? await transaction<{ id: string; name: string }[]>`
            select id, display_name as name from users where tenant_id = ${tenantId} and id = ${user}
          `
        : []
      return {
        items: rows.map((row) => ({
          id: row.id,
          title: row.title,
          user: row.user,
          workspaceId: row.workspaceId,
          workspaceName: row.workspaceName,
          agentId: row.agentId ?? '',
          agentName: row.agentName ?? '未绑定 Agent',
          agentVersion: row.agentVersion ?? '—',
          runId: row.runId ?? '—',
          status: row.status === 'waiting' ? 'awaiting_approval' : row.status ?? 'not_started',
          runCount: row.runCount,
          messageCount: row.messageCount,
          tokenUsage: row.tokenUsage,
          createdAt: formatDateTime(row.createdAt),
          updatedAt: formatDateTime(row.updatedAt),
          traceId: row.traceId ?? '—',
        })),
        total: count?.total ?? 0,
        page,
        pageSize,
        summary: summary ?? { total: 0, active: 0, awaitingApproval: 0, failed: 0 },
        facets: { workspaces },
        ...(user ? { filterUser: filterUser ?? null } : {}),
        ...(located !== undefined ? { located } : {}),
      }
    })
  }

  async getManagedWorkspaces(): Promise<ManagedWorkspaceDefinition[]> {
    const rows = await this.database<{
      id: string; name: string; description: string; creator: string; memberCount: number;
      sessionCount: number; artifactCount: number; fileCount: number; createdAt: Date; updatedAt: Date
    }[]>`
      -- 成员、会话、成果、文件各自计数：同级 left join 四张一对多表会产生乘积后再 count(distinct)。
      select w.id, w.name, w.description, u.display_name as creator,
             (select count(distinct wm.user_id) from workspace_members wm
               where wm.tenant_id = w.tenant_id and wm.workspace_id = w.id)::integer as "memberCount",
             coalesce(s.count, 0)::integer as "sessionCount",
             (select count(*) from artifacts a
               where a.tenant_id = w.tenant_id and a.workspace_id = w.id)::integer as "artifactCount",
             (select count(*) from file_objects f
               where f.tenant_id = w.tenant_id and f.workspace_id = w.id and f.session_id is null)::integer as "fileCount",
             w.created_at as "createdAt", greatest(w.created_at, coalesce(s.last_active_at, w.created_at)) as "updatedAt"
        from workspaces w join users u on u.tenant_id = w.tenant_id and u.id = w.created_by
        left join lateral (
          select count(*) as count, max(last_active_at) as last_active_at from sessions
           where tenant_id = w.tenant_id and workspace_id = w.id
        ) s on true
       where w.tenant_id = ${tenantId} and w.workspace_type = 'team'
       order by w.created_at desc
    `
    return rows.map((row) => ({
      id: row.id, name: row.name, description: row.description, type: 'team',
      creator: row.creator, memberCount: row.memberCount,
      sessionCount: row.sessionCount, artifactCount: row.artifactCount, fileCount: row.fileCount,
      createdAt: formatDateTime(row.createdAt), updatedAt: formatDateTime(row.updatedAt),
    }))
  }

  async getAuditEvents(input: AuditEventListQuery = {}): Promise<ListPage<AuditEvent>> {
    return this.readOperationalEvents(input)
  }

  async getRunOperations(runId: string): Promise<AuditEvent[]> {
    const [run] = await this.database<{ id: string }[]>`
      select id from runs where tenant_id = ${tenantId} and id = ${runId}
    `
    if (!run) throw notFound(`Run 不存在：${runId}`)
    return (await this.readOperationalEvents({ runId, pageSize: 500 })).items
  }

  async getOperationsSummary(): Promise<OperationsSummary> {
    const [summary] = await this.database<OperationsSummary[]>`
      select
        (select count(*)::integer from runs
          where tenant_id = ${tenantId} and superseded_by_run_id is null and created_at >= now() - interval '24 hours') as "runs24h",
        (select count(*)::integer from runs
          where tenant_id = ${tenantId} and status = 'succeeded'
            and updated_at >= now() - interval '24 hours') as "successfulRuns24h",
        (select count(*)::integer from runs
          where tenant_id = ${tenantId} and status = 'failed'
            and updated_at >= now() - interval '24 hours') as "failedRuns24h",
        (select coalesce(sum(input_tokens + output_tokens), 0)::integer from model_usage_events
          where tenant_id = ${tenantId} and occurred_at >= now() - interval '24 hours') as "modelTokens24h",
        (select count(*)::integer from tool_audit_logs
          where tenant_id = ${tenantId} and occurred_at >= now() - interval '24 hours') as "toolCalls24h",
        (select count(*)::integer from artifact_versions
          where tenant_id = ${tenantId} and created_at >= now() - interval '24 hours') as "artifacts24h",
        (select count(*)::integer from operational_events
          where tenant_id = ${tenantId} and occurred_at >= now() - interval '24 hours'
            and result in ('failed', 'blocked')) as "attentionEvents24h"
    `
    return summary ?? {
      runs24h: 0, successfulRuns24h: 0, failedRuns24h: 0, modelTokens24h: 0,
      toolCalls24h: 0, artifacts24h: 0, attentionEvents24h: 0,
    }
  }

  private async readOperationalEvents(input: AuditEventListQuery & { runId?: string } = {}): Promise<ListPage<AuditEvent>> {
    const runId = input.runId
    const query = input.query?.trim().slice(0, 100) ?? ''
    const status = auditStatusFilters.has(input.status ?? '') ? (input.status ?? '') : ''
    const category = auditCategoryFilters.has(input.category ?? '') ? (input.category ?? '') : ''
    const page = clampInteger(input.page, 1, 1_000_000, 1)
    const pageSize = clampInteger(input.pageSize, 1, 500, 10)
    const offset = (page - 1) * pageSize
    const like = `%${query}%`
    return this.database.begin(async (transaction) => {
      const filtered = (columns: ReturnType<typeof transaction>) => transaction`
        select ${columns}
          from operational_events oe
          left join users u on u.tenant_id = oe.tenant_id and u.id = oe.actor_id
         where oe.tenant_id = ${tenantId}
           and (${runId ?? null}::text is null or oe.run_id = ${runId ?? null})
           and (${status} = '' or oe.result = ${status})
           and (${category} = '' or oe.category = ${category})
           and (${query} = '' or
                (case when oe.actor_id = 'system' then '系统' else coalesce(u.display_name, oe.actor_id) end) ilike ${like}
                or (oe.object_type || ' · ' || oe.object_id) ilike ${like}
                or oe.trace_id ilike ${like}
                or coalesce(oe.run_id, '') ilike ${like}
                or coalesce(oe.attempt_id, '') ilike ${like}
                or oe.safe_context::text ilike ${like})
      `
      // 总数随本页一起用窗口函数取回：带搜索词时整视图的文本扫描只做一遍，不再计数、取页各扫一遍。
      const rows = await transaction<{
        id: string; occurredAt: Date; actor: string; category: AuditEvent['category']; action: string;
        objectType: string; objectId: string; result: AuditEvent['status']; traceId: string;
        runId: string | null; attemptId: string | null; safeContext: Record<string, unknown>; total: number
      }[]>`
        ${filtered(transaction`oe.id, oe.occurred_at as "occurredAt",
               case when oe.actor_id = 'system' then '系统' else coalesce(u.display_name, oe.actor_id) end as actor,
               oe.category, oe.action, oe.object_type as "objectType", oe.object_id as "objectId", oe.result,
               oe.trace_id as "traceId", oe.run_id as "runId", oe.attempt_id as "attemptId",
               oe.safe_context as "safeContext", (count(*) over ())::integer as total`)}
         order by oe.occurred_at desc
         limit ${pageSize} offset ${offset}
      `
      // 翻过最后一页时本页为空、拿不到窗口总数，才单独计数一次。
      const total = rows[0]?.total ?? (page > 1
        ? (await transaction<{ total: number }[]>`${filtered(transaction`count(*)::integer as total`)}`)[0]?.total ?? 0
        : 0)
      return {
        items: rows.map((row) => ({
          id: row.id, time: formatDateTime(row.occurredAt), actor: row.actor, department: 'dsh-work',
          category: row.category, action: row.action, objectType: row.objectType, objectId: row.objectId,
          object: `${row.objectType} · ${row.objectId}`, status: row.result,
          traceId: row.traceId, runId: row.runId, attemptId: row.attemptId,
          detail: JSON.stringify(sanitizeSafeMetadata(row.safeContext)),
        })),
        total,
        page,
        pageSize,
      }
    })
  }

  async getHealth(): Promise<HealthComponent[]> {
    const [runtime] = await this.getRuntimes()
    const [quality] = await this.database<{ sampleSize: number; succeeded: number; failed: number }[]>`
      select count(*)::integer as "sampleSize",
             count(*) filter (where status = 'succeeded')::integer as succeeded,
             count(*) filter (where status = 'failed')::integer as failed
        from (
          select status from run_attempts
           where tenant_id = ${tenantId}
             and status in ('succeeded', 'failed')
             and created_at >= now() - interval '24 hours'
           order by created_at desc
           limit 20
        ) recent
    `
    const sampleSize = quality?.sampleSize ?? 0
    const failed = quality?.failed ?? 0
    const runtimeConnected = runtime?.status === 'healthy'
    const runtimeStatus: HealthComponent['status'] = !runtimeConnected
      ? 'offline'
      : failed > 0 ? 'warning' : 'healthy'
    const executionQuality = sampleSize === 0
      ? '尚无最近执行样本'
      : `最近 ${sampleSize} 次完成中 ${quality?.succeeded ?? 0} 次成功、${failed} 次失败`
    return [
      { id: 'server', name: 'dsh-work 服务端', category: 'application', status: 'healthy', detail: '当前可用', message: '服务端响应正常', checkedAt: '刚刚' },
      { id: 'postgres', name: 'PostgreSQL', category: 'dependency', status: 'healthy', detail: '当前可用', message: '数据服务连接正常', checkedAt: '刚刚' },
      {
        id: runtime?.id ?? 'runtime',
        name: 'DSH Runtime',
        category: 'runtime',
        status: runtimeStatus,
        detail: executionQuality,
        message: runtime ? `${runtime.healthMessage}；调度：${runtime.schedulingStatus}` : 'Runtime 未注册',
        checkedAt: '刚刚',
      },
    ]
  }

  async getPlatformStatus() {
    const health = await this.runtime?.health()
    return { architecture: 'node-modular-monolith', persistence: 'postgres', sso: this.sso, dshRuntime: health && health.status !== 'offline' ? 'connected' : 'not-connected', database: 'configured', artifactStorage: 'local-mvp' }
  }

  async recordModelUsage(input: {
    run: RunRecord; attempt: RunAttemptRecord; prompt: string; output: string; status: 'success' | 'failed' | 'cancelled'; traceId: string;
    inputTokens?: number; outputTokens?: number; gatewayUsage?: readonly AttemptModelUsageLine[]
  }) {
    const route = input.attempt.modelRouteSnapshot
    const started = input.attempt.startedAt ? new Date(input.attempt.startedAt).getTime() : Date.now()
    const latencyMs = Math.max(0, Date.now() - started)
    // 模型网关计量（MR-S3）：对话与联网搜索各一行，记录实际模型、请求次数与缓存读写。
    if (input.gatewayUsage && input.gatewayUsage.length > 0) {
      const lines = input.gatewayUsage
      // 对话与联网搜索两行同进同退；耗时是整次执行的，只记在对话行上。
      await this.database.begin(async (transaction) => {
        for (const line of lines) {
          await transaction`
            insert into model_usage_events (
              id, tenant_id, run_id, attempt_id, provider, model, input_tokens, output_tokens,
              latency_ms, cost_amount, cost_currency, status, trace_id, estimated, occurred_at,
              endpoint, measurement, cache_read_tokens, cache_write_tokens, request_count, failed_request_count
            ) values (
              ${line.endpoint === 'chat' ? `usage-${input.attempt.id}` : `usage-${input.attempt.id}-${line.endpoint}`},
              ${tenantId}, ${input.run.id}, ${input.attempt.id}, ${line.providerKey}, ${line.modelKey},
              ${line.inputTokens}, ${line.outputTokens}, ${line.endpoint === 'chat' ? latencyMs : null}, 0, 'CNY', ${input.status}, ${input.traceId}, false, now(),
              ${line.endpoint}, 'gateway', ${line.cacheReadTokens}, ${line.cacheWriteTokens}, ${line.requests}, ${line.failedRequests}
            ) on conflict (id) do nothing
          `
        }
      })
      return
    }
    const estimated = input.inputTokens === undefined || input.outputTokens === undefined
    await this.database`
      insert into model_usage_events (
        id, tenant_id, run_id, attempt_id, provider, model, input_tokens, output_tokens,
        latency_ms, cost_amount, cost_currency, status, trace_id, estimated, occurred_at, endpoint, measurement
      ) values (
        ${`usage-${input.attempt.id}`}, ${tenantId}, ${input.run.id}, ${input.attempt.id},
        ${String(route['providerKey'] ?? 'dsh-default')}, ${String(route['modelKey'] ?? 'dsh-default')},
        ${input.inputTokens ?? estimateTokens(input.prompt)}, ${input.outputTokens ?? estimateTokens(input.output)}, ${latencyMs},
        0, 'CNY', ${input.status}, ${input.traceId}, ${estimated}, now(), 'chat', ${estimated ? 'estimated' : 'session-log'}
      ) on conflict (id) do nothing
    `
  }

  async recordToolAudit(input: {
    runId: string
    attemptId: string
    traceId: string
    metadata: Record<string, unknown>
    result?: 'success' | 'failed' | 'blocked'
  }) {
    const [run] = await this.database<{ requestedBy: string }[]>`
      select requested_by as "requestedBy" from runs
       where tenant_id = ${tenantId} and id = ${input.runId}
    `
    if (!run) throw notFound(`Run 不存在：${input.runId}`)
    const toolName = typeof input.metadata['tool_name'] === 'string' ? input.metadata['tool_name'].trim() : ''
    if (!toolName) throw invalidRequest('工具审计缺少 tool_name')
    await this.database`
      insert into tool_audit_logs (
        id, tenant_id, run_id, attempt_id, tool_name, actor_user_id,
        parameter_summary, result, trace_id, occurred_at
      ) values (
        ${`tool-audit-${randomUUID()}`}, ${tenantId}, ${input.runId}, ${input.attemptId},
        ${toolName}, ${run.requestedBy}, ${this.database.json(sanitizeSafeMetadata(input.metadata))},
        ${input.result ?? 'success'}, ${input.traceId}, now()
      )
    `
  }

  appendAudit(
    actorId: string,
    action: string,
    objectId: string,
    result: AuditEvent['status'],
    traceId: string,
    detail: string,
    objectType = auditObjectType(action),
  ) {
    return this.database`
      insert into audit_events (
        id, tenant_id, actor_type, actor_id, action, object_type, object_id,
        result, trace_id, safe_context
      ) values (
        ${`audit-${randomUUID()}`}, ${tenantId}, ${actorId === 'system' ? 'system' : 'user'},
        ${actorId}, ${action}, ${objectType}, ${objectId}, ${result}, ${traceId},
        ${this.database.json({ detail: redactSensitiveText(detail) })}
      )
    `.then(() => undefined)
  }

  /** Runtime 配置与检查属于“工具与连接”模块（功能规则第 13 节）。 */
  private async requireConnectorAdmin(userId: string) {
    if (this.authorization) return this.authorization.requireAdminModule(userId, 'connector', 'write')
    return requireAdminModuleActor(this.database, userId, 'connector', 'write')
  }

  private async requireRuntime(runtimeId: string) {
    const [runtime] = await this.database<{
      id: string
      capacity: number
      schedulingStatus: 'accepting' | 'draining' | 'disabled'
    }[]>`
      select id, capacity, scheduling_status as "schedulingStatus" from runtimes
       where tenant_id = ${tenantId} and id = ${runtimeId}
    `
    if (!runtime) throw notFound(`Runtime 不存在：${runtimeId}`)
    return runtime
  }

  private async reconcileRuntimeScheduling(runtimeId: string) {
    if (!this.runtime?.configureScheduling) return
    await this.database.begin(async transaction => {
      const [runtime] = await transaction<{ schedulingStatus: 'accepting' | 'draining' | 'disabled' }[]>`
        select scheduling_status as "schedulingStatus" from runtimes
         where tenant_id = ${tenantId} and id = ${runtimeId}
         for update
      `
      if (runtime) await this.runtime?.configureScheduling?.(runtime.schedulingStatus)
    })
  }
}

function sameRuntimeMutationSnapshot(left: RuntimeMutationSnapshot, right: RuntimeMutationSnapshot) {
  return left.runtimeId === right.runtimeId
    && left.maxConcurrentWorkers === right.maxConcurrentWorkers
    && left.attemptTimeoutMinutes === right.attemptTimeoutMinutes
    && left.schedulingStatus === right.schedulingStatus
    && [...left.disabledTools].sort().join(',') === [...right.disabledTools].sort().join(',')
    && left.revision === right.revision
}

async function currentRuntimeTimeoutSeconds(transaction: DatabaseTransaction, runtimeId: string) {
  const [row] = await transaction<{ timeoutSeconds: number }[]>`
    select coalesce((select timeout_seconds from runtime_configurations
                      where tenant_id = ${tenantId} and runtime_id = ${runtimeId}
                      order by revision desc limit 1), 300)::integer as "timeoutSeconds"
  `
  return row?.timeoutSeconds ?? 300
}

/**
 * 平台配置写入 Runtime 容量与单次执行超时（运行参数配置方案 6.6.2）：调用方已在同一事务内判定“平台配置”修改权限。
 * 锁住 `runtimes` 行，比对配置修订号（容量与超时作为一组），容量不小于当前活动 Worker 数；同时更新 `runtimes.capacity`
 * （调度读取的值）并以最新修订为基础新建一条修订，调度状态、停用工具与停用内置 Skill 原样复制；不切换调度，离线也能修改。
 */
export async function writeRuntimeCapacityAndTimeout(transaction: DatabaseTransaction, input: {
  runtimeId: string
  capacity?: number
  timeoutSeconds?: number
  expectedRevision: number
  actorId: string
}): Promise<{ changed: boolean }> {
  // 先单独锁住 Runtime 行，再用新语句读最新修订：READ COMMITTED 下同一语句等锁后不会重读 lateral 子查询，
  // 合在一起会让两个并发保存都通过版本比对、后者插入时撞主键（PR #180 评审 I2）。Runtimes 页的写入锁同一行。
  const [locked] = await transaction<{ capacity: number }[]>`
    select capacity from runtimes where tenant_id = ${tenantId} and id = ${input.runtimeId} for update
  `
  if (!locked) throw notFound(`Runtime 不存在：${input.runtimeId}`)
  const [latest] = await transaction<{ revision: number; timeoutSeconds: number }[]>`
    select coalesce(max(revision), 0)::integer as revision,
           coalesce((select timeout_seconds from runtime_configurations
                      where tenant_id = ${tenantId} and runtime_id = ${input.runtimeId} order by revision desc limit 1), 300)::integer as "timeoutSeconds"
      from runtime_configurations where tenant_id = ${tenantId} and runtime_id = ${input.runtimeId}
  `
  const current = { capacity: locked.capacity, revision: latest?.revision ?? 0, timeoutSeconds: latest?.timeoutSeconds ?? 300 }
  if (current.revision !== input.expectedRevision) throw stateConflict('Runtime 配置已被其他管理员修改，请刷新后重试')
  const capacity = input.capacity ?? current.capacity
  const timeoutSeconds = input.timeoutSeconds ?? current.timeoutSeconds
  if (capacity === current.capacity && timeoutSeconds === current.timeoutSeconds) return { changed: false }
  const [active] = await transaction<{ count: number }[]>`
    select count(*)::integer as count from run_attempts
     where tenant_id = ${tenantId} and runtime_id = ${input.runtimeId} and status = 'running'
  `
  if (capacity < (active?.count ?? 0)) throw stateConflict(`Runtime 容量不能小于当前活动 Worker 数 ${active?.count ?? 0}`)
  await transaction`
    insert into runtime_configurations (
      tenant_id, runtime_id, revision, concurrency_limit, timeout_seconds, sandbox_policy, disabled_tools,
      disabled_builtin_skills, updated_by
    ) select ${tenantId}, ${input.runtimeId}, ${current.revision + 1}, ${capacity}, ${timeoutSeconds},
             coalesce(latest.sandbox_policy, '{"network":"deny","write":"workspace_only","approval":"risk_based"}'::jsonb),
             coalesce(latest.disabled_tools, '[]'::jsonb), coalesce(latest.disabled_builtin_skills, '[]'::jsonb), ${input.actorId}
        from (select 1) one
        left join lateral (
          select sandbox_policy, disabled_tools, disabled_builtin_skills from runtime_configurations
           where tenant_id = ${tenantId} and runtime_id = ${input.runtimeId} order by revision desc limit 1
        ) latest on true
  `
  await transaction`update runtimes set capacity = ${capacity} where tenant_id = ${tenantId} and id = ${input.runtimeId}`
  await transaction`
    insert into audit_events (id, tenant_id, actor_type, actor_id, action, object_type, object_id, result, trace_id, safe_context)
    values (${`audit-${randomUUID()}`}, ${tenantId}, 'user', ${input.actorId}, 'runtime.capacity.update', 'runtime', ${input.runtimeId},
      'success', ${`trace-runtime-${input.runtimeId}`},
      ${transaction.json({ capacity: `${current.capacity} → ${capacity}`, timeoutSeconds: `${current.timeoutSeconds} → ${timeoutSeconds}`, via: 'platform-config' })})
  `
  return { changed: true }
}

function assertRuntimeConfiguration(input: UpdateRuntimeConfigurationInput) {
  if (input.schedulingStatus !== undefined && !['accepting', 'draining', 'disabled'].includes(input.schedulingStatus)) {
    throw invalidRequest('Runtime 调度状态无效')
  }
}

function estimateTokens(value: string) { return Math.ceil([...value].length / 2) }
const sessionStatusFilters = new Set(['not_started', 'queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled'])
const auditStatusFilters = new Set(['success', 'failed', 'blocked'])
const auditCategoryFilters = new Set(['management', 'security', 'run', 'model', 'tool', 'artifact'])

function clampInteger(value: number | undefined, minimum: number, maximum: number, fallback: number) {
  if (!Number.isSafeInteger(value)) return fallback
  return Math.min(maximum, Math.max(minimum, value as number))
}

function auditObjectType(action: string) {
  const prefix = action.split('.')[0]
  if (prefix === 'model_provider' || prefix === 'provider_model' || prefix === 'model_route') return 'model_governance'
  return ['run', 'agent', 'skill', 'tool', 'connector', 'runtime', 'workspace', 'artifact'].includes(prefix)
    ? prefix
    : 'platform'
}
function formatDateTime(value: Date) {
  return formatMonthDayTimeZh(value)
}
