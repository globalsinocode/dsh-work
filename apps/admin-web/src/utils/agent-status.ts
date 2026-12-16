import type { AgentSummary } from '@/types/domain'

/** 状态判断只需要的字段：列表摘要与完整定义都可以传入。 */
type AgentStatusFields = Pick<AgentSummary, 'status' | 'version' | 'activeVersion' | 'pendingVersionStatus'>

/** 尚未发布的工作版本摘要：版本号与是否已冻结。 */
export interface PendingVersion {
  version: string
  status: 'draft' | 'candidate'
}

/** 当前版本指针；从未发布时为 null。有草稿时 `version` 是草稿版本，所以优先用 activeVersion。 */
export function activeVersionOf(agent: AgentStatusFields | undefined): string | null {
  if (!agent) return null
  return agent.activeVersion ?? (agent.status !== 'draft' ? agent.version : null)
}

/**
 * 尚未发布的工作版本：可编辑草稿，或验证时冻结的待发布版本。以 Agent 的工作版本指针为准，
 * 被取代的旧候选版本仍是 candidate 状态但已不在指针上，不算待发布。服务端随 Agent 返回其状态。
 */
export function pendingVersionOf(agent: AgentStatusFields | undefined): PendingVersion | undefined {
  if (!agent?.pendingVersionStatus) return undefined
  return { version: agent.version, status: agent.pendingVersionStatus }
}

export function availabilityOf(agent: AgentStatusFields | undefined): { status: string; label: string } {
  if (agent?.status === 'disabled') return { status: 'disabled', label: '已停用' }
  if (activeVersionOf(agent)) return { status: 'published', label: '已启用' }
  return { status: 'draft', label: '未发布' }
}

/** 配置步骤（内容随版本发布；“谁能用”属于 Agent，立即生效）。 */
export const AGENT_CONFIG_SECTIONS = [
  { id: 'basic', label: '基本信息' },
  { id: 'soul', label: '人格与规程' },
  { id: 'capabilities', label: '能力' },
  { id: 'access', label: '谁能用' },
  { id: 'release', label: '发布' },
] as const

/** 运营分区：只在发布过的 Agent 上出现。 */
export const AGENT_OPS_SECTIONS = [
  { id: 'routines', label: '主动任务' },
  { id: 'experience', label: '经验' },
  { id: 'versions', label: '版本' },
  { id: 'runs', label: '运行记录' },
] as const

export type AgentConfigSection = typeof AGENT_CONFIG_SECTIONS[number]['id']
export type AgentSection = AgentConfigSection | typeof AGENT_OPS_SECTIONS[number]['id']

/** 旧地址的分区与步骤名（详情页 ?section=、草稿流程 ?step=）对应到新的分区。 */
const LEGACY_SECTIONS: Record<string, AgentSection> = {
  overview: 'basic', profile: 'basic', audience: 'access', definition: 'release', checks: 'release', trial: 'release', review: 'release',
}

export function normalizeAgentSection(value: unknown): AgentSection | undefined {
  const text = String(value ?? '')
  if ([...AGENT_CONFIG_SECTIONS, ...AGENT_OPS_SECTIONS].some(section => section.id === text)) return text as AgentSection
  return LEGACY_SECTIONS[text]
}

/** 打开 Agent 时的默认分区：已冻结待发布时直接到发布，否则从基本信息开始。 */
export function agentEntrySection(pending: Pick<PendingVersion, 'status'> | undefined): AgentSection {
  return pending?.status === 'candidate' ? 'release' : 'basic'
}
