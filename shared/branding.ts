// Shared UI Branding schema, validation, sanitization, and WCAG AA token
// derivation — single source of truth used by BOTH server (validation,
// persistence, AI Branding Agent) and client (live CSS variable injection,
// admin Branding editor, contrast badges).

import { blend, contrastRatio, hexOr, luminance } from './deckTheme.ts'

export type BrandThemeMode = 'dark' | 'light' | 'system'
export type BrandButtonRadius = 'sharp' | 'rounded' | 'pill'

export interface BrandSurfaceOverrides {
  bg?: string
  surface?: string
  surface2?: string
  border?: string
}

export interface UiBranding {
  version: 1
  enabled: boolean
  // Identity & copy
  appName: string
  sidebarTitle: string
  hideSidebarTitle: boolean
  browserTitle: string
  welcomeTitle: string
  welcomeTitleItalic: boolean
  welcomeSubtitle: string
  poweredByText: string
  hidePoweredBy: boolean
  // Logos & icons (self-contained sanitized data: URLs)
  logoLight: string | null
  logoDark: string | null
  heroLogoLight: string | null
  heroLogoDark: string | null
  iconMark: string | null
  favicon: string | null
  // Colors
  accentColor: string
  accentColorDark: string
  linkColor: string
  // Theme & shape
  defaultTheme: BrandThemeMode
  buttonRadius: BrandButtonRadius
  // Typography
  headingFont: string
  bodyFont: string
  // Optional surface overrides per color scheme
  lightSurfaces: BrandSurfaceOverrides
  darkSurfaces: BrandSurfaceOverrides
  // Provenance metadata
  sourceUrl?: string
  updatedAt?: string
}

export interface BrandFontSpec {
  name: string
  category: 'sans' | 'serif'
  googleFamily?: string
  fallback: string
}

// Curated safe font catalog. IBM Plex Sans / Serif ship with the app (client/src/index.css), so they
// need no download. The others are Google Fonts, served same-origin through GET /api/branding/fonts.css
// (server/domains/branding/brandingFonts.ts): the egress CSP allows fonts and stylesheets from 'self' only.
export const CURATED_BRAND_FONTS: readonly BrandFontSpec[] = [
  { name: 'IBM Plex Sans', category: 'sans', fallback: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif" },
  { name: 'IBM Plex Serif', category: 'serif', fallback: "Georgia, 'Times New Roman', serif" },
  { name: 'Inter', category: 'sans', googleFamily: 'Inter:ital,wght@0,400;0,500;0,600;0,700;0,800;1,400;1,600', fallback: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif" },
  { name: 'DM Sans', category: 'sans', googleFamily: 'DM+Sans:ital,wght@0,400;0,500;0,600;0,700;0,800;1,400;1,600', fallback: 'system-ui, sans-serif' },
  { name: 'Plus Jakarta Sans', category: 'sans', googleFamily: 'Plus+Jakarta+Sans:ital,wght@0,400;0,500;0,600;0,700;0,800;1,400;1,600', fallback: 'system-ui, sans-serif' },
  { name: 'Poppins', category: 'sans', googleFamily: 'Poppins:ital,wght@0,400;0,500;0,600;0,700;1,400;1,600', fallback: 'system-ui, sans-serif' },
  { name: 'Montserrat', category: 'sans', googleFamily: 'Montserrat:ital,wght@0,400;0,500;0,600;0,700;0,800;1,400;1,600', fallback: 'system-ui, sans-serif' },
  { name: 'Lato', category: 'sans', googleFamily: 'Lato:ital,wght@0,400;0,700;0,900;1,400;1,700', fallback: 'system-ui, sans-serif' },
  { name: 'Nunito', category: 'sans', googleFamily: 'Nunito:ital,wght@0,400;0,500;0,600;0,700;0,800;1,400;1,600', fallback: 'system-ui, sans-serif' },
  { name: 'Open Sans', category: 'sans', googleFamily: 'Open+Sans:ital,wght@0,400;0,500;0,600;0,700;1,400;1,600', fallback: 'system-ui, sans-serif' },
  { name: 'Roboto', category: 'sans', googleFamily: 'Roboto:ital,wght@0,400;0,500;0,700;1,400;1,500', fallback: 'system-ui, sans-serif' },
  { name: 'Work Sans', category: 'sans', googleFamily: 'Work+Sans:ital,wght@0,400;0,500;0,600;0,700;1,400;1,600', fallback: 'system-ui, sans-serif' },
  { name: 'Outfit', category: 'sans', googleFamily: 'Outfit:wght@400;500;600;700;800', fallback: 'system-ui, sans-serif' },
  { name: 'Space Grotesk', category: 'sans', googleFamily: 'Space+Grotesk:wght@400;500;600;700', fallback: 'system-ui, sans-serif' },
  { name: 'Playfair Display', category: 'serif', googleFamily: 'Playfair+Display:ital,wght@0,500;0,600;0,700;0,800;1,400;1,600;1,700', fallback: 'Georgia, serif' },
  { name: 'Merriweather', category: 'serif', googleFamily: 'Merriweather:ital,wght@0,400;0,700;1,400;1,700', fallback: 'Georgia, serif' },
  { name: 'Lora', category: 'serif', googleFamily: 'Lora:ital,wght@0,400;0,600;0,700;1,400;1,600', fallback: 'Georgia, serif' },
  { name: 'Libre Baskerville', category: 'serif', googleFamily: 'Libre+Baskerville:ital,wght@0,400;0,700;1,400', fallback: 'Georgia, serif' },
  { name: 'Georgia', category: 'serif', fallback: "'Times New Roman', serif" },
  { name: 'system-ui', category: 'sans', fallback: "-apple-system, 'Segoe UI', Roboto, sans-serif" },
]

const FONT_BY_LOWER = new Map(CURATED_BRAND_FONTS.map((f) => [f.name.toLowerCase(), f]))

export const DEFAULT_BRANDING: UiBranding = {
  version: 1,
  enabled: false,
  appName: '',
  sidebarTitle: '',
  hideSidebarTitle: false,
  browserTitle: '',
  welcomeTitle: '',
  welcomeTitleItalic: false,
  welcomeSubtitle: '',
  poweredByText: '',
  hidePoweredBy: false,
  logoLight: null,
  logoDark: null,
  heroLogoLight: null,
  heroLogoDark: null,
  iconMark: null,
  favicon: null,
  accentColor: '#FF3621',
  accentColorDark: '',
  linkColor: '',
  defaultTheme: 'dark',
  buttonRadius: 'rounded',
  headingFont: 'IBM Plex Sans',
  bodyFont: 'IBM Plex Sans',
  lightSurfaces: {},
  darkSurfaces: {},
}

export const BRAND_LOGO_MAX_CHARS = 550_000
export const BRAND_TOTAL_MAX_CHARS = 2_600_000

export const LOGO_FIELDS = ['logoLight', 'logoDark', 'heroLogoLight', 'heroLogoDark', 'iconMark', 'favicon'] as const
export type BrandLogoField = (typeof LOGO_FIELDS)[number]

const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/svg+xml',
])

const HEX_RE = /^#[0-9A-Fa-f]{6}$/
const SHORT_HEX_RE = /^#([0-9A-Fa-f])([0-9A-Fa-f])([0-9A-Fa-f])$/

export function normalizeHex(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const s = raw.trim()
  if (HEX_RE.test(s)) return s.toUpperCase()
  const short = SHORT_HEX_RE.exec(s)
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toUpperCase()
  return ''
}

/** Matches an arbitrary font family name (e.g. from CSS/website) to a curated font. */
export function matchCuratedFont(raw: unknown, fallback = 'IBM Plex Sans'): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  // Strip quotes and iterate comma-separated CSS stack
  const candidates = raw.split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '').trim()).filter(Boolean)
  for (const c of candidates) {
    const exact = FONT_BY_LOWER.get(c.toLowerCase())
    if (exact) return exact.name
  }
  const joined = candidates.join(' ').toLowerCase()
  if (/ibm plex serif/.test(joined)) return 'IBM Plex Serif'
  if (/ibm plex/.test(joined)) return 'IBM Plex Sans'
  if (/playfair|bodoni|didot|cormorant|editorial|canela/.test(joined)) return 'Playfair Display'
  if (/merriweather|pt serif|source serif|noto serif|crimson/.test(joined)) return 'Merriweather'
  if (/lora|eb garamond|garamond|spectral/.test(joined)) return 'Lora'
  if (/baskerville|times|caslon/.test(joined)) return 'Libre Baskerville'
  if (/georgia|serif/.test(joined) && !/sans-serif/.test(joined)) return 'Georgia'
  if (/jakarta|manrope|figtree|switzer|satoshi/.test(joined)) return 'Plus Jakarta Sans'
  if (/dm sans|circular|averta|proxima|gotham|futura|gilroy|sofia/.test(joined)) return 'DM Sans'
  if (/poppins|quicksand|comfortaa|rubik/.test(joined)) return 'Poppins'
  if (/montserrat|raleway|oswald|bebas/.test(joined)) return 'Montserrat'
  if (/nunito|mulish|varela/.test(joined)) return 'Nunito'
  if (/lato|source sans|fira sans/.test(joined)) return 'Lato'
  if (/open sans|pt sans|noto sans/.test(joined)) return 'Open Sans'
  if (/roboto|barlow|heebo|ubuntu/.test(joined)) return 'Roboto'
  if (/work sans|karla|cabin|public sans/.test(joined)) return 'Work Sans'
  if (/outfit|urbanist|sora|lexend/.test(joined)) return 'Outfit'
  if (/space grotesk|syne|chakra/.test(joined)) return 'Space Grotesk'
  if (/inter|geist|sf pro|segoe|helvetica|arial|system-ui/.test(joined)) return 'Inter'
  return fallback
}

export function fontSpecOf(name: string): BrandFontSpec {
  return FONT_BY_LOWER.get((name || '').toLowerCase()) || CURATED_BRAND_FONTS[0]!
}

export function fontStackCss(name: string): string {
  const spec = fontSpecOf(name)
  if (spec.name === 'system-ui') return `system-ui, ${spec.fallback}`
  const quoted = /\s/.test(spec.name) ? `'${spec.name}'` : spec.name
  return `${quoted}, ${spec.fallback}`
}

/** Same-origin stylesheet for the curated Google fonts in use (null when only bundled fonts are chosen). */
export function brandFontsHref(headingFont: string, bodyFont: string): string | null {
  const names = [...new Set([headingFont, bodyFont].map((n) => fontSpecOf(n)).filter((f) => f.googleFamily).map((f) => f.name))]
  if (!names.length) return null
  return `/api/branding/fonts.css?${names.map((n) => `f=${encodeURIComponent(n)}`).join('&')}`
}

/** Builds a Google Fonts stylesheet URL for any non-default curated fonts used (server side: the font proxy). */
export function buildGoogleFontsUrl(headingFont: string, bodyFont: string): string | null {
  const families: string[] = []
  const seen = new Set<string>()
  for (const name of [headingFont, bodyFont]) {
    const spec = fontSpecOf(name)
    if (spec.googleFamily && !seen.has(spec.googleFamily)) {
      seen.add(spec.googleFamily)
      families.push(`family=${spec.googleFamily}`)
    }
  }
  if (!families.length) return null
  return `https://fonts.googleapis.com/css2?${families.join('&')}&display=swap`
}

// ---- SVG sanitization (works in both Node and browser without DOMParser) ----

function toBase64Utf8(str: string): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(str, 'utf8').toString('base64')
  const bytes = new TextEncoder().encode(str)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!)
  return btoa(bin)
}

function fromBase64Utf8(b64: string): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(b64, 'base64').toString('utf8')
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

// ---- URL scrubbing (the single function behind the three sinks) ------------------------------------------------------
//
// Credentials ride in URLs (userinfo, query, fragment, ;matrix params) and URLs arrive INSIDE content (CSS text, page
// text, labels, SVG, model output), so redaction is applied to what LEAVES (prompt, API response, storage), not per
// field at the source. Lexical and linear: no URL parsing, no scheme list, no word boundaries.

export interface WorkMeter { reads: number }

// encoded forms of / : ? # @ → the literal character (percent, HTML references, CSS escapes), so pass 2 sees them
const DELIMS = '2[fF]|3[aA]|3[fF]|23|40|3[bB]' // / : ? # @ ;
const PUNCT_ENCODED = new RegExp(
  [
    `%(?:${DELIMS})`,
    '&#0*(?:47|58|63|35|64|59)(?:;|(?!\\d))',
    `&#[xX]0*(?:${DELIMS})(?:;|(?![0-9a-fA-F]))`,
    '&(?:sol|colon|quest|num|commat|semi);',
    `\\\\0{0,4}(?:${DELIMS})(?:\\r\\n|[ \\t\\n\\r\\f]|(?![0-9a-fA-F]))`, // CSS hex escape
    `\\\\u00(?:${DELIMS})`, // JSON / JavaScript \uXXXX
    `\\\\u\\{0*(?:${DELIMS})\\}`, // \u{...}
    `\\\\x(?:${DELIMS})`, // \xNN
    '\\\\[/:?#@;]',
  ].join('|'),
  'g',
)
const PUNCT_BY_CODE: Record<string, string> = { '2f': '/', '3a': ':', '3f': '?', '23': '#', '40': '@', '3b': ';', '47': '/', '58': ':', '63': '?', '35': '#', '64': '@', '59': ';' }
const PUNCT_BY_NAME: Record<string, string> = { sol: '/', colon: ':', quest: '?', num: '#', commat: '@', semi: ';' }

function decodePunct(m: string): string {
  if (m[0] === '%') return PUNCT_BY_CODE[m.slice(1).toLowerCase()]!
  if (m[0] === '&') {
    if (m[1] !== '#') return PUNCT_BY_NAME[m.slice(1, -1)]!
    const hex = m[2] === 'x' || m[2] === 'X'
    const digits = m.slice(hex ? 3 : 2).replace(/;$/, '').replace(/^0+/, '')
    return PUNCT_BY_CODE[hex ? digits.toLowerCase() : digits]!
  }
  const body = m.slice(1)
  if (body.length === 1 && '/:?#@;'.includes(body)) return body // `\/`
  if (body[0] === 'u' || body[0] === 'x') {
    return PUNCT_BY_CODE[body.slice(1).replace(/[{}]/g, '').replace(/^0+/, '').toLowerCase()] ?? m
  }
  // CSS escape: backslash + hex code (+ optional whitespace)
  return PUNCT_BY_CODE[body.replace(/[ \t\n\r\f]+$/, '').replace(/^0+/, '').toLowerCase()] ?? m
}

const RUN_TERMINATOR = new Set([' ', '\t', '\n', '\r', '\f', '"', "'", '`', '\\', '<', '>', '(', ')', '[', ']', '{', '}', ',', '|', '^'])

function scrubRun(run: string): string {
  // userinfo: after each `//`, up to the last `@` that comes before the next `/`, `?` or `#`
  let r = run
  for (let from = 0; ;) {
    const d = r.indexOf('//', from)
    if (d < 0) break
    let k = d + 2
    let at = -1
    while (k < r.length && r[k] !== '/' && r[k] !== '?' && r[k] !== '#') {
      if (r[k] === '@') at = k
      k++
    }
    if (at >= 0) r = r.slice(0, d + 2) + r.slice(at + 1)
    from = d + 2
  }
  // `;params` up to the next `/`, `?` or `#`; the query and fragment to the end of the run
  let out = ''
  for (let i = 0; i < r.length; i++) {
    const c = r[i]!
    if (c === '?' || c === '#') break
    if (c === ';') {
      while (i + 1 < r.length && r[i + 1] !== '/' && r[i + 1] !== '?' && r[i + 1] !== '#') i++
      continue
    }
    out += c
  }
  return out
}

// A credential-looking parameter name (the value of a split `key=value` fragment is a secret even with no URL around it)
const CRED_NAME = /token|secret|passw|pwd|credential|jwt|bearer|signature|apikey|api[_-]?key|access[_-]?key|session|auth|(?:^|[._-])(?:sig|sid|key|code)$/i

/**
 * A run with no `/`: a query/fragment/parameter piece that was split from its URL (another field, another line).
 * Lexical, no scheme needed: `?a=b`, `#a=b`, `&a=b`, `;a=b` pieces and any `x?a=b` lose the piece; `name=value` pairs
 * with a credential-looking name are dropped (colors like #336699 and prose are untouched).
 */
function scrubBare(run: string): string {
  if (!run.includes('=') && !run.includes('?')) return run
  if (run.includes('=') && '?#&;'.includes(run[0]!)) return ''
  const q = run.indexOf('?')
  if (q > 0 && /^[\w.%~+-]+=/.test(run.slice(q + 1))) return run.slice(0, q)
  if (!run.includes('=')) return run
  return run
    .split('&')
    .filter((part) => {
      const m = /^([\w.%~+-]+)=/.exec(part)
      return !(m && CRED_NAME.test(m[1]!))
    })
    .join('&')
}

/** Removes userinfo, `;params`, query and fragment from every URL-shaped run in `text` (idempotent, linear). */
export function redactUrlsInText(text: string, meter?: WorkMeter): string {
  if (typeof text !== 'string' || !text) return text
  let t = text
  for (let i = 0; i < 8; i++) {
    if (meter) meter.reads += t.length
    const next = t.replace(PUNCT_ENCODED, decodePunct)
    if (next.length === t.length) break
    t = next
  }
  if (meter) meter.reads += t.length
  const parts: string[] = []
  let start = 0
  const n = t.length
  for (let i = 0; i <= n; i++) {
    if (i < n && !RUN_TERMINATOR.has(t[i]!)) continue
    if (i > start) {
      const run = t.slice(start, i)
      parts.push(run.includes('/') ? scrubRun(run) : scrubBare(run))
    }
    if (i < n) parts.push(t[i]!)
    start = i + 1
  }
  return parts.join('')
}

const SAFE_IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/

/** Deep copy of `value` with every string passed through redactUrlsInText (image data URLs are exempt by shape). */
export function redactUrlsDeep<T>(value: T, depth = 0): T {
  if (typeof value === 'string') {
    if (value.length > 64 && SAFE_IMAGE_DATA_URL.test(value)) return value
    return redactUrlsInText(value) as unknown as T
  }
  if (value === null || typeof value !== 'object') return value
  if (depth >= 20) return null as unknown as T
  if (Array.isArray(value)) return value.map((v) => redactUrlsDeep(v, depth + 1)) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactUrlsDeep(v, depth + 1)
  return out as T
}

// ---- SVG: reject-only gate (the server cleaner in server/domains/branding/sanitizeDsHtml.ts parses and allowlists) ---------------------

/** Elements a branding SVG may contain (case-exact: it is an XML document). */
export const BRAND_SVG_TAGS: readonly string[] = [
  'svg', 'g', 'defs', 'symbol', 'use', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'pattern', 'marker',
  'title', 'desc', 'style', 'image', 'filter', 'feGaussianBlur', 'feOffset', 'feBlend', 'feColorMatrix',
  'feFlood', 'feComposite', 'feMerge', 'feMergeNode', 'feDropShadow',
]
const BRAND_SVG_TAG_SET = new Set(BRAND_SVG_TAGS)
const SVG_NS_PAIRS = [
  /\sxmlns\s*=\s*(?:"http:\/\/www\.w3\.org\/2000\/svg"|'http:\/\/www\.w3\.org\/2000\/svg')/g,
  /\sxmlns:xlink\s*=\s*(?:"http:\/\/www\.w3\.org\/1999\/xlink"|'http:\/\/www\.w3\.org\/1999\/xlink')/g,
]
const RASTER_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/

function decodeReferences(s: string): string | null {
  const dec = (m: string, dn?: string, hx?: string, name?: string): string => {
    if (name) return ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", colon: ':', sol: '/', num: '#', quest: '?', commat: '@', Tab: '\t', NewLine: '\n' } as Record<string, string>)[name] ?? m
    const cp = dn !== undefined ? Number(dn) : parseInt(hx!, 16)
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : ' '
  }
  let t = s
  for (let i = 0; i < 6; i++) {
    const next = t.replace(/&#(\d{1,7});?|&#[xX]([0-9a-fA-F]{1,6});?|&([A-Za-z]+);/g, (m, dn, hx, name) => dec(m, dn, hx, name))
    if (next === t) return t
    t = next
  }
  return null // nested deeper than any real file: fail closed
}

/** Reject-only: true when `svg` holds no active content and no external reference (it never edits). G1-G7 of the branding boundary note. */
export function isSafeBrandSvg(svg: string): boolean {
  if (typeof svg !== 'string' || !svg) return false
  const t = decodeReferences(svg)
  if (t === null) return false
  if (t.includes('<!') || t.includes('<?')) return false // G1: DOCTYPE, ENTITY, comments, CDATA, PIs
  for (const m of t.matchAll(/<\/?([A-Za-z_][^\s/>]*)/g)) if (!BRAND_SVG_TAG_SET.has(m[1]!)) return false // G2
  if (/[\s/"']on[a-z]+\s*=/i.test(t)) return false // G3
  let plain = t
  for (const re of SVG_NS_PAIRS) plain = plain.replace(re, '')
  if (plain.includes('://')) return false // G4
  for (const m of t.matchAll(/([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    const local = m[1]!.slice(m[1]!.lastIndexOf(':') + 1).toLowerCase()
    if (local !== 'href' && local !== 'src') continue
    const v = (m[2] ?? m[3] ?? m[4] ?? '').trim()
    if (!v.startsWith('#') && !RASTER_DATA_URL.test(v)) return false // G5
  }
  const calls = t.match(/url\(/gi)?.length ?? 0
  const local = t.match(/url\(\s*(["']?)#[^)"'\s]*\1\s*\)/gi)?.length ?? 0
  if (calls !== local || /image-set\(|cross-fade\(|element\(|\bsrc\(/i.test(t)) return false // G6
  if (/@import/i.test(t) || t.includes('\\')) return false // G7
  return true
}

/** Cuts the `<svg>…</svg>` element out of `raw` and returns it unchanged when isSafeBrandSvg holds, else null. Never repairs. */
export function sanitizeSvgMarkup(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const svg = raw.trim()
  const start = svg.search(/<svg[\s>/]/)
  if (start < 0) return null
  let end = -1
  for (const m of svg.matchAll(/<\/svg\s*>/g)) end = m.index! + m[0].length
  if (end < 0) return null
  const cut = svg.slice(start, end)
  return isSafeBrandSvg(cut) ? cut : null
}

/**
 * Provenance form of a source URL: scheme + host + path only. Userinfo, ;matrix params, query and fragment can carry
 * signed tokens, so they never reach the model prompt, storage, audit or the shared branding API.
 */
export function redactSourceUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  let u: URL
  try { u = new URL(raw.trim()) } catch { return undefined }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
  const path = u.pathname.split('/').map((seg) => seg.split(';')[0]).join('/')
  return `${u.protocol}//${u.host}${path}`
}

export function svgToDataUrl(rawSvg: string): string | null {
  const clean = sanitizeSvgMarkup(rawSvg)
  if (!clean) return null
  const url = `data:image/svg+xml;base64,${toBase64Utf8(clean)}`
  return url.length <= BRAND_LOGO_MAX_CHARS ? url : null
}

/**
 * Validates and sanitizes an image data URL (PNG, JPEG, WebP, GIF, ICO, SVG).
 * Returns the cleaned data URL, null if empty, or undefined if invalid.
 */
export function sanitizeImageDataUrl(raw: unknown, svgCleaner: (svg: string) => string | null = svgToDataUrl): string | null | undefined {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw !== 'string') return undefined
  const s = raw.trim()
  if (!s) return null
  if (s.length > BRAND_LOGO_MAX_CHARS) return undefined
  const m = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(?:;charset=[a-z0-9-]+)?(;base64)?,([\s\S]+)$/i.exec(s)
  if (!m) return undefined
  const mime = m[1]!.toLowerCase()
  const isBase64 = Boolean(m[2])
  const payload = m[3]!
  if (!ALLOWED_IMAGE_MIMES.has(mime)) return undefined

  if (mime === 'image/svg+xml') {
    let decoded: string
    try {
      decoded = isBase64 ? fromBase64Utf8(payload.replace(/\s+/g, '')) : decodeURIComponent(payload)
    } catch {
      return undefined
    }
    const clean = svgCleaner(decoded)
    return clean ?? undefined
  }

  // Binary image: require clean base64
  if (!isBase64) return undefined
  const compact = payload.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return undefined
  const canonicalMime = mime === 'image/jpg' ? 'image/jpeg' : mime
  return `data:${canonicalMime};base64,${compact}`
}

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLen)
}

function cleanSurfaces(raw: unknown): BrandSurfaceOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const src = raw as Record<string, unknown>
  const out: BrandSurfaceOverrides = {}
  for (const k of ['bg', 'surface', 'surface2', 'border'] as const) {
    const h = normalizeHex(src[k])
    if (h) out[k] = h
  }
  return out
}

/** Normalizes any partial/persisted object into a complete, safe UiBranding. */
export function normalizeBranding(raw: unknown): UiBranding {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_BRANDING, lightSurfaces: {}, darkSurfaces: {} }
  const r = raw as Record<string, unknown>
  const defaultTheme: BrandThemeMode = r.defaultTheme === 'light' || r.defaultTheme === 'dark' || r.defaultTheme === 'system'
    ? r.defaultTheme
    : DEFAULT_BRANDING.defaultTheme
  const buttonRadius: BrandButtonRadius = r.buttonRadius === 'sharp' || r.buttonRadius === 'rounded' || r.buttonRadius === 'pill'
    ? r.buttonRadius
    : DEFAULT_BRANDING.buttonRadius

  const out: UiBranding = {
    version: 1,
    enabled: Boolean(r.enabled),
    appName: cleanText(r.appName, 80),
    sidebarTitle: cleanText(r.sidebarTitle, 80),
    hideSidebarTitle: Boolean(r.hideSidebarTitle),
    browserTitle: cleanText(r.browserTitle, 100),
    welcomeTitle: cleanText(r.welcomeTitle, 140),
    welcomeTitleItalic: Boolean(r.welcomeTitleItalic),
    welcomeSubtitle: cleanText(r.welcomeSubtitle, 320),
    poweredByText: cleanText(r.poweredByText, 120),
    hidePoweredBy: Boolean(r.hidePoweredBy),
    logoLight: sanitizeImageDataUrl(r.logoLight) ?? null,
    logoDark: sanitizeImageDataUrl(r.logoDark) ?? null,
    heroLogoLight: sanitizeImageDataUrl(r.heroLogoLight) ?? null,
    heroLogoDark: sanitizeImageDataUrl(r.heroLogoDark) ?? null,
    iconMark: sanitizeImageDataUrl(r.iconMark) ?? null,
    favicon: sanitizeImageDataUrl(r.favicon) ?? null,
    accentColor: normalizeHex(r.accentColor) || DEFAULT_BRANDING.accentColor,
    accentColorDark: normalizeHex(r.accentColorDark),
    linkColor: normalizeHex(r.linkColor),
    defaultTheme,
    buttonRadius,
    headingFont: matchCuratedFont(r.headingFont, DEFAULT_BRANDING.headingFont),
    bodyFont: matchCuratedFont(r.bodyFont, DEFAULT_BRANDING.bodyFont),
    lightSurfaces: cleanSurfaces(r.lightSurfaces),
    darkSurfaces: cleanSurfaces(r.darkSurfaces),
  }
  if (typeof r.sourceUrl === 'string' && /^https?:\/\//i.test(r.sourceUrl.trim())) {
    const safe = redactSourceUrl(r.sourceUrl)
    if (safe) out.sourceUrl = safe.slice(0, 300)
  }
  if (typeof r.updatedAt === 'string' && r.updatedAt.length <= 40) {
    out.updatedAt = r.updatedAt
  }
  return out
}

/** Validates an untrusted client payload before saving. Returns `{ branding }` or `{ error }`. */
export function validateBrandingPayload(raw: unknown): { branding: UiBranding; error?: undefined } | { error: string; branding?: undefined } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'body must be an object' }
  }
  const r = raw as Record<string, unknown>

  if (r.accentColor !== undefined && r.accentColor !== '' && !normalizeHex(r.accentColor)) {
    return { error: 'accentColor must be a #RRGGBB hex color' }
  }
  if (r.accentColorDark !== undefined && r.accentColorDark !== '' && !normalizeHex(r.accentColorDark)) {
    return { error: 'accentColorDark must be a #RRGGBB hex color' }
  }
  if (r.linkColor !== undefined && r.linkColor !== '' && !normalizeHex(r.linkColor)) {
    return { error: 'linkColor must be a #RRGGBB hex color' }
  }
  if (r.defaultTheme !== undefined && !['dark', 'light', 'system'].includes(String(r.defaultTheme))) {
    return { error: 'defaultTheme must be dark, light, or system' }
  }
  if (r.buttonRadius !== undefined && !['sharp', 'rounded', 'pill'].includes(String(r.buttonRadius))) {
    return { error: 'buttonRadius must be sharp, rounded, or pill' }
  }

  for (const field of LOGO_FIELDS) {
    if (r[field] !== undefined && r[field] !== null && r[field] !== '') {
      const sanitized = sanitizeImageDataUrl(r[field])
      if (sanitized === undefined) {
        return { error: `${field} must be a valid image data URL under ${Math.round(BRAND_LOGO_MAX_CHARS / 1000)} KB` }
      }
    }
  }

  for (const surfKey of ['lightSurfaces', 'darkSurfaces'] as const) {
    const s = r[surfKey]
    if (s !== undefined && s !== null) {
      if (typeof s !== 'object' || Array.isArray(s)) return { error: `${surfKey} must be an object` }
      for (const k of ['bg', 'surface', 'surface2', 'border']) {
        const val = (s as Record<string, unknown>)[k]
        if (val !== undefined && val !== '' && !normalizeHex(val)) {
          return { error: `${surfKey}.${k} must be a #RRGGBB hex color` }
        }
      }
    }
  }

  const branding = normalizeBranding(r)
  const serialized = JSON.stringify(branding)
  if (serialized.length > BRAND_TOTAL_MAX_CHARS) {
    return { error: 'branding payload exceeds total size limit' }
  }
  return { branding }
}

// ---- WCAG AA Color Token Derivation ----------------------------------------

function hexToRgb(hex: string): [number, number, number] {
  const c = hex.replace('#', '')
  return [
    parseInt(c.slice(0, 2), 16),
    parseInt(c.slice(2, 4), 16),
    parseInt(c.slice(4, 6), 16),
  ]
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)))
  return `#${[clamp(r), clamp(g), clamp(b)].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`
}

function hoverBrightness110(hex: string): string {
  const [r, g, b] = hexToRgb(hex)
  return rgbToHex(Math.min(255, r * 1.1), Math.min(255, g * 1.1), Math.min(255, b * 1.1))
}

function compositeRgba(fgHex: string, alpha: number, bgHex: string): string {
  const [fr, fg, fb] = hexToRgb(fgHex)
  const [br, bg, bb] = hexToRgb(bgHex)
  return rgbToHex(
    fr * alpha + br * (1 - alpha),
    fg * alpha + bg * (1 - alpha),
    fb * alpha + bb * (1 - alpha),
  )
}

/** Shifts `color` toward `target` until it hits `minRatio` against EVERY `bg` in `bgs`. */
function shiftUntilContrast(
  color: string,
  bgs: readonly string[],
  target: string,
  minRatio: number,
  checkHover = false,
): string {
  const passes = (candidate: string) =>
    bgs.every((bg) => {
      if (contrastRatio(candidate, bg) < minRatio) return false
      if (checkHover && contrastRatio(hoverBrightness110(candidate), bg) < 4.5) return false
      return true
    })

  if (passes(color)) return color
  // Binary search blend factor t in [0, 1]
  let lo = 0
  let hi = 1
  let best = target
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2
    const c = blend(color, target, mid)
    if (passes(c)) {
      best = c
      hi = mid
    } else {
      lo = mid
    }
  }
  return best
}

// Mirrors client/src/styles/tokens.css (the base the brand tokens are derived against).
const BASE_DARK = {
  bg: '#121519',
  surface: '#181C21',
  raised: '#1F242A',
  surface2: '#15191D',
  surface3: '#242930',
  border: '#2D333C',
  borderSoft: '#242930',
  text: '#E6E9ED',
  muted: '#AEB5C0',
  faint: '#8D95A2',
  link: '#AAB3FF',
}

const BASE_LIGHT = {
  bg: '#ECEEF1',
  surface: '#FAFAFB',
  raised: '#FFFFFF',
  surface2: '#F2F3F5',
  surface3: '#E8EBEF',
  border: '#DADEE4',
  borderSoft: '#E8EBEF',
  text: '#1D2229',
  muted: '#4B5360',
  faint: '#616975',
  link: '#3442B8',
}

export interface DerivedBrandTheme {
  vars: Record<string, string>
  contrast: {
    ctaRatio: number
    ctaHoverRatio: number
    accentTextRatio: number
  }
}

/**
 * Computes WCAG-AA-compliant CSS custom properties for the given branding and
 * color scheme ('light' | 'dark'). Only emits tokens that customize the UI;
 * when `branding.enabled` is false, returns an empty map.
 */
export function deriveThemeVars(branding: UiBranding, mode: 'light' | 'dark'): DerivedBrandTheme {
  if (!branding.enabled) {
    return {
      vars: {},
      contrast: { ctaRatio: 5.3, ctaHoverRatio: 4.5, accentTextRatio: 5.3 },
    }
  }

  const isDark = mode === 'dark'
  const base = isDark ? BASE_DARK : BASE_LIGHT
  const overrides = isDark ? branding.darkSurfaces : branding.lightSurfaces

  const bg = hexOr(overrides.bg, base.bg)
  const surface = hexOr(overrides.surface, overrides.bg ? (isDark ? blend(bg, '#FFFFFF', 0.04) : '#FFFFFF') : base.surface)
  const surface2 = hexOr(overrides.surface2, overrides.bg ? blend(surface, isDark ? '#FFFFFF' : '#000000', isDark ? 0.05 : 0.03) : base.surface2)
  const surface3 = overrides.bg || overrides.surface2 ? blend(surface2, isDark ? '#FFFFFF' : '#000000', isDark ? 0.05 : 0.04) : base.surface3
  const border = hexOr(overrides.border, overrides.bg || overrides.surface ? blend(surface, isDark ? '#FFFFFF' : '#000000', isDark ? 0.14 : 0.11) : base.border)
  const borderSoft = overrides.border || overrides.bg ? blend(surface, border, 0.55) : base.borderSoft
  // --raised (cards, composer, popovers) sits one step above --surface
  const raised = overrides.bg || overrides.surface ? (isDark ? blend(surface, '#FFFFFF', 0.04) : '#FFFFFF') : base.raised

  const surfaces = [bg, surface, raised, surface2, surface3]

  // Raw brand accent for this mode
  const rawAccent = hexOr(isDark ? (branding.accentColorDark || branding.accentColor) : branding.accentColor, '#FF3621')

  // 1. --accent (strokes, dots, active borders): must stand out on surfaces (>= 3:1)
  const accent = shiftUntilContrast(rawAccent, [bg, surface], isDark ? '#FFFFFF' : '#000000', 3.1)

  // 2. --accent-strong + --on-accent (filled CTA buttons)
  // Prefer white ink for classic brand buttons (charcoal, navy, red, orange, blue, purple);
  // switch to near-black ink only when the chosen accent is very bright (yellows/pastels)
  // or when dark mode lifts a near-black charcoal brand into a crisp light button.
  const rawLum = luminance(rawAccent)
  let onAccent = '#FFFFFF'
  let accentStrong = rawAccent

  if (isDark && rawLum < 0.18) {
    // Very dark brand color (e.g. Fast Shop #1B232B) on a dark UI:
    // lift into a crisp high-contrast light/tinted CTA with dark ink so it's unmistakable.
    onAccent = '#111418'
    accentStrong = shiftUntilContrast(blend(rawAccent, '#FFFFFF', 0.86), [onAccent], '#FFFFFF', 7.0)
  } else if (rawLum > 0.56) {
    // Bright brand color (e.g. yellow #FFD100, lime, bright cyan): keep true hue with dark ink.
    onAccent = '#111418'
    accentStrong = shiftUntilContrast(rawAccent, [onAccent], '#FFFFFF', 4.7)
  } else {
    // Standard vibrant or dark brand color with white ink (e.g. Natura/Assaí orange, Fast Shop charcoal in light mode, Databricks lava)
    onAccent = '#FFFFFF'
    // In dark mode, avoid button blending into dark surface; first ensure >= 1.8:1 vs surface if needed
    accentStrong = shiftUntilContrast(rawAccent, [onAccent], '#000000', 4.6, true)
  }

  // 3. --accent-soft (selected row / active tab background)
  const [ar, ag, ab] = hexToRgb(accent)
  const softAlpha = isDark ? 0.14 : 0.10
  const accentSoft = `rgba(${ar}, ${ag}, ${ab}, ${softAlpha})`

  // 4. --accent-text (small text in accent color on every surface AND over --accent-soft)
  const softOverSurfaces = surfaces.map((s) => compositeRgba(accent, softAlpha, s))
  const accentText = shiftUntilContrast(
    accent,
    [...surfaces, ...softOverSurfaces],
    isDark ? '#FFFFFF' : '#000000',
    4.6,
  )

  // 5. --link and --focus-ring
  const rawLink = hexOr(branding.linkColor, '')
  const link = rawLink
    ? shiftUntilContrast(rawLink, surfaces, isDark ? '#FFFFFF' : '#000000', 4.6)
    : base.link
  const focusRing = rawLink
    ? shiftUntilContrast(rawLink, surfaces, isDark ? '#FFFFFF' : '#000000', 3.2)
    : accent

  // 6. Ensure text/muted/faint stay AA if surfaces were customized
  const hasCustomSurfaces = Boolean(overrides.bg || overrides.surface || overrides.surface2 || overrides.border)
  const text = hasCustomSurfaces
    ? shiftUntilContrast(base.text, surfaces, isDark ? '#FFFFFF' : '#000000', 10)
    : base.text
  const muted = hasCustomSurfaces
    ? shiftUntilContrast(base.muted, surfaces, isDark ? '#FFFFFF' : '#000000', 5.0)
    : base.muted
  const faint = hasCustomSurfaces
    ? shiftUntilContrast(base.faint, surfaces, isDark ? '#FFFFFF' : '#000000', 4.6)
    : base.faint
  // the revamp's user bubble is the sunk surface, not a tint of the accent
  const bubbleUser = surface2

  // 7. Radii & Typography
  const radiusCta = branding.buttonRadius === 'pill' ? '9999px' : branding.buttonRadius === 'sharp' ? '4px' : '8px'
  const radiusControl = branding.buttonRadius === 'sharp' ? '4px' : '8px'

  const vars: Record<string, string> = {
    '--accent': accent,
    '--accent-strong': accentStrong,
    '--accent-soft': accentSoft,
    '--accent-text': accentText,
    '--on-accent': onAccent,
    // primary buttons, send, toast: the brand color (the default theme's ink becomes the customer's color)
    '--action': accentStrong,
    '--on-action': onAccent,
    '--focus-ring': focusRing,
    '--radius-cta': radiusCta,
    '--radius-control': radiusControl,
    '--font-heading': fontStackCss(branding.headingFont),
    '--font-body': fontStackCss(branding.bodyFont),
  }

  if (rawLink) vars['--link'] = link

  if (hasCustomSurfaces) {
    vars['--bg'] = bg
    vars['--surface'] = surface
    vars['--raised'] = raised
    vars['--surface-2'] = surface2
    vars['--surface-3'] = surface3
    vars['--border'] = border
    vars['--border-soft'] = borderSoft
    vars['--text'] = text
    vars['--muted'] = muted
    vars['--faint'] = faint
    vars['--bubble-user'] = bubbleUser
  }

  const ctaRatio = contrastRatio(onAccent, accentStrong)
  const ctaHoverRatio = contrastRatio(onAccent, hoverBrightness110(accentStrong))
  const accentTextRatio = Math.min(...[...surfaces, ...softOverSurfaces].map((s) => contrastRatio(accentText, s)))

  return {
    vars,
    contrast: {
      ctaRatio: Math.round(ctaRatio * 100) / 100,
      ctaHoverRatio: Math.round(ctaHoverRatio * 100) / 100,
      accentTextRatio: Math.round(accentTextRatio * 100) / 100,
    },
  }
}

/**
 * Every token a brand preview canvas reads (the admin tab's mini app), as `--pv-*` custom properties: the revamp base
 * palette with this brand's derived values on top. Scoped to the preview element, never to :root.
 */
export function previewThemeVars(branding: UiBranding, mode: 'light' | 'dark'): Record<string, string> {
  const base = mode === 'dark' ? BASE_DARK : BASE_LIGHT
  const { vars } = deriveThemeVars({ ...branding, enabled: true }, mode)
  return {
    '--pv-bg': vars['--bg'] || base.bg,
    '--pv-surface': vars['--surface'] || base.surface,
    '--pv-surface-2': vars['--surface-2'] || base.surface2,
    '--pv-border': vars['--border'] || base.border,
    '--pv-text': vars['--text'] || base.text,
    '--pv-muted': vars['--muted'] || base.muted,
    '--pv-accent': vars['--accent']!,
    '--pv-accent-strong': vars['--accent-strong']!,
    '--pv-accent-soft': vars['--accent-soft']!,
    '--pv-on-accent': vars['--on-accent']!,
    '--pv-radius-cta': vars['--radius-cta']!,
    '--pv-font-heading': vars['--font-heading']!,
    '--pv-font-body': vars['--font-body']!,
  }
}

/** Backdrop behind a logo thumbnail, so a white logo and a black one both stay visible (the base surfaces). */
export function logoBackdropHex(mode: 'light' | 'dark'): string {
  return mode === 'dark' ? BASE_DARK.surface : BASE_LIGHT.surface
}

/** All CSS custom properties that `deriveThemeVars` can ever write (for clean reset). */
export const BRAND_MANAGED_CSS_VARS = [
  '--accent',
  '--accent-strong',
  '--accent-soft',
  '--accent-text',
  '--on-accent',
  '--action',
  '--on-action',
  '--focus-ring',
  '--link',
  '--radius-cta',
  '--radius-control',
  '--font-heading',
  '--font-body',
  '--bg',
  '--surface',
  '--raised',
  '--surface-2',
  '--surface-3',
  '--border',
  '--border-soft',
  '--text',
  '--muted',
  '--faint',
  '--bubble-user',
] as const

// ---- the "AI" word follows each user's interface language ----
// An admin types (or the agent writes) "IA" / "AI", or a name ending in it ("Natura IA"); every user sees the word in
// her own UI language (`aiWord`: "AI" in en, "IA" in pt and es, from the `branding.aiWord` catalog key).
const AI_WORD_RE = /^(?:AI|IA)$/i
const TRAILING_AI_WORD_RE = /^(.*\S)\s+(?:AI|IA)$/

/** "IA" → aiWord; "Natura IA" → "Natura " + aiWord; anything else unchanged. */
export function localizeAiWord(text: string, aiWord: string): string {
  const s = (text || '').trim()
  if (!s || !aiWord) return s
  if (AI_WORD_RE.test(s)) return aiWord
  const m = TRAILING_AI_WORD_RE.exec(s)
  return m ? `${m[1]} ${aiWord}` : s
}

/** True when the label is only the AI word, i.e. the default the sidebar already shows next to a brand logo. */
export function isAiWord(text: string): boolean {
  return AI_WORD_RE.test((text || '').trim())
}

/**
 * The text next to the sidebar logo. An empty label (the default) shows the localized AI word beside a brand logo
 * ("natura" + "IA"), or the app name when there is no logo.
 */
export function brandSidebarLabel(branding: UiBranding, hasLogo: boolean, aiWord: string): string {
  if (!branding.enabled) return ''
  const raw = branding.sidebarTitle.trim()
  if (raw) return localizeAiWord(raw, aiWord)
  if (hasLogo) return aiWord
  return localizeAiWord(branding.appName, aiWord)
}

/**
 * The name the assistant shows as the author of a reply (message header, PDF title, notification): the app name the brand gave it, 'AI' localized like the sidebar
 * does; the product's own name when branding is off (or names nothing).
 */
export function brandAssistantName(branding: UiBranding, aiWord: string, fallback: string): string {
  if (!branding.enabled) return fallback
  return localizeAiWord(branding.appName, aiWord) || fallback
}

/** Picks the right logo data URL for a UI slot and color scheme. */
export function pickBrandLogo(
  branding: UiBranding,
  slot: 'sidebar' | 'hero' | 'mark' | 'favicon',
  mode: 'light' | 'dark',
): string | null {
  if (!branding.enabled) return null
  const isDark = mode === 'dark'
  if (slot === 'favicon') {
    return branding.favicon || branding.iconMark || branding.logoLight || branding.logoDark || null
  }
  if (slot === 'mark') {
    if (isDark) return branding.iconMark || branding.logoDark || branding.logoLight || null
    return branding.iconMark || branding.logoLight || branding.logoDark || null
  }
  if (slot === 'hero') {
    if (isDark) return branding.heroLogoDark || branding.logoDark || branding.heroLogoLight || branding.logoLight || null
    return branding.heroLogoLight || branding.logoLight || branding.heroLogoDark || branding.logoDark || null
  }
  // sidebar: with no wordmark, the brand's own icon beats the default AI Prism mark
  if (isDark) return branding.logoDark || branding.logoLight || branding.iconMark || null
  return branding.logoLight || branding.logoDark || branding.iconMark || null
}

/** Built-in curated quick presets inspired by real enterprise brands. */
export interface BrandPreset {
  id: string
  label: string
  accentColor: string
  defaultTheme: BrandThemeMode
  buttonRadius: BrandButtonRadius
  headingFont: string
  bodyFont: string
  welcomeTitleItalic?: boolean
}

export const BRAND_PRESETS: readonly BrandPreset[] = [
  { id: 'databricks', label: 'Databricks Lava', accentColor: '#FF3621', defaultTheme: 'dark', buttonRadius: 'rounded', headingFont: 'DM Sans', bodyFont: 'IBM Plex Sans' },
  { id: 'executive-charcoal', label: 'Executive Charcoal', accentColor: '#1B232B', defaultTheme: 'light', buttonRadius: 'rounded', headingFont: 'Playfair Display', bodyFont: 'IBM Plex Sans', welcomeTitleItalic: true },
  { id: 'warm-orange', label: 'Warm Tangerine', accentColor: '#F37021', defaultTheme: 'light', buttonRadius: 'pill', headingFont: 'Plus Jakarta Sans', bodyFont: 'IBM Plex Sans' },
  { id: 'royal-blue', label: 'Enterprise Blue', accentColor: '#0052CC', defaultTheme: 'light', buttonRadius: 'rounded', headingFont: 'DM Sans', bodyFont: 'IBM Plex Sans' },
  { id: 'forest-emerald', label: 'Emerald Green', accentColor: '#0F766E', defaultTheme: 'light', buttonRadius: 'pill', headingFont: 'Plus Jakarta Sans', bodyFont: 'IBM Plex Sans' },
  { id: 'deep-indigo', label: 'Modern Indigo', accentColor: '#4F46E5', defaultTheme: 'dark', buttonRadius: 'rounded', headingFont: 'Outfit', bodyFont: 'IBM Plex Sans' },
]
