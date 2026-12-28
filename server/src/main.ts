import { tenantId } from './domain/tenant.ts'
import { resolvePlatformTimezone } from './domain/execution-time.ts'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

import { registerAgentModelRoutes } from './http/admin/agent-model-routes.ts'
import { registerAgentRoutes } from './http/admin/agent-routes.ts'
import { PostgresAgentAccessService } from './modules/agent/agent-access-service.ts'
import { registerSkillRoutes } from './http/admin/skill-routes.ts'
import { registerMcpOAuthClientRoutes } from './http/admin/mcp-oauth-client-routes.ts'
import { registerToolRoutes } from './http/admin/tool-routes.ts'
import { registerModelGovernanceRoutes } from './http/admin/model-routes.ts'
import { HttpProviderModelCatalog } from './modules/model/provider-model-catalog.ts'
import { registerOperationsRoutes } from './http/admin/operations-routes.ts'
import { registerModelUsageRoutes } from './http/admin/model-usage-routes.ts'
import { registerDataProtectionRoutes } from './http/admin/data-protection-routes.ts'
import { PostgresDataProtectionAdminService } from './modules/admin/application/postgres-data-protection-admin-service.ts'
import { PostgresModelUsageService } from './modules/admin/application/postgres-model-usage-service.ts'
import { registerOrganizationRoutes } from './http/admin/organization-routes.ts'
import { registerVisibilityRoutes } from './http/admin/visibility-routes.ts'
import { previewVisibilityAudience } from './modules/authorization/visibility-audience.ts'
import { listVisibilityOptions } from './modules/authorization/visibility-options.ts'
import { PostgresOrganizationService } from './modules/organization/postgres-organization-service.ts'
import { registerIdentityAdministrationRoutes } from './http/admin/identity-routes.ts'
import { Router, envelope, httpResult } from './http/router.ts'
import { registerConversationRoutes } from './http/workbench/conversation-routes.ts'
import { registerContentRoutes } from './http/workbench/content-routes.ts'
import { registerSkillCategoryRoutes } from './http/skill-category-routes.ts'
import { registerGroupAutoReplyRoutes } from './http/workbench/group-auto-reply-routes.ts'
import { registerWorkspaceLifecycleRoutes } from './http/workbench/workspace-lifecycle-routes.ts'
import { registerWorkspaceActivityRoutes } from './http/workbench/workspace-activity-routes.ts'
import { registerWorkspaceUsageRoutes } from './http/workbench/workspace-usage-routes.ts'
import { registerWorkspaceMemberRoutes } from './http/workbench/workspace-member-routes.ts'
import { registerWorkspaceAgentMemberRoutes } from './http/workbench/workspace-agent-member-routes.ts'
import { registerProjectRoutes } from './http/workbench/project-routes.ts'
import { registerWorkbenchAgentRoutes } from './http/workbench/agent-routes.ts'
import { registerDingTalkBindingRoutes } from './http/workbench/dingtalk-binding-routes.ts'
import { registerMcpConnectionRoutes } from './http/workbench/mcp-connection-routes.ts'
import { PostgresMcpUserConnectionService } from './modules/tool/mcp-user-connection-service.ts'
import { listAgentMcpUsage } from './modules/agent/agent-workbench-directory.ts'
import { PostgresDingTalkSelfBindingService } from './modules/identity/dingtalk/dingtalk-self-service.ts'
import { registerConversationTargetRoutes } from './http/workbench/conversation-target-routes.ts'
import { registerConversationDeletionRoutes } from './http/workbench/conversation-deletion-routes.ts'
import { registerUserNotificationRoutes } from './http/workbench/user-notification-routes.ts'
import { registerAppShortcutRoutes } from './http/workbench/app-shortcut-routes.ts'
import { PostgresAppShortcutService } from './modules/workbench/application/postgres-app-shortcut-service.ts'
import { registerKnowledgeRoutes } from './http/workbench/knowledge-routes.ts'
import { registerWorkspaceKnowledgeRoutes } from './http/workbench/workspace-knowledge-routes.ts'
import { registerKnowledgeAdminRoutes } from './http/admin/knowledge-admin-routes.ts'
import { registerSpeechAdminRoutes } from './http/admin/speech-admin-routes.ts'
import { PostgresSpeechSettings } from './modules/speech/speech-settings.ts'
import { PostgresSpeechUsageStore } from './modules/speech/postgres-speech-usage-store.ts'
import { PostgresSpeechAdminService } from './modules/speech/speech-admin-service.ts'
import { DashScopeAsrProvider } from './modules/speech/dashscope-asr-provider.ts'
import { SpeechSessionManager } from './modules/speech/speech-session-manager.ts'
import { registerSpeechRoutes } from './http/workbench/speech-routes.ts'
import { attachSpeechStream } from './http/workbench/speech-ws.ts'
import { registerPromptEnhancementRoutes } from './http/workbench/prompt-enhancement-routes.ts'
import { registerWorkspaceTimelineRoutes } from './http/workbench/workspace-timeline-routes.ts'
import { registerLocalAuthRoutes } from './http/local-auth-routes.ts'
import { registerLocalSetupRoutes } from './http/local-setup-routes.ts'
import { registerDingTalkAuthRoutes } from './http/dingtalk-auth-routes.ts'
import { registerDingTalkAdminRoutes } from './http/admin/dingtalk-admin-routes.ts'
import { DingTalkAdministrationService } from './modules/identity/dingtalk/dingtalk-admin-service.ts'
import { registerAuthConfigurationRoutes, registerSessionRoutes } from './http/session-routes.ts'
import { LocalAuthService } from './modules/identity/local-auth-service.ts'
import { DingTalkAuthService } from './modules/identity/dingtalk/dingtalk-auth-service.ts'
import { loadDingTalkDeploymentSettings } from './modules/identity/dingtalk/dingtalk-config.ts'
import { DingTalkSettingsService } from './modules/identity/dingtalk/dingtalk-settings.ts'
import { checkDatabase, createDatabase, serverDatabaseConfiguration } from './infrastructure/postgres/database.ts'
import { runMigrations } from './infrastructure/postgres/migration-runner.ts'
import { PostgresOperationsService } from './modules/admin/application/postgres-operations-service.ts'
import { PostgresGrantReconciliationService } from './modules/admin/application/postgres-grant-reconciliation-service.ts'
import { AdminAssistantService } from './modules/admin/application/admin-assistant-service.ts'
import { ModelGovernanceService } from './modules/model/model-governance-service.ts'
import { PostgresModelGovernanceRepository } from './modules/model/postgres-model-governance-repository.ts'
import { PostgresConversationRepository } from './modules/workbench/application/postgres-conversation-repository.ts'
import { PostgresRunRepository } from './modules/run/postgres-run-repository.ts'
import type { JsonObject } from './modules/run/run-types.ts'
import { PostgresTaskRepository, platformToolOperationKey, taskOperationParameterDigest } from './modules/task/postgres-task-repository.ts'
import { LateBindings } from './infrastructure/late-bindings.ts'
import { RunOrchestrationService } from './modules/run/run-orchestration-service.ts'
import { RunRevocationSweep } from './modules/run/run-revocation-sweep.ts'
import { PostgresPersistentWaitService, persistentApprovalsEnabled } from './modules/run/postgres-persistent-wait-service.ts'
import { DshAcpRuntimeAdapter, resolveMcpInspectionTimeoutMs } from './modules/runtime/dsh-acp-runtime-adapter.ts'
import { authorizationToolProbeTimeoutMs, resolveAuthorizationCheckTimeoutMs } from './modules/runtime/authorization-check.ts'
import { CapabilityGuardedRuntime, UnavailableRuntime, ExecutionCapabilityUnavailableError, probeExecutionCapability, type CapabilityState } from './modules/runtime/execution-capabilities.ts'
import type { AgentRuntimePort } from './modules/runtime/runtime-types.ts'
import { AttemptExecutionContainers, removedExecutionSettingWarnings } from './modules/runtime/attempt-execution-containers.ts'
import { startExecutionContainers } from './modules/runtime/execution-container-startup.ts'
import { freeSpace } from './modules/runtime/workspace-usage.ts'
import { ExecutionContainerPythonRunner } from './modules/runtime/execution-container-python.ts'
import { normalizePythonPackageName } from './modules/skill/skill-installation-plan.ts'
import { loadBuiltinSkillCatalog } from './modules/skill/builtin-skills.ts'
import { AgentRecommendationService } from './modules/agent/agent-recommendation-service.ts'
import { AgentUserQuestionService } from './modules/agent/agent-user-question-service.ts'
import { AgentPlanService } from './modules/agent/agent-plan-service.ts'
import { SkillSubmissionService } from './modules/skill/skill-submission-service.ts'
import { registerSkillSubmissionRoutes } from './http/workbench/skill-submission-routes.ts'
import { SkillSubmissionReviewService } from './modules/skill/skill-submission-review-service.ts'
import { registerSkillSubmissionReviewRoutes } from './http/admin/skill-submission-review-routes.ts'
import { redactSensitiveText } from './security/safe-observability.ts'
import {
  preflightDshRuntime,
  resolveDshPreflightTimeoutMs,
  resolveDshRuntimeInstallation,
  type DshRuntimeInstallation,
} from './modules/runtime/dsh-runtime-installation.ts'
import { PostgresContentService } from './modules/workbench/application/postgres-content-service.ts'
import { createTextExtractor } from './modules/workbench/application/extraction-container.ts'
import { PostgresWorkspaceMemberService } from './modules/workbench/application/postgres-workspace-member-service.ts'
import { PostgresAutoReplySettingsService } from './modules/workbench/application/postgres-auto-reply-settings-service.ts'
import { PostgresGroupAutoReplyService } from './modules/workbench/application/postgres-group-auto-reply-service.ts'
import { PostgresWorkspaceLifecycleService } from './modules/workbench/application/postgres-workspace-lifecycle-service.ts'
import { PostgresWorkspaceAgentMemberService } from './modules/workbench/application/postgres-workspace-agent-member-service.ts'
import { PostgresProjectService } from './modules/workbench/application/postgres-project-service.ts'
import { mapProjectTaskToolError, ProjectTaskTools } from './modules/workbench/application/project-task-tools.ts'
import { PostgresWorkspaceActivityService } from './modules/workbench/application/postgres-workspace-activity-service.ts'
import { PostgresConversationTargetService } from './modules/workbench/application/postgres-conversation-target-service.ts'
import { PostgresConversationDeletionService } from './modules/workbench/application/postgres-conversation-deletion-service.ts'
import { PostgresUserNotificationService } from './modules/workbench/application/postgres-user-notification-service.ts'
import { PostgresWorkspaceTimelineService } from './modules/workbench/application/postgres-workspace-timeline-service.ts'
import { PostgresWorkspaceUsageService } from './modules/workbench/application/postgres-workspace-usage-service.ts'
import { PostgresWorkspaceService } from './modules/workbench/application/postgres-workspace-service.ts'
import { PostgresAgentService } from './modules/agent/postgres-agent-service.ts'
import { PostgresAgentValidationService } from './modules/agent/agent-validation-service.ts'
import { loadAppDeveloperPreset, seedAppDeveloperDraft } from './modules/agent/app-developer-preset.ts'
import { loadSkillCreatorPreset, seedSkillCreatorDraft } from './modules/agent/skill-creator-preset.ts'
import { registerAgentValidationRoutes } from './http/admin/agent-validation-routes.ts'
import { PostgresAgentRunHistory } from './modules/agent/agent-run-history.ts'
import { registerAssistantRoutes } from './http/admin/assistant-routes.ts'
import { registerSkillInstallationRoutes } from './http/admin/skill-installation-routes.ts'
import { AdminSkillInstallationService } from './modules/skill/admin-skill-installation-service.ts'
import { acquireSkillSource } from './modules/skill/skill-source.ts'
import { PostgresSkillService } from './modules/skill/postgres-skill-service.ts'
import { SkillArtifactStore } from './modules/skill/skill-artifact-store.ts'
import { migrateSkillFilesToFileSystem } from './modules/skill/skill-file-storage-migration.ts'
import { builtinToolsWithParameters, missingDshBuiltinTools, type BuiltinToolStatus } from './modules/runtime/builtin-tools.ts'
import { PostgresMcpOAuthAuthorizationService, mcpOAuthCallbackUrl } from './modules/tool/mcp-oauth-authorization-service.ts'
import { PostgresMcpOAuthClientService } from './modules/tool/mcp-oauth-client-service.ts'
import { PostgresMcpOAuthService } from './modules/tool/mcp-oauth-service.ts'
import { isMcpOAuthInternalHttpAllowed } from './modules/tool/mcp-oauth-transport.ts'
import { PostgresMcpConnectorService } from './modules/tool/postgres-mcp-connector-service.ts'
import { PostgresEncryptedCredentialStore } from './modules/tool/postgres-encrypted-credential-store.ts'
import { PromptEnhancementService } from './modules/prompt-enhancement/postgres-prompt-enhancement-service.ts'
import { PromptEnhancementPurge } from './modules/prompt-enhancement/prompt-enhancement-purge.ts'
import { ModelGateway } from './modules/model-gateway/model-gateway.ts'
import { DataProtectionInputPreflight } from './modules/data-protection/data-protection-input-preflight.ts'
import { DataProtectionService, PostgresDataProtectionStore } from './modules/data-protection/data-protection-service.ts'
import { ModelGatewayUsageMeter } from './modules/model-gateway/model-gateway-usage-meter.ts'
import { PostgresModelGatewayRequestLog } from './modules/model-gateway/model-gateway-request-log.ts'
import { WeKnoraKnowledgeProvider } from './modules/knowledge/weknora-knowledge-provider.ts'
import { PostgresKnowledgeBaseService } from './modules/knowledge/postgres-knowledge-base-service.ts'
import { PostgresKnowledgeConnection } from './modules/knowledge/knowledge-connection.ts'
import { PostgresKnowledgeRetrievalMonitor } from './modules/knowledge/postgres-knowledge-retrieval-monitor.ts'
import { PostgresWorkspaceKnowledgeService } from './modules/knowledge/postgres-workspace-knowledge-service.ts'
import { PostgresKnowledgeAdminService } from './modules/knowledge/postgres-knowledge-admin-service.ts'
import { PostgresAuthorizationService } from './modules/authorization/postgres-authorization-service.ts'
import { PostgresAutomationRepository } from './modules/automation/postgres-automation-repository.ts'
import { AutomationService } from './modules/automation/automation-service.ts'
import { AgentRoutineService } from './modules/automation/agent-routine-service.ts'
import { registerAgentRoutineRecipientRoutes, registerAgentRoutineRoutes } from './http/admin/agent-routine-routes.ts'
import { AutomationTriggerSweep } from './modules/automation/automation-trigger-sweep.ts'
import { defaultAutomationConfig } from './modules/automation/automation-types.ts'
import { registerAutomationRoutes } from './http/workbench/automation-routes.ts'
import { registerTaskExecutionRoutes, registerTaskOperationAdminRoutes } from './http/workbench/task-execution-routes.ts'
import { registerPersistentApprovalRoutes } from './http/admin/persistent-approval-routes.ts'
import { registerAdminExperienceIterationRoutes } from './http/admin/experience-iteration-routes.ts'
import { PostgresControlledMemoryService } from './modules/memory/postgres-controlled-memory-service.ts'
import { PostgresTaskQueryService } from './modules/run/postgres-task-query-service.ts'
import { loadStartupIdentityConfiguration } from './modules/identity/config.ts'
import { portalAuthenticator } from './modules/identity/portal-authenticator.ts'
import { IdentityAdministrationService } from './modules/identity/administration-service.ts'
import { RequestError, invalidRequest } from './domain/request-errors.ts'
import { LocalObjectStorage } from './infrastructure/storage/local-object-storage.ts'
import { validateRequestOrigin } from './modules/identity/request-security.ts'
import { PostgresErrorRecordsService } from './modules/observability/postgres-error-records-service.ts'
import { closeInOrder, startShutdownDeadlines } from './shutdown.ts'
import { installProcessFailureHandlers, mcpOAuthFailureRecord, serverFailureRecord, speechFailureRecord } from './modules/observability/server-failure-records.ts'
import { runtimeFailureRecord } from './modules/observability/runtime-failure-records.ts'
import { createSourceMapStackResolver } from './modules/observability/source-map-resolver.ts'
import { registerClientErrorRoutes } from './http/client-error-routes.ts'
import { registerMobileAppRoutes } from './http/mobile-app-routes.ts'
import { AndroidReleaseStore, AndroidReleaseSync } from './modules/mobile-app/android-releases.ts'
import { registerErrorRecordsRoutes } from './http/admin/error-records-routes.ts'
import { registerPlatformConfigRoutes } from './http/admin/platform-config-routes.ts'
import { registerAgentGlobalRulesRoutes } from './http/admin/agent-global-rules-routes.ts'
import { PostgresAgentGlobalRulesService } from './modules/agent/postgres-agent-global-rules-service.ts'
import { inspectSavedText } from './modules/data-protection/data-protection-masking.ts'
import { registerEgressAllowlistRoutes } from './http/admin/egress-allowlist-routes.ts'
import { PostgresEgressAllowlistService } from './modules/egress/postgres-egress-allowlist-service.ts'
import type { ExecutionEgress } from './modules/runtime/execution-egress-network.ts'
import { PostgresPlatformSettingsService } from './modules/platform-settings/postgres-platform-settings-service.ts'
import { diskThresholds } from './domain/platform-settings.ts'
import { registerUsageAnalyticsRoutes } from './http/admin/usage-analytics-routes.ts'
import { PostgresUsageAnalyticsService } from './modules/observability/postgres-usage-analytics-service.ts'
import { installTimestampedConsole } from './observability/console-timestamps.ts'
import { PostgresDataRetentionService } from './modules/observability/postgres-data-retention-service.ts'

const port = Number(process.env.DSH_WORK_SERVER_PORT ?? 4190)
// server/package.json sits one level above both src/main.ts and dist/main.js.
const serverPackage = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string; releaseVersion?: string }
const serverVersion = serverPackage.version
/** 错误记录样本中的服务端版本（与前端构建注入的版本号同源）。 */
const releaseVersion = serverPackage.releaseVersion ?? null
const host = process.env.DSH_WORK_SERVER_HOST ?? '127.0.0.1'
/** 停机时进行中的普通请求的宽限；之后强制断开剩余连接（主要是 SSE 长连接），让收尾得以执行。 */
const SHUTDOWN_CONNECTION_GRACE_MS = 2_000
/** 最后一步等待连接池结束的上限；之后强制断开。仍有查询未完成或连接未归还时，end() 不限时会一直等。 */
const SHUTDOWN_DATABASE_TIMEOUT_SECONDS = 5

async function start() {
  const databaseUrl = process.env.DSH_WORK_DATABASE_URL
  // Sessions, identities and all business data live in PostgreSQL; there is no in-memory mode.
  if (!databaseUrl) throw invalidRequest('必须配置 DSH_WORK_DATABASE_URL：服务端会话与业务数据都保存在 PostgreSQL 中')
  // 授权复核硬超时与 DSH 启动预检预算：非法值必须在数据库迁移和监听端口之前让启动失败。
  const authorizationCheckTimeoutMs = resolveAuthorizationCheckTimeoutMs(process.env.DSH_WORK_AUTHORIZATION_CHECK_TIMEOUT_MS)
  const dshPreflightTimeoutMs = resolveDshPreflightTimeoutMs(process.env.DSH_WORK_DSH_PREFLIGHT_TIMEOUT_MS)
  // 管理端 MCP 发现端到端 deadline；非法值同样在迁移与监听之前拒绝启动。正式 Attempt 的 setup 预算不受影响。
  const mcpInspectionTimeoutMs = resolveMcpInspectionTimeoutMs(process.env.DSH_WORK_MCP_INSPECTION_TIMEOUT_MS)
  // Validate authentication configuration before any database mutation.
  const identityConfiguration = loadStartupIdentityConfiguration()
  const database = createDatabase(serverDatabaseConfiguration(databaseUrl))
  await runMigrations(database)
  // 运行参数（运行参数配置方案 RP-S1）：启动时读入页面保存过的值，之后由保存刷新进程内快照。
  // 钉钉四项在平台配置中保存后清除钉钉配置缓存（dingtalkSettings 在下方创建，回调只在保存时调用）。
  const platformSettings = new PostgresPlatformSettingsService(database, {
    onDingTalkChanged: () => dingtalkSettings.invalidate(),
    // 登录会话有效期（RP-S3）：环境变量只是页面从未保存时的初始值，页面保存后以页面为准。
    ...(process.env.DSH_WORK_SESSION_TTL_SECONDS !== undefined ? { sessionTtlSecondsFromEnvironment: identityConfiguration.sessionTtlSeconds } : {}),
  })
  await platformSettings.load()
  if (identityConfiguration.ignoredLegacySettings?.length) {
    console.warn(`AI Hub 登录已删除，以下旧配置不再读取，可从运行配置中删除：${identityConfiguration.ignoredLegacySettings.join('、')}`)
  }

  // 平台加密凭据（DSH_CREDENTIAL_MASTER_KEY）：钉钉 AppSecret、MCP Bearer Token 与模型厂商密钥共用一个实例；
  // 未配置主密钥时为 undefined，对应功能明确拒绝保存密钥。
  const credentialSecrets = process.env.DSH_CREDENTIAL_MASTER_KEY
    ? new PostgresEncryptedCredentialStore(database, {
        masterKeyBase64: process.env.DSH_CREDENTIAL_MASTER_KEY,
        keyId: process.env.DSH_CREDENTIAL_MASTER_KEY_ID,
      })
    : undefined
  // 钉钉企业内部应用（钉钉接入方案 DT-S1）：配置在管理端“钉钉集成”页填写，AppSecret 以 DSH_CREDENTIAL_MASTER_KEY
  // 加密入库；DSH_WORK_DINGTALK_* 只在页面从未保存过时作为初始配置。未配置时免登接口明确返回不可用；
  // 测试替身不在生产启动中接线。
  const dingtalkSettings = new DingTalkSettingsService(database, {
    deployment: loadDingTalkDeploymentSettings(process.env),
    ...(credentialSecrets ? { credentials: credentialSecrets } : {}),
  })
  await dingtalkSettings.ensureBootstrap()
  // MCP 员工 OAuth（MCP 员工个人授权方案 5.3）：停用员工时也要在提供方撤销令牌，因此先于登录服务构造；
  // 审计与错误记录在其后装配，只在开始监听之后调用。
  // UA22：内网 OAuth 允许 HTTP 的部署开关，按启动配置；生产也可开启，开启时给出警告。
  const mcpOAuthAllowInternalHttp = isMcpOAuthInternalHttpAllowed(process.env)
  if (mcpOAuthAllowInternalHttp) {
    console.warn('DSH_WORK_MCP_OAUTH_ALLOW_INTERNAL_HTTP=true：登记地址在内网的员工 OAuth 连接器可用 HTTP，登录信息与令牌在内网明文传输；建议改为 HTTPS 后关闭')
  }
  const mcpOAuth = credentialSecrets ? new PostgresMcpOAuthService(database, credentialSecrets, {
    allowInternalHttp: mcpOAuthAllowInternalHttp,
    audit: { appendAudit: (...entry) => operations.appendAudit(...entry) },
    reportFailure: failure => {
      void errorRecords.record(mcpOAuthFailureRecord(failure, releaseVersion))
        .catch(error => console.error('error record write failed', error instanceof Error ? error.message : 'unknown'))
    },
  }) : undefined
  const localAuthentication = new LocalAuthService(identityConfiguration, database, dingtalkSettings, {
    sessionTtlSeconds: () => platformSettings.sessionTtlSeconds(),
    ...(mcpOAuth ? { collectGrantRevocation: async (transaction, userId, actorId) => {
      const grants = await mcpOAuth.collectGrants(transaction, { userId })
      return () => void mcpOAuth.revokeGrants(grants, actorId)
    } } : {}),
  })
  const dingtalkAuthentication = new DingTalkAuthService(identityConfiguration, database, dingtalkSettings)
  // 错误记录（错误记录方案 OBS-S1）：服务端 5xx、进程异常与浏览器上报写入同一组表。
  const errorRecords = new PostgresErrorRecordsService(database, {
    resolveStack: createSourceMapStackResolver(process.env.DSH_WORK_SOURCE_MAP_DIR),
    settings: platformSettings,
  })
  installProcessFailureHandlers({ record: input => errorRecords.record(input), release: releaseVersion })
  const router = new Router({
    authenticateApi: portalAuthenticator(localAuthentication),
    onServerFailure: failure => {
      void errorRecords.record(serverFailureRecord(failure, releaseVersion))
        .catch(error => console.error('error record write failed', error instanceof Error ? error.message : 'unknown'))
    },
  })
  const usageAnalytics = new PostgresUsageAnalyticsService(database, resolvePlatformTimezone(process.env.DSH_WORK_TIMEZONE), { settings: platformSettings })
  registerClientErrorRoutes(router, {
    record: input => errorRecords.record(input),
    recordPageViews: (userId, app, views, terminal) => usageAnalytics.recordPageViews(userId, app, views, terminal),
    authenticate: portalAuthenticator(localAuthentication),
    validateOrigin: (request, audience) => validateRequestOrigin(request, identityConfiguration.audiences[audience]),
  })
  registerErrorRecordsRoutes(router, errorRecords, {
    // 请求时才读取（执行能力在启动后段才探测完成）。
    health: async () => ({
      dsh: dshCapability.status === 'available' && (!executionRuntime || (await executionRuntime.health()).status !== 'offline') ? 'available' : 'unavailable',
      executionContainer: await executionContainerStatus(),
      diskLow: await executionDiskLow(),
    }),
  })
  registerUsageAnalyticsRoutes(router, usageAnalytics)
  // 执行容器出站白名单（执行容器出站白名单方案）：修改后立即重写代理读取的白名单文件（EG6）；
  // 出站模块在执行容器启动检查之后才创建（下方），之前保存的修改在它启动时从数据库读入。
  let executionEgress: ExecutionEgress | null = null
  const egressAllowlist = new PostgresEgressAllowlistService(database, {
    onChanged: targets => executionEgress?.setTargets(targets),
  })
  registerEgressAllowlistRoutes(router, egressAllowlist, {
    availability: () => executionEgress?.availability() ?? { available: false, reason: '执行容器不可用' },
  })
  registerPlatformConfigRoutes(router, platformSettings, {
    // 请求时才读取（启动完成后 dataRoot 已确定）。
    diskStatus: async () => {
      const space = await freeSpace(dataRoot)
      return { freeBytes: space.freeBytes, totalBytes: space.totalBytes }
    },
  })
  // 错误记录、页面访问与高频大表清理：启动后与每天一次，按运行参数的保留天数分批删除（默认错误样本 90 天、页面访问 180 天；
  // 已结束登录会话 30 天，模型请求明细、数据防护记录、运行期复权审计 180 天；与工作区清扫分开）。
  const dataRetention = new PostgresDataRetentionService(database, { settings: platformSettings })
  let errorRetentionRun: Promise<void> | null = null
  const purgeErrorRecords = () => {
    if (errorRetentionRun) return
    errorRetentionRun = Promise.all([errorRecords.purgeExpired(), usageAnalytics.purgeExpired(), dataRetention.purgeExpired()])
      .then(([errors, pageViews, tables]) => {
        if (errors.removed > 0 || pageViews.removed > 0 || Object.values(tables).some(count => count > 0)) {
          console.warn('error record retention sweep completed', { errors: errors.removed, pageViews: pageViews.removed, ...tables })
        }
      })
      .catch(error => console.error('error record retention sweep failed', error instanceof Error ? error.message : 'unknown'))
      .finally(() => { errorRetentionRun = null })
  }
  purgeErrorRecords()
  const errorRetentionSweep = setInterval(purgeErrorRecords, 24 * 60 * 60 * 1000)
  errorRetentionSweep.unref()
  registerLocalAuthRoutes(router, localAuthentication)
  registerDingTalkAuthRoutes(router, dingtalkAuthentication, localAuthentication)
  const dingtalkAdministration = new DingTalkAdministrationService(database, dingtalkSettings, {
    manager: dingtalkSettings,
    secret: identityConfiguration.sessionSecret,
    workbenchOrigins: identityConfiguration.audiences.workbench.allowedOrigins,
  })
  registerDingTalkAdminRoutes(router, dingtalkAdministration)
  // 每日离职检查（钉钉接入方案 4.2）：每次检查前读取当前配置，未配置时跳过；单进程部署，进行中的检查由唯一索引互斥。
  const dingtalkDepartureTimer = dingtalkAdministration.startDailyDepartureCheck()
  registerSessionRoutes(router)
  // 钉钉只对员工端提供 corpId（容器内 requestAuthCode 需要），不是秘密，也不暴露 AppKey/AppSecret。
  registerAuthConfigurationRoutes(router, async audience => {
    const dingtalk = audience === 'workbench' ? await dingtalkSettings.current() : null
    return {
      mode: identityConfiguration.mode, localEnabled: true,
      ...(dingtalk ? { dingtalk: { corpId: dingtalk.corpId } } : {}),
    }
  })
  registerIdentityAdministrationRoutes(
    router,
    new IdentityAdministrationService(database),
  )
  registerOrganizationRoutes(router, new PostgresOrganizationService(database))
  registerVisibilityRoutes(router, {
    list: () => listVisibilityOptions(database),
    audience: (visibility, actor) => previewVisibilityAudience(database, visibility, actor),
  })
  // 管理端录入的厂商密钥以 DSH_CREDENTIAL_MASTER_KEY 加密保存；未配置主密钥时不能录入，模型网关也无法转发。
  const modelRepository = new PostgresModelGovernanceRepository(database, credentialSecrets)

  let revocationSweep: RunRevocationSweep | null = null
  let automationSweep: AutomationTriggerSweep | null = null
  let dshInstallation: DshRuntimeInstallation | null = null
  let executionRuntime: AgentRuntimePort | null = null
  let persistentWait: PostgresPersistentWaitService | null = null
  let memoryProposalSweep: NodeJS.Timeout | null = null
  let notificationRetentionSweep: NodeJS.Timeout | null = null
  let promptEnhancementMaintenance: PromptEnhancementPurge | null = null
  let notificationRetentionRun: Promise<void> | null = null
  let dshCapability: CapabilityState = { status: 'not-configured' }
  let pythonCapability: CapabilityState = { status: 'unavailable', code: 'PYTHON_UNAVAILABLE' }
  let attemptContainers: AttemptExecutionContainers | null = null
  let executionContainerCapability: CapabilityState = { status: 'unavailable', code: 'EXECUTION_CONTAINER_UNAVAILABLE' }
  const projectRoot = fileURLToPath(new URL('../..', import.meta.url))
  const dataRoot = resolve(projectRoot, process.env.DSH_WORK_DATA_ROOT ?? '.runtime')
  // 平台内置 Skill 随代码发布；内容与版本锁不一致属于发布缺陷，服务不启动（功能规则 5.5）。
  const builtinSkills = loadBuiltinSkillCatalog(resolve(projectRoot, 'server/config/builtin-skills'))
  // Agent 预置定义同样随代码发布，缺失或格式错误属于发布缺陷，服务不启动（功能规则 5.6、5.7）。
  const skillCreatorPreset = loadSkillCreatorPreset(resolve(projectRoot, 'server/config/agent-presets'))
  const appDeveloperPreset = loadAppDeveloperPreset(resolve(projectRoot, 'server/config/agent-presets'))
  // Android 内部分发：安装包放在数据目录下，GitHub 预发布（android-v*）定时同步过来；
  // DSH_WORK_ANDROID_RELEASE_SYNC=false 时只提供手工放入的版本。
  const androidReleases = new AndroidReleaseStore(resolve(dataRoot, 'mobile-app/android'))
  registerMobileAppRoutes(router, androidReleases)
  const androidRepository = process.env.DSH_WORK_ANDROID_RELEASE_REPOSITORY ?? process.env.DSH_WORK_GITHUB_REPOSITORY
  const androidReleaseSync = androidRepository && process.env.DSH_WORK_ANDROID_RELEASE_SYNC !== 'false'
    ? new AndroidReleaseSync({ repository: androidRepository, store: androidReleases, log: message => console.warn(message) }).start()
    : null
  const skillArtifacts = new SkillArtifactStore(new LocalObjectStorage(resolve(dataRoot, 'skills'), { fileMode: 0o400 }))
  await migrateSkillFilesToFileSystem(database, skillArtifacts)
  // Database migrations and identity initialization above stay fail-closed.
  // Only optional execution capabilities may fail independently.
  // DSH rewrites $DSH_HOME/profiles/acp/cordis.yml on every boot, and Docker can be briefly busy
  // while the deployment recreates containers: retry a bounded number of times so a transient
  // startup race does not leave the whole service on UnavailableRuntime until an operator restarts it.
  // Each attempt is already bounded by preflightDshRuntime (30s) and the Docker backend timeouts,
  // so the attempt count is the retry bound. Do NOT add a total deadline shorter than one attempt:
  // the 2026-11-24 deployment used deadlineMs=20s < 30s, so 2/3 and 3/3 never ran after the first
  // timeout and the service stayed unavailable for ~15 hours.
  const startupProbeAttempts = 3
  const startupProbeRetry = (label: 'dsh' | 'execution-container') => ({
    attempts: startupProbeAttempts,
    delayMs: 2_000,
    onAttemptFailure: (error: unknown, attempt: number) => {
      console.warn(`startup probe ${label} attempt ${attempt}/${startupProbeAttempts} failed: ${redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 500)}`)
    },
    onRecovered: (attempt: number) => {
      console.warn(`startup probe ${label} recovered on attempt ${attempt}/${startupProbeAttempts}`)
    },
  })
  const dsh = await probeExecutionCapability('dsh', async () => {
    const installation = await resolveDshRuntimeInstallation({ projectRoot })
    await preflightDshRuntime(installation, dshPreflightTimeoutMs)
    return installation
  }, error => {
    console.warn(`DSH runtime unavailable; Agent runs are refused until it is fixed and the service restarts: ${redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 500)}`)
  }, startupProbeRetry('dsh'))
  dshCapability = dsh.state
  // 执行隔离阶段 3（方案 4.9）：执行容器为必需。DSH 子进程只经执行容器叠加层运行；
  // 执行容器启动检查失败时不在宿主执行，Runtime 不可用，所有 Agent 运行在创建前明确失败。
  for (const message of removedExecutionSettingWarnings(process.env)) console.warn(message)
  if (dsh.value) {
    const baseInstallation = dsh.value
    const probed = await probeExecutionCapability('execution-container', () => startExecutionContainers(baseInstallation, {
      projectRoot, dataRoot, image: process.env.DSH_WORK_EXECUTION_IMAGE, diskThresholds: () => diskThresholds(platformSettings),
      preflightTimeoutMs: dshPreflightTimeoutMs,
      egress: {
        store: egressAllowlist,
        uploadLimitBytes: () => platformSettings.get('egress.max_upload_mb') * 1024 * 1024,
        hostPorts: [port],
      },
    }), error => {
      console.warn(`execution container unavailable; Agent runs are refused until it is fixed and the service restarts: ${redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 500)}`)
    }, startupProbeRetry('execution-container'))
    if (probed.value) {
      dshInstallation = probed.value.installation
      attemptContainers = probed.value.containers
      executionEgress = probed.value.egress
      attemptContainers.startMaintenance()
      console.warn(`execution container toolchain: ${attemptContainers.toolchain.map(tool => tool.version ? `${tool.id} ${tool.version}` : tool.id).join(', ')}`)
    }
    executionContainerCapability = probed.state
  }
  // 执行隔离 1b②（方案 4.8）：python_execute 在本 Attempt 的执行容器内运行，可用性随执行容器与镜像中的 python3，
  // Skill 声明的依赖按执行镜像实际已安装的包核对。
  const containerPythonRunner = attemptContainers?.toolchain.some(tool => tool.id === 'python3')
    ? new ExecutionContainerPythonRunner(attemptContainers)
    : null
  if (containerPythonRunner) pythonCapability = { status: 'available' }
  // Office 与 PDF 的解析文本只在一次性容器中生成（附件解析方案 4.1）。上传与成果各有 2 个槽位，互不争抢；
  // 容器不可用时上传提示稍后重试，成果照常发布但没有解析文本，恢复后无需重启。
  // 上传的扫描件另用一个识别容器，一次一份（4.8）；成果不识别。
  const createExtractor = (workDirectory: string, recognizeScans = false) => createTextExtractor({
    image: process.env.DSH_WORK_EXECUTION_IMAGE,
    scriptRoot: resolve(projectRoot, 'server/config/execution'),
    workRoot: resolve(dataRoot, workDirectory),
    maxContainers: 2,
    recognizeScans,
  })
  const uploadTextExtractor = createExtractor('upload-extraction', true)
  const artifactTextExtractor = createExtractor('artifact-extraction')
  void uploadTextExtractor.available()
  const conversations = new PostgresConversationRepository(database)
  const authorization = new PostgresAuthorizationService(database, {
    knownBuiltinSkill: builtinSkills.isKnown,
  })
  const content = new PostgresContentService(database, new LocalObjectStorage(resolve(dataRoot, 'storage')), authorization, undefined, undefined, {
    artifactTextExtractor,
    uploadTextExtractor,
  })
  const runs = new PostgresRunRepository(database)
  const tasks = new PostgresTaskRepository(database)
  const taskQueries = new PostgresTaskQueryService(database, tasks, runs)
  // Runtime Adapter 先于依赖 Runtime 的服务构造，执行工具时再回调它们；回调目标在下方构造后登记，
  // 开始监听前核对全部已登记（见 LateBindings）。
  const runtimePorts = new LateBindings<{
    orchestration: RunOrchestrationService
    mcp: PostgresMcpConnectorService
    persistentWait: PostgresPersistentWaitService
    controlledMemory: PostgresControlledMemoryService
    projectTaskTools: ProjectTaskTools
    agentRecommendations: AgentRecommendationService
    userQuestions: AgentUserQuestionService
    plans: AgentPlanService
    knowledge: WeKnoraKnowledgeProvider
    skillSubmissions: SkillSubmissionService
    appShortcuts: PostgresAppShortcutService
  }>({
    orchestration: '运行授权服务',
    mcp: 'MCP Connector 服务',
    persistentWait: '持久化等待服务',
    controlledMemory: '经验迭代服务',
    projectTaskTools: '项目任务工具',
    agentRecommendations: '推荐服务',
    userQuestions: '提问服务',
    plans: '计划服务',
    knowledge: '企业知识检索服务',
    skillSubmissions: 'Skill 提交服务',
    appShortcuts: '个人应用目录服务',
  })
  // 平台模型网关（模型路由方案第 7 节、数据防护方案 DLP-S1）：正式执行的全部模型请求与联网搜索经网关，
  // 用 DSH_CREDENTIAL_MASTER_KEY 加密保存的厂商密钥转发；DSH 只持有 Attempt 短期令牌。只监听本机。
  const dataProtectionStore = new PostgresDataProtectionStore(database)
  const modelGovernanceForPolicy = new ModelGovernanceService(modelRepository)
  const inputPolicy = new DataProtectionInputPreflight({
    store: dataProtectionStore,
    tenantId,
    routeTrustLevel: () => modelGovernanceForPolicy.strictestTrustLevel(),
    onError: message => { console.warn(message) },
  })
  const globalRules = new PostgresAgentGlobalRulesService(database, async text => inspectSavedText(text, await dataProtectionStore.loadPolicy(tenantId)))
  registerAgentGlobalRulesRoutes(router, globalRules)
  // 未配置主密钥时外部厂商的请求失败即关闭（数据防护方案 5.6.2）。
  const modelGatewayDataProtection = new DataProtectionService(
    dataProtectionStore,
    process.env.DSH_CREDENTIAL_MASTER_KEY ? Buffer.from(process.env.DSH_CREDENTIAL_MASTER_KEY, 'base64') : undefined,
  )
  const modelGateway = dshInstallation ? new ModelGateway({
    log: new PostgresModelGatewayRequestLog(database),
    dataProtection: modelGatewayDataProtection,
    credentials: {
      readSecret: async (tenantId, credentialRefId) => {
        if (!credentialSecrets) throw new Error('服务未配置 DSH_CREDENTIAL_MASTER_KEY，无法解析模型厂商密钥')
        return credentialSecrets.readBearerToken(tenantId, credentialRefId)
      },
    },
    host: process.env.DSH_WORK_MODEL_GATEWAY_HOST ?? '127.0.0.1',
    port: Number(process.env.DSH_WORK_MODEL_GATEWAY_PORT ?? 0),
    onError: message => { console.warn(message) },
    headersTimeoutMs: () => platformSettings.get('model.headers_timeout_seconds') * 1000,
  }) : undefined
  if (modelGateway) {
    console.log(`dsh-work model gateway listening on ${await modelGateway.start()}`)
    if (!credentialSecrets) console.warn('未配置 DSH_CREDENTIAL_MASTER_KEY：模型网关无法解析厂商密钥，Agent 运行将以 MODEL_CREDENTIAL_INVALID 失败')
  }
  const dshAdapter: AgentRuntimePort = dshInstallation ? new DshAcpRuntimeAdapter({
    runtimeId: 'runtime-local-01',
    runtimeRoot: resolve(dataRoot, 'dsh-attempts'),
    dshRepository: dshInstallation.home,
    platformSettings,
    runtimeVersion: dshInstallation.version,
    runtimeCommit: dshInstallation.commit,
    protocolVersion: dshInstallation.protocolVersion,
    launchMode: dshInstallation.launchMode,
    process: dshInstallation.process,
    modelGateway,
    // 错误记录定位优化 EL8：运行失败的结构化信息与诊断规则命中写入错误记录（只是平台侧记录，不改执行链路与运行状态）。
    onAttemptFailed: async failure => {
      const input = runtimeFailureRecord({
        runId: failure.manifest.run_id,
        userId: failure.manifest.principal_context?.initiated_by ?? failure.manifest.user_context.user_id,
        errorCode: failure.errorCode, rpcCode: failure.rpcCode, category: failure.category,
        exitCode: failure.exitCode, exitSignal: failure.exitSignal, rules: failure.rules,
      }, releaseVersion)
      if (input) await errorRecords.record(input)
    },
    // 读取网页方案 6.2：网址的数据防护检测（只返回类别）。
    detectDataProtectionCategories: (tenantId, texts) => modelGatewayDataProtection.detectCategories(tenantId, texts),
    authorizeExecution: async manifest => {
      await runtimePorts.require('orchestration').assertCurrentRunAuthorization(manifest)
    },
    authorizationCheckTimeoutMs,
    authorizationToolProbeTimeoutMs: authorizationToolProbeTimeoutMs(authorizationCheckTimeoutMs),
    mcpInspectionTimeoutMs,
    disabledBuiltinTools: async () => (await operations.getRuntimePolicy('runtime-local-01')).disabledTools ?? [],
    disabledBuiltinSkills: async () => (await operations.getRuntimePolicy('runtime-local-01')).disabledBuiltinSkills ?? [],
    resolveMcpConnections: async manifest => runtimePorts.require('mcp').resolveRuntimeConnections(manifest),
    recordMcpStartupSkips: async (manifest, connectorIds) => {
      await runtimePorts.require('mcp').recordMcpStartupSkips(manifest, connectorIds)
    },
    recordMcpInvocation: async (manifest, invocation) => {
      await runtimePorts.require('mcp').recordMcpInvocation(manifest, invocation)
    },
    finalizeMcpInvocationAudit: async manifest => {
      await runtimePorts.require('mcp').finalizeMcpInvocationAudit(manifest)
    },
    permissionDecision: async (_request, manifest, context) => {
      const persistentWait = runtimePorts.optional('persistentWait')
      return persistentWait ? persistentWait.decidePermission(manifest, context) : 'reject_once'
    },
    proposeMemory: (input, manifest, signal) => runtimePorts.require('controlledMemory')
      .proposeFromAttempt(input as { kind: 'preference' | 'experience'; title: string; content: string }, manifest, signal),
    projectTaskTool: async (name, input, manifest, signal) => {
      const tools = runtimePorts.require('projectTaskTools')
      try {
        if (name === 'project_tasks_list') return await tools.list(input, manifest, signal)
        if (name === 'project_task_get') return await tools.get(input, manifest, signal)
        if (name === 'project_task_create') return await tools.create(input, manifest, signal)
        if (name === 'project_task_mark_done') return await tools.markDone(input, manifest, signal)
        return await tools.update(input, manifest, signal)
      } catch (error) {
        mapProjectTaskToolError(error)
      }
    },
    agentRecommendationTool: async (name, input, manifest, signal) => {
      const recommendations = runtimePorts.require('agentRecommendations')
      return name === 'list_colleague_agents'
        ? recommendations.listColleagues(manifest, signal)
        : recommendations.recommend(manifest, input, signal)
    },
    proposePlanTool: async (input, manifest, signal) => runtimePorts.require('plans').propose(manifest, input, signal),
    askUserTool: async (input, manifest, signal) => runtimePorts.require('userQuestions').ask(manifest, input, signal),
    knowledgeSearchTool: async (input, manifest, callNumber, signal) => {
      const provider = runtimePorts.require('knowledge')
      if (!provider.searchForTool) throw new Error('企业知识检索服务尚未就绪')
      if (!manifest.session_id || !manifest.agent_version_id) throw new Error('知识检索工具只用于员工发起的对话')
      return provider.searchForTool({
        runId: manifest.run_id, attemptId: manifest.attempt_id, sessionId: manifest.session_id,
        // 群聊的范围是群里添加的知识库，每次重新核对在职成员是否都能看（GC-S4）。
        ...(manifest.group_context && manifest.workspace_id ? { workspaceId: manifest.workspace_id } : {}),
        userId: manifest.user_context.user_id, agentVersionId: manifest.agent_version_id, traceId: manifest.trace_id ?? `trace-${manifest.run_id}`,
        query: String(input['query'] ?? ''),
        ...(Array.isArray(input['knowledgeBaseNames']) ? { knowledgeBaseNames: input['knowledgeBaseNames'] as string[] } : {}),
        callNumber,
        signal,
      })
    },
    skillCreationTool: async (name, input, manifest, workspaceDirectory) => {
      const submissions = runtimePorts.require('skillSubmissions')
      return name === 'list_available_skills'
        ? submissions.listAvailableSkills(manifest, input)
        : submissions.saveDraft(manifest, input, workspaceDirectory)
    },
    appShortcutTool: async (name, input, manifest, signal) => {
      const shortcuts = runtimePorts.require('appShortcuts')
      return name === 'app_shortcut_save'
        ? shortcuts.saveFromTool(manifest, input, signal)
        : shortcuts.removeFromTool(manifest, input, signal)
    },
    prepareSkillInstallation: (manifest, signal) => installationService.prepare(manifest, signal),
    inspectAdminState: (input, manifest, signal) => assistantService.inspectState(input, manifest, signal),
    proposeAdminTask: (input, manifest, signal) => assistantService.proposeTask(input, manifest, signal),
    prepareAdminAction: (input, manifest, signal) => assistantService.prepareAction(input, manifest, signal),
    loadSkillArtifact: skill => skillArtifacts.readRuntimeArtifact(skill.artifact_ref!, skill.files ?? [], skill.instructions_sha256!),
    recordSkillActivation: (manifest, skill, digest, source) => installationService.recordActivation(manifest, skill, digest, source),
    recordPythonExecution: (manifest, skillId, entry, succeeded) => installationService.recordPythonExecution(manifest, skillId, entry, succeeded),
    loadRuntimeOriginal: (manifest, fileId) => content.readRuntimeOriginal(manifest, fileId),
    collectArtifacts: (manifest, workspaceDirectory) => content.publishRuntimeArtifacts({ manifest, workspaceDirectory }),
    operationLifecycle: manifest => ({
      async begin(input) {
        const parameterDigest = taskOperationParameterDigest(input.parameters)
        const accepted = await tasks.acceptOperation({
          tenantId: manifest.user_context.tenant_id,
          taskId: manifest.task_id,
          runId: manifest.run_id,
          attemptId: manifest.attempt_id,
          operationKey: platformToolOperationKey(input.toolName, parameterDigest, manifest.attempt_id),
          actionType: 'platform-tool-write',
          actionRef: input.toolName,
          parameterDigest,
          receipt: { callId: input.callId },
        })
        return { ...accepted.operation, execute: accepted.created }
      },
      async resolve(input) {
        await tasks.resolveOperation({
          tenantId: manifest.user_context.tenant_id,
          operationId: input.operationId,
          status: input.status,
          receipt: JSON.parse(JSON.stringify(input.receipt)) as JsonObject,
          errorCode: input.errorCode,
        })
      },
    }),
    ...(containerPythonRunner ? { executePython: (input, manifest, workspace, signal) => containerPythonRunner.execute(input, manifest, workspace, signal) } : {}),
    ...(attemptContainers ? {
      remoteExecution: attemptContainers,
      ...(executionEgress ? { egress: executionEgress } : {}),
      recordContainerCommand: async (manifest, audit) => {
        await operations.appendAudit(
          'system',
          'run.container.command',
          manifest.run_id,
          audit.exitCode === 0 || audit.exitCode === 1 ? 'success' : 'failed',
          manifest.trace_id ?? manifest.run_id,
          `${audit.executable} · 退出码 ${audit.exitCode ?? (audit.timedOut ? '超时' : audit.aborted ? '已取消' : '无')} · ${audit.durationMs} ms · 输出 ${audit.stdoutBytes}/${audit.stderrBytes} 字节${audit.truncated ? '（已截断）' : ''} · ${audit.summary}`,
        )
      },
    } : {}),
  }) : new UnavailableRuntime('runtime-local-01', dsh.value ? 'execution-container' : 'dsh')
  const runtime = new CapabilityGuardedRuntime(dshAdapter, pythonCapability)
  executionRuntime = runtime
  const workspaceMembers = new PostgresWorkspaceMemberService(database, authorization)
  const workspaceLifecycle = new PostgresWorkspaceLifecycleService(database)
  const workspaceActivity = new PostgresWorkspaceActivityService(database, new PostgresWorkspaceService(database))
  const workspaceUsage = new PostgresWorkspaceUsageService(database, new PostgresWorkspaceService(database), authorization)
  const operations = new PostgresOperationsService(
    database,
    runtime,
    authorization,
    'local-password',
    builtinSkills,
  )
  const runtimePolicy = await operations.getRuntimePolicy('runtime-local-01')
  await runtime.configureScheduling(runtimePolicy.schedulingStatus)
  const mcpOAuthCallback = mcpOAuthCallbackUrl(identityConfiguration.audiences.workbench.defaultOrigin)
  const mcpService = runtimePorts.provide('mcp', new PostgresMcpConnectorService(
    database, runtime, operations, credentialSecrets, {}, mcpOAuth, mcpOAuthCallback, mcpOAuthAllowInternalHttp,
  ))
  const mcpOAuthClients = new PostgresMcpOAuthClientService(database, mcpService, {
    callbackUrl: mcpOAuthCallback, audit: operations, allowInternalHttp: mcpOAuthAllowInternalHttp,
    ...(credentialSecrets ? { credentialSecrets } : {}), ...(mcpOAuth ? { oauth: mcpOAuth } : {}),
  })
  // 内置工具由代码注册表管理；启动时尽力比对 DSH 当前工具目录，结果只用于 Runtime 详情展示，
  // 执行能力不可用不阻止核心 API 启动。
  let builtinCatalog: BuiltinToolStatus['catalog'] = null
  void runtime.listTools?.().then(tools => {
    builtinCatalog = { checkedAt: new Date().toISOString(), missingTools: missingDshBuiltinTools(tools.map(tool => tool.id)) }
    if (builtinCatalog.missingTools.length) console.warn('DSH profile is missing built-in tools:', builtinCatalog.missingTools)
  }).catch(error => {
    builtinCatalog = { checkedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) }
    console.warn('DSH built-in tool catalog check skipped:', error)
  })
  // 启动检查通过后仍复查执行镜像：镜像被删除时报告不可用，重新拉取后自动恢复（结果按短间隔缓存）。
  const currentExecutionContainerCapability = async (): Promise<CapabilityState> =>
    executionContainerCapability.status === 'available' && attemptContainers && !(await attemptContainers.imageAvailable())
      ? { status: 'unavailable', code: 'EXECUTION_CONTAINER_UNAVAILABLE' }
      : executionContainerCapability
  const executionContainerStatus = async () => (await currentExecutionContainerCapability()).status === 'available' ? 'available' as const : 'unavailable' as const
  // 方案 4.7：执行容器可用时报告数据卷剩余空间是否低于阈值（低时不运行命令）。
  const executionDiskLow = async () => attemptContainers
    ? (await freeSpace(dataRoot, diskThresholds(platformSettings)).catch(() => null))?.low ?? false
    : false
  const builtinToolStatus = async (): Promise<BuiltinToolStatus> => ({
    tools: builtinToolsWithParameters(platformSettings.get('web_fetch.max_per_attempt')),
    disabledTools: [...(await operations.getRuntimePolicy('runtime-local-01')).disabledTools],
    catalog: builtinCatalog,
    executionContainer: { status: await executionContainerStatus(), ...((await executionDiskLow()) ? { diskLow: true } : {}) },
  })
  const skills = new PostgresSkillService(database, operations, skillArtifacts)
  // C7 only inspects execution capability; it never starts a Worker/model call.
  const checkInstallationRuntime = async (references: string[], requiredPackages: string[]) => {
    await runtime.assertAvailable()
    const health = await runtime.health()
    if (health.status === 'offline' || !health.acceptingRuns) throw new ExecutionCapabilityUnavailableError('dsh')
    if (references.includes('python_execute@1.0.0') && pythonCapability.status !== 'available') throw new ExecutionCapabilityUnavailableError('python')
    const configuredPackages = new Set(pythonPackages.map(normalizePythonPackageName))
    if (requiredPackages.some(name => !configuredPackages.has(normalizePythonPackageName(name)))) {
      throw new RequestError(503, 'SKILL_DEPENDENCIES_UNAVAILABLE', '声明的 Python 依赖未配置并验证，当前不可发布')
    }
  }
  skills.setPublicationAvailabilityChecker(checkInstallationRuntime)
  const agents = new PostgresAgentService(database, skills, mcpService)
  // 企业知识库（功能规则第 11 节）：连接由管理端配置（WK-S3），API Key 加密保存；部署配置 WEKNORA_*
  // 只在管理员保存 API Key 之前提供初始连接。执行前检索、员工端与管理端共用同一连接，保存后立即生效。
  const knowledgeConnection = new PostgresKnowledgeConnection(database, {
    timeouts: () => ({ searchMs: platformSettings.get('knowledge.search_timeout_seconds') * 1000, uploadMs: platformSettings.get('knowledge.upload_timeout_seconds') * 1000 }),
    credentials: credentialSecrets,
    bootstrap: process.env.WEKNORA_BASE_URL && process.env.WEKNORA_API_KEY
      ? {
          baseUrl: process.env.WEKNORA_BASE_URL,
          apiKey: process.env.WEKNORA_API_KEY,
          embeddingModelId: process.env.WEKNORA_EMBEDDING_MODEL_ID || undefined,
        }
      : undefined,
  })
  await knowledgeConnection.ensureBootstrap()
  const knowledgeRetrievalMonitor = new PostgresKnowledgeRetrievalMonitor(
    database, errorRecords, resolvePlatformTimezone(process.env.DSH_WORK_TIMEZONE), releaseVersion,
  )
  const knowledge = runtimePorts.provide('knowledge',
    new WeKnoraKnowledgeProvider(database, knowledgeConnection, operations, runs, knowledgeRetrievalMonitor),
  )
  const knowledgeBases = new PostgresKnowledgeBaseService(database, operations, knowledgeConnection, credentialSecrets)
  const knowledgeAdmin = new PostgresKnowledgeAdminService(database, operations, knowledgeConnection, credentialSecrets)
  const promptEnhancements = process.env.DSH_PROMPT_ENHANCEMENT_HMAC_KEY
    ? new PromptEnhancementService(database, process.env.DSH_PROMPT_ENHANCEMENT_HMAC_KEY)
    : undefined
  if (promptEnhancements) {
    promptEnhancementMaintenance = new PromptEnhancementPurge(promptEnhancements)
    promptEnhancementMaintenance.start()
  }
  const controlledMemory = runtimePorts.provide('controlledMemory', new PostgresControlledMemoryService(database, authorization, operations))
  memoryProposalSweep = setInterval(() => {
    void controlledMemory.purgeExpiredProposals().catch(error => {
      console.error('Expired memory proposal cleanup failed:', error)
    })
  }, 6 * 60 * 60 * 1000)
  memoryProposalSweep.unref()
  const workspaceAgentMembers = new PostgresWorkspaceAgentMemberService(database, authorization, agents)
  // 项目空间 S1：任务线程端口供编排使用，编排构造后再接回启动执行能力。
  const projects = new PostgresProjectService(database, workspaceAgentMembers)
  runtimePorts.provide('projectTaskTools', new ProjectTaskTools(projects, database))
  const agentRecommendations = runtimePorts.provide('agentRecommendations', new AgentRecommendationService(database, agents, authorization))
  conversations.setRecommendationReader(agentRecommendations)
  const agentQuestions = runtimePorts.provide('userQuestions', new AgentUserQuestionService(database))
  conversations.setUserQuestionReader(agentQuestions)
  conversations.setPlanReader(runtimePorts.provide('plans', new AgentPlanService(database)))
  // MCP 员工个人授权：用户中心“已连接的应用”与回答下方的跳过列表。
  const mcpUserConnections = new PostgresMcpUserConnectionService(database, userId => listAgentMcpUsage(database, userId), credentialSecrets, operations, {}, mcpOAuth)
  const mcpAuthorizations = new PostgresMcpOAuthAuthorizationService(database, mcpUserConnections, {
    workbenchOrigin: identityConfiguration.audiences.workbench.defaultOrigin, operations, allowInternalHttp: mcpOAuthAllowInternalHttp,
    ...(credentialSecrets ? { credentialSecrets } : {}), ...(mcpOAuth ? { oauth: mcpOAuth } : {}),
  })
  conversations.setMcpSkipReader(mcpUserConnections)
  // AG-03：仓库先建，orchestration 的执行前复核用它反查任务状态（暂停/停用兜底）。
  const automationRepository = new PostgresAutomationRepository(database)
  const autoReplies = new PostgresGroupAutoReplyService(database, { idleWaitMinutes: () => platformSettings.get('auto_reply.idle_wait_minutes') })
  const orchestration = runtimePorts.provide('orchestration', new RunOrchestrationService(
    runs,
    conversations,
    new ModelGovernanceService(modelRepository),
    runtime,
    content,
    operations,
    agents,
    knowledge,
    authorization,
    // TW-10：团队会话 @Agent 触发经成员关联解析固定版本。
    {
      agentMembers: workspaceAgentMembers,
      agentQuestions,
      agentRecommendations,
      autoReplies,
      automationMaxConcurrent: () => platformSettings.get('automation.max_concurrent'),
      automationStatusLookup: runId => automationRepository.automationStatusForRun(runId),
      // 领取后、恢复前与每次工具调用时复核 MCP 连接仍有效。
      toolChecks: {
        assertPinnedConnections: pins => mcpService.assertPinnedConnections(pins),
      },
      tasks,
      memory: controlledMemory,
      projectTasks: projects,
      timezone: resolvePlatformTimezone(process.env.DSH_WORK_TIMEZONE),
      builtinSkills,
      globalRules,
      // MR-S3：运行结束时按模型网关的逐次请求记录写入用量（实际模型、请求次数、缓存读写）。
      inputPolicy,
      ...(modelGateway ? { modelUsage: new ModelGatewayUsageMeter(new PostgresModelGatewayRequestLog(database)) } : {}),
      ...(promptEnhancements ? { promptEnhancementService: promptEnhancements } : {}),
    },
  ))
  projects.attachRunStarter(orchestration)
  persistentWait = new PostgresPersistentWaitService(database, runs, {
    reauthorize: manifest => orchestration.assertWaitingRunAuthorization(manifest),
    enqueue: (run, manifest) => orchestration.enqueueResumedAttempt(run, manifest),
  }, dsh.value?.version ?? 'unavailable', { enabled: persistentApprovalsEnabled(process.env.DSH_WORK_PERSISTENT_APPROVALS) })
  runtimePorts.provide('persistentWait', persistentWait)
  orchestration.setPersistentWaitService(persistentWait)
  persistentWait.start()
  const pythonPackages = containerPythonRunner && attemptContainers ? [...attemptContainers.pythonPackages] : []
  const pythonModules = containerPythonRunner && attemptContainers ? attemptContainers.pythonModules : null
  // 依赖登记（2026-11-04）：按当前执行镜像复查已发布 Skill 的 Python 依赖；缺包的在管理端标出并在运行前被拒绝。
  skills.setPythonEnvironment(containerPythonRunner && attemptContainers ? { image: attemptContainers.image, packages: pythonPackages, modules: pythonModules } : null)
  await skills.recheckPublishedPythonDependencies().catch(error => console.error('skill python dependency recheck failed', error))
  // Skill 创建专家：草稿用与安装相同的包规则与 Python 环境核对（功能规则 5.6）。
  const skillSubmissions = runtimePorts.provide('skillSubmissions', new SkillSubmissionService({
    database, skills, authorization, artifactStore: skillArtifacts, builtinSkills,
    pythonSandboxAvailable: Boolean(containerPythonRunner), pythonPackages, pythonModules,
  }))
  conversations.setSkillDraftReader(skillSubmissions)
  registerSkillSubmissionRoutes(router, skillSubmissions)
  registerSkillSubmissionReviewRoutes(router, new SkillSubmissionReviewService({
    database, skills, artifactStore: skillArtifacts, audit: operations,
  }))
  const installationService: AdminSkillInstallationService = new AdminSkillInstallationService(database, orchestration, authorization, acquireSkillSource, Boolean(containerPythonRunner), pythonPackages, skillArtifacts, checkInstallationRuntime, pythonModules)
  const assistantService = new AdminAssistantService(database, orchestration, authorization, installationService, skills, agents, operations)
  skills.setPackageTester((userId, skill, prompt) => installationService.testPackage(userId, skill, prompt))
  skills.setPackageTestLifecycle({
    start: (userId, skill, prompt) => installationService.startPackageTest(userId, skill, prompt),
    progress: (userId, skill, runId) => installationService.packageTestProgress(userId, skill, runId),
  })
  registerAssistantRoutes(router, assistantService)
  registerSkillInstallationRoutes(router, installationService)
  const restartRecovery = await orchestration.recoverAfterServiceRestart()
  await persistentWait.reconcileOrphans()
  // EX-02：为旧成果补写原文解析，使其可在后续对话中“继续修改”；失败只记录，不阻断启动。
  await content.backfillArtifactExtractions()
    .then(result => { if (result.extracted > 0) console.warn('artifact extraction backfill completed', result) })
    .catch(error => console.error('artifact extraction backfill failed', error))
  // 2b-3：二进制成果补解析在后台进行，不阻塞启动；容器失败的批次留待下次启动。
  void content.backfillBinaryArtifactExtractions()
    .then(result => { if (result.extracted > 0 || result.failed > 0) console.warn('binary artifact extraction backfill completed', result) })
    .catch(error => console.error('binary artifact extraction backfill failed', redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 500)))
  // 执行隔离 4.7：启动后与每 6 小时按回收规则清扫 Attempt 工作区（含历史目录），不阻塞启动。
  let workspaceSweep: NodeJS.Timeout | null = null
  if (dshAdapter instanceof DshAcpRuntimeAdapter) {
    const adapter = dshAdapter
    const sweepWorkspaces = () => void adapter.sweepAttemptWorkspaces()
      .then(result => { if (result.removed > 0) console.warn('attempt workspace sweep completed', result) })
      .catch(error => console.error('attempt workspace sweep failed', redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 500)))
    sweepWorkspaces()
    workspaceSweep = setInterval(sweepWorkspaces, 6 * 60 * 60 * 1000)
    workspaceSweep.unref()
  }
  if (restartRecovery.failed > 0 || restartRecovery.settled > 0 || restartRecovery.resumedQueued > 0) {
    console.warn('service restart recovery completed', restartRecovery)
  }
  const assistantRecovery = await assistantService.recoverInterruptedActions()
  if (assistantRecovery.inspected > 0) {
    console.warn('admin assistant action recovery completed', assistantRecovery)
  }
  // 1A-T5: 进程内撤权事件消费循环，与调度器同一生命周期（启动即开始、关停即停止）。
  revocationSweep = new RunRevocationSweep(database, runs, orchestration, authorization)
  revocationSweep.start()
  // AG-03：自动任务扫描与编排同一生命周期；pg advisory lock 保证
  // 单一调度所有者，第二个进程实例自动不启动扫描。
  const automationService = new AutomationService(
    database,
    automationRepository,
    conversations,
    runs,
    orchestration,
    authorization,
    agents,
    content,
    operations,
    defaultAutomationConfig,
    inputPolicy,
  )
  const agentRoutineService = new AgentRoutineService(
    database, authorization, runs, orchestration, conversations, operations, inputPolicy,
  )
  automationSweep = new AutomationTriggerSweep(
    database, automationRepository, automationService, defaultAutomationConfig, agentRoutineService, projects,
  )
  await automationSweep.start()
  orchestration.startAutoReplies()
  registerAutomationRoutes(router, automationService)
  registerAgentRoutineRoutes(router, agentRoutineService)
  registerAgentRoutineRecipientRoutes(router, agentRoutineService)
  registerTaskExecutionRoutes(router, taskQueries, orchestration, authorization)
  registerTaskOperationAdminRoutes(router, tasks, authorization)
  registerPersistentApprovalRoutes(router, persistentWait, authorization)
  registerAdminExperienceIterationRoutes(router, controlledMemory, authorization)
  registerConversationRoutes(router, conversations, orchestration, runs, agents, authorization, operations, skills, workspaceAgentMembers, autoReplies)
  registerContentRoutes(router, content, authorization, workspaceAgentMembers)
  registerSkillCategoryRoutes(router)
  registerWorkspaceMemberRoutes(router, workspaceMembers, authorization)
  registerWorkspaceLifecycleRoutes(router, workspaceLifecycle, authorization)
  registerGroupAutoReplyRoutes(router, new PostgresAutoReplySettingsService(database, () => orchestration.wakeAutoReplies()), autoReplies, authorization)
  registerWorkspaceActivityRoutes(router, workspaceActivity, authorization)
  registerDingTalkBindingRoutes(router, new PostgresDingTalkSelfBindingService(database, dingtalkSettings))
  registerMcpConnectionRoutes(router, mcpUserConnections, mcpAuthorizations)
  const conversationTargets = new PostgresConversationTargetService(database, agents)
  registerConversationTargetRoutes(router, conversationTargets, authorization)
  registerConversationDeletionRoutes(router, new PostgresConversationDeletionService(conversations, conversationTargets), {
    authorization,
    audit: (...args) => operations.appendAudit(...args),
  })
  const userNotifications = new PostgresUserNotificationService(database, { settings: platformSettings })
  registerUserNotificationRoutes(router, userNotifications, authorization)
  const appShortcuts = runtimePorts.provide('appShortcuts', new PostgresAppShortcutService(database))
  registerAppShortcutRoutes(router, appShortcuts, authorization)
  registerKnowledgeRoutes(router, knowledgeBases, authorization)
  registerWorkspaceKnowledgeRoutes(router, new PostgresWorkspaceKnowledgeService(database, operations, knowledgeConnection), authorization)
  registerKnowledgeAdminRoutes(router, knowledgeAdmin)
  // 员工端语音输入（语音输入方案 4.2）：连接设置在「模型治理 → 语音识别」，API Key 以 DSH_CREDENTIAL_MASTER_KEY 加密入库；
  // DSH_WORK_SPEECH_* 只在管理员保存 API Key 之前提供初始连接（总开关默认开启，填了 Key 即生效）。
  const speechSettings = new PostgresSpeechSettings(database, {
    credentials: credentialSecrets,
    bootstrap: process.env.DSH_WORK_SPEECH_API_KEY
      ? {
          apiKey: process.env.DSH_WORK_SPEECH_API_KEY,
          model: process.env.DSH_WORK_SPEECH_MODEL || undefined,
          wsUrl: process.env.DSH_WORK_SPEECH_WS_URL || undefined,
        }
      : undefined,
  })
  await speechSettings.ensureBootstrap()
  const speechUsage = new PostgresSpeechUsageStore(database)
  registerSpeechAdminRoutes(router, new PostgresSpeechAdminService(database, operations, speechSettings, speechUsage, platformSettings, credentialSecrets))
  // 员工端流式语音（语音输入方案 3、4.1）：识别文字只回员工端填入输入框，再经既有发送链路提交，不另建模型调用。
  const speechSessions = new SpeechSessionManager({
    provider: new DashScopeAsrProvider(),
    maxDurationSeconds: () => platformSettings.get('speech.max_duration_seconds'),
    recordUsage: input => speechUsage.record(input),
    recordError: input => errorRecords.record(speechFailureRecord(input, releaseVersion)),
  })
  registerSpeechRoutes(router, {
    available: async () => Boolean(await speechSettings.upstream()),
    maxDurationSeconds: () => platformSettings.get('speech.max_duration_seconds'),
  }, authorization)
  registerPromptEnhancementRoutes(router, promptEnhancements, orchestration?.promptEnhancements, authorization,
    orchestration ? (runId, userId) => orchestration!.cancel(runId, userId) : undefined)
  // 站内通知 NC-S4：启动后与每天按运行参数的保留天数（默认 90 天）清扫一次更早的通知，不阻塞启动；清扫可重复执行。
  const purgeNotifications = () => {
    // 上一轮还没结束时不重叠；关闭服务时等进行中的一轮结束再关数据库。
    if (notificationRetentionRun) return
    notificationRetentionRun = userNotifications.purgeExpired()
      .then(result => { if (result.removed > 0) console.warn('user notification retention sweep completed', result) })
      .catch(error => console.error('user notification retention sweep failed', error))
      .finally(() => { notificationRetentionRun = null })
  }
  purgeNotifications()
  notificationRetentionSweep = setInterval(purgeNotifications, 24 * 60 * 60 * 1000)
  notificationRetentionSweep.unref()
  registerWorkspaceTimelineRoutes(router, new PostgresWorkspaceTimelineService(database, new PostgresWorkspaceService(database), agentQuestions, agentRecommendations, autoReplies), authorization)
  registerWorkspaceUsageRoutes(router, workspaceUsage, authorization)
  registerWorkspaceAgentMemberRoutes(router, workspaceAgentMembers, authorization)
  registerProjectRoutes(router, projects, authorization)
  registerOperationsRoutes(router, operations, new PostgresGrantReconciliationService(database, operations))
  registerDataProtectionRoutes(router, new PostgresDataProtectionAdminService(database, resolvePlatformTimezone(process.env.DSH_WORK_TIMEZONE)), 'postgres', authorization)
  registerModelUsageRoutes(router, new PostgresModelUsageService(database, resolvePlatformTimezone(process.env.DSH_WORK_TIMEZONE)))
  registerAgentRoutes(router, agents, new PostgresAgentAccessService(database))
  registerAgentModelRoutes(router, modelGovernanceForPolicy, authorization)
  const agentValidation = new PostgresAgentValidationService(database, agents, skills, orchestration, mcpService)
  // 启动收敛：重启前尚未取得 Run 的验证案例标为“服务重启中断”，可单独重跑；
  // 已在运行的案例 Run 由重启恢复收敛，读取验证时折叠为同一状态。
  const validationRecovery = await agentValidation.recoverInterruptedValidations()
  if (validationRecovery.interrupted > 0) console.warn('agent validation recovery completed', validationRecovery)
  // 功能规则 5.6（SKC-05）：环境中还没有专家时预置未发布草稿；写库失败只记录，不阻止启动。
  try {
    const seeded = await seedSkillCreatorDraft(database, agents, agentValidation, skillCreatorPreset)
    if (seeded.status !== 'skipped') console.info('skill creator preset', seeded)
    else if (seeded.reason === 'no_admin') console.warn('skill creator preset skipped: 没有可用的本地平台管理员，下次启动重试')
  } catch (error) {
    console.warn('skill creator preset skipped:', error instanceof Error ? error.message : error)
  }
  // 功能规则 5.7（APD-01）：默认预置应用开发专家的未发布草稿；写库失败只记录，不阻止启动。
  try {
    const seeded = await seedAppDeveloperDraft(database, agents, agentValidation, appDeveloperPreset)
    if (seeded.status !== 'skipped') console.info('app developer preset', seeded)
    else if (seeded.reason === 'no_admin') console.warn('app developer preset skipped: 没有可用的本地平台管理员，下次启动重试')
  } catch (error) {
    console.warn('app developer preset skipped:', error instanceof Error ? error.message : error)
  }
  registerAgentValidationRoutes(router, agents, agentValidation, new PostgresAgentRunHistory(database))
  registerSkillRoutes(router, skills, async () => builtinSkills.status((await operations.getRuntimePolicy('runtime-local-01')).disabledBuiltinSkills))
  registerToolRoutes(router, mcpService, builtinToolStatus)
  registerMcpOAuthClientRoutes(router, mcpOAuthClients)
  registerWorkbenchAgentRoutes(router, agents, authorization)
  // 添加模型时的厂商模型下拉：用平台加密保存的密钥请求厂商 /models，密钥不出后端；未配置主密钥时接口明确拒绝。
  const providerModelCatalog = credentialSecrets
    ? new HttpProviderModelCatalog({ readSecret: (tenantId, credentialRefId) => credentialSecrets.readBearerToken(tenantId, credentialRefId) })
    : undefined
  registerModelGovernanceRoutes(router, new ModelGovernanceService(modelRepository, undefined, providerModelCatalog), authorization)

  router.get('/health/live', () => ({
    status: 'ok',
    service: 'dsh-work',
    version: serverVersion,
  }))

  router.get('/health/ready', async () => {
    // Configured authentication was validated before listen. Runtime availability
    // is intentionally separate; a DB outage never reports core readiness.
    try {
      await checkDatabase(database)
      return { status: 'ready', core: true, executionCapabilities: { dsh: dshCapability, python: pythonCapability, executionContainer: await currentExecutionContainerCapability() } }
    } catch {
      return httpResult(503, { status: 'not-ready', core: false, code: 'DATABASE_UNAVAILABLE' })
    }
  })

  // 浏览器初始化向导第一步（见 docs/release/local-authentication.md）：只返回状态与锁定版本，不含路径。
  registerLocalSetupRoutes(router, localAuthentication, async () => {
    const databaseInfo = await checkDatabase(database).catch(() => null)
    const disk = await freeSpace(dataRoot, diskThresholds(platformSettings)).catch(() => null)
    return {
      database: databaseInfo ? { status: 'available', version: databaseInfo.serverVersion } : { status: 'unavailable' },
      dsh: dsh.value && dshCapability.status === 'available'
        ? { status: 'available', version: dsh.value.version, commit: dsh.value.commit }
        : { status: dshCapability.status === 'available' ? 'unavailable' : dshCapability.status },
      executionContainer: { status: (await currentExecutionContainerCapability()).status },
      disk: disk ? { status: disk.low ? 'low' : 'available', freeBytes: disk.freeBytes } : { status: 'unavailable' },
      credentialKey: { status: credentialSecrets ? 'configured' : 'missing' },
    }
  })
  // Public and unauthenticated (nginx exposes it for release checks): statuses only.
  // Runtime versions, commits, paths and run counts stay behind the admin health API.
  router.get('/health', async () =>
    envelope('system', {
      service: 'dsh-work-server',
      status: 'ok',
      executionCapabilities: {
        dsh: { status: dshCapability.status },
        python: { status: pythonCapability.status },
        executionContainer: { status: await executionContainerStatus(), ...((await executionDiskLow()) ? { diskLow: true } : {}) },
        fileExtraction: { status: await uploadTextExtractor.available() ? 'available' : 'unavailable' },
      },
      dshRuntime: {
        status: executionRuntime ? (await executionRuntime.health()).status : dshInstallation ? 'connected' : 'not-configured',
      },
      database: { status: (await checkDatabase(database)).ok ? 'ok' : 'unavailable' },
    }, 'postgres'),
  )

  runtimePorts.assertComplete()
  knowledgeRetrievalMonitor.start()
  const server = createServer((request, response) => void router.handle(request, response))
  const speechStream = attachSpeechStream(server, {
    sessions: speechSessions,
    audience: identityConfiguration.audiences.workbench,
    authenticate: portalAuthenticator(localAuthentication),
    authorizeWorkbench: input => authorization.authorizeWorkbench(input),
    upstream: () => speechSettings.upstream(),
  })
  server.listen(port, host, () => {
    console.log(`dsh-work server listening on http://${host}:${port}`)
  })

  const shutdown = async () => {
    startShutdownDeadlines(database)
    // 已升级的 WebSocket 不会被 closeAllConnections() 断开，也会让 server.close() 的回调一直等：先关语音会话（最多 1 秒）。
    await Promise.race([speechStream.closeAll(), new Promise(resolve => setTimeout(resolve, 1_000).unref())])
      .catch(error => console.error('speech shutdown failed', error instanceof Error ? error.message : 'unknown'))
    server.close(() => {
      for (const timer of [
        dingtalkDepartureTimer, memoryProposalSweep, notificationRetentionSweep, errorRetentionSweep, androidReleaseSync, workspaceSweep,
      ]) if (timer) clearInterval(timer)
      void closeInOrder([
        ['automation sweep', () => automationSweep?.close()],
        ['revocation sweep', () => revocationSweep?.close()],
        ['persistent wait', () => persistentWait?.close()],
        ['orchestration', () => orchestration.close()],
        ['model gateway', () => modelGateway?.stop()],
        ['upload extraction', () => uploadTextExtractor.close()],
        ['artifact extraction', () => artifactTextExtractor.close()],
        ['attempt containers', () => attemptContainers?.close()],
        // 检索观测由执行中的任务写入，排在任务之后。
        ['knowledge retrieval monitor', () => knowledgeRetrievalMonitor.close()],
        // 过期数据清理可能很久，排在执行中的任务之后，不耽误任务写入终态。
        ['prompt enhancement maintenance', () => promptEnhancementMaintenance?.close()],
        ['notification retention', () => notificationRetentionRun],
        ['error record retention', () => errorRetentionRun],
        ['database', () => database.end({ timeout: SHUTDOWN_DATABASE_TIMEOUT_SECONDS })],
      ]).then(() => process.exit(0))
    })
    // server.close() 只在所有连接结束后回调，而实时推送（SSE）长连接不会自己结束：只要有人开着页面，
    // 上面的收尾就不会执行，直到 launchd 超时强杀。空闲连接立即关闭，给进行中的普通请求留宽限后强制断开。
    server.closeIdleConnections()
    setTimeout(() => server.closeAllConnections(), SHUTDOWN_CONNECTION_GRACE_MS).unref()
  }
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())
}

// 先安装单行时间戳：此后所有非结构化 console 调用（含迁移/启动失败）都是一个带 ISO 时间的物理行。
installTimestampedConsole()
await start()
