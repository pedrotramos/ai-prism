// F4 in a REAL Chromium: `RenderOptions.fit` makes the host fit the slide in the same page before the final lint and PNG, and hands back the fitted section and the
// FitResult. When the fit sizes a chart (`data-h`), the slide is rendered AGAIN through the real chart renderer (F13's `chartBoxOf`) and the fit plus the lint run again
// on that re-render: the lint the host returns is the lint of the real redraw, never of the in-page approximation (F3 QA r2).
//   node --test server/slideRender/chromiumHost.fit.real.test.ts
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createChromiumHost } from './chromiumHost.ts'
import type { SlideDocTemplate } from '../../shared/slideDocument.ts'

const fx = (dir: string, name: string) => readFileSync(new URL(`../../scripts/fixtures/${dir}/${name}`, import.meta.url), 'utf8').replace(/<!--[\s\S]*?-->\s*/, '').trim()
// the F13 chart slide, with its title wrapped to two lines as in the recorded run (so the chart's cell is shorter than the chart)
const CHART = fx('chart-box', 'ctl-pt-bar-chart-r1-s2.html').replace('da receita de 2025</h1>', 'da receita de 2025 em todo o território nacional</h1>')
const TEMPLATE = {
  primaryColor: '#1a1e2e',
  backgroundColor: '#f4f6fa',
  secondaryColor: '#0f9d8a',
  palette: [
    { varName: '--fjord-gray-text', value: '#5c6178' },
    { varName: '--fjord-indigo', value: '#1a1e2e' },
    { varName: '--fjord-mist-medium', value: '#dfe5ef' },
    { varName: '--font-body', value: "Georgia, 'Times New Roman', serif" },
    { varName: '--font-heading', value: 'Verdana, Geneva, sans-serif' },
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
const GEOMETRY = ['text_overflow', 'out_of_bounds', 'text_overlap']
const geometry = (r: { lint: { findings: Array<{ rule: string }> } }) => r.lint.findings.filter((f) => GEOMETRY.includes(f.rule))

test('real: Chromium is present (no silent infra-skip)', () => {
  assert.ok(usable, 'a Chromium or Chrome must be available to run the F4 real-browser tests')
})

test('real: an overflowing slide comes back fitted: clean lint, the fitted section, the FitResult, no stamps', async () => {
  assert.ok(usable)
  const html = fx('slide-fit', 'overflow-list.html')
  const plain = await host.render(html, { png: false })
  assert.ok(geometry(plain).length > 0, 'the fixture overflows without the fit')
  const r = await host.render(html, { png: false, fit: {} })
  assert.deepEqual(geometry(r), [])
  assert.equal(r.fit?.outcome, 'fitted')
  assert.ok(r.fit!.scale < 1)
  assert.ok(r.html && r.html !== html)
  assert.match(r.html!, /data-prism-fit="0\.\d+"/)
  assert.doesNotMatch(r.html!, /data-pf=/, 'the engine stamps never leave the host')
  // the returned section, rendered on its own with no fit, is the page the host measured
  const again = await host.render(r.html!, { png: false })
  assert.deepEqual(geometry(again), [])
})

test('real: a slide that fits is untouched: fit clean, no html back; and without the option nothing changes', async () => {
  assert.ok(usable)
  const html = fx('slide-fit', 'fits-clean.html')
  const r = await host.render(html, { png: false, fit: {} })
  assert.equal(r.fit?.outcome, 'clean')
  assert.equal(r.html, undefined)
  const off = await host.render(html, { png: false })
  assert.equal(off.fit, undefined)
  assert.equal(off.html, undefined)
  const falsy = await host.render(html, { png: false, fit: false })
  assert.equal(falsy.fit, undefined)
})

test('real: the PNG is the fitted slide', async () => {
  assert.ok(usable)
  const html = fx('slide-fit', 'overflow-list.html')
  const a = await host.render(html, { png: true })
  const b = await host.render(html, { png: true, fit: {} })
  assert.ok(a.png && b.png)
  assert.notDeepEqual(a.png, b.png)
})

test('real: a chart the fit sizes is re-rendered through the real chart renderer, and the lint returned is the lint of that redraw', async () => {
  assert.ok(usable)
  const stored = await host.render(CHART, { template: TEMPLATE, version: 2, png: false })
  assert.ok(stored.lint.findings.some((f) => f.rule === 'text_overlap'), 'the stored slide overlaps (the F13 reproduction)')
  const r = await host.render(CHART, { template: TEMPLATE, version: 2, png: false, fit: {} })
  assert.match(r.html ?? '', /data-h="\d+"/, 'the fit sized the figure box')
  assert.deepEqual(r.lint.findings.filter((f) => f.rule === 'text_overlap'), [])
  // the lint the host returned equals the lint of an independent render of the section it returned: it was measured on the real redraw
  const again = await host.render(r.html!, { template: TEMPLATE, version: 2, png: false })
  const key = (x: { lint: { findings: Array<{ rule: string; severity: string; path: string }> } }) => x.lint.findings.map((f) => `${f.rule}|${f.severity}|${f.path}`).sort()
  assert.deepEqual(key(r), key(again))
  assert.equal(r.charts?.figures, 1)
  assert.equal(r.charts?.unrendered, 0)
})

test('real: a chart slide fitted by data-h is geometry-clean after the real re-render, and the PNG is of that re-render (not the in-page approximation)', async () => {
  assert.ok(usable)
  const r = await host.render(CHART, { template: TEMPLATE, version: 2, png: true, fit: {} })
  const h = /data-h="(\d+)"/.exec(r.html ?? '')?.[1]
  assert.ok(h, 'the fit sized the figure box')
  assert.deepEqual(geometry(r), [], 'clean on the host\'s own (re-mounted) page')
  // an independent render of the returned section: same pixels, so the host's PNG was taken after the figure was redrawn at data-h
  const again = await host.render(r.html!, { template: TEMPLATE, version: 2, png: true })
  assert.deepEqual(geometry(again), [])
  assert.ok(r.png && again.png)
  assert.deepEqual(r.png, again.png)
})
