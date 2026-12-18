// A stylesheet the importer inlines from a <link> carries data-ds-href, so the server can tell the DS's shared CSS from a card's own style.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import JSZip from 'jszip'
import { entriesFromZip, importDesignSystemBundle } from './dsImport.ts'

test('an inlined <link rel=stylesheet> becomes <style data-ds-href="…">; an authored <style> stays unmarked', async () => {
  const zip = new JSZip()
  zip.file('_ds_manifest.json', JSON.stringify({ namespace: 'href_kit', globalCssPaths: ['colors_and_type.css'], cards: [{ path: 'slides/a.html', group: 'Slides' }] }))
  zip.file('colors_and_type.css', ':root{--brand:#0e6b5c}')
  zip.file('slides/a.html', '<html><head><link rel="stylesheet" href="../colors_and_type.css"><style>.own{color:red}</style></head><body><section>x</section></body></html>')
  const imported = await importDesignSystemBundle(await entriesFromZip(await zip.generateAsync({ type: 'uint8array' })), { downscaleImage: null })
  const html = imported.dsCards[0]!.html
  assert.match(html, /<style data-ds-href="colors_and_type\.css">:root\{--brand:#0e6b5c\}<\/style>/)
  assert.match(html, /<style>\.own\{color:red\}<\/style>/)
})
