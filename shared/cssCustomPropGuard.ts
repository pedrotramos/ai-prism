// No custom property of a slide document carries a foreign URL (design-slides §4.6, QA r2).
//
// `--x:url(https://…)` fetches nothing by itself, but any `var(--x)` elsewhere in the slide (a surface copied from a specimen, the model's own rule, a DS class) turns it
// into a request the browser makes with no click. The persisted-deck sanitizer already strips remote url() from every <style> and attribute (server/sanitizeDsHtml.ts);
// this guard sits in the document builder (shared/slideDocument.ts) so the live preview, which shows a slide before it is persisted, and every other surface, is covered
// whatever the slide's origin.
//
// It reads CSS the way a browser does: comments and escapes are decoded before a property name is judged (`\2d\2d x` is `--x`), and the URLs of a value are the ones
// the CSS tokenizer of shared/cssUrls.ts finds (`u\72l(` counts, a bad-url loads nothing). A declaration it cannot vouch for is dropped, never repaired.
import { decodeHTMLAttribute } from 'entities/decode'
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
  const value = seg.slice(colon + 1)
  return cssValueFetchesForeign(value)
}

// C0 control characters other than tab, LF, FF and CR, and DEL: nothing in a slide's CSS needs one, and a reader that disagrees with the browser about what one
// does (is it whitespace? a separator? dropped?) could see another declaration than the one the browser applies. Fail closed (D124): there is no substituting and
// restoring, the text that holds one is dropped whole.
const CONTROL = /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/
// one CSS escape as the spec reads it: a backslash, then at most 6 hex digits and one optional whitespace (a 7th hex character is a literal), or any one other character
const CSS_ESCAPE = /\\([0-9a-f]{1,6})(?:\r\n|[ \t\r\n\f])?|\\[^\r\n\f0-9a-f]/giy // sticky: it reads only AT lastIndex, so a miss costs O(1), never a scan to the end
/**
 * True when a CSS escape outside a comment is U+0000 (`\0`, `\000000 `, `\000000a`): the decoder maps it to U+FFFD, which would hide it. Escapes are read left to
 * right, so `\\0` (an escaped backslash) is not one. Comment bodies are skipped by the tokenizer's rules (an escape or a string hides a `/*`; an unterminated comment
 * runs to the end): a comment is inert, so an escaped NUL in one must not empty a stylesheet. One pass.
 */
function hasNulEscape(css: string): boolean {
  const n = css.length
  let quote = ''
  for (let i = 0; i < n; i++) {
    const c = css[i]!
    if (c === '\\') {
      CSS_ESCAPE.lastIndex = i
      const m = CSS_ESCAPE.exec(css)
      if (m) {
        if (m[1] !== undefined && parseInt(m[1], 16) === 0) return true
        i += m[0].length - 1
      } else i++ // a backslash before a newline (or the end): not an escape the scanner reads
    } else if (quote) {
      if (c === quote || c === '\n' || c === '\f' || c === '\r') quote = '' // a string ends at its quote or, unterminated, at the newline
    } else if (c === '"' || c === "'") quote = c
    else if (c === '/' && css[i + 1] === '*') {
      const e = css.indexOf('*/', i + 2)
      if (e < 0) return false
      i = e + 1
    }
  }
  return false
}

/** True when the CSS text holds a control character, written raw or as a CSS escape (`\1 `, `\000001 `, `\7f `, `\0`). */
export function hasControlChars(css: string): boolean {
  return CONTROL.test(css) || (css.indexOf('\\') >= 0 && (hasNulEscape(css) || CONTROL.test(decodeCssEscapes(css))))
}

/**
 * The CSS with every custom-property declaration (and @property `initial-value`) that fetches a foreign URL removed, wherever it is nested (@media, @supports…).
 * One pass: each character is looked at once. Returns the same string when nothing was dropped. CSS that holds a control character (see hasControlChars) is dropped
 * whole (''): the declaration boundaries of such a text are the ones a control character could hide.
 */
export function stripRemoteCustomPropsCss(css: string): string {
  if (!css) return css
  if (hasControlChars(css)) return ''
  if (!/[-\\]/.test(css)) return css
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

// A character reference left in a decoded attribute value (`&name;` that is not in the HTML table, `&#` that is not a number): the browser keeps it as text, but a
// reader that disagrees with the browser about what it is could see something else, so the whole style attribute is dropped (fail closed, D124). `&ampx=1` (no
// semicolon, not a reference in an attribute) is plain text and stays.
const RESIDUAL_REF = /&(?:#|[A-Za-z][A-Za-z0-9]*;)/

/** An attribute value as the HTML spec decodes it: every named reference (the legacy ones without a semicolon too, as attribute context allows) and every numeric one. */
export function decodeEntities(v: string): string {
  return v.indexOf('&') < 0 ? v : decodeHTMLAttribute(v)
}

const encodeAttr = (v: string): string => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

const isWs = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f'

/**
 * Slide HTML with the guard applied to every <style> block (closed or not) and to every `style` attribute, read the way the HTML tokenizer reads a start tag:
 * double-quoted, single-quoted and unquoted values, any case of the name, whitespace or `/` around it, entities decoded. Comments, end tags, `<script>` text and text
 * that merely looks like a tag are skipped. One pass; `ops` (when given) counts its steps so a test can assert linear work. Returns the same string when nothing was dropped.
 */
export function stripRemoteCustomProps(html: string, ops?: { n: number }): string {
  if (!html || !/[-\\&\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(html)) return html
  const n = html.length
  const tick = (): void => {
    if (ops) ops.n++
  }
  const parts: string[] = []
  let last = 0 // html[last..] is not yet in parts
  let changed = false
  const replace = (from: number, to: number, text: string): void => {
    parts.push(html.slice(last, from), text)
    last = to
    changed = true
  }
  // the end of a raw-text element's content: the next `</name` followed by whitespace, `/` or `>`; the end of the document when there is none
  const rawEnd = (name: string, from: number): number => {
    const re = new RegExp(`</${name}(?=[\\s/>]|$)`, 'gi')
    re.lastIndex = from
    const m = re.exec(html)
    return m ? m.index : n
  }
  let i = 0
  while (i < n) {
    tick()
    const lt = html.indexOf('<', i)
    if (lt < 0) break
    i = lt + 1
    const c = html[i] ?? ''
    if (c === '!' || c === '?') {
      // comment, doctype, processing instruction: to its end
      const end = html.startsWith('<!--', lt) ? html.indexOf('-->', lt + 4) : html.indexOf('>', i)
      i = end < 0 ? n : end + (html.startsWith('<!--', lt) ? 3 : 1)
      continue
    }
    if (c === '/') {
      const end = html.indexOf('>', i)
      i = end < 0 ? n : end + 1
      continue
    }
    if (!/[a-zA-Z]/.test(c)) continue // a `<` in text
    // tag name
    const nameStart = i
    while (i < n && !isWs(html[i]!) && html[i] !== '/' && html[i] !== '>') {
      tick()
      i++
    }
    const tag = html.slice(nameStart, i).toLowerCase()
    // attributes
    for (;;) {
      tick()
      while (i < n && (isWs(html[i]!) || html[i] === '/')) {
        tick()
        i++
      }
      if (i >= n) break
      if (html[i] === '>') {
        i++
        break
      }
      const attrStart = i
      i++ // a first `=` is part of the name, as in the spec
      while (i < n && !isWs(html[i]!) && html[i] !== '/' && html[i] !== '>' && html[i] !== '=') {
        tick()
        i++
      }
      const attr = html.slice(attrStart, i).toLowerCase()
      let j = i
      while (j < n && isWs(html[j]!)) {
        tick()
        j++
      }
      if (html[j] !== '=') continue // a valueless attribute: the next one starts at i
      j++
      while (j < n && isWs(html[j]!)) {
        tick()
        j++
      }
      const q = html[j]
      let vStart = j
      let vEnd: number
      if (q === '"' || q === "'") {
        vStart = j + 1
        const e = html.indexOf(q, vStart)
        vEnd = e < 0 ? n : e
        j = e < 0 ? n : e + 1
      } else {
        while (j < n && !isWs(html[j]!) && html[j] !== '>') {
          tick()
          j++
        }
        vEnd = j
      }
      if (attr === 'style') {
        const raw = html.slice(vStart, vEnd)
        if (CONTROL.test(raw) || /[-\\&]/.test(raw)) {
          const decoded = decodeEntities(raw)
          const from = attrStart
          // a numeric reference the spec replaces with U+FFFD (&#0;, a surrogate, past U+10FFFF) was something else on the wire: also not benign
          if (hasControlChars(decoded) || RESIDUAL_REF.test(decoded) || (decoded.indexOf('\ufffd') >= 0 && raw.indexOf('\ufffd') < 0)) {
            replace(from, j, '') // the whole attribute goes: nothing of it is rewritten
          } else {
            const clean = stripRemoteCustomPropsCss(decoded)
            if (clean !== decoded) replace(q === '"' || q === "'" ? vStart - 1 : vStart, j, `"${encodeAttr(clean)}"`) // the value, its quotes included, becomes a double-quoted one
          }
        }
      }
      i = j
    }
    if (tag === 'style' || tag === 'script') {
      const end = rawEnd(tag, i)
      if (tag === 'style') {
        const css = html.slice(i, end)
        const clean = stripRemoteCustomPropsCss(css)
        if (clean !== css) replace(i, end, clean)
      }
      i = end
    }
  }
  if (!changed) return html
  parts.push(html.slice(last))
  return parts.join('')
}
