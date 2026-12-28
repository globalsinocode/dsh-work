import type { GroupAutoReplyMode } from '@/types/domain'

/** 内置群助手的 Agent ID（与服务端 GROUP_ASSISTANT_AGENT_ID 一致；原名规划助手，ID 沿用）。 */
export const GROUP_ASSISTANT_AGENT_ID = 'agent-project-planner'

/** 自动回复的档位（GC-S5）。 */
export const autoReplyModeLabels: Record<GroupAutoReplyMode, string> = { off: '已关闭', idle: '没人回应时', now: '立即' }
