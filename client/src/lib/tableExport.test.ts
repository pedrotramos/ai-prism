import { test } from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import { parseCell, toCsv, csvDelimiter, exportFileName, buildXlsx, CSV_BOM } from './tableExport.ts'

const num = (s: string, locale = 'pt') => {
  const c = parseCell(s, locale)
  assert.equal(c.kind, 'number', `${s} should be numeric`)
  return c as Extract<ReturnType<typeof parseCell>, { kind: 'number' }>
}

test('parseCell: pt-BR numbers', () => {
  assert.equal(num('1.234,56').value, 1234.56)
  assert.equal(num('12,5').value, 12.5)
  assert.equal(num('1.234.567').value, 1234567)
  assert.equal(num('-1.234,56').value, -1234.56)
  assert.equal(num('R$ 1.234,56').value, 1234.56)
  assert.equal(num('-R$ 10,00').value, -10)
  assert.equal(num('(1.234,50)').value, -1234.5)
  assert.equal(num('1.234').value, 1234) // pt thousands group
})

test('parseCell: en numbers follow the locale for a lone separator', () => {
  assert.equal(num('1,234.56', 'en').value, 1234.56)
  assert.equal(num('1,234', 'en').value, 1234)
  assert.equal(num('$1,234.50', 'en').value, 1234.5)
  assert.equal(num('-0.5', 'en').value, -0.5)
  assert.equal(num('1,234,567', 'en').value, 1234567)
})

test('parseCell: percent becomes a fraction with a % format', () => {
  const c = num('12,5%')
  assert.ok(Math.abs(c.value - 0.125) < 1e-12)
  assert.equal(c.numFmt, '0.0%')
  assert.equal(num('-3%').numFmt, '0%')
})

test('parseCell: text stays text', () => {
  for (const s of ['', 'abc', '00123', '12/03/2024', 'Q1 2024', '1,2,3x', '+55 11 99999-0000', '12345678901234567890', '—']) {
    assert.equal(parseCell(s, 'pt').kind, 'text', s)
  }
})

test('parseCell: ISO dates become dates, other dates stay text', () => {
  const c = parseCell('2024-03-05', 'pt')
  assert.equal(c.kind, 'date')
  assert.equal((c as { value: Date }).value.toISOString().slice(0, 10), '2024-03-05')
  assert.equal(parseCell('2024-13-45', 'pt').kind, 'text')
  assert.equal(parseCell('05/03/2024', 'pt').kind, 'text')
})

test('csvDelimiter: ";" for pt and es, "," for en', () => {
  assert.equal(csvDelimiter('pt'), ';')
  assert.equal(csvDelimiter('es'), ';')
  assert.equal(csvDelimiter('en'), ',')
})

test('toCsv (en): comma delimiter, RFC 4180 quoting, CRLF, BOM', () => {
  const csv = toCsv(['Nome', 'Nota, final'], [['Ana "A"', '1,5'], ['linha\nquebrada', ''], ['plain', 'x;y']], { locale: 'en' })
  assert.equal(CSV_BOM, '\uFEFF')
  assert.ok(csv.startsWith('\uFEFF'))
  assert.equal(csv.slice(1), 'Nome,"Nota, final"\r\n"Ana ""A""","1,5"\r\n"linha\nquebrada",\r\nplain,x;y\r\n')
})

test('toCsv (pt): semicolon delimiter, numbers as displayed, no sep= line', () => {
  const csv = toCsv(['Produto', 'Receita; total'], [['Café "A"', 'R$ 1.234,56'], ['a;b', '12,5%'], ['x', '1,5']], { locale: 'pt' })
  assert.equal(csv.slice(1), 'Produto;"Receita; total"\r\n"Café ""A""";R$ 1.234,56\r\n"a;b";12,5%\r\nx;1,5\r\n')
  assert.ok(!/sep=/.test(csv))
  assert.equal(toCsv(['a'], [['1,5']], { locale: 'es' }).slice(1), 'a\r\n1,5\r\n')
})

test('toCsv: neutralises spreadsheet formulas but keeps negative numbers', () => {
  const csv = toCsv(['a'], [['=SUM(A1)'], ['@x'], ['-12,5'], ['-cmd|calc']], { locale: 'en' })
  const lines = csv.slice(1).split('\r\n')
  assert.equal(lines[1], "'=SUM(A1)")
  assert.equal(lines[2], "'@x")
  assert.equal(lines[3], '"-12,5"')
  assert.equal(lines[4], "'-cmd|calc")
})

test('exportFileName: caption, sanitised, dated', () => {
  const d = new Date('2024-03-05T12:00:00Z')
  assert.equal(exportFileName('Receita por região / canal', d, 'csv'), 'Receita_por_regiao_canal-2024-03-05.csv')
  assert.equal(exportFileName('', d, 'xlsx'), 'tabela-2024-03-05.xlsx')
  assert.equal(exportFileName('../../etc:passwd*?', d, 'csv'), 'etc_passwd-2024-03-05.csv')
  assert.ok(exportFileName('x'.repeat(300), d, 'csv').length <= 80 + '-2024-03-05.csv'.length)
})

test('buildXlsx: numbers are numeric cells, text stays text', async () => {
  const buf = await buildXlsx(['Produto', 'Receita', 'Margem', 'Dia', 'Cod'], [
    ['A', 'R$ 1.234,56', '12,5%', '2024-03-05', '00123'],
    ['B', '-7', '3%', '05/03/2024', 'n/d'],
  ], { locale: 'pt', sheetName: 'Receita: por/região?' })
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.from(buf) as never)
  const ws = wb.worksheets[0]!
  assert.equal(ws.name, 'Receita_ por_região_')
  assert.deepEqual((ws.getRow(1).values as unknown[]).slice(1), ['Produto', 'Receita', 'Margem', 'Dia', 'Cod'])
  const r2 = ws.getRow(2)
  assert.equal(r2.getCell(2).value, 1234.56)
  assert.equal(typeof r2.getCell(2).value, 'number')
  assert.ok(Math.abs((r2.getCell(3).value as number) - 0.125) < 1e-12)
  assert.match(String(r2.getCell(3).numFmt), /%/)
  assert.ok(r2.getCell(4).value instanceof Date)
  assert.equal(r2.getCell(5).value, '00123')
  const r3 = ws.getRow(3)
  assert.equal(r3.getCell(2).value, -7)
  assert.equal(r3.getCell(4).value, '05/03/2024')
  assert.equal(r3.getCell(5).value, 'n/d')
})
