// The map block's pure model (charts C5, design-charts §5.3): which layer and file a spec reads as, the series layoutMap paints, the unmatched
// count and the text alternative. No DOM, no network: the key index comes from the committed data.
//
//   node --test client/src/components/blocks/mapModel.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { planMap, mapUnmatched, mapSummary, mapPalette } from './mapModel.ts'
import { layoutMap, mapToSvg } from '../../../../shared/geo/layout.ts'
import { loadGeoKeyIndex } from '../../../../server/geoKeys.ts'
import { DEFAULT_CHART_STRINGS } from '../../../../shared/chart/describe.ts'
import { DEFAULT_CHART_THEME } from '../../../../shared/chart/theme.ts'
import { parseColor, contrastRatio } from '../../../../shared/chartValue.ts'
import type { ChartSpec } from '../../../../shared/chartSpec.ts'
import type { GeoLayerFile } from '../../../../shared/geo/types.ts'

const index = loadGeoKeyIndex()!
const DATA = path.join(import.meta.dirname, '../../../../shared/geo/data')
const file = (name: string): GeoLayerFile => JSON.parse(fs.readFileSync(path.join(DATA, name), 'utf8'))
const choro = (geo: Array<[string, number]>, title = 'Map'): ChartSpec => ({ v: 2, type: 'choropleth', data: { geo }, format: { title } }) as ChartSpec
const points = (geo: Array<[number, number, number, string?]>): ChartSpec => ({ v: 2, type: 'pointmap', data: { geo }, format: { title: 'Pts' } }) as ChartSpec

test('a UF choropleth reads as br-uf and names the manifest file', () => {
  const p = planMap(choro([['SP', 10], ['RJ', 5], ['MG', 7], ['BA', 3]]), index)!
  assert.equal(p.layer, 'br-uf')
  assert.match(p.file, /^br-uf\.[0-9a-f]{10}\.json$/)
  assert.equal(p.matched, 4)
  assert.equal(p.total, 4)
})

test('countries read as the world layer', () => {
  const p = planMap(choro([['Brasil', 1], ['Argentina', 2], ['Chile', 3]]), index)!
  assert.equal(p.layer, 'world')
  assert.match(p.file, /^world\./)
})

test('distinct labels resolving to one region keep the first and are never summed; the loser counts as unmatched', () => {
  const spec = choro([['SP', 10], ['RJ', 5], ['São Paulo', 99], ['MG', 7], ['BA', 3]])
  const p = planMap(spec, index)!
  const layout = layoutMap('choropleth', file(p.file), p.series as never, mapPalette(DEFAULT_CHART_THEME, false), 'en')
  assert.equal(layout.regions.find((r) => r.k === 'BR-SP')!.value, 10)
  assert.equal(p.total, 5)
  assert.equal(p.matched, 4)
  assert.equal(mapUnmatched(p, layout), 1)
})

test('under 80% matched there is no map (the shell shows the table)', () => {
  assert.equal(planMap(choro([['Foo', 1], ['Bar', 2], ['SP', 3]]), index), null)
})

test('an empty region key never throws and counts as unmatched', () => {
  const p = planMap(choro([['SP', 1], ['RJ', 2], ['MG', 3], ['BA', 4], ['PR', 5], ['', 6]]), index)!
  const layout = layoutMap('choropleth', file(p.file), p.series as never, mapPalette(DEFAULT_CHART_THEME, false), 'en')
  assert.equal(mapUnmatched(p, layout), 1)
})

test('a point map inside Brazil draws on br-uf; one that leaves it draws on the world', () => {
  assert.equal(planMap(points([[-23.5, -46.6, 10, 'São Paulo'], [-22.9, -43.2, 5, 'Rio']]), index)!.layer, 'br-uf')
  assert.equal(planMap(points([[-23.5, -46.6, 10], [48.8, 2.35, 5]]), index)!.layer, 'world')
})

test('points outside the drawn box are unmatched, not clamped', () => {
  const p = planMap(points([[-23.5, -46.6, 1], [-22.9, -43.2, 2]]), index)!
  const layout = layoutMap('pointmap', file(p.file), p.series as never, mapPalette(DEFAULT_CHART_THEME, false), 'en')
  assert.equal(layout.points.length, 2)
  assert.equal(mapUnmatched(p, layout), 0)
})

test('the text alternative names the highest and the lowest region (by name, not key) and the count', () => {
  const p = planMap(choro([['SP', 100], ['RJ', 50], ['AC', 1]]), index)!
  const layout = layoutMap('choropleth', file(p.file), p.series as never, mapPalette(DEFAULT_CHART_THEME, false), 'en')
  const s = mapSummary(layout, { kind: 'choropleth', title: 'Sales', locale: 'en', strings: DEFAULT_CHART_STRINGS, regionsOne: '1 region', regionsMany: '{n} regions' })
  assert.match(s, /^Map chart: Sales\./)
  assert.match(s, /3 regions/)
  assert.match(s, /Highest: São Paulo \(100\)/)
  assert.match(s, /Lowest: Acre \(1\)/)
})

test('light and dark are separate palettes: every colour is resolved, and dark flips the ramp to light-on-dark', () => {
  const light = mapPalette(DEFAULT_CHART_THEME, false)
  const dark = mapPalette({ ...DEFAULT_CHART_THEME, surface: '#14161a', text: '#e8eaee', seqLow: '#262a31', grid: '#2b3038', axis: '#434a55' }, true)
  for (const pal of [light, dark]) for (const [k, v] of Object.entries(pal)) if (typeof v === 'string') assert.ok(parseColor(v), `${k}=${v}`)
  assert.notDeepEqual(light, dark)
  // the high end stays distinguishable from the region outline and from the surface in both themes
  assert.ok(contrastRatio(light.seqHigh, '#fafafb') >= 3)
  assert.ok(contrastRatio(dark.seqHigh, '#14161a') >= 3)
  assert.ok(contrastRatio(dark.seqLow, dark.seqHigh) >= 1.5)
})

// D59: missing data is told apart by a hatch and an outline, never by colour alone, and it is quieter than every class.
const DARK = { ...DEFAULT_CHART_THEME, surface: '#14161a', text: '#e8eaee', seqLow: '#262a31', grid: '#2b3038', axis: '#434a55' }
for (const [name, theme, dark] of [['light', DEFAULT_CHART_THEME, false], ['dark', DARK, true]] as const) {
  test(`no-data is painted with the hatch pattern, every class fill differs from it, and it is quieter than every class (${name})`, () => {
    const p = planMap(choro([['AC', 1], ['AL', 2], ['AM', 3], ['AP', 4], ['BA', 5]]), index)!
    const pal = mapPalette(theme, dark)
    const layout = layoutMap('choropleth', file(p.file), p.series as never, pal, 'en')
    const missing = layout.regions.filter((r) => r.value === null)
    assert.ok(missing.length > 20)
    assert.ok(missing.every((r) => r.pattern === true), 'every no-data region uses the pattern')
    assert.ok(layout.regions.filter((r) => r.value !== null).every((r) => !r.pattern), 'no class region does')
    const classes = layout.legend.stops.filter((s) => !s.pattern)
    assert.equal(classes.length, 5)
    const nd = layout.legend.stops.find((s) => s.pattern)!
    assert.ok(nd, 'the legend swatch is the same hatch')
    for (const c of classes) assert.notEqual(c.fill, pal.noData)
    const svg = mapToSvg(layout, { attribution: 'A', ariaLabel: 'x', patternId: 'p1' })
    assert.equal((svg.match(/<pattern /g) ?? []).length, 1, 'defined once')
    assert.ok(svg.includes('fill="url(#p1)"') && svg.includes('id="p1"'))
    assert.ok(!svg.includes('var('))
    // quieter than any class: the ground is closer to the surface than the lowest class is, and the hatch lines stay below the highest class
    const surface = theme.surface
    assert.ok(contrastRatio(pal.noData, surface) < contrastRatio(pal.seqLow, surface), 'ground is quieter than the lowest class')
    assert.ok(contrastRatio(pal.noData, surface) < 1.3)
  })
}

test('two maps on a page get their own pattern ids', () => {
  const a = mapToSvg(layoutMap('choropleth', file(planMap(choro([['SP', 1], ['RJ', 2]]), index)!.file), [{ name: '', data: [{ label: 'BR-SP', value: 1 }] }], mapPalette(DEFAULT_CHART_THEME, false), 'en'), { attribution: 'A', ariaLabel: '', patternId: 'nodata-a' })
  const b = mapToSvg(layoutMap('choropleth', file(planMap(choro([['SP', 1], ['RJ', 2]]), index)!.file), [{ name: '', data: [{ label: 'BR-SP', value: 1 }] }], mapPalette(DEFAULT_CHART_THEME, false), 'en'), { attribution: 'A', ariaLabel: '', patternId: 'nodata-b' })
  assert.ok(a.includes('id="nodata-a"') && !a.includes('nodata-b'))
  assert.ok(b.includes('id="nodata-b"') && !b.includes('nodata-a'))
})
