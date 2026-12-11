// The render host against a REAL Chromium (Playwright's, or the Google Chrome the CI unit job has;
// Apps uses @sparticuz/chromium, proven by spike S0). Offline, JS-off, lint + PNG for real pages.
//
//   node --test server/slideRender/chromiumHost.real.test.ts
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createChromiumHost } from './chromiumHost.ts'

const hits: string[] = []
const probe = http.createServer((req, res) => {
  hits.push(String(req.url))
  res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.alloc(8))
})
let base = ''
let host: ReturnType<typeof createChromiumHost>
let usable = false
let sandboxed = true

before(async () => {
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`
  // the sandbox is on by default; a CI container that forbids user namespaces gets the explicit opt-out, said out loud
  for (const sandbox of [true, false]) {
    host = createChromiumHost({ sandbox })
    if (await host.available()) {
      usable = true
      sandboxed = sandbox
      break
    }
    await host.close()
  }
  if (!sandboxed) console.log('# real host: the sandbox was refused here, running with sandbox:false')
})
after(async () => {
  await host?.close()
  await new Promise((r) => probe.close(r))
})

// decided when each test runs (the probe in before() has finished by then)
const needsBrowser = (t: { skip: (m: string) => void }) => {
  if (!usable) t.skip('[infra-skip: no Chromium or Chrome available]')
  return usable
}

test('real: a clean slide renders a 1280x720 PNG and a lint report with no findings', async (t) => {
  if (!needsBrowser(t)) return
  const r = await host.render('<section style="padding:60px"><h1 style="font:700 48px sans-serif;margin:0">Quarterly results</h1><p style="font:24px sans-serif">Revenue grew</p></section>')
  assert.ok(r.png && r.png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
  assert.equal(r.png.readUInt32BE(16), 1280)
  assert.equal(r.png.readUInt32BE(20), 720)
  assert.equal(r.lint.v, 1)
  assert.deepEqual(r.lint.findings, [])
  assert.ok(r.metrics.renderMs > 0)
})

test('real: an overflowing slide is reported by the same checker the tests use', async (t) => {
  if (!needsBrowser(t)) return
  const r = await host.render('<section><div style="width:200px;height:20px;overflow:hidden;font:40px sans-serif">An extremely long title that cannot possibly fit its small box</div></section>', { png: false })
  assert.equal(r.png, undefined)
  assert.ok(r.lint.findings.some((f) => f.rule === 'text_overflow'), JSON.stringify(r.lint.findings.map((f) => f.rule)))
})

test('real: offline. A slide that points at a live URL reaches nothing (0 requests at the server)', async (t) => {
  if (!needsBrowser(t)) return
  hits.length = 0
  const r = await host.render(
    `<section><h1 style="font:40px sans-serif">x</h1><img src="${base}/a.png" width=100 height=100><link rel=stylesheet href="${base}/b.css"><div style="background:url(${base}/c.png);width:50px;height:50px"></div></section>`,
    { png: false },
  )
  await new Promise((res) => setTimeout(res, 150))
  assert.deepEqual(hits, [], 'the page never touched the network')
  assert.ok(r.lint.findings.some((f) => f.rule === 'broken_asset'), 'the blocked image shows as a broken asset')
})

test('real: page scripts, handlers and javascript: URLs never run (CSP), yet the checker runs through CDP', async (t) => {
  if (!needsBrowser(t)) return
  const r = await host.render('<section><div id="a" style="width:100px;height:20px;overflow:hidden;font:12px sans-serif">ok</div><script>var a=document.getElementById("a");a.textContent="a very long text that would overflow the small box ".repeat(30)</script></section>', { png: false })
  assert.deepEqual(r.lint.findings.filter((f) => f.rule === 'text_overflow'), [], 'the inline script did not execute')
  const long = 'a very long text that would overflow the small box '.repeat(30)
  const h = await host.render(`<section><div id="b" style="width:100px;height:20px;overflow:hidden;font:12px sans-serif">ok</div><img src="data:image/gif;base64,AAAA" onerror="document.getElementById('b').textContent='${long}'" onload="document.getElementById('b').textContent='${long}'"></section>`, { png: false })
  assert.deepEqual(h.lint.findings.filter((f) => f.rule === 'text_overflow'), [], 'inline event handlers did not execute')
})

test('real: 6 concurrent renders on a 2-page pool all complete', async (t) => {
  if (!needsBrowser(t)) return
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => host.render(`<section><h2 style="font:30px sans-serif">Slide ${i}</h2></section>`)))
  assert.equal(rs.length, 6)
  assert.ok(rs.every((r) => r.png && r.lint.findings.length === 0))
})

// ---- T9 chart gate: a chart region carries visible marks, not an empty plot ---------------------------------------------------------------------------
import { PNG } from 'pngjs'
import { encodeChartAttr } from '../../shared/deckChartPlaceholders.ts'

const BAR_SPEC = { v: 2, type: 'bar', data: { series: [{ name: 'Receita', data: [{ label: 'Norte', value: 10 }, { label: 'Sul', value: 30 }, { label: 'Leste', value: 22 }] }] }, format: { title: 'Sul lidera' } }
const chartSlide = (spec: unknown) =>
  `<section style="padding:40px;background:#ffffff"><h2 style="font:700 32px sans-serif;margin:0 0 16px">Receita por região</h2><figure id="c" class="prism-chart" data-size="full" style="margin:0" data-prism-chart='${encodeChartAttr(spec)}'></figure></section>`

test('real: a chart figure is drawn offline: non-background pixels inside the chart rect, and the host reports 0 unrendered', async (t) => {
  if (!needsBrowser(t)) return
  const r = await host.render(chartSlide(BAR_SPEC))
  assert.equal(r.charts?.figures, 1)
  assert.equal(r.charts?.unrendered, 0)
  const png = PNG.sync.read(r.png as Buffer)
  // the figure sits under the 32px title inside a 40px padding: the 1120x520 plot box starts near (40, 100)
  let ink = 0
  for (let y = 120; y < 600; y++) for (let x = 60; x < 1180; x++) {
    const i = (y * png.width + x) * 4
    if (png.data[i]! < 235 || png.data[i + 1]! < 235 || png.data[i + 2]! < 235) ink++
  }
  assert.ok(ink > 5000, `the plot area has marks, not an empty box (ink pixels: ${ink})`)
  assert.equal(r.metrics.requestsBlocked, 0)
})
