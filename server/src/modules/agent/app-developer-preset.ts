import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { findPlatformAdminActor } from '../authorization/admin-actor.ts'
import { loadAgentPreset, type AgentPreset } from './agent-preset.ts'
import type { PostgresAgentValidationService } from './agent-validation-service.ts'
import type { PostgresAgentService } from './postgres-agent-service.ts'

/** 0002 引导的平台管理员；不可用时取任一本地平台管理员。 */
const bootstrapAdminId = 'U00008'

export const loadAppDeveloperPreset = (root: string): AgentPreset =>
  loadAgentPreset(root, 'app-developer', '应用开发专家', { workProcedures: true })

export type AppDeveloperSeedResult =
  | { status: 'created' | 'resumed'; agentId: string }
  | { status: 'skipped'; reason: 'exists' | 'no_admin' }

/**
 * 功能规则 5.7（APD-01）：每个环境默认预置“应用开发专家”的未发布草稿，定义已配齐，
 * 管理员只需选择 Ferry 的 MCP 并发布。已存在时不改动；上次未写入测试问题的草稿补写。
 */
export async function seedAppDeveloperDraft(
  database: DatabaseClient,
  agents: Pick<PostgresAgentService, 'createAgent'>,
  validation: Pick<PostgresAgentValidationService, 'replaceTestCases'>,
  preset: AgentPreset,
): Promise<AppDeveloperSeedResult> {
  const [existing] = await database<{ resumable: boolean }[]>`
    select a.active_version_id is null and a.status = 'draft' and not exists (
             select 1 from agent_test_cases c where c.tenant_id = a.tenant_id and c.agent_id = a.id
           ) as resumable
      from agents a
     where a.tenant_id = ${tenantId} and a.id = ${preset.id}
  `
  if (existing && !existing.resumable) return { status: 'skipped', reason: 'exists' }
  const admin = await findPlatformAdminActor(database, bootstrapAdminId)
  if (!admin) return { status: 'skipped', reason: 'no_admin' }
  if (!existing) {
    try {
      await agents.createAgent({
        id: preset.id,
        name: preset.name,
        description: preset.description,
        owner: '',
        department: '',
        welcomeMessage: preset.welcomeMessage,
        examplePrompts: preset.examplePrompts,
        systemPrompt: preset.systemPrompt,
        workInstructions: preset.workInstructions ?? null,
        maxOutputBytes: 65536,
        // 一次制作并发布约 25 次调用（含轮询发布状态），默认的 20 次不够。
        maxToolCalls: 60,
        timeoutSeconds: 600,
        skills: [],
        askUserEnabled: true,
        mcpScope: { mode: 'none', connectorIds: [] },
        changeSummary: '平台预置的应用开发专家草稿',
        actor: admin.id,
      }, { autoApprove: false })
    } catch (error) {
      // 多实例同时启动：另一实例已建成（agents 主键冲突），本实例按已存在处理。
      if ((error as { code?: unknown } | null)?.code === '23505') return { status: 'skipped', reason: 'exists' }
      throw error
    }
  }
  await validation.replaceTestCases(preset.id, admin.id, preset.testPrompts)
  return { status: existing ? 'resumed' : 'created', agentId: preset.id }
}
