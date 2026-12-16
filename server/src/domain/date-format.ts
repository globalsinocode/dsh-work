/**
 * 复用 `Intl.DateTimeFormat` 实例，避免在列表/消息逐行装配热路径中反复构造 ICU 格式化器阻塞事件循环。
 * 所有函数输出与对应原 `new Intl.DateTimeFormat(...)` / `toLocaleTimeString(...)` 逐字符一致。
 */

const MAX_CACHED_FORMATTERS = 128
const cachedFormatters = new Map<string, Intl.DateTimeFormat>()

const zhMonthDayTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

const zhHourMinuteFormatter = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

/** 获取带容量上限的缓存 `Intl.DateTimeFormat` 实例。 */
export function getCachedDateTimeFormat(
  cacheKey: string,
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  let formatter = cachedFormatters.get(cacheKey)
  if (formatter) return formatter
  formatter = new Intl.DateTimeFormat(locale, options)
  if (cachedFormatters.size >= MAX_CACHED_FORMATTERS) {
    const oldest = cachedFormatters.keys().next()
    if (!oldest.done) cachedFormatters.delete(oldest.value)
  }
  cachedFormatters.set(cacheKey, formatter)
  return formatter
}

/** `MM/DD HH:mm`（与 `new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })` 一致）。 */
export function formatMonthDayTimeZh(value: Date): string {
  return zhMonthDayTimeFormatter.format(value)
}

/** `HH:mm`（与 `value.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })` 一致）。 */
export function formatHourMinuteZh(value: Date): string {
  return zhHourMinuteFormatter.format(value)
}

/** 指定 IANA 时区下的日历日期 `YYYY-MM-DD`。 */
export function formatIsoDateInTimezone(value: Date, timeZone: string): string {
  return getCachedDateTimeFormat(`iso-date:${timeZone}`, 'en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(value)
}
