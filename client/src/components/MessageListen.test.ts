// "Listen to response" is a play/stop toggle: while this message is read, its button is pressed, says
// "Stop reading" and shows the stop icon; otherwise it is the plain speaker.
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
  const g = globalThis as any
  g.SpeechSynthesisUtterance = class {
    text: string
    constructor(t: string) {
      this.text = t
    }
  }
  g.window = { speechSynthesis: { getVoices: () => [], cancel() {}, speak() {} } }
  dir = mkdtempSync(path.join(tmpdir(), 'message-listen-test-'))
  const out = await build({
    stdin: {
      contents: `
        export { default as Message } from './Message.tsx'
        export { I18nProvider } from '../lib/i18n.tsx'
        export { speak, stopSpeaking } from '../lib/speech.ts'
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
    loader: { '.png': 'dataurl', '.svg': 'dataurl', '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' },
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    logLevel: 'silent',
  })
  const file = path.join(dir, 'bundle.mjs')
  writeFileSync(file, out.outputFiles[0]!.text)
  m = await import(pathToFileURL(file).href)
})
after(() => dir && rmSync(dir, { recursive: true, force: true }))

const render = (lang: string) =>
  m.renderToStaticMarkup(
    m.createElement(
      m.I18nProvider,
      { uiLang: lang },
      m.createElement(m.Message, {
        msg: { id: 42, role: 'assistant', content: 'Olá mundo.' },
        models: [],
        onSpeak() {},
        onRegenerate() {},
        onRetry() {},
        onContinue() {},
        onSwitchVariant() {},
        onEditUser() {},
      })
    )
  )
const button = (html: string, label: string) => new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`).exec(html)?.[0]

test('idle: the listen button is not pressed', () => {
  m.stopSpeaking()
  const b = button(render('en'), 'Listen to response')
  assert.ok(b, 'listen button present')
  assert.doesNotMatch(b!, /aria-pressed="true"/)
})

for (const [lang, label] of [['en', 'Stop reading'], ['pt', 'Parar leitura'], ['es', 'Detener lectura']] as const) {
  test(`speaking this message (${lang}): pressed, labelled "${label}"`, () => {
    m.speak('Olá mundo.', { id: '42' })
    const b = button(render(lang), label)
    m.stopSpeaking()
    assert.ok(b, 'stop button present')
    assert.match(b!, /aria-pressed="true"/)
  })
}

test('another message speaking leaves this button as the plain listen button', () => {
  m.speak('Outra.', { id: '7' })
  const b = button(render('en'), 'Listen to response')
  m.stopSpeaking()
  assert.ok(b)
  assert.doesNotMatch(b!, /aria-pressed="true"/)
})
