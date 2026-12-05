import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { auditRelease, sha256File, writeReleaseManifest } from './release-integrity.mjs'

const commit = 'a'.repeat(40)

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-work-release-integrity-'))
  await mkdir(join(root, 'server/node_modules/pkg'), { recursive: true })
  await writeFile(join(root, 'server/app.js'), 'export const value = 1\n')
  await writeFile(join(root, 'server/node_modules/pkg/index.js'), 'export default 1\n')
  await symlink('pkg', join(root, 'server/node_modules/alias'))
  await writeReleaseManifest(root, '2026.12.05-02', commit)
  return root
}

async function audit(root, options = {}) {
  return auditRelease(root, {
    manifestSha256: await sha256File(join(root, 'release.json')),
    ...options,
  })
}

test('schema v2 records files and exact safe symlinks and audits a clean release', async () => {
  const root = await fixture()
  try {
    const manifest = JSON.parse(await readFile(join(root, 'release.json'), 'utf8'))
    assert.equal(manifest.schemaVersion, 2)
    assert.deepEqual(manifest.files.find(item => item.path === 'server/node_modules/alias'), {
      path: 'server/node_modules/alias', type: 'symlink', target: 'pkg',
    })
    const result = await audit(root)
    assert.equal(result.ok, true)
    assert.deepEqual(result.modified, [])
    assert.deepEqual(result.extra, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('audit requires an external release.json digest and rejects a changed manifest', async () => {
  const root = await fixture()
  try {
    await assert.rejects(() => auditRelease(root), /trusted release\.json sha256 is required/)
    const trusted = await sha256File(join(root, 'release.json'))
    const manifest = JSON.parse(await readFile(join(root, 'release.json'), 'utf8'))
    manifest.version = 'tampered'
    await writeFile(join(root, 'release.json'), `${JSON.stringify(manifest)}\n`)
    await assert.rejects(() => auditRelease(root, { manifestSha256: trusted }), /release\.json sha256 mismatch/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('audit reports modified, missing, extra and type changes separately', async () => {
  const root = await fixture()
  try {
    await writeFile(join(root, 'server/app.js'), 'tampered\n')
    await rm(join(root, 'server/node_modules/pkg/index.js'))
    await writeFile(join(root, 'extra.txt'), 'extra\n')
    await unlink(join(root, 'server/node_modules/alias'))
    await writeFile(join(root, 'server/node_modules/alias'), 'not a link\n')
    const result = await audit(root)
    assert.equal(result.ok, false)
    assert.deepEqual(result.modified.map(item => item.path), ['server/app.js'])
    assert.deepEqual(result.missing.map(item => item.path), ['server/node_modules/pkg/index.js'])
    assert.deepEqual(result.extra.map(item => item.path), ['extra.txt'])
    assert.deepEqual(result.type_changed, [{
      path: 'server/node_modules/alias', expected_type: 'symlink', actual_type: 'file',
    }])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('audit reports an unlisted empty directory without walking its contents', async () => {
  const root = await fixture()
  try {
    await mkdir(join(root, 'empty/child'), { recursive: true })
    const result = await audit(root)
    assert.equal(result.ok, false)
    assert.deepEqual(result.extra, [{ path: 'empty', actual_type: 'directory' }])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('audit rejects changed, absolute, escaping, dangling and unlisted symlinks', async () => {
  for (const [name, target, expectedReason, listed = true] of [
    ['changed', 'node_modules/pkg', null],
    ['absolute', '/tmp', 'absolute symlink target'],
    ['escaping', '../../../../outside', 'target escapes release root'],
    ['dangling', 'missing', 'target is dangling'],
    ['extra', 'pkg', null, false],
  ]) {
    const root = await fixture()
    try {
      const path = listed ? join(root, 'server/node_modules/alias') : join(root, 'server/node_modules/extra-link')
      if (listed) await unlink(path)
      await symlink(target, path)
      const result = await audit(root)
      assert.equal(result.ok, false, name)
      if (name === 'changed') {
        assert.deepEqual(result.modified.map(item => item.path), ['server/node_modules/alias'])
      } else if (name === 'extra') {
        assert.deepEqual(result.extra.map(item => item.path), ['server/node_modules/extra-link'])
      } else {
        assert.equal(result.unsafe_symlinks.length, 1, name)
        assert.match(result.unsafe_symlinks[0].reason, new RegExp(expectedReason))
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test('manifest generation refuses unsafe symlinks before publishing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-work-release-integrity-'))
  try {
    await mkdir(join(root, 'nested'), { recursive: true })
    await symlink('../../outside', join(root, 'nested/escape'))
    await assert.rejects(() => writeReleaseManifest(root, '2026.12.05-02', commit), /unsafe release symlink.*escapes/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('schema v1 can be audited only with an explicit exact symlink allowlist', async () => {
  const root = await fixture()
  try {
    const generated = JSON.parse(await readFile(join(root, 'release.json'), 'utf8'))
    generated.schemaVersion = 1
    generated.files = generated.files.filter(item => item.type === 'file').map(item => ({ path: item.path, bytes: item.bytes, sha256: item.sha256 }))
    await writeFile(join(root, 'release.json'), `${JSON.stringify(generated, null, 2)}\n`)
    const withoutLinks = await audit(root)
    assert.deepEqual(withoutLinks.extra, [{ path: 'server/node_modules/alias', actual_type: 'symlink' }])
    const withLinks = await audit(root, { symlinks: [{ path: 'server/node_modules/alias', target: 'pkg' }] })
    assert.equal(withLinks.ok, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
