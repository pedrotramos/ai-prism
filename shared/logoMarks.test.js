// Brand logos picked by the admin among the uploaded DS assets (ui-polish-r2 T2).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { effectiveLogoMarks, pickLogoMark, legacyLogosFromMarks, sanitizeLogoMarkInput, LOGO_VARIANTS } from './logoMarks.js'

const D = (n) => `data:image/png;base64,${n}`
const marks = [
  { id: 'logo:a1', assetId: 'a1', variant: 'color', label: '', dataUrl: D('COLOR') },
  { id: 'logo:a2', assetId: 'a2', variant: 'light', label: '', dataUrl: D('WHITE') },
  { id: 'logo:a3', assetId: 'a3', variant: 'dark', label: '', dataUrl: D('BLACK') },
]

test('an old template without marks falls back to logoDataUrl / logoLightDataUrl', () => {
  const eff = effectiveLogoMarks({ logoDataUrl: D('W'), logoLightDataUrl: D('C') })
  assert.deepEqual(eff.map((m) => [m.variant, m.dataUrl]), [['light', D('W')], ['color', D('C')]])
  assert.deepEqual(effectiveLogoMarks({ logoMarks: null, logoDataUrl: D('X'), logoLightDataUrl: D('X') }).map((m) => m.variant), ['color'])
  assert.deepEqual(effectiveLogoMarks({}), [])
})

test('marked logos win over the guessed legacy fields; an explicit empty list means no logo', () => {
  assert.equal(effectiveLogoMarks({ logoMarks: marks, logoDataUrl: D('GUESS') }).length, 3)
  assert.deepEqual(effectiveLogoMarks({ logoMarks: [], logoDataUrl: D('GUESS') }), [])
})

test('pickLogoMark picks the variant that contrasts with the background', () => {
  assert.equal(pickLogoMark(marks, '#0B1D26')?.variant, 'light') // dark bg -> white lockup
  assert.equal(pickLogoMark(marks, '#FFFFFF')?.variant, 'color') // light bg -> full colour
  assert.equal(pickLogoMark(marks.filter((m) => m.variant !== 'color'), '#FAF7F0')?.variant, 'dark') // light bg, no colour -> black
  assert.equal(pickLogoMark(marks.filter((m) => m.variant === 'light'), '#FFFFFF')?.variant, 'light') // better a logo than none
  assert.equal(pickLogoMark([], '#000000'), null)
  assert.equal(pickLogoMark(marks, undefined)?.variant, 'light') // unknown bg behaves as dark (legacy behaviour)
})

test('legacyLogosFromMarks keeps the old columns consistent with the marks', () => {
  assert.deepEqual(legacyLogosFromMarks(marks), { logoDataUrl: D('WHITE'), logoLightDataUrl: D('COLOR') })
  assert.deepEqual(legacyLogosFromMarks([marks[2]]), { logoDataUrl: D('BLACK'), logoLightDataUrl: D('BLACK') })
  assert.deepEqual(legacyLogosFromMarks([]), { logoDataUrl: '', logoLightDataUrl: '' })
})

test('sanitizeLogoMarkInput validates variant, label, count and duplicates', () => {
  assert.deepEqual(LOGO_VARIANTS, ['color', 'light', 'dark'])
  const ok = sanitizeLogoMarkInput([{ assetId: 'a1', variant: 'light', label: ' Monocromático ' }])
  assert.deepEqual(ok, [{ assetId: 'a1', variant: 'light', label: 'Monocromático' }])
  assert.equal(sanitizeLogoMarkInput('x'), null)
  assert.equal(sanitizeLogoMarkInput([{ assetId: 'a1', variant: 'neon' }]), null)
  assert.equal(sanitizeLogoMarkInput([{ assetId: '', variant: 'dark' }]), null)
  assert.equal(sanitizeLogoMarkInput([{ assetId: 'a1', variant: 'dark', label: 'x'.repeat(61) }]), null)
  assert.equal(sanitizeLogoMarkInput(Array.from({ length: 13 }, (_, i) => ({ assetId: `a${i}`, variant: 'color' }))), null)
  // the same asset twice collapses to the last variant
  assert.deepEqual(sanitizeLogoMarkInput([{ assetId: 'a1', variant: 'dark' }, { assetId: 'a1', variant: 'color' }]), [{ assetId: 'a1', variant: 'color', label: '' }])
  assert.deepEqual(sanitizeLogoMarkInput([]), [])
})
