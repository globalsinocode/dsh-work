/**
 * P0 browser smoke API: deterministic in-memory data and test identities.
 * Test-only. The application entry point (main.ts) never imports this module;
 * production always uses PostgreSQL with password or DingTalk sessions.
 */
import { registerAssistantRoutes } from '../../http/admin/assistant-routes.ts'
import { registerAgentModelRoutes } from '../../http/admin/agent-model-routes.ts'
import { registerModelGovernanceRoutes } from '../../http/admin/model-routes.ts'
import { registerSpeechAdminRoutes } from '../../http/admin/speech-admin-routes.ts'
import { registerSpeechRoutes } from '../../http/workbench/speech-routes.ts'
import { registerOrganizationRoutes } from '../../http/admin/organization-routes.ts'
import { registerVisibilityRoutes } from '../../http/admin/visibility-routes.ts'
import { registerKnowledgeAdminRoutes } from '../../http/admin/knowledge-admin-routes.ts'
import { registerSkillInstallationRoutes } from '../../http/admin/skill-installation-routes.ts'
import { registerConversationTargetRoutes } from '../../http/workbench/conversation-target-routes.ts'
import { registerUserNotificationRoutes } from '../../http/workbench/user-notification-routes.ts'
import { registerAppShortcutRoutes } from '../../http/workbench/app-shortcut-routes.ts'
import { registerKnowledgeRoutes } from '../../http/workbench/knowledge-routes.ts'
import { registerWorkspaceKnowledgeRoutes } from '../../http/workbench/workspace-knowledge-routes.ts'
import { registerWorkspaceTimelineRoutes } from '../../http/workbench/workspace-timeline-routes.ts'
import { Router, envelope, readJsonBody } from '../../http/router.ts'
import { MemoryModelGovernanceRepository } from '../../modules/model/memory-model-governance-repository.ts'
import { ModelGovernanceService } from '../../modules/model/model-governance-service.ts'
import { testApiAuthenticator } from '../test-identity.ts'
import { AdminQueryService } from './admin-query-service.ts'
import { MemoryDingTalkBindingStore } from './memory-dingtalk-binding.ts'
import { MemoryMcpConnectionStore } from './memory-mcp-connections.ts'
import { registerMcpConnectionRoutes } from '../../http/workbench/mcp-connection-routes.ts'
import { registerDingTalkBindingRoutes } from '../../http/workbench/dingtalk-binding-routes.ts'
import { MemoryConversationTargetStore } from './memory-conversation-targets.ts'
import { MemoryConversationDeletionStore, registerMemorySessionArchiveRoute } from './memory-conversation-deletion.ts'
import { registerConversationDeletionRoutes } from '../../http/workbench/conversation-deletion-routes.ts'
import { MemoryOrganizationStore } from './memory-organization.ts'
import { MemoryUserNotificationStore } from './memory-user-notifications.ts'
import { MemoryAppShortcutStore } from './memory-app-shortcuts.ts'
import { MemoryKnowledgeBaseStore } from './memory-knowledge.ts'
import { MemorySpeechSettings } from './memory-speech.ts'
import { MemoryKnowledgeAdminStore } from './memory-knowledge-admin.ts'
import { MemoryWorkspaceTimeline } from './memory-workspace-timeline.ts'
import { MemoryMcpOAuthClientStore } from './memory-mcp-oauth-clients.ts'
import { registerMcpOAuthClientRoutes } from '../../http/admin/mcp-oauth-client-routes.ts'
import { registerAdminRoutes } from './admin-routes.ts'
import { registerModelUsageRoutes } from '../../http/admin/model-usage-routes.ts'
import { registerDataProtectionRoutes } from '../../http/admin/data-protection-routes.ts'
import { SmokeDataProtectionService } from './data-protection-service.ts'
import { SmokeModelUsageService } from './model-usage-service.ts'
import { registerSmokeProjectRoutes } from './project-routes.ts'
import { SmokeRepository } from './smoke-repository.ts'
import { SmokeErrorRecordsService } from './error-records-service.ts'
import { registerErrorRecordsRoutes } from '../../http/admin/error-records-routes.ts'
import { registerClientErrorRoutes } from '../../http/client-error-routes.ts'
import { registerUsageAnalyticsRoutes } from '../../http/admin/usage-analytics-routes.ts'
import { registerPlatformConfigRoutes } from '../../http/admin/platform-config-routes.ts'
import { SmokePlatformConfigService } from './platform-config-service.ts'
import { registerEgressAllowlistRoutes } from '../../http/admin/egress-allowlist-routes.ts'
import { SmokeEgressAllowlistService } from './egress-allowlist-service.ts'
import { registerAgentGlobalRulesRoutes } from '../../http/admin/agent-global-rules-routes.ts'
import { SmokeAgentGlobalRulesService } from './agent-global-rules-service.ts'
import { SmokeUsageAnalyticsService } from './usage-analytics-service.ts'
import { registerUnavailableWorkbenchCommandRoutes } from './unavailable-routes.ts'
import { WorkbenchQueryService } from './workbench-query-service.ts'
import { registerPrototypeArtifactFileRoutes, registerWorkbenchRoutes } from './workbench-routes.ts'

export function createSmokeRouter() {
  const repository = new SmokeRepository()
  const workbenchQueries = new WorkbenchQueryService(repository)
  const router = new Router({ authenticateApi: testApiAuthenticator })
  // The login pages treat this mode as "already signed in with a test identity".
  for (const audience of ['workbench', 'admin']) {
    router.get(`/auth/${audience}/configuration`, () => ({ mode: 'prototype', localEnabled: false }))
  }
  // Same registration order as the former in-memory server mode.
  registerUnavailableWorkbenchCommandRoutes(router)
  registerPrototypeArtifactFileRoutes(router, workbenchQueries)
  registerAssistantRoutes(router)
  registerSkillInstallationRoutes(router)
  registerWorkbenchRoutes(router, workbenchQueries)
  registerSmokeProjectRoutes(router)
  registerDingTalkBindingRoutes(router, new MemoryDingTalkBindingStore(), 'prototype-memory')
  const mcpConnections = new MemoryMcpConnectionStore()
  registerMcpConnectionRoutes(router, mcpConnections, mcpConnections, 'prototype-memory')
  const conversationTargets = new MemoryConversationTargetStore(repository)
  registerConversationTargetRoutes(router, conversationTargets, undefined, 'prototype-memory')
  const conversationDeletion = new MemoryConversationDeletionStore(repository, conversationTargets)
  registerMemorySessionArchiveRoute(router, conversationDeletion)
  registerConversationDeletionRoutes(router, conversationDeletion, { adapter: 'prototype-memory' })
  registerUserNotificationRoutes(router, new MemoryUserNotificationStore(), undefined, 'prototype-memory')
  registerAppShortcutRoutes(router, new MemoryAppShortcutStore(), undefined, 'prototype-memory')
  const knowledge = new MemoryKnowledgeBaseStore()
  registerKnowledgeRoutes(router, knowledge, undefined, 'prototype-memory')
  registerWorkspaceKnowledgeRoutes(router, knowledge.workspaces, undefined, 'prototype-memory')
  // 测试专用：切换测试身份的知识库权限级别（KB-P0-01 在三种权限下运行）。
  router.post('/api/testing/p0/knowledge-level', async request => {
    const body = await readJsonBody<{ level?: string }>(request)
    // 'maintainer' 表示“本部门知识库的维护人”（RO-S5b 起文档管理不再是权限级别）。
    if (body.level !== 'none' && body.level !== 'view' && body.level !== 'maintainer' && body.level !== 'bases') throw new Error('invalid level')
    knowledge.level = body.level === 'maintainer' ? 'view' : body.level
    knowledge.maintainer = body.level === 'maintainer' || body.level === 'bases'
    return { level: body.level }
  })
  // 冒烟只有一个测试身份：授权直接通过，成员与归档口径由 PostgreSQL 集成测试覆盖。
  registerWorkspaceTimelineRoutes(router, new MemoryWorkspaceTimeline(repository), { authorizeWorkbench: async () => undefined as never }, 'prototype-memory')
  const modelUsage = new SmokeModelUsageService()
  registerAdminRoutes(router, new AdminQueryService(repository, modelUsage))
  registerMcpOAuthClientRoutes(router, new MemoryMcpOAuthClientStore(repository), 'prototype-memory')
  registerModelUsageRoutes(router, modelUsage, 'prototype-memory')
  registerErrorRecordsRoutes(router, new SmokeErrorRecordsService(), {
    adapter: 'prototype-memory',
    // 冒烟环境的确定性健康摘要：执行镜像缺失、磁盘余量正常。
    health: async () => ({ dsh: 'available', executionContainer: 'unavailable', diskLow: false }),
  })
  // 冒烟只校验上报能发出并通过结构校验（OBS-E2E-03）；不入库，来源校验由服务端单测覆盖。
  registerClientErrorRoutes(router, { record: async () => undefined, recordPageViews: async (_userId, _app, views) => views.length, authenticate: testApiAuthenticator, validateOrigin: () => undefined })
  registerUsageAnalyticsRoutes(router, new SmokeUsageAnalyticsService(), 'prototype-memory')
  const runtimeParameters = new SmokePlatformConfigService(repository)
  registerPlatformConfigRoutes(router, runtimeParameters, {
    diskStatus: () => runtimeParameters.diskStatus(),
    adapter: 'prototype-memory',
  })
  // 出站白名单（EG-S2 冒烟）：冒烟环境没有执行容器，出站显示为不可用。
  registerEgressAllowlistRoutes(router, new SmokeEgressAllowlistService(), {
    availability: () => ({ available: false, reason: '冒烟环境没有执行容器，运行不会出站' }),
  })
  registerAgentGlobalRulesRoutes(router, new SmokeAgentGlobalRulesService(), 'prototype-memory')
  registerDataProtectionRoutes(router, new SmokeDataProtectionService(), 'prototype-memory')
  const models = new ModelGovernanceService(new MemoryModelGovernanceRepository())
  registerModelGovernanceRoutes(router, models)
  registerAgentModelRoutes(router, models)
  // 语音输入（语音输入方案 3.1、4.2）：管理端开关与员工端能力接口共用一份内存设置；语音流由 E2E 在浏览器里模拟。
  const speech = new MemorySpeechSettings()
  registerSpeechAdminRoutes(router, speech, 'prototype-memory')
  registerSpeechRoutes(router, { available: async () => speech.available(), maxDurationSeconds: () => speech.maxDuration() }, undefined, 'prototype-memory')
  const organization = new MemoryOrganizationStore()
  registerOrganizationRoutes(router, organization, 'prototype-memory')
  registerVisibilityRoutes(router, { list: async () => {
    const snapshot = await organization.snapshot()
    const names = new Map(snapshot.departments.map(department => [department.id, department]))
    return {
      departments: snapshot.departments.map(({ id, parentId, name }) => ({ id, parentId, name: parentId ? name : '全公司' })),
      employees: snapshot.employees.filter(employee => employee.status === 'active').map(employee => {
        const primary = snapshot.members.find(member => member.userId === employee.id && member.primary)
        const department = primary ? names.get(primary.departmentId) : undefined
        return { id: employee.id, name: employee.name, departmentId: department?.parentId ? department.id : null, departmentName: department?.parentId ? department.name : null }
      }),
    }
  } }, 'prototype-memory')
  registerKnowledgeAdminRoutes(router, new MemoryKnowledgeAdminStore(), 'prototype-memory')
  router.get('/health/live', () => ({ status: 'ok', service: 'dsh-work-p0-smoke' }))
  router.get('/health/ready', () => ({ status: 'ready', core: true, testOnly: true }))
  router.get('/health', () => envelope('system', {
    service: 'dsh-work-p0-smoke',
    status: 'ok',
    testOnly: true,
    persistence: 'prototype-memory',
    dshRuntime: 'not-configured',
    database: 'not-configured',
  }))
  return router
}
