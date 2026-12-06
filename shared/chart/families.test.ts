// Chart families (design-charts.md §R.8 CH2, the 250 KB-per-chunk gate): the first chart loads the core; Sankey, Treemap, Boxplot, Heatmap, Funnel and
// Custom (the dumbbell) each load on demand. The loader caches a success, forgets a failure (so "Try again" works) and never loads a family twice.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { familyOf, createFamilyLoader, FAMILIES } from './families.ts'
import { RENDERABLE_TYPES } from './testFixtures.ts'
import type { Family } from './families.ts'

test('every type maps to the core or to exactly one family', () => {
  assert.deepEqual(
    Object.fromEntries(RENDERABLE_TYPES.map((t) => [t, familyOf(t)])),
    {
      bar: null, line: null, area: null, combo: null, scatter: null, bubble: null, histogram: null, box: 'boxplot', heatmap: 'heatmap', treemap: 'treemap',
      waterfall: null, funnel: 'funnel', sankey: 'sankey', pie: null, donut: null, kpi: null, bullet: null, slope: null, dumbbell: 'custom',
    }
  )
  assert.deepEqual([...FAMILIES].sort(), ['boxplot', 'custom', 'funnel', 'heatmap', 'sankey', 'treemap'])
  assert.equal(familyOf('choropleth'), null)
})

function loaderWith(fail: Set<Family> = new Set()) {
  const calls: Family[] = []
  const importers = Object.fromEntries(FAMILIES.map((f) => [f, async () => { calls.push(f); if (fail.has(f)) throw new Error('chunk') }])) as Record<Family, () => Promise<unknown>>
  return { calls, loader: createFamilyLoader(importers) }
}

test('the core needs nothing, and a family is imported once however many charts ask', async () => {
  const { calls, loader } = loaderWith()
  await loader.load(null)
  assert.deepEqual(calls, [])
  assert.equal(loader.isLoaded('sankey'), false)
  await Promise.all([loader.load('sankey'), loader.load('sankey'), loader.load('sankey')])
  await loader.load('sankey')
  assert.deepEqual(calls, ['sankey'])
  assert.equal(loader.isLoaded('sankey'), true)
  assert.equal(loader.isLoaded('treemap'), false)
})

test('a failed import is reported, is not cached, and a retry can succeed', async () => {
  const fail = new Set<Family>(['treemap'])
  const { calls, loader } = loaderWith(fail)
  await assert.rejects(loader.load('treemap'), /chunk/)
  assert.equal(loader.isLoaded('treemap'), false)
  fail.delete('treemap')
  await loader.load('treemap')
  assert.deepEqual(calls, ['treemap', 'treemap'])
  assert.equal(loader.isLoaded('treemap'), true)
})
