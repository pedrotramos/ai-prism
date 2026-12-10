import test from 'node:test'
import assert from 'node:assert/strict'
import { stripRemoteCustomProps, stripRemoteCustomPropsCss } from '../shared/cssCustomPropGuard.ts'

const escapedNull = String.raw`\000000a`

test('D124: escaped NUL followed by hex drops the whole style attribute', () => {
  const html = `<section style="color:red${escapedNull};--payload:url(https://probe.invalid/x);background-image:var(--payload)"></section>`
  assert.doesNotMatch(stripRemoteCustomProps(html), /style=/)
})

test('D124: escaped NUL followed by hex empties the whole style block', () => {
  assert.equal(stripRemoteCustomPropsCss(`.probe{color:red${escapedNull}}`), '')
})
