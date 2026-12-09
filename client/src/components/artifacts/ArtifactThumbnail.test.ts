// ArtifactThumbnail (v2-scope charts-c8, design-charts §5.6): a lazy, decorative 16:9 <img> from `thumbnailUrl`, the kind-icon tile when there is no URL
// (ARTIFACT_THUMBNAILS=off, an image-less kind) and after an error or a 204 (the browser fires onError, covered in client/e2e/artifacts.spec.mjs).
// Bundled with esbuild like VoiceOverlay.test.ts and rendered with react-dom/server (effects and events do not run).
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
  dir = mkdtempSync(path.join(tmpdir(), 'artifact-thumb-test-'))
  const out = await build({
    stdin: {
      contents: `
        export { default as ArtifactThumbnail } from './ArtifactThumbnail.tsx'
        export { default as ArtifactCard } from '../blocks/ArtifactCard.tsx'
        export { VersionsPanel } from '../studio/VersionsPanel.tsx'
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

const wrap = (el: unknown) => m.renderToStaticMarkup(m.createElement(m.I18nProvider, { uiLang: 'en' }, el))
const URL_DECK = '/api/artifacts/deck/11/thumbnail?r=3'

test('with a URL: one lazy, async, decorative <img> in a 16:9 frame, the fallback tile kept underneath until it loads', () => {
  const html = wrap(m.createElement(m.ArtifactThumbnail, { src: URL_DECK, fallback: m.createElement('i', { 'data-fb': '' }) }))
  assert.equal((html.match(/<img /g) || []).length, 1)
  assert.match(html, /<img[^>]*src="\/api\/artifacts\/deck\/11\/thumbnail\?r=3"/)
  assert.match(html, /<img[^>]*loading="lazy"/)
  assert.match(html, /<img[^>]*decoding="async"/)
  assert.match(html, /<img[^>]*alt=""/)
  assert.match(html, /aspect-video/)
  assert.match(html, /data-thumb-state="loading"/)
  assert.match(html, /data-fb/)
})

test('without a URL (null, undefined, empty): no <img> at all, only the fallback tile, same frame', () => {
  for (const src of [null, undefined, '']) {
    const html = wrap(m.createElement(m.ArtifactThumbnail, { src, fallback: m.createElement('i', { 'data-fb': '' }) }))
    assert.doesNotMatch(html, /<img/)
    assert.match(html, /data-thumb-state="fallback"/)
    assert.match(html, /data-fb/)
    assert.match(html, /aspect-video/)
  }
})

test('the frame and the fallback use theme tokens only, no literal colors', () => {
  const html = wrap(m.createElement(m.ArtifactThumbnail, { src: URL_DECK, fallback: m.createElement('i') }))
  assert.doesNotMatch(html, /#[0-9a-fA-F]{3,8}\b|rgb\(|hsl\(/)
})

test('the chat card (blocks/ArtifactCard) shows the thumbnail in its thumb slot when it has a thumbnailUrl; `thumb` still wins; neither keeps the icon tile', () => {
  const card = (props: Record<string, unknown>) => wrap(m.createElement(m.ArtifactCard, { kind: 'spreadsheet', icon: m.createElement('i', { 'data-icon': '' }), title: 'Churn', ...props }))
  const withUrl = card({ thumbnailUrl: '/api/artifacts/spreadsheet/12/thumbnail' })
  assert.match(withUrl, /data-card-thumb/)
  assert.match(withUrl, /<img[^>]*src="\/api\/artifacts\/spreadsheet\/12\/thumbnail"/)
  const both = card({ thumbnailUrl: '/api/artifacts/spreadsheet/12/thumbnail', thumb: m.createElement('b', { 'data-live': '' }) })
  assert.match(both, /data-live/)
  assert.doesNotMatch(both, /<img/)
  const none = card({ thumbnailUrl: null })
  assert.doesNotMatch(none, /data-card-thumb|<img/)
  assert.match(none, /data-icon/)
})

test('a version row in the versions panel carries its thumbnail; a row without a thumbnailUrl keeps no <img>', () => {
  const item = (versionNo: number, thumbnailUrl: string | null) => ({ versionNo, title: 't', source: 'studio', createdBy: 'me', createdAt: new Date().toISOString(), sealed: true, review: 'complete', baseVersionNo: null, bytes: 1, thumbnailUrl })
  const v: any = {
    panelOpen: true, viewing: null, draft: false, headNo: 2, viewLoading: false, acting: null, canSave: false,
    listState: { loading: false, error: null }, items: [item(2, '/api/artifacts/deck/11/thumbnail?v=2'), item(1, null)],
    setPanelOpen() {}, saveVersion() {}, closeVersion() {}, openVersion() {},
  }
  const html = wrap(m.createElement(m.VersionsPanel, { v }))
  assert.equal((html.match(/<img /g) || []).length, 1)
  assert.match(html, /<img[^>]*src="\/api\/artifacts\/deck\/11\/thumbnail\?v=2"/)
  const rows = html.split('data-version-row=')
  assert.match(rows[1]!, /<img/)
  assert.doesNotMatch(rows[2]!, /<img/)
})

test('no admin or observability view renders a thumbnail (D6): none of their sources imports the component or builds a thumbnail URL', async () => {
  const { readdirSync, readFileSync, statSync } = await import('node:fs')
  const root = path.join(HERE, '..', '..')
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(path.join(d, n)).isDirectory() ? walk(path.join(d, n)) : [path.join(d, n)]))
  const adminish = walk(root).filter((f) => /\.(tsx|ts)$/.test(f) && !/\.test\./.test(f) && /(admin|observab)/i.test(path.relative(root, f)))
  assert.ok(adminish.length > 3, 'found the admin and observability sources')
  for (const f of adminish) {
    const src = readFileSync(f, 'utf8')
    assert.doesNotMatch(src, /ArtifactThumbnail|thumbnailUrl|\/thumbnail/, path.relative(root, f))
  }
})
