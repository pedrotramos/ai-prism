// Pure-HTML deck engine — design-system ASSET resolution.
//
// The model composes flowing HTML/CSS against the DS's color/font tokens (see
// buildDeckTokenStyle). Colors and fonts resolve via CSS custom properties, but
// raster/vector ASSETS — the brand's real product icons, decorative
// illustrations/motifs, and the logo lockup — can't ride a CSS var. So the
// model references them SYMBOLICALLY: `<img data-ds-asset-id="illustration_ds_3">`
// (or `data-ds-logo`). The stored slide HTML keeps only the id, so it stays
// small and re-themeable (swap the DS → the same slide picks up the new brand's
// assets). At paint time we resolve each id to the DS's real inlined data URI.
//
// This closes the gap that made the model INVENT motifs/icons: previously the
// HTML engine had no channel to the DS's real assets, so the model drew its own
// SVGs. Now it names a real asset id and we substitute the real art. The same
// resolver runs in every render surface — preview frame, live editor, and the
// off-screen export frame — so what the user sees is what exports to .pptx
// (domToSlideOps already turns a resolved `<img data:…>` into a native picture).

// Build id → dataUrl map from a template's iconAssets (+ the logo lockups).
// Any asset kind is resolvable (icon / illustration / image / background /
// lockup); the model is steered per-kind in the prompt, but resolution is
// permissive so a valid id never renders blank.
import { pickLogoMark, legacyLogosFromMarks } from './logoMarks.ts'
import type { LogoMark } from './logoMarks.ts'

/** The slice of a DS template the asset resolver reads. */
interface DeckAssetTemplate {
  iconAssets?: readonly { id?: string | number; dataUrl?: unknown; kind?: string | null; label?: string | null }[] | null
  logoDataUrl?: string | null
  logoLightDataUrl?: string | null
  logoMarks?: readonly LogoMark[] | null
  backgroundColor?: string | null
  primaryColor?: string | null
  secondaryColor?: string | null
  accentColor?: string | null
  palette?: readonly { varName?: string | null; value?: unknown }[] | null
}

// Side entries of the asset map (`<prefix><variant>:<id>` -> data URL) so `data-ds-logo` can choose among the marked
// logos by variant without changing the id -> url shape of the map.
const LOGO_VARIANT_KEY = '__logo_variant__:'
// Side entry: the template background, the fallback surface the logo variant is picked against.
const LOGO_BG_KEY = '__logo_bg__'
// Side entries: the DS color tokens (`--primary`, palette vars, ...) a slide background may reference.
const TOKEN_KEY = '__token__:'
// A color value -> '#RRGGBB': hex (3/6 digits), rgb(), or var(--token[, fallback]) resolved through the template tokens
// (the same map buildDeckTokenStyle declares). Anything else (named colors, calc, ...) -> null.
function colorToHex(value: string, tokens: Map<string, string>, depth = 0): string | null {
  const v = value.trim()
  if (depth > 4) return null
  let m = /^#([0-9a-f]{6}|[0-9a-f]{3})\b/i.exec(v)
  if (m) {
    const h = m[1]!
    return `#${h.length === 3 ? h.replace(/./g, (c) => c + c) : h}`
  }
  m = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/i.exec(v)
  if (m) return `#${[m[1], m[2], m[3]].map((n) => Math.min(255, Number(n)).toString(16).padStart(2, '0')).join('')}`
  m = /^var\(\s*(--[\w-]+)\s*(?:,(.*))?\)/i.exec(v)
  if (m) {
    const tokenValue = tokens.get(m[1]!)
    return (tokenValue && colorToHex(tokenValue, tokens, depth + 1)) || (m[2] ? colorToHex(m[2], tokens, depth + 1) : null)
  }
  return null
}

// A slide's own background: the first `background[-color]` of its root element's inline style. Literal colors, template
// tokens (var(--primary)) and gradients (first stop) resolve; anything else is "unknown" and the caller falls back.
function slideBackgroundHex(html: string, tokens: Map<string, string>): string | null {
  const root = /<(?:section|body|div)\b[^>]*\bstyle=(["'])((?:(?!\1)[^])*)\1/i.exec(html)
  const decl = root && /background(?:-color|-image)?\s*:\s*([^;]+)/i.exec(root[2]!)
  if (!decl) return null
  let value = decl[1]!.trim()
  const grad = /^(?:repeating-)?(?:linear|radial|conic)-gradient\((.*)\)\s*$/is.exec(value)
  if (grad) {
    // first color stop: skip a leading direction ("to right", "135deg", "circle at ...")
    const stops = grad[1]!.match(/#[0-9a-f]{3,6}\b|rgba?\([^)]*\)|var\([^)]*\)/gi)
    value = stops?.[0] || ''
  }
  return value ? colorToHex(value, tokens) : null
}

export function buildDeckAssetMap(template: DeckAssetTemplate | null | undefined): Map<string, string> {
  const map = new Map<string, string>()
  if (!template) return map
  for (const a of template.iconAssets || []) {
    if (a?.id && typeof a.dataUrl === 'string' && a.dataUrl) map.set(String(a.id), a.dataUrl)
  }
  // Logos the admin marked among the uploaded assets (variant per logo); `data-ds-logo` picks one by slide background.
  // Without marks (never curated) the importer's guess keeps the legacy ids `logo` / `logo-light`.
  // The slide-background context the logo variant is picked against (curated or not).
  if (template.backgroundColor) map.set(LOGO_BG_KEY, template.backgroundColor)
  // same declaration order as buildDeckTokenStyle: palette tokens first, then the raw brand colors
  for (const t of template.palette || []) if (t?.varName && typeof t.value === 'string') map.set(TOKEN_KEY + t.varName, t.value)
  const raw: [string, string | null | undefined][] = [['--primary', template.primaryColor], ['--secondary', template.secondaryColor], ['--accent', template.accentColor], ['--background', template.backgroundColor]]
  for (const [k, v] of raw) if (v) map.set(TOKEN_KEY + k, v)
  if (Array.isArray(template.logoMarks)) {
    for (const m of template.logoMarks) {
      if (!m?.id || !m.dataUrl) continue
      map.set(m.id, m.dataUrl)
      map.set(`${LOGO_VARIANT_KEY}${m.variant}:${m.id}`, m.dataUrl)
    }
    // slides stored before the marks reference the legacy ids: keep them resolving, now to the marked art
    const legacy = legacyLogosFromMarks(template.logoMarks)
    if (legacy.logoDataUrl) map.set('logo', legacy.logoDataUrl)
    if (legacy.logoLightDataUrl) map.set('logo-light', legacy.logoLightDataUrl)
    return map
  }
  if (template.logoDataUrl) map.set('logo', template.logoDataUrl)
  if (template.logoLightDataUrl) map.set('logo-light', template.logoLightDataUrl)
  return map
}

// Replace `data-ds-asset-id="ID"` / `data-ds-logo` on <img> tags with a real
// `src="<dataUrl>"`. Operates on the raw HTML string before it's written into a
// srcDoc — no DOM needed, so it works identically in every caller. An id with no
// matching asset (model hallucinated one, or the DS lacks it) has its src left
// empty and gets `data-ds-missing` stamped so a broken-image box never shows:
// CSS in the frame hides those. Idempotent and safe on HTML with no placeholders.
//
// `keepMarker` (editor only): keep the `data-ds-asset-id`/`data-ds-logo`
// attribute alongside the resolved src, so the editable DOM can be serialized
// back to the SYMBOLIC id (see stripResolvedDeckAssets) instead of baking the
// data URI into stored HTML. Preview/export drop the marker (throwaway render).
// `dropMissingLogo` (default: !keepMarker): remove a `data-ds-logo` <img> when the DS has no logo.
// `bgHex`: the slide background to pick the logo variant against when the HTML declares none (the template background).
export function resolveDeckAssets(html: string | null | undefined, assetMap: Map<string, string> | null | undefined, { keepMarker = false, bgHex = null, resolvedMark = false, dropMissingLogo = !keepMarker }: { keepMarker?: boolean; bgHex?: string | null; resolvedMark?: boolean; dropMissingLogo?: boolean } = {}): string {
  if (typeof html !== 'string' || !html) return html || ''
  const noAssets = !assetMap || assetMap.size === 0
  // resolve data-ds-asset-id="ID"
  let out = html.replace(/<img\b([^>]*?)\bdata-ds-asset-id=(["'])((?:(?!\2)[^>])*)\2([^>]*?)>/gi, (_m: string, pre: string, _q: string, id: string, post: string) => {
    const marker = keepMarker ? ` data-ds-asset-id="${id.replace(/"/g, '&quot;')}"` : ''
    const url = noAssets ? undefined : assetMap.get(String(id).trim())
    return buildResolvedImg(pre + post, url, marker, resolvedMark)
  })
  // resolve the logo shorthand data-ds-logo (no value)
  out = out.replace(/<img\b([^>]*?)\bdata-ds-logo(?:=(?:"[^"]*"|'[^']*'))?([^>]*?)>/gi, (_m: string, pre: string, post: string) => {
    const marker = keepMarker ? ' data-ds-logo' : ''
    const url = noAssets ? undefined : pickLogoUrl(assetMap, slideBackgroundHex(html, tokenMap(assetMap)) || bgHex || assetMap.get(LOGO_BG_KEY) || null)
    // A DS with no logo at all: drop the <img> (nothing to resolve, so no broken_asset). Only the editor keeps it
    // (`dropMissingLogo: false`) so the stored `data-ds-logo` survives a round trip; the review render drops it too.
    if (!url && dropMissingLogo) return ''
    return buildResolvedImg(pre + post, url, marker, resolvedMark)
  })
  return out
}

// ---- S4: asset id canonicalization ----
// The model sometimes writes an asset's LABEL or a semantic name where the opaque id belongs. Before the slide is stored
// (and before the review renders it) each `data-ds-asset-id` is snapped to a real asset:
//   1. the id is real (or a logo id)             -> untouched
//   2. its slug equals the slug of a real id or of a label ("Illustration Network" <-> illustration-network)
//   3. else the same KIND (a kind word in the id: illustration/motif -> illustration, ...) with the most words in common
//      with the asset's label + id (ties go to the first listed); never across kinds
//   4. else the <img> is removed (nothing to show beats a hidden broken image that leaves the review incomplete).
const KIND_WORDS: Record<string, string> = {
  icon: 'icon', icons: 'icon', icone: 'icon', icones: 'icon', glyph: 'icon',
  illustration: 'illustration', illustrations: 'illustration', ilustracao: 'illustration', ilustracoes: 'illustration', motif: 'illustration', motifs: 'illustration', pattern: 'illustration', art: 'illustration',
  image: 'image', images: 'image', imagem: 'image', imagens: 'image', photo: 'image', foto: 'image', picture: 'image',
  background: 'background', backgrounds: 'background', fundo: 'background',
}
const foldWords = (s: string): string[] =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
const slugOf = (s: string): string => foldWords(s).join('-')

export function canonicalizeAssetIds(html: string | null | undefined, template: DeckAssetTemplate | null | undefined): string {
  if (typeof html !== 'string' || !html) return html || ''
  const exact = new Set<string>()
  for (const k of buildDeckAssetMap(template).keys()) if (!k.startsWith('__')) exact.add(k)
  const candidates = (template?.iconAssets || [])
    .filter((a) => a?.id != null && String(a.id) !== '' && typeof a.dataUrl === 'string' && a.dataUrl && a.kind !== 'watermark')
    .map((a) => ({ id: String(a.id), kind: String(a.kind || 'icon'), idSlug: slugOf(String(a.id)), labelSlug: slugOf(String(a.label || '')), words: new Set([...foldWords(String(a.label || '')), ...foldWords(String(a.id))]) }))
  const snap = (raw: string): string | null => {
    const id = raw.trim()
    if (exact.has(id)) return id
    const slug = slugOf(id)
    if (!slug) return null
    // the kind the id names (if any) is derived first: every tier below only considers assets of that kind
    const words = foldWords(id)
    const kinds = new Set(words.map((w) => KIND_WORDS[w]).filter(Boolean))
    const pool = kinds.size ? candidates.filter((c) => kinds.has(c.kind)) : candidates
    const bySlug = pool.find((c) => c.idSlug === slug) || pool.find((c) => c.labelSlug && c.labelSlug === slug)
    if (bySlug) return bySlug.id
    const content = words.filter((w) => !KIND_WORDS[w])
    let best: { id: string; n: number } | null = null
    for (const c of pool) {
      const n = content.filter((w) => c.words.has(w)).length
      if (n > 0 && (!best || n > best.n)) best = { id: c.id, n }
    }
    return best?.id ?? null
  }
  return html.replace(/<img\b([^>]*?)\bdata-ds-asset-id=(["'])((?:(?!\2)[^>])*)\2([^>]*?)>/gi, (m: string, pre: string, q: string, id: string, post: string) => {
    const real = snap(id)
    if (real === null) return ''
    return real === id ? m : `<img${pre}data-ds-asset-id=${q}${real}${q}${post}>`
  })
}

function tokenMap(assetMap: Map<string, string>): Map<string, string> {
  const out = new Map<string, string>()
  for (const [k, v] of assetMap) if (k.startsWith(TOKEN_KEY)) out.set(k.slice(TOKEN_KEY.length), v)
  return out
}

// The marked logo variant that contrasts with the background; else the legacy ids.
function pickLogoUrl(assetMap: Map<string, string>, bgHex: string | null): string | undefined {
  const marks: LogoMark[] = []
  for (const [key, dataUrl] of assetMap) {
    if (!key.startsWith(LOGO_VARIANT_KEY)) continue
    const rest = key.slice(LOGO_VARIANT_KEY.length)
    const i = rest.indexOf(':')
    marks.push({ id: rest.slice(i + 1), variant: rest.slice(0, i) as LogoMark['variant'], label: '', dataUrl })
  }
  if (marks.length) return pickLogoMark(marks, bgHex)?.dataUrl
  // Never curated: the importer's pair. `logo` is the white lockup (for dark slides), `logo-light` the colour one
  // (for light slides); the same luminance convention as the curated variants, so a light slide gets the colour art.
  const light = assetMap.get('logo')
  const color = assetMap.get('logo-light')
  if (light && color && light !== color) {
    return pickLogoMark([{ id: 'logo', variant: 'light', label: '', dataUrl: light }, { id: 'logo-light', variant: 'color', label: '', dataUrl: color }], bgHex)?.dataUrl
  }
  return light || color
}

// Rebuild an <img> tag with the resolved src (dropping any model-written src so
// a placeholder src can't win), or mark it missing when the id didn't resolve.
// `resolvedMark` stamps `data-ds-resolved` on an <img> whose src came from the asset map: the
// checker's proof that the artwork is the DS's own (the builder strips any model-written one).
function buildResolvedImg(attrs: string, url: string | undefined, marker = '', resolvedMark = false): string {
  const cleaned = attrs.replace(/\bsrc=(?:"[^"]*"|'[^']*')/i, '').replace(/\bdata-ds-missing(?:=(?:"[^"]*"|'[^']*'))?/i, '').trim()
  if (url) return `<img ${cleaned}${marker}${resolvedMark ? ' data-ds-resolved="1"' : ''} src="${url}">`
  return `<img ${cleaned}${marker} data-ds-missing="1" src="">`
}

// Inverse of resolveDeckAssets({keepMarker:true}): strip the baked-in `src` (and
// the `data-ds-missing` flag) off any <img> that still carries a `data-ds-asset-id`
// / `data-ds-logo` marker, so serialized editor HTML stores the symbolic id, not
// a multi-hundred-KB data URI. Runs inside the editor iframe on a cloned node.
export function stripResolvedDeckAssets(root: ParentNode | null | undefined): void {
  if (!root || !root.querySelectorAll) return
  root.querySelectorAll('img[data-ds-asset-id],img[data-ds-logo]').forEach((img: Element) => {
    img.removeAttribute('src')
    img.removeAttribute('data-ds-missing')
  })
}

// CSS injected into every deck frame so an unresolved asset placeholder collapses
// silently (no broken-image glyph) instead of showing a browser error box.
export const DECK_ASSET_FALLBACK_CSS = 'img[data-ds-missing]{display:none!important}'
