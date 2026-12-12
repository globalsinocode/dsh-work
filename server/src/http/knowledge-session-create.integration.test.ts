import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { personalWorkbenchFixture, testTenant } from '../infrastructure/postgres/personal-workbench-test-fixture.ts'
import { PersonalBrowserRuntime } from '../infrastructure/postgres/personal-browser-runtime.ts'
import { PostgresKnowledgeConnection } from '../modules/knowledge/knowledge-connection.ts'
import { PostgresKnowledgeBaseService } from '../modules/knowledge/postgres-knowledge-base-service.ts'
import { PostgresOperationsService } from '../modules/admin/application/postgres-operations-service.ts'
import { WeKnoraDouble } from '../testing/weknora-double.ts'
import { registerKnowledgeRoutes } from './workbench/knowledge-routes.ts'

let f: Awaited<ReturnType<typeof personalWorkbenchFixture>>
const double = new WeKnoraDouble()
before(async () => {
  f = await personalWorkbenchFixture('dsh_kb_session_create', { runtime: new PersonalBrowserRuntime() })
  const baseUrl = await double.start()
  const connection = new PostgresKnowledgeConnection(f.db.client, { bootstrap: { baseUrl, apiKey: double.apiKey, embeddingModelId: 'embed-1' } })
  await connection.ensureBootstrap()
  registerKnowledgeRoutes(f.router, new PostgresKnowledgeBaseService(f.db.client, new PostgresOperationsService(f.db.client), connection))
  await f.db.client`insert into external_knowledge_bases (id,tenant_id,connection_id,external_id,name,owner_user_id,created_by)
    values ('kb-regression',${testTenant},${connection.connectionId},'kb-source','回归库','U00001','U00001')`
})
after(async () => { await double.stop(); await f?.close() })

for (const old of [false, true]) test(old ? '已有 Run 的旧会话可以补选知识库' : '真实 createSession 新会话为 active，可立即选择知识库', async () => {
  const created = await f.api('/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: old ? '旧会话' : '新会话' }) })
  assert.equal(created.status, 201)
  const id = created.body.data.id as string
  if (old) {
    const run = await f.orchestration.startRun({ userId: 'U00001', sessionId: id, prompt: '先进行一轮问答', idempotencyKey: `kb-regression-${id}` })
    assert.ok(run?.id)
  }
  const selected = await f.api(`/sessions/${id}/knowledge-bases`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ knowledgeBaseIds: ['kb-regression'] }) })
  assert.equal(selected.status, 200, JSON.stringify(selected.body))
  const read = await f.api(`/sessions/${id}/knowledge-bases`)
  assert.equal(read.status, 200)
  assert.equal(read.body.data[0].id, 'kb-regression')
  const [session] = await f.db.client`select status from sessions where tenant_id=${testTenant} and id=${id}`
  assert.equal(session?.status, 'active')
})
