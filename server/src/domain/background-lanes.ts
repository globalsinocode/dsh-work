import { sessionSummaryMaxConcurrent } from './conversation-context.ts'

/**
 * Background work that shares the Runtime with interactive work. Each purpose has
 * its own lane: at most this many Attempts run at once, and the effective limit is
 * min(limit, capacity - 1) so one Worker always stays free for interactive work.
 * Automation has its own configurable lane and is not listed here.
 */
export const backgroundLaneMaxConcurrent = {
  'session-summary': sessionSummaryMaxConcurrent,
  /** S3: Agent validation cases run in parallel, at most two at a time. */
  'agent-release-trial': 2,
  /** GC-S5: 群助手自动回复，平台同时只执行一条。 */
  'group-auto-reply': 1,
} as const

export type BackgroundLanePurpose = keyof typeof backgroundLaneMaxConcurrent

export function isBackgroundLanePurpose(purpose: string | null | undefined): purpose is BackgroundLanePurpose {
  return purpose !== null && purpose !== undefined && Object.hasOwn(backgroundLaneMaxConcurrent, purpose)
}

/**
 * Every purpose that runs in the background, automation included. Besides its own lane,
 * all of them together stay below capacity - 1, so concurrent lanes cannot add up to
 * the whole Runtime and crowd out interactive work.
 */
export const backgroundPurposes: readonly string[] = ['automation', ...Object.keys(backgroundLaneMaxConcurrent)]

export function isBackgroundPurpose(purpose: string | null | undefined): boolean {
  return purpose !== null && purpose !== undefined && backgroundPurposes.includes(purpose)
}
