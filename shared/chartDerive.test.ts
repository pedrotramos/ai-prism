// chartDerive: the numbers the MODEL never computes (bins, box quartiles, waterfall steps, mean/median, percent stacks). Every expected value
// below is worked by hand in the comment above it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { binValues, boxStats, waterfallSteps, referenceStat, percentStack, sortSeries } from './chartDerive.ts'
import { histogramBins } from './chartValue.ts'

test('boxStats: Tukey quartiles by linear interpolation, whiskers inside the 1.5 IQR fences, the rest are outliers', () => {
  // [1..9, 100], n = 10: Q1 at (n-1)/4 = 2.25 -> 3 + .25*(4-3) = 3.25; median at 4.5 -> 5.5; Q3 at 6.75 -> 7 + .75*(8-7) = 7.75.
  // IQR = 4.5; fences = 3.25 - 6.75 = -3.5 and 7.75 + 6.75 = 14.5; 100 is above, so the high whisker is 9; the low whisker is 1.
  assert.deepEqual(boxStats([1, 2, 3, 4, 5, 6, 7, 8, 9, 100]), { low: 1, q1: 3.25, median: 5.5, q3: 7.75, high: 9, outliers: [100], count: 10 })
  // [2,4,4,4,5,5,7,9], n = 8: Q1 at 1.75 -> 4 + .75*(4-4) = 4; median at 3.5 -> 4 + .5*(5-4) = 4.5; Q3 at 5.25 -> 5 + .25*(7-5) = 5.5.
  // IQR = 1.5; fences = 1.75 and 7.75; 9 is an outlier, the high whisker is 7; the low whisker is 2.
  assert.deepEqual(boxStats([9, 4, 5, 2, 7, 4, 5, 4]), { low: 2, q1: 4, median: 4.5, q3: 5.5, high: 7, outliers: [9], count: 8 })
})

test('boxStats: the order does not matter, a single value is a flat box, nothing is null, non-finite values are ignored', () => {
  assert.deepEqual(boxStats([5]), { low: 5, q1: 5, median: 5, q3: 5, high: 5, outliers: [], count: 1 })
  assert.equal(boxStats([]), null)
  assert.equal(boxStats([NaN, Infinity]), null)
  // [1,2,3]: Q1 at .5 -> 1.5; median 2; Q3 at 1.5 -> 2.5; fences -1.5 .. 5.5: no outlier
  assert.deepEqual(boxStats([3, NaN, 1, 2]), { low: 1, q1: 1.5, median: 2, q3: 2.5, high: 3, outliers: [], count: 3 })
  // a low outlier: [-50, 10, 11, 12, 13]: Q1 at 1 -> 10; Q3 at 3 -> 12; IQR 2; fences 7 .. 15: -50 is an outlier, the low whisker is 10
  assert.deepEqual(boxStats([13, -50, 10, 12, 11]), { low: 10, q1: 10, median: 11, q3: 12, high: 13, outliers: [-50], count: 5 })
})

test('waterfallSteps: deltas run on, a total label closes at the running sum, and its own value is ignored', () => {
  const data = [
    { label: 'Receita', value: 100 }, { label: 'Custo', value: -30 }, { label: 'Impostos', value: -20 },
    { label: 'Lucro', value: 999 }, { label: 'Bônus', value: 10 }, { label: 'Final', value: 0 },
  ]
  // 0 -> 100 -> 70 -> 50; 'Lucro' is a total: 0..50; +10 -> 60; 'Final' is a total: 0..60
  assert.deepEqual(waterfallSteps(data, ['Lucro', 'Final']), [
    { label: 'Receita', kind: 'delta', start: 0, end: 100, value: 100 },
    { label: 'Custo', kind: 'delta', start: 100, end: 70, value: -30 },
    { label: 'Impostos', kind: 'delta', start: 70, end: 50, value: -20 },
    { label: 'Lucro', kind: 'total', start: 0, end: 50, value: 50 },
    { label: 'Bônus', kind: 'delta', start: 50, end: 60, value: 10 },
    { label: 'Final', kind: 'total', start: 0, end: 60, value: 60 },
  ])
})

test('waterfallSteps: with no totals every point is a delta, the sum may go negative, a missing value is 0', () => {
  assert.deepEqual(waterfallSteps([{ label: 'a', value: 5 }, { label: 'b', value: -8 }, { label: 'c', value: null }], []), [
    { label: 'a', kind: 'delta', start: 0, end: 5, value: 5 },
    { label: 'b', kind: 'delta', start: 5, end: -3, value: -8 },
    { label: 'c', kind: 'delta', start: -3, end: -3, value: 0 },
  ])
  assert.deepEqual(waterfallSteps([], ['x']), [])
})

test('binValues: k equal-width bins over [min, max], half-open, the last closed; no k uses the Sturges bins of histogramBins', () => {
  // 1..10 in 5 bins: edges 1, 2.8, 4.6, 6.4, 8.2, 10 -> {1,2} {3,4} {5,6} {7,8} {9,10}
  const bins = binValues([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5)
  assert.deepEqual(bins.map((b) => b.value), [2, 2, 2, 2, 2])
  assert.deepEqual(bins.map((b) => [b.x0, b.x1]), [[1, 2.8], [2.8, 4.6], [4.6, 6.4], [6.4, 8.2], [8.2, 10]])
  assert.equal(bins[0]!.label, '1–2.8')
  const values = [1, 1, 2, 3, 5, 8, 13, 21]
  assert.deepEqual(binValues(values), histogramBins(values))
  assert.deepEqual(binValues([4, 4, 4], 5), [{ label: '4', value: 3, x0: 4, x1: 4 }], 'one distinct value is one bin')
  assert.deepEqual(binValues([], 5), [])
  // every sample is counted, whatever k is
  assert.equal(binValues([0.1, 0.2, 0.3, 7, 1e9], 40).reduce((a, b) => a + b.value, 0), 5)
})

test('referenceStat: mean and median of the finite values', () => {
  assert.equal(referenceStat([1, 2, 3, 10], 'mean'), 4)
  assert.equal(referenceStat([1, 2, 3, 10], 'median'), 2.5)
  assert.equal(referenceStat([7, 1, 3], 'median'), 3)
  assert.equal(referenceStat([NaN, 4], 'mean'), 4)
  assert.equal(referenceStat([], 'mean'), null)
})

test('percentStack: each label is split into shares of its own total, a zero total is all zeros', () => {
  const out = percentStack([
    { name: 'A', data: [{ label: 'x', value: 1 }, { label: 'y', value: 0 }] },
    { name: 'B', data: [{ label: 'x', value: 3 }, { label: 'y', value: 0 }] },
  ])
  assert.deepEqual(out.map((s) => s.data.map((p) => p.value)), [[0.25, 0], [0.75, 0]])
  assert.deepEqual(out.map((s) => s.name), ['A', 'B'])
})

test('sortSeries: a series pinned by index ranks by that series even when names repeat', () => {
  const mk = (name: string, vals: number[]) => ({ name, data: ['a', 'b', 'c'].map((label, i) => ({ label, value: vals[i] ?? null })) })
  const s = [mk('X', [3, 2, 1]), mk('X', [1, 2, 3])]
  const first = (r: ReturnType<typeof sortSeries>) => r[0]!.data.map((p) => p.label)
  assert.deepEqual(first(sortSeries(s, { by: 'value', series: 'X' }, 'en', 1)), ['c', 'b', 'a'], 'index 1 wins over the first same-named series')
  assert.deepEqual(first(sortSeries(s, { by: 'value', series: 'X' }, 'en', 0)), ['a', 'b', 'c'])
})

test('sortSeries: by value (desc by default), by label (asc by default), given; Outros-style order is the model\'s business', () => {
  const s = [{ name: 'A', data: [{ label: 'b', value: 2 }, { label: 'a', value: 9 }, { label: 'c', value: 5 }] }, { name: 'B', data: [{ label: 'b', value: 1 }, { label: 'a', value: 1 }, { label: 'c', value: 1 }] }]
  const labels = (r: ReturnType<typeof sortSeries>) => r.map((x) => x.data.map((p) => p.label))
  assert.deepEqual(labels(sortSeries(s, { by: 'value' }, 'pt-BR')), [['a', 'c', 'b'], ['a', 'c', 'b']], 'by the sum of the series, every series aligned')
  assert.deepEqual(labels(sortSeries(s, { by: 'value', order: 'asc' }, 'pt-BR')), [['b', 'c', 'a'], ['b', 'c', 'a']])
  assert.deepEqual(labels(sortSeries(s, { by: 'value', series: 'B' }, 'pt-BR')), [['b', 'a', 'c'], ['b', 'a', 'c']], 'ties keep the given order')
  assert.deepEqual(labels(sortSeries(s, { by: 'label' }, 'pt-BR')), [['a', 'b', 'c'], ['a', 'b', 'c']])
  assert.deepEqual(labels(sortSeries(s, { by: 'label', order: 'desc' }, 'pt-BR')), [['c', 'b', 'a'], ['c', 'b', 'a']])
  assert.deepEqual(sortSeries(s, { by: 'given' }, 'pt-BR'), s)
  assert.deepEqual(sortSeries(s, undefined, 'pt-BR'), s)
})
