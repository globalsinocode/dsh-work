import test from 'node:test'
import assert from 'node:assert/strict'

import {
  attachVerifiedIdentityToken,
  markVerifiedIdentity,
  readVerifiedIdentityToken,
} from './verified-identity.ts'

test('verified identity token transfers non-enumerably and rejects mismatched user, narrowed roles, or expired age', () => {
  const identity = { userId: 'u-1', roleIds: ['role-employee'] }
  markVerifiedIdentity(identity, {
    userId: 'u-1',
    roleIds: ['role-employee'],
    permissions: ['workbench:use'],
    verifiedAt: Date.now(),
  })
  const context = attachVerifiedIdentityToken(identity, { roleIds: ['role-employee'], dataScopes: [] })
  assert.deepEqual(Object.keys(context), ['roleIds', 'dataScopes'])
  assert.equal(JSON.stringify(context), '{"roleIds":["role-employee"],"dataScopes":[]}')

  const spreadInput = { userId: 'u-1', ...context }
  const hit = readVerifiedIdentityToken(spreadInput, 'u-1', ['role-employee'])
  assert.deepEqual(hit, { id: 'u-1', roleIds: ['role-employee'], permissions: ['workbench:use'] })

  assert.equal(readVerifiedIdentityToken(context, 'u-2', ['role-employee']), null)
  assert.equal(readVerifiedIdentityToken(context, 'u-1', []), null)
  assert.equal(readVerifiedIdentityToken({ roleIds: ['role-employee'] }, 'u-1', ['role-employee']), null)

  const staleIdentity = { userId: 'u-1' }
  markVerifiedIdentity(staleIdentity, {
    userId: 'u-1',
    roleIds: ['role-employee'],
    permissions: ['workbench:use'],
    verifiedAt: Date.now() - 500,
  })
  const staleContext = attachVerifiedIdentityToken(staleIdentity, { roleIds: ['role-employee'] })
  assert.equal(readVerifiedIdentityToken(staleContext, 'u-1', ['role-employee'], 100), null)
})
