// First tests of extractText: the OOXML bomb guard (E1) runs before mammoth,
// xlsx and the pptx reader, and benign documents still extract.
//
//   node --test server/domains/chat/files.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { extractText } from './files.ts'
import { bombZip, craftZip, minimalDocx, minimalPptx, minimalXlsx } from '../../../tests/helpers/zipcraft.mjs'

const MiB = 1024 * 1024

describe('benign documents still extract', () => {
  test('docx', async () => assert.match(await extractText('a.docx', await minimalDocx('Hello docx')), /Hello docx/))
  test('xlsx', async () => assert.match(await extractText('a.xlsx', await minimalXlsx('Cell text')), /Cell text/))
  test('pptx', async () => assert.match(await extractText('a.pptx', await minimalPptx('Slide text')), /Slide text/))
  test('plain text and a non-zip docx keep today\'s behavior', async () => {
    assert.equal(await extractText('a.txt', Buffer.from('plain')), 'plain')
    assert.match(await extractText('a.docx', Buffer.from('not a docx')), /^\[Falha ao ler a\.docx/)
  })
})

describe('OOXML bombs are refused before the parser (one per format)', () => {
  const bomb = () => bombZip(16 * MiB, 'word/document.xml')
  for (const f of ['bomb.docx', 'bomb.xlsx', 'bomb.pptx']) {
    test(f, async () => {
      const out = await extractText(f, bomb())
      assert.match(out, new RegExp(`^\\[Falha ao ler ${f.replace('.', '\\.')}: .*zip_bomb`))
    })
  }
  test('a pptx whose slide is a bomb never reaches JSZip inflate', async () => {
    const z = craftZip([{ name: 'ppt/slides/slide1.xml', data: Buffer.alloc(30 * MiB) }])
    assert.match(await extractText('b.pptx', z), /zip_bomb/)
  })
})
