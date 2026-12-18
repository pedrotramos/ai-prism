// Specimen self-render (design-slides §8 T4): each DS slide specimen, taken as the model would emit it (its <section>), is rendered through the
// slide document v2 with ONLY the derived DS stylesheet and the DS tokens, and compared pixel by pixel to the specimen rendered standalone
// (the DS's own page). ≥ 90% of specimens must differ in ≤ 2% of pixels. v1 (tokens only) is measured too, as the control that shows the channel matters.
//   node --test tests/dsSpecimenDiff.test.mjs         DS_REF_DIR=<bundle> adds the reference design system (not committed, 20 MB of assets)
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { selfRenderDiff } from '../scripts/ds-specimen-diff.mjs'

const here = (p) => fileURLToPath(new URL(p, import.meta.url))
// Both the T3 control DS (body-authored specimens, wrapped in a <section> by the harness, see dsSpecimenControl.test.mjs) and the neutral DS (an extra: serif/dark,
// pseudo-element bullets, rules and arrows) are measured.
const SETS = [
  { name: 'control', dir: here('../scripts/fixtures/deck-baseline/control-ds') },
  { name: 'neutral', dir: here('../scripts/fixtures/ds-specimens/neutral') },
]
// the reference (corporate) DS is local-only: no default path, the test runs only when DS_REF_DIR names a bundle
const REF = process.env.DS_REF_DIR || ''
let browser
before(async () => {
  try { browser = await chromium.launch() } catch { browser = await chromium.launch({ channel: 'chrome' }) }
})
after(async () => { await browser?.close() })

for (const set of SETS) {
  test(`${set.name}: ≥ 90% of specimens self-render within 2% (v2), and v2 is no worse than v1`, { timeout: 180_000 }, async () => {
    const v2 = await selfRenderDiff({ dir: set.dir, browser, version: 2 })
    const v1 = await selfRenderDiff({ dir: set.dir, browser, version: 1 })
    console.log(`# ${set.name}: v2 ${v2.within}/${v2.total} (${(v2.rate * 100).toFixed(0)}%) worst ${(Math.max(...v2.items.map((i) => i.diff)) * 100).toFixed(2)}%  v1 ${v1.within}/${v1.total}`)
    assert.ok(v2.total >= 1, 'specimens found')
    assert.ok(v2.rate >= 0.9, `v2 pass rate ${v2.rate}: ${JSON.stringify(v2.items.filter((i) => i.diff > 0.02))}`)
    assert.ok(v2.within >= v1.within)
  })
}

test('reference design system: ≥ 90% of specimens self-render within 2% (v2)', { timeout: 600_000, skip: REF && existsSync(REF) ? false : '[infra-skip: reference design system bundle not on this machine (set DS_REF_DIR)]' }, async () => {
  const v2 = await selfRenderDiff({ dir: REF, browser, version: 2 })
  const v1 = await selfRenderDiff({ dir: REF, browser, version: 1 })
  console.log(`# reference: v2 ${v2.within}/${v2.total} (${(v2.rate * 100).toFixed(0)}%)  v1 ${v1.within}/${v1.total}`)
  assert.ok(v2.rate >= 0.9, `v2 pass rate ${v2.rate}: ${JSON.stringify(v2.items.filter((i) => i.diff > 0.02))}`)
  assert.ok(v2.within > v1.within, 'the stylesheet channel must improve on tokens-only')
})
