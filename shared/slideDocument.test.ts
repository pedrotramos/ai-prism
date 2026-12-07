import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildSlideDocument, slideDocVersionOf, SLIDE_STAGE_W, SLIDE_STAGE_H } from './slideDocument.ts'
import { DECK_ASSET_FALLBACK_CSS } from './deckPlaceholders.ts'

// Frozen copies of the three builders as they were before T1 (HtmlSlideFrame
// buildSrcDoc, HtmlSlideEditor buildEditableSrcDoc, domToSlideOps exportSrcDoc).
// v1 must stay byte-identical to them so no existing deck changes look.
const W = 1280
const H = 720
function legacyView(sectionHtml: string, tokenStyle: string) {
  return `<!doctype html><html><head><meta charset="utf-8">
<style data-ds-tokens>${tokenStyle}</style>
<style>
  html,body{margin:0;padding:0;width:${W}px;height:${H}px;overflow:hidden;
    background:var(--background,#fff);font-family:var(--font-body,var(--font-sans,system-ui));}
  /* the slide fills the stage; the model's own section styles layer on top */
  section.slide,section{box-sizing:border-box;width:${W}px;height:${H}px;
    position:relative;overflow:hidden;}
  ${DECK_ASSET_FALLBACK_CSS}
</style>
</head><body>${sectionHtml || ''}</body></html>`
}
const RUNTIME = '<script>/*rt*/<\\/script>'
function legacyEdit(sectionHtml: string, tokenStyle: string) {
  return `<!doctype html><html><head><meta charset="utf-8">
<style data-ds-tokens>${tokenStyle}</style>
<style>
  html,body{margin:0;padding:0;width:${W}px;height:${H}px;overflow:hidden;
    background:var(--background,#fff);font-family:var(--font-body,var(--font-sans,system-ui));cursor:default;}
  section.slide,section{box-sizing:border-box;width:${W}px;height:${H}px;position:relative;overflow:hidden;}
  [contenteditable]{outline:none;cursor:text;}
  ${DECK_ASSET_FALLBACK_CSS}
</style>
</head><body>${sectionHtml || ''}${RUNTIME}</body></html>`
}
function legacyExport(sectionHtml: string, tokenStyle: string) {
  return `<!doctype html><html><head><meta charset="utf-8">
<style data-ds-tokens>${tokenStyle}</style>
<style>html,body{margin:0;padding:0;width:${W}px;height:${H}px;overflow:hidden;background:var(--background,#fff);font-family:var(--font-body,var(--font-sans,system-ui));}
section.slide,section{box-sizing:border-box;width:${W}px;height:${H}px;position:relative;overflow:hidden;}
${DECK_ASSET_FALLBACK_CSS}</style>
</head><body>${sectionHtml || ''}</body></html>`
}

const TOKENS = ':root{--primary:#0a5;--font-body:\'Inter\',system-ui;}'
const SAMPLES: string[] = [
  '',
  '<section class="slide"><h1>Título</h1></section>',
  '<section class="slide"><h1>Olá, mundo — ação</h1><p>Texto com <b>negrito</b> e "aspas" &amp; entidades</p></section>',
  '<section><div style="display:flex;gap:16px"><div>A</div><div>B</div></div></section>',
  '<section class="slide"><img data-ds-asset-id="logo" alt=""><h2>Logo</h2></section>',
  '<section class="slide"><figure data-prism-chart="c1"></figure></section>',
  '<section class="slide"><ul><li>um</li><li>dois</li><li>três</li></ul></section>',
  '<section class="slide" style="background:var(--primary);color:#fff"><h1>Cover</h1></section>',
  '<section class="slide"><table><tr><td>1</td><td>2</td></tr></table></section>',
  '<section class="slide"><svg viewBox="0 0 10 10"><rect width="10" height="10" fill="var(--primary)"/></svg></section>',
]

test('stage constants are the 1280x720 stage', () => {
  assert.equal(SLIDE_STAGE_W, 1280)
  assert.equal(SLIDE_STAGE_H, 720)
})

test('v1 view is byte-identical to the legacy buildSrcDoc for 10 sample slides', () => {
  assert.equal(SAMPLES.length, 10)
  for (const s of SAMPLES) {
    assert.equal(buildSlideDocument(s, TOKENS, { version: 1, mode: 'view' }), legacyView(s, TOKENS))
  }
  assert.equal(buildSlideDocument(null, '', { version: 1, mode: 'view' }), legacyView('', ''))
})

test('v1 edit is byte-identical to the legacy buildEditableSrcDoc (runtime at the end of body)', () => {
  for (const s of SAMPLES) {
    assert.equal(buildSlideDocument(s, TOKENS, { version: 1, mode: 'edit', bodyEnd: RUNTIME }), legacyEdit(s, TOKENS))
  }
})

test('v1 export is byte-identical to the legacy exportSrcDoc', () => {
  for (const s of SAMPLES) {
    assert.equal(buildSlideDocument(s, TOKENS, { version: 1, mode: 'export' }), legacyExport(s, TOKENS))
  }
})

test('every mode keeps the stage rules and the asset fallback, tokens first in head', () => {
  for (const mode of ['view', 'edit', 'export', 'live', 'check'] as const) {
    const d = buildSlideDocument(SAMPLES[1], TOKENS, { version: 1, mode })
    assert.ok(d.includes(`width:${W}px;height:${H}px;overflow:hidden`), mode)
    assert.ok(d.includes(DECK_ASSET_FALLBACK_CSS), mode)
    assert.ok(d.includes('<style data-ds-tokens>' + TOKENS), mode)
  }
})

test('check mode adds the CSP meta before the tokens; other modes never do', () => {
  const csp = "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'"
  const check = buildSlideDocument(SAMPLES[1], TOKENS, { version: 1, mode: 'check' })
  assert.ok(check.includes(`<meta http-equiv="Content-Security-Policy" content="${csp}">`))
  assert.ok(check.indexOf('Content-Security-Policy') < check.indexOf('data-ds-tokens'))
  for (const mode of ['view', 'edit', 'export', 'live'] as const) {
    assert.ok(!buildSlideDocument(SAMPLES[1], TOKENS, { version: 1, mode }).includes('Content-Security-Policy'), mode)
  }
})

test('slideDocVersionOf: absent or unknown is v1', () => {
  assert.equal(slideDocVersionOf(null), 1)
  assert.equal(slideDocVersionOf(undefined), 1)
  assert.equal(slideDocVersionOf({}), 1)
  assert.equal(slideDocVersionOf({ docVersion: 'x' }), 1)
  assert.equal(slideDocVersionOf({ docVersion: 2 }), 2)
  assert.equal(slideDocVersionOf({ docVersion: 1 }), 1)
})
