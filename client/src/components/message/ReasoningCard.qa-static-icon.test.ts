import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const HERE = path.dirname(fileURLToPath(import.meta.url))
let dir: string | undefined
let m: any

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'reasoning-card-static-icon-'))
  const out = await build({
    stdin: {
      contents: `
        export { default as ReasoningCard } from './ReasoningCard.tsx'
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

test('an active reasoning-only card keeps its original static sparkle', () => {
  const html = m.renderToStaticMarkup(
    m.createElement(
      m.I18nProvider,
      { uiLang: 'en' },
      m.createElement(m.ReasoningCard, { reasoning: 'Thinking', calls: [], active: true })
    )
  )
  assert.doesNotMatch(html, /reason-icon-running/)
})
