import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { personalWorkbenchFixture, testTenant } from './personal-workbench-test-fixture.ts'
import { testAttemptManifest } from './test-attempt-manifest.ts'

// CHAT-DELETE-01（docs/design/chat-delete-plan.md，CD-S1）：按轮删除、删除 AI 同事全部对话、
// 群组从本人列表移除；删除后的轮次不进模型上下文、摘要与显示，并发下锁序与修订号成立。
let f: Awaited<ReturnType<typeof personalWorkbenchFixture>>
before(async () => {
  f = await personalWorkbenchFixture('dsh_chat_delete', { browser: true })
  await f.db.client`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values ('U00002', ${testTenant}, 'directory:chat-delete-U00002', '另一位员工', 'active', 'local', true)`
  await f.db.client`insert into user_roles (tenant_id, user_id, role_id) values (${testTenant}, 'U00002', 'role-employee') on conflict do nothing`
})
after(async () => { await f?.close() })

const user = 'U00001'
const agentId = 'agent-dsh-work-assistant'
let clock = Date.parse('2026-12-01T00:00:00.000Z')
const tick = () => new Date(clock += 1000).toISOString()

async function round(sessionId: string, prompt: string, options: { status?: string; answer?: string | null; blocked?: boolean } = {}) {
  if (options.blocked) {
    const id = `message-blocked-${randomUUID()}`
    await f.db.client`insert into messages (id, tenant_id, session_id, run_id, role, content, not_sent_to_model, created_at)
      values (${id}, ${testTenant}, ${sessionId}, null, 'user', ${prompt}, true, ${tick()})`
    return { runId: null, promptId: id, answerId: null }
  }
  const runId = await f.run(sessionId, options.status ?? 'succeeded')
  const at = tick()
  await f.db.client`update runs set created_at = ${at} where id = ${runId}`
  const promptId = `message-user-${runId}`
  await f.db.client`insert into messages (id, tenant_id, session_id, run_id, role, content, created_at)
    values (${promptId}, ${testTenant}, ${sessionId}, ${runId}, 'user', ${prompt}, ${at})`
  let answerId: string | null = null
  if (options.answer !== null) {
    answerId = `message-${randomUUID()}`
    await f.db.client`insert into messages (id, tenant_id, session_id, run_id, role, content, created_at)
      values (${answerId}, ${testTenant}, ${sessionId}, ${runId}, 'assistant', ${options.answer ?? `${prompt}的回答`}, ${tick()})`
  }
  return { runId, promptId, answerId }
}

async function session(title: string) {
  return f.conversations.createSession({ userId: user, title })
}

function del(path: string, userId = user) {
  return f.api(path, { method: 'DELETE', headers: { 'x-test-user-id': userId } })
}

async function sessionRow(id: string) {
  const [row] = await f.db.client<{ title: string; status: string; revision: number }[]>`
    select title, status, history_revision as revision from sessions where id = ${id}`
  return row!
}

test('删除一轮：从回答删除也删掉提问，模型上下文与列表计数不再包含它，标题换成下一轮', async () => {
  const s = await session('第一轮提问')
  const first = await round(s.id, '第一轮提问')
  const second = await round(s.id, '第二轮提问')
  const third = await round(s.id, '第三轮提问')

  const response = await del(`/sessions/${s.id}/messages/${first.answerId}`)
  assert.equal(response.status, 200)
  assert.deepEqual(new Set(response.body.data.removedMessageIds), new Set([first.promptId, first.answerId]))
  assert.equal(response.body.data.title, '第二轮提问')
  assert.equal(response.body.data.sessionArchived, false)
  const row = await sessionRow(s.id)
  assert.equal(row.title, '第二轮提问')
  assert.equal(row.revision, 1)

  const history = await f.conversations.getConversationMessages(s.id, third.runId)
  assert.deepEqual(history.map(item => item.content), ['第二轮提问', '第二轮提问的回答'])
  const listed = await f.conversations.getSessionForUser(s.id, user)
  assert.equal(listed.runCount, 2)

  // 幂等：再删同一轮不报错、不再改修订号。
  const again = await del(`/sessions/${s.id}/messages/${first.promptId}`)
  assert.equal(again.status, 200)
  assert.deepEqual(again.body.data.removedMessageIds, [])
  assert.equal((await sessionRow(s.id)).revision, 1)

  // 显示：该对话的运行详情不再带出删除的消息与轮次。
  const detail = await f.api(`/runs/${third.runId}`)
  assert.equal(detail.status, 200)
  const contents = (detail.body.data.messages as Array<{ content: string }>).map(item => item.content)
  assert.equal(contents.includes('第一轮提问'), false)
  assert.equal(contents.includes('第二轮提问'), true)
  assert.deepEqual((detail.body.data.threadRuns as Array<{ runId: string }>).map(item => item.runId), [second.runId, third.runId])
  // 任务列表不再列出删除的一轮。
  const tasks = await f.api('/tasks')
  assert.equal((tasks.body.data as Array<{ id: string }>).some(item => item.id === first.runId), false)
})

test('标题改过时不换；删到一轮不剩时对话随之归档', async () => {
  const s = await session('我改过的标题')
  const only = await round(s.id, '唯一一轮')
  const response = await del(`/sessions/${s.id}/messages/${only.promptId}`)
  assert.equal(response.status, 200)
  assert.equal(response.body.data.sessionArchived, true)
  assert.equal(response.body.data.title, '我改过的标题')
  assert.equal((await sessionRow(s.id)).status, 'archived')
  // 已归档的对话再删按幂等成功。
  const again = await del(`/sessions/${s.id}/messages/${only.promptId}`)
  assert.equal(again.status, 200)
  assert.equal(again.body.data.sessionArchived, true)
})

test('被拦下的提问不拿来做标题；只剩被拦下的提问时不归档', async () => {
  const s = await session('正常提问')
  const normal = await round(s.id, '正常提问')
  await round(s.id, '含密钥的提问 sk-xxxx', { blocked: true })
  const response = await del(`/sessions/${s.id}/messages/${normal.promptId}`)
  assert.equal(response.status, 200)
  assert.equal(response.body.data.title, '未发送的对话')
  assert.equal(response.body.data.sessionArchived, false)
})

test('标题来源跳过被拦下的提问：删到只剩被拦下的提问前，标题不会停在已删除的提问上', async () => {
  const s = await session('第一轮')
  const first = await round(s.id, '第一轮')
  await round(s.id, '被拦下 sk-xxxx', { blocked: true })
  const third = await round(s.id, '第三轮')
  assert.equal((await del(`/sessions/${s.id}/messages/${first.promptId}`)).body.data.title, '第三轮')
  const response = await del(`/sessions/${s.id}/messages/${third.answerId}`)
  assert.equal(response.body.data.title, '未发送的对话')
  assert.equal((await sessionRow(s.id)).title, '未发送的对话')
})

test('没有 Run 的提问只删它自己；运行中的一轮拒绝；群组对话与他人对话拒绝', async () => {
  const s = await session('拦截')
  const kept = await round(s.id, '拦截')
  const blocked = await round(s.id, '被拦下', { blocked: true })
  const removed = await del(`/sessions/${s.id}/messages/${blocked.promptId}`)
  assert.deepEqual(removed.body.data.removedMessageIds, [blocked.promptId])

  const running = await round(s.id, '还在跑', { status: 'running', answer: null })
  const conflict = await del(`/sessions/${s.id}/messages/${running.promptId}`)
  assert.equal(conflict.status, 409)
  assert.match(conflict.body.error.message, /还在运行/)
  // 其他轮不受运行中的一轮影响。
  assert.equal((await del(`/sessions/${s.id}/messages/${kept.answerId}`)).status, 200)

  const other = await del(`/sessions/${s.id}/messages/${running.promptId}`, 'U00002')
  assert.equal(other.status, 403)
  assert.match(other.body.error.message, /不可访问/)

  const team = await f.team()
  const teamSession = await f.conversations.createSession({ userId: user, title: '团队', workspaceId: team })
  const teamRound = await round(teamSession.id, '团队提问')
  const denied = await del(`/sessions/${teamSession.id}/messages/${teamRound.promptId}`)
  assert.equal(denied.status, 403)
  assert.equal((await del(`/sessions/${s.id}/messages/no-such-message`)).status, 404)
})

test('删除的一轮不能重试：接口快速拒绝，创建 Attempt 时在 Run 锁内复核', async () => {
  const s = await session('重试')
  await round(s.id, '保留')
  const failed = await round(s.id, '失败的一轮', { status: 'failed', answer: null })
  assert.equal((await del(`/sessions/${s.id}/messages/${failed.promptId}`)).status, 200)
  const retried = await f.api(`/runs/${failed.runId}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(retried.status, 409)
  await assert.rejects(f.runs.createAttempt({
    tenantId: testTenant, runId: failed.runId!, runtimeId: 'runtime-local-01',
    manifest: testAttemptManifest('task', failed.runId!), manifestSha256: 'test', modelRouteSnapshot: {},
  }), /已删除/)
})

test('并发：删除一轮与重试同一轮不会同时成功', async () => {
  for (let index = 0; index < 5; index += 1) {
    const s = await session(`并发重试 ${index}`)
    await round(s.id, '保留')
    const failed = await round(s.id, `失败 ${index}`, { status: 'failed', answer: null })
    const [removal, attempt] = await Promise.allSettled([
      f.conversations.removeRound({ sessionId: s.id, messageId: failed.promptId, userId: user }),
      f.runs.createAttempt({
        tenantId: testTenant, runId: failed.runId!, runtimeId: 'runtime-local-01',
        manifest: testAttemptManifest('task', failed.runId!), manifestSha256: 'test', modelRouteSnapshot: {},
      }),
    ])
    assert.notEqual(removal.status === 'fulfilled' && attempt.status === 'fulfilled', true, '删除与重试不能都成功')
    const [run] = await f.db.client<{ removed: boolean; status: string }[]>`
      select removed_at is not null as removed, status from runs where id = ${failed.runId}`
    assert.equal(run!.removed && run!.status === 'queued', false, '删除的一轮不能重新排队')
  }
})

test('并发：删除最后一轮与发起新一轮不会留下带运行中 Run 的已归档对话', async () => {
  for (let index = 0; index < 5; index += 1) {
    const s = await session(`并发发送 ${index}`)
    const only = await round(s.id, `唯一 ${index}`)
    await Promise.allSettled([
      f.conversations.removeRound({ sessionId: s.id, messageId: only.promptId, userId: user }),
      f.runs.createRun({ tenantId: testTenant, sessionId: s.id, requestedBy: user, idempotencyKey: randomUUID() }),
    ])
    const [state] = await f.db.client<{ status: string; active: number }[]>`
      select s.status, (select count(*)::integer from runs r where r.session_id = s.id and r.status = 'queued') as active
        from sessions s where s.id = ${s.id}`
    assert.equal(state!.status === 'archived' && state!.active > 0, false)
  }
})

test('摘要随删除失效：旧摘要不再使用，删除前读到的修订号不能预留，生成中的摘要记为过期', async () => {
  const s = await session('摘要')
  const first = await round(s.id, '第一轮')
  const second = await round(s.id, '第二轮')
  await round(s.id, '第三轮')
  const position = { id: second.answerId!, createdAt: (await f.db.client<{ at: string }[]>`
    select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at from messages where id = ${second.answerId}`)[0]!.at }

  // 已完成的摘要：删除一轮后不再使用。
  const revision = (await f.conversations.getSessionHistoryRevision(s.id))!
  const done = await f.conversations.beginConversationSummary({ sessionId: s.id, coverThrough: position, coveredMessageCount: 3, historyRevision: revision })
  assert.ok(done)
  const summaryRun = await f.runs.createRun({ tenantId: testTenant, sessionId: null, workspaceId: (await f.conversations.findSessionRow(s.id))!.workspaceId,
    requestedBy: user, idempotencyKey: done, taskSourceType: 'system', taskSourceRef: `session-summary:${s.id}`, taskCorrelationKey: done })
  await f.conversations.attachConversationSummaryRun(done, summaryRun.id)
  assert.equal(await f.conversations.finishConversationSummary(summaryRun.id, { content: '含第一轮的摘要', sha256: 'a'.repeat(64) }), true)
  assert.equal((await f.conversations.getCurrentConversationSummary(s.id))?.content, '含第一轮的摘要')

  // 生成中的摘要：期间删除一轮，完成时记为过期。
  const pendingSession = await session('生成中')
  await round(pendingSession.id, 'A')
  const pendingSecond = await round(pendingSession.id, 'B')
  const pendingRevision = (await f.conversations.getSessionHistoryRevision(pendingSession.id))!
  const pendingPosition = { id: pendingSecond.promptId, createdAt: '2026-12-01T00:00:00.000Z' }
  const pending = await f.conversations.beginConversationSummary({ sessionId: pendingSession.id, coverThrough: pendingPosition, coveredMessageCount: 1, historyRevision: pendingRevision })
  assert.ok(pending)
  const pendingRun = await f.runs.createRun({ tenantId: testTenant, sessionId: null, workspaceId: (await f.conversations.findSessionRow(pendingSession.id))!.workspaceId,
    requestedBy: user, idempotencyKey: pending, taskSourceType: 'system', taskSourceRef: `session-summary:${pendingSession.id}`, taskCorrelationKey: pending })
  await f.conversations.attachConversationSummaryRun(pending, pendingRun.id)
  await f.conversations.removeRound({ sessionId: pendingSession.id, messageId: pendingSecond.promptId, userId: user })
  assert.equal(await f.conversations.finishConversationSummary(pendingRun.id, { content: '过期的摘要', sha256: 'b'.repeat(64) }), true)
  const [closed] = await f.db.client<{ status: string; reason: string | null; content: string | null }[]>`
    select status, failure_reason as reason, content from session_summaries where id = ${pending}`
  assert.deepEqual(closed, { status: 'failed', reason: 'stale_revision', content: null })

  await f.conversations.removeRound({ sessionId: s.id, messageId: first.promptId, userId: user })
  assert.equal(await f.conversations.getCurrentConversationSummary(s.id), null)
  // 删除前读到的修订号：不能预留。
  assert.equal(await f.conversations.beginConversationSummary({ sessionId: s.id, coverThrough: position, coveredMessageCount: 2, historyRevision: revision }), null)
  const current = (await f.conversations.getSessionHistoryRevision(s.id))!
  assert.ok(await f.conversations.beginConversationSummary({ sessionId: s.id, coverThrough: position, coveredMessageCount: 2, historyRevision: current }))
})

test('删除与 AI 同事的全部对话：有运行中的对话时整体拒绝，之后归档全部且幂等', async () => {
  const userId = 'U00002'
  const a = await f.conversations.createSession({ userId, title: '甲' })
  const b = await f.conversations.createSession({ userId, title: '乙' })
  const running = await f.run(b.id, 'running')
  await f.db.client`update runs set requested_by = ${userId} where id = ${running}`
  const path = `/me/conversation-targets/agent/${agentId}/sessions`
  const row = async () => ((await f.api('/me/conversation-targets', { headers: { 'x-test-user-id': userId } })).body.data.items as Array<{ id: string; hasActiveRun: boolean }>)
    .find(item => item.id === agentId)
  assert.equal((await row())?.hasActiveRun, true, '列表标出有运行在途，前端据此置灰删除')
  const conflict = await del(path, userId)
  assert.equal(conflict.status, 409)
  assert.equal((await sessionRow(a.id)).status, 'active', '拒绝时一段也不归档')

  await f.db.client`update runs set status = 'succeeded' where id = ${running}`
  assert.equal((await row())?.hasActiveRun, false)
  const done = await del(path, userId)
  assert.equal(done.status, 200)
  assert.equal(done.body.data.archivedCount, 2)
  assert.equal((await sessionRow(a.id)).status, 'archived')
  assert.equal((await sessionRow(b.id)).status, 'archived')
  const again = await del(path, userId)
  assert.equal(again.body.data.archivedCount, 0)
  // 只影响本人。
  const mine = await session('我的对话')
  assert.equal((await sessionRow(mine.id)).status, 'active')
})

test('群组从本人列表移除：群里有新消息时回来；可显式恢复；无权群组 404', async () => {
  const team = await f.team()
  const discussion = await f.conversations.createSession({ userId: 'U00008', title: '讨论', workspaceId: team, agentVersionId: null })
  await f.db.client`insert into messages (id, tenant_id, session_id, role, content, sender_user_id, created_at)
    values (${randomUUID()}, ${testTenant}, ${discussion.id}, 'user', '旧消息', 'U00008', now() - interval '1 hour')`
  const listed = async () => ((await f.api('/me/conversation-targets?limit=100')).body.data.items as Array<{ type: string; id: string; unreadCount: number }>)
    .find(item => item.type === 'group' && item.id === team)

  assert.ok(await listed())
  const hidden = await f.api(`/me/conversation-targets/group/${team}/hide`, { method: 'POST' })
  assert.equal(hidden.status, 200)
  assert.equal(await listed(), undefined)

  await f.db.client`insert into messages (id, tenant_id, session_id, role, content, sender_user_id, created_at)
    values (${randomUUID()}, ${testTenant}, ${discussion.id}, 'user', '新消息', 'U00008', now())`
  const back = await listed()
  assert.ok(back, '有新消息后回到列表')
  assert.equal(back.unreadCount, 1, '移除时视为已读，只有新消息算未读')

  assert.equal((await f.api(`/me/conversation-targets/group/${team}/hide`, { method: 'POST' })).status, 200)
  assert.equal(await listed(), undefined)
  assert.equal((await del(`/me/conversation-targets/group/${team}/hide`)).status, 200)
  assert.ok(await listed())

  assert.equal((await f.api(`/me/conversation-targets/group/${team}/hide`, { method: 'POST', headers: { 'x-test-user-id': 'U00002' } })).status, 404)
})
