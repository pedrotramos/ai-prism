import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSlideDocument } from '../shared/slideDocument.ts'
import { applySpecimenSurface, specimenSurface } from './deckHtmlPolicy.ts'

test('D120 r2 RED: a surface var cannot activate a remote custom property elsewhere', () => {
  const remote = 'https://example.invalid/pixel'
  const surface = specimenSurface('<style>body{background-image:var(--remote-background)}</style><body>x</body>')
  const slide = `<section class="slide"><style>:root{--remote-background:url(${remote})}</style><p>slide</p></section>`
  const applied = applySpecimenSurface(slide, surface)
  const rendered = buildSlideDocument(applied, null, { version: 2, mode: 'view' })
  assert.doesNotMatch(rendered, /remote-background/)
})

test('D120: remote custom properties in unquoted style attributes are stripped', () => {
  const remote = 'https://example.invalid/pixel'
  const section = `<section class=slide style=--remote-background:url(${remote});background-image:var(--remote-background)><p>x</p></section>`
  const rendered = buildSlideDocument(section, null, { version: 2, mode: 'edit' })
  assert.doesNotMatch(rendered, /example\.invalid/)
})
