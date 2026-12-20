import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {build} from 'esbuild'
import {createRequire} from 'node:module'

const require = createRequire(import.meta.url)
const source = file => readFileSync(file, 'utf8')

// Compile the real menu component for Node with a minimal React classic runtime.
// It lets us assert what a click sends and what the visible status says without
// starting a desktop window.
const built = await build({
  entryPoints: ['src/features/player/TrayMenu.tsx'],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  jsx: 'transform',
  jsxFactory: 'h',
  jsxFragment: 'F',
  loader: {'.css': 'empty'},
  plugins: [
    {
      name: 'tray-menu-test-runtime',
      setup(b) {
        b.onResolve({filter: /^react$/}, () => ({path: 'react', namespace: 'tray-test'}))
        b.onResolve({filter: /^react\/jsx-runtime$/}, () => ({path: 'jsx', namespace: 'tray-test'}))
        b.onResolve({filter: /shared\/icons$/}, () => ({path: 'icons', namespace: 'tray-test'}))
        b.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'invoke', namespace: 'tray-test'}))
        b.onLoad({filter: /.*/, namespace: 'tray-test'}, ({path}) => ({
          contents:
            path === 'react'
              ? `const h=(type,props,...children)=>typeof type==='function'?null:{type,props:{...props,children}}; export default {createElement:h,Fragment:'fragment'}; export {h as createElement}; export const Fragment='fragment'; export const forwardRef=(render)=>render; export const useSyncExternalStore=(get)=>get();`
              : path === 'jsx'
                ? `export const jsx=(type,props)=>({type,props}); export const jsxs=jsx; export const Fragment='fragment';`
              : path === 'icons'
                ? ['ArrowUpRight', 'ChevronRight', 'Pause', 'Play', 'Power', 'Repeat2', 'Settings', 'SkipBack', 'SkipForward', 'Sparkles', 'Volume2'].map(name => `export const ${name}='${name}'`).join(';')
                : `export const invoke=()=>Promise.resolve()`
        }))
      }
    }
  ]
})
const m = {exports: {}}
new Function('require', 'module', 'exports', built.outputFiles[0].text)(require, m, m.exports)
const {TrayMenu} = m.exports
function find(node, predicate) {
  if (!node || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of Array.isArray(node.props?.children) ? node.props.children.flat(Infinity) : [node.props?.children]) {
    const found = find(child, predicate)
    if (found) return found
  }
}
const text = node => (typeof node === 'string' ? node : node && typeof node === 'object' ? [node.props?.children].flat(Infinity).map(text).join('') : '')
function renderMenu(patch = {}) {
  const sent = []
  const props = {
    root: {current: null},
    nowPlaying: null,
    onSeek() {},
    onTransport() {},
    onOpenApp() {},
    volume: 0.7,
    onVolume() {},
    playbackMode: 'order',
    onPlaybackMode() {},
    floatingLyrics: false,
    floatingBusy: false,
    onFloatingLyrics: () => sent.push('floating'),
    send: action => sent.push(action),
    ...patch
  }
  const root = TrayMenu(props)
  return {root, sent}
}

test('desktop-lyrics row reports the real parent state, disables during a real transition, and remains present for repeated toggles', () => {
  for (const [floatingLyrics, floatingBusy, label] of [
    [false, false, '已关'],
    [true, false, '已开'],
    [false, true, '正在切换…'],
    [true, true, '正在切换…']
  ]) {
    const {root, sent} = renderMenu({floatingLyrics, floatingBusy})
    const row = find(root, node => node.type === 'button' && text(node).includes('桌面歌词'))
    assert.ok(row, 'the desktop-lyrics row is still in the open menu')
    assert.equal(text(find(row, node => node.props?.className === 'tray-menu-state')), label)
    assert.equal(row.props['aria-pressed'], floatingLyrics)
    assert.equal(row.props.disabled, floatingBusy)
    if (!floatingBusy) {
      row.props.onClick()
      assert.deepEqual(sent, ['floating'])
    }
  }
})

test('settings sends the native settings action and is wired through Rust to show and navigate the main window', () => {
  const {root, sent} = renderMenu()
  const row = find(root, node => node.type === 'button' && text(node).trim() === '设置')
  assert.ok(row)
  row.props.onClick()
  assert.deepEqual(sent, [{action: 'settings'}])
  const rust = source('src-tauri/src/tray_player.rs')
  assert.match(rust, /PlaybackMode,\s*Settings,/)
  assert.match(rust, /Action::Settings => \{[\s\S]*?show_main_window\(app\);[\s\S]*?hide_panel\(app\);[\s\S]*?emit_to_main\(app, "tray-open-settings", \(\)\);/)
  const app = source('src/app/App.tsx').replace(/\r\n/g, '\n')
  assert.match(app, /listen\('tray-open-settings', \(\) => \{[\s\S]*?resetCollection\(\)[\s\S]*?setActiveNav\('我的'\)[\s\S]*?setSettingsJump\(value => value \+ 1\)/)
  assert.match(app, /<MyView settingsJump=\{settingsJump\}/)
  const view = source('src/features/settings/SettingsView.tsx')
  assert.match(view, /element\.scrollIntoView\?\.\(\{block: 'start'\}\)/)
  assert.match(view, /settingsJump = 0/)
})

test('the floating window keeps normal Tauri hide/show semantics; own-window foreground does not dismiss the tray, real outside focus does', () => {
  const floating = source('src-tauri/src/floating_lyrics.rs')
  // Calling raw Win32 ShowWindow bypassed Tauri's window-state tracking: after
  // switching off, the floating window stayed painted. Keep native show/hide.
  assert.doesNotMatch(floating, /ShowWindow|SW_SHOWNOACTIVATE|reveal_floating_window/)
  assert.equal((floating.match(/floating\.show\(\)\.map_err/g) ?? []).length, 1)
  assert.match(floating, /opening\.show\(\)\.map_err/)
  assert.match(floating, /floating\.hide\(\)\.map_err/)
  const tray = source('src-tauri/src/tray_player.rs')
  const watcher = tray.slice(tray.indexOf('fn watch_outside_clicks(app: &AppHandle)'))
  assert.match(watcher, /if foreground\.0 != ours\.0 \{[\s\S]*?if !is_own_floating_window\(&app, foreground\) \{\s*PANEL_DISMISSED\.store\(true, Ordering::SeqCst\);\s*let _ = panel\.hide\(\);\s*\} else \{\s*keep_panel_foreground\(&panel\);\s*\}/)
  // Explicit Settings/Show dismisses invalidate the watcher before hiding so
  // it cannot restore a now-hidden popup on Windows' delayed foreground report.
  const hidePanel = tray.slice(tray.indexOf('fn hide_panel(app: &AppHandle)'), tray.indexOf('fn emit_to_main'))
  assert.match(hidePanel, /#\[cfg\(target_os = "windows"\)\]\s*PANEL_DISMISSED\.store\(true, (?:std::sync::atomic::)?Ordering::SeqCst\);\s*if let Some\(panel\) = app\.get_webview_window\(LABEL\)/)
  assert.match(watcher, /if PANEL_DISMISSED\.swap\(false, Ordering::SeqCst\) \{\s*let _ = panel\.hide\(\);\s*continue;\s*\}/)
  assert.match(tray, /PANEL_DISMISSED\.store\(false, (?:std::sync::atomic::)?Ordering::SeqCst\);\s*panel\.show\(\)\?;/)
  assert.match(tray, /fn is_own_floating_window[\s\S]*?"floating-lyrics"[\s\S]*?"floating-lyrics-unlock"/)
  assert.match(tray, /fn keep_panel_foreground[\s\S]*?SetForegroundWindow\(\s*windows::Win32::Foundation::HWND\(handle\.0\)/)
  // On Windows immediate focus-loss hiding is removed; the watcher distinguishes
  // our own auxiliary window and restores the open panel to foreground. Other
  // platforms retain their normal focus-loss behavior.
  const handler = tray.slice(tray.indexOf('window.on_window_event(move |event|'))
  const focusedArm = handler.slice(0, handler.indexOf('CloseRequested'))
  assert.match(focusedArm, /cfg\(not\(target_os = "windows"\)\)\]\s*let _ = handle\.hide\(\);/)
  assert.doesNotMatch(focusedArm.replace(/cfg\(not\(target_os = "windows"\)\)\]\s*let _ = handle\.hide\(\);/, ''), /handle\.hide\(\)/)
})

test('tray snapshot gets real enabled/busy booleans immediately from the shared store and old snapshots default safely', () => {
  const media = source('src/features/player/mediaSession.ts')
  assert.match(media, /floatingLyrics: useFloatingLyrics\.getState\(\)\.enabled/)
  assert.match(media, /floatingBusy: useFloatingLyrics\.getState\(\)\.busy/)
  assert.match(media, /const unsubscribeFloating = useFloatingLyrics\.subscribe/)
  assert.match(media, /unsubscribeFloating\(\)/)
  const panel = source('src/features/player/TrayPlayer.tsx')
  assert.doesNotMatch(panel, /useState\(false\)/)
  assert.match(panel, /const floatingLyrics = snapshot\?\.floatingLyrics \?\? false/)
  assert.match(panel, /floatingBusy=\{floatingBusy\}/)
  assert.doesNotMatch(panel, /setFloatingLyrics/)
  const rust = source('src-tauri/src/tray_player.rs')
  assert.match(rust, /#\[serde\(default\)\]\s*pub floating_lyrics: bool,/)
  assert.match(rust, /#\[serde\(default\)\]\s*pub floating_busy: bool,/)
})
