import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'

import { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import type { ArtifactTextExtraction, ArtifactTextExtractorPort, BinaryTextFile } from '../../modules/workbench/application/container-artifact-text-extractor.ts'
import { PostgresContentService } from '../../modules/workbench/application/postgres-content-service.ts'
import { PostgresConversationRepository } from '../../modules/workbench/application/postgres-conversation-repository.ts'
import { LocalObjectStorage } from '../storage/local-object-storage.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

const userId = 'U00001'
const teamWorkspace = 'ws-supply'
const pdf = Buffer.from('%PDF-1.7 fixture')
const office = Buffer.from('PK fixture')

let throwaway: ThrowawayDatabase
let database: DatabaseClient
let storageRoot: string
let content: PostgresContentService
let personalSession: string
let teamSession: string
let respond: (file: BinaryTextFile) => Promise<ArtifactTextExtraction | null>
const seen: string[] = []

const parsed = (file: BinaryTextFile): ArtifactTextExtraction => ({
  ok: true, detectedType: file.type, text: `${file.name} 的正文`, pageCount: 2, sheetCount: null, rowCount: null,
})
const extractor: ArtifactTextExtractorPort = {
  extract: files => Promise.all(files.map(file => { seen.push(file.name); return respond(file) })),
}

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_upload_extraction', maxConnections: 5 })
  database = throwaway.client
  storageRoot = await mkdtemp(join(tmpdir(), 'dsh-upload-extraction-'))
  content = new PostgresContentService(
    database, new LocalObjectStorage(storageRoot), new PostgresAuthorizationService(database), undefined, undefined, { uploadTextExtractor: extractor },
  )
  const conversations = new PostgresConversationRepository(database)
  personalSession = (await conversations.createSession({ userId, title: '个人' })).id
  teamSession = (await conversations.createSession({ userId, title: '团队', workspaceId: teamWorkspace })).id
})

beforeEach(() => {
  respond = async file => parsed(file)
  seen.length = 0
})

after(async () => {
  await throwaway.dispose()
  await rm(storageRoot, { recursive: true, force: true })
})

/** Everything an upload may leave behind; compared before and after a refused one. */
async function footprint() {
  const [rows] = await database<Record<string, number>[]>`
    select (select count(*) from file_objects)::integer as objects, (select count(*) from file_extractions)::integer as extractions,
           (select count(*) from workspace_files)::integer as files, (select count(*) from workspace_file_versions)::integer as versions,
           (select count(*) from workspace_activity_events)::integer as activities
  `
  return { ...rows, stored: (await readdir(storageRoot, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).length }
}

async function extractionOf(fileId: string) {
  const [row] = await database<{ version: string; status: string; code: string | null }[]>`
    select extractor_version as version, status, error_code as code from file_extractions where file_id = ${fileId}
  `
  return row
}

const uploads: Array<[string, (name: string, bytes: Buffer) => Promise<{ id: string }>]> = [
  ['个人会话附件', (name, bytes) => content.storeSessionFile(personalSession, name, '', bytes, userId)],
  ['团队会话附件', (name, bytes) => content.storeSessionFile(teamSession, name, '', bytes, userId)],
  ['共享文件首版', (name, bytes) => content.storeWorkspaceFile(teamWorkspace, name, '', bytes, userId)],
  ['个人材料', (name, bytes) => content.storePersonalFile(name, '', bytes, userId)],
]

test('every upload entry takes Office and PDF text from the container and records its version', async () => {
  for (const [label, upload] of uploads) {
    const file = await upload(`${label}.pdf`, pdf)
    assert.deepEqual({ ...await extractionOf(file.id) }, { version: 'exec-office-v2', status: 'succeeded', code: null }, label)
  }
  const first = await content.storeWorkspaceFile(teamWorkspace, '版本.xlsx', '', office, userId)
  const second = await content.uploadWorkspaceFileVersion({
    workspaceId: teamWorkspace, logicalFileId: first.logicalFileId!, name: '版本.docx', mimeType: '', bytes: office, note: null, actorUserId: userId,
  })
  assert.equal(second.versionNo, 2)
  assert.equal((await extractionOf(second.id))?.version, 'exec-office-v2')
  assert.equal(seen.length, uploads.length + 2)
  // Text stays in the service.
  const text = await content.storeSessionFile(personalSession, '说明.txt', '', Buffer.from('文字'), userId)
  assert.equal((await extractionOf(text.id))?.version, 'm4-basic-v1')
  assert.equal(seen.length, uploads.length + 2)
})

test('an upload that could not be tried asks to retry later and leaves nothing behind', async () => {
  const shared = await content.storeWorkspaceFile(teamWorkspace, '已有.txt', '', Buffer.from('v1'), userId)
  const before = await footprint()
  const refused = { status: 503, message: '暂时无法解析文件', suggestion: '请稍后重试。' }
  const attempts = [...uploads.map(([, upload]) => () => upload('排队.pdf', pdf)), () => content.uploadWorkspaceFileVersion({
    workspaceId: teamWorkspace, logicalFileId: shared.logicalFileId!, name: '排队.pdf', mimeType: '', bytes: pdf, note: null, actorUserId: userId,
  })]
  for (const outcome of [async () => { throw new Error('等待解析容器超时') }, async () => null]) {
    respond = outcome
    for (const attempt of attempts) await assert.rejects(attempt(), refused)
  }
  assert.deepEqual(await footprint(), before)
})

test('a file that cannot be read is refused with the reason and what to do, and kept as a failed record', async () => {
  respond = async file => ({ ok: false, detectedType: file.type, code: 'PDF_SCANNED', message: '这份 PDF 是扫描件或图片，无法读取文字' })
  const refused = { status: 422, message: '这份 PDF 是扫描件或图片，无法读取文字', suggestion: '请上传带文字的版本。' }
  for (const [label, upload] of uploads) await assert.rejects(upload(`扫描-${label}.pdf`, pdf), refused, label)
  const rows = await database<{ name: string; status: string; code: string }[]>`
    select f.original_name as name, fe.status, fe.error_code as code from file_objects f join file_extractions fe on fe.file_id = f.id
     where f.original_name like '扫描-%'
  `
  assert.equal(rows.length, uploads.length)
  assert.ok(rows.every(row => row.status === 'failed' && row.code === 'PDF_SCANNED'))

  // A failed new version is kept, but the current version stays the one that can be read.
  const shared = await content.storeWorkspaceFile(teamWorkspace, '制度.txt', '', Buffer.from('v1'), userId)
  await assert.rejects(content.uploadWorkspaceFileVersion({
    workspaceId: teamWorkspace, logicalFileId: shared.logicalFileId!, name: '制度.pdf', mimeType: '', bytes: pdf, note: null, actorUserId: userId,
  }), refused)
  const versions = await database<{ no: number; status: string; latest: number }[]>`
    select v.version_no as no, v.parse_status as status, w.latest_version_no as latest
      from workspace_file_versions v join workspace_files w on w.id = v.logical_file_id
     where v.logical_file_id = ${shared.logicalFileId} order by v.version_no
  `
  assert.deepEqual(versions.map(row => ({ ...row })), [{ no: 1, status: 'succeeded', latest: 1 }, { no: 2, status: 'failed', latest: 1 }])
})

test('versions of a shared file keep the order they were uploaded in, however long each takes to parse', async () => {
  const shared = await content.storeWorkspaceFile(teamWorkspace, '计划.txt', '', Buffer.from('v1'), userId)
  let release: () => void = () => undefined
  const slow = new Promise<void>(resolve => { release = resolve })
  respond = async file => {
    if (file.name === '先传.pdf') await slow
    if (file.name === '读不了.pdf') return { ok: false, detectedType: 'pdf', code: 'PDF_SCANNED', message: '扫描件' }
    return parsed(file)
  }
  const upload = (name: string) => content.uploadWorkspaceFileVersion({
    workspaceId: teamWorkspace, logicalFileId: shared.logicalFileId!, name, mimeType: '', bytes: pdf, note: null, actorUserId: userId,
  })
  const first = upload('先传.pdf')
  const failed = assert.rejects(upload('读不了.pdf'), { status: 422 })
  const last = upload('后传.pdf')
  while (seen.length < 3) await new Promise(resolve => setTimeout(resolve, 5))
  release()
  await failed
  assert.deepEqual([(await first).versionNo, (await last).versionNo], [2, 4])
  // A failed upload does not hold up later ones.
  assert.equal((await upload('再传.pdf')).versionNo, 5)
})

test('files whose content plainly is not the format are refused without starting a container', async () => {
  for (const name of ['伪装.pdf', '加密.docx', '伪装.xlsx']) {
    await assert.rejects(content.storeSessionFile(personalSession, name, '', Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), userId), { status: 422, message: '文件需要密码或已损坏' })
  }
  assert.deepEqual(seen, [])
})

test('access lost while the file was being parsed refuses the upload', async () => {
  const conversations = new PostgresConversationRepository(database)
  const closing = (await conversations.createSession({ userId, title: '将关闭' })).id
  respond = async file => {
    await database`update sessions set status = 'archived' where id = ${closing}`
    return parsed(file)
  }
  await assert.rejects(content.storeSessionFile(closing, '迟到.pdf', '', pdf, userId), { status: 403 })
  const rows = await database`select id from file_objects where original_name = '迟到.pdf'`
  assert.equal(rows.length, 0)
})

test('files parsed by earlier versions can still be attached, and five sampled files fit one Run', async () => {
  const files = []
  respond = async file => ({ ...parsed(file), text: `# XLSX 文件摘要（仅含部分内容）\n${'x'.repeat(200 * 1024 - 60)}` }) as ArtifactTextExtraction
  for (let index = 0; index < 5; index += 1) files.push(await content.storeSessionFile(personalSession, `明细${index}.xlsx`, '', office, userId))
  for (const [index, version] of ['m4-basic-v1', 'exec-office-v1'].entries()) {
    await database`update file_extractions set extractor_version = ${version} where file_id = ${files[index]!.id}`
  }
  const prepared = await content.prepareRuntimeFiles({ sessionId: personalSession, fileIds: files.map(file => file.id), userId })
  assert.equal(prepared.filter(file => file.mount && file.original).length, 5)
})
