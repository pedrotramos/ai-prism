// The live slide frame's background colour allowlist (client/src/components/deck/liveSlideColor.ts) against the real
// browser. Soundness: every string safeColor accepts must be a colour Chromium supports (CSS.supports), otherwise the
// browser drops the declaration and the frame turns transparent instead of falling back to the default.
import { test, expect } from '@playwright/test'
import { DEFAULT_BG, safeColor } from '../src/components/deck/liveSlideColor.ts'

const accepted = (v) => safeColor(v) === v && v.trim() !== DEFAULT_BG

// QA r3 cases (invalid grammar), mixed forms (some of which newer Chromium tolerates; the allowlist stays conservative and
// falls back to the default) and the earlier breakout payloads: all fall back
const REJECTED = ['rgb(1deg, 2, 3)', 'rgb(1%, 2deg, 3turn)', 'hsl(1 20deg 30%)', 'rgb(1 2 3 .5)', 'rgb(1, 2%, 3)', 'rgb(1 2% 3)', 'hsl(1, 2, 3)', 'rgb(1, 2, 3 / .5)', 'rgb(1 2 3, .5)', 'rgb(1 2, 3)', 'hsl(1 2% 3% / 1deg)', 'rgb(1., 2, 3)', 'expression(', 'rgb(1,2,3', 'red}body{display:none', '</style><script>alert(1)</script>', ';}*{', 'url(javascript:alert(1))']
// shapes the palette and the docs use: all accepted
const ACCEPTED = ['#abc', '#abcd', '#abcdef', '#ABCDEF80', 'red', 'RebeccaPurple', 'transparent', 'var(--surface)', 'rgb(1, 2, 3)', 'rgba(1,2,3,.5)', 'rgb(1 2 3)', 'rgb(1 2 3 / 50%)', 'rgb(10% 20% 30%)', 'rgb(10%, 20%, 30%, 0.5)', 'hsl(210, 40%, 10%)', 'hsl(210deg 40% 10%)', 'hsla(0.5turn, 40%, 10%, 0.4)', 'hsl(1rad 40% 10% / 50%)', 'hsl(200grad 40% 10% / .5)']

const supports = (page, list) => page.evaluate((l) => l.filter((v) => !CSS.supports('color', v)), list)

test('the allowlist rejects QA r3 and breakout payloads and accepts the documented shapes', async () => {
  for (const v of REJECTED) expect(safeColor(v), v).toBe(DEFAULT_BG)
  for (const v of ACCEPTED) expect(safeColor(v), v).toBe(v)
})

test('every accepted palette shape and every documented example is supported by Chromium', async ({ page }) => {
  await page.goto('about:blank')
  expect(await supports(page, ACCEPTED.filter((v) => !v.startsWith('var(')))).toEqual([])
})

test('soundness over a generated grid: nothing the allowlist accepts is rejected by Chromium', async ({ page }) => {
  await page.goto('about:blank')
  const chan = ['0', '1', '255', '.5', '+1.5', '-2', '50%', '1deg', '1turn', '2rad', '3grad']
  const alphas = ['', '.5', '50%', '1deg']
  const grid = []
  for (const fn of ['rgb', 'rgba', 'hsl', 'hsla'])
    for (const a of chan) for (const b of chan) for (const c of chan)
      for (const alpha of alphas) {
        const x = [a, b, c]
        grid.push(`${fn}(${x.join(', ')}${alpha && `, ${alpha}`})`) // legacy
        grid.push(`${fn}(${x.join(' ')}${alpha && ` / ${alpha}`})`) // modern
        grid.push(`${fn}(${x.join(' ')}${alpha && `, ${alpha}`})`) // mixed separators
        grid.push(`${fn}(${a}, ${b} ${c}${alpha && ` / ${alpha}`})`) // mixed separators
        grid.push(`${fn}(${x.join(',')}${alpha && ` ${alpha}`})`) // alpha with no separator
      }
  const take = grid.filter(accepted)
  const bad = await supports(page, take)
  const supported = await page.evaluate((l) => l.filter((v) => CSS.supports('color', v)).length, grid)
  const missed = await page.evaluate((l) => l.filter((v) => CSS.supports('color', v)), grid.filter((v) => !accepted(v)))
  console.log(`live-slide-color probe: generated ${grid.length}, accepted ${take.length}, accepted-but-unsupported ${bad.length}, chromium-supported ${supported}, supported-but-rejected (conservative) ${missed.length}`)
  expect(bad.slice(0, 10)).toEqual([])
  expect(take.length).toBeGreaterThan(1000)
})
