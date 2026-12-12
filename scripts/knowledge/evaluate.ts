import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { WeKnoraClient, WeKnoraUnavailableError } from '../../server/src/modules/knowledge/weknora-client.ts'

export interface KnowledgeEvaluationCase {
  id: string
  query: string
  knowledgeBaseIds: string[]
  /** Empty means a reviewed negative case: no document should be injected. */
  expectedDocumentIds: string[]
}

/** Read-only retrieval evaluation; output contains case IDs and metrics, never questions or excerpts. */
export async function evaluateKnowledge(client: Pick<WeKnoraClient, 'search' | 'knowledgeBatch'>, cases: KnowledgeEvaluationCase[], threshold = 0.5) {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new Error('Invalid threshold')
  if (!cases.length || cases.length > 100 || new Set(cases.map(item => item.id)).size !== cases.length) throw new Error('Expected 1–100 unique cases')
  for (const item of cases) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(item.id) || !item.query.trim() || item.query.length > 2000
      || !item.knowledgeBaseIds.length || item.knowledgeBaseIds.length > 20
      || [...item.knowledgeBaseIds, ...item.expectedDocumentIds].some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id))) throw new Error('Invalid evaluation case')
  }
  const rows = []
  // Sequential calls bound external load. Each search + metadata call shares one deadline, no retries.
  for (const item of cases) {
    const started = Date.now()
    const deadline = started + 10000
    try {
      const { results, rerankOutcome } = await client.search({ query: item.query, knowledgeBaseIds: item.knowledgeBaseIds, matchCount: 20, deadline })
      const hits = results.filter(result => Number.isFinite(result.score) && (result.knowledge_base_id === undefined || item.knowledgeBaseIds.includes(result.knowledge_base_id)))
      const ranked = [...hits].sort((a, b) => b.score - a.score)
      const candidates = ranked.filter(row => row.score >= threshold)
      const metadata = new Map((await client.knowledgeBatch([...new Set(candidates.map(row => row.knowledge_id))], { deadline })).map(row => [row.id, row]))
      const injected = [...new Set(candidates.filter(row => {
        const document = metadata.get(row.knowledge_id)
        return document && item.knowledgeBaseIds.includes(document.knowledge_base_id) && (!row.knowledge_base_id || row.knowledge_base_id === document.knowledge_base_id) && row.content.trim()
      }).map(row => row.knowledge_id))].slice(0, 3)
      rows.push({ id: item.id, negative: item.expectedDocumentIds.length === 0, rawHits: hits.length, topScore: ranked[0]?.score ?? null, injectedDocumentIds: injected, recallAt3: item.expectedDocumentIds.length ? item.expectedDocumentIds.filter(id => injected.includes(id)).length / item.expectedDocumentIds.length : null, rerankOutcome, latencyMs: Date.now() - started, unavailable: null })
    } catch (error) {
      rows.push({ id: item.id, negative: item.expectedDocumentIds.length === 0, rawHits: null, topScore: null, injectedDocumentIds: [], recallAt3: item.expectedDocumentIds.length ? 0 : null, rerankOutcome: null, latencyMs: Date.now() - started, unavailable: error instanceof WeKnoraUnavailableError ? error.reason : 'request_failed' })
    }
  }
  const positives = rows.filter(row => !row.negative)
  const negatives = rows.filter(row => row.negative)
  const available = rows.filter(row => !row.unavailable)
  const availablePositives = available.filter(row => !row.negative)
  const availableNegatives = available.filter(row => row.negative)
  return { threshold, cases: rows.length, positives: positives.length, negatives: negatives.length,
    observedPositives: availablePositives.length, observedNegatives: availableNegatives.length,
    recallAt3: availablePositives.length ? availablePositives.reduce((sum, row) => sum + (row.recallAt3 ?? 0), 0) / availablePositives.length : null,
    endToEndRecallAt3: positives.length ? positives.reduce((sum, row) => sum + (row.recallAt3 ?? 0), 0) / positives.length : null,
    zeroInjectionRate: available.length ? available.filter(row => !row.injectedDocumentIds.length).length / available.length : null,
    negativeInjectionRate: availableNegatives.length ? availableNegatives.filter(row => row.injectedDocumentIds.length).length / availableNegatives.length : null,
    unavailableRate: rows.filter(row => row.unavailable).length / rows.length, rows }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.argv[2]
  if (!path || !process.env.WEKNORA_BASE_URL || !process.env.WEKNORA_API_KEY) throw new Error('Usage: WEKNORA_BASE_URL=... WEKNORA_API_KEY=... node --experimental-strip-types scripts/knowledge/evaluate.ts cases.json')
  let cases: KnowledgeEvaluationCase[]
  try { cases = JSON.parse(await readFile(path, 'utf8')) as KnowledgeEvaluationCase[] } catch { throw new Error('Cannot read valid evaluation JSON') }
  const report = await evaluateKnowledge(new WeKnoraClient({ baseUrl: process.env.WEKNORA_BASE_URL, apiKey: process.env.WEKNORA_API_KEY }), cases)
  console.log(JSON.stringify(report, null, 2))
}
