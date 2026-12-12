// slide document v2 (design-slides §4.2): a new deck is stamped v2; the stamp is what the preview, the editor and the export all read.
import test from 'node:test'
import assert from 'node:assert/strict'
import { contentOf } from './turnCommit.ts'

test('a new html deck is stamped meta.docVersion = 2', () => {
  const c = contentOf({ type: 'deck-html', title: 'd', slides: ['<section>1</section>'], audience: 'a', author: 'b' } as never) as { deck: { meta: Record<string, unknown> } }
  assert.equal(c.deck.meta.docVersion, 2)
  assert.equal(c.deck.meta.format, 'html')
})
