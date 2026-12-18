// A choropleth in a sheet (charts C4, design-charts §5.5): the table is the map's data, a native colorScale paints the value column, and
// the workbook gains a geographic key column and an attribution note. It is not an OOXML chart part, like the heatmap.
//
// `matchSheetCategory` is shared by the sanitizer (a choropleth over a column that is not geography is dropped: the table stays) and the
// exporter. `withGeoKeys` runs on the sanitized spec just before the workbook is built: it APPENDS the key column (the model's literal A1
// references and chart column indices never shift) and one attribution note at the end of the sheet (block indices never shift).
import { matchGeo, type GeoMatch } from '../shared/geo/match.ts'
import { loadGeoKeyIndex } from './geoKeys.ts'

// `any`: sanitized spreadsheet JSON; shapes were validated by sanitizeSpreadsheet
type Json = any

export const GEO_KEY_HEADER = 'Chave geográfica'
export const GEO_ATTRIBUTION = 'Fonte da geografia: Natural Earth (países) · IBGE (estados e municípios). Chaves: ISO 3166 alfa-3, BR-UF e código IBGE.'

const cellValue = (c: Json): unknown => (c && typeof c === 'object' && !Array.isArray(c) ? c.v : c)
const rowCells = (table: Json, row: Json): Json[] => (Array.isArray(row) ? row : (table.columns || []).map((col: Json) => (col.key ? row?.[col.key] : undefined)))

/** How the category column of a table block reads as regions (null when it does not reach 80%, or when the geodata is unavailable). */
export function matchSheetCategory(table: Json, categoryColumn: number): GeoMatch | null {
  const index = loadGeoKeyIndex()
  if (!index || !table?.rows?.length) return null
  const labels = table.rows.map((r: Json) => {
    const v = cellValue(rowCells(table, r)[categoryColumn])
    return typeof v === 'string' || typeof v === 'number' ? v : ''
  })
  return matchGeo(index, labels, { column: String(table.columns?.[categoryColumn]?.header ?? '') })
}

/** A copy of the spec with a key column on each table a choropleth reads, and one attribution note per sheet that has a choropleth. */
export function withGeoKeys<T extends { sheets?: Json[] }>(spec: T): T {
  if (!spec.sheets?.some((s: Json) => s.charts?.some((c: Json) => c.kind === 'choropleth'))) return spec
  const sheets = spec.sheets.map((sheet: Json) => {
    const charts: Json[] = sheet.charts || []
    if (!charts.some((c) => c.kind === 'choropleth')) return sheet
    const blocks: Json[] = [...(sheet.blocks || [])]
    const done = new Set<number>()
    const out = charts.map((ch: Json) => {
      if (ch.kind !== 'choropleth') return ch
      const table = blocks[ch.tableBlock]
      if (table?.kind !== 'table') return ch
      const m = matchSheetCategory(table, ch.categoryColumn)
      if (!m) return ch
      if (!done.has(ch.tableBlock)) {
        done.add(ch.tableBlock)
        blocks[ch.tableBlock] = {
          ...table,
          columns: [...table.columns, { header: GEO_KEY_HEADER, format: 'text', role: 'normal' }],
          rows: table.rows.map((r: Json, i: number) => [...rowCells(table, r), m.keys[i] ?? '']),
        }
      }
      // rows with no key (a collision loser, or a label that is no region) stay in the table but are not on the map: the colour scale skips them
      return { ...ch, geoSkipRows: m.keys.flatMap((k, i) => (k ? [] : [i])) }
    })
    if (done.size) blocks.push({ kind: 'note', text: GEO_ATTRIBUTION })
    return { ...sheet, blocks, charts: out }
  })
  return { ...spec, sheets }
}
