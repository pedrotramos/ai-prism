// CH6 / D64: the .pptx extractor is export-only, so the studio and the share view load it with a dynamic import when Export is clicked. A static import would
// put it back in the entry bundle (QA r1: +71 B gzip). The export itself is exercised through the lazy path by client/e2e/deck-charts.spec.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

for (const [name, rel] of [['DeckStudio', '../components/DeckStudio.tsx'], ['SharedVersionsView', '../components/share/SharedVersionsView.tsx']] as const) {
  test(`${name} loads domToSlideOps lazily`, () => {
    const s = src(rel)
    assert.doesNotMatch(s, /^import\s[^\n]*domToSlideOps/m, 'no static import')
    assert.match(s, /await import\('[./]+\/lib\/domToSlideOps\.ts'\)/)
  })
}
