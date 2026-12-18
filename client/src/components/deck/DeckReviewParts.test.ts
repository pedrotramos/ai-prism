// The Studio's review summary shows WHY a review stopped early (budget / cancelled), in the UI language. Bundled with esbuild and rendered with react-dom/server.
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
  dir = mkdtempSync(path.join(tmpdir(), 'deck-review-parts-'))
  const out = await build({
    stdin: {
      contents: `
        export { ReviewSummary } from './DeckReviewParts.tsx'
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

const review = (over: Record<string, unknown> = {}) => ({ checked: 4, fixed: 0, issues: 1, skipped: 0, remaining: { text_overflow: 1 }, mode: 'full', ...over })
const html = (uiLang: string, r: unknown) => m.renderToStaticMarkup(m.createElement(m.I18nProvider, { uiLang }, m.createElement(m.ReviewSummary, { review: r })))

test('a budget stop is visible in the summary, in pt, en and es', () => {
  assert.match(html('en', review({ stop: 'budget' })), /data-review-stop="budget"[^>]*>[^<]*budget ran out/)
  assert.match(html('pt', review({ stop: 'budget' })), /data-review-stop="budget"[^>]*>[^<]*orçamento acabou/)
  assert.match(html('es', review({ stop: 'budget' })), /data-review-stop="budget"[^>]*>[^<]*presupuesto/)
})

test('a cancel is shown too; no stop shows no line', () => {
  assert.match(html('en', review({ stop: 'cancelled' })), /data-review-stop="cancelled"/)
  assert.doesNotMatch(html('en', review()), /data-review-stop/)
})

test('F4: the summary says how many slides were resized to fit, in pt, en and es; none, no line', () => {
  assert.match(html('en', review({ issues: 0, remaining: {}, fitted: 3 })), /data-review-fitted="3"[^>]*>[^<]*3 slides resized to fit/)
  assert.match(html('en', review({ issues: 0, remaining: {}, fitted: 1 })), /data-review-fitted="1"[^>]*>[^<]*1 slide resized to fit/)
  assert.match(html('pt', review({ issues: 0, remaining: {}, fitted: 2 })), /data-review-fitted="2"[^>]*>[^<]*2 slides redimensionados para caber/)
  assert.match(html('es', review({ issues: 0, remaining: {}, fitted: 2 })), /data-review-fitted="2"[^>]*>[^<]*2 diapositivas redimensionadas/)
  assert.doesNotMatch(html('en', review()), /data-review-fitted/)
  assert.doesNotMatch(html('en', review({ fitted: 0 })), /data-review-fitted/)
})

test('S2: advisory DS-native items show once, in pt, en and es; none, no line; a passed review shows it too', () => {
  assert.match(html('pt', review({ issues: 0, remaining: {}, advisory: 3 })), /data-review-advisory="3"[^>]*>[^<]*3 itens herdados do design system abaixo do AA/)
  assert.match(html('pt', review({ issues: 0, remaining: {}, advisory: 1 })), /data-review-advisory="1"[^>]*>[^<]*1 item herdado do design system abaixo do AA/)
  assert.match(html('en', review({ issues: 0, remaining: {}, advisory: 3 })), /data-review-advisory="3"[^>]*>[^<]*3 items inherited from the design system below AA/)
  assert.match(html('es', review({ issues: 0, remaining: {}, advisory: 3 })), /data-review-advisory="3"[^>]*>[^<]*3 elementos heredados del sistema de diseño por debajo de AA/)
  assert.match(html('pt', review({ issues: 0, remaining: {}, advisory: 3 })), /data-deck-review="passed"/, 'advisory alone never makes the review incomplete')
  assert.doesNotMatch(html('pt', review()), /data-review-advisory/)
  assert.doesNotMatch(html('pt', review({ advisory: 0 })), /data-review-advisory/)
})
