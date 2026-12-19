// A document's thumbnail (design-charts §5.6): plain SVG, the title in the heading role, then about 8 lines of body from marked's lexer with the markdown stripped
// (headings are bigger). It shows the top of the page in the 16:9 frame.
import { Lexer } from 'marked'
import type { Token, Tokens } from 'marked'
import type { DeckTemplate } from '../../../../shared/deckTheme.ts'
import { THUMB_H, THUMB_W } from '../../../../shared/thumbnails.ts'
import { clip, esc, thumbTheme, wrap } from './text.ts'

const BODY_LINES = 8
const PAD = 24
/** the lexer reads at most this much of the markdown: the card shows the top of the page */
const READ_CHARS = 6000

/** The plain text of an inline token tree: no emphasis marks, no link syntax, no HTML. */
function plain(tokens: Token[] | undefined, fallback = ''): string {
  if (!tokens) return fallback
  return tokens
    .map((t) => {
      if (t.type === 'html' || t.type === 'image') return ''
      const inner = (t as { tokens?: Token[] }).tokens
      if (inner) return plain(inner)
      return String((t as { text?: string }).text ?? '')
    })
    .join('')
}

interface Line { text: string; big: boolean }

function lines(markdown: string, title: string): Line[] {
  const out: Line[] = []
  let first = true
  for (const t of new Lexer().lex(markdown.slice(0, READ_CHARS))) {
    if (out.length >= BODY_LINES) break
    if (t.type === 'heading') {
      const text = plain((t as Tokens.Heading).tokens, (t as Tokens.Heading).text).trim()
      if (first && text.toLowerCase() === title.trim().toLowerCase()) {
        first = false
        continue
      }
      if (text) out.push({ text, big: true })
    } else if (t.type === 'paragraph' || t.type === 'text') {
      const text = plain((t as Tokens.Paragraph).tokens, (t as Tokens.Paragraph).text).trim()
      if (text) out.push({ text, big: false })
    } else if (t.type === 'list') {
      for (const item of (t as Tokens.List).items) out.push({ text: `• ${plain(item.tokens.flatMap((x) => (x as { tokens?: Token[] }).tokens ?? []), item.text).trim()}`, big: false })
    } else if (t.type === 'blockquote' || t.type === 'code') {
      const text = String((t as { text?: string }).text ?? '').trim()
      if (text) out.push({ text, big: false })
    }
    first = false
  }
  return out
}

export function composeDocumentThumbnail(title: string, markdown: string, template: DeckTemplate | null): string | null {
  if (typeof markdown !== 'string' || !markdown.trim()) return null
  const th = thumbTheme(template)
  const heading = clip(String(title ?? '').trim(), 60)
  const body = lines(markdown, heading)
  if (!heading && !body.length) return null
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${THUMB_W}" height="${THUMB_H}" viewBox="0 0 ${THUMB_W} ${THUMB_H}" font-family="${esc(th.bodyStack)}">`,
    `<rect width="${THUMB_W}" height="${THUMB_H}" fill="${esc(th.background)}"/>`,
  ]
  let y = PAD + 24
  if (heading) {
    out.push(`<text x="${PAD}" y="${y}" font-size="26" font-weight="700" fill="${esc(th.heading)}" font-family="${esc(th.headingStack)}">${esc(heading)}</text>`)
    y += 20
  }
  let used = 0
  for (const l of body) {
    if (used >= BODY_LINES) break
    const size = l.big ? 18 : 14
    const [text] = wrap(l.text, l.big ? 52 : 78, 1)
    used++
    y += l.big ? 14 : 8
    y += size + 6
    if (y > THUMB_H - 12) break
    out.push(`<text x="${PAD}" y="${y}" font-size="${size}"${l.big ? ' font-weight="700"' : ''} fill="${esc(l.big ? th.heading : th.bodyText)}">${esc(text ?? '')}</text>`)
  }
  out.push('</svg>')
  return out.join('')
}
