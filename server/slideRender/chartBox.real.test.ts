// F13 in a REAL Chromium: the reproduced slide ctl/pt-bar-chart-r1 s2 (a data-size="half" chart, 540x420, in a grid cell that is only about 300px tall: the x-axis
// ticks run through the takeaway text under it). Sized from its box (`data-h`), the chart is redrawn by its own renderer and the slide re-measures to 0 text_overlap.
//   node --test server/slideRender/chartBox.real.test.ts
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createChromiumHost } from './chromiumHost.ts'
import type { SlideDocTemplate } from '../../shared/slideDocument.ts'

// the recorded slide, with the one change that reproduces the recorded run's layout: its title wrapped to two lines there (the DS face was wider than this
// test's system face), which left the chart's cell shorter than the 420px a `data-size="half"` chart is drawn at
const SLIDE = readFileSync(new URL('../../scripts/fixtures/chart-box/ctl-pt-bar-chart-r1-s2.html', import.meta.url), 'utf8')
  .trim()
  .replace('da receita de 2025</h1>', 'da receita de 2025 em todo o território nacional</h1>')
// the tokens the slide reads, as a DS would carry them (palette entries): nothing here is read by the engine by name
const TEMPLATE = {
  primaryColor: '#1a1e2e',
  backgroundColor: '#f4f6fa',
  secondaryColor: '#0f9d8a',
  palette: [
    { varName: '--fjord-gray-text', value: '#5c6178' },
    { varName: '--fjord-indigo', value: '#1a1e2e' },
    { varName: '--fjord-mist-medium', value: '#dfe5ef' },
    { varName: '--font-body', value: "Georgia, 'Times New Roman', serif" },
    { varName: '--font-heading', value: "Verdana, Geneva, sans-serif" },
  ],
} as unknown as SlideDocTemplate

let host: ReturnType<typeof createChromiumHost>
let usable = false
before(async () => {
  for (const sandbox of [true, false]) {
    host = createChromiumHost({ sandbox })
    if (await host.available()) {
      usable = true
      break
    }
    await host.close()
  }
})
after(async () => {
  await host?.close()
})

const overlaps = async (html: string) => (await host.render(html, { template: TEMPLATE, version: 2, png: false })).lint.findings.filter((f) => f.rule === 'text_overlap')

test('real: Chromium is present (no silent infra-skip)', () => {
  assert.ok(usable, 'a Chromium or Chrome must be available to run the F13 real-browser tests')
})

test('real: the reproduced slide overlaps with the stored size, and re-measures to 0 text_overlap with the figure sized from its cell', async () => {
  assert.ok(usable)
  const before = await overlaps(SLIDE)
  assert.ok(before.length > 0, 'the stored slide reproduces the chart-over-text overlap')
  const sized = SLIDE.replace('data-size="half"', 'data-size="half" data-h="260"')
  assert.notEqual(sized, SLIDE)
  assert.deepEqual(await overlaps(sized), [])
})
