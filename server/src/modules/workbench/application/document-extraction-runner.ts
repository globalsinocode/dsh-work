import { extname } from 'node:path'
import { Worker } from 'node:worker_threads'

import { extractDocument, type DocumentExtractionResult } from './document-extractor.ts'

/** 需要解压与扫描二进制结构的格式放到工作线程；纯文本与 CSV 解析很轻，留在主线程。 */
const offThreadExtensions = new Set(['.pdf', '.docx', '.xlsx'])
// 与源码同扩展名：开发时直接跑 .ts，构建产物里是 .js。
const workerUrl = new URL(`./document-extractor-worker${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`, import.meta.url)

type WorkerReply = { ok: true; result: DocumentExtractionResult } | { ok: false; message: string; code?: string }

/** 单个文件解析的时间上限：畸形文件让解析卡住时结束线程，上传请求按解析失败返回。 */
export const EXTRACTION_TIMEOUT_MS = 60_000
/** 同时解析的文件数上限：每个线程各占一核并复制一份文件内容，批量上传时排队，不压垮主机。 */
const MAX_CONCURRENT_EXTRACTIONS = 2

let running = 0
const waiting: Array<() => void> = []

async function acquireSlot() {
  if (running < MAX_CONCURRENT_EXTRACTIONS) {
    running += 1
    return
  }
  // 槽位由 releaseSlot 直接移交，running 不变。
  await new Promise<void>(resolve => waiting.push(resolve))
}

function releaseSlot() {
  const next = waiting.shift()
  if (next) next()
  else running -= 1
}

/**
 * 解析上传文件。PDF / DOCX / XLSX 在独立工作线程中执行（同步 inflate 与正则提取最多处理几十 MB），
 * 主线程期间照常处理其他请求；结果与错误（含 code）与直接调用 extractDocument 一致。
 * 同时最多 2 个线程，单个文件超过 60 秒结束线程并返回 FILE_EXTRACTION_TIMEOUT。
 */
export async function extractDocumentOffThread(
  name: string,
  bytes: Buffer,
  options: { timeoutMs?: number } = {},
): Promise<DocumentExtractionResult> {
  if (!offThreadExtensions.has(extname(name).toLowerCase())) return extractDocument(name, bytes)
  const timeoutMs = options.timeoutMs ?? EXTRACTION_TIMEOUT_MS
  await acquireSlot()
  let reply: WorkerReply
  try {
    reply = await new Promise<WorkerReply>((resolve, reject) => {
      const worker = new Worker(workerUrl, { workerData: { name, bytes } })
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve({ ok: false, code: 'FILE_EXTRACTION_TIMEOUT', message: `文件解析超过 ${Math.round(timeoutMs / 1000)} 秒，已停止` })
        void worker.terminate()
      }, timeoutMs)
      const finish = (action: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        action()
      }
      worker.once('message', (message: WorkerReply) => finish(() => resolve(message)))
      worker.once('error', error => finish(() => reject(error)))
      worker.once('exit', code => finish(() => reject(new Error(`文件解析线程异常退出（${code}）`))))
    })
  } finally {
    releaseSlot()
  }
  if (reply.ok) return reply.result
  const error = new Error(reply.message) as Error & { code?: string }
  if (reply.code !== undefined) error.code = reply.code
  throw error
}
