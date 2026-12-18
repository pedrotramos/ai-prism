// Export of a rendered chat table to CSV or Excel. Pure helpers (no DOM at
// import time); exceljs is loaded on demand so the main bundle does not carry it.

export const CSV_BOM = '﻿'

export type TableLocale = 'pt' | 'en' | 'es' | string
export type ParsedCell =
  | { kind: 'text'; value: string }
  | { kind: 'number'; value: number; numFmt?: string }
  | { kind: 'date'; value: Date; numFmt: string }

const CURRENCIES: Record<string, string> = { 'R$': 'R$', 'US$': 'US$', $: '$', '€': '€', '£': '£', '¥': '¥' }
const CUR_RE = /(US\$|R\$|\$|€|£|¥)/

// "1.234,56" / "1,234.56" / "R$ 1.234,56" / "(1.234)" / "-12,5%" → a number, or
// text when it is not unambiguously one (ids with leading zeros, phones, dates
// other than ISO, anything with words). A lone separator followed by exactly
// three digits ("1.234") is read by the UI locale: thousands in pt/es, decimal
// in en for ".", thousands for ",".
export function parseCell(raw: string, locale: TableLocale = 'pt'): ParsedCell {
  const text = String(raw ?? '')
  const s = text.replace(/ /g, ' ').trim()
  const asText: ParsedCell = { kind: 'text', value: text }
  if (!s) return asText

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (iso) {
    const d = new Date(Date.UTC(+iso[1]!, +iso[2]! - 1, +iso[3]!))
    if (d.getUTCFullYear() === +iso[1]! && d.getUTCMonth() === +iso[2]! - 1 && d.getUTCDate() === +iso[3]!) {
      return { kind: 'date', value: d, numFmt: 'yyyy-mm-dd' }
    }
    return asText
  }

  let body = s
  let neg = false
  if (/^\(.*\)$/.test(body)) {
    neg = true
    body = body.slice(1, -1).trim()
  }
  const sign = /^([-−+])\s*/.exec(body)
  if (sign) {
    neg = neg || sign[1] !== '+'
    body = body.slice(sign[0].length)
  }
  let currency = ''
  const cur = new RegExp(`^${CUR_RE.source}\\s*`).exec(body)
  if (cur) {
    currency = CURRENCIES[cur[1]!]!
    body = body.slice(cur[0].length)
  }
  if (!currency) {
    const tail = new RegExp(`\\s*${CUR_RE.source}$`).exec(body)
    if (tail) {
      currency = CURRENCIES[tail[1]!]!
      body = body.slice(0, tail.index)
    }
  }
  const sign2 = !sign && /^([-−])\s*/.exec(body) // "R$ -10,00"
  if (sign2) {
    neg = true
    body = body.slice(sign2[0].length)
  }
  let percent = false
  if (body.endsWith('%')) {
    percent = true
    body = body.slice(0, -1).trim()
  }
  if (!/^\d[\d.,]*\d$|^\d$/.test(body)) return asText
  if (/^0\d/.test(body)) return asText // 00123: an identifier, keep the zeros

  const dots = (body.match(/\./g) || []).length
  const commas = (body.match(/,/g) || []).length
  const groups = (sep: string) => new RegExp(`^\\d{1,3}(\\${sep}\\d{3})+$`).test(body)
  let thousands = ''
  let decimal = ''
  if (dots && commas) {
    decimal = body.lastIndexOf('.') > body.lastIndexOf(',') ? '.' : ','
    thousands = decimal === '.' ? ',' : '.'
  } else if (dots || commas) {
    const sep = dots ? '.' : ','
    const count = dots || commas
    if (count > 1) thousands = sep
    else if (/^[1-9]\d{0,2}[.,]\d{3}$/.test(body)) {
      const enLike = locale === 'en'
      if ((sep === '.' && !enLike) || (sep === ',' && enLike)) thousands = sep
      else decimal = sep
    } else decimal = sep
  }
  let intPart = body
  let frac = ''
  if (decimal) {
    const at = body.lastIndexOf(decimal)
    intPart = body.slice(0, at)
    frac = body.slice(at + 1)
  }
  if (thousands) {
    if (!new RegExp(`^\\d{1,3}(\\${thousands}\\d{3})+$`).test(intPart)) return asText
    intPart = intPart.split(thousands).join('')
  } else if (!/^\d+$/.test(intPart)) return asText
  if (!/^\d*$/.test(frac)) return asText
  if (!decimal && thousands && !groups(thousands)) return asText
  if ((intPart + frac).replace(/^0+/, '').length > 15) return asText

  let value = Number(frac ? `${intPart}.${frac}` : intPart)
  if (neg) value = -value
  const d = frac.length
  const zeros = d ? '.' + '0'.repeat(d) : ''
  if (percent) return { kind: 'number', value: value / 100, numFmt: `0${zeros}%` }
  const grouped = thousands ? `#,##0${zeros}` : d ? `0${zeros}` : undefined
  if (currency) return { kind: 'number', value, numFmt: `"${currency}" #,##0${zeros}` }
  return grouped ? { kind: 'number', value, numFmt: grouped } : { kind: 'number', value }
}

// The CSV delimiter follows the UI locale so a double-click opens in Excel:
// ";" for pt and es (their decimal separator is a comma), "," otherwise.
export function csvDelimiter(locale: TableLocale = 'pt'): ';' | ',' {
  return locale === 'pt' || locale === 'es' ? ';' : ','
}

// RFC 4180 (with the locale's delimiter): CRLF rows, a field with the delimiter,
// a quote or a line break is quoted with "" doubling. Values stay as displayed. A text cell that a spreadsheet would run as a formula (= @, or a
// +/- that is not a number) gets a leading apostrophe: the table is model output.
export function toCsv(headers: string[], rows: string[][], opts: { locale?: TableLocale } = {}): string {
  const locale = opts.locale ?? 'pt'
  const delim = csvDelimiter(locale)
  const field = (raw: string) => {
    let v = String(raw ?? '')
    if (/^[=@\t\r]/.test(v) || (/^[+\-−]/.test(v) && parseCell(v, locale).kind === 'text')) v = `'${v}`
    return v.includes(delim) || /["\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v
  }
  const line = (cells: string[]) => cells.map(field).join(delim) + '\r\n'
  return CSV_BOM + line(headers) + rows.map(line).join('')
}

const pad = (n: number) => String(n).padStart(2, '0')

// <caption or chat title, ASCII-safe, ≤ 80 chars>-YYYY-MM-DD.<ext>
export function exportFileName(base: string, date: Date, ext: 'csv' | 'xlsx'): string {
  const safe = String(base ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\w-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 80)
    .replace(/_+$/g, '')
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  return `${safe || 'tabela'}-${day}.${ext}`
}

export async function buildXlsx(
  headers: string[],
  rows: string[][],
  opts: { locale?: TableLocale; sheetName?: string } = {},
): Promise<Uint8Array> {
  const locale = opts.locale ?? 'pt'
  const mod = (await import('exceljs')) as unknown as { default?: typeof import('exceljs') } & typeof import('exceljs')
  const ExcelJS = mod.default ?? mod
  const wb = new ExcelJS.Workbook()
  const name = (opts.sheetName || 'Tabela').replace(/[\\/?*[\]:]/g, '_').slice(0, 31) || 'Tabela'
  const ws = wb.addWorksheet(name)
  const head = ws.addRow(headers)
  head.font = { bold: true }
  ws.views = [{ state: 'frozen', ySplit: 1 }]
  for (const r of rows) {
    const parsed = r.map((c) => parseCell(c, locale))
    const row = ws.addRow(parsed.map((p) => p.value))
    parsed.forEach((p, i) => {
      if (p.kind !== 'text' && p.numFmt) row.getCell(i + 1).numFmt = p.numFmt
    })
  }
  headers.forEach((h, i) => {
    const longest = Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length))
    ws.getColumn(i + 1).width = Math.min(60, Math.max(8, longest + 2))
  })
  return new Uint8Array(await wb.xlsx.writeBuffer())
}

export interface TableData {
  headers: string[]
  rows: string[][]
}

const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim()

// Reads what the table displays, straight from its DOM: markdown tables and the
// pivot are plain <table>s, so one reader covers both.
export function tableFromElement(table: HTMLTableElement): TableData {
  const cells = (tr: HTMLTableRowElement) => Array.from(tr.cells, (c) => clean(c.textContent))
  const headRows = Array.from(table.tHead?.rows ?? [])
  const bodyRows = [...Array.from(table.tBodies).flatMap((b) => Array.from(b.rows)), ...Array.from(table.tFoot?.rows ?? [])]
  if (!headRows.length && bodyRows.length) return { headers: cells(bodyRows[0]!), rows: bodyRows.slice(1).map(cells) }
  return { headers: headRows.length ? cells(headRows[headRows.length - 1]!) : [], rows: bodyRows.map(cells) }
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
