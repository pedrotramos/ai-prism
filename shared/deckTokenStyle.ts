// The DS token CSS of a deck slide, shared by the browser (the preview frame, the live editor, the export) and the server (artifact thumbnails, design-charts §5.6).
// Any design system drives it: nothing here names a brand. Pure and DOM-free.

// The slice of a persisted DS template the token CSS reads.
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

// Rebuilds the DS token CSS from the template's persisted palette + fontAssets.
// Mirrors DeckTemplateInspector.buildTokenStyle. Any DS drives this — no hardcoding.
export function buildDeckTokenStyle(template?: FrameTemplate | null, { fonts: embedFonts = true }: { fonts?: boolean } = {}) {
  if (!template) return ''
  const parts: string[] = []
  const fonts = template.fontAssets || []
  // `fonts: false` (artifact thumbnails): the @font-face payloads are left out, the font TOKENS stay, so the text falls back to the system face
  for (const f of embedFonts ? fonts : []) {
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


/**
 * A short key of what a template paints with (its tokens, brand fields and asset ids), for a cache or a URL: the same design system gives the same key, an edit to
 * a color or a font gives another. Font payloads are not part of it (thumbnails leave them out).
 */
export function deckTemplateKey(tpl?: object | null): string {
  if (!tpl) return '0'
  // any persisted template shape (the server's Template, the client's): only the fields below are read
  const template = tpl as FrameTemplate & { id?: string | number | null }
  const assets = (template.iconAssets || []).map((a) => `${a?.id ?? ''}:${typeof a?.dataUrl === 'string' ? a.dataUrl.length : 0}`).join(',')
  const input = `${template.id ?? ''}|${buildDeckTokenStyle(template, { fonts: false })}|${assets}|${template.logoDataUrl?.length ?? 0}|${template.logoLightDataUrl?.length ?? 0}`
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(36)
}

const TOKEN_NAME = /^--[a-zA-Z0-9_-]+$/

/**
 * The custom property names a template's token style defines (what buildDeckTokenStyle writes): the palette, the brand colors the template sets, the fonts and the shadow
 * ramp. A surface copied onto a slide may reference these through var() and nothing else: a name the design system does not define can be defined by the slide itself.
 */
export function deckTokenNames(template?: (Omit<FrameTemplate, 'palette'> & { palette?: ReadonlyArray<{ varName?: string | null; value?: unknown }> | null }) | null): Set<string> {
  const names = new Set<string>()
  if (!template) return names
  for (const t of template.palette || []) if (t?.varName && typeof t.value === 'string' && TOKEN_NAME.test(t.varName)) names.add(t.varName)
  if (template.primaryColor) names.add('--primary')
  if (template.secondaryColor) names.add('--secondary')
  if (template.accentColor) names.add('--accent')
  if (template.backgroundColor) names.add('--background')
  const families = [...new Set((template.fontAssets || []).map((f) => f.family).filter(Boolean) as string[])]
  const heading = template.headingFont || families[0]
  if (heading) {
    names.add('--font-sans')
    names.add('--font-heading')
  }
  if (template.bodyFont || heading) names.add('--font-body')
  if (families.find((f) => /mono/i.test(f))) names.add('--font-mono')
  for (const n of ['--shadow-sm', '--shadow-md', '--shadow-lg']) names.add(n)
  return names
}
