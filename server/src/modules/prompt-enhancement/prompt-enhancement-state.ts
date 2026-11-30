/** 提示词增强业务状态（功能规则第 2.5 节，方案 6.7）：终态不可回退。 */
export type PromptEnhancementStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export const PROMPT_ENHANCEMENT_TERMINAL: readonly PromptEnhancementStatus[] = ['succeeded', 'failed', 'cancelled']
export const PROMPT_ENHANCEMENT_ACTIVE: readonly PromptEnhancementStatus[] = ['pending', 'running']

export function isPromptEnhancementTerminal(status: PromptEnhancementStatus): boolean {
  return PROMPT_ENHANCEMENT_TERMINAL.includes(status)
}

export function canTransitionPromptEnhancement(from: PromptEnhancementStatus, to: PromptEnhancementStatus): boolean {
  if (from === to) return false
  if (isPromptEnhancementTerminal(from)) return false
  if (from === 'pending') return to === 'running' || isPromptEnhancementTerminal(to)
  return to === 'succeeded' || to === 'failed' || to === 'cancelled'
}

export function assertPromptEnhancementTransition(from: PromptEnhancementStatus, to: PromptEnhancementStatus): void {
  if (!canTransitionPromptEnhancement(from, to)) throw new Error(`非法提示词增强状态转换：${from} → ${to}`)
}
