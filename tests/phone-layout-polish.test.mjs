// Guard the native phone target layer against shrinking back to desktop hit areas.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import postcss from 'postcss'

const css = readFileSync('src/styles/mobile.css', 'utf8')
const root = postcss.parse(css)
const rules = []
root.walkRules(rule => {
  if (rule.parent?.type === 'atrule' && rule.parent.name === 'media') return
  rules.push({selector: rule.selector.trim(), selectors: rule.selectors.map(s => s.trim()), body: rule.nodes.filter(n => n.type === 'decl' && !n.prop.startsWith('--')).map(n => `${n.prop}:${n.value}`).join(';')})
})
const declarations = selector => rules.filter(r => r.selectors.includes(selector)).map(r => r.body)

test('the phone target layer only applies to the native mobile layout inside the shared application shell', () => {
  const targetLayer = css.slice(css.indexOf('/* ---- Phone touch targets ----'))
  assert.ok(targetLayer.length > 500, 'the explicit phone target layer is present')
  const targetRules = postcss.parse(targetLayer).nodes.filter(n => n.type === 'rule').map(n => n.selector.trim())
  assert.ok(targetRules.length >= 14)
  for (const selector of targetRules) {
    assert.match(selector, /^:root\[data-layout="mobile"\] \.app-shell[ :]/, `must not reach the desktop layout or car entry: ${selector}`)
    assert.doesNotMatch(selector, /data-layout="(desktop|large)"|large-screen|\.desktop-titlebar/)
  }
})

test('downloads actions and its category tabs expose 44px-high touch targets', () => {
  for (const selector of [':root[data-layout="mobile"] .app-shell .downloads-tab', ':root[data-layout="mobile"] .app-shell .downloads-tool', ':root[data-layout="mobile"] .app-shell .downloads-bulk button']) {
    assert.ok(declarations(selector).some(body => body.includes('min-height:44px')), selector)
  }
  const tabs = declarations(':root[data-layout="mobile"] .app-shell .downloads-tabs').join(';')
  assert.match(tabs, /flex-wrap:wrap/, 'large text and narrower phones can wrap tabs rather than overflow')
})

test('search clear, its history clear button, and the shell search entry have a finger-sized hit area', () => {
  const reset = declarations(':root[data-layout="mobile"] .app-shell .search-field .search-reset').join(';')
  for (const declaration of ['width:44px', 'height:44px', 'min-width:44px', 'min-height:44px']) assert.ok(reset.includes(declaration), declaration)
  const history = declarations(':root[data-layout="mobile"] .app-shell .search-suggestions header button').join(';')
  assert.match(history, /min-width:44px/)
  assert.match(history, /min-height:44px/)
  const entry = declarations(':root[data-layout="mobile"] .app-shell .topbar .mobile-search-entry').join(';')
  assert.match(entry, /min-width:44px/)
  assert.match(entry, /min-height:44px/)
})

test('theme buttons grow while the accent swatch keeps its visual size', () => {
  const theme = declarations(':root[data-layout="mobile"] .app-shell .settings-card .theme-options > button').join(';')
  assert.match(theme, /min-height:44px/)
  const swatch = declarations(':root[data-layout="mobile"] .app-shell .settings-card .accent-swatch').join(';')
  assert.equal(swatch, 'position:relative', 'the visible swatch itself must not change dimensions')
  assert.doesNotMatch(swatch, /(?:^|;)(width|height|padding|border):/, 'the visual chip stays 26px')
  const hitArea = declarations(':root[data-layout="mobile"] .app-shell .settings-card .accent-swatch::after').join(';')
  assert.match(hitArea, /position:absolute/)
  for (const side of ['top', 'right', 'bottom', 'left']) assert.match(hitArea, new RegExp(`${side}:-9px`), '26px chip plus 9px on both sides gives a 44px finger target')
})

test('the playback key only grows its hitbox when the phone dock is in its two-key layout', () => {
  const selector = ':root[data-layout="mobile"] .app-shell:not(.queue-visible) .player-dock .dock-controls > .play-toggle'
  assert.equal(declarations(selector).join(';'), 'position:relative', 'queue-open and tablet dock geometry must be left alone')
  const overlay = declarations(`${selector}::after`).join(';')
  for (const side of ['top', 'right', 'bottom', 'left']) assert.match(overlay, new RegExp(`${side}:-1px`), '42px circle plus 1px per side gives a 44px target')
})
