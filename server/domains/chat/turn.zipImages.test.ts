// The model receives each zip image right after a text line naming its path inside the zip.
//
//   node --test server/domains/chat/turn.zipImages.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { attachImagesToLastUserTurn } from './turn.ts'

test('labeled images are preceded by their zip path; unlabeled ones (pasted) are bare', () => {
  const msgs: any[] = [{ role: 'user', content: 'olhe o site' }]
  attachImagesToLastUserTurn(msgs, [
    { name: 'site.zip/assets/img/logo.png', label: 'site.zip/assets/img/logo.png', dataUrl: 'data:image/png;base64,AAA' },
    { name: 'paste.png', dataUrl: 'data:image/png;base64,BBB' },
  ])
  assert.deepEqual(msgs[0].content, [
    { type: 'text', text: 'olhe o site' },
    { type: 'text', text: '[Imagem: site.zip/assets/img/logo.png]' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,BBB' } },
  ])
})
