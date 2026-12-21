// A spreadsheet's thumbnail (design-charts §5.6): plain SVG (no foreignObject), the first sheet's first table block, 8 rows by 6 columns, the header in the theme's
// accent role, text escaped and cut by a character budget. A chart glyph shows when the sheet has charts.
import type { DeckTemplate } from '../../../../shared/deckTheme.ts'
import { THUMB_H, THUMB_W } from '../../../../shared/thumbnails.ts'
import { clip, esc, thumbTheme } from './text.ts'

const ROWS = 8
const COLS = 6
const PAD = 16
const TITLE_H = 34
const HEAD_H = 28

type Rec = Record<string, unknown>
const rec = (v: unknown): Rec | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null)

/** The text a cell shows: a bare value or the `v` of a cell object. */
function cellText(raw: unknown): string {
  const o = rec(raw)
  const v = o ? o.v : raw
  return v == null ? '' : typeof v === 'object' ? '' : String(v)
}

export function composeSheetThumbnail(spec: unknown, template: DeckTemplate | null, title = ''): string | null {
  const sheet = rec(Array.isArray(rec(spec)?.sheets) ? (rec(spec)?.sheets as unknown[])[0] : null)
  if (!sheet) return null
  const blocks = Array.isArray(sheet.blocks) ? (sheet.blocks as unknown[]).map(rec).filter((b): b is Rec => !!b) : []
  const table = blocks.find((b) => b.kind === 'table')
  const heading = clip(String(blocks.find((b) => b.kind === 'title')?.text ?? title ?? sheet.name ?? ''), 48)
  const hasChart = blocks.some((b) => b.kind === 'chart') || (Array.isArray(sheet.charts) && sheet.charts.length > 0)
  const th = thumbTheme(template)
  const columns = (Array.isArray(table?.columns) ? (table?.columns as unknown[]) : []).slice(0, COLS).map((c) => rec(c) ?? {})
  const rows = Array.isArray(table?.rows) ? (table?.rows as unknown[]).slice(0, ROWS) : []
  const colW = (THUMB_W - PAD * 2) / Math.max(columns.length, 1)
  const budget = Math.max(4, Math.floor(colW / 7.2))
  const rowH = Math.floor((THUMB_H - PAD * 2 - TITLE_H - HEAD_H) / ROWS)
  const top = PAD + TITLE_H
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${THUMB_W}" height="${THUMB_H}" viewBox="0 0 ${THUMB_W} ${THUMB_H}" font-family="${esc(th.bodyStack)}" font-size="13">`,
    `<rect width="${THUMB_W}" height="${THUMB_H}" fill="${esc(th.background)}"/>`,
    `<text x="${PAD}" y="${PAD + 20}" font-size="18" font-weight="700" fill="${esc(th.heading)}" font-family="${esc(th.headingStack)}">${esc(heading)}</text>`,
  ]
  if (hasChart) {
    // a bar-chart glyph, top right
    const x = THUMB_W - PAD - 28
    out.push(`<g fill="${esc(th.accent)}"><rect x="${x}" y="${PAD + 10}" width="6" height="12"/><rect x="${x + 10}" y="${PAD + 4}" width="6" height="18"/><rect x="${x + 20}" y="${PAD + 14}" width="6" height="8"/></g>`)
  }
  if (columns.length) {
    out.push(`<rect x="${PAD}" y="${top}" width="${THUMB_W - PAD * 2}" height="${HEAD_H}" fill="${esc(th.accent)}"/>`)
    columns.forEach((c, i) => {
      out.push(`<text x="${PAD + i * colW + 8}" y="${top + 19}" font-weight="700" fill="${esc(th.onAccent)}">${esc(clip(String(c.header ?? c.key ?? ''), budget))}</text>`)
    })
    rows.forEach((row, r) => {
      const y = top + HEAD_H + r * rowH
      if (r % 2 === 1) out.push(`<rect x="${PAD}" y="${y}" width="${THUMB_W - PAD * 2}" height="${rowH}" fill="${esc(th.accentSoft)}"/>`)
      const rowRec = rec(row)
      columns.forEach((c, i) => {
        const raw = Array.isArray(row) ? row[i] : rowRec ? rowRec[String(c.key ?? c.header ?? '')] : undefined
        const text = clip(cellText(raw), budget)
        if (text) out.push(`<text x="${PAD + i * colW + 8}" y="${y + rowH / 2 + 4}" fill="${esc(th.bodyText)}">${esc(text)}</text>`)
      })
      out.push(`<rect x="${PAD}" y="${y + rowH - 1}" width="${THUMB_W - PAD * 2}" height="1" fill="${esc(th.hairline)}"/>`)
    })
  }
  out.push('</svg>')
  return out.join('')
}
