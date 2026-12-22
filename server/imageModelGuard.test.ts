// Image-model guard (idea from jcsn13): a disabled image model is never sent to the gateway on any turn route,
// and generate_image has no silent fallback to a disabled default.
//
//   node --test server/imageModelGuard.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { generateImageStaged } from './domains/chat/tools.ts'
import { resolveTurnImageModel, resolveTurnImageChoice, applyImageFallbackNotice } from './domains/chat/turn.ts'
import { DEFAULT_IMAGE_MODEL } from './llm.ts'

const req = { email: 'guard@test.invalid', token: 'tok' }
const overridesWith = (...ids: string[]) =>
  Object.fromEntries(ids.map((id, i) => [id, { endpointId: id, enabled: true, sortOrder: i }]))
const IMG = ['databricks-gemini-3-1-flash-image', 'databricks-gemini-3-1-pro-image']

test('resolveTurnImageModel: a body.imageModel the admin disabled is replaced by the saved/enabled one', async () => {
  const deps = { listOverrides: async () => overridesWith(IMG[1]!), getSaved: async () => null }
  assert.equal(await resolveTurnImageModel(req, 'disabled-image-endpoint', deps), IMG[1])
  assert.equal(await resolveTurnImageModel(req, DEFAULT_IMAGE_MODEL, deps), IMG[1], 'a disabled default is not used either')
})

test('resolveTurnImageChoice: an explicit disabled catalog model falls back AND reports who replaced whom (display names)', async () => {
  const deps = { listOverrides: async () => overridesWith(IMG[1]!), getSaved: async () => null }
  const curated = await resolveTurnImageChoice(req, DEFAULT_IMAGE_MODEL, deps)
  assert.equal(curated.model, IMG[1])
  assert.equal(curated.fallback!.requestedId, DEFAULT_IMAGE_MODEL)
  assert.equal(curated.fallback!.requestedName, 'Nano Banana 2', 'a curated model shows its label')
  assert.equal(curated.fallback!.usedId, IMG[1])
  assert.ok(curated.fallback!.usedName && curated.fallback!.usedName !== IMG[1], 'the used model is shown by its display name, not its id')
})

test('resolveTurnImageChoice: an id that is not in the catalog falls back but is never echoed (generic name)', async () => {
  const deps = { listOverrides: async () => overridesWith(IMG[1]!), getSaved: async () => null }
  const unknown = await resolveTurnImageChoice(req, 'disabled-image-endpoint', deps)
  assert.equal(unknown.model, IMG[1])
  assert.equal(unknown.fallback!.requestedId, null)
  assert.equal(unknown.fallback!.requestedName, null)
})

test('resolveTurnImageChoice: no notice when the choice is valid, absent, or nothing can be used', async () => {
  const both = { listOverrides: async () => overridesWith(...IMG), getSaved: async () => null }
  assert.equal((await resolveTurnImageChoice(req, IMG[1], both)).fallback, null, 'enabled explicit choice')
  assert.equal((await resolveTurnImageChoice(req, undefined, both)).fallback, null, 'no explicit choice (the saved/default pick is not a stale picker)')
  assert.equal((await resolveTurnImageChoice(req, '', both)).fallback, null)
  const none = { listOverrides: async () => Object.fromEntries(IMG.map((id) => [id, { endpointId: id, enabled: false }])), getSaved: async () => null }
  assert.deepEqual(await resolveTurnImageChoice(req, 'gone', none), { model: null, fallback: null }, 'no enabled model: tool absent, no "used Y" notice')
  const broken = { listOverrides: async () => { throw new Error('db down') }, getSaved: async () => null }
  assert.deepEqual(await resolveTurnImageChoice(req, 'gone', broken), { model: null, fallback: null })
})

test('applyImageFallbackNotice: emits a notice event and appends a short localized line (pt/en/es), nothing without a fallback', () => {
  const fb = { requestedId: 'x', requestedName: 'Old Model', usedId: 'y', usedName: 'New Model' }
  const generic: Record<string, string> = {
    pt: 'ℹ️ O modelo de imagem solicitado não está mais disponível; usei New Model.',
    en: 'ℹ️ The requested image model is no longer available; I used New Model.',
    es: 'ℹ️ El modelo de imagen solicitado ya no está disponible; usé New Model.',
  }
  const want: Record<string, string> = {
    pt: 'ℹ️ O modelo de imagem Old Model não está mais disponível; usei New Model.',
    en: 'ℹ️ The image model Old Model is no longer available; I used New Model.',
    es: 'ℹ️ El modelo de imagen Old Model ya no está disponible; usé New Model.',
  }
  for (const lang of ['pt', 'en', 'es']) {
    const sent: any[] = []
    const out = applyImageFallbackNotice(fb, 'Aqui está.', (e: any) => sent.push(e), lang)
    assert.equal(out, `Aqui está.\n\n${want[lang]}`, lang)
    assert.deepEqual(sent, [{ type: 'notice', code: 'image_model_fallback', message: want[lang], requested: { id: 'x', name: 'Old Model' }, used: { id: 'y', name: 'New Model' } }], lang)
  }
  for (const lang of ['pt', 'en', 'es']) {
    assert.equal(applyImageFallbackNotice({ ...fb, requestedId: null, requestedName: null }, '', () => {}, lang), generic[lang], `${lang}: unknown id → generic line`)
  }
  const sent: any[] = []
  assert.equal(applyImageFallbackNotice(null, 'texto', (e: any) => sent.push(e), 'en'), 'texto')
  assert.equal(applyImageFallbackNotice(fb, '', () => {}, 'en'), want.en, 'an empty answer is just the notice')
  assert.deepEqual(sent, [])
})

test('resolveTurnImageModel: saved selection that is now disabled is ignored; enabled requested wins', async () => {
  const deps = { listOverrides: async () => overridesWith(...IMG), getSaved: async () => 'old-disabled' }
  assert.equal(await resolveTurnImageModel(req, undefined, deps), DEFAULT_IMAGE_MODEL)
  assert.equal(await resolveTurnImageModel(req, IMG[1], deps), IMG[1])
})

test('resolveTurnImageModel: null when generation is off', async () => {
  const prev = process.env.IMAGE_GENERATION
  process.env.IMAGE_GENERATION = 'off'
  try {
    const deps = { listOverrides: async () => overridesWith(...IMG), getSaved: async () => IMG[0]! }
    assert.equal(await resolveTurnImageModel(req, IMG[0], deps), null)
  } finally {
    if (prev === undefined) delete process.env.IMAGE_GENERATION
    else process.env.IMAGE_GENERATION = prev
  }
})

test('generate_image without a resolved model is a tool error and never reaches the gateway', async () => {
  let called = 0
  const deps: any = { generateImage: async () => (called++, { dataUrls: [], usage: null }), putImageDataUrl: async () => ({}), deleteImageFile: async () => {} }
  await assert.rejects(() => generateImageStaged('tok', { prompt: 'a cat' }, { email: 'x@test.invalid' } as any, deps))
  assert.equal(called, 0)
})

// Structural backstop only: the behavioural parity (tool offered/omitted + notice on each route) is server/domains/chat/turnImageModel.test.ts.
test('chat, continue and regenerate all resolve the image model through prepareTurn', () => {
  // RS-13: the turn lives in domains/chat/turn/ (the barrel turn.ts re-exports it): scan every file of it
  const dir = new URL('./domains/chat/turn/', import.meta.url)
  const src = fs.readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => fs.readFileSync(new URL(f, dir), 'utf8')).join('\n')
  // the three routes + the headless run build their turn with prepareTurn, which is the only place that resolves
  assert.ok((src.match(/await prepareTurn\(\{/g) || []).length >= 4)
  const prepare = fs.readFileSync(new URL('prepare.ts', dir), 'utf8')
  const body = prepare.slice(prepare.indexOf('async function prepareTurn('))
  assert.match(body, /resolveTurnImageChoice\(req, opts\.imageModel\)/)
  assert.doesNotMatch(body, /opts\.imageModel \|\|/)
})

test('resolveTurnImageModel fails closed when the overrides cannot be read (no curated default)', async () => {
  const deps = { listOverrides: async () => { throw new Error('db down') }, getSaved: async () => IMG[0]! }
  assert.equal(await resolveTurnImageModel(req, IMG[0], deps), null)
})

test('resolveTurnImageModel: every image model disabled by the admin → null', async () => {
  const off = Object.fromEntries(IMG.map((id) => [id, { endpointId: id, enabled: false }]))
  const deps = { listOverrides: async () => off, getSaved: async () => null }
  assert.equal(await resolveTurnImageModel(req, DEFAULT_IMAGE_MODEL, deps), null)
})
