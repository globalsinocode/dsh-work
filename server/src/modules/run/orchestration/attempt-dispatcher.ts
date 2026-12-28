import { randomUUID } from 'node:crypto'
import { carriesGlobalRules } from '../../../domain/agent-global-rules.ts'

import { assertRuntimeModelRequirements } from '../../runtime/execution-capabilities.ts'
import type { RuntimeManifest } from '../../runtime/runtime-types.ts'
import { compileRuntimeManifest } from '../../runtime/manifest-compiler.ts'
import { agentRecommendationToolNames, appShortcutToolNames, artifactVerificationToolNames, askUserToolNames, proposePlanToolNames, builtinToolReference, executionToolNames, knowledgeSearchToolNames, projectTaskToolNames, projectTaskMarkDoneToolNames, skillCreationToolNames } from '../../runtime/builtin-tools.ts'
import type { PreparedRuntimeFile } from '../../workbench/application/postgres-content-service.ts'
import type { RuntimeAuthorizationDecision } from '../../authorization/postgres-authorization-service.ts'
import { authorizationDenied } from '../../../domain/authorization-errors.ts'
import { invalidRequest } from '../../../domain/request-errors.ts'
import type { JsonObject, RunRecord } from '../run-types.ts'
import type { AttemptBudget } from './attempt-budget.ts'
import type { AttemptScheduler } from './attempt-scheduler.ts'
import { removeProxiedWebFetch, removeUnsupportedImageReading, removeUnsupportedWebSearch, toCapabilityReference, toRuntimeManifestSkill, toRuntimeModelRoute } from './manifest-helpers.ts'
import { dshHomeProxyConfigured } from '../../runtime/dsh-home-proxy.ts'
import type { ModelRouteSnapshot } from '../../model/model-types.ts'
import type { KnowledgeResolution } from '../../knowledge/knowledge-provider.ts'
import { tenantId, runtimeId, type OrchestrationDependencies, type RunInputPolicyPort } from './orchestration-dependencies.ts'

/**
 * D2 截断方案 A：执行前检索已截断、但 `knowledge.scope.truncated` 事件未能确认落库时的固定失败码。
 * 截断状态未确认时不得把截断后的结果当作正常成功交给模型。
 */
export const KNOWLEDGE_SCOPE_TRUNCATION_PERSIST_FAILED = 'KNOWLEDGE_SCOPE_TRUNCATION_PERSIST_FAILED'

/** 截断事件的展示文案：不含知识库名称。 */
const knowledgeScopeTruncatedMessage = '知识库检索范围超过单次对话上限，本次仅检索前 20 个可见知识库'

/** Turns an accepted request into a persisted, queued Attempt with an immutable Manifest. */
export class AttemptDispatcher {
  private readonly deps: OrchestrationDependencies
  private readonly budget: AttemptBudget
  private readonly scheduler: AttemptScheduler
  private readonly backgroundDispatches = new Map<string, Promise<void>>()

  constructor(deps: OrchestrationDependencies, budget: AttemptBudget, scheduler: AttemptScheduler) {
    this.deps = deps
    this.budget = budget
    this.scheduler = scheduler
  }

  /** Runs a pre-dispatch step; a failure before an Attempt exists fails the Run instead of leaving it queued. */
  async failUndispatchedRun(run: RunRecord, dispatch: () => Promise<void>) {
    try {
      await dispatch()
    } catch (error) {
      // Compilation/model routing can fail before an Attempt exists. Do not leave a ghost queue entry.
      await this.deps.runs.convergeUndispatchedRun(tenantId, run.id, 'failed')
      throw error
    }
  }

  /**
   * The single Agent Manifest builder: employee, Task, automation, routine and release-trial
   * Runs all go through here so validation runs exactly what employees will get. Callers
   * differ only in the authorization decision they pass (whose grants bound the run), the
   * purpose (which isolates external effects) and whether there is a workspace.
   */
  async dispatch(run: RunRecord, input: {
    prompt: string
    /** manifest 输入消息的重写（如续写指令）；缺省时使用 prompt。 */
    message?: string
    workspaceId: string
    agentVersionId: string
    userId: string
    fileIds: string[]
    preparedFiles?: PreparedRuntimeFile[]
    authorization?: RuntimeAuthorizationDecision
    additionalSkillReferences?: string[]
    /** Session 不可变 FK 解析出的用户指定根 Skill；仅员工 Session 路径传入。 */
    selectedSkillReference?: string | null
    history?: RuntimeManifest['input']['conversation_history']
    /** EX-02 summary of the conversation between the first message and the recent history. */
    conversationSummary?: RuntimeManifest['input']['conversation_summary'] | null
    /** AG-03/管理侧 purpose；缺省为员工交互运行（无 purpose 字段）。 */
    purpose?: RuntimeManifest['purpose']
    /** 确定性 Attempt ID（自动任务 = attempt-<executionId>），缺省随机。 */
    attemptId?: string
    /** 任务预算对 limits 的上限钳制（AG-03 budget）。 */
    limits?: { timeoutSeconds?: number; maxToolCalls?: number; maxOutputBytes?: number }
    /** IANA timezone for the run's "now" (routine/automation schedule); defaults to the platform's. */
    timezone?: string
    /**
     * 项目空间 S6：本运行是否装配项目任务工具。
     * `read-write` = 团队空间由人发起；`read` = 定时执行（无人在场）；缺省或 `none` = 不装配。
     * 仍须 Agent 版本开启 projectTasksEnabled；有 purpose 的系统/管理运行不得装配。
     */
    projectTaskToolMode?: 'none' | 'read' | 'read-write'
    /**
     * 功能规则 2.4：个人空间中由员工发起的交互运行。仍须 Agent 版本开启“可推荐其他 AI 同事”；
     * 有 purpose 的运行（发布试运行、定时与主动任务、系统与管理运行）不装配。
     */
    personalConversation?: boolean
    /**
     * 团队空间会话（群聊与任务对话）中由员工发起的执行：带上群组、发问人与项目简报（功能规则 3.4、3.9）。
     * 发问人不一定是本次操作者：重试沿用原来的发问人，`asker` 是上次执行固定的名称，优先于 `askerUserId`。
     */
    groupConversation?: { askerUserId: string; asker?: string }
    /** GC-S3：回答 Agent 的提问时，提问那次执行用过、现在已不可用的附件名称。 */
    unavailableFiles?: string[]
    /**
     * 审核报告 2.4.4：员工发消息（POST /runs）时为 true，知识检索与 Attempt 创建在返回 202 之后进行。
     * 不需要知识检索的运行不受影响，仍同步创建 Attempt。
     */
    knowledgeInBackground?: boolean
    /** 调用方已在 `runInBackground` 中：期间 Run 可能被停止，只在它仍“无 Attempt 的 queued”时创建 Attempt。 */
    requireUndispatched?: boolean
  }) {
    const runtimePolicy = await this.deps.operations?.getRuntimePolicy(runtimeId)
    const disabledTools = new Set(runtimePolicy?.disabledTools ?? [])
    const agent = this.deps.agents
      ? await this.deps.agents.getRuntimeSnapshot(input.agentVersionId, input.additionalSkillReferences, {
          purpose: input.purpose,
          workspaceId: input.workspaceId,
        })
      : {
          versionId: input.agentVersionId,
          modelRequirements: [],
          systemPrompt: '你是 dsh-work 企业员工助手。请给出准确、简洁、可执行的中文回答。',
          skills: [],
          skillInstructions: [],
          coveringSkills: [],
          unavailableSkills: [],
          runtimeTools: [],
          projectTasksEnabled: false,
          agentRecommendationEnabled: false,
          skillCreationEnabled: false,
          askUserEnabled: false,
          planningEnabled: false,
          mcpConnections: [],
          approvalMode: 'risk_based' as const,
          maxOutputBytes: 65536,
          maxToolCalls: 20,
          timeoutSeconds: 300,
        }
    const route = await this.deps.models.resolveAgentRoute(agent.agentId, agent.modelRequirements)
    await assertRuntimeModelRequirements(this.deps.runtime, agent.modelRequirements, route)
    // Whose grants bound the run is the one thing entry points choose: employees run within
    // their own access, release trials within the Agent's own grants.
    const trial = input.purpose === 'agent-release-trial'
    const authorization = input.authorization ?? (trial
      ? await this.deps.authorization?.authorizeReleaseTrial({ userId: input.userId, agentVersionId: input.agentVersionId })
      : await this.deps.authorization?.authorizeRuntime({
          userId: input.userId,
          workspaceId: input.workspaceId,
          agentVersionId: input.agentVersionId,
          additionalSkillReferences: input.additionalSkillReferences,
        }))
    const effectiveDataScopes = authorization?.dataScopes ?? (trial ? [] : ['enterprise:authorized'])
    // Experience is retrieved per person, workspace or organization. Runs without a
    // workspace (release trials) get none by design: validation checks SOUL.md, skills,
    // tools and access, not experience that differs per employee.
    const memoryContext = this.deps.memory && input.purpose !== 'agent-routine' && input.workspaceId
      ? await this.deps.memory.resolveContext({
          query: input.prompt,
          userId: input.userId,
          workspaceId: input.workspaceId,
          agentVersionId: input.agentVersionId,
        })
      : []
    const preparedFiles = input.preparedFiles ?? (this.deps.content && run.sessionId
      ? await this.deps.content.prepareRuntimeFiles({
          sessionId: run.sessionId,
          fileIds: input.fileIds,
          userId: input.userId,
        })
      : [])
    // 项目空间 S1：任务线程的员工交互执行固定当时的项目简报版本。
    const thread = run.sessionId && !input.purpose && this.deps.projectTasks
      ? await this.deps.projectTasks.resolveTaskThread(run.sessionId)
      : null
    // 群聊没有任务线程：简报另取，不能借用 thread，否则会按任务对话装配“标记完成”等。
    const group = run.sessionId && !input.purpose ? input.groupConversation : undefined
    const origin = group ? await this.deps.conversations.getRunOrigin(run.id) : null
    const groupContext = group ? await this.deps.projectTasks?.resolveGroupContext({
      workspaceId: input.workspaceId, askerUserId: group.askerUserId, agentVersionId: input.agentVersionId,
      // 别人在提问卡片上代答时写明代答人；原提问者自己作答不写（GC-S3）。
      answererUserId: origin && origin.answererId !== origin.askerId ? origin.answererId : null,
    }) : null
    // 引用从本次执行的提问读取原文（GC-S2）：首次执行、本人重试与他人重试同一来源。
    const quoted = group ? await this.deps.conversations.getRunQuotedMessage(run.id) : null
    const projectContext = thread ? thread.projectContext
      : group ? await this.deps.projectTasks?.resolveProjectContext(input.workspaceId) : null
    // 群聊中可以提问、推荐和检索知识，任务对话不行（功能规则 2.4、2.5、第 11 节）；两者都带群组上下文，按会话区分。
    const groupDiscussion = Boolean(group) && await this.deps.conversations.isGroupDiscussion(run.sessionId!)
    // 企业知识（功能规则第 11 节）：个人对话检索会话所选、员工当前可见的知识库；群聊检索群里添加、在职成员都能看的
    // （GC-S4）。任务对话、定时任务、主动任务、验证运行与系统运行都不调用。
    const knowledgeProvider = this.deps.knowledge
    const agentNames = groupContext ? [groupContext.self, ...groupContext.agents] : []
    const knowledgeRequest = knowledgeProvider && !input.purpose && (input.personalConversation === true || groupDiscussion) && run.sessionId
      ? {
          sessionId: run.sessionId,
          ...(groupDiscussion ? { workspaceId: input.workspaceId } : {}),
          userId: input.userId,
          agentVersionId: input.agentVersionId,
          // 功能规则第 11 节：先只用本次提问检索，没有结果时再带上一条提问；群聊里只取发问人自己的上一条。
          query: withoutMentions(input.prompt, agentNames) || input.prompt.trim(),
          fallbackQuery: groupContext
            ? await groupKnowledgeQuery(this.deps.inputPolicy, input.prompt, input.history, { sender: group?.asker ?? groupContext.asker, agentNames })
            : knowledgeQuery(input.prompt, input.history),
        }
      : null
    const attemptId = input.attemptId ?? `attempt-${randomUUID()}`
    const limits = {
      timeout_seconds: Math.min(agent.timeoutSeconds, runtimePolicy?.timeoutSeconds ?? agent.timeoutSeconds, input.limits?.timeoutSeconds ?? Number.POSITIVE_INFINITY),
      max_output_bytes: Math.min(agent.maxOutputBytes, 1024 * 1024, input.limits?.maxOutputBytes ?? Number.POSITIVE_INFINITY),
      max_tool_calls: Math.min(agent.maxToolCalls, input.limits?.maxToolCalls ?? Number.POSITIVE_INFINITY),
    }
    // 平台内置 Skill 排在 Agent 固定与会话选择的 Skill 之后；被覆盖或紧急停用的记录在 Manifest 中。
    // 内置 Skill 不经 Skill 授权或空间授权，执行前复核也不把它们当作附加 Skill（功能规则 5.5）。
    const builtin = this.deps.builtinSkills?.resolve({
      agentId: agent.agentId,
      disabled: runtimePolicy?.disabledBuiltinSkills ?? [],
      covering: agent.coveringSkills,
    }) ?? { skills: [], exclusions: [] }
    const skillInstructions = [...agent.skillInstructions, ...builtin.skills]
    // 内置工具按注册表装配，去掉 Runtime 配置紧急停用的工具。
    // 项目任务工具按运行场景装配（S6），不进入 Agent 快照的默认 runtimeTools。
    // bash 始终装配（执行容器为必需，执行隔离方案 4.9；不可用时 Runtime 拒绝运行）；本方法只服务员工侧 Agent 运行，
    // 系统与管理运行（会话摘要、项目档案员、管理助手、Skill 安装与试运行）另行编译 Manifest。
    const toolNames = [
      ...agent.runtimeTools,
      ...executionToolNames(),
      ...(skillInstructions.length ? ['activate_skill'] : []),
      ...(this.deps.memory && input.purpose !== 'agent-routine' ? ['propose_memory'] : []),
      ...(!input.purpose
        ? projectTaskToolNames({
            enabled: agent.projectTasksEnabled,
            mode: input.projectTaskToolMode ?? 'none',
          })
        : []),
      ...(!input.purpose
        ? projectTaskMarkDoneToolNames({ mode: input.projectTaskToolMode ?? 'none', thread })
        : []),
      ...(!input.purpose
        ? agentRecommendationToolNames({
            enabled: agent.agentRecommendationEnabled,
            personalConversation: input.personalConversation === true,
            groupDiscussion,
            agentId: agent.agentId,
          })
        : []),
      ...(!input.purpose
        ? proposePlanToolNames({
            enabled: agent.planningEnabled,
            personalConversation: input.personalConversation === true,
          })
        : []),
      ...(!input.purpose
        ? askUserToolNames({
            enabled: agent.askUserEnabled,
            personalConversation: input.personalConversation === true,
            groupDiscussion,
          })
        : []),
      ...(!input.purpose
        ? skillCreationToolNames({
            enabled: agent.skillCreationEnabled,
            personalConversation: input.personalConversation === true,
            bashAvailable: !disabledTools.has('bash'),
          })
        : []),
      ...(!input.purpose
        ? appShortcutToolNames({
            agentId: agent.agentId,
            personalConversation: input.personalConversation === true,
          })
        : []),
    ].filter(name => !disabledTools.has(name))
    for (const verificationTool of artifactVerificationToolNames(toolNames)) {
      if (!toolNames.includes(verificationTool)) toolNames.push(verificationTool)
    }
    const unavailableTools = [
      ...removeUnsupportedWebSearch(toolNames, route),
      ...removeUnsupportedImageReading(toolNames, route),
      ...removeProxiedWebFetch(toolNames, toolNames.includes('web_fetch') && await dshHomeProxyConfigured()),
    ]
    // 执行隔离 2b-4：有解析文本的输入照常挂文本；装配了 bash 时另挂原始文件。二进制成果没有解析文本，
    // bash 被 Runtime 紧急停用时无法使用，在创建 Attempt 之前拒绝并说明原因。
    const withBash = toolNames.includes('bash')
    for (const file of preparedFiles) {
      if (!file.mount && !(withBash && file.original)) {
        throw invalidRequest(`“${file.sourceName}”需要运行命令的能力才能处理，本次运行不可用；请联系管理员确认 bash 未被停用`)
      }
    }
    const originalMounts = withBash ? preparedFiles.flatMap(file => file.original ? [file.original] : []) : []
    const principalContext = (authorization?.executorPrincipalId ?? agent.principalId)
      ? await this.principalContextForRun(
          run,
          (authorization?.executorPrincipalId ?? agent.principalId)!,
          authorization?.executorAuthorizationVersion ?? agent.principalAuthorizationVersion ?? 1,
        )
      : null
    const budget = await this.budget.manifest(run, limits)
    // 全局规则（方案 4.3）：只读一次，知识检索前后两次组装用同一份快照；读取失败时派发失败，不当作没有规则。
    const platformRules = carriesGlobalRules(input.purpose) ? await this.deps.globalRules?.snapshot() : null
    // 知识检索结果只影响 Manifest 的知识字段、知识检索工具与引用快照；其余部分在检索前就已确定。
    if (input.selectedSkillReference && (input.purpose || !run.sessionId)) {
      throw invalidRequest('selectedSkillReference 只允许员工 Session 运行')
    }
    const buildManifest = (knowledge: KnowledgeResolution | null): RuntimeManifest => ({
      manifest_version: '1.0',
      ...(input.purpose ? { purpose: input.purpose } : {}),
      ...(input.selectedSkillReference ? { selected_skill: input.selectedSkillReference } : {}),
      model_requirements: agent.modelRequirements,
      run_id: run.id,
      attempt_id: attemptId,
      task_id: run.taskId,
      session_id: run.sessionId,
      workspace_id: input.workspaceId,
      agent_version_id: input.agentVersionId,
      agent_configuration: {
        system_prompt: agent.systemPrompt,
        skill_instructions: skillInstructions.map(toRuntimeManifestSkill),
      },
      ...(platformRules ? { platform_rules: platformRules } : {}),
      user_context: {
        user_id: input.userId,
        tenant_id: tenantId,
        // 没有 Agent 服务的替身运行沿用员工角色；Agent 不再持有角色（RO-S3）。
        role_ids: authorization?.roleIds ?? (trial || this.deps.agents ? [] : ['role-employee']),
      },
      ...(principalContext ? { principal_context: principalContext } : {}),
      permission_policy: {
        approval_mode: agent.approvalMode,
        network_policy: agent.mcpConnections?.length ? 'allowlist' : 'deny',
        write_policy: 'workspace_only',
      },
      skills: [...agent.skills, ...builtin.skills.map(skill => `${skill.id}@${skill.version}`)].map(toCapabilityReference),
      ...(agent.unavailableSkills?.length ? {
        unavailable_skills: agent.unavailableSkills.map(item => ({ skill: item.reference, name: item.name, reason: 'python_dependency_missing' as const, missing: item.missing })),
      } : {}),
      ...(builtin.exclusions.length ? {
        builtin_skill_exclusions: builtin.exclusions.map(item => ({
          skill: item.skill,
          reason: item.reason,
          ...(item.coveredBy ? { covered_by: item.coveredBy } : {}),
        })),
      } : {}),
      tools: [
        ...toolNames,
        // 功能规则第 11 节（KO9）：执行前检索为 ok 时装配，范围与执行前检索相同。
        ...(!input.purpose
          ? knowledgeSearchToolNames({
              personalConversation: input.personalConversation === true,
              groupDiscussion,
              knowledgeStatus: knowledge?.status,
            }).filter(name => !disabledTools.has(name))
          : []),
      ].map(name => toCapabilityReference(builtinToolReference(name))),
      ...(unavailableTools.length ? { unavailable_tools: unavailableTools } : {}),
      ...(agent.mcpConnections?.length ? { mcp_connections: agent.mcpConnections } : {}),
      data_scopes: effectiveDataScopes,
      knowledge_context: knowledge?.documents ?? [],
      ...(knowledge && knowledge.status !== 'not_applicable' ? { knowledge_status: knowledge.status } : {}),
      ...(knowledge?.diagnostics ? { knowledge_hits: knowledge.diagnostics.hits, knowledge_top_score: knowledge.diagnostics.topScore } : {}),
      ...(knowledge?.diagnostics?.degradedReason || knowledge?.failureReason ? { knowledge_degraded_reason: knowledge.diagnostics?.degradedReason ?? knowledge.failureReason } : {}),
      ...(knowledge?.skippedBases.length ? { knowledge_skipped_bases: knowledge.skippedBases } : {}),
      ...(knowledge?.movedBases?.length ? { knowledge_moved_bases: knowledge.movedBases } : {}),
      ...(knowledge?.skippedReason ? { knowledge_skipped_reason: knowledge.skippedReason } : {}),
      // D2 截断方案 A：执行前检索展开超过 20 个知识库时，把截断状态固定在 Manifest 顶层（不放进 knowledge_context），
      // 只影响回答页脚；本 Attempt 之前的 Manifest 不受影响。
      ...(knowledge?.truncated === true ? { knowledge_truncated: true } : {}),
      ...(knowledge?.groupPaused && groupContext ? { knowledge_group_paused: true as const } : {}),
      ...(memoryContext.length ? { memory_context: memoryContext.map(memory => ({
        memoryVersionId: memory.memoryVersionId,
        title: memory.title,
        version: memory.version,
        kind: memory.kind,
        visibility: memory.visibility,
        contentDigest: memory.contentDigest,
        excerpt: memory.excerpt,
      })) } : {}),
      ...(thread ? { project_task_thread: true as const } : {}),
      ...(groupContext ? { group_context: { ...groupContext, asker: group?.asker ?? groupContext.asker } } : {}),
      ...(projectContext ? { project_context: projectContext } : {}),
      input: {
        message: (input.message ?? input.prompt).trim(),
        file_mounts: preparedFiles.flatMap(file => file.mount ? [file.mount] : []),
        ...(originalMounts.length ? { original_mounts: originalMounts } : {}),
        ...(input.history?.length ? { conversation_history: input.history } : {}),
        ...(input.history?.length && input.conversationSummary ? { conversation_summary: input.conversationSummary } : {}),
        ...(quoted ? { quoted_message: quoted } : {}),
        ...(groupContext && input.unavailableFiles?.length ? { unavailable_files: input.unavailableFiles } : {}),
      },
      budget,
      limits,
      created_at: new Date().toISOString(),
      timezone: input.timezone ?? this.deps.timezone,
      trace_id: `trace-${run.id}-${attemptId}`,
    })
    const sources = (knowledge: KnowledgeResolution | null) => ({
      knowledgeCitations: knowledge?.citations ?? [],
      memorySources: memoryContext.map(memory => ({
        memoryVersionId: memory.memoryVersionId,
        relevanceScore: memory.relevanceScore,
        excerpt: memory.excerpt,
      })),
      inputFiles: preparedFiles.map(file => ({
        fileId: file.fileId,
        extractionId: file.extractionId,
        mountPath: file.mount?.mount_path ?? file.original!.mount_path,
      })),
    })
    const resolveKnowledge = async () => {
      if (!knowledgeProvider || !knowledgeRequest) return null
      const knowledge = await knowledgeProvider.resolveContext({ ...knowledgeRequest, observationId: attemptId })
      // 连接被停用或 API Key 读不出（not_configured）是管理员的配置状态，不是检索故障：只提示，不写失败审计（功能规则第 11 节）。
      if (knowledge.status === 'unavailable' && knowledge.failureReason !== 'not_configured') {
        await this.deps.operations?.appendAudit(
          input.userId, 'knowledge.retrieve.unavailable', run.id, 'failed', `trace-${run.id}`,
          `企业知识库不可用，本次执行未注入知识（${knowledge.failureReason ?? 'unknown'}）`,
        )
      }
      return knowledge
    }
    if (!knowledgeRequest || !input.knowledgeInBackground) {
      const knowledge = await resolveKnowledge()
      await this.submit(run, buildManifest(knowledge), route, sources(knowledge), { requireUndispatched: input.requireUndispatched })
      return
    }
    // 审核报告 2.4.4：员工对话的知识检索（最坏一次检索超时）不再卡在 202 之前。能在检索前发现的问题
    // （执行身份、Runtime 可用性、Manifest 校验）仍在这里同步拒绝；检索与 Attempt 创建转入后台，
    // 期间 Run 停在“无 Attempt 的 queued”，失败时收敛为 failed，被取消时不再创建 Attempt。
    await this.preflight(buildManifest(null), route)
    this.runInBackground(run, async () => {
      const knowledge = await resolveKnowledge()
      await this.submit(run, buildManifest(knowledge), route, sources(knowledge), { requireUndispatched: true })
    })
  }

  /**
   * Common tail of every entry point: checks the fixed identity, asks the Runtime whether
   * it can run this Manifest, persists the compiled Attempt and queues it.
   */
  async submit(
    run: RunRecord,
    input: RuntimeManifest,
    route: ModelRouteSnapshot,
    sources: Pick<Parameters<OrchestrationDependencies['runs']['createAttempt']>[0], 'knowledgeCitations' | 'memorySources' | 'inputFiles'> = {},
    options: { requireUndispatched?: boolean } = {},
  ): Promise<void> {
    const { manifest, compiled } = await this.preflight(input, route)
    await this.deps.runs.createAttempt({
      attemptId: manifest.attempt_id,
      tenantId,
      runId: run.id,
      runtimeId,
      manifest: JSON.parse(compiled.canonicalJson) as JsonObject,
      manifestSha256: compiled.sha256,
      modelRouteSnapshot: JSON.parse(JSON.stringify(route)) as JsonObject,
      ...(options.requireUndispatched ? { requireUndispatched: true } : {}),
      ...sources,
    })
    // D2 截断方案 A：截断事件必须在把 Attempt 交给 Runtime 之前确认落库；未确认就不继续执行。
    if (manifest.knowledge_truncated === true) await this.appendKnowledgeScopeTruncated(run, manifest)
    this.scheduler.enqueue(run, manifest)
  }

  /**
   * D2 截断方案 A：为已持久化的 Attempt 补记 `knowledge.scope.truncated`。
   * 序号交给现有 `appendEvent` writer：它会在与 Runtime 事件冲突时按当前 Attempt 最大序号重分配，
   * 这里不自增、不另建事件写入。落库失败时按固定错误失败本 Attempt/Run（fail-closed），
   * 不静默按“未截断”继续。
   */
  private async appendKnowledgeScopeTruncated(run: RunRecord, manifest: RuntimeManifest): Promise<void> {
    try {
      await this.deps.runs.appendEvent({
        id: `event-system-knowledge-scope-truncated-${manifest.attempt_id}`,
        tenantId,
        runId: run.id,
        attemptId: manifest.attempt_id,
        sequence: 1,
        eventType: 'knowledge.scope.truncated',
        displayMessage: knowledgeScopeTruncatedMessage,
        // 不记录知识库名称；count 只在知识检索侧能确认时才有，缺省不猜测。
        safeMetadata: { limit: 20 },
        traceId: manifest.trace_id ?? `trace-${run.id}`,
        occurredAt: new Date().toISOString(),
      })
    } catch (error) {
      console.error('knowledge.scope.truncated was not persisted; failing the attempt', { runId: run.id, error })
      await this.failAttemptForUnconfirmedTruncation(run, manifest.attempt_id)
      throw Object.assign(new Error('知识库检索范围截断状态未能确认落库，本次执行已失败'), {
        code: KNOWLEDGE_SCOPE_TRUNCATION_PERSIST_FAILED,
      })
    }
  }

  /** 截断事件未落库时收敛 Attempt 与 Run；残留清理失败只记录，不掩盖固定失败。 */
  private async failAttemptForUnconfirmedTruncation(run: RunRecord, attemptId: string) {
    try {
      const attempt = await this.deps.runs.getAttempt(tenantId, attemptId)
      if (attempt && !['failed', 'cancelled', 'succeeded'].includes(attempt.status)) {
        await this.deps.runs.transitionAttempt(tenantId, attemptId, 'failed', KNOWLEDGE_SCOPE_TRUNCATION_PERSIST_FAILED)
      }
      const current = await this.deps.runs.getRun(tenantId, run.id)
      if (current && !['failed', 'cancelled', 'succeeded'].includes(current.status)) {
        await this.deps.runs.transitionRun(tenantId, run.id, 'failed')
      }
      await this.deps.runs.appendSystemEvent({
        tenantId,
        runId: run.id,
        attemptId,
        eventType: 'run.failed',
        displayMessage: '知识库检索范围截断状态未能确认落库，本次执行已失败',
        safeMetadata: { error_code: KNOWLEDGE_SCOPE_TRUNCATION_PERSIST_FAILED },
        traceId: `trace-${run.id}`,
      })
    } catch (cleanupError) {
      console.error('failed to converge the attempt after unconfirmed knowledge truncation', cleanupError)
    }
  }

  /** Fixes the route snapshot, then runs every check that does not need the Attempt row. */
  private async preflight(input: RuntimeManifest, route: ModelRouteSnapshot) {
    // 模型路由方案 4.2：路由快照随 Manifest 固定（进入 SHA-256），Adapter 与网关只读这份快照。
    const manifest: RuntimeManifest = { ...input, model_route_id: route.routeId, model_route: toRuntimeModelRoute(route) }
    this.assertPrincipalContextForDispatch(manifest)
    await this.deps.runtime.assertAvailable?.(manifest)
    return { manifest, compiled: compileRuntimeManifest(manifest) }
  }

  /** True while this process is still preparing the Run's first Attempt in the background. */
  isDispatchingInBackground(runId: string): boolean {
    return this.backgroundDispatches.has(runId)
  }

  /** Waits for every background dispatch started so far (tests and graceful shutdown). */
  async settleBackgroundDispatches(): Promise<void> {
    while (this.backgroundDispatches.size) await Promise.allSettled([...this.backgroundDispatches.values()])
  }

  /**
   * Runs a dispatch, or its tail, after the HTTP request has been answered. A failure fails the
   * still-undispatched Run (the same convergence as failUndispatchedRun); a Run that was cancelled
   * or otherwise left "queued without an Attempt" meanwhile is left as it is.
   */
  runInBackground(run: RunRecord, work: () => Promise<void>) {
    const task = (async () => {
      try {
        await work()
      } catch (error) {
        const converged = await this.deps.runs.convergeUndispatchedRun(tenantId, run.id, 'failed').catch(() => false)
        if (!converged) return
        console.error('background run dispatch failed', { runId: run.id, error })
        await this.deps.operations?.appendAudit(
          run.requestedBy, 'run.dispatch.failed', run.id, 'failed', `trace-${run.id}`,
          `执行准备失败，本次 Run 未开始（${error instanceof Error ? error.message : 'unknown'}）`,
        ).catch(() => undefined)
      }
    })().finally(() => this.backgroundDispatches.delete(run.id))
    this.backgroundDispatches.set(run.id, task)
  }

  async principalContextForRun(
    run: RunRecord,
    executorPrincipalId: string,
    executorAuthorizationVersion: number,
  ): Promise<NonNullable<RuntimeManifest['principal_context']>> {
    const task = await this.deps.tasks?.getTask(tenantId, run.taskId)
    if (this.deps.tasks && !task) throw authorizationDenied('Task 身份记录不存在')
    if (task && task.requestedBy !== run.requestedBy) throw authorizationDenied('Task 披露用户与 Run 不一致')
    return {
      initiated_by: task?.initiatedByPrincipalId ?? `principal-human-${run.requestedBy}`,
      executed_as: executorPrincipalId,
      disclosure_user_id: run.requestedBy,
      executor_authorization_version: executorAuthorizationVersion,
    }
  }

  assertPrincipalContextForDispatch(manifest: RuntimeManifest): void {
    // The production Task repository is the authoritative origin. Test and
    // Prototype ports may omit it; they cannot create a persisted Agent run.
    if (this.deps.tasks && !manifest.principal_context) {
      throw authorizationDenied('执行清单缺少独立 Principal 身份')
    }
  }
}

/** 群聊提问里的“@某 Agent”不是问题的一部分，检索时去掉；“交给它”的原问题 @ 的是另一个 Agent。先去长的名称。 */
function withoutMentions(text: string, agentNames: string[]): string {
  return [...agentNames].sort((a, b) => b.length - a.length)
    .reduce((rest, name) => rest.replaceAll(`@${name}`, ' '), text).trim()
}

/** 上一条员工提问的末尾最多 500 字（4.3）。 */
const previousQuestionChars = 500

/**
 * 补充检索的查询词（功能规则第 11 节）：同一会话中员工的上一条提问加本次提问，让“那第二条呢”这类追问
 * 也能检索到。只在本次提问没有结果时使用；由平台拼接，不调用模型改写。群聊传入 `group`，只取这个人的上一条，
 * 并去掉 @ 的 Agent：重试或“交给它”时，历史里的原问题不算上一条。
 */
export function knowledgeQuery(
  prompt: string,
  history: RuntimeManifest['input']['conversation_history'] | undefined,
  group?: { sender: string; agentNames: string[] },
): string {
  const agentNames = group?.agentNames ?? []
  const current = withoutMentions(prompt, agentNames) || prompt.trim()
  const previous = [...(history ?? [])].reverse()
    .filter(message => message.role === 'user' && (!group || message.sender === group.sender))
    .map(message => withoutMentions(message.content, agentNames))
    .find(content => content && content !== current)
  if (!previous) return current
  return `${previous.length > previousQuestionChars ? previous.slice(-previousQuestionChars) : previous}\n${current}`
}

/** 群聊的补充检索词：上一条可能是没检查过的讨论消息，检索不经过模型网关的遮盖，含密钥时只用本次提问。 */
export async function groupKnowledgeQuery(
  inputPolicy: Pick<RunInputPolicyPort, 'containsSecrets'> | undefined,
  prompt: string,
  history: RuntimeManifest['input']['conversation_history'] | undefined,
  group: { sender: string; agentNames: string[] },
): Promise<string> {
  const query = knowledgeQuery(prompt, history, group)
  return await inputPolicy?.containsSecrets(query) ? knowledgeQuery(prompt, undefined, group) : query
}
