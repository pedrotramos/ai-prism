// The T3 control design system (scripts/fixtures/deck-baseline/control-ds) is the acceptance's second anti-overfit system. Its specimens are authored on
// <body> (no <section>): a model would emit them wrapped in a <section>, so the harness must wrap and measure them, and a gate that measures nothing must fail.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import { selfRenderDiff } from '../scripts/ds-specimen-diff.mjs'

let browser
test.before(async () => {
  try { browser = await chromium.launch() } catch { browser = await chromium.launch({ channel: 'chrome' }) }
})
test.after(async () => { await browser?.close() })

test('the T3 control DS contributes at least one v2 specimen and meets the 2% / 90% acceptance', async () => {
  const result = await selfRenderDiff({ dir: 'scripts/fixtures/deck-baseline/control-ds', browser, version: 2 })
  assert.ok(result.total > 0, 'the T3 control DS must not pass vacuously with zero specimens')
  assert.ok(result.rate >= 0.9, `only ${(result.rate * 100).toFixed(0)}% of T3 control specimens meet the 2% threshold: ${JSON.stringify(result.items)}`)
})

test('the control specimens render faithfully because of the DS stylesheet, not by accident (v1 is clearly worse)', async () => {
  const v1 = await selfRenderDiff({ dir: 'scripts/fixtures/deck-baseline/control-ds', browser, version: 1 })
  const v2 = await selfRenderDiff({ dir: 'scripts/fixtures/deck-baseline/control-ds', browser, version: 2 })
  assert.ok(v2.within > v1.within, `v2 ${v2.within}/${v2.total} vs v1 ${v1.within}/${v1.total}`)
})

test('a design system with no measurable specimen fails the gate instead of passing with 0/0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-empty-'))
  try {
    mkdirSync(join(dir, 'preview'))
    writeFileSync(join(dir, '_ds_manifest.json'), JSON.stringify({ namespace: 'empty', cards: [{ path: 'preview/a.html', group: 'Colors' }] }))
    writeFileSync(join(dir, 'preview', 'a.html'), '<html><body>colors</body></html>')
    await assert.rejects(() => selfRenderDiff({ dir, browser, version: 2 }), /no (slide )?specimen/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
