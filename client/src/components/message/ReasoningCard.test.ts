// ReasoningCard header: the icon says how the steps ended (running / ok / failed / partial / stopped).
// Bundled with esbuild and rendered with react-dom/server like VoiceOverlay.test.ts.
import { test, before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { reasoningOutcome } from './logic.ts'
const HERE = path.dirname(fileURLToPath(import.meta.url))
let dir: string | undefined
let m: any

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'reasoning-card-test-'))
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

const ok = { name: 'ask_genie_one', status: 'ok', durationMs: 1000 }
const bad = { name: 'web_fetch', status: 'error', durationMs: 500, result: 'ERROR: HTTP 403' }
const run = { name: 'ask_genie_one', status: 'running', elapsedMs: 1000 }
const render = (props: Record<string, unknown>, lang = 'en') =>
  m.renderToStaticMarkup(m.createElement(m.I18nProvider, { uiLang: lang }, m.createElement(m.ReasoningCard, { calls: [], ...props })))

test('reasoningOutcome: judged on the card\'s own calls, whatever the turn does', () => {
  assert.equal(reasoningOutcome([ok, run], true), 'running')
  assert.equal(reasoningOutcome([ok, ok], true), 'ok') // turn still streaming text, tools done
  assert.equal(reasoningOutcome([ok, bad], true), 'failed')
  assert.equal(reasoningOutcome([ok, run], false), 'stopped')
  assert.equal(reasoningOutcome([ok, ok], false), 'ok')
  assert.equal(reasoningOutcome([ok, bad], false), 'failed')
  assert.equal(reasoningOutcome([ok, ok], false, true), 'stopped') // cancelled after the last result
  assert.equal(reasoningOutcome([ok, bad], false, true), 'stopped')
  assert.equal(reasoningOutcome([ok, run], true, true), 'stopped') // Stop pressed while a step still runs: stopped at once
  assert.equal(reasoningOutcome([], true), 'none')
  assert.equal(reasoningOutcome([], false), 'none')
})

test('running: animated icon, no failure label', () => {
  const html = render({ calls: [run], active: true })
  assert.match(html, /data-outcome="running"/)
  assert.match(html, /role="img"[^>]*aria-label="Running"|aria-label="Running"[^>]*role="img"/)
  assert.doesNotMatch(html, /failed/)
})

test('all ok: success check with an accessible name', () => {
  const html = render({ calls: [ok, ok] })
  assert.match(html, /data-outcome="ok"/)
  assert.match(html, /aria-label="Done"/)
  assert.match(html, /text-success/)
  assert.doesNotMatch(html, /1 failed/)
})

test('failed: danger alert and an "N failed" label next to the duration', () => {
  const html = render({ calls: [bad] })
  assert.match(html, /data-outcome="failed"/)
  assert.match(html, /aria-label="Failed"/)
  assert.match(html, /text-danger/)
  assert.match(html, /1 failed/)
})

test('partial failure shows the alert, counting only the failed steps', () => {
  const html = render({ calls: [ok, bad, bad] })
  assert.match(html, /data-outcome="failed"/)
  assert.match(html, /2 failed/)
})

test('active card whose tools all finished shows the check at once', () => {
  assert.match(render({ calls: [ok], active: true }), /data-outcome="ok"/)
  assert.match(render({ calls: [ok, bad], active: true }), /data-outcome="failed"/)
})

test('a stopped turn after the last result: stopped, with the failure count kept', () => {
  assert.match(render({ calls: [ok], ended: true }), /data-outcome="stopped"/)
  const html = render({ calls: [ok, bad], ended: true })
  assert.match(html, /data-outcome="stopped"/)
  assert.match(html, /1 failed/)
})

test('stopped turn: neutral stopped icon, never a running state', () => {
  const html = render({ calls: [ok, run] })
  assert.match(html, /data-outcome="stopped"/)
  assert.match(html, /aria-label="Stopped"/)
  assert.doesNotMatch(html, /data-running="true"/)
})

test('pt and es label the failure count', () => {
  assert.match(render({ calls: [bad, bad] }, 'pt'), /2 falharam/)
  assert.match(render({ calls: [bad] }, 'pt'), /1 falhou/)
  assert.match(render({ calls: [bad, bad] }, 'es'), /2 fallaron/)
  assert.match(render({ calls: [bad] }, 'es'), /1 falló/)
})

// --- merged from ReasoningCard.qa-static-icon.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('qa-static-icon', () => {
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
})
