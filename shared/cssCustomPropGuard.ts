// No custom property of a slide document carries a foreign URL (design-slides §4.6, QA r2).
//
// `--x:url(https://…)` fetches nothing by itself, but any `var(--x)` elsewhere in the slide (a surface copied from a specimen, the model's own rule, a DS class) turns it
// into a request the browser makes with no click. The persisted-deck sanitizer already strips remote url() from every <style> and attribute (server/sanitizeDsHtml.ts);
// this guard sits in the document builder (shared/slideDocument.ts) so the live preview, which shows a slide before it is persisted, and every other surface, is covered
// whatever the slide's origin.
//
// It reads CSS the way a browser does: comments and escapes are decoded before a property name is judged (`\2d\2d x` is `--x`), and the URLs of a value are the ones
// the CSS tokenizer of shared/cssUrls.ts finds (`u\72l(` counts, a bad-url loads nothing). A declaration it cannot vouch for is dropped, never repaired.
import { cssUrlsOf } from './cssUrls.ts'

/** The text of CSS as a browser reads identifiers: comments removed, `\72` / `\000072 ` / `\u` escapes decoded (CSS Syntax §4: 1–6 hex digits and one optional whitespace). */
export function decodeCssEscapes(v: string): string {
  return v
    .replace(/\/\*[\s\S]*?(\*\/|$)/g, '')
    .replace(/\\([0-9a-f]{1,6})(\r\n|[ \t\r\n\f])?|\\([^\r\n\f0-9a-f])/gi, (_m, hex: string | undefined, _ws, ch: string | undefined) => {
      if (ch !== undefined) return ch
      const cp = parseInt(hex as string, 16)
      return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? '�' : String.fromCodePoint(cp)
    })
}

// functions that load an image or a document by themselves, whatever their argument: not something a custom property of a slide needs
const FETCHING_FUNCTION = /(?:^|[^a-z0-9_-])(?:src|image|cross-fade|element|paint|-webkit-cross-fade|-webkit-image-set|image-set)\s*\(/i

/** True when the value, read as a browser reads it, can make a fetch for something that is not a data: URL. */
export function cssValueFetchesForeign(value: string): boolean {
  const urls = cssUrlsOf(value)
  if (urls.some((u) => !/^data:/i.test(u.trim()))) return true
  const text = decodeCssEscapes(value)
  // every `url(` spelled must have been seen by the tokenizer as a data: URL: a spelling it did not see is not vouched for
  if ((text.match(/(?:^|[^a-z0-9_-])url\s*\(/gi) || []).length !== urls.length) return true
  return FETCHING_FUNCTION.test(text)
}

// the index of the first top-level `:` of a declaration, or -1 (comments, strings and escapes skipped)
function colonOf(seg: string): number {
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!
    if (c === '\\') i++
    else if (c === '/' && seg[i + 1] === '*') {
      const e = seg.indexOf('*/', i + 2)
      if (e < 0) return -1
      i = e + 1
    } else if (c === ':') return i
  }
  return -1
}

/** One declaration (`name:value`) is a custom property, or an @property default, that fetches a foreign URL. */
function isRemoteCustomDecl(seg: string): boolean {
  const colon = colonOf(seg)
  if (colon < 0) return false
  const name = decodeCssEscapes(seg.slice(0, colon)).trim().toLowerCase()
  if (!name.startsWith('--') && name !== 'initial-value') return false
  return cssValueFetchesForeign(seg.slice(colon + 1))
}

/**
 * The CSS with every custom-property declaration (and @property `initial-value`) that fetches a foreign URL removed, wherever it is nested (@media, @supports…).
 * One pass: each character is looked at once. Returns the same string when nothing was dropped.
 */
export function stripRemoteCustomPropsCss(css: string): string {
  if (!css || !/[-\\]/.test(css)) return css
  let out = ''
  let segStart = 0
  let depth = 0
  let changed = false
  const n = css.length
  const flush = (end: number, delim: string): void => {
    const seg = css.slice(segStart, end)
    if (delim !== '{' && isRemoteCustomDecl(seg)) {
      changed = true
      out += delim
    } else out += seg + delim
    segStart = end + 1
  }
  for (let i = 0; i < n; i++) {
    const c = css[i]!
    if (c === '\\') i++
    else if (c === '/' && css[i + 1] === '*') {
      const e = css.indexOf('*/', i + 2)
      if (e < 0) break
      i = e + 1
    } else if (c === '"' || c === "'") {
      for (i++; i < n && css[i] !== c; i++) if (css[i] === '\\') i++
    } else if (c === '(') depth++
    else if (c === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && (c === ';' || c === '{' || c === '}')) flush(i, c)
  }
  if (segStart < n) {
    const seg = css.slice(segStart)
    if (isRemoteCustomDecl(seg)) changed = true
    else out += seg
  }
  return changed ? out : css
}

const ENTITY: Record<string, string> = { quot: '"', apos: "'", amp: '&', lt: '<', gt: '>' }
function decodeEntities(v: string): string {
  return v.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));?/gi, (m, hex?: string, dec?: string, name?: string) => {
    if (name) return ENTITY[name.toLowerCase()] ?? m
    const cp = hex ? parseInt(hex, 16) : parseInt(dec as string, 10)
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m
  })
}
const encodeAttr = (v: string): string => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

/** Slide HTML with the guard applied to every <style> block (closed or not) and every style attribute. Returns the same string when nothing was dropped. */
export function stripRemoteCustomProps(html: string): string {
  if (!html || !/[-\\]/.test(html)) return html
  const blocks = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\b[^>]*>|$)/gi, (_m, open: string, css: string, close: string) => open + stripRemoteCustomPropsCss(css) + close)
  return blocks.replace(/(\sstyle\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, (m, pre: string, dq?: string, sq?: string) => {
    const raw = dq ?? sq ?? ''
    if (!/[-\\&]/.test(raw)) return m
    const decoded = decodeEntities(raw)
    const clean = stripRemoteCustomPropsCss(decoded)
    return clean === decoded ? m : `${pre}"${encodeAttr(clean)}"`
  })
}
