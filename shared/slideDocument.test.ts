import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { buildSlideDocument, buildDeckTokenStyle, slideDocVersionOf, SLIDE_STAGE_W, SLIDE_STAGE_H } from './slideDocument.ts'
import { DECK_ASSET_FALLBACK_CSS, buildDeckAssetMap, resolveDeckAssets } from './deckPlaceholders.ts'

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

const TEMPLATE = {
  primaryColor: '#0a5',
  secondaryColor: '#123456',
  backgroundColor: '#f4f1ea',
  headingFont: "Fira 'Sans'",
  palette: [{ varName: '--brand-ink', value: '#101820' }, { varName: '--ignored', value: 7 }],
  fontAssets: [{ family: 'Fira Sans', dataUrl: 'data:font/woff2;base64,AAAA', weight: 600 }, { family: 'NoData' }],
  iconAssets: [{ id: 'logo', dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' }],
}
// frozen: what buildDeckTokenStyle (HtmlSlideFrame) produced for this template before T1
const TOKENS =
  "@font-face{font-family:'Fira Sans';font-weight:600;font-style:normal;font-display:swap;src:url(data:font/woff2;base64,AAAA);}" +
  ":root{--brand-ink:#101820;--primary:#0a5;--secondary:#123456;--background:#f4f1ea;" +
  "--font-sans:'Fira Sans',system-ui,-apple-system,sans-serif;--font-heading:'Fira Sans',system-ui,-apple-system,sans-serif;" +
  "--font-body:'Fira Sans',system-ui,-apple-system,sans-serif;" +
  "--shadow-sm:0 1px 2px rgba(27,49,57,.06),0 1px 3px rgba(27,49,57,.08);" +
  "--shadow-md:0 2px 6px rgba(27,49,57,.08),0 8px 20px rgba(27,49,57,.08);" +
  "--shadow-lg:0 8px 24px rgba(27,49,57,.10),0 24px 48px rgba(27,49,57,.10);}"
const MAP = buildDeckAssetMap(TEMPLATE)
const R = (s: string, keepMarker = false) => resolveDeckAssets(s, MAP, { keepMarker })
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

test('buildDeckTokenStyle is unchanged by the move into shared', () => {
  assert.equal(buildDeckTokenStyle(TEMPLATE), TOKENS)
  assert.equal(buildDeckTokenStyle(null), '')
})

test('stage constants are the 1280x720 stage', () => {
  assert.equal(SLIDE_STAGE_W, 1280)
  assert.equal(SLIDE_STAGE_H, 720)
})

test('v1 view is byte-identical to the legacy buildSrcDoc for 10 sample slides', () => {
  assert.equal(SAMPLES.length, 10)
  for (const s of SAMPLES) {
    assert.equal(buildSlideDocument(s, TEMPLATE, { version: 1, mode: 'view' }), legacyView(R(s), TOKENS))
  }
  assert.equal(buildSlideDocument(null, null, { version: 1, mode: 'view' }), legacyView('', ''))
})

test('v1 edit is byte-identical to the legacy buildEditableSrcDoc (runtime at the end of body)', () => {
  for (const s of SAMPLES) {
    assert.equal(buildSlideDocument(s, TEMPLATE, { version: 1, mode: 'edit', bodyEnd: RUNTIME }), legacyEdit(R(s, true), TOKENS))
  }
})

test('v1 export is byte-identical to the legacy exportSrcDoc', () => {
  for (const s of SAMPLES) {
    assert.equal(buildSlideDocument(s, TEMPLATE, { version: 1, mode: 'export' }), legacyExport(R(s), TOKENS))
  }
})

test('every mode keeps the stage rules and the asset fallback, tokens first in head', () => {
  for (const mode of ['view', 'edit', 'export', 'live', 'check'] as const) {
    const d = buildSlideDocument(SAMPLES[1], TEMPLATE, { version: 1, mode })
    assert.ok(d.includes(`width:${W}px;height:${H}px;overflow:hidden`), mode)
    assert.ok(d.includes(DECK_ASSET_FALLBACK_CSS), mode)
    assert.ok(d.includes('<style data-ds-tokens>' + TOKENS), mode)
  }
})

test('assets resolve inside the builder: edit and check keep the symbolic marker, the other modes drop it', () => {
  const html = '<section><img data-ds-asset-id="logo" alt=""><img data-ds-asset-id="nope" alt=""></section>'
  const view = buildSlideDocument(html, TEMPLATE, { version: 1, mode: 'view' })
  assert.ok(view.includes('src="data:image/svg+xml;base64,PHN2Zy8+"'))
  assert.ok(!view.includes('data-ds-asset-id="logo"'))
  assert.ok(view.includes('data-ds-missing'))
  const edit = buildSlideDocument(html, TEMPLATE, { version: 1, mode: 'edit' })
  assert.ok(edit.includes('data-ds-asset-id="logo"'))
  assert.ok(edit.includes('src="data:image/svg+xml;base64,PHN2Zy8+"'))
})

test('check mode keeps the asset marker (the checker treats a resolved DS asset as artwork) and the resolved src', () => {
  const c = buildSlideDocument('<section><img data-ds-asset-id="logo" alt=""></section>', TEMPLATE, { version: 1, mode: 'check' })
  assert.ok(c.includes('data-ds-asset-id="logo"') && c.includes('src="data:image/svg+xml;base64,PHN2Zy8+"'))
})

test('check mode stamps data-ds-resolved only on resolved <img>, and strips a model-written one', () => {
  const c = buildSlideDocument('<section><img data-ds-asset-id="logo" alt=""><img data-ds-asset-id="nope" alt=""><svg data-ds-resolved="1" data-ds-asset-id="logo" src="x"></svg><p DATA-DS-RESOLVED>t</p><img data-ds-resolved=1 src="data:x"></section>', TEMPLATE, { version: 1, mode: 'check' })
  assert.equal((c.match(/data-ds-resolved/gi) || []).length, 1)
  assert.match(c, /<img [^>]*data-ds-asset-id="logo"[^>]*data-ds-resolved="1"/)
  const view = buildSlideDocument('<section><img data-ds-asset-id="logo" alt=""></section>', TEMPLATE, { version: 1, mode: 'view' })
  assert.ok(!view.includes('data-ds-resolved'))
})

test('a null template renders tokenless, like a deck with no design system', () => {
  const d = buildSlideDocument(SAMPLES[1], null, { version: 1, mode: 'view' })
  assert.ok(d.includes('<style data-ds-tokens></style>'))
})

test('check mode adds the CSP meta before the tokens; other modes never do', () => {
  const csp = "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'"
  const check = buildSlideDocument(SAMPLES[1], TEMPLATE, { version: 1, mode: 'check' })
  assert.ok(check.includes(`<meta http-equiv="Content-Security-Policy" content="${csp}">`))
  assert.ok(check.indexOf('Content-Security-Policy') < check.indexOf('data-ds-tokens'))
  for (const mode of ['view', 'edit', 'export', 'live'] as const) {
    assert.ok(!buildSlideDocument(SAMPLES[1], TEMPLATE, { version: 1, mode }).includes('Content-Security-Policy'), mode)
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

// ── S3 (QA r1 B1): the review render of a DS with no logo ─────────────────────
const NO_LOGO_DS = { backgroundColor: '#F1ECE1', logoMarks: [] }
const LOGO_SLIDE = '<section style="background:#F1ECE1"><h1>T</h1><img data-ds-logo alt=""><img data-ds-asset-id="nope" alt=""></section>'

test('check mode: a logo-less DS emits no <img> for data-ds-logo, so the review has no broken_asset for it', () => {
  const doc = buildSlideDocument(LOGO_SLIDE, NO_LOGO_DS, { version: 2, mode: 'check' })
  assert.doesNotMatch(doc, /data-ds-logo/)
})

test('check mode: an unresolved NON-logo asset still reports (kept id + missing mark)', () => {
  const doc = buildSlideDocument(LOGO_SLIDE, NO_LOGO_DS, { version: 2, mode: 'check' })
  assert.match(doc, /<img[^>]*data-ds-asset-id="nope"[^>]*data-ds-missing="1"/)
})

test('edit mode: a logo-less DS keeps the symbolic logo marker for the save round trip', () => {
  assert.match(buildSlideDocument(LOGO_SLIDE, NO_LOGO_DS, { version: 2, mode: 'edit' }), /<img[^>]*data-ds-logo/)
})

describe("r4CssEntityAudit", () => {
  test('D121 RED: HTML named references cannot hide a remote custom property in a style attribute', () => {
    const section = '<section style="--remote:url&lpar;https&colon;//example.invalid/pixel&rpar;;background-image:var&lpar;--remote&rpar;"></section>'
    const rendered = buildSlideDocument(section, null, { version: 1, mode: 'view' })
    assert.doesNotMatch(rendered, /example\.invalid/)
  })
})

describe("r5CssMarkerCollisionAudit", () => {
  test('D122 RED: attacker-supplied marker text cannot create a declaration after filtering', () => {
    const marker = '\u00010\u0001'
    const section = `<section style="--seed:url(https://seed.invalid/pixel);color:red&bogus;${marker}--payload:url(https://payload.invalid/pixel);background-image:var(--payload)"></section>`
    const document = buildSlideDocument(section, null, { version: 1, mode: 'view' })
    const style = document.match(/<section style="([^"]*)"/)?.[1] ?? ''
    assert.doesNotMatch(style, /;--payload:/)
  })
})
