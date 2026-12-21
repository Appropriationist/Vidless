import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {build} from 'esbuild'

const source = path => readFileSync(path, 'utf8')

test('every generated SVG icon opts out of native image dragging, and the empty download illustration is decorative', () => {
  const icons = source('src/shared/icons.tsx')
  // Both render paths (themed vector + Lucide fallback) receive draggable=false.
  assert.match(icons, /const noDrag = \{draggable: false\}/)
  assert.match(icons, /<Fallback ref=\{ref\} \{\.\.\.noDrag\} \{\.\.\.props\} \/>/)
  assert.match(icons, /<VectorIcon \{\.\.\.props\} ref=\{ref\}/)
  assert.match(icons, /\{\.\.\.noDrag\}\s*\n\s*width=\{size\}/)
  const downloads = source('src/features/downloads/DownloadsView.tsx')
  assert.match(downloads, /<span className="download-empty-art" aria-hidden="true">/)
  assert.match(downloads, /<div className="download-empty">\s*\{?\/?\*?[\s\S]{0,180}<span className="download-empty-art"/)
  const css = source('src/styles/theme.css')
  assert.match(css, /svg,\[data-download-empty-icon\] \{ -webkit-user-drag: none; user-drag: none; pointer-events: none; \}/)
  assert.match(source('src/styles/global.css'), /\.download-empty-art\{[^}]*-webkit-user-select:none;user-select:none;cursor:default/)
  assert.match(source('src/styles/global.css'), /\.download-empty-art>svg\{[^}]*pointer-events:none;-webkit-user-drag:none/)
  // Inside DownloadsPage the remaining scroll pane can be only ~144px tall on
  // a 360x640 phone; a full-page 18vh top padding pushed the icon and heading
  // under the fold. Center the shared empty-state within that pane instead.
  const pageCss = source('src/features/downloads/downloads-page.css')
  assert.match(pageCss, /\.downloads-page > \.downloads-view \{[^}]*display: flex;[^}]*flex-direction: column;[^}]*padding: 8px 3px 0;/)
  assert.match(pageCss, /\.downloads-page > \.downloads-view > \.download-empty \{[^}]*flex: 1 1 auto;[^}]*justify-content: center;[^}]*min-height: 0;[^}]*padding: 16px 20px;/)
  assert.match(pageCss, /@media \(max-height: 760px\)[\s\S]*\.download-empty \.download-empty-art \{ width: 44px; height: 44px;/)
})

test('a like always opens the shared destination dialog; an unlike stays one click', async () => {
  // favoriteIntent only depends on zustand. Bundle that real store into an ESM
  // data-url module (no CSS, no DOM): this exercises the actual state machine
  // rather than a reimplementation.
  const code = (await build({stdin: {contents: "export * from './src/features/library/favoriteIntent.ts'", resolveDir: process.cwd()}, bundle: true, write: false, format: 'esm'})).outputFiles[0].text
  const {useFavoriteIntent, beginFavorite, confirmLiked, clearFavoritePending, isFavoriteLiked} = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
  useFavoriteIntent.setState({liked: {}, pending: null, pendingKeys: {}})
  const track = {id: 't1', title: '歌', liked: false, source: {provider: 'bilibili', bvid: 'BV1', cid: 1}}
  // First press: dialog owns the write; nothing is marked liked yet.
  assert.equal(beginFavorite(track), false)
  assert.equal(useFavoriteIntent.getState().pending?.track.id, 't1')
  assert.equal(isFavoriteLiked(track), false)
  // A second press while the dialog is open is swallowed, never toggles silently.
  assert.equal(beginFavorite(track), true)
  assert.equal(isFavoriteLiked(track), false)
  // Confirm → the session flag reflects the real database answer.
  confirmLiked('t1', true)
  clearFavoritePending()
  assert.equal(isFavoriteLiked(track), true)
  assert.equal(useFavoriteIntent.getState().pending, null)
  // A lit heart returns true so the surface runs its one-click un-like.
  assert.equal(beginFavorite({...track, liked: true}), true)
  assert.equal(useFavoriteIntent.getState().pending, null)

  const dialog = source('src/features/library/FavoriteDestinationDialog.tsx')
  assert.match(dialog, /仅喜欢/)
  assert.match(dialog, /新建歌单并加入/)
  assert.match(dialog, /加入已有歌单/)
  assert.match(dialog, /createPlaylist\(/)
  assert.match(dialog, /addTracksToPlaylist\(id, \[saved\.id\]\)/)
  assert.match(dialog, /toggleStoredFavorite\(saved\.id\)/)
  assert.match(dialog, /changeLinkedVideo\(target\.biliFolderId, saved\.source\.bvid, true\)/)
  assert.match(dialog, /setNotice\('这是多 P 视频，请回到列表点开对应分 P 后再加入歌单。'\)/)
  assert.match(dialog, /onDone: \(liked: boolean\) => void/)
  assert.match(dialog, /LargeDialog/)
  // Cancel is explicit and does not call any write API.
  assert.match(dialog, /const close = \(\) => \{\s*if \(!pending\) onCancel\(\)\s*\}/)
})

test('all heart entry points route unliked clicks through the shared favorite dialog', () => {
  const app = source('src/app/App.tsx')
  const lib = source('src/features/library/LibraryView.tsx')
  const search = source('src/features/search/SearchView.tsx')
  const host = source('src/features/library/TrackActions.tsx')
  const large = source('src/large-screen/LargeScreenApp.tsx')
  assert.match(app, /beginFavorite\(\{\.\.\.latest, liked: false\}, 'dock-favorite'\)/)
  assert.match(app, /const favoriteLiked = favoriteSession \?\? current\?\.liked \?\? false/)
  assert.match(lib, /beginFavorite\(\{\.\.\.track, liked: false\}, `library:\$\{track\.id\}`\)/)
  assert.match(lib, /const favoriteStateFor = \(track: Track\) => favoriteSession\[track\.id\] \?\? favoriteOverrides\[track\.id\] \?\? track\.liked/)
  assert.match(search, /beginFavorite\(\{\.\.\.track, liked: false\}, key\)/)
  assert.match(search, /confirmLiked\(stored\.id, liked\)/)
  assert.match(host, /useFavoriteIntent\(state => state\.pending\)/)
  assert.match(host, /<FavoriteDestinationDialog key=\{favorite\.track\.id\} track=\{favorite\.track\} onDone=\{finishFavorite\} onCancel=\{cancelFavorite\} \/>/)
  assert.match(large, /favoritePending\?\.openDialog/)
  assert.match(large, /<FavoriteDestinationDialog\s+key=\{favoritePending\.track\.id\}/)
  assert.match(large, /beginFavorite\(\{\.\.\.row, liked: false\}, pendingKey\)/)
  assert.doesNotMatch(host, /toggleStoredFavorite/)
})

test('car search defaults to songs, keeps the active tab across submit, and only video links or explicit tab switching ask for video', () => {
  const app = source('src/large-screen/LargeScreenApp.tsx')
  const lib = source('src/large-screen/Library.tsx')
  assert.match(app, /\[searchKind, setSearchKind\] = useState<LargeSearchKind>\('song'\)/)
  assert.doesNotMatch(app, /setSearchKind\('video'\)/)
  assert.match(lib, /const searchTab = useRef<HTMLButtonElement>\(null\)/)
  assert.match(lib, /searchTab\.current\?\.focus\(\{preventScroll: true\}\)/)
  assert.equal((lib.match(/setKind\('video'\)/g) ?? []).length, 2)
  assert.match(lib, /const clear = \(\) => \{\s*setInput\(''\)\s*setQuery\(''\)\s*setKind\('song'\)/)
  assert.match(lib, /onClick=\{query \? clear : onBack\}/)
})

test('touch library rails keep readable labels; desktop rail stays compact and icon-only', () => {
  const css = source('src/styles/list-toolbar.css')
  assert.match(css, /:root\[data-layout="desktop"\] \.library-panel \.library-action-rail \.organizer-label \{ display:none; \}/)
  assert.match(css, /:root:is\(\[data-layout="mobile"\],\[data-layout="large"\]\) \.library-panel \.library-action-rail,\s*:root:is\(\[data-layout="mobile"\],\[data-layout="large"\]\) \.listening-library \.library-action-rail \{[^}]*width:max-content;min-width:max-content/)
  // Clarity rules for the touch rail must be explicitly scoped, never a base
  // rule that PC picks up. The rail's 40px/readable-label variants live under
  // data-layout="mobile" (phones/tablets); desktop rail values below are from
  // the original baseline and untouched by this batch.
  assert.match(css, /:root:is\(\[data-layout="mobile"\],\[data-layout="large"\]\) \.organizer-controls > button \{[^}]*width:auto;min-width:36px;max-width:none;padding:0 9px;/)
  assert.match(css, /:root\[data-layout="mobile"\] \.library-panel \.library-action-rail,\s*:root\[data-layout="mobile"\] \.listening-library \.library-action-rail \{[^}]*--rail-icon:40px;--rail-import:72px;--rail-gap:2px;[^}]*height:44px;/)
  assert.doesNotMatch(css, /^\.organizer-controls > button \{\s*display:inline-flex/m)
  const organizer = source('src/styles/list-organizer.css')
  assert.match(organizer, /\.organizer-controls > button \{\s*display:grid;place-items:center;width:36px;height:36px;/)
  assert.match(organizer, /\.organizer-controls \.organizer-label, \.organizer-controls \.organizer-text \{ display:none; \}/)
  assert.match(organizer, /:root:is\(\[data-layout="mobile"\],\[data-layout="large"\]\) \.organizer-controls :is\(\.organizer-label,\.organizer-text\) \{ display:inline; \}/)
})
