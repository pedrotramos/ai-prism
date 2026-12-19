import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const HERE = path.dirname(fileURLToPath(import.meta.url))
let dir: string | undefined
let mod: any

before(async () => {
  const out = await build({
    stdin: {
      contents: "export { default as LiveSlideFrame } from './LiveSlideFrame.tsx'\nexport { createElement } from 'react'\nexport { renderToStaticMarkup } from 'react-dom/server'\n",
      resolveDir: HERE,
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    jsx: 'automatic',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  })
  dir = mkdtempSync(path.join(tmpdir(), 'live-slide-frame-ssr-test-'))
  const file = path.join(dir, 'live-slide-frame.mjs')
  writeFileSync(file, out.outputFiles[0]!.text)
  mod = await import(pathToFileURL(file).href)
})

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test('LiveSlideFrame keeps its frame size and background in server-rendered markup', () => {
  const html = mod.renderToStaticMarkup(mod.createElement(mod.LiveSlideFrame, {
    html: '<section class="slide"></section>',
    template: null,
    background: '#abcdef',
  }))

  assert.match(html, /style="aspect-ratio:16\/9;background:#abcdef"/)
  assert.match(html, /style="width:1280px;height:720px;transform:scale\(0\.5\);pointer-events:none"/)
})
