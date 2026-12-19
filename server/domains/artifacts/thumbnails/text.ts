// Small helpers the plain-SVG thumbnails (spreadsheet, document) share: escaping, a character budget, line wrapping and the theme's font stack.
import { resolveDeckTheme } from '../../../../shared/deckTheme.ts'
import type { DeckTemplate } from '../../../../shared/deckTheme.ts'

// eslint-disable-next-line no-control-regex
const XML_ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g

export const esc = (s: unknown): string =>
  String(s ?? '')
    .replace(XML_ILLEGAL, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

/** `s` cut to `max` characters with an ellipsis. */
export const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…` : s)

/** Words packed into lines of at most `width` characters (a longer word is cut), at most `maxLines` lines; the last one is clipped when text remains. */
export function wrap(text: string, width: number, maxLines: number): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)
  const lines: string[] = []
  let cur = ''
  for (const w of words) {
    const word = w.length > width ? clip(w, width) : w
    if (cur && cur.length + 1 + word.length > width) {
      lines.push(cur)
      cur = word
      if (lines.length === maxLines) break
    } else cur = cur ? `${cur} ${word}` : word
  }
  if (lines.length < maxLines && cur) lines.push(cur)
  const used = lines.join(' ').length
  if (lines.length === maxLines && used < words.join(' ').length) lines[maxLines - 1] = clip(`${lines[maxLines - 1]}…`, width)
  return lines
}

/** The theme a plain thumbnail wears: the DS roles (never a fixed brand) and its font stack with a system fallback. */
export function thumbTheme(template: DeckTemplate | null | undefined) {
  const t = resolveDeckTheme(template)
  const stack = (f: string | undefined) => `${f ? `'${String(f).replace(/['"<>&\\]/g, '')}', ` : ''}system-ui, -apple-system, 'Segoe UI', sans-serif`
  return { ...t, headingStack: stack(t.headingFont), bodyStack: stack(t.bodyFont) }
}
