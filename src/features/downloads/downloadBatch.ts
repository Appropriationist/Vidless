/**
 * Batch downloads: register the whole queue, then transfer one file at a time.
 *
 * The order matters, and getting it wrong was visible: preparing each track only
 * when its turn came meant the downloads page showed one row at a time, so a
 * hundred-song download looked like a hundred separate ones. Registering the
 * queue first makes every row appear immediately as `queued`, and the transfer
 * changes them one by one.
 *
 * The transfer itself stays serial on purpose. Bilibili throttles parallel
 * fetches from one session, and two files at once download slower together than
 * one after the other.
 *
 * Native's `download_track_v2` claims each prepared `queued` row itself. The
 * batch must not call it in parallel or withdraw a row between prepare and claim.
 * Cancel/pause take effect between files: after the last claim has settled,
 * `download_queue_cancel` closes any rows that were never started.
 */
import {accountQueryKey} from '../../services/queryKeys'
import type {DownloadOptions} from './downloadRequest'
import type {QueryClient} from '@tanstack/react-query'
import {create} from 'zustand'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {invoke} from '@tauri-apps/api/core'
import {commandErrorMessage, downloadQueuePrepare, downloadTrack, saveLibraryTrack} from '../../services/desktopApi'
import {chooseDownloadDirectory, getDownloadDirectory} from '../../services/settings'

type Batch = {total: number; completed: number; skipped: number; failures: string[]}
export const useDownloadBatch = create<{
  busy: boolean
  batch: Batch | null
  /** Set when the user stopped the batch; cleared when a new one starts. */
  cancelled: boolean
  /** True while paused; the loop waits rather than ending. */
  paused: boolean
  cancel: () => void
  pause: () => void
  resume: () => void
}>(() => ({
  busy: false,
  batch: null,
  cancelled: false,
  paused: false,
  // Only the flag changes: the loop checks it between tracks, so the file
  // already downloading finishes instead of being left half-written.
  cancel: () => {
    if (useDownloadBatch.getState().busy) useDownloadBatch.setState({cancelled: true, paused: false})
  },
  pause: () => {
    if (useDownloadBatch.getState().busy) useDownloadBatch.setState({paused: true})
  },
  resume: () => {
    if (useDownloadBatch.getState().busy) useDownloadBatch.setState({paused: false})
  }
}))

/** Close only rows still waiting in the queue; the in-flight transfer has ended. */
async function cancelQueued(session: string, trackIds: string[], message: string) {
  await invoke<number>('download_queue_cancel', {expectedAccountSession: session, trackIds, message})
}

// The old worker may still be settling against its own native session. Release
// only the frontend queue view; a new account can start without touching it.
let activeRun = 0
window.addEventListener('bilimusic-account-changing', () => {
  activeRun++
  useDownloadBatch.setState({batch: null, busy: false, paused: false, cancelled: false})
})

export async function startDownloadBatch(tracks: Track[], client: QueryClient, options: DownloadOptions) {
  const items = [...new Map(tracks.filter(track => track.source.provider === 'bilibili').map(track => [track.id, track])).values()]
  if (!items.length || useDownloadBatch.getState().busy) return false
  const epoch = accountEpoch()
  const run = ++activeRun
  useDownloadBatch.setState({busy: true, batch: null, cancelled: false, paused: false})
  try {
    const directory = options.directory || (await getDownloadDirectory()) || (await chooseDownloadDirectory())
    if (!directory || epoch !== accountEpoch()) return false
    // A stop while the folder prompt was open belongs to this run. Do not publish
    // it, and do not leave `busy` set forever on this early return.
    if (useDownloadBatch.getState().cancelled) return false
    const batch: Batch = {total: items.length, completed: 0, skipped: 0, failures: []}
    useDownloadBatch.setState({batch})
    void (async () => {
      try {
        /*
          Show the queue before transferring anything.

          The library rows are written first because the `downloads` table has a
          foreign key to them; a queued download for a track the library does not
          know about would be rejected.
        */
        const saved: Track[] = []
        for (const track of items) {
          if (epoch !== accountEpoch()) return
          try {
            saved.push(await saveLibraryTrack(track))
          } catch {
            batch.failures.push(`${track.title}：无法保存歌曲信息`)
          }
        }
        if (epoch !== accountEpoch()) return
        void client.invalidateQueries({queryKey: accountQueryKey('library')})
        let session = ''
        if (saved.length) {
          try {
            session = await invoke<string>('account_session')
            if (epoch !== accountEpoch()) return
            if (session) {
              await downloadQueuePrepare(
                session,
                saved.map(track => ({
                  trackId: track.id,
                  bvid: track.source.bvid,
                  cid: track.source.cid,
                  targetDirectory: directory
                }))
              )
            }
          } catch {
            // The queue rows are a convenience; the transfer below still works
            // without them, each file registering itself when it starts.
          }
          if (epoch !== accountEpoch()) return
          if (session) void client.invalidateQueries({queryKey: accountQueryKey('downloads')})
        }

        for (const track of saved) {
          if (epoch !== accountEpoch()) return
          // A stop request ends the batch before the next file starts.
          if (useDownloadBatch.getState().cancelled) break
          // A pause holds here, between files, so no transfer is cut in half.
          while (useDownloadBatch.getState().paused && !useDownloadBatch.getState().cancelled) {
            await new Promise(resolve => setTimeout(resolve, 250))
            if (epoch !== accountEpoch()) return
          }
          if (useDownloadBatch.getState().cancelled) break
          try {
            // Keep the invocation synchronous with the account epoch: this helper
            // checks the epoch before its native request and after its response.
            const request = downloadTrack(track, directory, options.skipExisting ?? false, options.audioId, options.exportFormat)
            void client.invalidateQueries({queryKey: accountQueryKey('downloads')})
            if (await request) batch.completed++
            else batch.skipped++
          } catch (cause) {
            batch.failures.push(`${track.title}：${commandErrorMessage(cause)}`)
          }
          if (epoch !== accountEpoch()) return
          useDownloadBatch.setState({batch: {...batch, failures: [...batch.failures]}})
          void client.invalidateQueries({queryKey: accountQueryKey('downloads')})
        }
        if (epoch === accountEpoch() && session) {
          const stopped = useDownloadBatch.getState().cancelled
          try {
            // A failure here is visible; the native startup recovery also turns
            // leftover active rows into retryable failures on the next launch.
            await cancelQueued(session, saved.map(track => track.id), stopped ? '批量下载已取消，可以重新下载' : '批量下载未能完成，可以重新下载')
          } catch (cause) {
            batch.failures.push(`未能更新未完成的下载：${commandErrorMessage(cause)}`)
          }
          if (epoch === accountEpoch()) {
            useDownloadBatch.setState({batch: {...batch, failures: [...batch.failures]}})
            void client.invalidateQueries({queryKey: accountQueryKey('downloads')})
          }
        }
      } finally {
        // Batch snapshots are replaced on every progress update. Never compare
        // their object identity here: an older worker must only release its own
        // run, and an account change must not let it reset the new account's run.
        if (epoch === accountEpoch() && run === activeRun) {
          useDownloadBatch.setState({busy: false, paused: false, cancelled: false})
        }
      }
    })()
    return true
  } finally {
    if (!useDownloadBatch.getState().batch) useDownloadBatch.setState({busy: false})
  }
}
