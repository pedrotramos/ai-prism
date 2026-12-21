// The deck generation brief advertises the logos the admin MARKED among the uploaded DS assets (with their
// variant), not the importer's guess; an old template without marks keeps using logoDataUrl.
//
//   node --test server/domains/chat/blocks.logos.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBlocksInstruction } from './blocks.ts'

type Json = any
const brief = (template: Json) => buildBlocksInstruction([], template, { deck: true })
const D = (n: string) => `data:image/png;base64,${n}`

test('the brief lists the marked logos with their variant, and tells the model to use data-ds-logo for the contrast pick', () => {
  const out = brief({
    name: 'Marca',
    logoDataUrl: D('GUESS'),
    iconAssets: [{ id: 'a9', kind: 'icon', label: 'Ícone', dataUrl: D('I') }],
    logoMarks: [
      { id: 'logo:a1', assetId: 'a1', variant: 'color', label: 'Principal', dataUrl: D('C') },
      { id: 'logo:a2', assetId: 'a2', variant: 'light', label: '', dataUrl: D('W') },
    ],
  })
  assert.match(out, /logo:a1/)
  assert.match(out, /logo:a2/)
  assert.match(out, /Principal/)
  assert.match(out, /data-ds-logo/)
  assert.doesNotMatch(out, /GUESS/)
})

test('a template with only the guessed logoDataUrl (no marks) still advertises a logo', () => {
  const out = brief({ name: 'Antigo', logoDataUrl: D('G'), iconAssets: [] })
  assert.match(out, /data-ds-logo/)
})

test('an explicit empty mark list means the brief offers no logo', () => {
  const out = brief({ name: 'Sem logo', logoDataUrl: D('G'), logoMarks: [], iconAssets: [{ id: 'a9', kind: 'icon', label: 'Ícone', dataUrl: D('I') }] })
  assert.doesNotMatch(out, /LOGO da marca/)
})
