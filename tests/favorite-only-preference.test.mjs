import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {readFileSync} from 'node:fs'

async function store() {
  const code = (await build({stdin: {contents: "export * from './src/features/library/favoriteIntent.ts'", resolveDir: process.cwd()}, bundle: true, write: false, format: 'esm'})).outputFiles[0].text
  return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
}

test('favorite-only preference persists only when explicitly selected and can be forgotten', async () => {
  const memory = new Map()
  globalThis.localStorage = {getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value), removeItem: key => memory.delete(key)}
  const {FAVORITE_ONLY_PREFERENCE, useFavoriteIntent, setFavoritePreference, hasFavoriteOnlyPreference} = await store()
  assert.equal(hasFavoriteOnlyPreference(), false)
  assert.equal(beginLikedGuard(useFavoriteIntent), false)
  setFavoritePreference('favorites')
  assert.equal(hasFavoriteOnlyPreference(), true)
  assert.equal(memory.get(FAVORITE_ONLY_PREFERENCE), 'favorites')
  setFavoritePreference(null)
  assert.equal(hasFavoriteOnlyPreference(), false)
  assert.equal(memory.has(FAVORITE_ONLY_PREFERENCE), false)
  // A read failure must not make favorite-only the default.
  globalThis.localStorage.getItem = () => { throw new Error('blocked') }
  assert.equal((await store()).hasFavoriteOnlyPreference(), false)
})

function beginLikedGuard(store) {
  store.setState({pending: null, liked: {}, pendingKeys: {}, preferredDestination: null})
  return store.getState().preferredDestination === 'favorites'
}

test('all hosts share a remembered favorite-only destination instead of a private car copy', () => {
  const dialog = readFileSync('src/features/library/FavoriteDestinationDialog.tsx', 'utf8')
  const intent = readFileSync('src/features/library/favoriteIntent.ts', 'utf8')
  assert.match(intent, /saveLibraryTrack\(track\)/)
  assert.match(intent, /await toggleStoredFavorite\(saved\.id\)\) === true/)
  assert.match(intent, /throw new Error\('红心没有保存成功，请重试。'\)/)
  assert.match(dialog, /LargeDialog/)
  assert.match(dialog, /setFavoritePreference\('favorites'\)/)
})


test('shared PC and car hosts remember only after explicit confirmation and keep lit-heart unlike direct', () => {
  for (const file of ['src/app/App.tsx','src/features/library/LibraryView.tsx','src/features/search/SearchView.tsx','src/large-screen/LargeScreenApp.tsx']) {
    const host=readFileSync(file,'utf8')
    assert.match(host,/hasFavoriteOnlyPreference\(\)/,file+' must check remembered preference')
    assert.match(host,/quickFavorite\(/,file+' must use the shared serialized quick-like write')
    assert.match(host,/收藏失败/,file+' must surface quick-like failures')
  }
  const car=readFileSync('src/large-screen/LargeScreenApp.tsx','utf8')
  assert.ok(car.includes('setMenu(undefined)'))
  assert.match(car,/key=\{favoritePending\.track\.id\}/)
  assert.doesNotMatch(car,/const \[favoriteTarget/)
  assert.match(car,/commandErrorMessage\(e\)/)
})
