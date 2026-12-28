import { agentSpecFromConfiguration } from '../modules/agent/agent-spec.ts'
import type { DatabaseClient } from '../infrastructure/postgres/database.ts'

/**
 * 测试夹具直接写 agent_versions 时使用：版本定义只存 agent_spec（0154 删除了扁平列），
 * 未给出的字段取平台默认值。返回可直接传给 `sql.json` 的 JSON 值。只供测试与测试夹具使用。
 */
export function fixtureAgentSpec(input: {
  agentId: string
  version: string
  systemPrompt: string
  name?: string
  description?: string
  welcomeMessage?: string
  examplePrompts?: string[]
  skills?: string[]
  webSearchEnabled?: boolean
  projectTasksEnabled?: boolean
  askUserEnabled?: boolean
  timeoutSeconds?: number
  maxToolCalls?: number
  maxOutputBytes?: number
}): Parameters<DatabaseClient['json']>[0] {
  return JSON.parse(JSON.stringify(agentSpecFromConfiguration({
    id: input.agentId,
    name: input.name ?? '',
    description: input.description ?? '',
    systemPrompt: input.systemPrompt,
    welcomeMessage: input.welcomeMessage ?? '',
    examplePrompts: input.examplePrompts ?? [],
    skills: input.skills ?? [],
    webSearchEnabled: input.webSearchEnabled ?? false,
    projectTasksEnabled: input.projectTasksEnabled ?? false,
    askUserEnabled: input.askUserEnabled ?? false,
    agentRecommendationEnabled: false,
    timeoutSeconds: input.timeoutSeconds ?? 300,
    maxToolCalls: input.maxToolCalls ?? 20,
    maxOutputBytes: input.maxOutputBytes ?? 65536,
  }, input.version, null)))
}
