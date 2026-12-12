import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DocumentRetrievalHealth, hasRetrievableText } from './document-retrieval-health.ts'
import type { WeKnoraDocument } from './weknora-client.ts'

const document = (id = 'doc', updatedAt: string | null = '2026-12-12T00:00:00Z'): WeKnoraDocument => ({ id, knowledgeBaseId: 'kb', title: id, fileName: 'doc.pdf', fileSize: 1, parseStatus: 'completed', errorMessage: null, createdAt: null, updatedAt })
const image = '![' + '图片说明'.repeat(50) + '](resource://images/page.jpg)'
const text = '这是用于证明文档分块中存在足够可检索中文正文的实际文字，必须超过三十个字符。'

test('图片链接、网址、Markdown 标记与空白不计入正文', () => {
  assert.equal(hasRetrievableText(image + ' # * _ \n https://example.com/' + 'a'.repeat(50)), false)
  assert.equal(hasRetrievableText(text), true)
})
test('抽查第二页有正文不标扫描件，空响应与失败为未知，未完成不抽样', async () => {
  const calls: string[] = []
  const inspector = new DocumentRetrievalHealth({ listChunks: async (id, input) => {
    calls.push(id)
    if (id === 'error') throw new Error('unavailable')
    if (id === 'empty') return { contents: [], total: 0 }
    if (id === 'second') return { contents: input.page === 1 ? Array(10).fill(image) : [text], total: 11 }
    return { contents: [image], total: 1 }
  } })
  assert.deepEqual(await inspector.inspect([document('image'), document('second'), document('empty'), document('error'), { ...document('pending'), parseStatus: 'processing' }]), ['images_only', 'text', 'unknown', 'unknown', 'unknown'])
  assert.ok(!calls.includes('pending'))
})
test('版本、TTL 与客户端隔离缓存，未知结果不缓存', async () => {
  let now = 0
  let calls = 0
  const client = { listChunks: async () => { calls++; return { contents: [image], total: 1 } } }
  const inspector = new DocumentRetrievalHealth(client, () => now)
  await inspector.inspect([document()]); await inspector.inspect([document()])
  assert.equal(calls, 1)
  await inspector.inspect([document('doc', '2026-12-13T00:00:00Z')])
  assert.equal(calls, 2)
  now += 24 * 60 * 60 * 1000
  await inspector.inspect([document()])
  assert.equal(calls, 3)
  await new DocumentRetrievalHealth(client).inspect([document()])
  assert.equal(calls, 4)
  await inspector.inspect([document('no-time', null)]); await inspector.inspect([document('no-time', null)])
  assert.equal(calls, 6)
})
test('共享两秒截止时限、最多四路，并且超时不标扫描件', async () => {
  let active = 0; let peak = 0; let now = 1000
  const deadlines: number[] = []
  const inspector = new DocumentRetrievalHealth({ listChunks: async (_id, input) => {
    active++; peak = Math.max(peak, active); deadlines.push(input.deadline!)
    await Promise.resolve()
    now = 3000; active--; throw new Error('timeout')
  } }, () => now)
  assert.deepEqual(await inspector.inspect(Array.from({ length: 50 }, (_, i) => document(String(i)))), Array(50).fill('unknown'))
  assert.equal(peak, 4)
  assert.deepEqual(deadlines, [3000, 3000, 3000, 3000])
})

test('重解析主动失效，避免相同更新时间复用旧抽样；空结果每次可重试', async () => {
  let calls = 0; let content = image
  const inspector = new DocumentRetrievalHealth({ listChunks: async () => { calls++; return { contents: content ? [content] : [], total: content ? 1 : 0 } } })
  assert.deepEqual(await inspector.inspect([document()]), ['images_only'])
  inspector.invalidate('doc'); content = text
  assert.deepEqual(await inspector.inspect([document()]), ['text'])
  assert.equal(calls, 2)
  content = ''
  await inspector.inspect([document('empty')]); await inspector.inspect([document('empty')])
  assert.equal(calls, 4)
})
