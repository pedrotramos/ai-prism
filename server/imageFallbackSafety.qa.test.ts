// QA r2: the image-model fallback notice is persisted in the answer (and shared with other users), so no untrusted text may
// reach it as Markdown: a model id comes from the request body. Unit level, no database.
//
//   node --test server/imageFallbackSafety.qa.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveTurnImageChoice, applyImageFallbackNotice } from './domains/chat/turn.ts'
import { cleanImageModelParam, deriveLabel, safeModelName, isKnownModelId, imageModelDisplayName } from './serving.ts'

const req = { email: 'safety@test.invalid', token: 'tok' }
const ENABLED = 'databricks-gemini-3-1-flash-image'
const deps = (overrides: Record<string, unknown> = { [ENABLED]: { endpointId: ENABLED, enabled: true, sortOrder: 0 } }) => ({ listOverrides: async () => overrides, getSaved: async () => null })
const HOSTILE = 'old\n\n[click](https://attacker.example)'

test('an untrusted multiline model id stays inside the plain-text fallback notice', async () => {
  const { model, fallback } = await resolveTurnImageChoice(req, HOSTILE, deps())
  assert.equal(model, ENABLED)
  assert.ok(fallback, 'a fallback is reported')
  for (const lang of ['pt', 'en', 'es']) {
    const sent: any[] = []
    const out = applyImageFallbackNotice(fallback, 'Aqui está a resposta.', (e: any) => sent.push(e), lang)
    const [body, ...rest] = out.split('\n\n')
    assert.equal(body, 'Aqui está a resposta.')
    assert.equal(rest.length, 1, `${lang}: the notice is exactly one trailing paragraph`)
    const notice = rest[0]!
    assert.ok(notice.startsWith('ℹ️ '), lang)
    assert.doesNotMatch(notice, /[\n\r\[\]<>]|\]\(|https?:|attacker|click/i, `${lang}: no newline, link syntax or the untrusted text: ${notice}`)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].message, notice)
    assert.equal(sent[0].requested.id, null, 'an unknown id is not echoed in the event either')
    assert.doesNotMatch(JSON.stringify(sent[0]), /attacker|click/)
  }
})

test('a known model with an admin display name full of Markdown, control characters and length is neutralized', async () => {
  const evil = 'Pro\u0000 *model*‮ [x](http://a.example) www.evil.example `code` <b>' + 'x'.repeat(200)
  const old = 'databricks-gemini-3-1-pro-image'
  const overrides = { [ENABLED]: { endpointId: ENABLED, enabled: true, sortOrder: 0, displayName: evil }, [old]: { endpointId: old, enabled: false, displayName: evil } }
  const { fallback } = await resolveTurnImageChoice(req, old, deps(overrides))
  assert.ok(fallback)
  const out = applyImageFallbackNotice(fallback, '', () => {}, 'en')
  assert.doesNotMatch(out, /[\n\r\[\]<>`*_\\]|\]\(|https?:|www\.|\u0000|‮/, out)
  assert.ok(out.length < 200, `capped: ${out.length}`)
  assert.equal(safeModelName('  GPT 5.6   Terra\n', 60), 'GPT 5.6 Terra')
  assert.equal(safeModelName('', 60), '')
})

test('a non-string imageModel never throws: it is treated as absent (no notice)', async () => {
  for (const bad of [{ toString: () => 'x' }, { a: 1 }, 42, ['a', 'b'], true, () => 1]) {
    const r = await resolveTurnImageChoice(req, bad as never, deps())
    assert.equal(r.model, ENABLED)
    assert.equal(r.fallback, null)
  }
  assert.equal(deriveLabel({ a: 1 } as never), '')
  assert.equal(deriveLabel(42 as never), '')
})

test('cleanImageModelParam: only a non-empty string up to the cap survives the route boundary', () => {
  assert.equal(cleanImageModelParam('databricks-x'), 'databricks-x')
  for (const bad of [{}, [], 7, null, undefined, '', 'x'.repeat(201), true]) assert.equal(cleanImageModelParam(bad), undefined)
})

test('isKnownModelId and the display name read own properties only: inherited keys are never catalog models', async () => {
  const INHERITED = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'isPrototypeOf']
  for (const id of INHERITED) {
    assert.equal(isKnownModelId(id), false, id)
    assert.equal(isKnownModelId(id, {}), false, `${id} with an empty overrides map`)
    const { model, fallback } = await resolveTurnImageChoice(req, id, deps())
    assert.equal(model, ENABLED)
    assert.equal(fallback!.requestedId, null, `${id}: not echoed`)
    assert.equal(fallback!.requestedName, null, `${id}: not named`)
    const out = applyImageFallbackNotice(fallback, '', () => {}, 'en')
    assert.doesNotMatch(out, /constructor|function|native|toString|proto/i, out)
  }
  assert.equal(isKnownModelId(ENABLED), true, 'a curated id is still known')
  assert.equal(isKnownModelId('custom-image-x', { 'custom-image-x': { endpointId: 'custom-image-x', enabled: false } }), true, 'an override row is known')
  assert.doesNotMatch(imageModelDisplayName('constructor'), /function|native/i)
})
