import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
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

test('an unbalanced color function cannot invalidate the live-frame dimensions', async () => {
  for (const background of ['</style><script>alert(1)</script>', ';}*{', 'url(javascript:alert(1))']) {
    const hostileHtml = mod.renderToStaticMarkup(mod.createElement(mod.LiveSlideFrame, { html: '', template: null, background }))
    const rule = /<style>([^<]*)<\/style>/.exec(hostileHtml)?.[1] ?? ''
    assert.match(rule, /--live-bg:#0e1a1f;/, background)
    assert.doesNotMatch(rule, /display:none|javascript|<script/i, background)
  }

  const html = mod.renderToStaticMarkup(mod.createElement(mod.LiveSlideFrame, { html: '', template: null, background: 'expression(' }))
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    await page.setContent(html, { waitUntil: 'domcontentloaded' })
    const variables = await page.locator('style').evaluate((element) => {
      const styleElement = element as HTMLStyleElement
      const rule = styleElement.sheet?.cssRules[0] as CSSStyleRule | undefined
      if (!rule) return null
      return {
        width: rule.style.getPropertyValue('--live-w'),
        height: rule.style.getPropertyValue('--live-h'),
        scale: rule.style.getPropertyValue('--live-scale'),
      }
    })
    assert.deepEqual(variables, { width: '1280px', height: '720px', scale: '0.5' })
  } finally {
    await browser.close()
  }
})

const bgOf = (background: unknown) => {
  const html = mod.renderToStaticMarkup(mod.createElement(mod.LiveSlideFrame, { html: '', template: null, background }))
  return /--live-bg:([^;]*);/.exec(/<style>([^<]*)<\/style>/.exec(html)?.[1] ?? '')?.[1]
}

test('well-formed colours (hex, rgb/hsl functions, named, var token) pass through unchanged', () => {
  for (const ok of ['#abc', '#abcd', '#abcdef', '#ABCDEF80', 'rgb(1, 2, 3)', 'rgba(1,2,3,.5)', 'rgb(1 2 3 / 50%)', 'hsl(210, 40%, 10%)', 'hsla(210deg 40% 10% / 0.4)', 'red', 'RebeccaPurple', 'transparent', 'var(--surface)']) {
    assert.equal(bgOf(ok), ok, ok)
  }
})

test('anything that is not a well-formed colour falls back to the default', () => {
  const bad = [
    'expression(', 'expression(1', 'rgb(', 'rgb(1,2,3', 'rgb(1,2,3))', 'rgb(1,2)', 'rgb(a,b,c)', 'rgb(1,2,3,4,5)', '#abcde', '#12', '#ggg', 'notacolor', 'url(x)', 'var(--a, red)', 'var(--a);--b:1', 'red;', 'red}', '{', '/*', 'red /* x */',
    'red}body{display:none', '</style><script>alert(1)</script>', ';}*{', 'url(javascript:alert(1))', '', ' ', 'a'.repeat(200), 42, null, { a: 1 },
  ]
  for (const b of bad) assert.equal(bgOf(b), '#0e1a1f', String(b))
})

test('every rejected value still leaves a valid rule with the sizing variables (real CSSOM)', async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    for (const background of ['expression(', 'rgb(1,2,3', 'red}body{display:none', 'var(--a, red)', 'red']) {
      const html = mod.renderToStaticMarkup(mod.createElement(mod.LiveSlideFrame, { html: '', template: null, background }))
      await page.setContent(html, { waitUntil: 'domcontentloaded' })
      const vars = await page.locator('style').evaluate((el) => {
        const r = (el as HTMLStyleElement).sheet?.cssRules[0] as CSSStyleRule | undefined
        return r ? [r.style.getPropertyValue('--live-w'), r.style.getPropertyValue('--live-h'), r.style.getPropertyValue('--live-scale')] : null
      })
      assert.deepEqual(vars, ['1280px', '720px', '0.5'], background)
    }
  } finally {
    await browser.close()
  }
})
