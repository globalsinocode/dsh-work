/**
 * P1 conversation input fixture: disposable PostgreSQL + synthetic Runtime + prompt
 * enhancement service. No DSH, model or production database.
 */
import { PersonalBrowserRuntime } from '../../server/src/infrastructure/postgres/personal-browser-runtime.ts'
import { personalWorkbenchFixture } from '../../server/src/infrastructure/postgres/personal-workbench-test-fixture.ts'
import { registerPromptEnhancementRoutes } from '../../server/src/http/workbench/prompt-enhancement-routes.ts'
import { registerSpeechRoutes } from '../../server/src/http/workbench/speech-routes.ts'
import { requireRequestIdentity } from '../../server/src/http/router.ts'

class ConversationInputRuntime extends PersonalBrowserRuntime {
  override execute(manifest: Parameters<PersonalBrowserRuntime['execute']>[0]) {
    if (manifest.user_context.user_id === 'U00004') {
      manifest = { ...manifest, input: { ...manifest.input, message: `P1-保持运行 ${manifest.input.message}` } }
    }
    return super.execute(manifest)
  }
}
const runtime = new ConversationInputRuntime()
const fixture = await personalWorkbenchFixture('dsh_conversation_input_browser', {
  port: Number(process.env.DSH_WORK_SERVER_PORT ?? 4396),
  browser: true,
  runtime,
  promptEnhancementDigestKey: 'p1-conversation-input-digest-key',
})

for (const [userId, displayName] of [['U00002', '周衡'], ['U00003', '配额测试员工'], ['U00004', '取消测试员工'], ['U00005', '失败测试员工']] as const) {
  await fixture.db.client`
    insert into users (id, tenant_id, external_subject, display_name, status)
    values (${userId}, 'tenant-dsh-work', ${`test:${userId}`}, ${displayName}, 'active')
    on conflict (id) do nothing
  `
  await fixture.db.client`
    insert into user_roles (tenant_id, user_id, role_id)
    values ('tenant-dsh-work', ${userId}, 'role-employee')
    on conflict do nothing
  `
  await fixture.db.client`
    insert into workspaces (id, tenant_id, name, description, workspace_type, created_by, status)
    values (${`ws-personal-${userId}`}, 'tenant-dsh-work', '我的空间', '测试个人空间', 'personal', ${userId}, 'active')
    on conflict (id) do nothing
  `
}

registerPromptEnhancementRoutes(
  fixture.router,
  fixture.promptEnhancementService,
  fixture.orchestration.promptEnhancements,
  fixture.auth,
  (runId, userId) => fixture.orchestration.cancel(runId, userId),
)

// Test-only observation/control routes. They expose only the current test user's record and
// exercise terminal CAS for a deliberately late completion; they are not production fallbacks.
fixture.router.get('/api/workbench/v1/testing/conversation-input/latest-enhancement', async (_request, context) => {
  requireRequestIdentity(context, 'workbench')
  const [row] = await fixture.db.client<{ id: string; userId: string; workspaceId: string }[]>`
    select id, user_id as "userId", workspace_id as "workspaceId"
      from prompt_enhancements
     where tenant_id = 'tenant-dsh-work'
     order by created_at desc limit 1
  `
  if (!row) return { data: null }
  return { data: await fixture.promptEnhancementService!.get({ userId: row.userId, workspaceId: row.workspaceId, id: row.id }) }
})
fixture.router.post('/api/workbench/v1/testing/conversation-input/enhancements/:id/late-success', async (_request, context) => {
  requireRequestIdentity(context, 'workbench')
  const id = context.params['id'] ?? ''
  const [row] = await fixture.db.client<{ userId: string; workspaceId: string }[]>`
    select user_id as "userId", workspace_id as "workspaceId"
      from prompt_enhancements where tenant_id = 'tenant-dsh-work' and id = ${id}
  `
  if (!row) return { data: null }
  await fixture.promptEnhancementService!.complete({ id, text: '迟到的增强结果不得复活终态' })
  return { data: await fixture.promptEnhancementService!.get({ userId: row.userId, workspaceId: row.workspaceId, id }) }
})

const speech = {
  status: async () => ({ enabled: true, maxSeconds: 60, maxBytes: 10 * 1024 * 1024, supportedFormats: ['audio/webm;codecs=opus'] }),
  assertAvailable: async () => undefined,
  acquire: async () => 'p1-speech-attempt',
  renew: async () => undefined,
  transcribe: async () => ({ text: 'P1 语音转写结果' }),
  release: async () => undefined,
}
registerSpeechRoutes(fixture.router, speech as never, fixture.auth)

console.log(`conversation input P1 fixture listening on ${fixture.origin}`)
