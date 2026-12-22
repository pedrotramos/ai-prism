// L4: withTokens had two copies (DeckTemplatesSettings, DeckTemplateInspector).
import test from 'node:test'
import assert from 'node:assert/strict'
import { withTokens } from './dsTokens.ts'

const tag = '<style data-ds-tokens>:root{--a:1}</style>'
test('withTokens: injects right after <head ...>, else after <html ...>, else prepends', () => {
  assert.equal(withTokens('<html><head lang="x"><title>t</title></head></html>', ':root{--a:1}'), `<html><head lang="x">${tag}<title>t</title></head></html>`)
  assert.equal(withTokens('<html lang="en"><body/></html>', ':root{--a:1}'), `<html lang="en">${tag}<body/></html>`)
  assert.equal(withTokens('<div/>', ':root{--a:1}'), `${tag}<div/>`)
})
test('withTokens: no token style or a non-string html is returned as is', () => {
  assert.equal(withTokens('<div/>', ''), '<div/>')
  assert.equal(withTokens(undefined as unknown as string, 'x'), undefined)
})
