import { tenantId } from '../../domain/tenant.ts'
import type { PostgresConversationRepository } from '../../modules/workbench/application/postgres-conversation-repository.ts'
import type { PostgresWorkspaceAgentMemberService } from '../../modules/workbench/application/postgres-workspace-agent-member-service.ts'
import type { RunOrchestrationService } from '../../modules/run/run-orchestration-service.ts'
import type { RunRepository } from '../../modules/run/run-repository.ts'
import type { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import type { PostgresAuthorizationService, TeamMemberRole } from '../../modules/authorization/postgres-authorization-service.ts'
import { canReadWorkspaceObject, workspaceAccessDenied } from '../../domain/authorization-errors.ts'
import { normalizeWorkspaceId } from '../../domain/workspace-id.ts'
import {
  projectAllRoles as allRoles,
  projectAllRoles as memberRoles,
} from '../../domain/project-roles.ts'
import type { PostgresOperationsService } from '../../modules/admin/application/postgres-operations-service.ts'
import type { AutoReplyPrompt } from '../../domain/group-auto-reply.ts'
import type { TaskRun } from '../../domain/types.ts'
import type { PostgresSkillService } from '../../modules/skill/postgres-skill-service.ts'
import type { TaskBudgetInput } from '../../modules/task/task-budget-types.ts'
import {
  envelope,
  httpResult,
  readJsonBody,
  requireRequestIdentity,
  routePermissionDenied,
  routeValidationFailed,
  requestTerminal,
  sessionAuthorizationContext,
  type Router,
} from '../router.ts'
import { invalidRequest } from '../../domain/request-errors.ts'
import { armRunEventWaiter } from '../../modules/run/run-event-notifier.ts'
import { armWorkspaceActivityWaiter, onWorkspaceActivity } from '../../infrastructure/events/workspace-activity-notifier.ts'

const basePath = '/api/workbench/v1'

export function registerConversationRoutes(
  router: Router,
  conversations: PostgresConversationRepository,
  orchestration: RunOrchestrationService,
  runs: RunRepository,
  agents: PostgresAgentService,
  authorization: PostgresAuthorizationService,
  operations?: PostgresOperationsService,
  skills?: PostgresSkillService,
  agentMembers?: PostgresWorkspaceAgentMemberService,
  autoReplies?: AutoReplyPromptSource,
) {
  router.get(`${basePath}/tasks`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const userId = identity.userId
    await authorization.authorizeWorkbench({ userId, ...sessionAuthorizationContext(identity) })
    const tasks = await conversations.listTasks(userId)
    // 团队空间运行在收权后必须停止交付：列表与详情同样只按发起人过滤，因此这里
    // 逐条复核当前团队读权限，失权空间的条目直接不返回（与 SSE 同一口径）。
    // 同时附带调用者的 currentUserRole（TW-10）：前端按它决定写入口显隐，
    // 若列表不带角色，从工作台打开的团队 Run 会被 fail-closed 误判为无写权限。
    const visible = await attachListRoles(authorization, tasks, userId)
    return envelope('workbench', visible, 'postgres')
  })

  // 团队历史会话分页（1B-T1）：返回 Session 摘要（不含正文），任何当前成员可读；
  // 非成员与个人空间一律拒绝，与收权口径一致（AC-23）。
  // 3-T1 读取轨：历史会话属于「只读保留」，归档后现任成员仍可读取，因此这里用
  // 状态无关的 readableWorkspaceTypeOf + purpose:'read'（默认的执行轨仍只认 active）。
  router.get(`${basePath}/workspaces/:workspaceId/sessions`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const userId = identity.userId
    const workspaceId = context.params['workspaceId'] ?? ''
    await authorization.authorizeWorkbench({ userId, ...sessionAuthorizationContext(identity) })
    // 读取轨（3-T1）。空间不存在/非团队时的拒绝必须与「非成员」同状态码，否则可用
    // 状态码区分空间是否存在（符合性评审 P1-3：此前抛「仅支持…」被归为 422）。
    const workspaceType = await authorization.readableWorkspaceTypeOf(workspaceId)
    if (workspaceType !== 'team') {
      throw workspaceAccessDenied()
    }
    await authorization.requireTeamRole(
      workspaceId,
      userId,
      allRoles,
      { purpose: 'read' },
    )
    const limit = parseSessionPageLimit(context.url.searchParams.get('limit'))
    const query = (context.url.searchParams.get('query') ?? '').trim()
    const cursor = context.url.searchParams.get('cursor') ?? undefined
    return envelope(
      'workbench',
      await conversations.listWorkspaceSessions({ workspaceId, query, cursor, limit }),
      'postgres',
    )
  })

  router.get(`${basePath}/sessions`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    await authorization.authorizeWorkbench({ userId: identity.userId, ...sessionAuthorizationContext(identity) })
    const scope = context.url.searchParams.get('scope') ?? 'personal'
    if (scope !== 'personal' && scope !== 'team' && scope !== 'all') throw routeValidationFailed('scope 必须为 personal、team 或 all')
    return envelope('workbench', await conversations.listSessionsForUser({
      actorUserId: identity.userId, scope,
      query: context.url.searchParams.get('query') ?? undefined,
      cursor: context.url.searchParams.get('cursor') ?? undefined,
      limit: parseSessionPageLimit(context.url.searchParams.get('limit')),
    }), 'postgres')
  })

  router.get(`${basePath}/sessions/:sessionId/summary`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    await authorization.authorizeWorkbench({ userId: identity.userId, ...sessionAuthorizationContext(identity) })
    return envelope('workbench', await conversations.getSessionForUser(context.params['sessionId'] ?? '', identity.userId), 'postgres')
  })

  router.post(`${basePath}/sessions`, async (request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const userId = identity.userId
    const authorizationContext = sessionAuthorizationContext(identity)
    const body = await readJsonBody<{
      title: unknown
      workspaceId?: unknown
      agentId?: unknown
      skillId?: unknown
      workspaceAgentMemberId?: unknown
    } | null>(request)
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw routeValidationFailed('请求体必须是 JSON 对象')
    }
    for (const [field, value] of Object.entries({
      workspaceId: body.workspaceId,
      agentId: body.agentId,
      skillId: body.skillId,
      workspaceAgentMemberId: body.workspaceAgentMemberId,
    })) {
      if (value !== undefined && typeof value !== 'string') throw routeValidationFailed(`${field} 必须是字符串`)
    }
    const workspaceId = body.workspaceId as string | undefined
    const agentId = body.agentId as string | undefined
    const skillId = body.skillId as string | undefined
    const workspaceAgentMemberId = body.workspaceAgentMemberId as string | undefined
    const access = await authorization.authorizeWorkbench({ userId, ...authorizationContext })
    // Team workspaces must start sessions through the agent member
    // association (pinned version); personal workspaces, non-members and
    // omitted workspaceIds keep the existing resolution path untouched
    // (AC-23).
    const selectedSkillVersion = skillId && skills
      ? await skills.resolveWorkbenchSkillVersion(skillId, userId)
      : undefined
    // 空间访问前置校验：四种空间拒绝（不存在/已归档/他人个人空间/非成员）必须返回
    // 同一类型化 403，且优先于 Skill/Agent 的 403/404/422，避免向非成员泄漏对象信息。
    const requestedWorkspaceId = normalizeWorkspaceId(workspaceId)
    const workspaceType = await authorization.resolveWorkspaceType(requestedWorkspaceId, userId)
    if (requestedWorkspaceId && workspaceType === null) throw workspaceAccessDenied()
    // TW-10：团队空间会话是全队共享讨论，创建时不再强制绑定 Agent 成员——
    // 普通消息不产生 Run，@Agent 时才按成员固定版本执行。非成员不得创建
    // 讨论串；显式携带成员关联时仍校验其可用性并记录固定版本（会话级默认值）。
    if (workspaceType === 'team') {
      await authorization.requireTeamRole(workspaceId!, userId, memberRoles)
      // 单独传 agentId 不传成员关联是有歧义的输入：拒绝而不是静默创建
      // 未绑定会话，避免调用方误以为 Agent 已绑定（发现延迟到首次 startRun）。
      if (agentId !== undefined && !workspaceAgentMemberId) {
        throw routeValidationFailed('团队空间对话不能单独使用 agentId；请通过 workspaceAgentMemberId 选择 Agent 成员')
      }
    }
    const agentVersionId = workspaceType === 'team'
      ? workspaceAgentMemberId
        ? await resolveTeamSessionAgentVersion(
            agentMembers,
            agents,
            { workspaceId, workspaceAgentMemberId, agentId },
            userId,
            access?.roleIds ?? identity.roleIds,
          )
        : null
      : await agents.resolveWorkbenchAgentVersion(
          agentId,
          userId,
          access?.roleIds ?? identity.roleIds,
          selectedSkillVersion ? [selectedSkillVersion.reference] : [],
        )
    const session = await orchestration.createSession({
      userId,
      title: body.title,
      workspaceId: requestedWorkspaceId ?? undefined,
      agentVersionId,
      selectedSkillVersionId: selectedSkillVersion?.id,
      selectedSkillReference: selectedSkillVersion?.reference,
      authorizationContext,
    })
    return httpResult(201, envelope('workbench', session, 'postgres'))
  })

  if (skills) {
    router.get(`${basePath}/skills`, async (_request, context) => {
      const identity = requireRequestIdentity(context, 'workbench')
      await authorization.authorizeWorkbench({
        userId: identity.userId,
        ...sessionAuthorizationContext(identity),
      })
      return envelope('workbench', await skills.listWorkbenchSkills(identity.userId), 'postgres')
    })
  }

  router.delete(`${basePath}/sessions/:sessionId`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const userId = identity.userId
    await authorization.authorizeWorkbench({ userId, ...sessionAuthorizationContext(identity) })
    const sessionId = context.params['sessionId'] ?? ''
    const archived = await conversations.archiveSession(sessionId, userId)
    await operations?.appendAudit(
      userId,
      'session.archive',
      sessionId,
      'success',
      `trace-session-${crypto.randomUUID()}`,
      '员工从历史中移除对话；文件独立保留，不作物理删除',
      'session',
    ).catch((error: unknown) => console.error('session deletion audit failed', error))
    return envelope('workbench', archived, 'postgres')
  })

  router.get(`${basePath}/runs/:runId`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const userId = identity.userId
    await authorization.authorizeWorkbench({ userId, ...sessionAuthorizationContext(identity) })
    const task = await conversations.getTask(context.params['runId'] ?? '', userId)
    if (!task) return httpResult(404, { error: { code: 'run_not_found', message: 'Run 不存在或不可访问' } })
    // 团队空间运行详情与 SSE 同一收权口径：被移出的成员不得再读到正文。
    if (!(await authorizeTeamTaskRead(authorization, task, userId))) {
      return httpResult(404, { error: { code: 'run_not_found', message: 'Run 不存在或不可访问' } })
    }
    return envelope('workbench', await attachCurrentUserRole(authorization, task, userId), 'postgres')
  })

  /**
   * I-06：独立结果读取入口。返回 task-result/v1 投影（业务核验状态、回执、
   * 待处理事项、来源、成果与错误），与 Run 详情同一行定位与团队读门禁。
   * 结果读取失败只影响本响应——不触发新的执行，也不覆盖 Run 终态。
   */
  router.get(`${basePath}/runs/:runId/result`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const userId = identity.userId
    await authorization.authorizeWorkbench({ userId, ...sessionAuthorizationContext(identity) })
    const task = await conversations.getTaskResult(context.params['runId'] ?? '', userId)
    if (!task) return httpResult(404, { error: { code: 'run_not_found', message: 'Run 不存在或不可访问' } })
    if (!(await authorizeTeamTaskRead(authorization, task, userId))) {
      return httpResult(404, { error: { code: 'run_not_found', message: 'Run 不存在或不可访问' } })
    }
    return envelope('workbench', task.result, 'postgres')
  })

  // TW-10 共享讨论：会话详情对全部现任成员可读（含归档空间的只读保留），
  // 个人会话仍限创建者。消息带作者/触发人/Agent 归因，runs 列表供前端内联
  // 展示执行状态。
  router.get(`${basePath}/sessions/:sessionId`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const userId = identity.userId
    await authorization.authorizeWorkbench({ userId, ...sessionAuthorizationContext(identity) })
    // before：加载更早一页共享讨论消息（游标=本页最旧一条消息 id）。
    const before = context.url.searchParams.get('before') ?? undefined
    return envelope('workbench', await orchestration.getSessionThread(context.params['sessionId'] ?? '', userId, before), 'postgres')
  })

  // TW-10：不产生 Run 的讨论消息。仅团队空间会话可用；非成员/归档
  // 空间由编排层的写轨校验拒绝。
  router.post(`${basePath}/sessions/:sessionId/messages`, async (request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const userId = identity.userId
    const body = await readJsonBody<{ content?: unknown; idempotencyKey?: unknown; mentionedUserIds?: unknown; replyToMessageId?: unknown } | null>(request)
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw routeValidationFailed('请求体必须是 JSON 对象')
    }
    if (body.idempotencyKey !== undefined && typeof body.idempotencyKey !== 'string') {
      throw routeValidationFailed('idempotencyKey 必须是字符串')
    }
    await authorization.authorizeWorkbench({ userId, ...sessionAuthorizationContext(identity) })
    const headerKey = request.headers['idempotency-key']
    const idempotencyKey = body.idempotencyKey ?? (Array.isArray(headerKey) ? headerKey[0] : headerKey)
    // 与 /runs 同一口径：幂等键必须由客户端显式提供，否则网络重试/双击
    // 会产生重复讨论消息（缺省随机键等于没有幂等保护）。
    if (idempotencyKey === undefined) {
      throw routeValidationFailed('必须提供 idempotencyKey 或 Idempotency-Key 请求头')
    }
    const result = await orchestration.postDiscussionMessage({
      userId,
      sessionId: context.params['sessionId'] ?? '',
      content: body.content,
      idempotencyKey,
      mentionedUserIds: body.mentionedUserIds,
      replyToMessageId: body.replyToMessageId,
    })
    return httpResult(201, envelope('workbench', result, 'postgres'))
  })

  // GC-S3：在群里的提问卡片上作答；已被回答时返回那份回答，不再执行。
  router.post(`${basePath}/workspaces/:workspaceId/agent-questions/:questionId/answer`, async (request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const body = await readJsonBody<{ responses?: unknown; mentionedUserIds?: unknown } | null>(request)
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw routeValidationFailed('请求体必须是 JSON 对象')
    return envelope('workbench', await orchestration.answerAgentQuestion({
      userId: identity.userId,
      workspaceId: context.params['workspaceId'] ?? '',
      questionId: context.params['questionId'] ?? '',
      responses: body.responses,
      mentionedUserIds: body.mentionedUserIds,
      authorizationContext: sessionAuthorizationContext(identity),
      clientTerminal: requestTerminal(request, identity),
    }), 'postgres')
  })

  // GC-S4：把推荐时的原问题交给被推荐的 Agent；已经交出时 accepted 为 false；一并返回这次推荐现在的样子。
  router.post(`${basePath}/workspaces/:workspaceId/agent-recommendations/:recommendationId/handoff`, async (request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    return envelope('workbench', await orchestration.handOffRecommendation({
      userId: identity.userId,
      workspaceId: context.params['workspaceId'] ?? '',
      recommendationId: context.params['recommendationId'] ?? '',
      authorizationContext: sessionAuthorizationContext(identity),
      clientTerminal: requestTerminal(request, identity),
    }), 'postgres')
  })

  router.post(`${basePath}/sessions/:sessionId/runs`, async (request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const userId = identity.userId
    const body = await readJsonBody<{
      prompt: unknown
      idempotencyKey?: unknown
      fileIds?: unknown
      /** TW-10：团队会话 @ 触发的 Agent 成员关联；个人会话忽略。 */
      workspaceAgentMemberId?: unknown
      cumulativeBudget?: unknown
      /** D38：同时 @ 的同事；只登记站内提醒。 */
      mentionedUserIds?: unknown
      /** GC-S2：回复的消息；只限群聊讨论。 */
      replyToMessageId?: unknown
    } | null>(request)
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw routeValidationFailed('请求体必须是 JSON 对象')
    }
    if (body.idempotencyKey !== undefined && typeof body.idempotencyKey !== 'string') {
      throw routeValidationFailed('idempotencyKey 必须是字符串')
    }
    if (body.workspaceAgentMemberId !== undefined && typeof body.workspaceAgentMemberId !== 'string') {
      throw routeValidationFailed('workspaceAgentMemberId 必须是字符串')
    }
    if (body.fileIds !== undefined && (!Array.isArray(body.fileIds) || body.fileIds.some(id => typeof id !== 'string'))) {
      throw routeValidationFailed('fileIds 必须是文件标识数组')
    }
    if ((body.fileIds?.length ?? 0) > 5) throw routeValidationFailed('每次 Run 最多分析 5 个文件')
    const headerKey = request.headers['idempotency-key']
    const idempotencyKey = body.idempotencyKey ?? (Array.isArray(headerKey) ? headerKey[0] : headerKey)
    // 幂等键必须由客户端显式提供（body 或 Idempotency-Key 头）：缺省生成随机键会让
    // 网络重试/双击每次都创建新 Run，幂等保护形同虚设。
    if (idempotencyKey === undefined) {
      throw routeValidationFailed('必须提供 idempotencyKey 或 Idempotency-Key 请求头')
    }
    const run = await orchestration.startRun({
      userId,
      sessionId: context.params['sessionId'] ?? '',
      prompt: body.prompt,
      idempotencyKey,
      fileIds: body.fileIds ?? [],
      workspaceAgentMemberId: body.workspaceAgentMemberId,
      cumulativeBudget: parseTaskBudget(body.cumulativeBudget),
      authorizationContext: sessionAuthorizationContext(identity),
      mentionedUserIds: body.mentionedUserIds,
      replyToMessageId: body.replyToMessageId,
      clientTerminal: requestTerminal(request, identity),
    })
    if (!run) throw new Error('Run 创建失败')
    const task = await attachCurrentUserRole(
      authorization,
      await conversations.getTask(run.id, userId, { justAccepted: 'justAccepted' in run && run.justAccepted === true }),
      userId,
    )
    return httpResult(202, envelope('workbench', task, 'postgres'))
  })

  router.post(`${basePath}/runs/:runId/cancel`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const userId = identity.userId
    await orchestration.cancel(
      context.params['runId'] ?? '',
      userId,
      sessionAuthorizationContext(identity),
    )
    const task = await conversations.getTask(context.params['runId'] ?? '', userId)
    // 取消与重试同样返回完整正文，必须与详情/列表用同一团队读取口径，否则被移出
    // 成员可借这些接口读回回答内容（AC-09）。
    if (!task || (!(await authorizeTeamTaskRead(authorization, task, userId)))) {
      return httpResult(404, { error: { code: 'run_not_found', message: 'Run 不存在或不可访问' } })
    }
    return httpResult(202, envelope('workbench', await attachCurrentUserRole(authorization, task, userId), 'postgres'))
  })

  router.post(`${basePath}/runs/:runId/retry`, async (request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const userId = identity.userId
    // 跨成员重试创建属于当前操作者的新 Run（TW-10）：响应必须返回新 Run 的
    // 详情，而不是已结束的原 Run，否则前端拿不到本次执行的状态与归因。
    const retried = await orchestration.retry(
      context.params['runId'] ?? '',
      userId,
      sessionAuthorizationContext(identity),
      requestTerminal(request, identity),
    )
    const task = await conversations.getTask(retried?.id ?? context.params['runId'] ?? '', userId)
    if (!task || (!(await authorizeTeamTaskRead(authorization, task, userId)))) {
      return httpResult(404, { error: { code: 'run_not_found', message: 'Run 不存在或不可访问' } })
    }
    return httpResult(202, envelope('workbench', await attachCurrentUserRole(authorization, task, userId), 'postgres'))
  })

  router.get(`${basePath}/runs/:runId/events`, async (request, context, response) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const userId = identity.userId
    await authorization.authorizeWorkbench({ userId, ...sessionAuthorizationContext(identity) })
    const runId = context.params['runId'] ?? ''
    const task = await conversations.getTask(runId, userId)
    if (!task) return httpResult(404, { error: { code: 'run_not_found', message: 'Run 不存在或不可访问' } })
    // 团队空间运行启用逐批写出拦截（1A-T5）；个人/独立空间保持原路径（AC-23）。
    // 空间类型必须用不依赖调用者当前成员身份的解析器判定：被移出团队空间的用户仍是
    // 该 run 的 requested_by（getTask 只按 requested_by 判定），若用成员相关的
    // resolveWorkspaceType，他会解析出 null 并**降级到无拦截的个人路径**，建连与逐批
    // 检查全部失效。这里是 fail-closed：非成员一律 403，不降级。
    //
    // 3-T1：读轨用状态无关的 readableWorkspaceTypeOf，归档空间仍解析为 team 并走
    // `canReadWorkspaceObject`（现任成员可读，被移出成员拒绝）；执行轨（排队领取与
    // 执行前复核）仍用只认 active 的 workspaceTypeOf，见 run-orchestration-service。
    if (task.workspaceId) {
      const workspaceType = await authorization.readableWorkspaceTypeOf(task.workspaceId)
      if (workspaceType === 'team') {
        // 团队空间：建连与逐批写出都走同一读取门禁；非成员与已删除空间一律
        // fail-closed 403，不降级为无拦截的个人路径。归档空间的现任成员按
        // 「归档=只读保留」继续读取。显式包装为权限错误，避免依赖错误消息文本分类。
        if (!(await canReadWorkspaceObject(authorization, task.workspaceId, userId))) {
          throw routePermissionDenied('当前用户不能读取该团队空间运行')
        }
        await streamRunEvents(response, request.headers['last-event-id'], runId, runs, RUN_STREAM_FALLBACK_POLL_MS, 15_000, {
          workspaceId: task.workspaceId,
          userId,
          authorization,
        })
        return
      }
      // 空间不存在（类型解析为 null）：与详情、列表、文件、成果同一口径
      // fail-closed，不能当作「非团队」放行（1B-T4 / §6.5-3）。
      if (workspaceType === null) {
        throw routePermissionDenied('该工作空间不存在或已归档')
      }
      await streamRunEvents(response, request.headers['last-event-id'], runId, runs, RUN_STREAM_FALLBACK_POLL_MS, 15_000, undefined, async () => {
        // Do not reuse the role snapshot from the request that opened the stream.
        await authorization.authorizeWorkbench({ userId, workspaceId: task.workspaceId, allowArchived: true })
        return true
      })
      return
    }
    await streamRunEvents(response, request.headers['last-event-id'], runId, runs)
  })

  // TW-10 共享讨论实时更新：空间内任一会话的消息、@ 触发或 Run 状态变化都推
  // `session.updated`，会话被删除推 `session.archived`；打开的共享线程与历史
  // 列表据此即时刷新。建连门槛与 GET /workspaces/:id/sessions 同一读轨（仅团队
  // 空间、现任成员含归档只读）；流内逐批复权与 /runs/:id/events 一致，失权即断流。
  router.get(`${basePath}/workspaces/:workspaceId/session-events`, async (_request, context, response) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const userId = identity.userId
    const workspaceId = context.params['workspaceId'] ?? ''
    await authorization.authorizeWorkbench({ userId, ...sessionAuthorizationContext(identity) })
    const workspaceType = await authorization.readableWorkspaceTypeOf(workspaceId)
    if (workspaceType !== 'team') {
      throw workspaceAccessDenied()
    }
    await authorization.requireTeamRole(
      workspaceId,
      userId,
      allRoles,
      { purpose: 'read' },
    )
    // since：客户端「状态为最新」的水位线（二审残留——建流前已归档的会话
    // 不在 archived_since(流起点) 集合里，首拉列表到 SSE 建连之间的归档
    // 会静默漏掉）。客户端带上自己最后一次同步会话状态的时刻，服务端把
    // 该时刻起归档的会话在基线轮就推 session.archived。非法/未来时间忽略。
    const sinceRaw = context.url.searchParams.get('since')
    const sinceParsed = sinceRaw ? Date.parse(sinceRaw) : Number.NaN
    const clientSince = Number.isNaN(sinceParsed) || sinceParsed > Date.now() ? null : new Date(sinceParsed)
    await streamWorkspaceSessionEvents(response, workspaceId, sharedSessionActivitySource(conversations), WORKSPACE_SESSION_POLL_INTERVAL_MS, 15_000,
      { workspaceId, userId, authorization }, clientSince, autoReplies && (() => autoReplies.promptFor(workspaceId, userId)))
  })
}

function parseTaskBudget(value: unknown): TaskBudgetInput | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw routeValidationFailed('cumulativeBudget 必须是 JSON 对象')
  const record = value as Record<string, unknown>
  const allowed = new Set(['maxDurationMs', 'maxToolCalls', 'maxOutputBytes', 'maxTokens', 'maxCostAmount', 'costCurrency'])
  for (const key of Object.keys(record)) if (!allowed.has(key)) throw routeValidationFailed(`cumulativeBudget 不支持字段 ${key}`)
  for (const key of ['maxDurationMs', 'maxToolCalls', 'maxOutputBytes', 'maxTokens', 'maxCostAmount'] as const) {
    if (record[key] !== undefined && typeof record[key] !== 'number') throw routeValidationFailed(`cumulativeBudget.${key} 必须是数字`)
  }
  if (record['costCurrency'] !== undefined && typeof record['costCurrency'] !== 'string') {
    throw routeValidationFailed('cumulativeBudget.costCurrency 必须是字符串')
  }
  return record as TaskBudgetInput
}

/**
 * Team-run read gate shared by the REST detail and list routes (1A-T5 收权口径).
 * Uses the membership-independent workspaceTypeOf so a removed member cannot be
 * mistaken for a personal-space reader, and returns false instead of throwing so
 * callers can 404/omit. Personal and standalone runs are unaffected (AC-23).
 */
function parseSessionPageLimit(raw: string | null) {
  if (raw === null || raw === '') return undefined
  const limit = Number(raw)
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw routeValidationFailed('limit 必须为 1 到 100 之间的整数')
  return limit
}

/**
 * 团队运行/结果的读取门禁。口径与文件、成果读取共用
 * `canReadWorkspaceObject`（1B-T4 / §6.5-3「团队文件下载与结果读取采用相同
 * 授权边界」），避免两处各自实现后在归档、个人空间等边界上漂移。
 */
/**
 * Attach the caller's current workspace role to a Run detail (TW-10): lets the
 * client hide write affordances for viewers without a second request. null for
 * personal/standalone sessions and when no authorization service is wired.
 */
async function attachCurrentUserRole(
  authorization: PostgresAuthorizationService | undefined,
  task: TaskRun | null,
  userId: string,
): Promise<TaskRun | null> {
  if (!task || !authorization) return task
  const currentUserRole = await authorization.teamRoleOf(task.workspaceId, userId)
  return { ...task, currentUserRole }
}

/**
 * 任务列表的角色附带：同一空间往往有多个 Run，按 workspaceId 去重
 * teamRoleOf 的 Promise，避免列表退化成逐条成员查询（评审修复）。
 * 失权条目与详情同一口径直接不返回。
 */
async function attachListRoles(
  authorization: PostgresAuthorizationService,
  tasks: TaskRun[],
  userId: string,
): Promise<TaskRun[]> {
  if (tasks.length === 0) return []
  const teamWorkspaceIds = [...new Set(
    tasks
      .filter(task => task.workspaceType === 'team' && Boolean(task.workspaceId))
      .map(task => task.workspaceId),
  )]
  const teamRoles = teamWorkspaceIds.length > 0
    ? await authorization.resolveReadableTeamRoles(teamWorkspaceIds, userId)
    : new Map<string, TeamMemberRole>()
  const visible: TaskRun[] = []
  for (const task of tasks) {
    if (task.workspaceType === 'personal') {
      visible.push({ ...task, currentUserRole: null })
      continue
    }
    if (task.workspaceType === 'team' && task.workspaceId) {
      const role = teamRoles.get(task.workspaceId)
      if (role) visible.push({ ...task, currentUserRole: role })
    }
  }
  return visible
}

async function authorizeTeamTaskRead(
  authorization: PostgresAuthorizationService,
  task: { workspaceId: string },
  userId: string,
): Promise<boolean> {
  return canReadWorkspaceObject(authorization, task.workspaceId, userId)
}

/**
 * Team session start must go through the agent member association (TW-02
 * 单一会话绑定): the member's pinned version is used instead of the
 * platform's current active version. A team request without the association
 * — or one whose raw agentId resolves to a version different from the
 * member's pinned version — is rejected so the session can never silently
 * switch agent versions.
 */
async function resolveTeamSessionAgentVersion(
  agentMembers: PostgresWorkspaceAgentMemberService | undefined,
  agents: PostgresAgentService,
  body: { workspaceId?: string; agentId?: string; workspaceAgentMemberId?: string },
  userId: string,
  roleIds: string[],
) {
  if (!agentMembers || !body.workspaceId || !body.workspaceAgentMemberId) {
    throw invalidRequest('团队空间对话必须通过 Agent 成员关联发起')
  }
  const member = await agentMembers.requireAvailableAgentMemberVersion(
    body.workspaceId,
    body.workspaceAgentMemberId,
  )
  if (body.agentId !== undefined) {
    const rawVersionId = await agents.resolveWorkbenchAgentVersion(body.agentId, userId, roleIds)
    if (rawVersionId !== member.agentVersionId) {
      throw invalidRequest('团队空间对话必须通过 Agent 成员关联发起')
    }
  }
  return member.agentVersionId
}

export interface TeamStreamAccess {
  workspaceId: string
  userId: string
  authorization: {
    readableWorkspaceTypeOf(workspaceId: string | null | undefined): Promise<'personal' | 'team' | null>
    authorizeTeamReadAccess(workspaceId: string, userId: string, options: { allowArchived: boolean }): Promise<void>
  }
  /** Cache TTL override; defaults to the authorization service's TTL (≤ 10s). */
  ttlMs?: number
}

/**
 * 运行流的兜底轮询间隔：新事件与 Run 状态变更落库提交后由进程内信号立即唤醒
 * （run-event-notifier），这里只覆盖漏信号的写入路径（外部写库等），放宽至 5s。
 */
const RUN_STREAM_FALLBACK_POLL_MS = 5_000

/**
 * SSE delivery loop. The team branch (1A-T5) re-verifies the viewer's read
 * access before each batch write AND before the heartbeat: the authorization
 * cache is keyed by (workspace, team_auth_revision) with a short TTL, so a
 * revocation (revision bump) terminates the stream on the next poll and
 * undelivered content is dropped. The check runs immediately before the
 * write — content read while the check passed is in-flight by definition
 * (plan 6.5: 已经开始写出的内容无法回收); nothing after a failed check is
 * ever written. Personal streams supply the current-identity callback; team read semantics stay unchanged.
 */
export async function streamRunEvents(
  response: RunEventStreamResponse,
  lastEventHeader: string | string[] | undefined,
  runId: string,
  runs: Pick<RunRepository, 'readEventsAfterEvent' | 'getRun'> & Partial<Pick<RunRepository, 'readRunStreamBatch'>>,
  pollIntervalMs = RUN_STREAM_FALLBACK_POLL_MS,
  heartbeatIntervalMs = 15_000,
  teamAccess?: TeamStreamAccess,
  personalAccess?: () => Promise<boolean>,
) {
  response.writeHead(200, {
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Content-Type': 'text/event-stream; charset=utf-8',
    'X-Accel-Buffering': 'no',
  })
  response.flushHeaders()
  let cursor = Array.isArray(lastEventHeader) ? lastEventHeader[0] : lastEventHeader
  let closed = false
  const closeSignal = new AbortController()
  response.on('close', () => { closed = true; closeSignal.abort() })
  let emptyTerminalPolls = 0
  let heartbeatAt = Date.now()
  const canDeliver = async () => {
    try {
      if (personalAccess && !(await personalAccess())) return false
      return !teamAccess || await hasStreamAccess(teamAccess)
    } catch {
      return false
    }
  }

  // 读库前就挂上监听：读库到开始等待之间（中间还要查一次 Run）落库的事件不会漏掉唤醒。
  const waiter = armRunEventWaiter(runId, closeSignal.signal)
  try {
    while (!closed) {
      waiter.reset()
      const batch = runs.readRunStreamBatch
        ? await runs.readRunStreamBatch(tenantId, runId, cursor)
        : {
            events: await runs.readEventsAfterEvent(tenantId, runId, cursor),
            run: undefined,
          }
      const events = batch.events
      if (events.length > 0 && !(await canDeliver())) break
      for (const event of events) {
        cursor = event.id
        // 迟到事件（平台已结束的 Attempt 发来的终态等）只留在日志里，不推给页面。
        if (event.safeMetadata['late'] === true) continue
        response.write(`id: ${event.id}\n`)
        response.write(`event: ${event.eventType}\n`)
        response.write(`data: ${JSON.stringify({
          event_id: event.id,
          run_id: event.runId,
          attempt_id: event.attemptId,
          sequence: event.sequence,
          event_type: event.eventType,
          occurred_at: event.occurredAt,
          display_message: event.displayMessage,
          safe_metadata: event.safeMetadata,
          trace_id: event.traceId,
        })}\n\n`)
      }
      const run = batch.run !== undefined ? batch.run : await runs.getRun(tenantId, runId)
      // 没有 Attempt 就结束的 Run（发消息后在后台准备执行时失败或被停止，审核报告 2.4.4）没有任何运行事件
      // （run_events 以 Attempt 为外键）。补发一条不落库的终态事件，页面才会结束等待，而不是反复重连。
      if (run && !run.currentAttemptId && !cursor && events.length === 0 && (run.status === 'failed' || run.status === 'cancelled')) {
        if (!(await canDeliver())) break
        const failed = run.status === 'failed'
        response.write(`event: run.${run.status}\n`)
        response.write(`data: ${JSON.stringify({
          event_id: `event-undispatched-${run.id}`,
          run_id: run.id,
          attempt_id: null,
          sequence: 0,
          event_type: `run.${run.status}`,
          occurred_at: run.updatedAt,
          display_message: failed ? '执行没有开始：准备执行时出错，请重试' : '执行已停止',
          safe_metadata: { reason: 'undispatched' },
          trace_id: `trace-${run.id}`,
        })}\n\n`)
        break
      }
      if (run && ['succeeded', 'failed', 'cancelled'].includes(run.status) && events.length === 0) {
        emptyTerminalPolls += 1
        if (emptyTerminalPolls >= 2) break
      } else {
        emptyTerminalPolls = 0
      }
      if (Date.now() - heartbeatAt >= heartbeatIntervalMs) {
        // Check the interval first: the heartbeat authorization probe is the only
        // extra query here, so do not pay for it on every poll.
        if (!(await canDeliver())) break
        response.write(`: heartbeat ${Date.now()}\n\n`)
        heartbeatAt = Date.now()
      }
      // 新事件落库后立即被唤醒；pollIntervalMs 只是漏信号时的兜底轮询间隔。
      await waiter.wait(pollIntervalMs)
    }
  } finally {
    waiter.dispose()
  }
  if (!closed) response.end()
}

/**
 * Returns false (stream must terminate) when the viewer lost read access.
 * Any unexpected error also terminates the stream — fail closed.
 *
 * 走 `canReadWorkspaceObject`（读取轨）：读门禁按状态无关的空间类型解析，因此
 * **归档空间对现任成员仍交付**；收权（成员变更会提升 team_auth_revision）立即终止流。
 * `ttlMs` 由调用点透传，控制逐批完整复核的间隔。
 */
async function hasStreamAccess(teamAccess: TeamStreamAccess) {
  try {
    return await canReadWorkspaceObject(
      teamAccess.authorization,
      teamAccess.workspaceId,
      teamAccess.userId,
      { ttlMs: teamAccess.ttlMs },
    )
  } catch {
    return false
  }
}

interface WorkspaceSessionActivityRow {
  sessionId: string
  activityAt: Date
  /** 秒级 Unix 时间（含微数精度）；diff 键优先用它，避免 toISOString 毫秒截断把同毫秒两次变更合并成无事件。 */
  activityEpoch?: number
}

interface WorkspaceSessionActivityPage {
  /** 最近活跃会话（有界，详见仓储层 workspaceSessionActivitySessionLimit）。 */
  sessions: WorkspaceSessionActivityRow[]
  /**
   * 空间授权修订号（M-R4）：归档在同一事务里 bump，修订号变化是「归档已
   * 提交」的一致信号——不依赖任何时间戳比较。
   */
  revision?: number
}

interface WorkspaceSessionActivitySource {
  listWorkspaceSessionActivity(workspaceId: string): Promise<WorkspaceSessionActivityPage>
  /**
   * 自 since 起归档的会话 id（有界增量，评审中4）：按 last_active_at
   * 过滤，覆盖客户端水位线之后正常归档的会话。
   */
  listRecentlyArchivedSessionIds(workspaceId: string, since: Date): Promise<{ ids: string[]; truncated: boolean }>
  /**
   * 直接复核指定会话的当前归档状态（M-R4）：不依赖时间戳，覆盖「归档
   * 事务开始早、提交晚」导致 last_active_at 早于水位线的残余缝隙。
   */
  listArchivedSessionIdsAmong(workspaceId: string, sessionIds: string[]): Promise<string[]>
  /** 无时间过滤的有界归档集：仅在空间修订号变化（提交已发生）时回扫。 */
  listArchivedSessionIds(workspaceId: string): Promise<{ ids: string[]; truncated: boolean }>
}

/**
 * 空间会话活动流的兜底轮询间隔：进程内写入（新会话、归档、新消息、修订号变更）
 * 会经 `workspace-activity-notifier` 立即唤醒订阅者并失效共享快照，这里只做低频兜底。
 */
const WORKSPACE_SESSION_POLL_INTERVAL_MS = 10_000

/**
 * 同一空间的活动查询在多个 SSE 订阅者之间共享：1 秒窗口内复用快照、并发在途合并为一次；
 * 收到进程内活动通知时立即清除对应空间快照，确保毫秒级推送。
 */
const SESSION_ACTIVITY_SNAPSHOT_TTL_MS = 1_000
const sessionActivitySnapshots = new Map<string, {
  at: number
  rows?: WorkspaceSessionActivityPage
  pending?: Promise<WorkspaceSessionActivityPage>
}>()

onWorkspaceActivity((workspaceId) => {
  sessionActivitySnapshots.delete(workspaceId)
})

function sharedSessionActivitySource(conversations: WorkspaceSessionActivitySource): WorkspaceSessionActivitySource {
  return {
    async listWorkspaceSessionActivity(workspaceId: string) {
      const cached = sessionActivitySnapshots.get(workspaceId)
      if (cached?.rows && Date.now() - cached.at < SESSION_ACTIVITY_SNAPSHOT_TTL_MS) return cached.rows
      if (cached?.pending) return cached.pending
      const pending = conversations.listWorkspaceSessionActivity(workspaceId)
      sessionActivitySnapshots.set(workspaceId, { at: Date.now(), pending })
      try {
        const rows = await pending
        if (sessionActivitySnapshots.size > 512) {
          const cutoff = Date.now() - SESSION_ACTIVITY_SNAPSHOT_TTL_MS
          for (const [key, entry] of sessionActivitySnapshots) {
            if (entry.at < cutoff && !entry.pending) sessionActivitySnapshots.delete(key)
          }
        }
        sessionActivitySnapshots.set(workspaceId, { at: Date.now(), rows })
        return rows
      } catch (error) {
        sessionActivitySnapshots.delete(workspaceId)
        throw error
      }
    },
    // 归档相关查询按各订阅者自己的水位线/跟踪集合过滤，不进共享快照——
    // 不同订阅者的 since 与曾活跃集合不同，共享会互相误报。
    async listRecentlyArchivedSessionIds(workspaceId: string, since: Date) {
      return conversations.listRecentlyArchivedSessionIds(workspaceId, since)
    },
    async listArchivedSessionIdsAmong(workspaceId: string, sessionIds: string[]) {
      return conversations.listArchivedSessionIdsAmong(workspaceId, sessionIds)
    },
    async listArchivedSessionIds(workspaceId: string) {
      return conversations.listArchivedSessionIds(workspaceId)
    },
  }
}

function sessionActivityMarker(row: WorkspaceSessionActivityRow): number {
  // 统一秒级刻度：activityEpoch 来自 extract(epoch)，回退路径也必须换算成秒，
  // 否则同一 session 在两种来源间切换时永远不相等，会持续误报 session.updated。
  return row.activityEpoch ?? row.activityAt.getTime() / 1000
}

/**
 * Workspace session-activity SSE (TW-10). Each poll diffs the per-session
 * activity marker (message writes via last_active_at, Run lifecycle via
 * max(runs.updated_at)) and pushes `session.updated` for changed sessions and
 * `session.archived` for sessions that left the active set. The first poll
 * only establishes the baseline — the client already holds current state.
 * Read access is re-verified before every emitted batch and heartbeat, the
 * same revocation contract as streamRunEvents (1A-T5).
 */
export async function streamWorkspaceSessionEvents(
  response: RunEventStreamResponse,
  workspaceId: string,
  conversations: WorkspaceSessionActivitySource,
  pollIntervalMs = WORKSPACE_SESSION_POLL_INTERVAL_MS,
  heartbeatIntervalMs = 15_000,
  teamAccess?: TeamStreamAccess,
  /**
   * 客户端「状态为最新」的水位线（二审残留）：客户端首拉列表到本流建立
   * 之间归档的会话，既不在活跃集也不在 archived_since(流起点) 集合——
   * 不带水位线时无从得知。带水位线时归档增量从该时刻起算，基线轮即可补推。
   */
  clientSince?: Date | null,
  /** GC-S5：本人的自动回复提示；连接后推一次，之后变化时再推，只有提问者自己收到。 */
  readAutoReplyPrompt?: () => Promise<AutoReplyPrompt | null>,
) {
  response.writeHead(200, {
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Content-Type': 'text/event-stream; charset=utf-8',
    'X-Accel-Buffering': 'no',
  })
  response.flushHeaders()
  let closed = false
  const closeSignal = new AbortController()
  response.on('close', () => { closed = true; closeSignal.abort() })
  let heartbeatAt = Date.now()
  const archivedSince = clientSince ?? new Date()
  let snapshot: Map<string, number> | null = null
  let lastRevision: number | null = null
  let lastResyncSignature: string | null = null
  let lastArchiveScanAt = 0
  let wokenBySignal = true
  let autoReplyPrompt: string | undefined
  /**
   * 归档跟踪（评审中4 + M-R4），三路互补、各有上界：
   * 1. everSeenActive：本流曾观测为活跃的会话（上限 TRACKED_CAP，超出
   *    淘汰最早插入项）。从活跃集消失的成员直接复核当前 status——不看
   *    时间戳，「归档事务开始早、提交晚」导致 last_active_at 早于水位线
   *    的缝隙由此关闭。
   * 2. clientSince 水印：客户端声明「状态为最新」的时刻起归档的会话——
   *    覆盖从未进入活跃窗口、但客户端可能持有的旧会话。
   * 3. 修订号补扫：team_auth_revision 变化（归档与成员变更在同一事务
   *    提交）时做一次无时间过滤的有界回扫，兜住前两条都漏的边角。
   */
  const TRACKED_CAP = 4000
  const everSeenActive = new Set<string>()
  const notifiedArchived = new Set<string>()
  /** 返回是否发生了容量淘汰——淘汰即丢失跟踪精度，必须向客户端发 resync。 */
  const rememberActive = (ids: Iterable<string>) => {
    let evicted = false
    for (const id of ids) {
      everSeenActive.delete(id)
      everSeenActive.add(id)
    }
    while (everSeenActive.size > TRACKED_CAP) {
      const oldest = everSeenActive.values().next().value
      if (oldest === undefined) break
      everSeenActive.delete(oldest)
      evicted = true
    }
    while (notifiedArchived.size > TRACKED_CAP * 2) {
      const oldest = notifiedArchived.values().next().value
      if (oldest === undefined) break
      notifiedArchived.delete(oldest)
      evicted = true
    }
    return evicted
  }
  const canDeliver = async () => {
    try {
      return !teamAccess || await hasStreamAccess(teamAccess)
    } catch {
      return false
    }
  }
  const emitResync = (reason: string) => {
    response.write('event: session.resync\n')
    response.write(`data: ${JSON.stringify({ reason })}\n\n`)
  }

  const waiter = armWorkspaceActivityWaiter(workspaceId, closeSignal.signal)
  try {
    while (!closed) {
      waiter.reset()
      const page = await conversations.listWorkspaceSessionActivity(workspaceId)
      const current = new Map(page.sessions.map(row => [row.sessionId, sessionActivityMarker(row)]))
      const gone = [...everSeenActive].filter(id => !current.has(id))
      const evicted = rememberActive(current.keys())
      const seenArchived = gone.length > 0
        ? await conversations.listArchivedSessionIdsAmong(workspaceId, gone)
        : []
      const revisionChanged = lastRevision !== null && page.revision !== undefined && page.revision !== lastRevision
      const now = Date.now()
      const shouldScanWatermark = clientSince != null && (
        snapshot === null
        || wokenBySignal
        || revisionChanged
        || now - lastArchiveScanAt >= pollIntervalMs
      )
      const watermarkArchived = shouldScanWatermark
        ? await conversations.listRecentlyArchivedSessionIds(workspaceId, archivedSince)
        : { ids: [], truncated: false }
      if (shouldScanWatermark) lastArchiveScanAt = now
      const sweptArchived = revisionChanged && clientSince != null
        ? await conversations.listArchivedSessionIds(workspaceId)
        : { ids: [], truncated: false }
      lastRevision = page.revision ?? lastRevision
      const removed = [...new Set([...seenArchived, ...watermarkArchived.ids, ...sweptArchived.ids])]
        .filter(id => !notifiedArchived.has(id))
      // 截断/淘汰恢复协议（四审）：归档查询超限或跟踪集合淘汰后，逐 id 事件
      // 不再构成完整性依据——发明确的 session.resync 要求客户端整体重取，
      // 已知 id 仍作为加速提示先行推送。
      // 恢复代际签名去重（五审）：持续截断下同一修订号的恢复状态只通知一次；
      // 修订号变化（新归档已提交）或原因切换仍再次触发——不按 reason 永久去重，
      // 也不前移 since 水位线（那会重新引入事务时间洞）。
      const resyncReason = watermarkArchived.truncated || sweptArchived.truncated
        ? 'truncated'
        : evicted ? 'tracking' : null
      const resyncSignature = resyncReason ? `${resyncReason}:${page.revision ?? 'na'}` : null
      const emitResyncNow = resyncSignature !== null && resyncSignature !== lastResyncSignature
      if (snapshot !== null) {
        const baseline = snapshot
        const changed = page.sessions.filter(row => baseline.get(row.sessionId) !== sessionActivityMarker(row))
        if ((changed.length > 0 || removed.length > 0 || emitResyncNow) && !(await canDeliver())) break
        for (const row of changed) {
          response.write('event: session.updated\n')
          response.write(`data: ${JSON.stringify({
            session_id: row.sessionId,
            activity_at: row.activityAt.toISOString(),
          })}\n\n`)
        }
        for (const sessionId of removed) {
          notifiedArchived.add(sessionId)
          response.write('event: session.archived\n')
          response.write(`data: ${JSON.stringify({ session_id: sessionId })}\n\n`)
        }
        if (emitResyncNow && resyncReason) {
          emitResync(resyncReason)
          lastResyncSignature = resyncSignature
        }
      } else {
        // 基线轮：补推客户端水位线之后（或曾活跃集合中刚消失就归档）的会话。
        // session.updated 仍不补（客户端自身快照即为基线）。
        if (!(await canDeliver())) break
        for (const sessionId of removed) {
          notifiedArchived.add(sessionId)
          response.write('event: session.archived\n')
          response.write(`data: ${JSON.stringify({ session_id: sessionId })}\n\n`)
        }
        // 基线握手（四审）：onopen 只代表 HTTP 头已发，不代表服务端已建立
        // 基线。首份快照落库后显式通知客户端作废在途读取并重取——「首拉返回
        // active、归档先于基线提交」的窗口由水位线补推 + 本次重取双重兜住。
        emitResync('baseline')
        if (emitResyncNow && resyncReason) {
          emitResync(resyncReason)
          lastResyncSignature = resyncSignature
        }
      }
      snapshot = current
      if (readAutoReplyPrompt) {
        const prompt = JSON.stringify({ prompt: await readAutoReplyPrompt() })
        if (prompt !== autoReplyPrompt) {
          if (!(await canDeliver())) break
          response.write('event: auto_reply.prompt\n')
          response.write(`data: ${prompt}\n\n`)
          autoReplyPrompt = prompt
        }
      }
      if (Date.now() - heartbeatAt >= heartbeatIntervalMs) {
        // Same contract as streamRunEvents: the heartbeat authorization probe is
        // the only extra query, so check the interval before paying for it.
        if (!(await canDeliver())) break
        response.write(`: heartbeat ${Date.now()}\n\n`)
        heartbeatAt = Date.now()
      }
      wokenBySignal = await waiter.wait(pollIntervalMs)
    }
  } finally {
    waiter.dispose()
  }
  if (!closed) response.end()
}

/** GC-S5：提问者自己的自动回复提示。 */
interface AutoReplyPromptSource {
  promptFor(workspaceId: string, userId: string): Promise<AutoReplyPrompt | null>
}

interface RunEventStreamResponse {
  writeHead(statusCode: number, headers: Record<string, string>): unknown
  flushHeaders(): void
  write(chunk: string): boolean
  end(): unknown
  on(event: 'close', listener: () => void): unknown
}
