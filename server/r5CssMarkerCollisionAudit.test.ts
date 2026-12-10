import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSlideDocument } from '../shared/slideDocument.ts'

test('D122 RED: attacker-supplied marker text cannot create a declaration after filtering', () => {
  const marker = '\u00010\u0001'
  const section = `<section style="--seed:url(https://seed.invalid/pixel);color:red&bogus;${marker}--payload:url(https://payload.invalid/pixel);background-image:var(--payload)"></section>`
  const document = buildSlideDocument(section, null, { version: 1, mode: 'view' })
  const style = document.match(/<section style="([^"]*)"/)?.[1] ?? ''
  assert.doesNotMatch(style, /;--payload:/)
})
