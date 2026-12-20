import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
const postcss = createRequire(import.meta.url)('postcss')
const source = path => readFileSync(path, 'utf8')
let api
test.before(async () => {
  api = await build({entryPoints: ['src/domain/songIdentity.ts'], bundle: true, write: false, format: 'esm', platform: 'node'}).then(async r => import('data:text/javascript;base64,' + Buffer.from(r.outputFiles[0].text).toString('base64')))
})

test('PC track lists no longer expose the redundant 整理曲目 organizer; 多选 and sorting remain', () => {
  for (const file of ['src/features/library/LibraryView.tsx', 'src/large-screen/Library.tsx']) {
    const text = source(file)
    assert.equal(text.includes("'整理曲目'"), false, `${file}: organizer entry removed`)
    assert.equal(text.includes('useOrganizer'), false, `${file}: track organizer hook removed`)
    assert.equal(text.includes('organizer.handle'), false, `${file}: drag handles removed`)
  }
  const library = source('src/features/library/LibraryView.tsx')
  assert.match(library, />\s*多选\s*<\/button>/)
  assert.match(library, /onClick=\{selection\.enter\}/)
  assert.match(library, /<ListSort entity=\{sortEntity\} customOrder=\{editable\} \/>/)
  const car = source('src/large-screen/Library.tsx')
  assert.match(car, />\s*多选\s*<\/button>/)
  assert.match(car, /<ListSort entity=\{entity\} customOrder=\{editable\} \/>/)
})

test('playback dock has one replace-version entry, inside overflow with an explanation, and no inline duplicate', () => {
  const app = source('src/app/App.tsx')
  const css = source('src/styles/components/layout.css')
  assert.doesNotMatch(app, /className="dock-replace-video"/)
  const begin = app.indexOf('<ActionMenu label="更多播放操作"')
  assert.ok(begin >= 0)
  const dock = app.slice(begin, app.indexOf('</ActionMenu>', begin) + 12)
  assert.match(dock, /className="dock-replace-version"/)
  assert.match(dock, /<strong>更换版本<\/strong>/)
  assert.match(dock, /换一个录音或上传版本/)
  assert.equal((app.match(/setReplacingCurrent\(current\)/g) || []).length, 1, 'only one trigger opens replacement dialog')
  assert.doesNotMatch(css, /\.dock-replace-video/)
  // The primary overflow-button rule must be top-level, not accidentally
  // nested in @media(max-width:960px): that made wide PC windows miss it.
  const root = postcss.parse(css)
  const scopes = []
  root.walkRules(rule => {
    if (rule.selector.includes('.dock-tools .dock-tools-more.action-menu-trigger') && !rule.selector.includes(':hover') && !rule.selector.includes('> svg')) scopes.push(rule.parent.type)
  })
  assert.deepEqual(scopes, ['root'])
})

test('desktop PC rail and organizer controls remain icon-only; clear text labels are scoped to mobile and large layouts', () => {
  const rail = source('src/styles/list-toolbar.css')
  const organizer = source('src/styles/list-organizer.css')
  assert.doesNotMatch(rail, /^\.organizer-controls > button/m)
  const origHead = organizer.slice(0, organizer.indexOf('/* Text labels'))
  assert.match(origHead, /width:36px;height:36px;min-height:36px;padding:0;/)
  assert.doesNotMatch(origHead, /\.organizer-controls > button \{[^}]*inline-flex/)
  assert.doesNotMatch(origHead, /font-size|white-space:nowrap/)
  assert.match(rail, /:root:is\(\[data-layout="mobile"\],\[data-layout="large"\]\) \.library-panel \.library-action-rail/)
  assert.match(organizer, /:root:is\(\[data-layout="mobile"\],\[data-layout="large"\]\) \.organizer-controls > button/)
  assert.match(organizer, /\[data-order-list\] \[data-order-row\] button\.order-drag-handle \{ touch-action:none;-webkit-user-select:none;user-select:none;cursor:grab; \}/)
})

test('user-facing replacement wording is 更换版本 consistently across PC and mobile/car; no raw 更换视频 remains', () => {
  for (const file of [
    'src/app/App.tsx',
    'src/features/library/LibraryView.tsx',
    'src/features/library/TrackActions.tsx',
    'src/features/library/PlayingVideoReplacement.tsx',
    'src/features/library/ReplacementDialog.tsx',
    'src/features/lyrics/LyricsView.tsx',
    'src/large-screen/Player.tsx',
    'src/large-screen/Library.tsx',
    'src/large-screen/TrackActions.tsx'
  ]) {
    assert.equal(source(file).includes('更换视频'), false, `${file}: stale wording`)
  }
  assert.match(source('src/features/library/ReplacementDialog.tsx'), /没有找到想听的？/)
  assert.match(source('src/features/library/PlayingVideoReplacement.tsx'), /更换本次播放的版本/)
})

test('lyric keyword is the song, not the uploader label: 旧地 / 炼金术 / 烈女 / 火鳥 / 时候 and other noisy favorites', () => {
  assert.deepEqual(api.firstSongQuery({title: '「官方港版KARAOKE」杨千嬅 - 旧地', artist: '杨千嬅'}), {title: '旧地', artist: '杨千嬅'})
  assert.deepEqual(api.firstSongQuery({title: '「官方港版KARAOKE」杨千嬅 - 炼金术（电影《煎酿三宝》主题曲）【加州红卡拉OK】', artist: '杨千嬅'}), {title: '炼金术', artist: '杨千嬅'})
  assert.deepEqual(api.firstSongQuery({title: '【4K修复】杨千嬅 - 烈女 MV（TVB播出版）', artist: '杨千嬅'}), {title: '烈女', artist: '杨千嬅'})
  assert.deepEqual(api.firstSongQuery({title: '【楊千嬅】火鳥 Official MV  官方完整版', artist: '杨千嬅'}), {title: '火鳥', artist: '杨千嬅'})
  assert.deepEqual(api.firstSongQuery({title: '【苏运莹】时候（官方MV）', artist: '苏运莹'}), {title: '时候', artist: '苏运莹'})
  assert.deepEqual(api.firstSongQuery({title: '【4K Hi-Res】寒舍_杨千嬅   忘掉他 不见他 曾受伤会害怕 害怕遍地的雪花', artist: '杨千嬅'}), {title: '寒舍', artist: '杨千嬅'})
  assert.deepEqual(api.firstSongQuery({title: '周筆暢feat.林奕匡《高山低谷》｜貓耳FM獨播廣播劇《奇洛李維斯回信》推廣曲', artist: '周笔畅 / 林奕匡'}), {title: '高山低谷', artist: '周笔畅 / 林奕匡'})
  for (const [title, artist, expected] of [
    ['“我只是死在了讨厌的生活里”|《烂奇迹(不小心惹了上帝)》-杨羊烊【无损音质|4K】', '杨羊烊', '烂奇迹(不小心惹了上帝)'],
    ['陈粒《小半》“不敢回看，左顾右盼不自然的暗自喜欢”-【Hi-Res无损】', '陈粒', '小半'],
    ['【Hi-Res无损】胡彦斌-你要的全拿走「你要的全拿走 把回忆化成空」动态歌词', '胡彦斌', '你要的全拿走 把回忆化成空'],
    ['【中文字幕】精罗震怒歌——《伊斯坦布尔》', '', '伊斯坦布尔'],
    ['TVB版MV 楊千嬅-姊妹', '杨千嬅', '姊妹']
  ]) assert.equal(api.firstSongQuery({title, artist}).title, expected, title)
  // Legitimate quoted titles still work and actual artists in brackets are not removed wrongly.
  assert.deepEqual(api.firstSongQuery({title: '陈奕迅「十年」！经典重温'}), {title: '十年', artist: '陈奕迅'})
  assert.equal(api.firstSongQuery({title: '【王菲】《红豆》'}).title, '红豆')
  // Without artist metadata the dash orientation is ambiguous; the first query may try either side. When an artist is known, it resolves to the song name.
  assert.deepEqual(api.firstSongQuery({title: '【官方高清MV】周杰伦 - 稻香', artist: '周杰伦'}), {title: '稻香', artist: '周杰伦'})
  // Years and real edition labels survive.
  assert.equal(api.firstSongQuery({title: '雨 (Live (2024))'}).title, '雨 (Live (2024))')
  assert.deepEqual(api.firstSongQuery({title: '红豆LIVE-王菲', artist: '王菲'}), {title: '红豆LIVE', artist: '王菲'})
})
