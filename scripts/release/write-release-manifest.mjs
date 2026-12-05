import { writeReleaseManifest } from './release-integrity.mjs'

const [bundleRoot, version, commit] = process.argv.slice(2)
if (!bundleRoot || !version || !/^[0-9a-f]{40}$/.test(commit ?? '')) {
  throw new Error('usage: write-release-manifest.mjs BUNDLE_ROOT VERSION COMMIT')
}

await writeReleaseManifest(bundleRoot, version, commit)
