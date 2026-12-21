import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {test} from 'node:test'
import {build} from 'esbuild'

// Same host event target used by accountScope.ts (advanceAccountEpoch fires this).
globalThis.window = new EventTarget()

const require = createRequire(import.meta.url)
const {outputFiles: [output]} = await build({
  stdin: {
    contents: `export {startDownloadBatch, useDownloadBatch} from './src/features/downloads/downloadBatch'`,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['zustand', '@tauri-apps/api/core'],
  plugins: [{
    name: 'download-batch-fixture',
    setup(build) {
      build.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauriCore', namespace: 'fixture'}))
      build.onResolve({filter: /\/services\/(desktopApi|settings|accountScope|queryKeys)$|^\.\/downloadRequest$/}, args => ({path: args.path.split('/').at(-1), namespace: 'fixture'}))
      build.onLoad({filter: /.*/, namespace: 'fixture'}, ({path}) => ({contents: {
        tauriCore: 'export const invoke = (...args) => globalThis.batchFixture.invoke(...args);',
        accountScope: 'export const accountEpoch = () => globalThis.batchFixture.epoch;',
        queryKeys: 'export const accountQueryKey = key => [globalThis.batchFixture.epoch,key];',
        settings: 'export const getDownloadDirectory=async()=>"C:/music"; export const chooseDownloadDirectory=async()=>"C:/music";',
        downloadRequest: 'export const x=1;',
        desktopApi: `export const inDesktopShell = true;
          export const commandErrorMessage = cause => cause?.message || String(cause);
          export const saveLibraryTrack = track => globalThis.batchFixture.save(track);
          export const downloadQueuePrepare = (session, entries) => globalThis.batchFixture.prepare(session, entries);
          export const downloadTrack = (...args) => globalThis.batchFixture.download(...args);`
      }[path]}))
    }
  }]
})
const mod = {exports: {}}
new Function('require', 'module', 'exports', output.text)(require, mod, mod.exports)
const {startDownloadBatch, useDownloadBatch} = mod.exports

const tick = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail })
  return {promise, resolve, reject}
}
const track = (id, provider = 'bilibili') => ({id: `bilibili:BV${id}:${id}`, title: `Song ${id}`, source: {provider, bvid: `BV${id}`, cid: Number(id)}})
const client = {invalidateQueries: key => Promise.resolve(key)}
// Keep the original host EventTarget: the compiled module subscribed to it.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async (predicate, timeoutMs = 1000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(2)
  }
  assert.ok(predicate(), 'expected queue condition was not reached')
}
const idle = async () => {
  const f = globalThis.batchFixture
  await waitFor(() => f.events.some(([name]) => name === 'cancel-native') || f.expectedCancels === 0)
  await waitFor(() => !useDownloadBatch.getState().busy)
  assert.ok(f.cancelCalls.length >= f.expectedCancels, JSON.stringify(f.events))
}
const options = {directory: 'C:/music', audioId: 30280, exportFormat: 'original', skipExisting: true}

// Models only the persistence boundary of download_queue_prepare / claim_download:
// queued rows created before the serial loop, claimed with the same id by the worker.
function installPipeline({beforePrepare = async () => {}, transfer = async () => true} = {}) {
  const fixture = globalThis.batchFixture = {
    epoch: 0,
    rows: new Map(),
    completedAvailable: new Set(),
    events: [],
    concurrent: 0,
    maxConcurrent: 0,
    invalidated: [],
    cancelCalls: [],
    expectedCancels: 1,
    params: [],
    invoke: async (command, args) => {
      if (command === 'account_session') return fixture.session ?? 'session-A'
      if (fixture.customInvoke) return fixture.customInvoke(command, args)
      assert.equal(command, 'download_queue_cancel')
      fixture.events.push(['cancel-native', fixture.batchId])
      fixture.cancelCalls.push(args)
      const {expectedAccountSession, trackIds, message} = args
      assert.equal(expectedAccountSession, fixture.session ?? 'session-A')
      const eligible = fixture.list().filter(row => trackIds.includes(row.trackId) && row.status === 'queued')
      for (const row of eligible) {
        fixture.rows.get(row.id).status = 'failed'
        fixture.rows.get(row.id).error = message
      }
      return eligible.length
    },
    next: 0,
    list: () => [...fixture.rows.values()].map(row => ({...row})),
    save: async value => value,
    prepare: async (session, entries) => {
      assert.equal(session, fixture.session ?? 'session-A')
      fixture.events.push(['prepare', entries.length])
      await beforePrepare(entries)
      fixture.events.push(['prepared', entries.length])
      let added = 0
      for (const {trackId, bvid, cid, targetDirectory} of entries) {
        assert.equal(trackId, `bilibili:${bvid}:${cid}`)
        if ([...fixture.rows.values()].some(row => row.trackId === trackId && ['queued', 'downloading', 'completed'].includes(row.status))) continue
        const rowId = `row-${++fixture.next}`; fixture.rows.set(rowId, {id: rowId, trackId, status: 'queued', targetDirectory, receivedBytes: 0})
        added++
      }
      return added
    },
    download: (value, directory, skip, audio, format) => {
      fixture.params.push({trackId: value.id, directory, skip, audio, format})
      fixture.events.push(['download-start', value.id])
      const batchId = globalThis.batchSerial ??= Math.random()
      if (batchId) fixture.batchId = batchId
      fixture.concurrent++
      fixture.maxConcurrent = Math.max(fixture.maxConcurrent, fixture.concurrent)
      const request = (async () => {
        if (fixture.epoch !== 0) throw new Error('ACCOUNT_SESSION_EXPIRED')
        // Native shortcut before claim: skipExisting with a completed file whose
        // output is available does no transfer and reports false. It does not
        // touch queued rows.
        if (skip && fixture.completedAvailable.has(value.id)) {
          fixture.events.push(['skip-existing', value.id])
          fixture.concurrent--
          return false
        }
        // Any live downloading row rejects a second worker with this message.
        if ([...fixture.rows.values()].some(row => row.trackId === value.id && row.status === 'downloading')) throw new Error('这首歌曲正在下载中')
        let row = [...fixture.rows.values()].find(row => row.trackId === value.id && row.status === 'queued')
        if (!row) {
          row = {id: `row-${++fixture.next}`, trackId: value.id, status: 'queued', receivedBytes: 0}
          fixture.rows.set(row.id, row)
        }
        const priorStatus = row.status
        row.status = 'downloading'
        row.receivedBytes = 0
        fixture.events.push(['claim', row.id])
        try {
          const result = await transfer(value, row, fixture)
          if (result === 'skip') {
            fixture.events.push(['skip-row', row.id])
            row.status = priorStatus
            return false
          }
          row.status = 'completed'
          row.receivedBytes = 128
          return true
        } catch (cause) {
          row.status = 'failed'
          row.error = cause.message || String(cause)
          throw cause
        } finally {
          fixture.concurrent--
          fixture.events.push(['download-end', value.id])
        }
      })()
      return request
    }
  }
  return fixture
}

test('the whole Windows/Android queue is queued before the first serial native claim; each original row completes', async () => {
  globalThis.isTauri = true
  const one = track(1), two = track(2), three = track(3)
  const gate = deferred()
  const fixture = installPipeline({beforePrepare: async () => { await gate.promise }, transfer: async () => { await tick(); return true }})
  const original = {...one}
  assert.equal(await startDownloadBatch([one, one, two, {id: 'local:4', title: 'Local', source: {provider: 'local'}}, three], client, options), true)
  await sleep(10)
  // prepare is suspended: no transfer has begun yet and rows are already queued.
  assert.equal(fixture.events.filter(([name]) => name === 'download-start').length, 0)
  gate.resolve()
  await idle()
  assert.equal(useDownloadBatch.getState().batch.completed, 3)
  assert.equal(useDownloadBatch.getState().batch.skipped, 0)
  assert.deepEqual(useDownloadBatch.getState().batch.failures, [])
  assert.deepEqual(fixture.events.filter(([name]) => name === 'prepare' || name === 'claim'), [
    ['prepare', 3], ['claim', 'row-1'], ['claim', 'row-2'], ['claim', 'row-3']
  ])
  assert.equal(fixture.maxConcurrent, 1)
  assert.deepEqual(fixture.list().map(row => [row.id, row.trackId, row.status]), [['row-1', one.id, 'completed'], ['row-2', two.id, 'completed'], ['row-3', three.id, 'completed']])
  assert.deepEqual(fixture.params, [one, two, three].map(item => ({trackId: item.id, directory: 'C:/music', skip: true, audio: 30280, format: 'original'})))
  assert.deepEqual(one, original)
  assert.equal(useDownloadBatch.getState().cancelled, false)
  assert.equal(useDownloadBatch.getState().batch.total, 3)
  assert.equal(useDownloadBatch.getState().busy, false)
})

test('skipExisting reports separate skipped counts and failed transfers stay failed and retryable', async () => {
  globalThis.isTauri = true
  const fixture = installPipeline({beforePrepare: async () => {
    const done = track(2).id
    fixture.rows.set('existing-completed', {id: 'existing-completed', trackId: done, status: 'completed'})
    fixture.completedAvailable.add(done)
  }, transfer: async (value, row) => {
    row.targetDirectory = 'actual'
    if (value.id === track(1).id) throw new Error('下载失败: network')
    return true
  }})
  assert.equal(await startDownloadBatch([track(1), track(2), track(3)], client, options), true)
  await idle()
  assert.deepEqual(useDownloadBatch.getState().batch, {total: 3, completed: 1, skipped: 1, failures: ['Song 1：下载失败: network']})
  assert.deepEqual(fixture.list().filter(row => row.id !== 'existing-completed').map(row => [row.id, row.status, row.error]), [['row-1', 'failed', '下载失败: network'], ['row-2', 'completed', undefined]])
  assert.equal(fixture.rows.get('existing-completed').status, 'completed')
  assert.equal(fixture.events.filter(([name]) => name === 'skip-existing').length, 1)
  assert.equal(useDownloadBatch.getState().batch.skipped, 1)
  assert.equal(useDownloadBatch.getState().batch.completed, 1)
  assert.equal(fixture.maxConcurrent, 1)
})

test('skipExisting completion is not claimed and a completed row blocks repeat prepare', async () => {
  globalThis.isTauri = true
  const fixture = installPipeline({beforePrepare: async () => {
    const id = track(1).id
    fixture.rows.set('already-done', {id: 'already-done', trackId: id, status: 'queued'})
    fixture.completedAvailable.add(id)
  }, transfer: async () => 'skip'})
  assert.equal(await startDownloadBatch([track(1)], client, options), true)
  await idle()
  assert.equal(useDownloadBatch.getState().batch.skipped, 1)
  assert.equal(useDownloadBatch.getState().batch.completed, 0)
  assert.equal(fixture.rows.get('already-done').status, 'failed', 'unstarted queued row is closed after skip')
  assert.equal(fixture.cancelCalls.length, 1)
  assert.equal(fixture.params.length, 1)
  assert.equal(fixture.events.filter(([name]) => name === 'skip-existing').length, 1)
})

test('cancellation during prepare and during pause closes waiting rows and preserves the in-flight result', async () => {
  globalThis.isTauri = true
  const first = track(1), second = track(2), third = track(3)
  const gate = deferred(), mid = deferred()
  const fixture = installPipeline({beforePrepare: async () => { await gate.promise }, transfer: async value => {
    if (value.id === first.id) await mid.promise
    return true
  }})
  assert.equal(await startDownloadBatch([first, second, third], client, options), true)
  await tick()
  assert.equal(useDownloadBatch.getState().busy, true, 'the batch starts before the queued prepare settles')
  useDownloadBatch.getState().cancel()
  assert.equal(useDownloadBatch.getState().cancelled, true)
  // cancel while prepare is still pending: no transfer is interrupted.
  gate.resolve()
  await waitFor(() => fixture.events.some(([name]) => name === 'cancel-native'))
  await idle()
  assert.equal(fixture.cancelCalls.length, 1)
  assert.deepEqual(fixture.cancelCalls[0].trackIds, [first, second, third].map(item => item.id))
  assert.equal(fixture.cancelCalls[0].message, '批量下载已取消，可以重新下载')
  assert.deepEqual(fixture.list().map(row => row.status), ['failed', 'failed', 'failed'])
  assert.equal(useDownloadBatch.getState().cancelled, false)

  // Pause after the first transfer starts; cancel completes the first, leaves the
  // second/third unclaimed, and only those two are closed by native cancel.
  const paused = installPipeline({transfer: async value => {
    if (value.id === first.id) await mid.promise
    return true
  }})
  paused.expectedCancels = 1
  paused.customInvoke = async (command, args) => {
    assert.equal(command, 'download_queue_cancel')
    paused.events.push(['cancel-native'])
    paused.cancelCalls.push(args)
    const eligible = paused.list().filter(row => args.trackIds.includes(row.trackId) && row.status === 'queued')
    for (const row of eligible) {
      const target = paused.rows.get(row.id)
      target.status = 'failed'
      target.error = args.message
    }
    return eligible.length
  }
  assert.equal(await startDownloadBatch([first, second, third], client, options), true)
  await waitFor(() => paused.events.some(([name]) => name === 'download-start'))
  // Pause reaches the timer boundary within 250ms naturally in the run below.
  useDownloadBatch.getState().pause()
  assert.equal(useDownloadBatch.getState().paused, true)
  assert.equal(fixture.cancelCalls.length, 1, 'only the first scenario cancels')
  paused.expectedCancels = 0
  const pausedId = paused.batchId
  mid.resolve()
  await waitFor(() => paused.events.some(([name, id]) => name === 'download-end' && id === first.id))
  // Paused: the first transfer ended, two rows stay queued, and no native cancel has occurred.
  assert.equal(paused.batchId, pausedId)
  assert.equal(useDownloadBatch.getState().paused, true)
  assert.equal(useDownloadBatch.getState().busy, true)
  assert.equal(paused.list()[0].status, 'completed')
  assert.deepEqual(paused.list().slice(1).map(row => row.status), ['queued', 'queued'])
  assert.equal(paused.cancelCalls.length, 0, 'paused batch holds queued rows without cancelling')
  await sleep(40)
  assert.equal(useDownloadBatch.getState().busy, true)
  assert.deepEqual(paused.list().slice(1).map(row => row.status), ['queued', 'queued'])
  useDownloadBatch.getState().cancel()
  await waitFor(() => paused.cancelCalls.length === 1, 1200)
  await waitFor(() => !useDownloadBatch.getState().busy)
  assert.equal(paused.list()[0].status, 'completed')
  assert.equal(paused.list()[0].receivedBytes, 128)
  assert.deepEqual(paused.list().slice(1).map(row => row.status), ['failed', 'failed'])
  assert.equal(paused.cancelCalls[0].message, '批量下载已取消，可以重新下载')
  assert.deepEqual(paused.cancelCalls[0].trackIds, [first, second, third].map(item => item.id))
  assert.deepEqual(paused.params.map(item => item.trackId), [first.id])
  assert.equal(useDownloadBatch.getState().batch.completed, 1)
  assert.equal(useDownloadBatch.getState().batch.total, 3)
})

test('account change abandons the loop without cancelling or transferring in the new account', async () => {
  globalThis.isTauri = true
  const first = track(1), second = track(2)
  const mid = deferred()
  const fixture = installPipeline({transfer: async value => {
    if (value.id === first.id) {
      await mid.promise
      fixture.session = 'session-B'
      fixture.epoch = 1
    }
    return true
  }})
  // The fixture stands for the account-scope epoch. Mutating it models an
  // account change, whose real module emits this event for every worker.
  let fixtureEpoch = fixture.epoch
  Object.defineProperty(fixture, 'epoch', {get:()=>fixtureEpoch,set:v=>{const changed=v !== fixtureEpoch; fixtureEpoch=v; if(changed) window.dispatchEvent(new Event('bilimusic-account-changing'))}})
  fixture.expectedCancels = 0
  assert.equal(await startDownloadBatch([first, second], client, options), true)
  await waitFor(() => fixture.events.some(([name]) => name === 'download-start'))
  mid.resolve()
  await waitFor(() => fixture.epoch === 1)
  await waitFor(() => !useDownloadBatch.getState().busy)
  assert.equal(fixture.params.length, 1)
  assert.equal(fixture.cancelCalls.length, 0)
  assert.equal(fixture.maxConcurrent, 1)
  assert.deepEqual(fixture.list().map(row => row.status), ['completed', 'queued'])
  assert.equal(useDownloadBatch.getState().batch, null)
  assert.equal(useDownloadBatch.getState().cancelled, false)
  // Account B knows only its own library; the new batch first saves that row.
  fixture.save = async value => { fixture.rows.set(`saved-${value.id}`, {id: `saved-${value.id}`, trackId: value.id, status: 'queued', receivedBytes: 0}); return value }
  fixture.download = async (value, directory, skip, audio, format) => {
    fixture.params.push({trackId: value.id, directory, skip, audio, format})
    fixture.concurrent++
    fixture.maxConcurrent = Math.max(fixture.maxConcurrent, fixture.concurrent)
    const queued = fixture.list().find(row => row.id !== `saved-${value.id}` && row.trackId === value.id && row.status === 'queued')
    assert.ok(queued, 'second track was prepared for account B')
    fixture.rows.get(queued.id).status = 'downloading'
    try { return true } finally { fixture.rows.get(queued.id).status = 'completed'; fixture.concurrent--; }
  }
  assert.equal(await startDownloadBatch([second], client, options), true, 'new account may start after old loop releases busy')
  await waitFor(() => fixture.list().filter(row => row.status === 'completed').length === 2)
  await idle()
  assert.equal(fixture.cancelCalls.length, 1)
  // Account B cancels only its own batch; the old account's track is never sent.
  assert.deepEqual(fixture.cancelCalls[0].trackIds, [second.id])
  assert.equal(fixture.cancelCalls[0].expectedAccountSession, 'session-B')
})
