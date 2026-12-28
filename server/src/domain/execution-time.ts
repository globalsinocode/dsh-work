// Execution time shown to the model. The Manifest freezes `created_at` (UTC) and an IANA
// `timezone`; the adapter renders the local wall clock from them so "today" means the
// same day for the model as for the people it works for.

import { getCachedDateTimeFormat } from './date-format.ts'

/** Platform default when nothing more specific (such as a routine's schedule) applies. */
export const DEFAULT_PLATFORM_TIMEZONE = 'Asia/Shanghai'

const validTimezones = new Set<string>()

export function isValidTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 64) return false
  if (validTimezones.has(value)) return true
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    if (validTimezones.size < 128) validTimezones.add(value)
    return true
  } catch {
    return false
  }
}

/** Reads DSH_WORK_TIMEZONE; an invalid value fails startup rather than silently using UTC. */
export function resolvePlatformTimezone(value: string | undefined): string {
  const timezone = value?.trim()
  if (!timezone) return DEFAULT_PLATFORM_TIMEZONE
  if (!isValidTimezone(timezone)) throw new Error(`DSH_WORK_TIMEZONE 不是有效的 IANA 时区：${timezone}`)
  return timezone
}

/** 历史消息的发送时间，换算为执行时区：`2026-12-26 14:05`。 */
export function formatMessageTime(iso: string, timezone: string): string {
  const parts = Object.fromEntries(getCachedDateTimeFormat(`message-parts:${timezone}`, 'en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso)).map(part => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
}

/** e.g. `2026-10-17 星期六 07:32（Asia/Taipei，UTC+08:00）` */
export function formatExecutionTime(iso: string, timezone: string): string {
  const instant = new Date(iso)
  const parts = Object.fromEntries(getCachedDateTimeFormat(`exec-parts:${timezone}`, 'en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(instant).map(part => [part.type, part.value]))
  const weekday = getCachedDateTimeFormat(`exec-weekday:${timezone}`, 'zh-CN', {
    timeZone: timezone, weekday: 'long',
  }).format(instant)
  const offset = parts.timeZoneName === 'GMT' ? 'UTC+00:00' : String(parts.timeZoneName).replace('GMT', 'UTC')
  return `${parts.year}-${parts.month}-${parts.day} ${weekday} ${parts.hour}:${parts.minute}（${timezone}，${offset}）`
}
