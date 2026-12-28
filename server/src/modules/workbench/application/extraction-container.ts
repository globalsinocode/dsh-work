import { rm } from 'node:fs/promises'
import { dependencyUnavailable } from '../../../domain/request-errors.ts'
import { resolveExecutionContainerUser } from '../../runtime/attempt-execution-containers.ts'
import { ContainerExecutor } from '../../runtime/container-executor.ts'
import { DockerExecutionBackend } from '../../runtime/docker-execution-backend.ts'
import {
  ContainerArtifactTextExtractor, type ArtifactTextExtraction, type ArtifactTextExtractorPort, type BinaryTextFile,
} from './container-artifact-text-extractor.ts'

const RECHECK_INTERVAL_MS = 30_000

/**
 * Extraction that recovers by itself: when the container runtime or the image was missing at startup,
 * or a run failed because of it, the next use checks again, at most every 30 seconds, so nothing has
 * to be restarted once the cause is fixed.
 */
export class RecoveringTextExtractor implements ArtifactTextExtractorPort {
  private readonly extractor: ArtifactTextExtractorPort
  private readonly check: () => Promise<void>
  private readonly recheckMs: number
  private readonly onClose: () => void
  private ready = false
  private failedAt: number | undefined
  private checking: Promise<boolean> | undefined

  constructor(extractor: ArtifactTextExtractorPort, check: () => Promise<void>, options: { recheckMs?: number; onClose?: () => void } = {}) {
    this.extractor = extractor
    this.check = check
    this.recheckMs = options.recheckMs ?? RECHECK_INTERVAL_MS
    this.onClose = options.onClose ?? (() => undefined)
  }

  close() { this.onClose() }

  async available(): Promise<boolean> {
    if (this.ready) return true
    if (this.failedAt !== undefined && Date.now() - this.failedAt < this.recheckMs) return false
    this.checking ??= this.check().then(() => {
      if (this.failedAt !== undefined) console.warn('text extraction is available again')
      this.ready = true
      this.failedAt = undefined
      return true
    }, (error: unknown) => {
      console.warn(`text extraction unavailable: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`)
      this.failedAt = Date.now()
      return false
    }).finally(() => { this.checking = undefined })
    return this.checking
  }

  async extract(files: BinaryTextFile[], options?: { budgetMs?: number }): Promise<Array<ArtifactTextExtraction | null>> {
    if (!files.length) return []
    if (!await this.available()) throw dependencyUnavailable('解析容器不可用')
    try {
      return await this.extractor.extract(files, options)
    } catch (error) {
      // Check before the next use: the image or the runtime may be gone. A busy queue passes that check.
      this.ready = false
      throw error
    }
  }
}

/**
 * Reads scanned PDFs by text recognition after extraction found no text in them (attachment parsing plan 4.8).
 * One scan at a time, in containers of its own: other files never wait for it.
 */
export class ScanRecognizingExtractor implements ArtifactTextExtractorPort {
  private readonly extractor: ArtifactTextExtractorPort
  private readonly recognizer: ArtifactTextExtractorPort

  constructor(extractor: ArtifactTextExtractorPort, recognizer: ArtifactTextExtractorPort) {
    this.extractor = extractor
    this.recognizer = recognizer
  }

  async extract(files: BinaryTextFile[], options?: { budgetMs?: number }): Promise<Array<ArtifactTextExtraction | null>> {
    const results = await this.extractor.extract(files, options)
    for (const [index, result] of results.entries()) {
      if (!result || result.ok || result.code !== 'PDF_SCANNED') continue
      const [recognized] = await this.recognizer.extract([files[index]!])
      // Whatever kept recognition from reading it, to the employee it remains a scan without usable text.
      if (!recognized) results[index] = null // not tried: may be uploaded again later
      else if (recognized.ok) results[index] = recognized
      else if (recognized.code !== 'PDF_SCANNED') console.warn(`text recognition failed: ${recognized.code}`)
    }
    return results
  }
}

/**
 * Container extraction with its own slots. Image and user are resolved here rather than taken from the
 * Attempt containers, which stay unavailable until a restart when their startup check failed.
 */
export function createTextExtractor(options: {
  image: string | undefined
  scriptRoot: string
  /** Only holds the working copies of files being parsed; emptied before the first use. */
  workRoot: string
  maxContainers: number
  /** Also read scanned PDFs, one at a time. */
  recognizeScans?: boolean
}): RecoveringTextExtractor {
  try {
    // One backend for both: the check below also finds out which limits the daemon supports.
    const backend = new DockerExecutionBackend()
    const createExecutor = (maxContainers: number) => new ContainerExecutor(backend, { pythonImage: options.image ?? '', maxContainers })
    const executor = createExecutor(options.maxContainers)
    const recognitionExecutor = options.recognizeScans ? createExecutor(1) : undefined
    const user = resolveExecutionContainerUser()
    executor.startMaintenance()
    recognitionExecutor?.startMaintenance()
    // Copies left by a process that was killed; nothing else writes here.
    const cleaned = rm(options.workRoot, { recursive: true, force: true })
    void cleaned.catch(() => undefined)
    const paths = { user, scriptRoot: options.scriptRoot, workRoot: options.workRoot }
    const extractor = new ContainerArtifactTextExtractor(executor, paths)
    return new RecoveringTextExtractor(
      recognitionExecutor
        ? new ScanRecognizingExtractor(extractor, new ContainerArtifactTextExtractor(recognitionExecutor, { ...paths, recognize: true }))
        : extractor,
      async () => { await cleaned; await executor.checkAvailable() },
      { onClose: () => { executor.close(); recognitionExecutor?.close() } },
    )
  } catch (error) {
    // A setting is wrong: every check reports it, and fixing it needs a restart anyway.
    const unusable = () => Promise.reject(error instanceof Error ? error : new Error(String(error)))
    return new RecoveringTextExtractor({ extract: unusable }, unusable)
  }
}
