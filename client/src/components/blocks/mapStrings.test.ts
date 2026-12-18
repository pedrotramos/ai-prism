// The map block's own strings live in its lazy chunk (the entry bundle must not grow for them): the three languages carry the same keys, and a
// locale outside them falls back to English.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAP_STRINGS, mapStrings } from './mapStrings.ts'

test('pt, en and es carry the same keys, every one non-empty', () => {
  const keys = Object.keys(MAP_STRINGS.en).sort()
  assert.ok(keys.length >= 8)
  for (const l of ['pt', 'es'] as const) assert.deepEqual(Object.keys(MAP_STRINGS[l]).sort(), keys, l)
  for (const l of ['pt', 'en', 'es'] as const) for (const k of keys) assert.ok((MAP_STRINGS[l] as unknown as Record<string, string>)[k]!.length > 2, `${l}.${k}`)
})

test('the locale picks its language by prefix and unknown locales get English', () => {
  assert.equal(mapStrings('pt-BR'), MAP_STRINGS.pt)
  assert.equal(mapStrings('es-MX'), MAP_STRINGS.es)
  assert.equal(mapStrings('en-US'), MAP_STRINGS.en)
  assert.equal(mapStrings('de'), MAP_STRINGS.en)
})
