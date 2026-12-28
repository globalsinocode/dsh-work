import assert from 'node:assert/strict'
import { test } from 'node:test'

import { extractDocument } from './document-extractor.ts'
import { extractDocumentOffThread } from './document-extraction-runner.ts'

/** 让很小的样本也走工作线程。 */
const offThread = { offThreadBytes: 0 }

test('工作线程解析的结果与主线程一致', async () => {
  const csv = Buffer.from('物料,库存\nA-01,120\n')
  assert.deepEqual(await extractDocumentOffThread('库存.csv', csv, offThread), extractDocument('库存.csv', csv))
})

test('工作线程里的解析错误带回原错误码', async () => {
  await assert.rejects(extractDocumentOffThread('损坏.csv', Buffer.from('a\n"b'), offThread), { code: 'CSV_QUOTE_INVALID', message: 'CSV 存在未闭合的引号' })
})

test('较小的文件在主线程解析，不受超时影响', async () => {
  assert.equal((await extractDocumentOffThread('a.txt', Buffer.from('你好'), { timeoutMs: 0 })).text, '你好')
})

test('解析超时结束工作线程并返回 FILE_EXTRACTION_TIMEOUT', async () => {
  // 1 毫秒内工作线程还没启动完，必然超时。
  await assert.rejects(extractDocumentOffThread('超时.txt', Buffer.from('超时'), { ...offThread, timeoutMs: 1 }), { code: 'FILE_EXTRACTION_TIMEOUT' })
  // 超时释放了槽位，后续解析照常进行。
  assert.equal((await extractDocumentOffThread('超时.txt', Buffer.from('超时'), offThread)).text, '超时')
})

test('超过并发上限的解析排队完成，结果各自正确', async () => {
  const results = await Promise.all(Array.from({ length: 5 }, (_, index) => extractDocumentOffThread(`${index}.txt`, Buffer.from(`第${index}份`), offThread)))
  assert.deepEqual(results.map(result => result.text), ['第0份', '第1份', '第2份', '第3份', '第4份'])
})
