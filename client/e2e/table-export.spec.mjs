// Export of chat tables (v2-scope item 3): markdown table, `table` block and
// pivot each offer CSV and Excel; the downloads carry the displayed data.
import { readFile } from 'node:fs/promises'
import { test, expect } from '@playwright/test'
import ExcelJS from 'exceljs'
import { loadFixtures, newVariantContext } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const body0 = () => JSON.parse(fx.routes[`GET /api/sessions/${ids.s3}/messages`].body)
const MODEL = JSON.parse(fx.routes[`GET /api/sessions/${ids.s1}/messages`].body).messages[1].model

const MD = 'Vendas:\n\n| Produto | Receita | Margem | Dia |\n|---|---|---|---|\n| Café, "premium" | R$ 1.234,56 | 12,5% | 2024-03-05 |\n| Chá | -7 | 3% | 05/03/2024 |\n'
const PIVOT = [
  { name: 'Loja', data: [{ label: 'Sul', value: 120 }, { label: 'Norte', value: 80 }] },
  { name: 'Online', data: [{ label: 'Sul', value: 90 }, { label: 'Norte', value: null }] },
]
const BLOCKS = [
  { type: 'table', title: 'Pedidos por região', columns: ['Região', 'Pedidos'], rows: Array.from({ length: 15 }, (_, i) => [`R${i}`, String(i * 10)]) },
  { type: 'chart', chartType: 'pivot', title: 'Receita por região e canal', rowLabel: 'Região', colLabel: 'Canal', valueLabel: 'Receita', series: PIVOT },
]

async function open(browser, locale = 'en-US') {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false, locale })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const body = body0()
  body.messages = [
    body.messages[0],
    {
      id: '9101', role: 'assistant', content: MD + '\n{{block:0}}\n\n{{block:1}}', attachments: null, model: MODEL,
      prompt_tokens: 1, completion_tokens: 1, blocks: BLOCKS, tool_calls: null, created_at: '2026-11-17T07:09:00.000Z',
      media_processing: null, intent_classify: null, reasoning: null,
    },
  ]
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
  await page.goto(`/#/chat/${ids.s3}`)
  await page.locator('[data-chart-type="pivot"] table').waitFor({ timeout: 15_000 })
  return { ctx, page, errors }
}

async function download(page, button) {
  const [dl] = await Promise.all([page.waitForEvent('download'), button.click()])
  return { name: dl.suggestedFilename(), buf: await readFile(await dl.path()) }
}

test('every table has keyboard-reachable CSV and Excel buttons', async ({ browser }) => {
  const { ctx, page, errors } = await open(browser)
  const groups = page.locator('[data-table-export]')
  await expect(groups).toHaveCount(3)
  for (const g of await groups.all()) {
    await expect(g.getByRole('button', { name: 'CSV' })).toBeVisible()
    await expect(g.getByRole('button', { name: 'Excel (.xlsx)' })).toBeVisible()
  }
  const csv = groups.first().getByRole('button', { name: 'CSV' })
  await csv.focus()
  await expect(csv).toBeFocused()
  expect(errors).toEqual([])
  await ctx.close()
})

test('markdown table (en UI): comma CSV with BOM, Excel has numeric cells', async ({ browser }) => {
  const { ctx, page, errors } = await open(browser)
  const g = page.locator('.prose-chat [data-table-export]').first()
  const csv = await download(page, g.getByRole('button', { name: 'CSV' }))
  expect(csv.name).toMatch(/\.csv$/)
  expect(csv.name).toMatch(/-\d{4}-\d{2}-\d{2}\.csv$/)
  expect([...csv.buf.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
  expect(csv.buf.toString('utf8').slice(1)).toBe(
    'Produto,Receita,Margem,Dia\r\n"Café, ""premium""","R$ 1.234,56","12,5%",2024-03-05\r\n' +
      'Chá,-7,3%,05/03/2024\r\n',
  )
  const x = await download(page, g.getByRole('button', { name: 'Excel (.xlsx)' }))
  expect(x.name).toMatch(/\.xlsx$/)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(x.buf)
  const ws = wb.worksheets[0]
  expect(ws.getCell('B2').value).toBe(1234.56)
  expect(ws.getCell('C2').value).toBeCloseTo(0.125, 10)
  expect(ws.getCell('C2').numFmt).toMatch(/%/)
  expect(ws.getCell('D2').value).toBeInstanceOf(Date)
  expect(ws.getCell('D3').value).toBe('05/03/2024')
  expect(ws.getCell('B3').value).toBe(-7)
  expect(errors).toEqual([])
  await ctx.close()
})

test('markdown table (pt-BR UI): semicolon CSV opens in Excel by double-click', async ({ browser }) => {
  const { ctx, page, errors } = await open(browser, 'pt-BR')
  const g = page.locator('.prose-chat [data-table-export]').first()
  await expect(g).toHaveAttribute('aria-label', 'Exportar tabela')
  const csv = await download(page, g.getByRole('button', { name: 'CSV' }))
  expect([...csv.buf.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
  const text = csv.buf.toString('utf8').slice(1)
  expect(text).toBe('Produto;Receita;Margem;Dia\r\n"Café, ""premium""";R$ 1.234,56;12,5%;2024-03-05\r\n' + 'Chá;-7;3%;05/03/2024\r\n')
  expect(text).not.toMatch(/sep=/)
  expect(errors).toEqual([])
  await ctx.close()
})

test('table block exports every row (not just the 12 shown) named after its title', async ({ browser }) => {
  const { ctx, page } = await open(browser)
  const frame = page.locator('[data-block="table"]')
  await expect(frame.locator('tbody tr')).toHaveCount(12)
  const csv = await download(page, frame.getByRole('button', { name: 'CSV' }))
  expect(csv.name).toMatch(/^Pedidos_por_regiao-\d{4}-\d{2}-\d{2}\.csv$/)
  expect(csv.buf.toString('utf8').trim().split('\r\n')).toHaveLength(16)
  await ctx.close()
})

test('pivot exports its headers, totals and an empty cell', async ({ browser }) => {
  const { ctx, page } = await open(browser)
  const x = await download(page, page.locator('[data-chart-type="pivot"]').getByRole('button', { name: 'Excel (.xlsx)' }))
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(x.buf)
  const ws = wb.worksheets[0]
  expect(ws.getRow(1).values.slice(1)).toEqual(['Região / Canal', 'Loja', 'Online', 'Total'])
  expect(ws.getRow(2).values.slice(1)).toEqual(['Sul', 120, 90, 210])
  expect(ws.getCell('C3').value).toBe('—')
  await ctx.close()
})
