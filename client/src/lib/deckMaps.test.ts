// Maps in a deck (charts C6, design-charts §R.13): a `data-prism-chart` figure of type choropleth or pointmap is drawn once its geometry has loaded
// (preload), stays the stored placeholder until then, and becomes a table when the data does not read as a map. The drawing is the chat's own layout
// (layoutMap + mapToSvg). The geometry comes from the committed files, through the same fetcher shape the client uses (no network here).
//
//   node --test client/src/lib/deckMaps.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createDeckMaps } from './deckMaps.ts'
import { resetGeoCache } from './geoClient.ts'
import { resolveDeckCharts, stripResolvedDeckCharts, encodeChartAttr, findChartFigures } from '../../../shared/deckChartPlaceholders.ts'
import { renderChartSvg } from '../../../shared/chart/svg.ts'
import { chartThemeFromTemplate, DEFAULT_CHART_THEME } from '../../../shared/chart/theme.ts'
import { DEFAULT_CHART_STRINGS } from '../../../shared/chart/describe.ts'
import { isMapType } from '../../../shared/chart/support.ts'
import type { ChartSpec } from '../../../shared/chartSpec.ts'

const DATA = path.join(import.meta.dirname, '../../../shared/geo/data')
const read = (name: string) => JSON.parse(fs.readFileSync(path.join(DATA, name), 'utf8'))
const fetcher = (log: string[] = [], fail = false) => async (name: string): Promise<unknown> => {
  log.push(name)
  if (fail) throw new Error('HTTP 503')
  const p = path.join(DATA, name)
  if (!/^[A-Za-z0-9._-]+$/.test(name) || !fs.existsSync(p)) throw new Error(`HTTP 404 ${name}`)
  return JSON.parse(fs.readFileSync(p, 'utf8'))
}

const UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO']
const uf = { v: 2, type: 'choropleth', data: { geo: UFS.map((u, i) => [u, 10 + i * 3]) }, format: { title: 'Receita por UF' } } as ChartSpec
const world = { v: 2, type: 'choropleth', data: { geo: [['Brazil', 40], ['United States', 90], ['France', 20], ['Japan', 55], ['India', 70], ['Australia', 30]] }, format: { title: 'Mundo' } } as ChartSpec
const points = { v: 2, type: 'pointmap', data: { geo: [[-23.55, -46.63, 100, 'São Paulo'], [-22.9, -43.2, 80, 'Rio'], [-3.1, -60.0, 40, 'Manaus'], [-12.97, -38.5, 60, 'Salvador']] }, format: { title: 'Lojas' } } as ChartSpec
const spMuns = read(fs.readdirSync(DATA).find((f) => f.startsWith('keys.br-mun'))!) as Array<{ name: string; uf: string }>
const sp = { v: 2, type: 'choropleth', data: { geo: spMuns.filter((m) => m.uf === 'SP').slice(0, 120).map((m, i) => [`${m.name} - SP`, 5 + i]) }, format: { title: 'Municípios de SP' } } as ChartSpec
const nonsense = { v: 2, type: 'choropleth', data: { geo: [['Foo', 1], ['Bar', 2], ['Baz', 3]] }, format: { title: 'x' } } as ChartSpec

const figure = (spec: unknown, size = 'full') => `<figure class="prism-chart" data-size="${size}" data-prism-chart='${encodeChartAttr(spec)}'></figure>`
const slide = (inner: string) => `<section class="slide"><h2>Mapa</h2>${inner}</section>`

function resolver(maps: ReturnType<typeof createDeckMaps>, theme = DEFAULT_CHART_THEME) {
  return (html: string) => resolveDeckCharts(html, theme, { render: (s, c) => (isMapType(s.type) ? maps.render(s, c) : renderChartSvg(s, c)), pending: (s) => isMapType(s.type) && maps.pending(s), strings: DEFAULT_CHART_STRINGS, locale: 'pt' })
}
const svgOf = (html: string) => /<svg[^>]*data-prism-chart-svg[\s\S]*?<\/svg>/.exec(html)?.[0] || ''

test('before the geometry has loaded a map figure is the stored placeholder: no table, no drawing', () => {
  resetGeoCache()
  const maps = createDeckMaps(fetcher())
  const stored = slide(figure(uf))
  assert.equal(resolver(maps)(stored), stored)
})

test('preload then resolve: a BR-UF choropleth is one self-contained SVG with the 27 regions, and the stored form is the attribute only', async () => {
  resetGeoCache()
  const maps = createDeckMaps(fetcher())
  const stored = slide(figure(uf))
  await maps.preload([stored])
  const out = resolver(maps)(stored)
  const svg = svgOf(out)
  assert.match(svg, /^<svg[^>]*role="img"/)
  assert.equal((svg.match(/<path /g) || []).length >= 27, true)
  assert.ok(!svg.includes('var('), 'resolved colours only')
  assert.ok(!/<script|<style|href=["'](?!#)/i.test(svg), 'no script, no style sheet, no external reference')
  assert.equal(((/<svg[^>]*>/.exec(svg) as RegExpExecArray)[0].match(/\brole=/g) || []).length, 1)
  assert.match(/aria-label="[^"]*"/.exec(svg)![0], /Receita por UF/, 'the text alternative names the map')
  assert.equal(stripResolvedDeckCharts(out), stored)
  assert.equal(findChartFigures(out).length, 1)
})

test('the map fits its figure box (contain) and keeps its aspect', async () => {
  resetGeoCache()
  const maps = createDeckMaps(fetcher())
  for (const [size, box] of [['full', [1120, 520]], ['half', [540, 420]], ['third', [350, 300]]] as const) {
    const stored = slide(figure(uf, size))
    await maps.preload([stored])
    const open = /<svg[^>]*>/.exec(svgOf(resolver(maps)(stored)))![0]
    const [w, h] = [Number(/\bwidth="(\d+)"/.exec(open)![1]), Number(/\bheight="(\d+)"/.exec(open)![1])]
    assert.ok(w <= box[0] && h <= box[1], `${size}: ${w}x${h} inside ${box.join('x')}`)
    assert.ok(w === box[0] || h === box[1], `${size}: touches one side`)
    const vb = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(open)!
    assert.ok(Math.abs(w / h - Number(vb[1]) / Number(vb[2])) < 0.02, `${size}: aspect kept`)
  }
})

test('a world choropleth, a point map and a municipality map each draw', async () => {
  resetGeoCache()
  const maps = createDeckMaps(fetcher())
  const stored = slide(figure(world, 'half') + figure(points, 'half'))
  const stored2 = slide(figure(sp))
  await maps.preload([stored, stored2])
  const a = resolver(maps)(stored)
  assert.equal((a.match(/data-prism-chart-svg/g) || []).length, 2)
  assert.ok((svgOf(a).match(/<path /g) || []).length > 100, 'the world has many countries')
  assert.match(a, /<circle /, 'the point map draws its points')
  const b = resolver(maps)(stored2)
  assert.ok((svgOf(b).match(/<path /g) || []).length >= 600, 'the whole SP geometry is drawn (regions without data stay as ground)')
})

test('a map whose labels do not resolve becomes a table (not a map)', async () => {
  resetGeoCache()
  const maps = createDeckMaps(fetcher())
  const stored = slide(figure(nonsense))
  await maps.preload([stored])
  const out = resolver(maps)(stored)
  assert.match(out, /<table/)
  assert.ok(!out.includes('data-prism-chart-svg'))
})

// A transient failure is retried with backoff (bounded); only then is the figure the table. Time is injected: no test sleeps.
const noSleep = () => {
  const waits: number[] = []
  return { waits, sleep: async (ms: number) => void waits.push(ms) }
}
const flaky = (failFirst: number, log: string[] = []) => {
  let calls = 0
  const ok = fetcher(log)
  return async (name: string): Promise<unknown> => {
    if (calls++ < failFirst) throw new Error('HTTP 503')
    return ok(name)
  }
}

test('a transient geometry failure is retried with backoff and the map then draws (QA r1: the preview no longer stays blank)', async () => {
  resetGeoCache()
  const t = noSleep()
  const maps = createDeckMaps(flaky(2), { sleep: t.sleep })
  const stored = slide(figure(uf))
  assert.equal(await maps.preload([stored]), true)
  assert.match(svgOf(resolver(maps)(stored)), /^<svg/)
  assert.equal(t.waits.length, 2)
  assert.ok(t.waits[1]! > t.waits[0]!, 'the backoff grows')
})

test('a geometry that keeps failing is tried a bounded number of times, then the figure is its table (preview and export alike)', async () => {
  resetGeoCache()
  const log: string[] = []
  const t = noSleep()
  const maps = createDeckMaps(fetcher(log, true), { sleep: t.sleep })
  const stored = slide(figure(uf))
  assert.equal(resolver(maps)(stored), stored, 'before the preload: the placeholder')
  await maps.preload([stored]) // never rejects
  assert.equal(log.filter((n) => n === 'manifest.json').length, 3, 'three attempts, then it gives up')
  assert.equal(t.waits.length, 2)
  assert.match(resolver(maps)(stored), /<table/)
  assert.ok(!resolver(maps)(stored).includes('data-prism-chart-svg'))
})

test('a later preload (another edit, another open) tries again: giving up is not forever', async () => {
  resetGeoCache()
  const t = noSleep()
  let down = true
  const ok = fetcher()
  const maps = createDeckMaps(async (n) => (down ? Promise.reject(new Error('HTTP 503')) : ok(n)), { sleep: t.sleep })
  const stored = slide(figure(uf))
  await maps.preload([stored])
  assert.match(resolver(maps)(stored), /<table/)
  down = false
  resetGeoCache()
  await maps.preload([stored])
  assert.match(svgOf(resolver(maps)(stored)), /^<svg/)
})

test('preload fetches only what a deck needs: no geometry for a deck without maps, one file per layer', async () => {
  resetGeoCache()
  const log: string[] = []
  const maps = createDeckMaps(fetcher(log))
  const names = (): string[] => log
  await maps.preload([slide('<p>sem mapa</p>'), slide(figure({ v: 2, type: 'bar', data: { series: [{ name: 'a', data: [{ label: 'x', value: 1 }] }] } }))])
  assert.deepEqual(log, [])
  await maps.preload([slide(figure(uf)), slide(figure(uf, 'half'))])
  assert.equal(names().filter((n) => n.startsWith('br-uf.')).length, 1)
  assert.ok(!names().some((n) => n.startsWith('keys.br-mun')), 'the 370 KB municipality keys stay unloaded')
})

test('the drawing is deterministic and re-themes with the design system (same map, two DS, nothing tuned to either)', async () => {
  resetGeoCache()
  const maps = createDeckMaps(fetcher())
  const stored = slide(figure(uf))
  await maps.preload([stored])
  const A = chartThemeFromTemplate({ primaryColor: '#0b6e4f', accentColor: '#d1495b', backgroundColor: '#fdfaf3' })
  const B = chartThemeFromTemplate({ primaryColor: '#7b2cbf', accentColor: '#ff6b35', backgroundColor: '#10121a' })
  const a1 = resolver(maps, A)(stored)
  assert.equal(resolver(maps, A)(stored), a1)
  const b = resolver(maps, B)(stored)
  assert.notEqual(svgOf(a1), svgOf(b))
  assert.ok(!svgOf(b).includes('var('))
})

test('D83: a whole-Brazil municipality map draws all 5,570 regions, none of them as no-data', async () => {
  resetGeoCache()
  const maps = createDeckMaps(fetcher())
  const all = { v: 2, type: 'choropleth', data: { geo: spMuns.length ? (read(fs.readdirSync(DATA).find((f) => f.startsWith('keys.br-mun'))!) as Array<{ name: string; uf: string }>).map((m, i) => [`${m.name} - ${m.uf}`, i % 100]) : [] }, format: { title: 'Brasil' } } as ChartSpec
  const stored = slide(figure(all))
  await maps.preload([stored])
  const svg = svgOf(resolver(maps)(stored))
  assert.equal(((/<g transform="translate\(0 [\d.]+\)">([\s\S]*?)<\/g>/.exec(svg) as RegExpExecArray)[1]!.match(/<path /g) || []).length, 5570)
  assert.ok(!svg.includes('fill="url(#nodata'), 'every region has a value')
})
