import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import postcss from 'postcss'

const read = file => readFileSync(file, 'utf8')
const app = read('src/large-screen/LargeScreenApp.tsx')
const css = read('src/large-screen/large-screen.css')
const root = postcss.parse(css)
const compact = css.replace(/\s+/g, ' ')

/** Top-level (unconditional) declarations for one exact selector. Responsive
 * overrides are asserted explicitly against the stylesheet text instead, so a
 * later media-query value never masquerades as the base value. */
function declarations(selector) {
  const values = new Map()
  const scopes = []
  root.nodes.forEach(rule => {
    if (rule.type !== 'rule' || !rule.selectors.includes(selector)) return
    for (const decl of rule.nodes) {
      if (decl.type !== 'decl') continue
      values.set(decl.prop, decl.value)
      scopes.push(`${decl.prop} ${decl.value}`)
    }
  })
  return {values, scopes}
}

const homeTopbarGate = app.match(/\{route\.kind !== 'player' && route\.kind !== 'search' && route\.kind !== 'home' && !extensionsDetail && \(\s*<div className="large-topbar">/)
const resume = app.slice(app.indexOf('function ResumeCard('), app.indexOf('function LargeQueue('))

test('car home omits the topbar while account/sync and back stay discoverable elsewhere', () => {
  assert.ok(homeTopbarGate, 'the topbar is gated off on the home route')
  assert.match(app, /\{route\.kind !== 'player' && route\.kind !== 'search' && route\.kind !== 'home' && !extensionsDetail && \(\s*<div className="large-topbar">\s*<button className="large-icon" aria-label="返回上一页" disabled=\{!history\.current\.length\} onClick=\{\(\) => back\(\)\}/)
  assert.match(app, /className=\{attention \? 'large-sync attention' : 'large-sync'\} onClick=\{\(\) => navigate\(\{kind: 'settings'\}\)\}/)
  // The always-visible rail keeps the settings/account entry and its sync attention badge.
  assert.match(app, /\{kind: 'settings', title: '设置', Icon: Settings\}/)
  const rail = app.slice(app.indexOf('<div className="large-nav-items">'), app.indexOf('<small className="large-version">'))
  assert.match(rail, /\{kind === 'settings' && attention && <AlertCircle className="large-attention" aria-hidden="true" \/>\}/)
  // Search, embedded plugin pages and extension detail headers own their back path.
  assert.match(app, /route\.kind === 'search' && <LargeSearch kind=\{searchKind\} setKind=\{setSearchKind\} query=\{query\} setQuery=\{setQuery\} navigate=\{navigate\} onBack=\{back\} \/>/)
  assert.match(app, /data-focus="extension-page-back" aria-label="返回上一页" onClick=\{back\}/)
  assert.match(app, /if \(route\.kind === 'search' && query\) \{\s*setQuery\(''\)\s*setSearchKind\('song'\)\s*return true\s*\}/)
  // Browser/remote back still falls back to home and returns false there.
  assert.match(app, /else if \(route\.kind !== 'home'\) \{\s*initialFocus\.current = true\s*setRoute\(\{kind: 'home'\}\)\s*\} else return false/)
  // First paint still focuses the rail home entry; home is not inside the removed row.
  assert.match(app, /document\.querySelector<HTMLElement>\('\[data-focus="nav-home"\]'\)\?\.focus\(\)/)
})

test('rail keeps all five entries with touch-sized targets and focus rings', () => {
  assert.match(app, /<nav className="large-nav" aria-label="主导航">/)
  for (const kind of ['home', 'library', 'search', 'offline', 'settings']) {
    assert.ok(app.includes('data-focus={`nav-${kind}`}'), `rail keeps data-focus nav-${kind}`)
  }
  // Base rail target is 62px; responsive rules only tighten or grow it explicitly.
  assert.equal(declarations('[data-layout="large"] .large-nav-items>button').values.get('min-height'), '62px')
  assert.match(compact, /@media\(min-width:1800px\) \{ \.large-shell \{[^@]*?\.large-nav-items>button \{ font-size:var\(--text-rem-1-2\);min-height:76px!important; \}/)
  assert.match(compact, /@media\(max-height:650px\) \{ [^@]*\.large-nav-items>button \{ min-height:54px!important; \}/)
  // Narrow rail: 14px vertical padding around a --text-rem-1 (>=16px) line box stays above the 44px touch floor.
  assert.match(compact, /@media\(max-width:1100px\) \{ \.large-shell \{[^@]*?\.large-nav-items>button \{ gap:10px!important;padding:14px 10px!important; \}/)
  assert.equal(declarations(':root[data-layout="large"]').values.get('--large-target'), 'calc(54px * var(--large-scale))')
  assert.equal(declarations('.large-home .large-resume>button').values.get('min-height'), '48px')
  assert.equal(declarations('[data-layout="large"] .large-home .large-home-shortcuts>button').values.get('min-height'), '52px')
  assert.equal(declarations('.large-home .large-section-heading button').values.get('min-height'), '44px')
  assert.match(css, /\[data-layout="large"\] :is\(button,input,summary,a\):focus-visible \{ outline:3px solid var\(--cyan\);outline-offset:3px;/)
  // Compact-height rail still leaves the global 54px target intact above.
  assert.match(app, /data-focus="resume"[\s\S]{0,60}data-primary-focus/)
})

test('resume is one compact horizontal row whose copy column flexes and ellipsizes', () => {
  const card = declarations('.large-home .large-resume').values
  assert.equal(card.get('display'), 'grid')
  assert.equal(card.get('grid-template-columns'), 'auto minmax(0,1fr) auto')
  assert.equal(card.get('grid-template-rows'), 'auto')
  assert.equal(card.get('height'), 'auto')
  assert.ok(parseFloat(card.get('min-height')) <= 120)
  const copy = declarations('.large-home .large-resume>.large-resume-copy').values
  assert.equal(copy.get('grid-column'), '2')
  assert.equal(copy.get('grid-row'), '1')
  assert.equal(copy.get('min-width'), '0')
  assert.equal(copy.get('overflow'), 'hidden')
  const action = declarations('.large-home .large-resume>button').values
  assert.equal(action.get('grid-column'), '3')
  assert.equal(action.get('grid-row'), '1')
  assert.equal(action.get('justify-self'), 'end')
  assert.equal(action.get('flex'), 'none')
  assert.equal(action.get('min-width'), '0')
  assert.equal(action.get('white-space'), undefined)
  for (const selector of ['.large-home .large-resume small', '.large-home .large-resume h2', '.large-home .large-resume p']) {
    const line = declarations(selector).values
    assert.match(line.get('font-size'), /^var\(--text-[\w-]+\)$/, `${selector} uses a --text token`)
    assert.equal(line.get('white-space'), 'nowrap', `${selector} stays on one line`)
    assert.equal(line.get('overflow'), 'hidden', `${selector} clips instead of pushing the row`)
    assert.equal(line.get('text-overflow'), 'ellipsis', `${selector} shows an ellipsis`)
  }
  assert.equal(declarations('.large-home .large-resume h2').values.get('display'), 'block')
  // The only grid/height declarations for the card are the single-row ones above.
  const rows = []
  root.walkRules(rule => {
    // Top-level (desktop/large base) declarations only; responsive overrides are asserted explicitly below.
    if (!rule.selectors.includes('.large-home .large-resume') || rule.parent.type !== 'root') return
    for (const decl of rule.nodes) if (decl.type === 'decl' && ['grid-template-rows', 'height'].includes(decl.prop)) rows.push(`${decl.prop}:${decl.value}`)
  })
  assert.deepEqual(rows.slice().sort(), ['grid-template-rows:auto', 'height:auto'])
  assert.ok(rows.every(row => row === 'height:auto' || row === 'grid-template-rows:auto'), 'no later fixed-height or multi-row override exists')
  assert.doesNotMatch(css, /grid-template-columns:86px 1fr; grid-template-rows:auto auto/)
  assert.doesNotMatch(css, /\.large-home \.large-resume>button \{[^}]*grid-row:2/)
  // Tighter car breakpoints keep the horizontal row, only shrinking sizes and gaps.
  assert.match(compact, /@media\(max-width:1100px\) \{ \.large-home-top \{ gap:14px; \} \.large-home \.large-resume \{ column-gap:14px;min-height:104px;padding:13px 14px; \}/)
  assert.match(compact, /@media\(max-height:560px\) \{ [^@]*\.large-home \.large-resume \{ min-height:100px;padding:11px 16px; \}/)
})

test('shortcuts are calm stacked tiles beside the card and never grow into the copy track', () => {
  const top = declarations('.large-home-top').values
  assert.equal(top.get('grid-template-columns'), 'minmax(0,1fr) auto')
  // Base 16px gap, tightened to 14px only on the narrow rail breakpoint.
  assert.equal(top.get('gap'), '16px')
  assert.match(compact, /@media\(max-width:1100px\) \{ \.large-home-top \{ gap:14px; \}/)
  const list = declarations('.large-home .large-home-shortcuts').values
  assert.equal(list.get('display'), 'grid')
  assert.equal(list.get('grid-auto-rows'), '1fr')
  assert.equal(list.get('gap'), '10px')
  assert.equal(list.get('grid-template-columns'), undefined)
  // Effective values at a short landscape viewport: spacing tightens, stacking stays.
  assert.match(compact, /\.large-home \.large-home-shortcuts \{ display:grid;grid-auto-rows:1fr;gap:10px;min-width:0; \}/)
  assert.match(compact, /@media\(max-height:560px\) \{ [^@]*\.large-home \.large-home-shortcuts \{ gap:8px; \}[^@]*\[data-layout="large"\] \.large-home \.large-home-shortcuts>button \{ min-height:46px;padding:8px 16px; \}/)
  const tile = declarations('[data-layout="large"] .large-home .large-home-shortcuts>button').values
  assert.equal(tile.get('min-height'), '52px')
  assert.equal(tile.get('padding'), '10px 16px')
  assert.equal(tile.get('display'), 'inline-grid')
  assert.equal(tile.get('grid-template-columns'), '24px auto')
  assert.equal(tile.get('column-gap'), '12px')
  assert.equal(tile.get('min-width'), '212px')
  assert.equal(tile.get('flex-direction'), undefined)
  assert.match(compact, /\[data-layout="large"\] \.large-home \.large-home-shortcuts>button \{ display:inline-grid;grid-template-columns:24px auto;align-items:center;justify-content:flex-start;column-gap:12px;min-width:212px;min-height:52px;padding:10px 16px;border:1px solid var\(--line\);border-radius:16px;text-align:left;background:var\(--panel\);color:var\(--ink\); \}/)
  const icon = declarations('[data-layout="large"] .large-home .large-home-shortcuts>button>svg').values
  assert.equal(icon.get('width'), '24px')
  assert.equal(icon.get('height'), '24px')
  assert.equal(declarations('.large-home-shortcuts strong').values.get('font-size'), 'var(--text-16)')
})

test('resume markup exposes copy wrapper, action label, empty/current states and keeps its behavior', () => {
  assert.match(resume, /<section className=\{current \? 'large-resume large-surface' : 'large-resume large-resume-empty large-surface'\} data-resume-state=\{current \? 'current' : 'empty'\}>/)
  assert.match(resume, /<Artwork variant="thumbnail" adaptAspect src=\{current\?\.coverUrl\} \/>/)
  assert.match(resume, /<div className="large-resume-copy">\s*<small className="large-resume-kicker">/)
  assert.match(resume, /<h2 title=\{current\?\.displayTitle \|\| current\?\.title \|\| undefined\}>/)
  assert.match(resume, /<button\s+className="large-primary large-resume-action"\s+data-focus="resume"\s+data-primary-focus/)
  assert.match(resume, /<Play fill="currentColor" \/>\s*<span>\{current \? \(status === 'playing' \? '正在播放' : '继续播放'\) : '寻找音乐'\}<\/span>/)
  assert.match(resume, /if \(current\) \{\s*navigate\(\{kind: 'player'\}\)\s*if \(status !== 'playing' && status !== 'buffering' && status !== 'resolving'\) void usePlayerStore\.getState\(\)\.toggle\(\)\s*\} else navigate\(\{kind: 'search'\}\)/)
  // The card is still the primary-focus region the D-pad logic knows about.
  assert.match(read('src/large-screen/focus.ts'), /regionSelector = '[^']*\.large-resume[^']*\.large-home-shortcuts/)
})
