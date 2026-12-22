// cost-reconcile: the rounding and bucket rules that make every displayed cost figure add up.
//   node --test shared/costRecon.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { reconcileCosts, fmtExactUsd, type ReconPart, chatDecimals, fmtSessionTotal, monthDecimals, reconcileFooters, fmtMonthTotal } from './costRecon.ts'
// deterministic PRNG (mulberry32) so a failure is reproducible
function rng(seed: number) {
  return () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const micro = (n: number) => Math.round(n * 1e6) / 1e6
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)
// the displayed text back to a number of units: "$0.05" -> 5 at 2 decimals
const units = (text: string, decimals: number) => Math.round(Number(text.replace(/[^0-9.]/g, '')) * 10 ** decimals)

test('the user case: lines of $0.0485, $0.0551 and $0.0064 add up to the displayed total at the precision the smallest line needs', () => {
  const r = reconcileCosts([
    { key: 'thisChat', usd: 0.0485 },
    { key: 'deleted', usd: 0 },
    { key: 'deploy', usd: 0.0551 },
    { key: 'other', usd: 0.0064 },
  ])
  assert.equal(r.decimals, 3)
  assert.equal(r.total.text, '$0.110')
  assert.deepEqual(r.rows.map((x) => x.text), ['$0.049', '$0.000', '$0.055', '$0.006'])
  assert.equal(sum(r.rows.map((x) => x.units)), r.totalUnits)
})

test('property: the displayed parts always sum to the displayed total, and no nonzero part reads as zero', () => {
  const next = rng(20261217)
  for (let n = 0; n < 400; n++) {
    const count = 1 + Math.floor(next() * 12)
    const parts: ReconPart[] = Array.from({ length: count }, (_, i) => {
      // a mix of sizes: dollars, cents, fractions of a cent, and exact zeros
      const scale = [10, 1, 0.1, 0.01, 0.001, 0.0001, 0][Math.floor(next() * 7)]!
      return { key: `p${i}`, usd: micro(next() * scale) }
    })
    const r = reconcileCosts(parts)
    assert.equal(sum(r.rows.map((x) => x.units)), r.totalUnits, `parts must sum to the total (${JSON.stringify(parts)})`)
    assert.equal(r.totalUnits, Math.round((micro(sum(parts.map((p) => p.usd))) * 1e6) / r.unitMicros), 'the total is the true total, rounded once')
    for (const row of r.rows) {
      if (!row.text.startsWith('<')) assert.equal(units(row.text, r.decimals), row.units)
      if (row.usd > 0) assert.ok(row.units >= 1 || (r.decimals === 4 && row.text.startsWith('<')), `a nonzero part (${row.usd}) never reads as zero: ${row.text}`)
      assert.equal(row.exact, fmtExactUsd(row.usd))
    }
  }
})

test('many tiny rows: 300 calls of $0.00031 each stay one honest line, never a column of "<$0.01"', () => {
  const parts: ReconPart[] = Array.from({ length: 40 }, (_, i) => ({ key: `k${i}`, usd: 0.00031 }))
  const r = reconcileCosts(parts)
  assert.ok(r.decimals >= 4, 'the table gets the precision its smallest line needs')
  assert.ok(!r.rows.some((x) => x.text.startsWith('<$0.01')), 'no "<$0.01" lines')
  assert.equal(sum(r.rows.map((x) => x.units)), r.totalUnits)
})

test('precision rises only as far as the smallest nonzero line needs', () => {
  assert.equal(reconcileCosts([{ key: 'a', usd: 0.05 }, { key: 'b', usd: 0.02 }]).decimals, 2)
  assert.equal(reconcileCosts([{ key: 'a', usd: 0.05 }, { key: 'b', usd: 0.004 }]).decimals, 3)
  assert.equal(reconcileCosts([{ key: 'a', usd: 0.05 }, { key: 'b', usd: 0.0004 }]).decimals, 4)
  assert.equal(reconcileCosts([{ key: 'a', usd: 0 }, { key: 'b', usd: 0 }]).decimals, 2)
})

test('children add up to their parent, and the parents to the total (answers + overhead parts)', () => {
  const parts: ReconPart[] = [
    { key: 'answers', usd: 0.0485 },
    { key: 'overhead', usd: 0.0064, children: [{ key: 'intent', usd: 0.0021 }, { key: 'title', usd: 0.0019 }, { key: 'embedding', usd: 0.0024 }] },
  ]
  const r = reconcileCosts(parts)
  const oh = r.rows[1]!
  assert.equal(sum(oh.children.map((c) => c.units)), oh.units)
  assert.equal(r.rows[0]!.units + oh.units, r.totalUnits)
})

test('exact values are kept for the tooltip and a zero total reads $0.00', () => {
  assert.equal(fmtExactUsd(0.0551), '$0.0551')
  assert.equal(fmtExactUsd(0), '$0.00')
  const r = reconcileCosts([])
  assert.equal(r.total.text, '$0.00')
})

test('unpriced is a separate flag, not a $0.00: a part with usd 0 and unpriced keeps its marker', () => {
  const r = reconcileCosts([{ key: 'web_search', usd: 0, unpriced: true }, { key: 'chat', usd: 0.02 }])
  assert.equal(r.rows[0]!.unpriced, true)
  assert.equal(r.rows[1]!.unpriced, false)
})

// --- merged from costRecon.qa-red.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('qa-red', () => {
// a '<$0.01' footer is a sub-cent amount carried by no unit of the table: it counts as zero
const displayedMicros = (text: string) => text.startsWith('<') ? 0 : Math.round(Number(text.replace(/[^0-9.]/g, '')) * 1e6)

// r2, by decision of the requester: this test encoded per-footer rounding (fmtUsdSolo, one footer at a time), the very defect being fixed. Same scenario,
// now through reconcileFooters: the chat's footers are ONE table at the chat's precision, so the displayed footers sum to the displayed chat total.
test('the displayed footers for three tiny turns add up to the displayed chat total', () => {
  const turns = [0.0052, 0.0052, 0.0052]
  const total = turns.reduce((sum, usd) => sum + usd, 0)
  const chat = { usd: total, byKind: { chat: { usd: total } }, minFooterUsd: 0.0052 } // the chat's table also covers its smallest footer
  const chatTotal = displayedMicros(fmtSessionTotal(chat))
  const footers = reconcileFooters(turns.map((usd, id) => ({ id, usd })), { decimals: chatDecimals(chat.byKind, chat.minFooterUsd) })
  const footerTotal = turns.reduce((sum, _usd, id) => sum + displayedMicros(footers.get(id)!), 0)

  assert.equal(footerTotal, chatTotal, 'the three displayed message footers must equal the displayed chat chip')
})

test('split month buckets keep sub-cent lines addable without changing the month total', () => {
  const buckets = [{ key: 'thisChat', usd: 0.014 }, { key: 'otherChats', usd: 0.001 }]
  const decimals = monthDecimals(buckets)
  const recon = reconcileCosts(buckets, { decimals })

  assert.equal(decimals, 3)
  assert.deepEqual(recon.rows.map((row) => row.text), ['$0.014', '$0.001'])
  assert.equal(recon.total.text, '$0.015')
})
})

// --- merged from costRecon.r2.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('r2', () => {
// cost-reconcile r2 (QA r1 of #396): the sidebar is always 2 decimals, the footers of a chat are ONE table at the chat's
// precision (largest remainder across the visible footers, with what no footer carries as a hidden line).
//   node --test shared/costRecon.r2.test.ts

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
})
