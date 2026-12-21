// Same-origin proxy for the curated brand fonts (white-label branding).
//
// The enforced egress CSP (server/securityHeaders.ts) opens font-src and style-src to 'self' (plus admin-approved
// origins) only, so the browser cannot load fonts.googleapis.com directly. The server fetches the stylesheet for
// CURATED fonts only (never an arbitrary family or URL), rewrites every fonts.gstatic.com file URL to
// /api/branding/fonts/<path>, and serves the font files through the same allowlist. Both are cached in memory:
// the curated catalog bounds the set (a few hundred KB per family).

import { buildGoogleFontsUrl, fontSpecOf } from '../shared/branding.ts'
import { safeGet } from './domains/web/web.ts'

type Fetcher = typeof safeGet

// Google picks the font format from the User-Agent: a current browser UA yields woff2.
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
const GSTATIC = 'https://fonts.gstatic.com/'
const FILE_PATH_RE = /^s\/[a-z0-9]+\/v\d+\/[A-Za-z0-9_-]+\.woff2$/
const MAX_CSS_BYTES = 256 * 1024
const MAX_FONT_BYTES = 2 * 1024 * 1024
const MAX_CACHED_FILES = 400

const cssCache = new Map<string, string>()
const fileCache = new Map<string, Buffer>()

/** Curated family names that need a download (bundled fonts and unknown names are dropped), deduped, at most 2. */
export function curatedFontFamilies(raw: unknown): string[] {
  const list = (Array.isArray(raw) ? raw : [raw]).filter((v): v is string => typeof v === 'string').slice(0, 4)
  const out: string[] = []
  for (const name of list) {
    const spec = fontSpecOf(name)
    if (spec.name.toLowerCase() !== name.trim().toLowerCase() || !spec.googleFamily) continue
    if (!out.includes(spec.name)) out.push(spec.name)
  }
  return out.slice(0, 2)
}

/** The stylesheet for these curated families, with every font file pointing at the same-origin proxy. */
export async function brandFontsCss(families: string[], fetcher: Fetcher = safeGet): Promise<string> {
  if (!families.length) return ''
  const key = families.join('|')
  const hit = cssCache.get(key)
  if (hit !== undefined) return hit
  const url = buildGoogleFontsUrl(families[0]!, families[1] || families[0]!)
  if (!url) return ''
  const res = await fetcher(url, { headers: { 'user-agent': BROWSER_UA, accept: 'text/css,*/*;q=0.1' }, timeoutMs: 8000, maxBytes: MAX_CSS_BYTES })
  if (res.status !== 200) throw new Error(`fonts stylesheet answered HTTP ${res.status}`)
  const css = res.body
    .toString('utf8')
    // only the file URLs survive; anything else (an @import, another host) is dropped with its declaration
    .replace(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g, (_m, u: string) => {
      const path = u.startsWith(GSTATIC) ? u.slice(GSTATIC.length) : ''
      return FILE_PATH_RE.test(path) ? `url(/api/branding/fonts/${path})` : 'url(about:invalid)'
    })
    .replace(/@import[^;]*;/g, '')
  cssCache.set(key, css)
  return css
}

/** One font file from fonts.gstatic.com (allowlisted path shape only); null when the path is not one. */
export async function brandFontFile(path: string, fetcher: Fetcher = safeGet): Promise<Buffer | null> {
  if (!FILE_PATH_RE.test(path)) return null
  const hit = fileCache.get(path)
  if (hit) return hit
  const res = await fetcher(GSTATIC + path, { headers: { 'user-agent': BROWSER_UA }, timeoutMs: 10000, maxBytes: MAX_FONT_BYTES })
  if (res.status !== 200) throw new Error(`font file answered HTTP ${res.status}`)
  if (fileCache.size >= MAX_CACHED_FILES) fileCache.delete(fileCache.keys().next().value as string)
  fileCache.set(path, res.body)
  return res.body
}

/** Test hook. */
export function clearBrandFontCache(): void {
  cssCache.clear()
  fileCache.clear()
}
