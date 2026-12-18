// Client side of the list-price lookup (T4 / item 10): the per-row diff the
// admin accepts, the Add-model prefill and the structure of the tab.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { rateDiffRows, prefillFromRates } from './listRates.ts'
import en from './locales/en/admin.ts'

const sug = [
  { id: 'a', current: { in: 2, out: 10 }, list: { in: 3, out: 15 }, source: 'gateway', changed: true },
  { id: 'b', current: { in: 1, out: 4 }, list: { in: 1, out: 4 }, source: 'gateway', changed: false },
  { id: 'c', current: null, list: { in: 0.1, out: 0.5 }, source: 'gateway', changed: true },
]

test('rateDiffRows keeps only the rows whose price would change', () => {
  assert.deepEqual(rateDiffRows(sug).map((r) => r.id), ['a', 'c'])
})

test('prefillFromRates: strings for the Add inputs, only for ids with a list rate', () => {
  assert.deepEqual(prefillFromRates(sug, 'c'), { priceIn: '0.1', priceOut: '0.5' })
  assert.equal(prefillFromRates(sug, 'zzz'), null)
})

test('ModelsAdminTab: button, diff accept, prefill and source label are wired, with i18n keys', () => {
  const src = readFileSync(new URL('../components/ModelsAdminTab.tsx', import.meta.url), 'utf8')
  assert.match(src, /\/api\/admin\/models\/list-rates/)
  for (const k of ['models.rates.fetch', 'models.rates.apply', 'models.rates.source.gateway', 'models.rates.source.manual', 'models.rates.denied', 'models.rates.unavailable', 'models.rates.noRate']) {
    assert.ok(src.includes(k), `tab uses ${k}`)
    assert.ok(k in (en as Record<string, string>), `en catalog has ${k}`)
  }
})
