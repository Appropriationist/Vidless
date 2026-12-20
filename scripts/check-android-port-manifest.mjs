#!/usr/bin/env node
/**
 * Check the recorded baseline for moving the Android car edition onto upstream's UI.
 * This validates a port inventory; it does not claim the port has been applied.
 * Usage: node scripts/check-android-port-manifest.mjs [path-to-upstream-worktree]
 */
import {createHash} from 'node:crypto'
import {readFileSync, statSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

export function inspectPortBaseline(projectRoot = root, upstreamRoot = '') {
  const manifest = JSON.parse(readFileSync(join(projectRoot, 'docs/android-upstream-port-manifest.json'), 'utf8'))
  const failures = []
  const require = (condition, message) => { if (!condition) failures.push(message) }
  require(manifest.schema === 1, 'unsupported baseline schema')
  require(/^[a-f0-9]{40}$/.test(manifest.upstream.commit), 'upstream commit must be pinned to a full SHA-1')
  require(manifest.upstream.repository === 'https://github.com/licpp/BiliMusic-Desktop', 'unexpected upstream provenance')
  const files = Object.entries(manifest.largeScreenFiles)
  const same = files.filter(([, entry]) => entry.state === 'same')
  const changed = files.filter(([, entry]) => entry.state === 'changed')
  for (const [name, entry] of files) {
    const expected = entry.upstreamSha256 === entry.forkSha256 ? 'same' : 'changed'
    require(entry.state === expected, `state disagrees with recorded hashes: ${name}`)
    require(entry.upstreamBytes > 0 && entry.forkBytes > 0, `zero-sized baseline input: ${name}`)
    if (upstreamRoot) {
      const actualUpstream = hash(readFileSync(join(upstreamRoot, 'src', name)))
      const actualFork = hash(readFileSync(join(projectRoot, 'src', name)))
      require(actualUpstream === entry.upstreamSha256, `upstream file drifted: ${name}`)
      const adopted = manifest.ported?.[name]
      require(actualFork === (adopted?.forkSha256 ?? entry.forkSha256), `fork file drifted: ${name}`)
    }
  }
  const findings = manifest.findings
  require(findings.largeScreenFileCountUpstream === files.length + findings.largeScreenOnlyUpstream.length, 'upstream file count mismatch')
  require(findings.largeScreenFileCountFork === files.length, 'fork file count mismatch')
  require(findings.largeScreenSame === same.length, 'equal file count mismatch')
  require(findings.largeScreenChanged === changed.length, 'changed file count mismatch')
  require(findings.largeScreenChanged > 0, 'a port cannot be waived as already applied')
  const evidence = manifest.findings.visualBaseline
  const image = readFileSync(join(projectRoot, evidence.evidence))
  require(hash(image) === evidence.sha256, 'headless evidence image hash mismatch')
  require(image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'evidence is not PNG')
  require(evidence.fixture.includes('API stub'), 'headless fixture provenance must remain explicit')
  require(findings.upstreamLargeScreenTests.fail === 0 && findings.upstreamLargeScreenTests.tests === findings.upstreamLargeScreenTests.pass, 'upstream baseline test totals disagree')
  return {ok: failures.length === 0, failures, same: same.length, changed: changed.length, imageBytes: statSync(join(projectRoot, evidence.evidence)).size}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const upstreamRoot = resolve(process.argv[2] ?? '')
  const result = inspectPortBaseline(root, process.argv[2] ? upstreamRoot : '')
  console.log(JSON.stringify({pinnedUpstream: 'licpp/BiliMusic-Desktop 8edb9bc', ...result}, null, 2))
  if (!result.ok) process.exitCode = 1
}
