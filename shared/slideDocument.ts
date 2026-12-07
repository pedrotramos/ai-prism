// The single builder of the HTML document a slide renders in. Preview
// (HtmlSlideFrame), editor (HtmlSlideEditor) and the export frame
// (domToSlideOps) all call it, so the stage rules, the token style and the asset
// fallback live in one place. v1 is byte-identical to what each surface built
// before; later layers (DS stylesheet, v2) change only this file.
import { DECK_ASSET_FALLBACK_CSS } from './deckPlaceholders.ts'

export const SLIDE_STAGE_W = 1280
export const SLIDE_STAGE_H = 720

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

const PAGE_BG = 'background:var(--background,#fff);font-family:var(--font-body,var(--font-sans,system-ui));'
const SECTION_RULE = `section.slide,section{box-sizing:border-box;width:${SLIDE_STAGE_W}px;height:${SLIDE_STAGE_H}px;`

/** A deck's doc version from its meta; absent or unknown is 1 (old decks never change look). */
export function slideDocVersionOf(meta: { docVersion?: unknown } | null | undefined): SlideDocVersion {
  return meta?.docVersion === 2 ? 2 : 1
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
 * Wrap one <section> into a full sandbox document at the fixed stage size, with
 * the token style at the top of <head> so brand vars resolve. `tokenStyle` is the
 * DS token CSS (buildDeckTokenStyle); asset/chart resolution stays with the caller.
 */
export function buildSlideDocument(sectionHtml: string | null | undefined, tokenStyle: string, opts: SlideDocOptions): string {
  const csp = opts.mode === 'check' ? `<meta http-equiv="Content-Security-Policy" content="${CHECK_CSP}">\n` : ''
  return `<!doctype html><html><head><meta charset="utf-8">
${csp}<style data-ds-tokens>${tokenStyle}</style>
${stageStyle(opts.mode)}
</head><body>${sectionHtml || ''}${opts.bodyEnd || ''}</body></html>`
}
