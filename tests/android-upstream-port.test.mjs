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
  assert.equal(manifest.largeScreenFiles['src/large-screen/TrackActions.tsx'].state, 'changed')
  assert.equal(manifest.largeScreenFiles['src/large-screen/LargeDialog.tsx'].state, 'changed')
  assert.ok(manifest.findings.largeScreenOnlyUpstream.includes('large-screen/largeSharedDialog.tsx'))
  assert.equal(manifest.findings.upstreamLargeScreenTests.pass, 40)
  assert.match(manifest.findings.visualBaseline.fixture, /not Android device screenshot/)
  assert.match(readFileSync('docs/ANDROID_UPSTREAM_INTEGRATION.md', 'utf8'), /不是把原版 APK 直接当 Vidless 发布/)
})
