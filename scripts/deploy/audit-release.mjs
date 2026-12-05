#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { auditRelease } from '../release/release-integrity.mjs'

const options = parseArguments(process.argv.slice(2))
if (!options.root || !options.manifestSha256) {
  usage()
  process.exit(2)
}

let symlinks = []
if (options.symlinkAllowlist) {
  const parsed = JSON.parse(await readFile(resolve(options.symlinkAllowlist), 'utf8'))
  if (!Array.isArray(parsed)) throw new Error('symlink allowlist must be a JSON array')
  symlinks = parsed
}

const result = await auditRelease(resolve(options.root), {
  manifestSha256: options.manifestSha256,
  symlinks,
})
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
if (!result.ok) process.exitCode = 1

function parseArguments(args) {
  const parsed = {}
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index]
    if (!['--root', '--manifest-sha256', '--symlink-allowlist'].includes(name)) {
      throw new Error(`unknown argument: ${name}`)
    }
    const value = args[index + 1]
    if (!value) throw new Error(`missing value for ${name}`)
    index += 1
    if (name === '--root') parsed.root = value
    if (name === '--manifest-sha256') parsed.manifestSha256 = value
    if (name === '--symlink-allowlist') parsed.symlinkAllowlist = value
  }
  return parsed
}

function usage() {
  console.error('Usage: audit-release.mjs --root RELEASE_DIRECTORY --manifest-sha256 SHA256 [--symlink-allowlist JSON_FILE]')
}
