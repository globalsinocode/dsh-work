import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ArtifactTextExtraction } from './container-artifact-text-extractor.ts'
import { RecoveringTextExtractor, ScanRecognizingExtractor, createTextExtractor } from './extraction-container.ts'

const file = { name: 'a.pdf', type: 'pdf' as const, bytes: Buffer.from('%PDF-') }
const parsed: ArtifactTextExtraction = { ok: true, detectedType: 'pdf', text: '正文', pageCount: 1, sheetCount: null, rowCount: null }

test('extraction that was unavailable at startup works again without a restart, checking at most once per interval', async () => {
  let up = false
  let checks = 0
  let now = 1_000
  const realNow = Date.now
  Date.now = () => now
  try {
    const extractor = new RecoveringTextExtractor({ extract: async () => [parsed] }, async () => {
      checks += 1
      if (!up) throw new Error('docker is not running')
    }, { recheckMs: 30_000 })
    await assert.rejects(extractor.extract([file]), { status: 503 })
    up = true
    await assert.rejects(extractor.extract([file]), { status: 503 })
    assert.equal(checks, 1, 'no second check within the interval')
    now += 30_000
    assert.deepEqual(await Promise.all([extractor.extract([file]), extractor.extract([file])]), [[parsed], [parsed]])
    assert.equal(checks, 2, 'simultaneous uploads share one check')
    assert.equal(await extractor.available(), true)
    assert.equal(checks, 2, 'no check while it works')
  } finally {
    Date.now = realNow
  }
})

test('a run that failed is followed by a check before the next one', async () => {
  let checks = 0
  let fail = true
  const extractor = new RecoveringTextExtractor({ extract: async () => { if (fail) throw new Error('image is missing'); return [parsed] } }, async () => { checks += 1 })
  await assert.rejects(extractor.extract([file]), /image is missing/)
  fail = false
  assert.deepEqual(await extractor.extract([file]), [parsed])
  assert.equal(checks, 2)
})

const failed = (code: string): ArtifactTextExtraction => ({ ok: false, detectedType: 'pdf', code, message: code })

test('only scans go to recognition, and one it cannot read stays a scan', async () => {
  const files = ['text', 'scan', 'locked', 'blurred', 'huge'].map(name => ({ ...file, name }))
  const recognizedNames: string[] = []
  const recognized: ArtifactTextExtraction = { ...parsed, text: '识别的正文' }
  const extractor = new ScanRecognizingExtractor(
    { extract: async () => [parsed, failed('PDF_SCANNED'), failed('PDF_UNREADABLE'), failed('PDF_SCANNED'), failed('PDF_SCANNED')] },
    { extract: async ([scan]) => {
      recognizedNames.push(scan!.name)
      return [scan!.name === 'scan' ? recognized : failed(scan!.name === 'huge' ? 'TOO_COMPLEX' : 'PDF_SCANNED')]
    } },
  )
  assert.deepEqual(await extractor.extract(files), [parsed, recognized, failed('PDF_UNREADABLE'), failed('PDF_SCANNED'), failed('PDF_SCANNED')])
  assert.deepEqual(recognizedNames, ['scan', 'blurred', 'huge'])
})

test('a scan that got no container can be uploaded again later instead of being refused', async () => {
  const busy = new ScanRecognizingExtractor(
    { extract: async () => [failed('PDF_SCANNED')] },
    { extract: async () => { throw new Error('queue timeout') } },
  )
  await assert.rejects(busy.extract([file]), /queue timeout/)
  const stopped = new ScanRecognizingExtractor({ extract: async () => [failed('PDF_SCANNED')] }, { extract: async () => [null] })
  assert.deepEqual(await stopped.extract([file]), [null], 'not tried is not the fault of the file')
})

test('a missing or unpinned image setting makes extraction unavailable instead of stopping the service', async () => {
  const extractor = createTextExtractor({ image: undefined, scriptRoot: '/s', workRoot: '/nonexistent/dsh-extraction-test', maxContainers: 1, recognizeScans: true })
  assert.equal(await extractor.available(), false)
  await assert.rejects(extractor.extract([file]), { status: 503 })
  extractor.close()
})
