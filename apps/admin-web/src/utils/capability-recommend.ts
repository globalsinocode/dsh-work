/**
 * 能力推荐：按 Agent 名称与说明和候选项（名称、说明、分类）的字词重合度排序。
 * 中文按相邻两字切分，英文与数字按整词；只推荐重合度达到下限的前几项，不足时宁缺毋滥。
 */
const STOP_TERMS = new Set(['助手', '员工', '使用', '可以', '进行', '一个', '根据', '相关', '用于', '工作', '处理', '提供', '帮助', '问题'])

export function textTerms(text: string): Set<string> {
  const terms = new Set<string>()
  const lower = text.toLowerCase()
  for (const word of lower.match(/[a-z0-9]{2,}/g) ?? []) terms.add(word)
  for (const run of lower.match(/[一-鿿]+/g) ?? []) {
    for (let index = 0; index + 1 < run.length; index += 1) {
      const term = run.slice(index, index + 2)
      if (!STOP_TERMS.has(term)) terms.add(term)
    }
  }
  return terms
}

export function recommendByText<T>(
  source: string,
  items: T[],
  text: (item: T) => string,
  options: { limit?: number; minScore?: number } = {},
): T[] {
  const wanted = textTerms(source)
  if (!wanted.size) return []
  const limit = options.limit ?? 6
  const minScore = options.minScore ?? 2
  return items
    .map((item, index) => {
      let score = 0
      for (const term of textTerms(text(item))) if (wanted.has(term)) score += 1
      return { item, index, score }
    })
    .filter(entry => entry.score >= minScore)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, limit)
    .map(entry => entry.item)
}
