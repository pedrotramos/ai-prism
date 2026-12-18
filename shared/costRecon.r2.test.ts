// cost-reconcile r2 (QA r1 of #396): the sidebar is always 2 decimals, the footers of a chat are ONE table at the chat's
// precision (largest remainder across the visible footers, with what no footer carries as a hidden line).
//   node --test shared/costRecon.r2.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { fmtMonthTotal, fmtSessionTotal, monthDecimals, reconcileCosts, reconcileFooters } from './costRecon.ts'

const micros = (text: string) => Math.round(Number(text.replace(/[^0-9.]/g, '')) * 1e6)
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)

test('the sidebar figure is always 2 decimals, whatever the dialog needs', () => {
  assert.equal(fmtMonthTotal(0.11), '$0.11')
  assert.equal(fmtMonthTotal(0.015), '$0.02')
  assert.equal(fmtMonthTotal(0.1104), '$0.11')
  assert.equal(fmtMonthTotal(0), '$0.00')
  assert.equal(fmtMonthTotal(0.0031), '<$0.01')
})

test('the half-cent edge: the sidebar is the dialog\'s DISPLAYED total rounded to cents, never the exact value rounded', () => {
  // exact $0.1049: the dialog (3 decimals) shows $0.105; rounding the exact value would print $0.10 beside it
  const buckets = [{ key: 'thisChat', usd: 0.0488 }, { key: 'deploy', usd: 0.0551 }, { key: 'other', usd: 0.001 }]
  const dialog = reconcileCosts(buckets, { decimals: monthDecimals(buckets) }).total.text
  assert.equal(dialog, '$0.105')
  assert.equal(fmtMonthTotal(0.1049, buckets), '$0.11')
  assert.equal(fmtMonthTotal(0.1049), '$0.10', 'without the dialog\'s buckets there is nothing finer to agree with')
})

test('property: the sidebar never disagrees with the dialog (the displayed total, rounded to cents, IS the sidebar figure)', () => {
  let seed = 11
  const next = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296)
  for (let n = 0; n < 500; n++) {
    const buckets = ['thisChat', 'otherChats', 'deleted', 'scheduled', 'deploy', 'other'].map((key) => ({ key, usd: next() < 0.3 ? 0 : Math.round(next() * 150000) / 1e6 }))
    const usd = Math.round(buckets.reduce((a, b) => a + Math.round(b.usd * 1e6), 0)) / 1e6
    const dialog = reconcileCosts(buckets, { decimals: monthDecimals(buckets) }).total.text
    const sidebar = fmtMonthTotal(usd, buckets)
    const cents = Math.round(micros(dialog) / 10000 + 1e-9)
    if (usd > 0 && cents === 0) assert.equal(sidebar, '<$0.01')
    else assert.equal(micros(sidebar), cents * 10000, `${JSON.stringify(buckets)}: dialog ${dialog}, sidebar ${sidebar}`)
  }
})

test('the dialog total and the sidebar are the same value at their precisions', () => {
  const buckets = [{ key: 'thisChat', usd: 0.0485 }, { key: 'deploy', usd: 0.0551 }, { key: 'other', usd: 0.0064 }]
  const usd = 0.11
  const dialog = reconcileCosts(buckets, { decimals: monthDecimals(buckets) }).total.text
  assert.equal(dialog, '$0.110')
  assert.equal(fmtMonthTotal(usd), '$0.11')
  assert.equal(micros(dialog), micros(fmtMonthTotal(usd)))
})

test('the month precision is chosen from every displayed bucket, never from merged ones', () => {
  assert.equal(monthDecimals([{ key: 'thisChat', usd: 0.014 }, { key: 'otherChats', usd: 0.001 }]), 3)
  assert.equal(monthDecimals([{ key: 'thisChat', usd: 0.5 }, { key: 'otherChats', usd: 0.0004 }]), 4)
  assert.equal(monthDecimals([{ key: 'thisChat', usd: 0.5 }, { key: 'otherChats', usd: 0 }]), 2)
})

test('footers: always at most 2 decimals; three turns of $0.0052 add up to the 2-decimal chip, a sub-cent one reads <$0.01', () => {
  const items = [1, 2, 3].map((id) => ({ id, usd: 0.0052 }))
  for (const decimals of [undefined, 3, 4] as const) {
    const t = reconcileFooters(items, { decimals }) // the chat's finer dialog precision is ignored
    const chatTotal = fmtSessionTotal({ usd: 0.0156, byKind: { chat: { usd: 0.0156 } } })
    assert.equal(chatTotal, '$0.02')
    assert.equal(sum(items.map((i) => (t.get(i.id)!.startsWith('<') ? 0 : micros(t.get(i.id)!)))), micros(chatTotal))
    assert.deepEqual(items.map((i) => t.get(i.id)), ['$0.01', '$0.01', '<$0.01'] /* a tie: the extra units go to the earlier footers */)
  }
})

test('chip: at most 2 decimals, sub-cent reads <$0.01, zero reads $0.00', () => {
  assert.equal(fmtSessionTotal({ usd: 0.0123, byKind: { chat: { usd: 0.0123 } } }), '$0.01')
  assert.equal(fmtSessionTotal({ usd: 0.004, byKind: { chat: { usd: 0.004 } }, minFooterUsd: 0.004 }), '<$0.01')
  assert.equal(fmtSessionTotal({ usd: 0.0001 }), '<$0.01')
  assert.equal(fmtSessionTotal({ usd: 0, byKind: {} }), '$0.00')
})

test('footers: what no footer carries is a hidden line, so footers + it = the chat total', () => {
  const items = [{ id: 'a', usd: 0.0236 }, { id: 'b', usd: 0.0249 }]
  const t = reconcileFooters(items, { decimals: 3, outsideUsd: 0.0031 })
  const total = reconcileCosts([{ key: 'chat', usd: 0.0516 }], { decimals: 2 })
  const outside = total.totalUnits - sum(items.map((i) => micros(t.get(i.id)!) / 10000))
  assert.ok(outside >= 0 && outside <= 1, `the remainder left for the note is small and non-negative (${outside})`)
})

test('footers: property — for any chat the visible footers never exceed the chat total and are within one unit per footer of the exact', () => {
  let seed = 7
  const next = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296)
  for (let n = 0; n < 300; n++) {
    const items = Array.from({ length: 1 + Math.floor(next() * 8) }, (_, i) => ({ id: i, usd: Math.round(next() * 40000) / 1e6 }))
    const outsideUsd = Math.round(next() * 20000) / 1e6
    const decimals = ([2, 3, 4] as const)[Math.floor(next() * 3)]!
    const t = reconcileFooters(items, { decimals, outsideUsd })
    const unit = 10 ** 4 // always cents
    const total = Math.round((sum(items.map((i) => Math.round(i.usd * 1e6))) + Math.round(outsideUsd * 1e6)) / unit)
    // '<$0.001' marks an amount under one unit: it reads as "less than a unit", not as a unit
    const shown = sum(items.map((i) => (t.get(i.id)!.startsWith('<') ? 0 : Math.round(micros(t.get(i.id)!) / unit))))
    assert.ok(shown <= total, `footers (${shown}) never exceed the chat total (${total})`)
    for (const i of items) {
      const text = t.get(i.id)!
      if (text.startsWith('<')) assert.ok(Math.round(i.usd * 1e6) < unit + 1, 'a "<" footer is under one unit')
      else assert.ok(Math.abs(micros(text) - Math.round(i.usd * 1e6)) <= unit + 1, 'each footer is within one unit of its exact amount')
    }
  }
})
