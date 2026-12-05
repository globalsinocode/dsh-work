import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, readlink, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'

const SHA256_PATTERN = /^[a-f0-9]{64}$/

export async function sha256File(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

export async function writeReleaseManifest(bundleRoot, version, commit) {
  const root = resolve(bundleRoot)
  const entries = await collectReleaseEntries(root)
  const manifest = {
    schemaVersion: 2,
    name: 'dsh-work',
    version,
    commit,
    platform: 'darwin-arm64',
    nodeRuntime: 'host-managed',
    dshRuntime: 'host-managed-locked-checkout',
    createdAt: new Date().toISOString(),
    files: entries,
  }
  await writeFile(join(root, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

/**
 * Schema v2 records every non-directory payload entry, including the exact relative target of
 * symlinks produced by pnpm. release.json is deliberately excluded because it cannot hash itself;
 * callers must anchor it with an externally trusted SHA-256.
 */
export async function collectReleaseEntries(bundleRoot) {
  const root = resolve(bundleRoot)
  const canonicalRoot = await realpath(root)
  const entries = []
  await visit(root)
  entries.sort((left, right) => left.path.localeCompare(right.path))
  return entries

  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name)
      const path = manifestPath(root, absolute)
      if (entry.isDirectory()) {
        entries.push({ path, type: 'directory' })
        await visit(absolute)
      } else if (entry.isFile()) {
        if (path === 'release.json') continue
        const data = await readFile(absolute)
        entries.push({
          path,
          type: 'file',
          bytes: data.byteLength,
          sha256: createHash('sha256').update(data).digest('hex'),
        })
      } else if (entry.isSymbolicLink()) {
        const target = await readlink(absolute)
        const safety = await inspectSymlink(root, absolute, target, canonicalRoot)
        if (!safety.safe) throw new Error(`unsafe release symlink ${path}: ${safety.reason}`)
        entries.push({ path, type: 'symlink', target })
      } else {
        throw new Error(`unsupported release entry type: ${path}`)
      }
    }
  }
}

/**
 * Compare an extracted or installed release with release.json. Schema v1 remains readable for an
 * upgrade bootstrap, but any symlinks must be passed explicitly; schema v2 carries its own exact
 * symlink allowlist. The release.json digest is mandatory and comes from outside the directory.
 */
export async function auditRelease(rootInput, options = {}) {
  const root = resolve(rootInput)
  const expectedManifestSha256 = String(options.manifestSha256 ?? '').toLowerCase()
  if (!SHA256_PATTERN.test(expectedManifestSha256)) {
    throw new Error('a trusted release.json sha256 is required')
  }

  const manifestPathname = join(root, 'release.json')
  const manifestStat = await lstat(manifestPathname).catch(() => null)
  if (!manifestStat?.isFile()) throw new Error('release.json is missing or is not a regular file')
  const manifestBytes = await readFile(manifestPathname)
  const actualManifestSha256 = createHash('sha256').update(manifestBytes).digest('hex')
  if (actualManifestSha256 !== expectedManifestSha256) {
    throw new Error(`release.json sha256 mismatch: expected ${expectedManifestSha256}, got ${actualManifestSha256}`)
  }

  let manifest
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'))
  } catch {
    throw new Error('release.json is not valid JSON')
  }
  const expected = parseManifest(manifest, options.symlinks ?? [])
  const actual = await collectActualEntries(root, expected)
  const result = {
    manifest_sha256: actualManifestSha256,
    modified: [],
    missing: [],
    extra: [],
    type_changed: [],
    unsafe_symlinks: [],
  }

  for (const [path, wanted] of expected) {
    const found = actual.get(path)
    if (!found) {
      result.missing.push({ path, expected_type: wanted.type })
      continue
    }
    actual.delete(path)
    if (found.type !== wanted.type) {
      result.type_changed.push({ path, expected_type: wanted.type, actual_type: found.type })
      if (found.type === 'symlink' && found.safety && !found.safety.safe) {
        result.unsafe_symlinks.push({ path, target: found.target, reason: found.safety.reason })
      }
      continue
    }
    if (wanted.type === 'file') {
      if (found.bytes !== wanted.bytes || found.sha256 !== wanted.sha256) {
        result.modified.push({
          path,
          expected_bytes: wanted.bytes,
          actual_bytes: found.bytes,
          expected_sha256: wanted.sha256,
          actual_sha256: found.sha256,
        })
      }
    } else if (wanted.type === 'symlink') {
      if (!found.safety.safe) {
        result.unsafe_symlinks.push({ path, target: found.target, reason: found.safety.reason })
      }
      if (found.target !== wanted.target) {
        result.modified.push({ path, expected_target: wanted.target, actual_target: found.target })
      }
    }
  }

  for (const [path, found] of actual) {
    result.extra.push({ path, actual_type: found.type })
    if (found.type === 'symlink' && !found.safety.safe) {
      result.unsafe_symlinks.push({ path, target: found.target, reason: found.safety.reason })
    }
  }
  for (const name of ['modified', 'missing', 'extra', 'type_changed', 'unsafe_symlinks']) {
    result[name].sort((left, right) => left.path.localeCompare(right.path))
  }
  result.ok = ['modified', 'missing', 'extra', 'type_changed', 'unsafe_symlinks']
    .every(name => result[name].length === 0)
  return result
}

function parseManifest(manifest, explicitSymlinks) {
  if (![1, 2].includes(manifest?.schemaVersion) || !Array.isArray(manifest.files)) {
    throw new Error('unsupported release manifest schema')
  }
  const expected = new Map()
  for (const item of manifest.files) {
    const path = validateManifestPath(item?.path)
    const type = manifest.schemaVersion === 1 ? 'file' : item?.type
    if (expected.has(path)) throw new Error(`duplicate release manifest path: ${path}`)
    if (type === 'directory' && manifest.schemaVersion === 2) {
      expected.set(path, { type })
    } else if (type === 'file') {
      if (!Number.isSafeInteger(item.bytes) || item.bytes < 0 || !SHA256_PATTERN.test(item.sha256 ?? '')) {
        throw new Error(`invalid file metadata in release manifest: ${path}`)
      }
      expected.set(path, { type, bytes: item.bytes, sha256: item.sha256 })
    } else if (type === 'symlink' && manifest.schemaVersion === 2) {
      validateRelativeSymlinkTarget(item.target, path)
      expected.set(path, { type, target: item.target })
    } else {
      throw new Error(`unsupported release manifest entry type at ${path}`)
    }
  }
  if (manifest.schemaVersion === 2 && explicitSymlinks.length) {
    throw new Error('explicit symlink allowlist is only valid for schema v1 manifests')
  }
  for (const link of explicitSymlinks) {
    const path = validateManifestPath(link.path)
    validateRelativeSymlinkTarget(link.target, path)
    if (expected.has(path)) throw new Error(`duplicate release manifest path: ${path}`)
    expected.set(path, { type: 'symlink', target: link.target })
  }
  return expected
}

async function collectActualEntries(root, expected) {
  const canonicalRoot = await realpath(root)
  const entries = new Map()
  await visit(root)
  return entries

  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name)
      const path = manifestPath(root, absolute)
      if (entry.isDirectory()) {
        const prefix = `${path}/`
        const expectedBelow = [...expected.keys()].some(expectedPath => expectedPath.startsWith(prefix))
        if (expected.get(path)?.type === 'directory' || !expectedBelow) entries.set(path, { type: 'directory' })
        if (expectedBelow) await visit(absolute)
      } else if (entry.isFile()) {
        if (path === 'release.json') continue
        const data = await readFile(absolute)
        entries.set(path, {
          type: 'file',
          bytes: data.byteLength,
          sha256: createHash('sha256').update(data).digest('hex'),
        })
      } else if (entry.isSymbolicLink()) {
        const target = await readlink(absolute)
        entries.set(path, { type: 'symlink', target, safety: await inspectSymlink(root, absolute, target, canonicalRoot) })
      } else {
        entries.set(path, { type: 'other' })
      }
    }
  }
}

async function inspectSymlink(root, pathname, target, canonicalRoot) {
  try {
    validateRelativeSymlinkTarget(target, manifestPath(root, pathname))
  } catch (error) {
    return { safe: false, reason: error.message }
  }
  const resolvedTarget = resolve(dirname(pathname), target)
  if (!isWithin(root, resolvedTarget)) return { safe: false, reason: 'target escapes release root' }
  const targetStat = await lstat(resolvedTarget).catch(() => null)
  if (!targetStat) return { safe: false, reason: 'target is dangling' }
  const finalTarget = await realpath(resolvedTarget).catch(() => null)
  if (!finalTarget) return { safe: false, reason: 'target is dangling' }
  if (!isWithin(canonicalRoot, finalTarget)) return { safe: false, reason: 'target resolves outside release root' }
  return { safe: true }
}

function validateRelativeSymlinkTarget(target, path) {
  if (typeof target !== 'string' || !target || target.includes('\0')) {
    throw new Error(`invalid symlink target at ${path}`)
  }
  if (isAbsolute(target)) throw new Error(`absolute symlink target at ${path}`)
}

function validateManifestPath(path) {
  if (typeof path !== 'string' || !path || path.includes('\\') || isAbsolute(path)) {
    throw new Error(`invalid release manifest path: ${String(path)}`)
  }
  const normalized = posix.normalize(path)
  if (normalized !== path || normalized === '..' || normalized.startsWith('../') || path === 'release.json') {
    throw new Error(`invalid release manifest path: ${path}`)
  }
  return path
}

function manifestPath(root, pathname) {
  return relative(root, pathname).split(sep).join('/')
}

function isWithin(root, pathname) {
  const rel = relative(root, pathname)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}
