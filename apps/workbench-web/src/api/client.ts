import { ApiError, createApiClient, redirectToLogin, searchParams, uploadTimeoutMs, type ApiErrorPayload } from '@dsh-work/ui-core'
import { handOffAuthExpired } from '../container/android'
import type {
  NewSpaceDisclosureImpact,
  PersonalFile,
  PersonalFileQuery,
  SkillDraft,
  UserSessionSummary,
  UserSessionQuery,
  AgentCandidatePage,
  AgentMemberPatchAction,
  Artifact,
  ArtifactTextPreview,
  Automation,
  AgentRoutineResult,
  AutomationExecution,
  AutomationInputTemplate,
  AutomationSchedule,
  MemberCandidatePage,
  SessionThread,
  TaskRun,
  AgentConversation,
  ConversationLocation,
  ConversationTarget,
  GroupQuestion,
  GroupRecommendation,
  UserNotification,
  GroupAutoReplyMode,
  GroupAutoReplySettings,
  WorkspaceTimelinePage,
  WorkbenchAgent,
  WorkbenchSession,
  WorkbenchSkill,
  Workspace,
  WorkspaceActivityPage,
  WorkspaceActivityQuery,
  WorkspaceAgentMember,
  MemberDisclosureImpact,
  ProjectBrief,
  ProjectTask,
  ProjectTaskEvent,
  ProjectTaskInput,
  ProjectTaskPage,
  QuestionResponse,
  WorkspaceFile,
  WorkspaceFileVersionPage,
  WorkspaceLifecycleResult,
  WorkspaceMember,
  WorkspaceMemberDirectory,
  WorkspaceNotificationState,
  WorkspaceNotificationView,
  WorkspaceSessionPage,
  WorkspaceSessionQuery,
  WorkspaceStatusFilter,
  WorkspaceUpdateInput,
  WorkspaceUsage,
  WorkspaceUsageQuery,
  UploadedWorkspaceFileVersion,
  DingTalkSelfBinding,
  McpAuthorizationFailure,
  McpAuthorizationOutcome,
  McpOAuthCallbackParameters,
  McpUserConnection,
  AppShortcutItem,
} from '../types/domain'
import type {
  KnowledgeBase,
  KnowledgeBaseCreateInput,
  KnowledgeBaseMoveInput,
  KnowledgeDeleteResult,
  KnowledgeDepartmentOption,
  KnowledgeDocument,
  KnowledgeDocumentPage,
  KnowledgeStatus,
  SessionKnowledgeBase,
  WorkspaceKnowledgeBases,
  WorkspaceKnowledgeCandidate,
} from '../types/knowledge'
import { SESSION_UPLOAD_CONCURRENCY } from '../utils/attachment-upload'

export const baseUrl = import.meta.env.VITE_WORKBENCH_API_BASE_URL ?? '/api/workbench/v1'

export class WorkbenchApiError extends ApiError {
  constructor(payload: ApiErrorPayload, status: number, fallback: string) {
    super(payload, status, fallback, '请稍后重试；若问题持续，请联系管理员。')
    this.name = 'WorkbenchApiError'
  }
}

const { request, requestBlob: requestFile } = createApiClient({
  baseUrl,
  failureMessage: status => `员工工作台接口请求失败（${status}）`,
  createError: (payload, status, fallback) => new WorkbenchApiError(payload, status, fallback),
  onUnauthorized: () => {
    // Android App 内由原生回到登录页（移动端方案 M0），WebView 不进入网页登录。
    if (typeof window !== 'undefined' && handOffAuthExpired()) return
    redirectToLogin('workbench')
  },
})

const requestBlob = (path: string) => requestFile(path, status => `文件下载失败（${status}）`)

export const workbenchApi = {
  /** 语音输入能力（语音输入方案 3.1）：不含服务商、地址或密钥。 */
  getSpeechConfig: () => request<{ enabled: boolean; maxDurationSeconds: number; sampleRate: number }>('/speech/config'),
  getContentPolicy: () => request<{ version: string; physicalDeletion: false; retentionDays: null; notice: string }>('/content-policy'),
  listPersonalFiles: (query: PersonalFileQuery = {}) => {
    const params = searchParams(query)
    return request<{ items: PersonalFile[]; nextCursor: string | null }>(`/files?${params}`)
  },
  removePersonalFile: (id: string) => request<{ id: string; removed: true }>(`/files/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  downloadPersonalFile: (id: string) => requestBlob(`/files/${encodeURIComponent(id)}/download`),
  uploadPersonalFile: (file: File) => request<WorkspaceFile>('/files', { method: 'POST', headers: {
    'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name),
  }, body: file, timeoutMs: uploadTimeoutMs(file) }),

  listSessions: (query: UserSessionQuery = {}) => {
    const params = searchParams(query)
    return request<{ items: UserSessionSummary[]; nextCursor: string | null }>(`/sessions?${params}`)
  },

  getSession: () => request<WorkbenchSession>('/session'),
  // 用户中心 › 钉钉（钉钉接入 DT-S1）：查看与解除本人的钉钉绑定。
  getDingTalkBinding: () => request<DingTalkSelfBinding>('/me/dingtalk-binding'),
  unbindDingTalk: () => request<DingTalkSelfBinding>('/me/dingtalk-binding', { method: 'DELETE' }),
  // 用户中心 › 已连接的应用（UA-S1c）：查看、授权（含更换 Token）与断开；都返回最新列表。
  listMcpConnections: () => request<McpUserConnection[]>('/me/mcp-connections'),
  saveMcpConnection: (connectorId: string, token: string) =>
    request<McpUserConnection[]>(`/me/mcp-connections/${encodeURIComponent(connectorId)}`, { method: 'PUT', body: JSON.stringify({ token }) }),
  // 员工 OAuth（UA-S2b）：原页面创建授权请求并查询结果，新标签页发起与回调。
  createMcpAuthorization: (connectorId: string) =>
    request<{ id: string; startUrl: string }>(`/me/mcp-connections/${encodeURIComponent(connectorId)}/authorizations`, { method: 'POST' }),
  getMcpAuthorization: (id: string) =>
    request<{ status: 'pending' | 'authorized' | McpAuthorizationFailure }>(`/me/mcp-authorizations/${encodeURIComponent(id)}`),
  startMcpAuthorization: (id: string) =>
    request<McpAuthorizationOutcome>(`/me/mcp-authorizations/${encodeURIComponent(id)}/start`, { method: 'POST' }),
  completeMcpAuthorization: (parameters: McpOAuthCallbackParameters) =>
    request<McpAuthorizationOutcome>('/me/mcp-authorizations/callback', { method: 'POST', body: JSON.stringify(parameters) }),
  disconnectMcpConnection: (connectorId: string) =>
    request<McpUserConnection[]>(`/me/mcp-connections/${encodeURIComponent(connectorId)}`, { method: 'DELETE' }),
  listConversationTargets: (query: { query?: string; cursor?: string; limit?: number } = {}) => {
    const params = searchParams(query)
    return request<{ items: ConversationTarget[]; nextCursor: string | null }>(`/me/conversation-targets?${params}`)
  },
  getAgentConversation: (agentId: string, cursor?: string) =>
    request<AgentConversation>(
      `/me/conversation-targets/agent/${encodeURIComponent(agentId)}/sessions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
    ),
  getWorkspaceTimeline: (workspaceId: string, before?: string) =>
    request<WorkspaceTimelinePage>(
      `/workspaces/${encodeURIComponent(workspaceId)}/timeline${before ? `?before=${encodeURIComponent(before)}` : ''}`,
    ),
  /** GC-S3：回答群里 Agent 的提问；已被别人回答时 `accepted` 为 false，`question` 里是那份回答。 */
  answerAgentQuestion: (workspaceId: string, questionId: string, responses: QuestionResponse[], mentionedUserIds: string[] = []) =>
    request<{ accepted: boolean; question: GroupQuestion }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/agent-questions/${encodeURIComponent(questionId)}/answer`,
      { method: 'POST', body: JSON.stringify({ responses, ...(mentionedUserIds.length ? { mentionedUserIds } : {}) }) },
    ),
  /** GC-S4：把原问题交给群里被推荐的 Agent；先前已经交出时 `accepted` 为 false，`recommendations` 里是现在的样子。 */
  handOffRecommendation: (workspaceId: string, recommendationId: string) =>
    request<{ accepted: boolean; recommendations: GroupRecommendation[] }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/agent-recommendations/${encodeURIComponent(recommendationId)}/handoff`,
      { method: 'POST' },
    ),
  /** GC-S5：群助手自动回复的设置，创建人可改。 */
  getGroupAutoReply: (workspaceId: string) =>
    request<GroupAutoReplySettings>(`/workspaces/${encodeURIComponent(workspaceId)}/auto-reply`),
  updateGroupAutoReply: (workspaceId: string, change: { mode?: GroupAutoReplyMode; helperUserId?: string }) =>
    request<GroupAutoReplySettings>(`/workspaces/${encodeURIComponent(workspaceId)}/auto-reply`, { method: 'PUT', body: JSON.stringify(change) }),
  /** GC-S5：群助手答不上时，提问者请同事协助。 */
  askAutoReplyHelper: (workspaceId: string, autoReplyId: string) =>
    request<{ asked: true }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/auto-replies/${encodeURIComponent(autoReplyId)}/ask-helper`, { method: 'POST' },
    ),
  /** S5e：本人在对话对象上的已读位置前进到 upTo（缺省为当前时间），只进不退。 */
  markConversationTargetRead: (type: 'agent' | 'group', id: string, upTo?: string) =>
    request<{ type: 'agent' | 'group'; id: string; lastReadAt: string }>(
      `/me/conversation-targets/${type}/${encodeURIComponent(id)}/read`,
      { method: 'POST', body: JSON.stringify(upTo ? { upTo } : {}) },
    ),
  /** D38：把本人在该空间（或其中一个讨论）的 @ 提醒标为已读。 */
  markMentionsRead: (workspaceId: string, sessionId?: string) =>
    request<{ workspaceId: string; sessionId: string | null; read: number }>('/me/mentions/read', {
      method: 'POST',
      body: JSON.stringify({ workspaceId, ...(sessionId ? { sessionId } : {}) }),
    }),
  /** 站内通知（方案 NC-S1）：本人的通知分页，`status=unread` 只含计入未读的通知。 */
  listNotifications: (query: { status?: 'all' | 'unread'; cursor?: string; limit?: number } = {}) => {
    const params = searchParams(query)
    return request<{ items: UserNotification[]; nextCursor: string | null; retentionDays: number }>(`/me/notifications?${params}`)
  },
  getNotificationUnreadCount: () => request<{ unread: number }>('/me/notifications/unread-count'),
  markNotificationRead: (notificationId: string) =>
    request<{ id: string; read: true }>(`/me/notifications/${encodeURIComponent(notificationId)}/read`, { method: 'POST' }),
  markAllNotificationsRead: () => request<{ read: number }>('/me/notifications/read-all', { method: 'POST' }),
  resolveConversation: (conversationId: string) =>
    request<ConversationLocation>(`/me/conversation-targets/resolve?conversation=${encodeURIComponent(conversationId)}`),
  getTasks: () => request<TaskRun[]>('/tasks'),
  getAgents: () => request<WorkbenchAgent[]>('/agents'),
  getSkills: () => request<WorkbenchSkill[]>('/skills'),
  getSkillCategories: () => request<{ categories: string[] }>('/skill-categories'),
  submitSkillDraft: (submissionId: string, versionId: string) =>
    request<SkillDraft>(`/skill-submissions/${encodeURIComponent(submissionId)}/submit`, { method: 'POST', body: JSON.stringify({ versionId }) }),
  withdrawSkillDraft: (submissionId: string) =>
    request<SkillDraft>(`/skill-submissions/${encodeURIComponent(submissionId)}/withdraw`, { method: 'POST' }),
  getSkillDraftFile: (submissionId: string, versionId: string, path = 'SKILL.md') =>
    request<{ path: string; size: number; content: string }>(
      `/skill-submissions/${encodeURIComponent(submissionId)}/versions/${encodeURIComponent(versionId)}/file?path=${encodeURIComponent(path)}`,
    ),
  getRun: (runId: string) => request<TaskRun>(`/runs/${encodeURIComponent(runId)}`),
  createSession: (input: { title: string; workspaceId?: string; agentId?: string; skillId?: string; workspaceAgentMemberId?: string }) =>
    // TW-10：团队讨论会话可为 null（首次 @Agent 前不绑定 Agent）。
    request<{ id: string; workspaceId: string; agentVersionId: string | null; title: string; createdAt: string }>('/sessions', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  deleteSession: (sessionId: string) => request<{ sessionId: string; title: string; archived: true }>(
    `/sessions/${encodeURIComponent(sessionId)}`,
    { method: 'DELETE' },
  ),
  /** 对话删除：删除个人对话中的一轮（该消息所在 Run 的提问与回答）；一轮不剩时对话随之移除。 */
  removeConversationRound: (sessionId: string, messageId: string) =>
    request<{ sessionId: string; runId: string | null; removedMessageIds: string[]; title: string; sessionArchived: boolean }>(
      `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}`,
      { method: 'DELETE' },
    ),
  /** 对话删除：删除本人与这位 AI 同事的全部对话。 */
  removeAgentConversations: (agentId: string) =>
    request<{ agentId: string; archivedCount: number }>(
      `/me/conversation-targets/agent/${encodeURIComponent(agentId)}/sessions`,
      { method: 'DELETE' },
    ),
  /** 对话删除：群组从本人对话列表移除（hidden=true）或回到列表（hidden=false）。 */
  setGroupHidden: (workspaceId: string, hidden: boolean) =>
    request<{ workspaceId: string; hidden: boolean }>(
      `/me/conversation-targets/group/${encodeURIComponent(workspaceId)}/hide`,
      { method: hidden ? 'POST' : 'DELETE' },
    ),
  /** TW-10：团队会话共享线程（全员可读的消息流 + Run 列表 + 归因）。before 取更早一页。 */
  getSessionThread: (sessionId: string, before?: string) =>
    request<SessionThread>(`/sessions/${encodeURIComponent(sessionId)}${before ? `?before=${encodeURIComponent(before)}` : ''}`),
  /** TW-10：不产生 Run 的讨论消息（仅团队空间会话）。幂等键由调用方提供。 */
  postSessionMessage: (sessionId: string, content: string, idempotencyKey: string, mentionedUserIds: string[] = [], replyToMessageId?: string) =>
    request<{ messageId: string; sessionId: string }>(`/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content, idempotencyKey, ...(mentionedUserIds.length ? { mentionedUserIds } : {}), ...(replyToMessageId ? { replyToMessageId } : {}) }),
    }),
  /**
   * 在会话中发起一次执行。团队会话按消息绑定 Agent 成员（@ 触发），传
   * `workspaceAgentMemberId`；个人会话沿用会话绑定版本，忽略该字段。
   */
  startRun: (sessionId: string, input: {
    prompt: string
    idempotencyKey: string
    fileIds?: string[]
    workspaceAgentMemberId?: string
    /** D38：同一条消息同时 @ 的同事，只登记站内提醒。 */
    mentionedUserIds?: string[]
    /** GC-S2：回复的群聊消息。 */
    replyToMessageId?: string
  }) =>
    request<TaskRun>(`/sessions/${encodeURIComponent(sessionId)}/runs`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  cancelRun: (runId: string) => request<TaskRun>(`/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }),
  retryRun: (runId: string) => request<TaskRun>(`/runs/${encodeURIComponent(runId)}/retry`, { method: 'POST' }),
  runEventsUrl: (runId: string) => `${baseUrl}/runs/${encodeURIComponent(runId)}/events`,
  /**
   * TW-10 空间会话活动流（SSE）：空间内会话的消息、@ 触发与 Run 状态变化推
   * `session.updated`，会话删除推 `session.archived`。仅团队空间可订阅。
   */
  workspaceSessionEventsUrl: (workspaceId: string, since?: string) =>
    `${baseUrl}/workspaces/${encodeURIComponent(workspaceId)}/session-events${since ? `?since=${encodeURIComponent(since)}` : ''}`,
  /**
   * 空间列表（3-T2/3-T3）。`status` 由服务端按可见范围过滤：`all`（默认，与不带
   * 参数等价）返回个人空间与全部有权团队空间；`archived` 只返回仍是现任成员的
   * 已归档团队空间，个人空间不出现（design §2.1，AC-23）。
   */
  getWorkspaces: (status: WorkspaceStatusFilter = 'all') => request<Workspace[]>(
    status === 'all' ? '/workspaces' : `/workspaces?status=${status}`,
    { method: 'GET' },
  ),
  /** 新建项目空间（群组）：agentIds 为创建时加入的 Agent 成员，至少一个（功能规则 3.3、方案 12.8）。 */
  createWorkspace: (input: { name: string; description: string; agentIds: string[]; memberUserIds?: string[]; autoReply?: boolean }) => request<Workspace>('/workspaces', {
    method: 'POST',
    body: JSON.stringify(input),
  }),
  /** 新建项目空间（群组）前预览：加入所选同事后，所选 Agent 会失去哪些可交付数据范围（只读）。 */
  previewNewSpaceDisclosureImpact: (input: { agentIds: string[]; memberUserIds: string[] }) =>
    request<NewSpaceDisclosureImpact[]>('/workspaces/disclosure-impact', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  /** 新建项目空间（群组）时可一并加入的同事（不含本人）。 */
  listNewSpaceMemberCandidates: (input: { query?: string; cursor?: string; limit?: number } = {}) => {
    const search = new URLSearchParams()
    if (input.query) search.set('query', input.query)
    if (input.cursor) search.set('cursor', input.cursor)
    if (input.limit !== undefined) search.set('limit', String(input.limit))
    const suffix = search.size > 0 ? `?${search.toString()}` : ''
    return request<MemberCandidatePage>(`/member-candidates${suffix}`, { method: 'GET' })
  },
  /** 团队空间名称/说明保存（成员都可改；说明传 `null` 显式清空）。 */
  updateWorkspace: (workspaceId: string, input: WorkspaceUpdateInput) =>
    request<Workspace>(`/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  /** 归档团队空间（仅创建人）；有排队/运行中 Run 时服务端返回 409 state_conflict。 */
  archiveWorkspace: (workspaceId: string) =>
    request<WorkspaceLifecycleResult>(`/workspaces/${encodeURIComponent(workspaceId)}/archive`, {
      method: 'POST',
    }),
  /** 恢复已归档团队空间（仅创建人）。 */
  restoreWorkspace: (workspaceId: string) =>
    request<WorkspaceLifecycleResult>(`/workspaces/${encodeURIComponent(workspaceId)}/restore`, {
      method: 'POST',
    }),
  uploadWorkspaceFile: async (workspaceId: string, file: File) => request<Workspace['files'][number]>(
    `/workspaces/${encodeURIComponent(workspaceId)}/files`,
    {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name),
      },
      body: file, timeoutMs: uploadTimeoutMs(file),
    },
  ),
  uploadSessionFile: async (sessionId: string, file: File) => request<WorkspaceFile>(
    `/sessions/${encodeURIComponent(sessionId)}/files`,
    {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name),
      },
      body: file, timeoutMs: uploadTimeoutMs(file, SESSION_UPLOAD_CONCURRENCY),
    },
  ),
  deleteSessionFile: (sessionId: string, fileId: string) =>
    request<{ id: string; removed: boolean }>(
      `/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileId)}`,
      { method: 'DELETE' },
    ),
  /**
   * 逻辑文件的全部版本（TW-07 / 3-T9，读取轨：归档空间的现任成员仍可查看）。
   * 服务端按版本号倒序返回**含失败版本**的全部版本；`current` 与 `canDownload`
   * 均由服务端判定，前端不自行推断。只在团队分支调用（个人空间服务端返回 422）。
   */
  listWorkspaceFileVersions: (workspaceId: string, logicalFileId: string) =>
    request<WorkspaceFileVersionPage>(
      `/workspaces/${encodeURIComponent(workspaceId)}/files/${encodeURIComponent(logicalFileId)}/versions`,
      { method: 'GET' },
    ),
  /**
   * 在既有逻辑文件下上传新版本（TW-07 / 3-T9，执行轨：归档空间与非成员服务端返回
   * 403）。文件名走 `X-File-Name`（必须 `encodeURIComponent`），更新说明走可选的
   * `X-File-Note`（≤500；留空则不发送该头部，服务端存 `null`）。
   */
  uploadWorkspaceFileVersion: (workspaceId: string, logicalFileId: string, file: File, note?: string) => {
    const trimmedNote = clampFileNote(note)
    return request<UploadedWorkspaceFileVersion>(
      `/workspaces/${encodeURIComponent(workspaceId)}/files/${encodeURIComponent(logicalFileId)}/versions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          'X-File-Name': encodeURIComponent(file.name),
          ...(trimmedNote ? { 'X-File-Note': encodeURIComponent(trimmedNote) } : {}),
        },
        body: file, timeoutMs: uploadTimeoutMs(file),
      },
    )
  },
  /** 指定版本的历史下载（读取轨）；服务端在不可下载时拒绝。 */
  downloadWorkspaceFileVersion: (workspaceId: string, logicalFileId: string, versionNo: number) => requestBlob(
    `/workspaces/${encodeURIComponent(workspaceId)}/files/${encodeURIComponent(logicalFileId)}/versions/${versionNo}/download`,
  ),
  getArtifacts: () => request<Artifact[]>('/artifacts'),
  downloadArtifact: (artifactId: string, version: number) => requestBlob(
    `/artifacts/${encodeURIComponent(artifactId)}/versions/${version}/download`,
  ),
  /** 执行隔离 2b-5：Office/PDF 成果版本的解析文本预览；权限与下载相同。 */
  getArtifactText: (artifactId: string, version: number) => request<ArtifactTextPreview>(
    `/artifacts/${encodeURIComponent(artifactId)}/versions/${version}/text`,
  ),
  listMemberCandidates: (workspaceId: string, input: { query?: string; cursor?: string; limit?: number } = {}) => {
    const search = new URLSearchParams()
    if (input.query) search.set('query', input.query)
    if (input.cursor) search.set('cursor', input.cursor)
    if (input.limit !== undefined) search.set('limit', String(input.limit))
    const suffix = search.size > 0 ? `?${search.toString()}` : ''
    return request<MemberCandidatePage>(
      `/workspaces/${encodeURIComponent(workspaceId)}/member-candidates${suffix}`,
      { method: 'GET' },
    )
  },
  listWorkspaceMembers: (workspaceId: string) =>
    request<WorkspaceMemberDirectory>(`/workspaces/${encodeURIComponent(workspaceId)}/members`, {
      method: 'GET',
    }),
  /**
   * 团队历史会话分页（1B-T1）。只在团队分支调用：服务端对个人空间返回 422，
   * 对非成员返回 403（AC-23）。
   *
   * 服务端固定返回本人历史列表（TW-03 的 1B 口径）。
   * 依赖服务端默认值，`team` 只用于「本人无会话」时的一次性空间探测。
   */
  listWorkspaceSessions: (workspaceId: string, input: WorkspaceSessionQuery = {}) => {
    const search = new URLSearchParams()
    if (input.query) search.set('query', input.query)
    if (input.cursor) search.set('cursor', input.cursor)
    if (input.limit !== undefined) search.set('limit', String(input.limit))
    const suffix = search.size > 0 ? `?${search.toString()}` : ''
    return request<WorkspaceSessionPage>(
      `/workspaces/${encodeURIComponent(workspaceId)}/sessions${suffix}`,
      { method: 'GET' },
    )
  },
  addWorkspaceMember: (workspaceId: string, input: { userId: string; role?: 'member' }) =>
    request<WorkspaceMember>(`/workspaces/${encodeURIComponent(workspaceId)}/members`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  removeWorkspaceMember: (workspaceId: string, userId: string) =>
    request<{ userId: string; removed: true }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
      { method: 'DELETE' },
    ),
  exitWorkspace: (workspaceId: string) =>
    request<{ workspaceId: string; exited: true }>(`/workspaces/${encodeURIComponent(workspaceId)}/exit`, {
      method: 'POST',
    }),
  transferWorkspaceOwner: (workspaceId: string, input: { toUserId: string }) =>
    request<{ workspaceId: string; previousOwnerId: string; newOwnerId: string }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/owner-transfer`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    ),
  listWorkspaceAgentCandidates: (workspaceId: string, input: { query?: string; cursor?: string; limit?: number } = {}) => {
    const search = new URLSearchParams()
    if (input.query) search.set('query', input.query)
    if (input.cursor) search.set('cursor', input.cursor)
    if (input.limit !== undefined) search.set('limit', String(input.limit))
    const suffix = search.size > 0 ? `?${search.toString()}` : ''
    return request<AgentCandidatePage>(
      `/workspaces/${encodeURIComponent(workspaceId)}/agent-candidates${suffix}`,
      { method: 'GET' },
    )
  },
  listWorkspaceAgentMembers: (workspaceId: string) =>
    request<WorkspaceAgentMember[]>(`/workspaces/${encodeURIComponent(workspaceId)}/agent-members`, {
      method: 'GET',
    }),
  getProjectBrief: (workspaceId: string) =>
    request<ProjectBrief | null>(`/workspaces/${encodeURIComponent(workspaceId)}/brief`, { method: 'GET' }),
  saveProjectBrief: (workspaceId: string, input: { content: string; dueDate: string | null }) =>
    request<ProjectBrief>(`/workspaces/${encodeURIComponent(workspaceId)}/brief`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  listProjectTasks: (workspaceId: string, options: { limit?: number; cursor?: string; sessionId?: string } = {}) => {
    const query = new URLSearchParams()
    if (options.limit !== undefined) query.set('limit', String(options.limit))
    if (options.cursor) query.set('cursor', options.cursor)
    if (options.sessionId) query.set('sessionId', options.sessionId)
    const suffix = query.size ? `?${query.toString()}` : ''
    return request<ProjectTaskPage>(`/workspaces/${encodeURIComponent(workspaceId)}/project-tasks${suffix}`, { method: 'GET' })
  },
  getProjectTask: (workspaceId: string, taskId: string) =>
    request<ProjectTask>(`/workspaces/${encodeURIComponent(workspaceId)}/project-tasks/${encodeURIComponent(taskId)}`, { method: 'GET' }),
  createProjectTask: (workspaceId: string, input: ProjectTaskInput) =>
    request<ProjectTask>(`/workspaces/${encodeURIComponent(workspaceId)}/project-tasks`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateProjectTask: (workspaceId: string, taskId: string, input: Partial<ProjectTaskInput>) =>
    request<ProjectTask>(`/workspaces/${encodeURIComponent(workspaceId)}/project-tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  removeProjectTask: (workspaceId: string, taskId: string) =>
    request<{ removed: true }>(`/workspaces/${encodeURIComponent(workspaceId)}/project-tasks/${encodeURIComponent(taskId)}`, {
      method: 'DELETE',
    }),
  /** 启动 Agent 任务；prompt 为成员在任务对话里写下的补充要求（可省略）。 */
  startProjectTask: (workspaceId: string, taskId: string, idempotencyKey: string, prompt?: string) =>
    request<ProjectTask>(`/workspaces/${encodeURIComponent(workspaceId)}/project-tasks/${encodeURIComponent(taskId)}/start`, {
      method: 'POST',
      body: JSON.stringify(prompt ? { idempotencyKey, prompt } : { idempotencyKey }),
    }),
  listProjectTaskEvents: (workspaceId: string, taskId: string) =>
    request<ProjectTaskEvent[]>(`/workspaces/${encodeURIComponent(workspaceId)}/project-tasks/${encodeURIComponent(taskId)}/events`, { method: 'GET' }),
  setProjectTaskStatus: (
    workspaceId: string,
    taskId: string,
    input: { status: 'todo' | 'in_progress' | 'done'; completionNote?: string; deliverableFileIds?: string[] },
  ) =>
    request<ProjectTask>(`/workspaces/${encodeURIComponent(workspaceId)}/project-tasks/${encodeURIComponent(taskId)}/status`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  setProjectTaskFollower: (workspaceId: string, taskId: string, userId: string) =>
    request<ProjectTask>(`/workspaces/${encodeURIComponent(workspaceId)}/project-tasks/${encodeURIComponent(taskId)}/follower`, {
      method: 'PUT',
      body: JSON.stringify({ userId }),
    }),
  resumeProjectTaskSchedule: (workspaceId: string, taskId: string) =>
    request<ProjectTask>(`/workspaces/${encodeURIComponent(workspaceId)}/project-tasks/${encodeURIComponent(taskId)}/schedule/resume`, {
      method: 'POST',
    }),
  previewMemberDisclosureImpact: (workspaceId: string, userId: string) =>
    request<MemberDisclosureImpact[]>(
      `/workspaces/${encodeURIComponent(workspaceId)}/agent-members/disclosure-impact?userId=${encodeURIComponent(userId)}`,
      { method: 'GET' },
    ),
  addWorkspaceAgentMember: (workspaceId: string, input: { agentId: string }) =>
    request<WorkspaceAgentMember>(`/workspaces/${encodeURIComponent(workspaceId)}/agent-members`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateWorkspaceAgentMember: (workspaceId: string, id: string, input: { action: AgentMemberPatchAction }) =>
    request<WorkspaceAgentMember>(
      `/workspaces/${encodeURIComponent(workspaceId)}/agent-members/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    ),
  removeWorkspaceAgentMember: (workspaceId: string, id: string) =>
    request<{ id: string; removed: true }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/agent-members/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  /**
   * 团队动态 feed（TW-08 / design §2.9，读取轨）。摘要传 `limit: 3`，抽屉传
   * `limit: 20` + `cursor`。归档团队空间仍可读；个人空间服务端返回 422（AC-23），
   * 因此调用方只在团队分支请求。
   */
  listWorkspaceActivity: (workspaceId: string, input: WorkspaceActivityQuery = {}) => {
    const search = new URLSearchParams()
    if (input.cursor) search.set('cursor', input.cursor)
    if (input.limit !== undefined) search.set('limit', String(input.limit))
    const suffix = search.size > 0 ? `?${search.toString()}` : ''
    return request<WorkspaceActivityPage>(
      `/workspaces/${encodeURIComponent(workspaceId)}/activity${suffix}`,
      { method: 'GET' },
    )
  },
  /**
   * 未读通知分页 + 调用者本人的静音／已读状态。`items` 是**未读**条目，未读计数
   * 由服务端按 `last_read_at` 计算；静音时服务端报 0，但动态 feed 不受影响。
   */
  getWorkspaceNotifications: (workspaceId: string, input: WorkspaceActivityQuery = {}) => {
    const search = new URLSearchParams()
    if (input.cursor) search.set('cursor', input.cursor)
    if (input.limit !== undefined) search.set('limit', String(input.limit))
    const suffix = search.size > 0 ? `?${search.toString()}` : ''
    return request<WorkspaceNotificationView>(
      `/workspaces/${encodeURIComponent(workspaceId)}/notifications${suffix}`,
      { method: 'GET' },
    )
  },
  /** 标记全部已读：只推进调用者本人的 `last_read_at`，归档空间同样可用。 */
  markWorkspaceNotificationsRead: (workspaceId: string) =>
    request<WorkspaceNotificationState>(
      `/workspaces/${encodeURIComponent(workspaceId)}/notifications/read`,
      { method: 'POST' },
    ),
  /** 关闭提醒：不隐藏动态，只让未读计数按服务端口径归零。 */
  muteWorkspaceNotifications: (workspaceId: string) =>
    request<WorkspaceNotificationState>(
      `/workspaces/${encodeURIComponent(workspaceId)}/notifications/mute`,
      { method: 'POST' },
    ),
  /** 恢复提醒。 */
  unmuteWorkspaceNotifications: (workspaceId: string) =>
    request<WorkspaceNotificationState>(
      `/workspaces/${encodeURIComponent(workspaceId)}/notifications/unmute`,
      { method: 'POST' },
    ),
  /**
   * 空间用量（TW-09 / 4-T2，读取轨）。只展示 token 与调用次数，服务端不返回金额
   * （口径 §1）。空间成员可读，非成员 403，个人空间 422（AC-30）。
   */
  listWorkspaceUsage: (workspaceId: string, input: WorkspaceUsageQuery = {}) => {
    const search = new URLSearchParams()
    if (input.range) search.set('range', input.range)
    const suffix = search.size > 0 ? `?${search.toString()}` : ''
    return request<WorkspaceUsage>(
      `/workspaces/${encodeURIComponent(workspaceId)}/usage${suffix}`,
      { method: 'GET' },
    )
  },
  // ---- AG-03 自动任务 ----
  getAutomations: () => request<Automation[]>('/automations'),
  getAgentRoutineResults: () => request<AgentRoutineResult[]>('/agent-routine-results'),
  createAutomation: (input: {
    name: string
    agentId: string
    workspaceId: string
    schedule: AutomationSchedule
    inputTemplate: AutomationInputTemplate
  }) => request<Automation>('/automations', { method: 'POST', body: JSON.stringify(input) }),
  /** 规则预览：服务端与调度共用日历计算，返回接下来的若干槽位（UTC）。 */
  previewAutomationSchedule: (schedule: AutomationSchedule) =>
    request<{ nextSlotsUtc: string[] }>('/automations/schedule-preview', {
      method: 'POST',
      body: JSON.stringify({ schedule }),
    }),
  updateAutomation: (id: string, input: {
    name?: string
    agentId?: string
    workspaceId?: string
    schedule?: AutomationSchedule
    inputTemplate?: AutomationInputTemplate
  }) => request<Automation>(`/automations/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  }),
  enableAutomation: (id: string) =>
    request<Automation>(`/automations/${encodeURIComponent(id)}/enable`, { method: 'POST' }),
  pauseAutomation: (id: string) =>
    request<Automation>(`/automations/${encodeURIComponent(id)}/pause`, { method: 'POST' }),
  disableAutomation: (id: string) =>
    request<Automation>(`/automations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  trialRunAutomation: (id: string, idempotencyKey: string) =>
    request<AutomationExecution>(`/automations/${encodeURIComponent(id)}/trial-runs`, {
      method: 'POST',
      body: JSON.stringify({ idempotencyKey }),
    }),
  runAutomationNow: (id: string, idempotencyKey: string) =>
    request<AutomationExecution>(`/automations/${encodeURIComponent(id)}/run-now`, {
      method: 'POST',
      body: JSON.stringify({ idempotencyKey }),
    }),
  listAutomationExecutions: (id: string) =>
    request<AutomationExecution[]>(`/automations/${encodeURIComponent(id)}/executions`),

  // 企业知识库（功能规则第 11 节，WK-S2）。
  getKnowledgeStatus: () => request<KnowledgeStatus>('/knowledge/status'),
  listKnowledgeDepartments: () => request<KnowledgeDepartmentOption[]>('/knowledge/departments'),
  /** stats=false 时不读取 WeKnora 统计（文档数为 0），供对话中的知识库选择器在 WeKnora 暂不可用时也能使用。 */
  listKnowledgeBases: (options: { stats?: boolean } = {}) =>
    request<KnowledgeBase[]>(options.stats === false ? '/knowledge-bases?stats=false' : '/knowledge-bases'),
  getKnowledgeBase: (knowledgeBaseId: string, options: { stats?: boolean } = {}) =>
    request<KnowledgeBase>(`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}${options.stats === false ? '?stats=false' : ''}`),
  /** 当前用户可见的直接子库（D1 详情页知识库树与选择器树形浏览使用）。 */
  listKnowledgeBaseChildren: (knowledgeBaseId: string, options: { stats?: boolean } = {}) =>
    request<KnowledgeBase[]>(`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/children${options.stats === false ? '?stats=false' : ''}`),
  createKnowledgeBase: (input: KnowledgeBaseCreateInput) =>
    request<KnowledgeBase>('/knowledge-bases', { method: 'POST', body: JSON.stringify(input) }),
  /** 调整上级：`parentId: null` 设为顶级库。 */
  moveKnowledgeBase: (knowledgeBaseId: string, input: KnowledgeBaseMoveInput) =>
    request<KnowledgeBase>(`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/move`, { method: 'POST', body: JSON.stringify(input) }),
  updateKnowledgeBase: (knowledgeBaseId: string, input: { name?: string; description?: string }) =>
    request<KnowledgeBase>(`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}`, { method: 'PATCH', body: JSON.stringify(input) }),
  deleteKnowledgeBase: (knowledgeBaseId: string) => request<KnowledgeDeleteResult>(`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}`, { method: 'DELETE' }),
  addKnowledgeGrant: (knowledgeBaseId: string, input: { departmentId: string; includeDescendants?: boolean }) =>
    request<KnowledgeBase>(`${`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}`}/grants`, { method: 'POST', body: JSON.stringify(input) }),
  revokeKnowledgeGrant: (knowledgeBaseId: string, grantId: string) =>
    request<KnowledgeBase>(`${`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}`}/grants/${encodeURIComponent(grantId)}`, { method: 'DELETE' }),
  listKnowledgeDocuments: (knowledgeBaseId: string, query: { keyword?: string; status?: string; page?: number; pageSize?: number } = {}) => {
    const params = searchParams(query)
    return request<KnowledgeDocumentPage>(`${`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}`}/documents?${params}`)
  },
  uploadKnowledgeDocument: (knowledgeBaseId: string, file: File) => request<KnowledgeDocument>(`${`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}`}/documents`, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
    body: file, timeoutMs: uploadTimeoutMs(file),
  }),
  updateKnowledgeDocument: (knowledgeBaseId: string, documentId: string, title: string) =>
    request<{ updated: true }>(`${`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}`}/documents/${encodeURIComponent(documentId)}`, { method: 'PATCH', body: JSON.stringify({ title }) }),
  reparseKnowledgeDocument: (knowledgeBaseId: string, documentId: string) =>
    request<{ submitted: true }>(`${`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}`}/documents/${encodeURIComponent(documentId)}/reparse`, { method: 'POST' }),
  deleteKnowledgeDocument: (knowledgeBaseId: string, documentId: string) =>
    request<{ deleted: true }>(`${`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}`}/documents/${encodeURIComponent(documentId)}`, { method: 'DELETE' }),
  downloadKnowledgeDocument: (knowledgeBaseId: string, documentId: string) =>
    requestBlob(`${`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}`}/documents/${encodeURIComponent(documentId)}/download`),
  previewKnowledgeDocument: (knowledgeBaseId: string, documentId: string) =>
    request<{ text: string; truncated: boolean }>(`${`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}`}/documents/${encodeURIComponent(documentId)}/preview`),
  getSessionKnowledgeBases: (sessionId: string) =>
    request<SessionKnowledgeBase[]>(`/sessions/${encodeURIComponent(sessionId)}/knowledge-bases`),
  setSessionKnowledgeBases: (sessionId: string, knowledgeBaseIds: string[]) =>
    request<SessionKnowledgeBase[]>(`/sessions/${encodeURIComponent(sessionId)}/knowledge-bases`, {
      method: 'PUT',
      body: JSON.stringify({ knowledgeBaseIds }),
    }),

  // 群知识库（GC-S4）：任一成员可读写；看不到的只有数量，没有名称。
  getWorkspaceKnowledgeBases: (workspaceId: string) =>
    request<WorkspaceKnowledgeBases>(`/workspaces/${encodeURIComponent(workspaceId)}/knowledge-bases`),
  listWorkspaceKnowledgeCandidates: (workspaceId: string) =>
    request<WorkspaceKnowledgeCandidate[]>(`/workspaces/${encodeURIComponent(workspaceId)}/knowledge-bases/candidates`),
  addWorkspaceKnowledgeBase: (workspaceId: string, knowledgeBaseId: string) =>
    request<WorkspaceKnowledgeBases>(`/workspaces/${encodeURIComponent(workspaceId)}/knowledge-bases`, {
      method: 'POST',
      body: JSON.stringify({ knowledgeBaseId }),
    }),
  removeWorkspaceKnowledgeBase: (workspaceId: string, knowledgeBaseId: string) =>
    request<WorkspaceKnowledgeBases>(
      `/workspaces/${encodeURIComponent(workspaceId)}/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}`, { method: 'DELETE' },
    ),
  /** 这些员工加入后会暂停检索的知识库名称。 */
  previewKnowledgePause: (workspaceId: string, userIds: string[]) =>
    request<{ names: string[] }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/knowledge-bases/pause-preview?${userIds.map(id => `userId=${encodeURIComponent(id)}`).join('&')}`,
    ),

  // 个人应用目录（功能规则 5.7）：仅本人可见的 Ferry 应用快捷书签。
  listAppShortcuts: () => request<{ items: AppShortcutItem[] }>('/app-shortcuts'),
  deleteAppShortcut: (shortcutId: string) =>
    request<{ removed: true; id: string }>(`/app-shortcuts/${encodeURIComponent(shortcutId)}`, { method: 'DELETE' }),
}

/**
 * 更新说明的客户端上限（TW-07 / 3-T9）：先 trim，再按**码点**截断到 UTF-16 长度
 * ≤500。直接 `slice(0, 500)` 会把代理对劈成孤立半区，`encodeURIComponent` 随即抛
 * `URIError: URI malformed`（评审 P2 实测 `'a'.repeat(499) + '😀'`）；按码点累加也
 * 保证服务端再 `slice(0, 500)` 时不会二次截断到半个字符。
 */
export function clampFileNote(note: string | undefined): string {
  const trimmed = (note ?? '').trim()
  let result = ''
  for (const character of trimmed) {
    const code = character.codePointAt(0) ?? 0
    // 孤立代理半区（D800–DFFF）会让 encodeURIComponent 抛 URIError：无论长度是否
    // 超限都必须先剔除，否则一个恰好 500 长度的坏串就能打挂上传。
    if (code >= 0xd800 && code <= 0xdfff) continue
    if (result.length + character.length > 500) break
    result += character
  }
  return result
}
