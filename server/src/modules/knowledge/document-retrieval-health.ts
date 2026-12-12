import type { WeKnoraClient, WeKnoraDocument } from './weknora-client.ts'

export type DocumentRetrievalState = 'text' | 'images_only' | 'unknown'
const ttlMs = 24 * 60 * 60 * 1000
const maxEntries = 2048

/** A sample is advisory: images_only means suspect, never proof that the entire file lacks text. */
export function hasRetrievableText(content: string): boolean {
  return content.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/https?:\/\/\S+|resource:\/\/\S+/g, '')
    .replace(/[\s#*_`>~|-]/g, '').length >= 30
}

export class DocumentRetrievalHealth {
  private readonly cache = new Map<string, { state: DocumentRetrievalState; expiresAt: number }>()
  private readonly client: Pick<WeKnoraClient, 'listChunks'>
  private readonly now: () => number
  constructor(client: Pick<WeKnoraClient, 'listChunks'>, now = Date.now) { this.client = client; this.now = now }

  invalidate(documentId: string): void {
    for (const key of this.cache.keys()) if (JSON.parse(key)[0] === documentId) this.cache.delete(key)
  }

  async inspect(documents: WeKnoraDocument[]): Promise<DocumentRetrievalState[]> {
    const deadline = this.now() + 2000
    const states: DocumentRetrievalState[] = documents.map(() => 'unknown')
    let next = 0
    await Promise.all(Array.from({ length: Math.min(4, documents.length) }, async () => {
      while (next < documents.length) {
        const index = next++
        const document = documents[index]!
        if (document.parseStatus !== 'completed') continue
        const key = JSON.stringify([document.id, document.updatedAt])
        const cached = this.cache.get(key)
        if (cached && cached.expiresAt > this.now()) { states[index] = cached.state; continue }
        this.cache.delete(key)
        if (this.now() >= deadline) continue
        try {
          let sampled = 0
          let state: DocumentRetrievalState = 'unknown'
          for (let page = 1; page <= 2; page++) {
            const chunks = await this.client.listChunks(document.id, { page, pageSize: 10, deadline })
            sampled += chunks.contents.length
            if (chunks.contents.some(hasRetrievableText)) { state = 'text'; break }
            if (page === 2 || page * 10 >= chunks.total) { state = sampled > 0 ? 'images_only' : 'unknown'; break }
            if (!chunks.contents.length) break
          }
          states[index] = state
          // Missing timestamps and transient/empty results cannot establish a durable version.
          if (state !== 'unknown' && document.updatedAt) {
            this.cache.set(key, { state, expiresAt: this.now() + ttlMs })
            while (this.cache.size > maxEntries) this.cache.delete(this.cache.keys().next().value!)
          }
        } catch { /* Parsing/backend/network failures are unknown, not evidence of an image-only document. */ }
      }
    }))
    return states
  }
}

// A replaced connection/client must never inherit samples from another endpoint or credential scope.
const inspectors = new WeakMap<WeKnoraClient, DocumentRetrievalHealth>()
export function inspectDocumentRetrieval(client: WeKnoraClient, documents: WeKnoraDocument[]) {
  let inspector = inspectors.get(client)
  if (!inspector) { inspector = new DocumentRetrievalHealth(client); inspectors.set(client, inspector) }
  return inspector.inspect(documents)
}

export function invalidateDocumentRetrieval(client: WeKnoraClient, documentId: string) {
  inspectors.get(client)?.invalidate(documentId)
}
