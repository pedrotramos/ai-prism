// The image-model fallback line is persisted in the answer and rendered by Message as a notice card (plain text).
// A hostile model id must neither survive in that line nor turn the card (or the body) into a link.
// Bundled with esbuild and rendered with react-dom/server, like VoiceOverlay.test.ts.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { splitTrailingNotice } from './logic.ts'
import { applyImageFallbackNotice } from '../../../../server/domains/chat/turn.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
let dir: string | undefined
let m: any

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'image-fallback-notice-'))
  const out = await build({
    stdin: {
      contents: `
        export { default as NoticeCard } from './NoticeCard.tsx'
        export { I18nProvider } from '../../lib/i18n.tsx'
        export { createElement } from 'react'
        export { renderToStaticMarkup } from 'react-dom/server'
      `,
      resolveDir: HERE,
      loader: 'jsx',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    loader: { '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    logLevel: 'silent',
  })
  const file = path.join(dir, 'bundle.mjs')
  writeFileSync(file, out.outputFiles[0]!.text)
  m = await import(pathToFileURL(file).href)
})
after(() => dir && rmSync(dir, { recursive: true, force: true }))

test('a fallback notice built for a hostile model id is the trailing notice card and renders no link', () => {
  const content = applyImageFallbackNotice(
    { requestedId: null, requestedName: null, usedId: 'databricks-gemini-3-1-flash-image', usedName: 'Nano Banana 2' },
    'Aqui está a imagem.',
    () => {},
    'en'
  )
  const { body, notice } = splitTrailingNotice(content)
  assert.equal(body, 'Aqui está a imagem.')
  assert.equal(notice?.kind, 'stopped')
  const html = m.renderToStaticMarkup(m.createElement(m.I18nProvider, { uiLang: 'en' }, m.createElement(m.NoticeCard, { kind: notice!.kind, text: notice!.text })))
  assert.doesNotMatch(html, /<a[\s>]/)
  assert.match(html, /The requested image model is no longer available; I used Nano Banana 2\./)
})
