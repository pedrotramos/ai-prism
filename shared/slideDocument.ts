// The single builder of the HTML document a slide renders in. Preview
// (HtmlSlideFrame), editor (HtmlSlideEditor) and the export frame
// (domToSlideOps) all call it, so the stage rules, the token style and the asset
// fallback live in one place. v1 is byte-identical to what each surface built
// before; later layers (DS stylesheet, v2) change only this file.
import { DECK_ASSET_FALLBACK_CSS, buildDeckAssetMap, resolveDeckAssets } from './deckPlaceholders.ts'

export const SLIDE_STAGE_W = 1280
export const SLIDE_STAGE_H = 720

// The slice of a persisted DS template the document reads: token CSS (palette, brand colors, fonts) plus the asset map.
export interface FrameTemplate {
  fontAssets?: Array<{ family?: string; dataUrl?: string; weight?: string | number; style?: string }> | null
  palette?: Array<{ varName?: string; value?: unknown }> | null
  primaryColor?: string | null
  secondaryColor?: string | null
  accentColor?: string | null
  backgroundColor?: string | null
  headingFont?: string | null
  bodyFont?: string | null
  iconAssets?: Array<{ id?: string | number; dataUrl?: unknown }> | null
  logoDataUrl?: string | null
  logoLightDataUrl?: string | null
}

export type SlideDocTemplate = FrameTemplate & NonNullable<Parameters<typeof buildDeckAssetMap>[0]>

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

// Rebuilds the DS token CSS from the template's persisted palette + fontAssets.
// Mirrors DeckTemplateInspector.buildTokenStyle. Any DS drives this — no hardcoding.
export function buildDeckTokenStyle(template?: FrameTemplate | null): string {
  if (!template) return ''
  const parts: string[] = []
  const fonts = template.fontAssets || []
  for (const f of fonts) {
    if (!f?.family || !f?.dataUrl) continue
    parts.push(
      `@font-face{font-family:'${f.family.replace(/'/g, '')}';` +
        `font-weight:${f.weight || 400};font-style:${f.style || 'normal'};` +
        `font-display:swap;src:url(${f.dataUrl});}`,
    )
  }
  const vars: string[] = []
  for (const t of template.palette || []) {
    if (t?.varName && typeof t.value === 'string') vars.push(`${t.varName}:${t.value};`)
  }
  // raw brand color fields also become the generic tokens the generation
  // contract promised the model (--primary/--accent/--background/--secondary)
  const map = {
    '--primary': template.primaryColor,
    '--secondary': template.secondaryColor,
    '--accent': template.accentColor,
    '--background': template.backgroundColor,
  }
  for (const [k, v] of Object.entries(map)) if (v) vars.push(`${k}:${v};`)
  const families = [...new Set(fonts.map((f) => f.family).filter(Boolean) as string[])]
  const heading = template.headingFont || families[0]
  if (heading) {
    const h = heading.replace(/'/g, '')
    vars.push(`--font-sans:'${h}',system-ui,-apple-system,sans-serif;`)
    vars.push(`--font-heading:'${h}',system-ui,-apple-system,sans-serif;`)
  }
  const body = template.bodyFont || heading
  if (body) vars.push(`--font-body:'${body.replace(/'/g, '')}',system-ui,-apple-system,sans-serif;`)
  const mono = families.find((f) => /mono/i.test(f))
  if (mono) vars.push(`--font-mono:'${mono.replace(/'/g, '')}',ui-monospace,'SF Mono',Menlo,monospace;`)
  /* data:start DS shadow ramp */
  vars.push('--shadow-sm:0 1px 2px rgba(27,49,57,.06),0 1px 3px rgba(27,49,57,.08);')
  vars.push('--shadow-md:0 2px 6px rgba(27,49,57,.08),0 8px 20px rgba(27,49,57,.08);')
  vars.push('--shadow-lg:0 8px 24px rgba(27,49,57,.10),0 24px 48px rgba(27,49,57,.10);')
  /* data:end */
  if (vars.length) parts.push(`:root{${vars.join('')}}`)
  return parts.join('')
}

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
 * Wrap one <section> into a full sandbox document at the fixed stage size. The
 * builder owns the template: it writes the DS token CSS at the top of <head> so
 * brand vars resolve, and resolves the slide's DS asset placeholders to the
 * template's art (edit mode keeps the symbolic marker so the editor can store the
 * id back). Chart placeholders are drawn by the caller first (client-only ECharts).
 */
export function buildSlideDocument(sectionHtml: string | null | undefined, template: SlideDocTemplate | null | undefined, opts: SlideDocOptions): string {
  const tokenStyle = buildDeckTokenStyle(template)
  const check = opts.mode === 'check'
  // `data-ds-resolved` is ours alone: drop any the model wrote (any tag, any spelling of the
  // value) so only the resolver below can set it, and only on <img> it filled from the asset map.
  const input = check ? (sectionHtml || '').replace(/data-ds-resolved(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*))?/gi, '') : sectionHtml
  const body = resolveDeckAssets(input, buildDeckAssetMap(template), { keepMarker: opts.mode === 'edit' || check, resolvedMark: check })
  const csp = opts.mode === 'check' ? `<meta http-equiv="Content-Security-Policy" content="${CHECK_CSP}">\n` : ''
  return `<!doctype html><html><head><meta charset="utf-8">
${csp}<style data-ds-tokens>${tokenStyle}</style>
${stageStyle(opts.mode)}
</head><body>${body}${opts.bodyEnd || ''}</body></html>`
}
