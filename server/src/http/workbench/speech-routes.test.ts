import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { test } from 'node:test'

import { Router } from '../router.ts'
import { registerSpeechRoutes } from './speech-routes.ts'

test('speech config returns only availability, max duration and sample rate (voice input plan 3.1)', async () => {
  let available = true
  const router = new Router({
    authenticateApi: async (_request, audience) => ({
      audience, applicationId: 'test-workbench', sessionHash: 'session-U1', userId: 'U1', subject: 'test:U1',
      profile: { id: 'U1', name: 'U1', title: '员工', department: '研发', avatarText: '员', role: 'employee', dataScopes: [] },
      roleIds: [], permissions: ['workbench:use'], dataScopes: [], authorizationVersion: 1, identityProvider: 'prototype-sso',
    }) as never,
  })
  registerSpeechRoutes(router, { available: async () => available, maxDurationSeconds: () => 45 })
  const server: Server = createServer((request, response) => { void router.handle(request, response) })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api/workbench/v1/speech/config`
  try {
    const body = await (await fetch(url)).json() as { data: unknown }
    assert.deepEqual(body.data, { enabled: true, maxDurationSeconds: 45, sampleRate: 16000 })
    available = false
    assert.deepEqual(((await (await fetch(url)).json()) as { data: { enabled: boolean } }).data.enabled, false)
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
})
