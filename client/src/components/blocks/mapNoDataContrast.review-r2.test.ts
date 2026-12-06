import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { layoutMap } from '../../../../shared/geo/layout.ts'
import { loadGeoKeyIndex } from '../../../../server/geoKeys.ts'
import { chartThemeFromApp, DEFAULT_CHART_THEME } from '../../../../shared/chart/theme.ts'
import { contrastRatio } from '../../../../shared/chartValue.ts'
import { mapPalette, planMap } from './mapModel.ts'
import type { ChartSpec } from '../../../../shared/chartSpec.ts'
import type { GeoLayerFile } from '../../../../shared/geo/types.ts'

const index = loadGeoKeyIndex()!
const dataDir = path.join(import.meta.dirname, '../../../../shared/geo/data')
const file = (name: string): GeoLayerFile => JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8'))
const spec = { v: 2, type: 'choropleth', data: { geo: [['AC', 1], ['AL', 2], ['AM', 3], ['AP', 4], ['BA', 5]] }, format: {} } as unknown as ChartSpec
const darkTokens: Record<string, string> = {
  '--surface': '#181c21', '--text': '#e6e9ed', '--muted': '#aeb5c0', '--faint': '#8d95a2',
  '--chart-1': '#8c98ff', '--chart-2': '#e8a13b', '--chart-3': '#4fc3a8', '--chart-4': '#e07bc6', '--chart-5': '#9aa3b0',
  '--chart-neg': '#e07a71', '--border-soft': '#242930', '--border': '#2d333c',
}
const darkTheme = chartThemeFromApp((token) => darkTokens[token] ?? null)

function checkAllClasses(theme: typeof DEFAULT_CHART_THEME, dark: boolean) {
  const plan = planMap(spec, index)!
  const layout = layoutMap('choropleth', file(plan.file), plan.series as never, mapPalette(theme, dark), 'en')
  const classes = layout.legend.stops.filter((s) => s.label !== 'No data').map((s) => s.fill!)
  assert.equal(classes.length, 5, 'the fixture produces all five map classes')
  const ratios = classes.map((fill) => Number(contrastRatio(layout.palette.noData, fill).toFixed(2)))
  assert.deepEqual(ratios.filter((ratio) => ratio < 3), [], `no-data must have >=3:1 contrast against every class fill; ratios were ${ratios.join(', ')}`)
}

test('no-data contrasts at least 3:1 with every one of the five light classes', () => checkAllClasses(DEFAULT_CHART_THEME, false))
test('no-data contrasts at least 3:1 with every one of the five dark classes', () => checkAllClasses(darkTheme, true))
