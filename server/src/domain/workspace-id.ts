/**
 * 空间 id 的唯一归一化实现：trim 后把空串/`standalone` 视为「未指定」（个人空间），
 * 其余按原值返回。授权侧与工作空间解析侧必须共用本实现，避免一处 trim、一处不 trim。
 */
export function normalizeWorkspaceId(value: string | null | undefined): string | null {
  const normalized = value?.trim()
  return normalized && normalized !== 'standalone' ? normalized : null
}
