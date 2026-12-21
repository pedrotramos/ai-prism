// A slide with a map (C6 D83): the 60,000-char slide cap stays for everything else, a map figure may be as big as its spec needs, a cap never cuts INSIDE a figure,
// and a whole-Brazil municipality map (5,570 regions, ~137 KB) is saved, reloaded and kept to the last row.
//   node --test server/deckMapSlides.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { sanitizeHtmlDeck, clientWorkingSlides } from './domains/chat/blocks.ts'
import { findChartFigures, encodeChartAttr } from '../shared/deckChartPlaceholders.ts'

const GEO = new URL('../shared/geo/data/', import.meta.url)
const keys: Array<{ name: string; uf: string }> = JSON.parse(fs.readFileSync(new URL(fs.readdirSync(GEO).find((f) => f.startsWith('keys.br-mun'))!, GEO), 'utf8'))
const BRASIL = { v: 2, type: 'choropleth', data: { geo: keys.map((m, i) => [`${m.name} - ${m.uf}`, i % 100]) }, format: { title: 'Brasil' } }
const fig = (spec: unknown, size = 'full') => `<figure class="prism-chart" data-size="${size}" data-prism-chart='${encodeChartAttr(spec)}'></figure>`
const slide = (inner: string, pad = 0) => `<section class="slide"><h2>T</h2>${inner}<p>${'x'.repeat(pad)}</p></section>`
const save = (...slides: string[]): string[] => (sanitizeHtmlDeck({ title: 't', slides }) as { slides: string[] }).slides
// the cap bounds the input; the sanitizer then closes the tags a cut left open (a few dozen characters)
const CLOSERS = 100
const rowsOf = (html: string): number => (JSON.parse(findChartFigures(html)[0]!.spec as string).data.geo as unknown[]).length

test('a whole-Brazil municipality map is saved with all 5,570 rows and a reload keeps it byte for byte', () => {
  const [once] = save(slide(fig(BRASIL)))
  assert.ok(once!.length > 100_000, `slide ${once!.length}`)
  assert.equal(rowsOf(once!), 5570)
  const [again] = save(once!)
  assert.equal(again, once)
  assert.equal(clientWorkingSlides([once])![0], once, 'the AI-edit working copy keeps it too')
})

test('a slide without a map is still capped at 60,000 characters', () => {
  const [out] = save(slide('', 90_000))
  assert.ok(out!.length <= 60_000 + CLOSERS, `${out!.length}`)
  assert.equal((clientWorkingSlides([slide('', 90_000)])![0] as string).length <= 60_000, true)
})

test('around a map the slide keeps its 60,000 characters of other content, and not more', () => {
  const [out] = save(slide(fig(BRASIL), 90_000))
  assert.equal(rowsOf(out!), 5570)
  const other = out!.length - findChartFigures(out!)[0]!.end + findChartFigures(out!)[0]!.start
  assert.ok(other <= 60_000 + CLOSERS, `non-map content ${other}`)
})

test('a cap never cuts inside a figure: the figure is whole or gone', () => {
  const small = { v: 2, type: 'bar', data: { series: [{ name: 'a', data: [{ label: 'x', value: 1 }, { label: 'y', value: 2 }] }] } }
  for (const pad of [59_700, 59_800, 59_900, 59_950, 59_990]) {
    const [out] = save(slide(fig(small), pad))
    assert.ok(out!.length <= 60_000 + CLOSERS)
    const figs = findChartFigures(out!)
    assert.ok(figs.length === 0 || figs.length === 1, `pad ${pad}`)
    assert.ok(!/data-prism-chart='[^']*$/.test(out!), `pad ${pad}: no dangling attribute`)
    if (!figs.length) assert.ok(!/<table|data-prism-chart/.test(out!), `pad ${pad}: a figure that does not fit leaves nothing behind (no half table)`)
    if (figs.length) assert.deepEqual(JSON.parse(figs[0]!.spec as string).data, small.data)
  }
})

test('the extra room for maps is bounded per deck; a map past it is its data table with the count of hidden rows, never gone', () => {
  const slides = Array.from({ length: 40 }, () => slide(fig(BRASIL)))
  const out = save(...slides)
  assert.equal(out.length, 40, 'no slide is lost')
  const full = out.filter((s) => findChartFigures(s).length === 1 && rowsOf(s) === 5570)
  const tables = out.filter((s) => /<table data-prism-chart-table [^>]*data-prism-rows-hidden="5510"/.test(s))
  assert.ok(full.length >= 8 && full.length < 40, `${full.length} full national maps in one deck`)
  assert.equal(full.length + tables.length, 40, 'every map slide is the map or its table: none is silently empty')
  for (const t of tables) {
    assert.equal(findChartFigures(t).length, 0)
    assert.equal((t.match(/<tr>/g) || []).length, 61, 'header + the first 60 rows')
    assert.ok(t.length < 60_000)
  }
  const extra = out.reduce((n, s) => n + Math.max(0, s.length - 60_000), 0)
  assert.ok(extra <= 1_500_000 + 40 * CLOSERS, `extra ${extra}`)
  for (const s of out) assert.ok(!/data-prism-chart='[^']*$/.test(s))
  assert.deepEqual(save(...out), out, 'saving the result again changes nothing')
})

test('a map that fits is never turned into a table', () => {
  const [out] = save(slide(fig(BRASIL)))
  assert.equal(findChartFigures(out!).length, 1)
  assert.ok(!out!.includes('data-prism-rows-hidden'))
})
