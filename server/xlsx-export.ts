// Renders a sanitized `spreadsheet` spec (see sanitizeSpreadsheet in blocks.js)
// into a real .xlsx buffer. ExcelJS writes the data/formulas/formatting/styles
// rock-solid, but it does NOT emit native Excel charts (no addChart in v4). So
// when a sheet declares charts we post-process the .xlsx zip (it's OOXML) and
// inject the chart/drawing parts by hand, wired to the actual cell ranges — the
// result is a genuine, editable, live-linked Excel chart, not a picture.
//
// A sheet is an ordered list of BLOCKS (title/note/section/table/spacer) so one
// tab can stack several tables under labelled bands — matching the reference
// (a "Resumo" tab with RESUMO GERAL + DESPESAS POR CATEGORIA + RECEITAS...).
//
// FORMULAS ARE REFERENCED BY NAME, NEVER BY ABSOLUTE A1. The model has no way
// to know which grid row a table lands on (titles/notes/sections/spacers shift
// everything), so hand-authored "=B14-C14" was chronically off-by-a-row and
// produced silently-wrong numbers. Instead the model writes position-free
// tokens — [@Coluna] (same-row sibling), [#nome] (a named cell), [Aba!Coluna]
// (a whole data column) — and THIS module resolves them to the exact A1 refs
// after it knows where every block actually landed. See resolveFormulaTokens.
//
// Cell colouring is driven by a fixed role→style legend (input/key/formula/
// link) resolved from the selected design system — never painted cell-by-cell
// by the model, exactly like the deck theme tokens. Numbers are model/user-
// authored (SPREADSHEET_POLICY governs honesty); this only lays out + resolves.
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { resolveDeckTheme, blend, contrastOn } from '../shared/deckTheme.js'
import type { DeckTemplate } from '../shared/deckTheme.js'
import { resolveFormula, colKey } from '../shared/sheetModel.js'
import { INSTRUCTIONS_SHEET_NAME, instructionsSheetName } from '../shared/sheetInstructions.js'
import { withGeoKeys } from './sheetGeo.ts'
import { cellNumber, cellValue, chartSpaceXml, exportPlan, sheetChartSpec, skippedRows, type OoxmlRefs, type OoxmlSeriesRef } from './chartOoxml.ts'
import { validateChartSpec } from '../shared/chartSpecValidate.ts'
import { waterfallSteps } from '../shared/chartDerive.ts'
import { chartThemeFromTemplate, type ChartTemplate, type ChartTheme } from '../shared/chart/theme.ts'
import type { ChartFormat, ChartSpec } from '../shared/chartSpec.ts'
import { rasterizeChart } from './chartRaster.ts'

// The spec is sanitized model output (sanitizeSpreadsheet in blocks.js): these
// describe only the fields this module reads, loosely, like the sanitizer's shape.
interface XColumn {
  header?: string
  key?: string
  role?: string
  format?: string
  dropdown?: unknown
}
interface XBlock {
  kind: string
  text?: string
  columns?: XColumn[]
  rows?: unknown[]
  headerless?: boolean
}
interface XChartSpec {
  kind?: string
  title?: string
  tableBlock?: number
  categoryColumn?: number | null
  valueColumns?: number[]
  /** choropleth: table row indices with no geographic key; the colour scale skips them (server/sheetGeo.ts) */
  geoSkipRows?: number[]
  /** v2 (charts CH7): the model's ChartFormat; its presence, or a kind that is not a v1 kind, makes this a v2 chart */
  format?: unknown
}
interface XSheet {
  name: string
  blocks?: XBlock[]
  freeze?: { row?: number; col?: number }
  purpose?: string
  charts?: XChartSpec[]
}
interface XSpec {
  sheets: XSheet[]
  instructions?: unknown
}
interface RoleStyle {
  fill: string | null
  fontColor: string
}
interface SheetTheme {
  titleFill: string
  titleFont: string
  sectionFill: string
  sectionFont: string
  headerFill: string
  headerFont: string
  roleStyles: Record<string, RoleStyle>
  roleMeaning: Record<string, string>
  chartColors: string[]
  heatLow: string
  heatHigh: string
}
interface TableGeomX {
  headerRow: number
  dataStart: number
  rowCount: number
  colCount: number
}
interface ResolvedChart {
  kind?: string
  title: string
  cells: string
  cat: string
  series: { name: string; val: string }[]
  categoryCount: number
  anchor?: { col: number; row: number; w: number; h: number }
  /** v2: the chart part is compiled from a spec (chartSpaceXml); absent for a v1 chart (chartXml) */
  v2?: { spec: ChartSpec; refs: OoxmlRefs; theme: ChartTheme }
  /** v2: the text under the chart (annotations Excel cannot draw), or the note that the type is not drawn */
  caption?: string
  /** v2: the type has no native chart: the table stays and no chart part is written; with `raster` a picture is drawn next to it (CH8) */
  tableOnly?: boolean
  /** v2 (CH8): what to draw as a PNG when Excel cannot draw the type; filled into `image` by renderXlsx, left as the table plus the note if that fails */
  raster?: { spec: ChartSpec; theme: ChartTheme; locale: string; skipped: number }
  /** v2 (CH8): the drawn picture; the slot is then a picture, not a chart part */
  image?: { png: Buffer; width: number; height: number; alt: string }
}
interface BuiltSheet {
  name: string
  ws: ExcelJS.Worksheet
  tableGeom: Record<number, TableGeomX>
  maxCols: number
  charts: XChartSpec[]
  blocks: XBlock[]
  resolvedCharts?: ResolvedChart[]
}
interface BuildMeta {
  rolesUsed: Set<string>
  hasFormula: boolean
  hasDropdown: boolean
  sheetSummaries: { name: string; purpose: string }[]
}
interface ChartSer {
  name: string
  val: string
  catRef: string
}

// #RRGGBB → FFRRGGBB (Excel argb). Falls back to a neutral if malformed.
function argb(hex: unknown, fallback = 'FF000000'): string {
  if (typeof hex !== 'string') return fallback
  const h = hex.replace('#', '')
  return /^[0-9a-fA-F]{6}$/.test(h) ? 'FF' + h.toUpperCase() : fallback
}

// Derive the whole spreadsheet color system from the selected design system
// (same template that themes the decks), so a workbook "wears" the brand:
// title/section bands from primary/secondary, table header from accent, and
// the input/key/formula legend as soft tints of the brand colors. No template
// → sensible navy/blue defaults. Cell colouring is ALWAYS role-driven and
// resolved here — never painted cell-by-cell by the model (mirrors deck tokens).
function resolveSheetTheme(template: DeckTemplate | null | undefined): SheetTheme {
  const th = resolveDeckTheme(template)
  const chartHex = [th.accent, th.secondary, th.primary, '#FF6A00', '#7C6FF0', '#98A2B3']
  return {
    titleFill: argb(th.primary),
    titleFont: argb(th.onPrimary),
    sectionFill: argb(blend(th.secondary, th.primary, 0.15)),
    sectionFont: argb(contrastOn(blend(th.secondary, th.primary, 0.15))),
    headerFill: argb(th.accent),
    headerFont: argb(th.onAccent),
    // legend tints: soft washes of brand colors over white so text stays dark
    roleStyles: {
      input: { fill: argb(blend(th.secondary, '#FFFFFF', 0.82)), fontColor: 'FF1A1A1A' },
      key: { fill: argb(blend(th.accent, '#FFFFFF', 0.82)), fontColor: 'FF1A1A1A' },
      formula: { fill: argb(blend(th.primary, '#FFFFFF', 0.9)), fontColor: 'FF1A1A1A' },
      link: { fill: null, fontColor: argb(th.accent) },
      normal: { fill: null, fontColor: 'FF1A1A1A' },
    },
    // human-readable meaning of each role, for the auto Instructions sheet
    roleMeaning: {
      input: 'Célula de ENTRADA — digite seus dados aqui.',
      key: 'Campo-chave / premissa — preencha; os cálculos dependem dele.',
      formula: 'Célula CALCULADA — não edite; recalcula automaticamente.',
      link: 'Referência a outra aba.',
    },
    // hex (no '#') for the OOXML chart series fills, matching the preview
    chartColors: chartHex.map((h) => argb(h).slice(2)),
    // heatmap colour scale (a native conditional format, not a chart): a soft
    // wash of the brand accent up to the accent itself, like the role tints
    heatLow: argb(blend(th.accent, '#FFFFFF', 0.9)),
    heatHigh: argb(th.accent),
  }
}

// Named number-format presets → Excel numFmt codes. Currency/number/percent
// carry a red-negative variant (matches the reference's -R$ 500,00 in red).
const NUM_FORMATS: Record<string, string> = {
  text: '@',
  number: '#,##0.00;[Red]-#,##0.00',
  integer: '#,##0;[Red]-#,##0',
  currency: '"R$"\\ #,##0.00;[Red]-"R$"\\ #,##0.00',
  usd: '"$"#,##0.00;[Red]-"$"#,##0.00',
  eur: '"€"\\ #,##0.00;[Red]-"€"\\ #,##0.00',
  percent: '0.0%;[Red]-0.0%',
  percent0: '0%;[Red]-0%',
  date: 'yyyy-mm-dd',
  datetime: 'yyyy-mm-dd hh:mm',
}

function xmlEscape(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

// 0-based column index → spreadsheet column letters (0→A, 26→AA).
function colLetter(idx: number): string {
  let s = ''
  let n = idx
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

function fmtCode(fmt: string | null | undefined): string | null {
  if (!fmt) return null
  const preset = NUM_FORMATS[fmt]
  if (preset) return preset
  if (/[#0%@]/.test(fmt) || /[ymdhs]/.test(fmt)) return fmt // raw Excel code
  return null
}

function isFormula(v: unknown): v is string {
  return typeof v === 'string' && v.length > 1 && v[0] === '='
}

function isDateFmt(fmt: string | null | undefined): boolean {
  const code = fmtCode(fmt) || ''
  return /[ymd]/i.test(code) && !/[#0]/.test(code)
}

// A row cell is a scalar, a "=formula" string, or {v, role, format, name} override.
function cellParts(raw: unknown): { value: unknown; role: string | undefined; format: string | undefined; name: string | undefined } {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as { v?: unknown; role?: string; format?: string; name?: string }
    return { value: o.v, role: o.role, format: o.format, name: o.name }
  }
  return { value: raw, role: undefined, format: undefined, name: undefined }
}

const norm = (s: unknown): string => String(s ?? '').trim().toLowerCase()
const qSheet = (name: unknown): string => `'${String(name).replace(/'/g, "''")}'`

// Formula token resolution lives in ../shared/sheetModel.js (resolveFormula) so
// the server export and the client preview NEVER diverge on where a cell lands
// or how a token resolves — a past divergence shifted exported formulas a row.

// ---- workbook build -------------------------------------------------------

function buildWorkbook(spec: XSpec, theme: SheetTheme) {
  const ROLE_STYLES = theme.roleStyles
  const wb = new ExcelJS.Workbook()
  wb.creator = 'AI Prism'
  wb.created = new Date(0) // deterministic — never Date.now(), keeps output stable

  const built: BuiltSheet[] = []
  // cross-workbook resolution maps, filled during layout, consumed after
  const columnIndex = new Map() // `${sheet}\0${colName}` → {letter, sheetName}
  const namedCells = new Map() // name → {sheetName, letter, row}
  const deferred: { cell: ExcelJS.Cell; formula: string; sheetName: string; colByName: Map<string, string>; row: number }[] = [] // formula cells to resolve once all positions are known
  // aggregate facts for the auto Instructions sheet
  const rolesUsed = new Set<string>()
  let hasFormula = false
  let hasDropdown = false
  const sheetSummaries: { name: string; purpose: string }[] = []

  for (const sheet of spec.sheets) {
    // a frozen pane MUST have a non-zero split — {row:0,col:0} would emit
    // <pane state="frozen"/> with no split, which Excel flags as corrupt and
    // "repairs" (the reported sheet2 View repair). Only freeze when there's a
    // real split; otherwise no view at all.
    const fx = sheet.freeze?.col || 0
    const fy = sheet.freeze?.row || 0
    const ws = wb.addWorksheet(sheet.name, {
      views: fx > 0 || fy > 0 ? [{ state: 'frozen', xSplit: fx, ySplit: fy }] : undefined,
    })

    // width of the widest table, so title/section bands merge across it
    const tableBlocks = (sheet.blocks || []).filter((b) => b.kind === 'table')
    const maxCols = Math.max(1, ...tableBlocks.map((t) => (t.columns || []).length))

    const tableGeom: Record<number, TableGeomX> = {} // per-table geometry (for chart range resolution)
    const colWidths: Record<string, number> = {}
    const noteW = (c: number, len: number): number => (colWidths[c] = Math.max(colWidths[c] || 0, len))

    // first title/section on the sheet → its purpose line in the instructions
    let purpose: string | undefined = ''

    let r = 1
    const blocks = sheet.blocks || []
    for (let bi = 0; bi < blocks.length; bi++) {
      const block = blocks[bi]!

      if (block.kind === 'spacer') {
        r += 1
        continue
      }

      if (block.kind === 'title') {
        const cell = ws.getCell(r, 1)
        cell.value = block.text as string // may be undefined at runtime; ExcelJS accepts it
        cell.font = { bold: true, size: 15, color: { argb: theme.titleFont } }
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.titleFill } }
        cell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 }
        ws.getRow(r).height = 26
        if (maxCols > 1) ws.mergeCells(r, 1, r, maxCols)
        if (!purpose) purpose = block.text
        r += 1
        continue
      }

      if (block.kind === 'note') {
        const cell = ws.getCell(r, 1)
        cell.value = block.text as string // may be undefined at runtime; ExcelJS accepts it
        cell.font = { italic: true, size: 10, color: { argb: 'FF666666' } }
        if (maxCols > 1) ws.mergeCells(r, 1, r, maxCols)
        r += 1
        continue
      }

      if (block.kind === 'section') {
        const cell = ws.getCell(r, 1)
        cell.value = block.text as string // may be undefined at runtime; ExcelJS accepts it
        cell.font = { bold: true, size: 11, color: { argb: theme.sectionFont } }
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionFill } }
        cell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 }
        ws.getRow(r).height = 20
        if (maxCols > 1) ws.mergeCells(r, 1, r, maxCols)
        r += 1
        continue
      }

      if (block.kind === 'table') {
        const columns = block.columns || []
        const colCount = columns.length

        // A table with no non-empty header is a label/value panel (the
        // reference's "RESUMO GERAL") — emit NO header row.
        const hasHeader = block.headerless !== true && columns.some((col: XColumn) => String(col.header || '').trim())

        // name → column letter for [@Col] (same-row) resolution in THIS table,
        // and register whole-column ranges for [Aba!Col] resolution anywhere.
        const colByName = new Map<string, string>()
        for (let c = 0; c < colCount; c++) {
          const letter = colLetter(c)
          const names = [columns[c]?.header, columns[c]?.key].filter((n) => String(n || '').trim())
          for (const nm of names) {
            colByName.set(norm(nm), letter)
            columnIndex.set(colKey(sheet.name, nm), { letter, sheetName: sheet.name })
          }
        }

        // header row (only when there's a real header)
        const headerRow = hasHeader ? r : 0
        if (hasHeader) {
          for (let c = 0; c < colCount; c++) {
            const cell = ws.getCell(r, c + 1)
            cell.value = columns[c]!.header ?? ''
            cell.font = { bold: true, color: { argb: theme.headerFont } }
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.headerFill } }
            cell.alignment = { vertical: 'middle', horizontal: 'left' }
            noteW(c, String(columns[c]!.header || '').length + 3)
          }
          r += 1
        }

        // data rows
        const dataStart = r
        const rows = block.rows || []
        for (const row of rows) {
          const arr = Array.isArray(row) ? row : columns.map((col: XColumn) => (row as Record<string, unknown> | null | undefined)?.[col.key as string])
          for (let c = 0; c < colCount; c++) {
            const { value, role: cellRole, format: cellFmt, name } = cellParts(arr[c])
            if (value === undefined || value === null || value === '') {
              // still register a name on an empty (input) cell if given
              if (name) namedCells.set(norm(name), { sheetName: sheet.name, letter: colLetter(c), row: r })
              continue
            }
            const cell = ws.getCell(r, c + 1)
            const colFmt = columns[c]?.format
            const fmt = fmtCode(cellFmt || colFmt)

            if (isFormula(value)) {
              hasFormula = true
              // defer: resolve tokens once every table position is known
              deferred.push({ cell, formula: value.slice(1), sheetName: sheet.name, colByName, row: r })
              noteW(c, 16)
            } else if (isDateFmt(cellFmt || colFmt) && typeof value === 'string') {
              const d = new Date(value)
              cell.value = isNaN(d.getTime()) ? (value as string) : d
              noteW(c, String(value).length + 2)
            } else {
              cell.value = value as ExcelJS.CellValue // scalar from the sanitized rows
              noteW(c, String(value).length + 2)
            }
            if (fmt) cell.numFmt = fmt

            // role: explicit per-cell, else per-column, else inferred (formula→formula)
            let role: string | undefined = cellRole || columns[c]?.role
            if (!role && isFormula(value)) role = 'formula'
            if (role && role !== 'normal') rolesUsed.add(role)
            const style = ROLE_STYLES[role as string] || ROLE_STYLES.normal!
            if (style.fill) {
              cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: style.fill } }
            }
            cell.font = { color: { argb: style.fontColor } }
            cell.border = { bottom: { style: 'hair', color: { argb: 'FFE0E0E0' } } }

            if (name) namedCells.set(norm(name), { sheetName: sheet.name, letter: colLetter(c), row: r })
          }
          r += 1
        }
        const rowCount = rows.length

        // dropdowns (data validation) per column
        for (let c = 0; c < colCount; c++) {
          const opts = columns[c]?.dropdown
          if (!Array.isArray(opts) || !opts.length || !rowCount) continue
          hasDropdown = true
          const list = '"' + opts.map((o: unknown) => String(o).replace(/"/g, '')).join(',').slice(0, 250) + '"'
          for (let rr = dataStart; rr < dataStart + rowCount; rr++) {
            ws.getCell(rr, c + 1).dataValidation = {
              type: 'list',
              allowBlank: true,
              formulae: [list],
              showErrorMessage: false,
            }
          }
        }

        tableGeom[bi] = { headerRow, dataStart, rowCount, colCount }
        // NO auto-spacer: the model counts blocks contiguously when it writes
        // any literal A1 refs, so an invisible gap here shifts those refs by a
        // row (the reported wrong-formula bug). For visual breathing room the
        // model must emit an explicit {kind:"spacer"} — which it does.
        continue
      }
    }

    // apply widths
    for (const c of Object.keys(colWidths)) {
      ws.getColumn(Number(c) + 1).width = Math.min(48, Math.max(10, colWidths[c]!))
    }

    sheetSummaries.push({ name: sheet.name, purpose: sheet.purpose || purpose || '' })
    built.push({ name: sheet.name, ws, tableGeom, maxCols, charts: sheet.charts || [], blocks: sheet.blocks || [] })
  }

  // resolve every deferred formula now that all positions are known — via the
  // SHARED resolver so server export and client preview never diverge
  for (const d of deferred) {
    d.cell.value = { formula: resolveFormula(d.formula, d, columnIndex, namedCells) }
  }

  return { wb, built, meta: { rolesUsed, hasFormula, hasDropdown, sheetSummaries } }
}

// ---- auto "Instruções de Uso" sheet ----------------------------------------

// Every generated workbook ends with a guaranteed instructions tab: the color
// legend (only for roles actually used), how the file behaves, and a map of the
// sheets. Built by the renderer — never left to the model — so the guidance is
// always present and always matches the real color system. Skipped only if the
// spec already carries an instructions-like sheet (model authored its own).
function buildInstructionsSheet(wb: ExcelJS.Workbook, theme: SheetTheme, meta: BuildMeta, extraLines: string[] | undefined) {
  // pick a free name (ExcelJS throws on a duplicate) — the model shouldn't have
  // authored an instructions tab, but dedupe defensively
  const name = instructionsSheetName(wb.worksheets.map((w) => w.name))
  const ws = wb.addWorksheet(name)
  ws.getColumn(1).width = 30
  ws.getColumn(2).width = 82
  let r = 1

  const title = (text: string) => {
    const cell = ws.getCell(r, 1)
    cell.value = text
    cell.font = { bold: true, size: 15, color: { argb: theme.titleFont } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.titleFill } }
    cell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 }
    ws.getRow(r).height = 26
    ws.mergeCells(r, 1, r, 2)
    r += 1
  }
  const section = (text: string) => {
    const cell = ws.getCell(r, 1)
    cell.value = text
    cell.font = { bold: true, size: 11, color: { argb: theme.sectionFont } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: theme.sectionFill } }
    cell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 }
    ws.getRow(r).height = 20
    ws.mergeCells(r, 1, r, 2)
    r += 1
  }
  const note = (text: string) => {
    const cell = ws.getCell(r, 1)
    cell.value = text
    cell.font = { italic: true, size: 10, color: { argb: 'FF666666' } }
    cell.alignment = { wrapText: true, vertical: 'top' }
    ws.mergeCells(r, 1, r, 2)
    r += 1
  }
  const legendRow = (role: string, text: string | undefined) => {
    const swatch = ws.getCell(r, 1)
    const style = theme.roleStyles[role] || theme.roleStyles.normal!
    if (style.fill) {
      swatch.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: style.fill } }
      swatch.value = 'exemplo'
      swatch.font = { color: { argb: style.fontColor }, italic: true }
    } else {
      // link has no fill — show its accent text color instead
      swatch.value = 'exemplo'
      swatch.font = { color: { argb: style.fontColor }, bold: true }
    }
    swatch.alignment = { vertical: 'middle', horizontal: 'center' }
    // `outline` is not an ExcelJS border key (ExcelJS ignores it): kept as-is, cast past the typings
    swatch.border = { outline: { style: 'thin', color: { argb: 'FFCCCCCC' } } } as unknown as Partial<ExcelJS.Borders>
    const desc = ws.getCell(r, 2)
    desc.value = text
    desc.font = { size: 11, color: { argb: 'FF1A1A1A' } }
    desc.alignment = { vertical: 'middle', wrapText: true }
    r += 1
  }
  const kv = (a: string, b: string) => {
    ws.getCell(r, 1).value = a
    ws.getCell(r, 1).font = { bold: true, size: 11, color: { argb: 'FF1A1A1A' } }
    ws.getCell(r, 1).alignment = { vertical: 'top' }
    ws.getCell(r, 2).value = b
    ws.getCell(r, 2).font = { size: 11, color: { argb: 'FF333333' } }
    ws.getCell(r, 2).alignment = { vertical: 'top', wrapText: true }
    r += 1
  }

  title(INSTRUCTIONS_SHEET_NAME)
  note('Como esta planilha funciona e onde você deve digitar. Preencha apenas as células destacadas — os totais e cálculos se atualizam sozinhos.')
  r += 1

  const roleOrder = ['input', 'key', 'formula', 'link']
  const shown = roleOrder.filter((role) => meta.rolesUsed.has(role))
  if (shown.length) {
    section('Legenda de cores')
    for (const role of shown) legendRow(role, theme.roleMeaning[role])
    r += 1
  }

  section('Como usar')
  const steps: string[] = []
  if (meta.rolesUsed.has('input') || meta.rolesUsed.has('key')) {
    steps.push('Digite seus dados apenas nas células destacadas (entrada / campo-chave). As demais são calculadas.')
  }
  if (meta.hasFormula) {
    steps.push('As células calculadas contêm fórmulas — não as edite manualmente; elas recalculam quando você muda uma entrada.')
  }
  if (meta.hasDropdown) {
    steps.push('Alguns campos têm menu suspenso (uma seta ao selecionar a célula) — escolha uma das opções da lista para manter os cálculos corretos.')
  }
  steps.push('Você pode adicionar novas linhas às tabelas de lançamento — as fórmulas que somam colunas inteiras já consideram as linhas novas.')
  steps.push('Abra este arquivo no Excel ou no Google Sheets; os formatos de moeda, porcentagem e as cores são preservados.')
  for (let i = 0; i < steps.length; i++) kv(`${i + 1}.`, steps[i]!)
  r += 1

  for (const line of extraLines || []) note(line)
  if (extraLines?.length) r += 1

  if (meta.sheetSummaries.length) {
    section('Abas desta planilha')
    for (const s of meta.sheetSummaries) kv(s.name, s.purpose || '—')
  }

  return ws
}

// ---- chart range resolution ----------------------------------------------

// The contiguous runs of sheet rows first..last without the rows whose table index (row - base) is in `skip`: a colour scale over several ranges.
function rowRuns(first: number, last: number, skip: number[] | undefined, base: number): Array<[number, number]> {
  const out: Array<[number, number]> = []
  const skipped = new Set(skip || [])
  let start: number | null = null
  for (let r = first; r <= last + 1; r++) {
    const keep = r <= last && !skipped.has(r - base)
    if (keep && start === null) start = r
    if (!keep && start !== null) {
      out.push([start, r - 1])
      start = null
    }
  }
  return out
}

// Resolve a chart's declared table block + category/value columns into
// absolute, sheet-qualified A1 ranges against the grid we actually wrote. The
// model gives a block index + column indices, never raw ranges — so a chart
// can't point at cells that don't exist. Returns null if it can't be grounded.
function resolveChart(sheetBuilt: BuiltSheet, chart: XChartSpec): ResolvedChart | null {
  const geom = sheetBuilt.tableGeom[chart.tableBlock as number]
  if (!geom || !geom.rowCount) return null
  const { name } = sheetBuilt
  const { dataStart, rowCount, colCount, headerRow } = geom
  const first = dataStart
  const last = dataStart + rowCount - 1
  const sn = name.replace(/'/g, "''")
  const q = (col: number, r1: number, r2: number): string => `'${sn}'!$${colLetter(col)}$${r1}:$${colLetter(col)}$${r2}`
  const headerCell = (col: number): string => `'${sn}'!$${colLetter(col)}$${headerRow || dataStart}`

  const catCol = chart.categoryColumn
  if (catCol == null || catCol < 0 || catCol >= colCount) return null
  const valCols = (chart.valueColumns || []).filter((c: number) => c >= 0 && c < colCount && c !== catCol)
  if (!valCols.length) return null

  return {
    kind: chart.kind,
    title: chart.title || '',
    // heatmap: the value cells the colour scale covers (sheet-local refs)
    cells: valCols.flatMap((col: number) => rowRuns(first, last, chart.geoSkipRows, first).map(([a, b]) => `${colLetter(col)}${a}:${colLetter(col)}${b}`)).join(' '),
    cat: q(catCol, first, last),
    series: valCols.map((col: number) => ({ name: headerCell(col), val: q(col, first, last) })),
    categoryCount: rowCount,
  }
}

// ---- v2 charts (charts CH7) ------------------------------------------------------------------------------------------------------

const V1_KINDS = new Set(['bar', 'line', 'area', 'pie', 'scatter', 'histogram', 'heatmap', 'choropleth'])
const isScaleKind = (kind: unknown): boolean => kind === 'heatmap' || kind === 'choropleth'
/** A chart is v2 when the model gave it a format or chose a type the v1 exporter did not have. Heatmaps and maps stay a colour scale. */
const isV2Chart = (ch: XChartSpec): boolean => !isScaleKind(ch.kind) && (ch.format !== undefined || ch.kind === undefined || !V1_KINDS.has(ch.kind))

export const HELPER_SHEET = '_prism_charts'

// The hidden helper range (`_prism_charts`): what a chart plots when the table cannot be plotted as it is: the labels and values in the order a sort asks for,
// the columns of a waterfall, and the constant of a reference line. Values copied from the table are LIVE links (a formula with its cached result).
class ChartHelper {
  private ws: ExcelJS.Worksheet | null = null
  private col = 0
  private wb: ExcelJS.Workbook
  constructor(wb: ExcelJS.Workbook) {
    this.wb = wb
  }
  get name(): string {
    return this.ws?.name ?? HELPER_SHEET
  }
  /** One column: a header in row 1 and the cells from row 2. Returns the sheet-qualified range of the cells. */
  column(header: string, cells: Array<{ formula?: string; value?: string | number | null }>): string {
    if (!this.ws) {
      let name = HELPER_SHEET
      for (let n = 2; this.wb.getWorksheet(name); n++) name = `${HELPER_SHEET}_${n}`
      this.ws = this.wb.addWorksheet(name, { state: 'hidden' })
    }
    const c = ++this.col
    this.ws.getCell(1, c).value = header
    cells.forEach((cell, i) => {
      if (cell.formula) this.ws!.getCell(i + 2, c).value = { formula: cell.formula, result: cell.value ?? undefined } as ExcelJS.CellFormulaValue
      else if (cell.value !== null && cell.value !== undefined) this.ws!.getCell(i + 2, c).value = cell.value
    })
    const L = colLetter(c - 1)
    return `'${this.ws.name.replace(/'/g, "''")}'!$${L}$2:$${L}$${cells.length + 1}`
  }
}

/** the note under a picture: Excel does not draw this type, so the sheet carries a static image next to the table */
const PICTURE_WORDS: Record<string, string> = {
  pt: 'Imagem estática do gráfico "{t}": o Excel não desenha este tipo; os dados estão na tabela.',
  en: 'Static picture of the "{t}" chart: Excel cannot draw this type; the data is in the table.',
  es: 'Imagen estática del gráfico "{t}": Excel no dibuja este tipo; los datos están en la tabla.',
}
/** the note when the table had rows the chart could not use (a flow with no destination or no amount) */
const SKIPPED_WORDS: Record<string, string> = {
  pt: '{n} linha(s) incompleta(s) da tabela ficaram fora do gráfico.',
  en: '{n} incomplete table row(s) are not in the chart.',
  es: '{n} fila(s) incompleta(s) de la tabla quedaron fuera del gráfico.',
}
/** the types the rasterizer draws when the plan says `table_image` (the map types and the single-number tile stay table plus note) */
const RASTER_TYPES: ReadonlySet<string> = new Set(['box', 'treemap', 'funnel', 'sankey', 'bullet', 'dumbbell', 'waterfall'])
/** the picture's box on the sheet, in CSS pixels: 8 columns by 15 rows at Excel's default sizes */
const PICTURE_W = 640
const PICTURE_H = 300
const EMU_PER_PX = 9525

const CAPTION_WORDS: Record<string, string> = {
  pt: 'Gráfico "{t}" não disponível no Excel: os dados estão na tabela.',
  en: 'Chart type "{t}" cannot be drawn natively in Excel: the data is in the table.',
  es: 'Gráfico "{t}" no disponible en Excel: los datos están en la tabla.',
}

function resolveV2Chart(sheet: BuiltSheet, chart: XChartSpec, helper: ChartHelper, theme: ChartTheme): ResolvedChart | null {
  const geom = sheet.tableGeom[chart.tableBlock as number]
  const block = sheet.blocks[chart.tableBlock as number]
  if (!geom || !geom.rowCount || !block) return null
  const catCol = chart.categoryColumn
  if (catCol == null || catCol < 0 || catCol >= geom.colCount) return null
  const valCols = (chart.valueColumns || []).filter((c) => c >= 0 && c < geom.colCount && c !== catCol)
  if (!valCols.length) return null
  const rows = ((block.rows || []) as unknown[][]).slice(0, geom.rowCount)
  const locale0 = typeof (chart.format as ChartFormat | undefined)?.locale === 'string' ? ((chart.format as ChartFormat).locale as string) : 'pt'
  // no type at all: nothing to draw and nothing to substitute: the table, with the note (the type is the model's to choose)
  if (typeof chart.kind !== 'string' || !chart.kind) return { title: chart.title || '', cells: '', cat: '', series: [], categoryCount: geom.rowCount, kind: '', tableOnly: true, caption: (CAPTION_WORDS[locale0.slice(0, 2).toLowerCase()] ?? (CAPTION_WORDS.pt as string)).replace('{t}', '?') }
  const binding = { kind: chart.kind, categoryColumn: catCol, valueColumns: valCols, format: chart.format }
  const derived = sheetChartSpec({ columns: block.columns, rows }, binding)
  if (!derived) return null
  const locale = typeof (chart.format as ChartFormat | undefined)?.locale === 'string' ? ((chart.format as ChartFormat).locale as string) : 'pt'
  const wanted = (chart.format as ChartFormat | undefined)?.title
  // the data is the table's: validation judges the FORMAT (and the type's fit), never the cells; a part that cannot render is removed (the validator reports it)
  const v = validateChartSpec({ ...derived, format: { ...(derived.format ?? {}), ...(wanted || !chart.title ? {} : { title: chart.title }) } }, { locale })
  const base = { title: chart.title || '', cells: '', cat: '', series: [], categoryCount: geom.rowCount }
  const table = (kind: string, note: string): ResolvedChart => ({ ...base, kind, tableOnly: true, caption: note })
  const note = (t: string): string => (CAPTION_WORDS[locale.slice(0, 2).toLowerCase()] ?? (CAPTION_WORDS.pt as string)).replace('{t}', t)
  if (v.fatal || !v.spec) return table(String(chart.kind ?? ''), note(chart.kind ? String(chart.kind) : '?'))
  const spec: ChartSpec = { ...v.spec, data: derived.data }
  // a scatter or a bubble over a category column with no numbers has nothing to place: the table stays, with the note
  if ((spec.type === 'scatter' || spec.type === 'bubble') && !('points' in spec.data && spec.data.points.length)) return table(spec.type, note(spec.type))
  const plan = exportPlan(spec, 'xlsx')
  if (plan.mode !== 'native') {
    const t = table(spec.type, [note(spec.type), ...plan.caption].join(' '))
    // a type Excel cannot draw but the rasterizer can: the table stays, and a picture of the chart goes next to it (renderXlsx draws it)
    return RASTER_TYPES.has(spec.type) ? { ...t, raster: { spec, theme, locale, skipped: skippedRows(derived) } } : t
  }

  const sn = sheet.name.replace(/'/g, "''")
  const first = geom.dataStart
  const last = geom.dataStart + geom.rowCount - 1
  const q = (col: number): string => `'${sn}'!$${colLetter(col)}$${first}:$${colLetter(col)}$${last}`
  const head = (col: number): string => `'${sn}'!$${colLetter(col)}$${geom.headerRow || geom.dataStart}`
  const cellRef = (col: number, i: number): string => `'${sn}'!$${colLetter(col)}$${first + i}`
  const n = rows.length
  const labels = rows.map((r, i) => {
    const lv = cellValue((r as unknown[])?.[catCol])
    return lv === null ? String(i + 1) : String(lv)
  })
  const order = plan.order ?? labels.map((_, i) => i)
  const nameOf = (col: number): string => {
    const h = block.columns?.[col]?.header
    return typeof h === 'string' && h.trim() ? h.trim() : `Col ${col + 1}`
  }
  const numsOf = (col: number): Array<number | null> => rows.map((r) => cellNumber((r as unknown[])?.[col]))
  const pick = <T>(xs: T[]): T[] => order.map((i) => xs[i] as T)

  // categories and the data series: the table's own cells, or (after a sort) a live copy in the plotted order
  let cat = q(catCol)
  let catValues = labels
  const series: OoxmlSeriesRef[] = []
  if (spec.type === 'scatter' || spec.type === 'bubble') {
    const xs = numsOf(catCol)
    valCols.forEach((col, si) => {
      const ser: OoxmlSeriesRef = { name: nameOf(col), nameRef: head(col), valRef: q(col), values: numsOf(col), xRef: q(catCol), xValues: xs }
      if (spec.type === 'bubble' && si === 0 && valCols[1] !== undefined) {
        ser.sizeRef = q(valCols[1])
        ser.sizeValues = numsOf(valCols[1])
      }
      series.push(ser)
    })
    if (spec.type === 'bubble') series.splice(1) // a bubble chart is one series: x, y and size
  } else if (spec.type === 'waterfall') {
    const col = valCols[0] as number
    const pts = pick(numsOf(col)).map((value, k) => ({ label: pick(labels)[k] as string, value }))
    const steps = waterfallSteps(pts, spec.format?.totals ?? [])
    const assist: Array<number | null> = []
    const up: Array<number | null> = []
    const down: Array<number | null> = []
    const total: Array<number | null> = []
    steps.forEach((st) => {
      const lo = Math.min(st.start, st.end)
      const hi = Math.max(st.start, st.end)
      const negSide = hi <= 0 && lo < 0
      assist.push(negSide ? hi : lo)
      const vis = negSide ? lo - hi : hi - lo
      total.push(st.kind === 'total' ? vis : null)
      up.push(st.kind === 'delta' && st.value >= 0 ? vis : null)
      down.push(st.kind === 'delta' && st.value < 0 ? vis : null)
    })
    cat = helper.column(nameOf(catCol), pick(labels).map((value) => ({ value })))
    catValues = pick(labels)
    const add = (name: string, vals: Array<number | null>, role: OoxmlSeriesRef['role']) => series.push({ name, valRef: helper.column(name, vals.map((value) => ({ value }))), values: vals, role })
    add('Base', assist, 'assist')
    add(nameOf(col), up, 'up')
    add(`${nameOf(col)} −`, down, 'down')
    add('Total', total, 'total')
  } else {
    if (plan.order) {
      cat = helper.column(nameOf(catCol), order.map((i) => ({ formula: cellRef(catCol, i), value: labels[i] as string })))
      catValues = pick(labels)
    }
    for (const col of valCols) {
      if (plan.order) {
        const vals = pick(numsOf(col))
        const ref = helper.column(nameOf(col), order.map((i, k) => ({ formula: cellRef(col, i), value: vals[k] ?? null })))
        series.push({ name: nameOf(col), valRef: ref, values: vals })
      } else series.push({ name: nameOf(col), nameRef: head(col), valRef: q(col), values: numsOf(col) })
    }
  }
  for (const e of plan.extras) {
    const vals = Array.from({ length: n }, () => e.value as number | null)
    series.push({ name: e.name, valRef: helper.column(e.name, vals.map((value) => ({ value }))), values: vals, role: 'extra', tone: e.tone, axis: e.axis })
  }
  return { ...base, kind: spec.type, cells: '', cat, series: series.map((s) => ({ name: s.name, val: s.valRef })), categoryCount: n, v2: { spec, refs: { cat, catValues, series }, theme }, ...(plan.caption.length ? { caption: plan.caption.join(' ') } : {}) }
}

// ---- OOXML chart/drawing XML ----------------------------------------------

// Builds a <c:ser>. `marker` (line charts only) is injected in its schema-
// correct slot (after spPr, before cat/val) — OOXML CT_LineSer is order-strict
// and Excel offers "repair" if marker lands after val.
function serXml(s: ChartSer, idx: number, colors: string[], marker = ''): string {
  const color = colors[idx % colors.length]
  const fill = `<c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:ln><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:ln></c:spPr>`
  return (
    `<c:ser>` +
    `<c:idx val="${idx}"/><c:order val="${idx}"/>` +
    `<c:tx><c:strRef><c:f>${xmlEscape(s.name)}</c:f></c:strRef></c:tx>` +
    fill +
    marker +
    `<c:cat><c:strRef><c:f>${xmlEscape(s.catRef)}</c:f></c:strRef></c:cat>` +
    `<c:val><c:numRef><c:f>${xmlEscape(s.val)}</c:f></c:numRef></c:val>` +
    `</c:ser>`
  )
}

function pieSerXml(s: ChartSer, colorCount: number, colors: string[]): string {
  const pts = Array.from({ length: colorCount }, (_, i) => {
    const color = colors[i % colors.length]
    return `<c:dPt><c:idx val="${i}"/><c:bubble3D val="0"/><c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></c:spPr></c:dPt>`
  }).join('')
  return (
    `<c:ser>` +
    `<c:idx val="0"/><c:order val="0"/>` +
    `<c:tx><c:strRef><c:f>${xmlEscape(s.name)}</c:f></c:strRef></c:tx>` +
    pts +
    `<c:cat><c:strRef><c:f>${xmlEscape(s.catRef)}</c:f></c:strRef></c:cat>` +
    `<c:val><c:numRef><c:f>${xmlEscape(s.val)}</c:f></c:numRef></c:val>` +
    `</c:ser>`
  )
}

// A scatter <c:ser>: markers only (no connecting line), x from the category
// column, y from the value column — CT_ScatterSer order: idx, order, tx, spPr,
// marker, xVal, yVal, smooth.
function scatterSerXml(s: ChartSer, idx: number, colors: string[]): string {
  const color = colors[idx % colors.length]
  return (
    `<c:ser>` +
    `<c:idx val="${idx}"/><c:order val="${idx}"/>` +
    `<c:tx><c:strRef><c:f>${xmlEscape(s.name)}</c:f></c:strRef></c:tx>` +
    `<c:spPr><a:ln w="19050"><a:noFill/></a:ln></c:spPr>` +
    `<c:marker><c:symbol val="circle"/><c:size val="6"/><c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:ln><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:ln></c:spPr></c:marker>` +
    `<c:xVal><c:numRef><c:f>${xmlEscape(s.catRef)}</c:f></c:numRef></c:xVal>` +
    `<c:yVal><c:numRef><c:f>${xmlEscape(s.val)}</c:f></c:numRef></c:yVal>` +
    `<c:smooth val="0"/>` +
    `</c:ser>`
  )
}

const AX_CAT = 111111111
const AX_VAL = 222222222

function chartXml(resolved: ResolvedChart, colors: string[]): string {
  const titleXml = resolved.title
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${xmlEscape(resolved.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>`
    : `<c:autoTitleDeleted val="1"/>`

  const series = resolved.series.map((s): ChartSer => ({ ...s, catRef: resolved.cat }))

  const axes =
    `<c:catAx><c:axId val="${AX_CAT}"/><c:scaling><c:orientation val="minMax"/></c:scaling>` +
    `<c:delete val="0"/><c:axPos val="b"/><c:crossAx val="${AX_VAL}"/></c:catAx>` +
    `<c:valAx><c:axId val="${AX_VAL}"/><c:scaling><c:orientation val="minMax"/></c:scaling>` +
    `<c:delete val="0"/><c:axPos val="l"/><c:crossAx val="${AX_CAT}"/></c:valAx>`
  const axIds = `<c:axId val="${AX_CAT}"/><c:axId val="${AX_VAL}"/>`

  let plot
  if (resolved.kind === 'pie') {
    plot = `<c:pieChart><c:varyColors val="1"/>${pieSerXml(series[0]!, resolved.categoryCount, colors)}</c:pieChart>`
  } else if (resolved.kind === 'line') {
    plot =
      `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>` +
      series.map((s, i) => serXml(s, i, colors, '<c:marker><c:symbol val="none"/></c:marker>')).join('') +
      `<c:marker val="1"/>${axIds}</c:lineChart>` +
      axes
  } else if (resolved.kind === 'scatter') {
    // two value axes: x along the bottom, y on the left
    plot =
      `<c:scatterChart><c:scatterStyle val="lineMarker"/><c:varyColors val="0"/>` +
      series.map((s, i) => scatterSerXml(s, i, colors)).join('') +
      `${axIds}</c:scatterChart>` +
      `<c:valAx><c:axId val="${AX_CAT}"/><c:scaling><c:orientation val="minMax"/></c:scaling>` +
      `<c:delete val="0"/><c:axPos val="b"/><c:crossAx val="${AX_VAL}"/></c:valAx>` +
      `<c:valAx><c:axId val="${AX_VAL}"/><c:scaling><c:orientation val="minMax"/></c:scaling>` +
      `<c:delete val="0"/><c:axPos val="l"/><c:crossAx val="${AX_CAT}"/></c:valAx>`
  } else if (resolved.kind === 'histogram') {
    // contiguous columns (no gap) over a table of bins
    plot =
      `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>` +
      series.map((s, i) => serXml(s, i, colors)).join('') +
      `<c:gapWidth val="0"/>${axIds}</c:barChart>` +
      axes
  } else if (resolved.kind === 'area') {
    plot =
      `<c:areaChart><c:grouping val="standard"/><c:varyColors val="0"/>` +
      series.map((s, i) => serXml(s, i, colors)).join('') +
      `${axIds}</c:areaChart>` +
      axes
  } else {
    // bar (default): clustered columns
    plot =
      `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>` +
      series.map((s, i) => serXml(s, i, colors)).join('') +
      `<c:gapWidth val="80"/>${axIds}</c:barChart>` +
      axes
  }

  const legend = resolved.kind === 'pie' || series.length > 1 ? `<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>` : ''

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ` +
    `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<c:chart>${titleXml}<c:plotArea><c:layout/>${plot}</c:plotArea>${legend}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart>` +
    `</c:chartSpace>`
  )
}

// Chart box: ~8 cols wide, ~15 rows tall. Anchors are computed by the renderer
// (renderXlsx), never taken from the model — charts used to overlap because the
// model guessed anchors. See the deterministic stacking there.
function drawingXml(anchors: (ResolvedChart & { rId: string })[]): string {
  const frames = anchors
    .map((a, i) => {
      const fromCol = a.anchor!.col
      const fromRow = a.anchor!.row
      const toCol = fromCol + (a.anchor!.w || 8)
      const toRow = fromRow + (a.anchor!.h || 15)
      if (a.image) {
        // a picture (CH8): its own size, anchored at the slot's corner; the alt text names the type and the title for a screen reader
        const alt = xmlEscape(a.image.alt.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, ''))
        return (
          `<xdr:oneCellAnchor>` +
          `<xdr:from><xdr:col>${fromCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${fromRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
          `<xdr:ext cx="${a.image.width * EMU_PER_PX}" cy="${a.image.height * EMU_PER_PX}"/>` +
          `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${i + 2}" name="Chart ${i + 1}" descr="${alt}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>` +
          `<xdr:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="${a.rId}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
          `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${a.image.width * EMU_PER_PX}" cy="${a.image.height * EMU_PER_PX}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic>` +
          `<xdr:clientData/></xdr:oneCellAnchor>`
        )
      }
      return (
        `<xdr:twoCellAnchor>` +
        `<xdr:from><xdr:col>${fromCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${fromRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
        `<xdr:to><xdr:col>${toCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${toRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
        `<xdr:graphicFrame macro="">` +
        `<xdr:nvGraphicFramePr><xdr:cNvPr id="${i + 2}" name="Chart ${i + 1}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
        `<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>` +
        `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">` +
        `<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="${a.rId}"/>` +
        `</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`
      )
    })
    .join('')
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ` +
    `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${frames}</xdr:wsDr>`
  )
}

// ---- zip post-processing ---------------------------------------------------

function nextRelId(relsXml: string): number {
  let max = 0
  for (const m of relsXml.matchAll(/Id="rId(\d+)"/g)) max = Math.max(max, parseInt(m[1]!, 10))
  return max + 1
}

function decodeXmlName(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
}

// Map sheet display name → worksheet part path via workbook.xml +
// workbook.xml.rels, so we never guess the file numbering.
function sheetPathMap(workbookXml: string, workbookRels: string): Map<string, string> {
  const relTarget = new Map<string, string>()
  for (const m of workbookRels.matchAll(/<Relationship\s[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"[^>]*\/>/g)) {
    relTarget.set(m[1]!, m[2]!)
  }
  const byName = new Map<string, string>()
  for (const m of workbookXml.matchAll(/<sheet\s[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"[^>]*\/>/g)) {
    const target = relTarget.get(m[2]!)
    if (target) byName.set(decodeXmlName(m[1]!), 'xl/' + target.replace(/^\//, '').replace(/^xl\//, ''))
  }
  return byName
}

async function injectCharts(buffer: Buffer, built: BuiltSheet[], chartColors: string[]): Promise<Buffer> {
  const withCharts = built.filter((s: BuiltSheet) => s.resolvedCharts?.length)
  if (!withCharts.length) return buffer

  const zip = await JSZip.loadAsync(buffer)
  let contentTypes = await zip.file('[Content_Types].xml')!.async('string')
  const workbookXml = await zip.file('xl/workbook.xml')!.async('string')
  const workbookRels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
  const pathByName = sheetPathMap(workbookXml, workbookRels)

  let drawingSeq = 0
  let chartSeq = 0
  let imageSeq = 0
  const ctOverrides: string[] = []

  for (const sheet of withCharts) {
    const wsPath = pathByName.get(sheet.name)
    if (!wsPath) continue
    const wsBase = wsPath.split('/').pop() // sheet1.xml

    drawingSeq++
    const drawingName = `drawing${drawingSeq}.xml`
    const drawingPath = `xl/drawings/${drawingName}`
    const drawingRelsPath = `xl/drawings/_rels/${drawingName}.rels`

    const drawingRelEntries: string[] = []
    const anchors: (ResolvedChart & { rId: string })[] = []
    for (const resolved of sheet.resolvedCharts!) {
      if (resolved.image) {
        // a picture (CH8): the PNG is a media part, the drawing points at it
        imageSeq++
        const imageName = `image${imageSeq}.png`
        zip.file(`xl/media/${imageName}`, resolved.image.png)
        const rId = `rId${drawingRelEntries.length + 1}`
        drawingRelEntries.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${imageName}"/>`)
        anchors.push({ ...resolved, rId })
        continue
      }
      chartSeq++
      const chartName = `chart${chartSeq}.xml`
      const chartPath = `xl/charts/${chartName}`
      zip.file(chartPath, resolved.v2 ? chartSpaceXml(resolved.v2.spec, resolved.v2.refs, resolved.v2.theme.series.map((c) => c.replace('#', '')), resolved.v2.theme) : chartXml(resolved, chartColors))
      ctOverrides.push(`<Override PartName="/${chartPath}" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`)
      const rId = `rId${drawingRelEntries.length + 1}`
      drawingRelEntries.push(
        `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/${chartName}"/>`
      )
      anchors.push({ ...resolved, rId })
    }

    zip.file(drawingPath, drawingXml(anchors))
    zip.file(
      drawingRelsPath,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${drawingRelEntries.join('')}</Relationships>`
    )
    ctOverrides.push(`<Override PartName="/${drawingPath}" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`)

    // worksheet rels: merge (may already exist for hyperlinks etc.)
    const wsRelsPath = `xl/worksheets/_rels/${wsBase}.rels`
    const existingRels = zip.file(wsRelsPath) ? await zip.file(wsRelsPath)!.async('string') : null
    let drawingRid: string
    if (existingRels) {
      drawingRid = `rId${nextRelId(existingRels)}`
      const rel = `<Relationship Id="${drawingRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/${drawingName}"/>`
      zip.file(wsRelsPath, existingRels.replace('</Relationships>', rel + '</Relationships>'))
    } else {
      drawingRid = 'rId1'
      zip.file(
        wsRelsPath,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="${drawingRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/${drawingName}"/>` +
          `</Relationships>`
      )
    }

    // worksheet xml: add <drawing r:id=.../> in correct schema position
    let wsXml = await zip.file(wsPath)!.async('string')
    const drawingEl = `<drawing r:id="${drawingRid}"/>`
    if (/<tableParts/.test(wsXml)) {
      wsXml = wsXml.replace(/<tableParts/, drawingEl + '<tableParts')
    } else if (/<\/worksheet>/.test(wsXml)) {
      wsXml = wsXml.replace('</worksheet>', drawingEl + '</worksheet>')
    }
    if (!/xmlns:r=/.test(wsXml.slice(0, 400))) {
      wsXml = wsXml.replace(/<worksheet\s/, '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ')
    }
    zip.file(wsPath, wsXml)
  }

  // a PNG part needs its extension declared (ExcelJS wrote none: the workbook had no pictures)
  if (imageSeq && !/Extension="png"/i.test(contentTypes)) contentTypes = contentTypes.replace(/(<Types\b[^>]*>)/, '$1<Default Extension="png" ContentType="image/png"/>')
  contentTypes = contentTypes.replace('</Types>', ctOverrides.join('') + '</Types>')
  zip.file('[Content_Types].xml', contentTypes)

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

// ---- public API ------------------------------------------------------------

export async function renderXlsx(input: XSpec, template?: DeckTemplate | null): Promise<Buffer> {
  const theme = resolveSheetTheme(template)
  const spec = withGeoKeys(input) // choropleth: key column + attribution note (server/sheetGeo.ts)
  const { wb, built, meta } = buildWorkbook(spec, theme)

  // auto Instructions sheet — ALWAYS appended by us so the color legend + how-
  // to-fill guidance are guaranteed and always match the real color system (the
  // preview UI no longer shows a legend; this sheet is where it lives). The
  // model is told not to author its own; if one slipped through with the same
  // name, we dedupe so ExcelJS doesn't throw on a duplicate sheet name.
  const extra = Array.isArray(spec.instructions)
    ? spec.instructions.filter((l: unknown): l is string => typeof l === 'string' && !!l.trim()).map((l) => l.trim().slice(0, 300))
    : []
  buildInstructionsSheet(wb, theme, meta, extra)

  // resolve + lay out charts. Anchors are computed here (NOT from the model):
  // each sheet's charts stack vertically to the right of its widest table, so
  // they never overlap each other or the data (the reported "one on top of
  // another" bug). A chart box is 8 cols × 15 rows with a 3-row gap.
  const helper = new ChartHelper(wb)
  const chartTheme = chartThemeFromTemplate(template as ChartTemplate | null | undefined)
  for (const sheet of built) {
    // v1 charts resolve as before; a v2 chart (a format, or a type v1 did not have) is compiled from its spec, or stays the table
    const all = (sheet.charts || [])
      .map((ch) => (isV2Chart(ch) ? resolveV2Chart(sheet, ch, helper, chartTheme) : resolveChart(sheet, ch)))
      .filter((x): x is ResolvedChart => x !== null)
    // a heatmap or a choropleth is a native 2-colour scale over the value cells, not a chart part
    const isScale = (rc: ResolvedChart) => !rc.v2 && !rc.tableOnly && (rc.kind === 'heatmap' || rc.kind === 'choropleth')
    for (const hm of all.filter(isScale)) {
      sheet.ws.addConditionalFormatting({
        ref: hm.cells,
        rules: [{ type: 'colorScale', priority: 1, cfvo: [{ type: 'min' }, { type: 'max' }], color: [{ argb: theme.heatLow }, { argb: theme.heatHigh }] }],
      })
    }
    const slots = all.filter((rc) => !isScale(rc))
    // CH8: the types Excel cannot draw get a picture; if it cannot be had (no assets, over the cap) the slot stays the table plus its note
    for (const rc of slots) {
      if (!rc.raster) continue
      const r = await rasterizeChart(rc.raster.spec, { theme: rc.raster.theme, locale: rc.raster.locale, width: PICTURE_W, height: PICTURE_H })
      if (r) {
        const w = (PICTURE_WORDS[rc.raster.locale.slice(0, 2).toLowerCase()] ?? (PICTURE_WORDS.pt as string)).replace('{t}', rc.raster.spec.type)
        rc.image = { png: r.png, width: PICTURE_W, height: PICTURE_H, alt: `${rc.raster.spec.type}: ${rc.title || rc.raster.spec.format?.title || ''}`.slice(0, 250) }
        rc.tableOnly = false
        rc.caption = rc.raster.skipped ? `${w} ${(SKIPPED_WORDS[rc.raster.locale.slice(0, 2).toLowerCase()] ?? (SKIPPED_WORDS.pt as string)).replace('{n}', String(rc.raster.skipped))}` : w
      }
    }
    const anchorCol = (sheet.maxCols || 1) + 1
    slots.forEach((rc, i) => {
      rc.anchor = { col: anchorCol, row: 1 + i * 18, w: 8, h: 15 }
      if (rc.image) {
        // the picture carries no title of its own (a chart's title is the page's, not the drawing's): it goes in the cell above it
        const t = rc.title || rc.raster?.spec.format?.title || ''
        if (t) {
          const tc = sheet.ws.getCell(rc.anchor.row, rc.anchor.col + 1)
          tc.value = t
          tc.font = { bold: true, size: 11 }
          tc.alignment = { vertical: 'bottom', horizontal: 'left' }
        }
      }
      if (rc.caption) {
        // under the chart (its 15 rows), or at the top of its slot when the type is not drawn; the text overflows to the right, no row is resized
        const r = (rc.tableOnly ? rc.anchor.row : rc.anchor.row + 15) + 1
        const cell = sheet.ws.getCell(r, rc.anchor.col + 1)
        cell.value = rc.caption
        cell.font = { italic: true, size: 9, color: { argb: 'FF595959' } }
        cell.alignment = { vertical: 'top', horizontal: 'left' }
      }
    })
    sheet.resolvedCharts = slots.filter((rc) => !rc.tableOnly)
  }

  const baseBuffer = await wb.xlsx.writeBuffer()
  const finalBuffer = await injectCharts(Buffer.from(baseBuffer as ArrayBuffer), built, theme.chartColors)
  return Buffer.isBuffer(finalBuffer) ? finalBuffer : Buffer.from(finalBuffer)
}
