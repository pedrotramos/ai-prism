import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildSlideDocument } from './slideDocument.ts'

const template = {
  primaryColor: '#1B3139',
  backgroundColor: '#F9F7F4',
  headingFont: 'Arial',
  bodyFont: 'Arial',
  iconAssets: [{ id: 'qa-mark', dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' }],
}

test('the shared builder resolves template tokens and DS assets from its template argument', () => {
  const doc = buildSlideDocument(
    '<section><img data-ds-asset-id="qa-mark" alt="brand"></section>',
    template,
    { version: 1, mode: 'view' },
  )
  assert.match(doc, /--primary:#1B3139;/)
  assert.match(doc, /src="data:image\/svg\+xml;base64,PHN2Zy8\+"/)
  assert.doesNotMatch(doc, /\[object Object\]/)
})
