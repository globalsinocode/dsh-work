import type { PostgresAuthorizationService } from '../authorization/postgres-authorization-service.ts'
import { authorizationDenied, isAuthorizationDenial } from '../../domain/authorization-errors.ts'
import { installedSkillReferences } from '../../domain/builtin-skill-ref.ts'
import { isAdminRunPurpose } from '../runtime/runtime-types.ts'
import type { McpConnectionSnapshot, RuntimeManifest } from '../runtime/runtime-types.ts'
import type { PostgresContentService } from '../workbench/application/postgres-content-service.ts'

export class AuthorizationCheckUnavailableError extends Error {
  readonly code = 'AUTHORIZATION_CHECK_UNAVAILABLE'
  readonly status = 503
  constructor(cause?: unknown) {
    super('当前授权检查不可用，任务未获准继续执行', { cause })
    this.name = 'AuthorizationCheckUnavailableError'
  }
}

/**
 * Manifest 固定了 MCP 连接但平台未接线复核端口时的 fail-closed 信号。
 * 区别于一般基础设施不可用：队列认领点把它收敛为任务拒绝（fail 而非无限重排）。
 */
export class ToolCheckUnavailableError extends AuthorizationCheckUnavailableError {
  constructor() {
    super()
    this.name = 'ToolCheckUnavailableError'
  }
}

/** 执行期的工具复核：Attempt 固定的 MCP 连接。内置工具的紧急停用逐次调用判断，见 Runtime Adapter。 */
export interface ExecutionToolCheckPort {
  assertPinnedConnections?(pins: readonly McpConnectionSnapshot[]): Promise<void>
}

type AuthorizationPort = Pick<PostgresAuthorizationService,
  'workspaceTypeOf' | 'authorizeRuntime' | 'authorizeTeamRunExecution' | 'requireAdminRunPurpose' | 'requireActiveAgentPrincipal' | 'assertAgentPrincipalSnapshot'>
  & Partial<Pick<PostgresAuthorizationService, 'assertAgentRoutineRun' | 'sessionSelectedSkillReference' | 'installedSkillReferences' | 'resolveExecutionContext'>>

/** All checks use live grants and pinned versions. This never rewrites the Manifest. */
export async function assertCurrentExecutionAuthorization(
  authorization: AuthorizationPort,
  content: Pick<PostgresContentService, 'recheckRuntimeFiles'> | undefined,
  manifest: RuntimeManifest,
  tools?: ExecutionToolCheckPort,
): Promise<void> {
  try {
    // MCP 复核在 purpose 分流前统一进行，试运行与管理运行同样适用。
    if (manifest.mcp_connections?.length) {
      if (!tools?.assertPinnedConnections) throw new ToolCheckUnavailableError()
      await tools.assertPinnedConnections(manifest.mcp_connections)
    }
    // 管理与主动任务分流前先校验 Agent 执行主体；员工工作台若走合并上下文入口
    // `resolveExecutionContext`，后续 `authorizeRuntime`/`authorizeTeamRunExecution` 会同查主体状态，避免多余往返。
    const useMergedWorkbenchContext = !isAdminRunPurpose(manifest.purpose)
      && manifest.purpose !== 'agent-routine'
      && Boolean(authorization.resolveExecutionContext)
    if (manifest.agent_version_id && !useMergedWorkbenchContext) {
      await authorization.requireActiveAgentPrincipal(manifest.agent_version_id)
    }
    // 管理目的集合以 isAdminRunPurpose 为准：agent-release-trial 不带 admin-
    // 前缀但同样是管理侧（无工作空间绑定），漏判会落入下方通用分支被
    // 「缺少固定工作空间」误拒；automation 不在集合内，继续走工作空间复核。
    if (isAdminRunPurpose(manifest.purpose)) {
      await authorization.requireAdminRunPurpose(manifest.user_context.user_id, manifest.purpose)
      if (manifest.agent_version_id) {
        await authorization.assertAgentPrincipalSnapshot(
          manifest.agent_version_id, manifest.user_context.role_ids, manifest.data_scopes,
        )
      }
      return
    }
    if (manifest.purpose === 'agent-routine') {
      if (!authorization.assertAgentRoutineRun) throw new AuthorizationCheckUnavailableError()
      await authorization.assertAgentRoutineRun(manifest)
      if (manifest.input.file_mounts.length) throw authorizationDenied('Agent 主动任务暂不接受员工文件输入')
      return
    }
    if (!manifest.workspace_id || !manifest.agent_version_id) {
      throw authorizationDenied('执行清单缺少固定工作空间或 Agent 版本')
    }
    const additionalSkillReferences = authorization.installedSkillReferences?.(manifest.skills) ?? installedSkillReferences(manifest.skills)
    let type: 'personal' | 'team' | null
    let selectedSkillReference: string | null
    if (authorization.resolveExecutionContext) {
      const ctx = await authorization.resolveExecutionContext(manifest.workspace_id, manifest.session_id ?? null)
      type = ctx.workspaceType
      selectedSkillReference = ctx.selectedSkillReference
    } else {
      type = await authorization.workspaceTypeOf(manifest.workspace_id)
      if (type === null) throw authorizationDenied('工作空间不存在或已归档')
      // Manifest 不区分员工选择的 Skill 与 Agent 固定引用；按会话记录取选择的根 Skill 复核可见范围。
      if (manifest.session_id && !authorization.sessionSelectedSkillReference) throw new AuthorizationCheckUnavailableError()
      selectedSkillReference = manifest.session_id
        ? await authorization.sessionSelectedSkillReference!(manifest.session_id)
        : null
    }
    if (type === null) throw authorizationDenied('工作空间不存在或已归档')
    const input = {
      userId: manifest.user_context.user_id,
      workspaceId: manifest.workspace_id,
      agentVersionId: manifest.agent_version_id,
      // 未接线内置 Skill 注册表时不认任何内置 Skill：全部按附加 Skill 复核（fail-closed）。
      additionalSkillReferences,
      selectedSkillReference,
    }
    const current = type === 'team'
      ? await authorization.authorizeTeamRunExecution(input)
      : await authorization.authorizeRuntime(input)
    if (manifest.principal_context && (
      manifest.principal_context.executed_as !== current.executorPrincipalId
      || manifest.principal_context.disclosure_user_id !== manifest.user_context.user_id
    )) {
      throw authorizationDenied('任务快照的执行身份或披露用户已变化')
    }
    // 数据范围已停用（角色与组织架构权限方案 RO1，RO-S1）：旧快照中的 data_scopes 不参与复核。
    const roles = new Set(current.roleIds)
    if ((manifest.user_context.role_ids ?? []).some(role => !roles.has(role))) {
      throw authorizationDenied('任务快照包含当前已撤销的角色')
    }
    if (manifest.input.file_mounts.length) {
      if (!content) throw new AuthorizationCheckUnavailableError()
      await content.recheckRuntimeFiles(manifest)
    }
  } catch (error) {
    if (isAuthorizationDenial(error)) throw authorizationDenied('当前身份、固定能力或输入资源授权已撤销')
    if (error instanceof AuthorizationCheckUnavailableError) throw error
    throw new AuthorizationCheckUnavailableError(error)
  }
}
