import {create} from 'zustand'
import type {Track} from '../../domain/track'
import {FAVORITES_PLAYLIST_ID, saveLibraryTrack, toggleStoredFavorite} from '../../services/desktopApi'
import {isPendingImportTrack} from '../../domain/importedPending'

/** Only the built-in "我喜欢" list can be a remembered quick-like choice. */
export const FAVORITE_ONLY_PREFERENCE = 'bilimusic.favorite-destination'
export type FavoriteDestinationPreference = 'favorites' | null

function readFavoritePreference(): FavoriteDestinationPreference {
  try {
    return globalThis.localStorage?.getItem(FAVORITE_ONLY_PREFERENCE) === 'favorites' ? 'favorites' : null
  } catch {
    return null
  }
}

export type PendingFavorite = {
  /** The row as the surface sees it right now (richest metadata available). */
  readonly track: Track
  /** The heart control that opened the dialog, if any, for state restoration. */
  readonly pendingKey?: string
  /** Only the desktop TrackActions host shows the dialog; other shells set this false. */
  readonly openDialog?: boolean
}

type State = {
  /** Unliked heart waiting for a destination. Only here when openDialog is not false. */
  pending: PendingFavorite | null
  /** Session confirmation per track id; overrides the (possibly stale) queue flag after a save. */
  liked: Record<string, boolean>
  pendingKeys: Record<string, boolean>
  /** Remembered only after a confirmed explicit "仅喜欢"; never inferred from a playlist click. */
  preferredDestination: FavoriteDestinationPreference
}

/**
 * Shared favorite intent for every shell.
 *
 * An unliked heart never writes before the person picks a destination. The one
 * dialog (FavoriteDestinationDialog) is mounted by the desktop TrackActionsHost
 * and by LargeScreenApp's action host; desktop dock, mini player, lyrics,
 * library rows, phone/tablet dock and car player all call `beginFavorite` and
 * observe `liked` instead of each keeping a private favoriteState copy.
 *
 * A lit heart still toggles off in one click: that is the removal path and its
 * own surfaces (library row / queue menu) already own confirmation dialogs.
 */
export const useFavoriteIntent = create<State>(() => ({pending: null, liked: {}, pendingKeys: {}, preferredDestination: readFavoritePreference()}))

/**
 * Choose whether an unliked heart goes straight to "仅喜欢". Passing null
 * forgets the preference (used when the person explicitly asks to choose
 * destinations again); a failed write must leave the prior preference intact.
 */
export function setFavoritePreference(preference: FavoriteDestinationPreference) {
  try {
    if (preference === 'favorites') globalThis.localStorage?.setItem(FAVORITE_ONLY_PREFERENCE, 'favorites')
    else globalThis.localStorage?.removeItem(FAVORITE_ONLY_PREFERENCE)
  } catch {
    // Storage may be blocked; still remember for this session.
  }
  useFavoriteIntent.setState({preferredDestination: preference})
  if (preference !== 'favorites') {
    const pending = useFavoriteIntent.getState().pending
    if (pending?.openDialog) useFavoriteIntent.setState({pending: pending})
  }
}

export function hasFavoriteOnlyPreference() {
  return useFavoriteIntent.getState().preferredDestination === 'favorites'
}

let quickFavoriteQueue: Promise<unknown> = Promise.resolve()

/**
 * Persist the remembered "仅喜欢" destination without reopening a chooser.
 * The saved row is authoritative. A failed save or a false toggle rejects;
 * the caller shows the error and the preference stays eligible for retry.
 * Calls are serialized so two rapid OK presses cannot create conflicting writes.
 */
export function quickFavorite(track: Track): Promise<Track> {
  const run = async () => {
    if (isPendingImportTrack(track)) throw new Error('这是待匹配的导入条目，请先在歌曲菜单中选择版本后再收藏。')
    if (!track.resolveParts && track.source.provider === 'bilibili' && track.source.cid <= 0) {
      throw new Error('请先在歌曲菜单中选择具体分 P 后再收藏。')
    }
    const saved = await saveLibraryTrack(track)
    const liked = saved.liked === true || (saved.liked === false && (await toggleStoredFavorite(saved.id)) === true)
    if (!liked) throw new Error('红心没有保存成功，请重试。')
    const result = {...saved, liked: true}
    confirmLiked(result.id, true)
    return result
  }
  const next = quickFavoriteQueue.then(run, run)
  quickFavoriteQueue = next.catch(() => undefined)
  return next
}

/**
 * Ask to like a track. Returns true when the caller should perform its own
 * unlike (the heart was already lit), false when the dialog owns the action.
 */
export function beginFavorite(track: Track, pendingKey?: string): boolean {
  const state = useFavoriteIntent.getState()
  const liked = state.liked[track.id] ?? track.liked
  if (state.pending) return true // a dialog is already open: swallow extra presses
  if (liked) {
    if (pendingKey) useFavoriteIntent.setState({pendingKeys: {...state.pendingKeys, [pendingKey]: true}})
    return true
  }
  useFavoriteIntent.setState({
    pending: {track, pendingKey, openDialog: true},
    pendingKeys: pendingKey ? {...state.pendingKeys, [pendingKey]: true} : state.pendingKeys
  })
  return false
}

/** Record a liked state confirmed by the dialog or by a non-dialog path. */
export function confirmLiked(trackId: string, liked: boolean) {
  useFavoriteIntent.setState(state => ({liked: {...state.liked, [trackId]: liked}}))
}

export function clearFavoritePending(pendingKey?: string) {
  useFavoriteIntent.setState(state => {
    const pendingKeys = {...state.pendingKeys}
    if (pendingKey) delete pendingKeys[pendingKey]
    return {pending: null, pendingKeys}
  })
}

export function isFavoriteLiked(track: Track) {
  const state = useFavoriteIntent.getState()
  return state.liked[track.id] ?? track.liked
}

/** Components subscribe here; the fallback is the track's own flag. */
export function useFavoriteLiked(track: Track | null | undefined) {
  const session = useFavoriteIntent(state => (track ? state.liked[track.id] : undefined))
  return session ?? track?.liked ?? false
}
