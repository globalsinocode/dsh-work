/**
 * 服务端时间统一为带时区的 ISO 8601（UTC），这里按浏览器所在时区显示到秒。
 * 空值显示“—”，无法解析时原样返回，避免把错误的时间当成正确的显示。
 */
export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—'
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString('zh-CN', { hour12: false }) : value
}
