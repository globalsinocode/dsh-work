/**
 * P1 conversation input fixture: disposable PostgreSQL + synthetic Runtime + prompt
 * enhancement service. No DSH, model or production database.
 */
import { PersonalBrowserRuntime } from '../../server/src/infrastructure/postgres/personal-browser-runtime.ts'
import { personalWorkbenchFixture } from '../../server/src/infrastructure/postgres/personal-workbench-test-fixture.ts'
import { registerPromptEnhancementRoutes } from '../../server/src/http/workbench/prompt-enhancement-routes.ts'

const fixture = await personalWorkbenchFixture('dsh_conversation_input_browser', {
  port: Number(process.env.DSH_WORK_SERVER_PORT ?? 4396),
  browser: true,
  runtime: new PersonalBrowserRuntime(),
  promptEnhancementDigestKey: 'p1-conversation-input-digest-key',
})

registerPromptEnhancementRoutes(
  fixture.router,
  fixture.promptEnhancementService,
  fixture.orchestration.promptEnhancements,
  fixture.auth,
)

console.log(`conversation input P1 fixture listening on ${fixture.origin}`)
