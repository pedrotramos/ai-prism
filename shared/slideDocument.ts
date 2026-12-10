// The single builder of the HTML document a slide renders in. Preview
// (HtmlSlideFrame), editor (HtmlSlideEditor) and the export frame
// (domToSlideOps) all call it, so the stage rules, the token style and the asset
// fallback live in one place. v1 is byte-identical to what each surface built
// before; later layers (DS stylesheet, v2) change only this file.
import { DECK_ASSET_FALLBACK_CSS, buildDeckAssetMap, resolveDeckAssets } from './deckPlaceholders.ts'
import { buildDeckTokenStyle, type FrameTemplate } from './deckTokenStyle.ts'
import { stripRemoteCustomProps, stripRemoteCustomPropsCss } from './cssCustomPropGuard.ts'

export const SLIDE_STAGE_W = 1280
export const SLIDE_STAGE_H = 720

// The token CSS (palette, brand colors, fonts) has ONE definition, shared with the server's artifact thumbnails.
export { buildDeckTokenStyle } from './deckTokenStyle.ts'
export type { FrameTemplate } from './deckTokenStyle.ts'

/** What the document reads of a DS template: the token slice, the asset map, and (v2) the DS stylesheet derived on the server (server/dsStylesheet.ts). */
export type SlideDocTemplate = FrameTemplate & NonNullable<Parameters<typeof buildDeckAssetMap>[0]> & { dsCss?: string | null; dsCssHash?: string | null }

export type SlideDocVersion = 1 | 2
export type SlideDocMode = 'view' | 'edit' | 'export' | 'live' | 'check'

export interface SlideDocOptions {
  version: SlideDocVersion
  mode: SlideDocMode
  /** Markup appended after the slide inside <body> (the editor's runtime script). */
  bodyEnd?: string
}

// `check` mode renders under a policy that blocks every network fetch, so a slide
// that only looks right because of a remote asset fails the check.
const CHECK_CSP = "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'"

// v2 `view`, `live` and `edit` documents say what a slide may fetch: images, fonts and media from data: only, no connection, no plugin, no <base>. The app's own CSP is
// report-only (server/middleware/security.ts) and blocks nothing, and a persisted deck is sanitized on the server but a slide shown while it is being built is not yet.
// No default-src: the slide runtime's scripts and the model's inline styles stay as they are. v1 documents are byte-identical to what they always were.
const VIEW_CSP = "img-src data:; font-src data:; media-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-src 'none'"

const PAGE_BG = 'background:var(--background,#fff);font-family:var(--font-body,var(--font-sans,system-ui));'
const SECTION_RULE = `section.slide,section{box-sizing:border-box;width:${SLIDE_STAGE_W}px;height:${SLIDE_STAGE_H}px;`

/** A deck's doc version from its meta; absent or unknown is 1 (old decks never change look). */
export function slideDocVersionOf(meta: { docVersion?: unknown } | null | undefined): SlideDocVersion {
  return meta?.docVersion === 2 ? 2 : 1
}

// v2 only. The DS layer already loses to the unlayered stage rules, but two paths still reach the stage: an animated value (CSS animations beat every normal
// declaration) and a DS `!important` (inside layers the order of importants is inverted: a LATER layer's important loses to an EARLIER one, and any layered
// important beats an unlayered one). So the guard is `!important`, in a layer declared BEFORE `ds`: nothing the DS writes, derived or raw, can move, resize,
// scale or animate the 1280x720 stage.
const STAGE_BOX = 'min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;margin:0!important;inset:auto!important;transform:none!important;translate:none!important;scale:none!important;rotate:none!important;zoom:1!important;animation:none!important;transition:none!important;'
const STAGE_GUARD = `@layer stage,ds;@layer stage{html,body{padding:0!important;margin:0!important;width:${SLIDE_STAGE_W}px!important;height:${SLIDE_STAGE_H}px!important;overflow:hidden!important;position:static!important;${STAGE_BOX}}section.slide,section{box-sizing:border-box!important;width:${SLIDE_STAGE_W}px!important;height:${SLIDE_STAGE_H}px!important;position:relative!important;overflow:hidden!important;${STAGE_BOX}}}`

/** True when the css is safe to embed in `@layer ds{…}` inside a <style>: balanced braces (strings and comments aside), no closing style tag, no HTML comment. */
function dsCssEmbeddable(css: string): boolean {
  if (/<\/style|<!--/i.test(css)) return false
  let depth = 0
  for (let i = 0; i < css.length; i++) {
    const c = css[i]!
    if (c === '"' || c === "'") {
      for (i++; i < css.length && css[i] !== c; i++) if (css[i] === '\\') i++
    } else if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      if (end < 0) return false
      i = end + 1
    } else if (c === '{') depth++
    else if (c === '}' && --depth < 0) return false
  }
  return depth === 0
}

/** The doc version of a deck object as the app holds it: the API spreads the row's meta onto the deck, a version's content nests it under `meta`. */
export function deckDocVersion(deck: object | null | undefined): SlideDocVersion {
  const d = deck as { docVersion?: unknown; meta?: { docVersion?: unknown } | null } | null | undefined
  return slideDocVersionOf(d?.docVersion !== undefined ? d : d?.meta)
}

function stageStyle(mode: SlideDocMode): string {
  const html = `html,body{margin:0;padding:0;width:${SLIDE_STAGE_W}px;height:${SLIDE_STAGE_H}px;overflow:hidden;`
  if (mode === 'export') {
    return `<style>${html}${PAGE_BG}}
${SECTION_RULE}position:relative;overflow:hidden;}
${DECK_ASSET_FALLBACK_CSS}</style>`
  }
  const edit = mode === 'edit'
  return `<style>
  ${html}
    ${PAGE_BG}${edit ? 'cursor:default;' : ''}}
${
  edit
    ? `  ${SECTION_RULE}position:relative;overflow:hidden;}
  [contenteditable]{outline:none;cursor:text;}`
    : `  /* the slide fills the stage; the model's own section styles layer on top */
  ${SECTION_RULE}
    position:relative;overflow:hidden;}`
}
  ${DECK_ASSET_FALLBACK_CSS}
</style>`
}

/**
 * Wrap one <section> into a full sandbox document at the fixed stage size. The
 * builder owns the template: it writes the DS token CSS at the top of <head> so
 * brand vars resolve, and resolves the slide's DS asset placeholders to the
 * template's art (edit mode keeps the symbolic marker so the editor can store the
 * id back). Chart placeholders are drawn by the caller first (client-only ECharts).
 */
export function buildSlideDocument(sectionHtml: string | null | undefined, template: SlideDocTemplate | null | undefined, opts: SlideDocOptions): string {
  // the token style's font payloads are data: URLs of any size and define no custom property: only its :root{…} tail is read
  const rawTokens = buildDeckTokenStyle(template)
  const rootAt = rawTokens.lastIndexOf(':root{')
  const tokenStyle = rootAt < 0 ? rawTokens : rawTokens.slice(0, rootAt) + stripRemoteCustomPropsCss(rawTokens.slice(rootAt))
  const check = opts.mode === 'check'
  // `data-ds-resolved` is ours alone: drop any the model wrote (any tag, any spelling of the
  // value) so only the resolver below can set it, and only on <img> it filled from the asset map.
  const input = check ? (sectionHtml || '').replace(/data-ds-resolved(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*))?/gi, '') : sectionHtml
  const body = stripRemoteCustomProps(resolveDeckAssets(input, buildDeckAssetMap(template), { keepMarker: opts.mode === 'edit' || check, resolvedMark: check }))
  // v2: the DS's own slide CSS, in a cascade layer BELOW the unlayered stage rules and the model's section styles
  const dsCss = opts.version === 2 && typeof template?.dsCss === 'string' && template.dsCss.trim() && dsCssEmbeddable(template.dsCss) ? stripRemoteCustomPropsCss(template.dsCss) : ''
  const dsLayer = dsCss ? `<style>${STAGE_GUARD}</style>\n<style data-ds-css${template?.dsCssHash ? `="${String(template.dsCssHash).replace(/[^\w-]/g, '')}"` : ''}>@layer ds{${dsCss}}</style>\n` : ''
  const policy = opts.mode === 'check' ? CHECK_CSP : opts.version === 2 && (opts.mode === 'view' || opts.mode === 'live' || opts.mode === 'edit') ? VIEW_CSP : ''
  const csp = policy ? `<meta http-equiv="Content-Security-Policy" content="${policy}">\n` : ''
  return `<!doctype html><html><head><meta charset="utf-8">
${csp}<style data-ds-tokens>${tokenStyle}</style>
${dsLayer}${stageStyle(opts.mode)}
</head><body>${body}${opts.bodyEnd || ''}</body></html>`
}
