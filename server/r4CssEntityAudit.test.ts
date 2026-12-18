import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSlideDocument } from '../shared/slideDocument.ts'

test('D121 RED: HTML named references cannot hide a remote custom property in a style attribute', () => {
  const section = '<section style="--remote:url&lpar;https&colon;//example.invalid/pixel&rpar;;background-image:var&lpar;--remote&rpar;"></section>'
  const rendered = buildSlideDocument(section, null, { version: 1, mode: 'view' })
  assert.doesNotMatch(rendered, /example\.invalid/)
})
