/** Safe metrics for one employee pre-run retrieval. No query, document content or user identifier. */
export interface KnowledgeRetrievalObservation {
  attemptId: string
  elapsedMs: number
  outcome: 'ok' | 'unavailable'
  reason: string | null
  rawHits: number | null
  topScore: number | null
  injectedDocuments: number
  searchedBaseIds: string[]
  matchedBaseIds: string[]
  injectedBaseIds: string[]
  unknownBaseAttribution: boolean
}

export interface KnowledgeRetrievalObserver {
  record(observation: KnowledgeRetrievalObservation): Promise<void>
}
