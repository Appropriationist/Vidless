import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {loadComponent} from './helpers/component-fixture.mjs'

// Car red-heart regression harness. The real FavoriteDestinationDialog and the
// real favoriteIntent store/quickFavorite are compiled and executed against
// recording service fakes. No Tauri runtime, browser or database is opened.
const require = createRequire(import.meta.url)
const source = file => readFileSync(file, 'utf8')
const PREFERENCE_KEY = 'bilimusic.favorite-destination'
const FAVORITES = 'system:favorites'

function memoryStorage() {
  const data = new Map()
  return {
    getItem: key => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
    clear: () => data.clear(),
    key: index => [...data.keys()][index] ?? null,
    get length() {
      return data.size
    }
  }
}
Object.defineProperty(globalThis, 'localStorage', {value: memoryStorage(), configurable: true})

// The shared favoriteIntent module, with only its two side-effecting services
// redirected to the per-test recorder. Its serialization and state logic is real.
const intentBundle = await build({
  stdin: {contents: "export * from './src/features/library/favoriteIntent.ts'", resolveDir: process.cwd()},
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [
    {
      name: 'favorite-intent-service-fakes',
      setup(b) {
        b.onResolve({filter: /services\/desktopApi$/}, () => ({path: 'desktopApi', namespace: 'favorite-test'}))
        b.onResolve({filter: /player\/playerStore$/}, () => ({path: 'playerStore', namespace: 'favorite-test'}))
        b.onLoad({filter: /.*/, namespace: 'favorite-test'}, ({path}) => ({
          contents:
            path === 'desktopApi'
              ? "export const FAVORITES_PLAYLIST_ID='system:favorites';export const saveLibraryTrack=track=>globalThis.__carFavoriteTest.api.saveLibraryTrack(track);export const toggleStoredFavorite=id=>globalThis.__carFavoriteTest.api.toggleStoredFavorite(id);"
              : 'export const usePlayerStore={getState:()=>({updateTrack:track=>globalThis.__carFavoriteTest.update(track)})};'
        }))
      }
    }
  ]
})
const intentExports = {exports: {}}
new Function('require', 'module', 'exports', intentBundle.outputFiles[0].text)(require, intentExports, intentExports.exports)
const favorites = intentExports.exports

function createControl() {
  const control = {
    calls: [],
    updates: [],
    invalidated: [],
    done: [],
    cancel: 0,
    storage: globalThis.localStorage,
    save: async track => ({...track, liked: false}),
    toggle: async () => true,
    create: async name => ({id: 'playlist:new', name, trackCount: 0}),
    api: {},
    reset() {
      this.calls.length = 0
      this.updates.length = 0
      this.invalidated.length = 0
      this.done.length = 0
      this.cancel = 0
      this.storage.clear()
      this.save = async track => ({...track, liked: false})
      this.toggle = async () => true
      this.create = async name => ({id: 'playlist:new', name, trackCount: 0})
      favorites.setFavoritePreference(null)
      favorites.useFavoriteIntent.setState({liked: {}, pending: null, pendingKeys: {}, preferredDestination: null})
      globalThis.__carFavoriteTest = this
    }
  }
  const api = {
    saveLibraryTrack: track => {
      control.calls.push(['save', track.id])
      return control.save(track)
    },
    toggleStoredFavorite: id => {
      control.calls.push(['toggle', id])
      return control.toggle(id)
    },
    createPlaylist: name => {
      control.calls.push(['create', name])
      return control.create(name)
    },
    addTracksToPlaylist: async (playlistId, ids) => {
      control.calls.push(['add', playlistId, ...ids])
    },
    changeLinkedVideo: async (folderId, bvid, add) => {
      control.calls.push(['linked', folderId, bvid, add])
      return {folderId, name: 'B 站收藏夹', videos: []}
    },
    getVideoParts: async () => {
      control.calls.push(['parts'])
      return {parts: [{cid: 1}]}
    },
    listPlaylists: async () => [],
    commandErrorMessage: cause => cause?.message || String(cause)
  }
  control.api = api
  control.update = track => control.updates.push(track)
  control.reset()
  return control
}
const control = createControl()

function track(id, patch = {}) {
  id = String(id)
  return {
    id,
    title: `歌曲 ${id}`,
    displayTitle: `歌曲 ${id}`,
    durationSeconds: 180,
    liked: false,
    source: {provider: 'bilibili', bvid: 'BV1carFixture', cid: 100 + Number(id.replace(/\D/g, '')) || 1, page: 1},
    ...patch
  }
}

// The bundled helper resets its hook cursor on each render, which is fine for
// simple dialogs but loses the already-rendered values when one click triggers
// a rerender (e.g. 仅喜欢 -> 新建歌单 -> form submit). This harness keeps one
// cursor across renders (the essential useState/useRef/useEffect semantics);
// effects still run on commit, with dependency equality and cleanup.
function statefulHooks() {
  let index = 0
  const slots = []
  let effects = []
  const useRef = current => (slots[index++] ??= {current})
  const useEffect = (effect, deps) => {
    const slot = useRef(undefined)
    if (slot.current?.mounted && deps?.every((value, i) => Object.is(value, slot.current.deps?.[i]))) return
    effects.push(() => {
      slot.current?.cleanup?.()
      slot.current = {deps, mounted: true, cleanup: effect()}
    })
  }
  return {
    react: {
      useRef,
      useEffect,
      useLayoutEffect: useEffect,
      useCallback: callback => callback,
      useState(value) {
        const state = useRef(typeof value === 'function' ? value() : value)
        return [state.current, update => (state.current = typeof update === 'function' ? update(state.current) : update)]
      }
    },
    render(render) {
      index = 0
      return render()
    },
    commit() {
      for (const effect of effects.splice(0)) effect()
    },
    unmount() {
      for (const slot of slots) slot.current?.cleanup?.()
    }
  }
}

async function mountDialog({playlists = [], large = true, component, shared} = {}) {
  const hooks = statefulHooks()
  const client = {
    invalidateQueries(key) {
      control.invalidated.push(key?.queryKey?.[0] || key?.[0] || key)
      return Promise.resolve()
    },
    setQueryData: () => {}
  }
  const icons = Object.fromEntries(['Check', 'Heart', 'ListPlus', 'LoaderCircle', 'X'].map(name => [name, name]))
  const mocks = {
    react: hooks.react,
    '@tanstack/react-query': {useQuery: () => ({data: playlists}), useQueryClient: () => client},
    '../../shared/icons': icons,
    '../../shared/CollectionDialog': {CollectionDialog: 'CollectionDialog'},
    '../../large-screen/LargeDialog': {LargeDialog: 'LargeDialog'},
    '../../services/platform': {isLargeScreen: large},
    '../../services/accountScope': {accountEpoch: () => 1},
    '../../services/queryKeys': {accountQueryKey: (...parts) => parts},
    '../../services/desktopApi': {...control.api, FAVORITES_PLAYLIST_ID: FAVORITES},
    '../../services/linkedFolders': {linkedFolderKey: id => ['linked', id]},
    '../../domain/importedPending': {isPendingImportTrack: t => t.id.startsWith('entry:')},
    '../player/playerStore': {usePlayerStore: {getState: () => ({updateTrack: control.update})}},
    './favoriteIntent': {setFavoritePreference: favorites.setFavoritePreference},
    './favorite-destination.css': {}
  }
  const {FavoriteDestinationDialog} = await loadComponent('src/features/library/FavoriteDestinationDialog.tsx', mocks)
  const props = {track: track(1), onDone: liked => control.done.push(liked), onCancel: () => control.cancel++}
  const render = () => {
    // The lightweight fixture executes the component directly so its hook
    // calls are real; the returned JSX is inspected as a tree.
    const tree = hooks.render(() => FavoriteDestinationDialog(props))
    hooks.commit()
    return tree
  }
  return {render, props, large, hooks}
}

function elements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) elements(item, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  const children = node.props?.children
  if (Array.isArray(children)) for (const child of children) elements(child, predicate, out)
  else if (children !== undefined) elements(children, predicate, out)
  return out
}
function text(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  if (node && typeof node === 'object' && node.props) return text(node.props.children)
  return ''
}
const button = (tree, prefix) => {
  const found = elements(tree, n => n.type === 'button' && text(n).trim().startsWith(prefix))[0]
  assert.ok(found, `button starting with ${prefix}`)
  return found
}
async function flush() {
  for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve))
}
function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return {promise, resolve, reject}
}

test('car choose step: real LargeDialog, primary 仅喜欢 focused first, dialog does not write on open', async () => {
  control.reset()
  const {render} = await mountDialog()
  const tree = render()
  assert.equal(tree.type, 'LargeDialog', 'car uses the large-dialog host (h2/scrim/inert-aware focus) instead of the phone sheet layer')
  assert.equal(tree.props.title, '喜欢这首歌')
  assert.equal(tree.props.className, 'favorite-destination-dialog')
  assert.equal(tree.props.dismissible, true)
  assert.deepEqual(control.calls, [], 'opening the dialog alone never saves, toggles or creates anything')
  assert.equal(control.storage.getItem(PREFERENCE_KEY), null, 'no preference is remembered before an explicit choice')
  const primary = elements(tree, n => n.type === 'button' && n.props['data-dialog-autofocus'] !== undefined)[0]
  assert.ok(primary, 'primary choice carries the autofocus marker')
  assert.ok(text(primary).startsWith('仅喜欢'))
  const asked = []
  const panel = {querySelector: selector => (asked.push(selector), selector === '[data-dialog-autofocus]' ? primary : null)}
  assert.equal(tree.props.initialFocus(panel), primary, 'LargeDialog initial focus resolves to 仅喜欢, not the header close X')
  assert.deepEqual(asked, ['[data-dialog-autofocus]'])
  assert.equal(primary.props.type, 'button')
  assert.equal(primary.props['data-focus'], 'favorite-only', 'stable car D-pad entry on the primary action')
  // Phone/tablet keep their existing shared CollectionDialog presentation.
  const mobile = await mountDialog({large: false})
  const mobileTree = mobile.render()
  assert.equal(mobileTree.type, 'CollectionDialog')
  assert.equal(mobileTree.props.mobileSheet, true)
  assert.ok(elements(mobileTree, n => n.type === 'button' && n.props['data-dialog-autofocus'] !== undefined).length === 1)
})

test('explicit 仅喜欢 likes the saved row once, then remembers it; a second same-tick tap cannot write twice', async () => {
  control.reset()
  const {render} = await mountDialog()
  let tree = render()
  // Two rapid taps of the primary action dispatched before a React rerender:
  // the synchronous ref lock must allow exactly one save and one toggle.
  button(tree, '仅喜欢').props.onClick()
  button(tree, '仅喜欢').props.onClick()
  await flush()
  tree = render()
  assert.deepEqual(control.calls, [
    ['save', '1'],
    ['toggle', '1']
  ])
  assert.equal(control.storage.getItem(PREFERENCE_KEY), 'favorites')
  assert.equal(favorites.useFavoriteIntent.getState().preferredDestination, 'favorites')
  assert.equal(control.updates.length, 1)
  assert.equal(control.updates[0].id, '1')
  assert.equal(control.updates[0].liked, true, 'player/library copies receive the confirmed liked=true row')
  assert.equal(tree.type, 'LargeDialog')
  assert.equal(tree.props.title, '收藏成功')
  assert.match(text(tree), /已添加到「我喜欢」/)
  assert.match(text(tree), /红心已点亮/)
  assert.doesNotMatch(text(tree), /收藏没有完成/)
  assert.ok(control.invalidated.includes('playlists'))
  assert.ok(control.invalidated.includes('library'))
  assert.equal(control.cancel, 0)
  // 好的 hands the confirmed true state back to the host exactly once.
  button(tree, '好的').props.onClick()
  assert.deepEqual(control.done, [true])
})

test('already-liked saved row succeeds without a second toggle and can still remember the explicit choice', async () => {
  control.reset()
  control.save = async t => ({...t, liked: true})
  const {render} = await mountDialog()
  let tree = render()
  button(tree, '仅喜欢').props.onClick()
  await flush()
  tree = render()
  assert.deepEqual(control.calls, [['save', '1']], 'authoritative saved.liked=true is not toggled back off')
  assert.equal(control.updates.at(-1).liked, true)
  assert.match(text(tree), /已添加到「我喜欢」/)
  assert.equal(control.storage.getItem(PREFERENCE_KEY), 'favorites')
})

test('a false toggle is a failure: no success message, no remembered preference, player state untouched, then retry succeeds', async () => {
  control.reset()
  control.toggle = async () => false
  const {render} = await mountDialog()
  let tree = render()
  button(tree, '仅喜欢').props.onClick()
  await flush()
  tree = render()
  assert.deepEqual(control.calls, [
    ['save', '1'],
    ['toggle', '1']
  ])
  assert.equal(tree.props.title, '喜欢这首歌', 'stays on the chooser instead of claiming success')
  assert.doesNotMatch(text(tree), /红心已点亮|收藏成功/)
  assert.match(text(tree), /收藏没有完成：红心没有保存成功，请重试。/)
  assert.equal(control.storage.getItem(PREFERENCE_KEY), null)
  assert.equal(favorites.useFavoriteIntent.getState().preferredDestination, null)
  assert.deepEqual(control.updates, [])
  assert.equal(button(tree, '仅喜欢').props.disabled, false, 'failed attempt unlocks the action for retry')
  // Retry with the toggle now confirming true.
  control.toggle = async () => true
  button(tree, '仅喜欢').props.onClick()
  await flush()
  tree = render()
  assert.match(text(tree), /已添加到「我喜欢」/)
  assert.equal(control.storage.getItem(PREFERENCE_KEY), 'favorites')
})

test('a thrown write is shown and remembers nothing', async () => {
  control.reset()
  control.save = async () => {
    throw new Error('数据库正忙')
  }
  const {render} = await mountDialog()
  let tree = render()
  button(tree, '仅喜欢').props.onClick()
  await flush()
  tree = render()
  assert.match(text(tree), /收藏没有完成：数据库正忙/)
  assert.equal(control.storage.getItem(PREFERENCE_KEY), null)
  assert.deepEqual(control.updates, [])
  assert.equal(button(tree, '仅喜欢').props.disabled, false)
})

test('cancel and header dismissal make zero writes and remember nothing', async () => {
  control.reset()
  const {render} = await mountDialog()
  let tree = render()
  button(tree, '取消').props.onClick()
  assert.equal(control.cancel, 1)
  assert.deepEqual(control.calls, [])
  assert.equal(control.storage.getItem(PREFERENCE_KEY), null)
  assert.deepEqual(favorites.useFavoriteIntent.getState().liked, {})
  // Header/scrim/back all route through LargeDialog onClose -> same guarded close.
  tree.props.onClose()
  assert.equal(control.cancel, 2)
  assert.deepEqual(control.calls, [])
  assert.deepEqual(control.done, [])
})

test('while a write is in flight the dialog cannot be dismissed or restarted; resolution shows the result', async () => {
  control.reset()
  const gate = deferred()
  control.toggle = async () => (await gate.promise) === true
  const {render} = await mountDialog()
  let tree = render()
  button(tree, '仅喜欢').props.onClick()
  tree = render()
  assert.equal(tree.props.dismissible, false, 'scrim/X/back are disabled while saving')
  assert.equal(button(tree, '取消').props.disabled, true)
  assert.equal(button(tree, '仅喜欢').props.disabled, true)
  const before = control.calls.length
  tree.props.onClose()
  assert.equal(control.cancel, 0, 'dismiss during pending does not drop the write')
  assert.equal(control.calls.length, before)
  gate.resolve(true)
  await flush()
  tree = render()
  assert.equal(tree.props.title, '收藏成功')
  assert.equal(control.storage.getItem(PREFERENCE_KEY), 'favorites')
  assert.equal(control.cancel, 0)
  assert.deepEqual(control.calls, [
    ['save', '1'],
    ['toggle', '1']
  ])
})

test('new playlist: create, add the saved row, then like; explicit favorite-only preference is not remembered', async () => {
  control.reset()
  const {render} = await mountDialog()
  let tree = render()
  button(tree, '新建歌单并加入').props.onClick()
  tree = render()
  let form = elements(tree, n => n.type === 'form')[0]
  assert.ok(form, 'new-playlist form is shown after choosing 新建歌单并加入')
  let inputNode = elements(form, n => n.type === 'input')[0]
  const name = inputNode.props.value
  assert.ok(name.length > 0)
  // The create form is a real <form> with a labelled input and a submit button.
  // Submit through the form's own handler (the same path an Enter in an already
  // editing input or a tap on 创建并喜欢 uses).
  form.props.onSubmit({preventDefault() {}})
  await flush()
  tree = render()
  assert.deepEqual(control.calls, [
    ['save', '1'],
    ['create', name],
    ['add', 'playlist:new', '1'],
    ['toggle', '1']
  ])
  assert.equal(control.updates.at(-1).liked, true)
  assert.equal(tree.props.title, '收藏成功')
  assert.match(text(tree), new RegExp(`已喜欢，并加入「${name}」`))
  assert.equal(control.storage.getItem(PREFERENCE_KEY), null, 'creating a playlist is not 仅喜欢')
  assert.equal(favorites.useFavoriteIntent.getState().preferredDestination, null)
})

test('joining an existing local playlist or linked Bilibili folder also likes the song without remembering 仅喜欢', async () => {
  for (const target of [
    {id: 'playlist:local', name: '夜行歌单', trackCount: 12},
    {id: 'playlist:linked', name: 'B 站收藏夹', trackCount: 4, biliFolderId: 99}
  ]) {
    control.reset()
    const {render} = await mountDialog({playlists: [{id: FAVORITES, name: '我喜欢', trackCount: 5}, target]})
    let tree = render()
    button(tree, target.name).props.onClick()
    await flush()
    tree = render()
    const linked = Boolean(target.biliFolderId)
    assert.deepEqual(control.calls, [
      ['save', '1'],
      linked ? ['linked', 99, 'BV1carFixture', true] : ['add', 'playlist:local', '1'],
      ['toggle', '1']
    ])
    assert.equal(control.updates.at(-1).liked, true)
    assert.equal(tree.props.title, '收藏成功')
    assert.match(text(tree), /红心已点亮/)
    assert.match(text(tree), new RegExp(`已喜欢，并加入「${target.name}」`))
    assert.equal(control.storage.getItem(PREFERENCE_KEY), null)
    assert.equal(favorites.useFavoriteIntent.getState().preferredDestination, null)
  }
})

test('remembered 仅喜欢 lets the shared quickFavorite like a later unliked song without opening a chooser; unlike remains direct', async () => {
  control.reset()
  const first = await mountDialog()
  let tree = first.render()
  button(tree, '仅喜欢').props.onClick()
  await flush()
  tree = first.render()
  assert.match(text(tree), /已添加到「我喜欢」/)
  assert.equal(favorites.hasFavoriteOnlyPreference(), true)
  // A later unliked song in a new queue entry (stale liked=false): the host sees
  // the remembered choice and calls quickFavorite instead of beginFavorite.
  const later = track(2)
  const saved = await favorites.quickFavorite(later)
  assert.equal(saved.liked, true)
  assert.equal(favorites.useFavoriteIntent.getState().pending, null, 'no destination dialog is queued on the remembered path')
  assert.equal(favorites.isFavoriteLiked(later), true, 'shared session marks the canonical id liked')
  assert.deepEqual(control.calls, [
    ['save', '1'],
    ['toggle', '1'],
    ['save', '2'],
    ['toggle', '2']
  ])
  // A failed quick like rejects and keeps the remembered choice for retry,
  // but never marks the song liked in the shared session.
  const third = track(3)
  control.toggle = async () => false
  await assert.rejects(() => favorites.quickFavorite(third), /红心没有保存成功/)
  assert.equal(favorites.isFavoriteLiked(third), false)
  assert.equal(favorites.hasFavoriteOnlyPreference(), true)
  // Already lit: the shared intent reports "handle it in the caller" and queues no dialog.
  const lit = {...later, liked: true}
  assert.equal(favorites.beginFavorite(lit), true)
  assert.equal(favorites.useFavoriteIntent.getState().pending, null)
  assert.equal(favorites.isFavoriteLiked(lit), true)
  assert.equal(control.storage.getItem(PREFERENCE_KEY), 'favorites', 'persisted for the next car session')
})

test('car TrackActions menu heart reads shared liked state and fills after the dialog confirms', async () => {
  control.reset()
  const hooks = statefulHooks()
  const mocks = {
    react: hooks.react,
    'react-dom': {createPortal: node => node},
    '@tanstack/react-query': {useQueryClient: () => ({invalidateQueries: async () => {}}), useQuery: () => ({data: undefined})},
    '../shared/icons': new Proxy({}, {get: (_, name) => (typeof name === 'string' ? name : undefined)}),
    '../services/desktopApi': {FAVORITES_PLAYLIST_ID: FAVORITES, commandErrorMessage: error => error?.message || String(error)},
    '../features/library/favoriteIntent': {
      useFavoriteIntent: selector => selector(favorites.useFavoriteIntent.getState()),
      useFavoriteLiked: t => favorites.useFavoriteIntent.getState().liked[t.id] ?? t.liked ?? false
    },
    './LargeDialog': {LargeDialog: 'LargeDialog'},
    '../shared/ConfirmRemovalDialog': {},
    '../features/video/VideoDescription': {videoDescriptionBvid: () => undefined, VideoDescriptionBody: () => null},
    '../shared/VisibilityControls': {},
    '../services/contentVisibility': {useVisibilityRules: () => ({})},
    '../services/queryKeys': {accountQueryKey: (...parts) => parts},
    '../features/player/offlinePlayback': {useOfflinePlayback: () => ({}), offlineUnavailable: () => false},
    '../features/player/playerStore': {},
    '../features/library/playlistSelection': {playlistCapabilities: () => ({local: true, linked: false})},
    '../features/downloads/downloadBatch': {useDownloadBatch: () => false},
    '../features/downloads/downloadRequest': {},
    '../features/downloads/downloadSelection': {},
    '../services/accountScope': {accountEpoch: () => 1},
    './LyricSearch': {},
    '../features/library/MetadataDialog': {},
    '../features/library/editableTrack': {},
    './TrackActions.css': {}
  }
  const {LargeTrackActions} = await loadComponent('src/large-screen/TrackActions.tsx', mocks)
  let closed = 0
  const pressed = []
  const item = track(7)
  const render = () => {
    const tree = hooks.render(() => LargeTrackActions({track: item, onClose: () => closed++, onFavorite: t => (pressed.push(t), Promise.resolve())}))
    hooks.commit()
    return tree
  }
  let tree = render()
  let heart = button(tree, '喜欢')
  assert.equal(heart.props['aria-pressed'], false)
  assert.equal(heart.props['aria-busy'], undefined)
  assert.equal(elements(heart, n => n.type === 'Heart')[0].props.fill, 'none')
  heart.props.onClick()
  await flush()
  assert.deepEqual(pressed.map(t => t.id), ['7'])
  assert.equal(closed, 1, 'host may close the action menu once onFavorite has handed off')
  // The host/dialog confirm in the shared store; the still-open menu row must
  // show the lit, filled heart and the one-click unlike label without reopening.
  favorites.confirmLiked('7', true)
  favorites.useFavoriteIntent.setState({pendingKeys: {'car-menu:7': true}})
  tree = render()
  heart = button(tree, '取消喜欢')
  assert.equal(heart.props['aria-pressed'], true)
  assert.equal(heart.props['aria-busy'], true)
  assert.equal(elements(heart, n => n.type === 'Heart')[0].props.fill, 'currentColor')
  assert.ok(heart.props.className.includes('liked'))
  assert.equal(heart.props['data-liked'], 'true')
  favorites.useFavoriteIntent.setState({pendingKeys: {}})
  tree = render()
  heart = button(tree, '取消喜欢')
  assert.equal(heart.props['aria-busy'], undefined)
  pressed.length = 0
  heart.props.onClick()
  await flush()
  assert.deepEqual(pressed.map(t => t.id), ['7'], 'a lit heart stays a direct caller action; the menu does not open the chooser')
})

test('source contract: car menu/player route through shared favorite intent, not a private destination dialog or toggle', () => {
  const root = source('src/large-screen/LargeScreenApp.tsx')
  const menu = source('src/large-screen/TrackActions.tsx')
  const dialog = source('src/features/library/FavoriteDestinationDialog.tsx')
  const css = source('src/features/library/favorite-destination.css')
  // The car host mounts the ONE shared dialog (same model as the desktop
  // TrackActions host) driven only by the shared session's pending row.
  assert.match(root, /import\s*\{[^}]*\bbeginFavorite\b[^}]*\}\s*from\s*'\.\.\/features\/library\/favoriteIntent'/)
  assert.match(root, /import\s*\{[^}]*\buseFavoriteIntent\b[^}]*\}\s*from\s*'\.\.\/features\/library\/favoriteIntent'/)
  assert.match(root, /const favoritePending = useFavoriteIntent\(state => state\.pending\)/)
  assert.match(root, /favoritePending\?\.openDialog &&[\s\S]{0,240}<FavoriteDestinationDialog\s+key=\{favoritePending\.track\.id\}/)
  assert.match(root, /onCancel=\{\(\) => clearFavoritePending\(favoritePending\.pendingKey\)\}/)
  assert.match(root, /beginFavorite\(\{[^}]*liked: false[^}]*\}, pendingKey\)/)
  assert.match(root, /if \(hasFavoriteOnlyPreference\(\)\) \{[\s\S]{0,320}quickFavorite\(row\)/)
  assert.match(root, /setMenu\(undefined\)\s*\n\s*if \(beginFavorite\(/, 'menu closes in the same commit that queues the shared dialog; a portal mounted behind an open menu would be painted under it')
  assert.match(root, /clearFavoritePending\(favoritePending\?\.pendingKey\)/)
  // Guard against regressing to a private dialog target/toggle state: there
  // must be exactly one dialog mount, sourced from favoritePending.
  assert.doesNotMatch(root, /\bfavoriteTarget\b/, 'root must not keep its old private favoriteTarget state')
  assert.doesNotMatch(root, /\bsetFavoriteTarget\b/)
  assert.equal((root.match(/<FavoriteDestinationDialog\b/g) || []).length, 1, 'the car shell mounts exactly one shared dialog')
  assert.doesNotMatch(root, /const \[[^\]]*favorit[^\]]*\] = useState/i, 'no second favorite store/state')
  assert.match(dialog, /<LargeDialog/)
  assert.match(dialog, /initialFocus=\{panel => panel\.querySelector<HTMLElement>\('\[data-dialog-autofocus\]'\)\}/)
  assert.match(dialog, /if \(running\.current\) return/)
  assert.match(dialog, /if \(!current\(\) \|\| liked !== true\) return/)
  assert.match(dialog, /setFavoritePreference\('favorites'\)/)
  assert.equal((dialog.match(/setFavoritePreference\('favorites'\)/g) || []).length, 1, 'only the explicit 仅喜欢 branch remembers')
  assert.match(menu, /useFavoriteLiked\(track\)/)
  assert.match(menu, /state\.pendingKeys\[`car-menu:\$\{track\.id\}`\]/)
  assert.match(menu, /aria-pressed=\{liked\}/)
  assert.match(menu, /<Heart fill=\{liked \? 'currentColor' : 'none'\} \/>/)
  assert.doesNotMatch(menu, /\{track\.liked \? '取消喜欢' : '喜欢'\}/, 'menu label must not stay on the stale snapshot')
  // CSS structural guards: both heading levels, and car overrides scoped to the dialog.
  assert.match(css, /\.favorite-destination-dialog > header h3, \.favorite-destination-dialog > header h2/)
  assert.match(css, /:root\[data-layout="large"\] \.favorite-destination-dialog \.favorite-option \{/)
  assert.doesNotMatch(css, /:root\[data-layout="large"\]\s+button\s*\{/)
})
