import assert from 'node:assert/strict'
import test from 'node:test'

import { generateSetupCode, hashSetupCode, normalizeSetupCode, setupLink } from './setup-codes.ts'

test('setup codes are three groups of four Crockford Base32 characters', () => {
  for (let index = 0; index < 50; index += 1) {
    assert.match(generateSetupCode(), /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}-[0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}-[0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}$/)
  }
  assert.equal(generateSetupCode(size => Buffer.alloc(size, 31)), 'ZZZZ-ZZZZ-ZZZZ')
})

test('input ignores case, spaces and dashes and maps look-alike letters', () => {
  assert.equal(normalizeSetupCode('7kq4-m2xp-9wzd'), '7KQ4M2XP9WZD')
  assert.equal(normalizeSetupCode(' 7KQ4 M2XP 9WZD '), '7KQ4M2XP9WZD')
  assert.equal(normalizeSetupCode('O0IL-1111-0000'), '001111110000')
  for (const invalid of ['', '7KQ4-M2XP', '7KQ4-M2XP-9WZDX', 'UUUU-UUUU-UUUU', '7KQ4_M2XP_9WZD', 42, null, 'A'.repeat(65)]) {
    assert.equal(normalizeSetupCode(invalid), null)
  }
})

test('codes are stored as a domain-separated hash and linked in the URL fragment', () => {
  const hash = hashSetupCode('7KQ4M2XP9WZD')
  assert.match(hash, /^[0-9a-f]{64}$/)
  assert.notEqual(hash, hashSetupCode('7KQ4M2XP9WZE'))
  assert.equal(setupLink('http://localhost:4180', '7KQ4-M2XP-9WZD'), 'http://localhost:4180/setup#code=7KQ4-M2XP-9WZD')
  assert.equal(setupLink('https://ops.example.com/', 'AAAA-BBBB-CCCC'), 'https://ops.example.com/setup#code=AAAA-BBBB-CCCC')
})
