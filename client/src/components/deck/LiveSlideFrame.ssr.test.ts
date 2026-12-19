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

  // the sizing is declared in a scoped <style> (not an inline style prop: the token audit counts those) and read by the classes
  const decl = /<style>\.(lsf\w+)\{([^}]*)\}<\/style>/.exec(html)
  assert.ok(decl, html)
  assert.equal(decl[2], '--live-bg:#abcdef;--live-w:1280px;--live-h:720px;--live-scale:0.5')
  assert.match(html, new RegExp(`class="[^"]*aspect-video[^"]*${decl[1]}[^"]*"`))
  assert.match(html, /<iframe[^>]*class="[^"]*w-\[var\(--live-w\)\][^"]*h-\[var\(--live-h\)\][^"]*scale\(var\(--live-scale\)\)/)
})

test('a background that is not a colour cannot break out of the scoped rule', () => {
  const html = mod.renderToStaticMarkup(mod.createElement(mod.LiveSlideFrame, { html: '', template: null, background: 'red}body{display:none' }))
  const rule = /<style>([^<]*)<\/style>/.exec(html)?.[1] ?? ''
  assert.ok(!rule.includes('display:none') && rule.startsWith('.lsf') && rule.split('}').length === 2, rule)
})
