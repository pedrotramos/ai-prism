// Regression repro: update_chart followed by update_deck in one answer must retain
// the chart edit when the deck update rewrites a different slide.
import test from 'node:test'
import assert from 'node:assert/strict'
import { artifactToolDefs, invokeArtifactTool } from './domains/artifacts/artifactTools.ts'
import { createArtifactStage } from './domains/artifacts/artifactPersist.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const spec = {
  v: 2,
  type: 'bar',
  data: { series: [{ name: 'Sales', data: [{ label: 'A', value: 1 }, { label: 'B', value: 2 }] }] },
  format: { title: 'Original title' },
}
const slides = [
  '<section class="slide"><h2>Old cover</h2></section>',
  `<section class="slide"><figure data-prism-chart='${JSON.stringify(spec)}'></figure></section>`,
]
const deck = { id: '9', sessionId: '1', title: 'Deck', slides, format: 'html' }
const defs = artifactToolDefs({
  deck: true,
  known: {
    deck: [{ id: '9', title: 'Deck' }],
    chart: [{ id: 'd:9:1:0', title: 'Original title', type: 'bar' }],
  },
})
const chartTool = defs.find((d) => d.def.function.name === 'update_chart')!.resolver
const deckTool = defs.find((d) => d.def.function.name === 'update_deck')!.resolver
const lease = { email: 'owner@example.invalid', token: 'fake', kind: 'deck', id: '9', claim: 'c', revision: 1 }
const ctx: Loose = {
  email: 'owner@example.invalid',
  sessionId: '1',
  model: 'test',
  toolCallId: 'chart-call',
  send: () => {},
  artifacts: createArtifactStage(),
  leases: {
    acquire: async () => ({ lease }),
    classify: async () => ({ kind: 'deck', id: '9', reason: 'gone' }),
    release: async () => {},
    releaseAll: async () => {},
    announce: () => {},
    refuse: () => {},
    isRefused: () => false,
    get: () => lease,
  },
}
const deps: Loose = {
  getDeck: async () => deck,
  getSelectedDeckTemplate: async () => null,
  generateDeckFromOutline: async () => ({ slides: ['<section class="slide"><h2>New cover</h2></section>'] }),
  getSpreadsheet: async () => null,
  getDocument: async () => null,
  readChart: async () => null,
}
const chartTitle = (html: string) => {
  const encoded = /data-prism-chart='([^']*)'/.exec(html)?.[1]
  return encoded ? JSON.parse(encoded.replace(/&amp;/g, '&').replace(/&#39;/g, "'")).format.title : null
}

test('a later update_deck keeps an earlier update_chart on an untouched slide', async () => {
  await invokeArtifactTool('fake', chartTool, { chart_id: 'd:9:1:0', format: { title: 'Edited title' } }, ctx, deps)
  ctx.toolCallId = 'deck-call'
  await invokeArtifactTool('fake', deckTool, { deck_id: '9', slides: [{ index: 0, kind: 'content', headline: 'New cover', content: 'Updated' }] }, ctx, deps)

  const [entry] = ctx.artifacts.entries()
  assert.equal(entry.block.slides[0], '<section class="slide"><h2>New cover</h2></section>')
  assert.equal(chartTitle(entry.block.slides[1]), 'Edited title')
})
