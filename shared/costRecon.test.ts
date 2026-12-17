// cost-reconcile: the rounding and bucket rules that make every displayed cost figure add up.
//   node --test shared/costRecon.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { reconcileCosts, fmtExactUsd, type ReconPart } from './costRecon.ts'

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
      assert.equal(units(row.text.replace('<', ''), r.decimals) || 0, row.text.startsWith('<') ? 0 : row.units)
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
  assert.equal(fmtExactUsd(0.0551), '$0.055100')
  assert.equal(fmtExactUsd(0), '$0.00')
  const r = reconcileCosts([])
  assert.equal(r.total.text, '$0.00')
})

test('unpriced is a separate flag, not a $0.00: a part with usd 0 and unpriced keeps its marker', () => {
  const r = reconcileCosts([{ key: 'web_search', usd: 0, unpriced: true }, { key: 'chat', usd: 0.02 }])
  assert.equal(r.rows[0]!.unpriced, true)
  assert.equal(r.rows[1]!.unpriced, false)
})
