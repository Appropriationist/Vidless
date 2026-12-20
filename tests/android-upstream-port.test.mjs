import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {inspectPortBaseline} from '../scripts/check-android-port-manifest.mjs'

test('car UI rebase starts from pinned upstream and records the real divergence', () => {
  const baseline = inspectPortBaseline()
  assert.equal(baseline.ok, true, baseline.failures.join('\n'))
  assert.equal(baseline.same, 12)
  assert.equal(baseline.changed, 15)
  assert.equal(baseline.imageBytes, 114160)
  const manifest = JSON.parse(readFileSync('docs/android-upstream-port-manifest.json', 'utf8'))
  assert.equal(manifest.upstream.commit, '8edb9bc00cc7a2bcf8feb2adb4ca4c3d3b073638')
  assert.equal(manifest.largeScreenFiles['large-screen/TrackActions.tsx'].state, 'changed')
  assert.equal(manifest.largeScreenFiles['large-screen/LargeDialog.tsx'].state, 'changed')
  assert.ok(manifest.findings.largeScreenOnlyUpstream.includes('src/large-screen/largeSharedDialog.tsx'))
  assert.equal(manifest.findings.upstreamLargeScreenTests.pass, 40)
  assert.match(manifest.findings.visualBaseline.fixture, /not Android device screenshot/)
  assert.match(readFileSync('docs/ANDROID_UPSTREAM_INTEGRATION.md', 'utf8'), /不是把原版 APK 直接当 Vidless 发布/)
})


test('car dialog port is upstream interaction code with only a type-only adapter', () => {
  const manifest = JSON.parse(readFileSync('docs/android-upstream-port-manifest.json', 'utf8'))
  const adopted = manifest.ported['large-screen/LargeDialog.tsx']
  assert.equal(adopted.upstreamSha256, manifest.largeScreenFiles['large-screen/LargeDialog.tsx'].upstreamSha256)
  assert.notEqual(adopted.forkSha256, manifest.largeScreenFiles['large-screen/LargeDialog.tsx'].forkSha256)
  const dialog = readFileSync('src/large-screen/LargeDialog.tsx', 'utf8')
  assert.match(dialog, /SharedDialogTypes/)
  assert.doesNotMatch(dialog, /from '\.\.\/shared\/SharedDialog'/)
  assert.match(dialog, /DialogScrollRegion/)
  assert.match(dialog, /aria-modal="true"/)
  assert.match(dialog, /restoreLargeDialogFocus/)
  assert.match(readFileSync('src/shared/SharedDialogTypes.ts', 'utf8'), /SharedDialogInitialFocus/)
})
