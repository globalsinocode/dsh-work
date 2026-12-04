import type { JsonObject } from '../../domain/run-state.ts'

/**
 * Knowledge module's narrow port for appending a server-authored Run event.
 * The composition root may provide the Run repository structurally, without
 * making knowledge depend on the full Run module contract.
 */
export interface KnowledgeRunEventPort {
  appendSystemEvent(input: {
    tenantId: string
    runId: string
    attemptId: string
    eventType: string
    displayMessage: string | null
    safeMetadata?: JsonObject
    traceId: string
    occurredAt?: string
  }): Promise<unknown>
}
