// layoutMap / mapToSvg (charts C4, design-charts §5.2 and §7): pure layout of a matched map, and its SVG string.
//
//   node --test shared/geo/layout.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { layoutMap, mapToSvg, pointsBaseLayer, type MapPalette } from './layout.ts'
import type { GeoLayerFile } from './types.ts'

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data')
const manifest = JSON.parse(fs.readFileSync(path.join(DATA, 'manifest.json'), 'utf8'))
const load = (layer: string): GeoLayerFile => {
  const f = manifest.files.find((x: { layer: string; scope?: string; name: string }) => x.layer === layer && !x.scope && !x.name.startsWith('keys.'))
  return JSON.parse(fs.readFileSync(path.join(DATA, f.name), 'utf8'))
}

const P: MapPalette = { seqLow: '#e0ecf8', seqHigh: '#1f4e8c', neg: '#b3261e', neutral: '#f5f5f5', noData: '#d9d9d9', hatch: '#888888', base: '#eeeeee', stroke: '#ffffff', ring: '#fafafa', categorical: ['#1f77b4', '#d62728', '#2ca02c'] }

const tiny: GeoLayerFile = {
  v: 1, layer: 'br-uf', viewBox: [1000, 500],
  projection: { type: 'conicEqualArea', scale: 1000, translate: [500, 250], rotate: [54, 0], parallels: [-2, -22] },
  features: [
    { k: 'BR-AA', n: 'Aa', d: 'M0 0L100 0L100 100L0 100Z', c: [50, 50] },
    { k: 'BR-BB', n: 'Bb', d: 'M200 0L300 0L300 100L200 100Z', c: [250, 50] },
    { k: 'BR-CC', n: 'Cc', d: 'M400 0L500 0L500 100L400 100Z', c: [450, 50] },
    { k: 'BR-DD', n: 'Dd', d: 'M600 0L700 0L700 100L600 100Z', c: [650, 50] },
  ],
}
const vals = (xs: Array<[string, number | null]>) => [{ name: 'v', data: xs.map(([label, value]) => ({ label, value })) }]

test('choropleth: quantile classes from seqLow to seqHigh, the extremes at the palette ends', () => {
  const ten: GeoLayerFile = { ...tiny, features: Array.from({ length: 10 }, (_, i) => ({ k: `K${i}`, n: `K${i}`, d: `M${i} 0L${i + 1} 0L${i + 1} 1Z`, c: [i, 0] as [number, number] })) }
  const l = layoutMap('choropleth', ten, vals(ten.features.map((f, i) => [f.k, i + 1] as [string, number])), P, 'en')
  const fills = l.regions.map((r) => r.fill)
  assert.equal(new Set(fills).size, 5, 'five classes')
  assert.equal(fills[0], P.seqLow)
  assert.equal(fills[9], P.seqHigh)
  assert.equal(l.legend.kind, 'sequential')
  assert.equal(l.legend.stops.length, 5)
})

test('choropleth: equal values share a class; fewer distinct values mean fewer classes', () => {
  const l = layoutMap('choropleth', tiny, vals([['BR-AA', 5], ['BR-BB', 5], ['BR-CC', 9], ['BR-DD', 9]]), P, 'en')
  assert.equal(new Set(l.regions.map((r) => r.fill)).size, 2)
  assert.equal(l.regions[0]!.value, 5)
})

test('choropleth: diverging when the values cross zero (neg, neutral, seqHigh)', () => {
  const l = layoutMap('choropleth', tiny, vals([['BR-AA', -10], ['BR-BB', 0], ['BR-CC', 5], ['BR-DD', 10]]), P, 'en')
  assert.equal(l.legend.kind, 'diverging')
  assert.equal(l.regions[0]!.fill, P.neg)
  assert.equal(l.regions[1]!.fill, P.neutral)
  assert.equal(l.regions[3]!.fill, P.seqHigh)
})

test('choropleth: a region with no value is noData and the legend says so, in the locale', () => {
  const l = layoutMap('choropleth', tiny, vals([['BR-AA', 1], ['BR-BB', 2]]), P, 'pt-BR')
  assert.equal(l.regions[2]!.fill, P.noData)
  assert.equal(l.regions[2]!.value, null)
  assert.ok(l.legend.stops.some((s) => s.fill === P.noData && s.label === 'Sem dados'))
  assert.ok(layoutMap('choropleth', tiny, vals([['BR-AA', 1]]), P, 'es').legend.stops.some((s) => s.label === 'Sin datos'))
  assert.ok(layoutMap('choropleth', tiny, vals([['BR-AA', 1]]), P, 'en').legend.stops.some((s) => s.label === 'No data'))
})

test('choropleth: a null value in the series is no data too; unknown keys are ignored', () => {
  const l = layoutMap('choropleth', tiny, vals([['BR-AA', null], ['BR-ZZ', 7], ['BR-BB', 3]]), P, 'en')
  assert.equal(l.regions[0]!.fill, P.noData)
  assert.equal(l.regions.length, 4)
})

const pts = (rows: Array<[number, number, number, string?]>, name = 'g') => [{ name, data: rows.map(([lat, lng, value, label]) => ({ label: label ?? '', lat, lng, value })) }]

test('pointmap: radius is a square-root scale from 3 to 18; a point outside the box is dropped', () => {
  const uf = load('br-uf')
  const l = layoutMap('pointmap', uf, pts([[-23.55, -46.63, 0, 'min'], [-3.1, -60.0, 25, 'q'], [-8.05, -34.88, 100, 'max']]), P, 'en')
  const [a, b, c] = l.points
  assert.equal(a!.r, 3)
  assert.equal(c!.r, 18)
  assert.ok(Math.abs(b!.r - (3 + 15 * Math.sqrt(0.25))) < 1e-9)
  for (const p of l.points) {
    assert.ok(p.cx >= 0 && p.cx <= 1000 && p.cy >= 0 && p.cy <= uf.viewBox[1])
  }
  assert.ok(l.points[1]!.cx < l.points[2]!.cx, 'Manaus is west of Recife')
  assert.ok(l.points[0]!.cy > l.points[2]!.cy && l.points[1]!.cy < l.points[2]!.cy, 'north is up')
  assert.equal(l.legend.kind, 'size')
})

test('pointmap: a point outside the base layer box (Paris on the UF map) is dropped, not clamped', () => {
  const l = layoutMap('pointmap', load('br-uf'), pts([[48.8, 2.3, 5, 'Paris'], [-23.55, -46.63, 5, 'SP']]), P, 'en')
  assert.deepEqual(l.points.map((p) => p.label), ['SP'])
})

test('pointmap: colour by group up to 3 groups, one hue beyond', () => {
  const uf = load('br-uf')
  const g = (n: number) => Array.from({ length: n }, (_, i) => pts([[-10 - i, -50, 1 + i]], `g${i}`)[0]!)
  const three = layoutMap('pointmap', uf, g(3), P, 'en')
  assert.deepEqual(three.points.map((p) => p.fill), P.categorical)
  assert.deepEqual(three.points.map((p) => p.group), ['g0', 'g1', 'g2'])
  assert.equal(three.legend.kind, 'categorical')
  const four = layoutMap('pointmap', uf, g(4), P, 'en')
  assert.ok(four.points.every((p) => p.fill === P.seqHigh))
  assert.equal(four.legend.kind, 'size')
})

test('pointmap: the base layer regions are filled with `base`', () => {
  const l = layoutMap('pointmap', tiny, pts([[-10, -50, 1]]), P, 'en')
  assert.ok(l.regions.every((r) => r.fill === P.base && r.value === null))
})

test('pointsBaseLayer: br-uf when every point is inside Brazil, else world', () => {
  assert.equal(pointsBaseLayer([[-23.5, -46.6, 1], [-3.1, -60, 2]]), 'br-uf')
  assert.equal(pointsBaseLayer([[-23.5, -46.6, 1], [48.8, 2.3, 2]]), 'world')
})

test('mapToSvg: no var(), no external reference, escaped text, well formed', () => {
  const l = layoutMap('choropleth', tiny, vals([['BR-AA', 1], ['BR-BB', 2], ['BR-CC', 3]]), P, 'en')
  const svg = mapToSvg(l, { title: 'Receita <b> & "x"', attribution: 'Natural Earth · IBGE', ariaLabel: 'Mapa: maior Cc' })
  assert.ok(!svg.includes('var('))
  assert.ok(!/url\((?!#)|<image|<script|<style|href=|@import|on[a-z]+=/i.test(svg))
  assert.ok(!svg.replace('xmlns="http://www.w3.org/2000/svg"', '').includes('http'))
  assert.match(svg, /^<svg [^>]*viewBox="0 0 1000 /)
  assert.match(svg, /role="img"/)
  assert.match(svg, /aria-label="Mapa: maior Cc"/)
  assert.match(svg, /data-chart-surface/)
  assert.ok(svg.includes('Receita &lt;b&gt; &amp; &quot;x&quot;'))
  assert.ok(svg.includes('Natural Earth · IBGE'))
  assert.equal((svg.match(/<path /g) ?? []).length, 4)
  assert.equal((svg.match(/<svg/g) ?? []).length, 1)
})

test('mapToSvg: a palette carrying var() is refused rather than serialized', () => {
  const l = layoutMap('choropleth', tiny, vals([['BR-AA', 1]]), { ...P, seqHigh: 'var(--chart-1)' }, 'en')
  const svg = mapToSvg(l, { attribution: 'x', ariaLabel: 'y' })
  assert.ok(!svg.includes('var('))
})

test('layout and svg are deterministic: the same input twice is byte-identical', () => {
  const run = () => mapToSvg(layoutMap('pointmap', load('br-uf'), pts([[-23.55, -46.63, 5, 'SP'], [-22.9, -43.2, 9, 'RJ']]), P, 'pt-BR'), { title: 't', attribution: 'a', ariaLabel: 'l' })
  assert.equal(run(), run())
  assert.ok(run().includes('<circle '))
})

test('a real choropleth over the 27 UFs lays out 27 regions', () => {
  const uf = load('br-uf')
  const l = layoutMap('choropleth', uf, vals(uf.features.map((f, i) => [f.k, i * 3 + 1] as [string, number])), P, 'pt-BR')
  assert.equal(l.regions.length, 27)
  assert.ok(l.regions.every((r) => r.value !== null && r.d.startsWith('M')))
  assert.deepEqual(l.viewBox, uf.viewBox)
})

test('choropleth: a key given twice colours its region from the first value, and the legend counts it once', () => {
  const l = layoutMap('choropleth', tiny, vals([['BR-AA', 1], ['BR-AA', 100], ['BR-BB', 2]]), P, 'en')
  assert.equal(l.regions[0]!.value, 1)
  assert.equal(l.legend.stops.filter((s) => s.fill !== P.noData).length, 2, 'two classes: 1 and 2 (the 100 never counted)')
})

test('mapToSvg textScale: the default is the unscaled output, a larger scale grows the legend and the attribution only', () => {
  const l = layoutMap('choropleth', tiny, vals([['BR-AA', 1], ['BR-BB', 2]]), P, 'en')
  const o = { attribution: 'A', ariaLabel: 'x' }
  assert.equal(mapToSvg(l, { ...o, textScale: 1 }), mapToSvg(l, o))
  const big = mapToSvg(l, { ...o, textScale: 1.6 })
  assert.match(big, /font-size="19\.2"/)
  assert.match(big, /font-size="16"/)
  assert.ok(Number(/height="([\d.]+)"/.exec(big)![1]) > Number(/height="([\d.]+)"/.exec(mapToSvg(l, o))![1]))
  assert.ok(!big.includes('var('))
})
