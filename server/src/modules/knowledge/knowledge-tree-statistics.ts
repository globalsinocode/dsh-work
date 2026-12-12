/** 仅对已按当前用户权限过滤的 active 树聚合；隐藏父节点隔断分支。 */
export interface KnowledgeSubtreeStatistics {
  subtreeDocumentCount: number | null
  subtreeProcessingCount: number | null
}

interface VisibleBase { id: string; parentId: string | null; externalId: string }
interface BaseStatistics { knowledgeCount: number; processingCount: number }

export function summarizeKnowledgeTree(
  visible: VisibleBase[],
  statistics?: ReadonlyMap<string, BaseStatistics>,
): Map<string, KnowledgeSubtreeStatistics> {
  const children = new Map<string, VisibleBase[]>()
  for (const row of visible) {
    if (row.parentId) children.set(row.parentId, [...(children.get(row.parentId) ?? []), row])
  }
  const result = new Map<string, KnowledgeSubtreeStatistics>()
  const unknown = (): KnowledgeSubtreeStatistics => ({ subtreeDocumentCount: null, subtreeProcessingCount: null })
  const visit = (row: VisibleBase, path: Set<string>): KnowledgeSubtreeStatistics => {
    if (path.has(row.id) || path.size >= 32) return unknown()
    const cached = result.get(row.id)
    if (cached) return cached
    const own = statistics?.get(row.externalId)
    let documents: number | null = own?.knowledgeCount ?? null
    let processing: number | null = own?.processingCount ?? null
    const next = new Set(path).add(row.id)
    for (const child of children.get(row.id) ?? []) {
      const sub = visit(child, next)
      documents = documents === null || sub.subtreeDocumentCount === null ? null : documents + sub.subtreeDocumentCount
      processing = processing === null || sub.subtreeProcessingCount === null ? null : processing + sub.subtreeProcessingCount
    }
    const summary = { subtreeDocumentCount: documents, subtreeProcessingCount: processing }
    result.set(row.id, summary)
    return summary
  }
  for (const row of visible) visit(row, new Set())
  return result
}
