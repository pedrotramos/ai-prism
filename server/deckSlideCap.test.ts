// capDeckSlide (C6 r3, design-c6-slide-cap.md): ONE pass per slide, in document order. Each figure is parsed and validated at most once, the deck's map budget is spent first come
// first served, nothing after the cut is touched, an over-budget map becomes its table from the spec already validated, and the output is joined once. Work is COUNTED
// (parses, validations, figure scans, token visits), never timed (feedback_perf_tests_count_work). QA r2's probe (100 whole-Brazil maps, 15 MB, 5,210 parses on r2's head) is test 1.
//   node --test server/deckSlideCap.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { sanitizeHtmlDeck, clientWorkingSlides } from './domains/chat/blocks.ts'
import { capDeckSlide, canonicalizeDeckCharts, MAX_MAP_EXTRA_DECK_CHARS } from './deckCharts.ts'
import { findChartFigures, encodeChartAttr, newCapStats } from '../shared/deckChartPlaceholders.ts'

const GEO = new URL('../shared/geo/data/', import.meta.url)
const keys: Array<{ name: string; uf: string }> = JSON.parse(fs.readFileSync(new URL(fs.readdirSync(GEO).find((f) => f.startsWith('keys.br-mun'))!, GEO), 'utf8'))
const BRASIL = { v: 2, type: 'choropleth', data: { geo: keys.map((m, i) => [`${m.name} - ${m.uf}`, i % 100]) }, format: { title: 'Brasil' } }
const SP = { v: 2, type: 'choropleth', data: { geo: keys.filter((m) => m.uf === 'SP').map((m, i) => [`${m.name} - SP`, i % 100]) }, format: { title: 'SP' } }
const fig = (spec: unknown) => `<figure class="prism-chart" data-prism-chart='${encodeChartAttr(spec)}'></figure>`
const slide = (inner: string) => `<section class="slide"><h2>T</h2>${inner}</section>`
const BASE = 60_000

/** JSON.parse calls made by `fn`, counted by an independent monkeypatch (QA's method). */
function countParses<T>(fn: () => T): { value: T; parses: number } {
  const parse = JSON.parse
  let parses = 0
  JSON.parse = function (...args: Parameters<typeof JSON.parse>) {
    parses++
    return Reflect.apply(parse, JSON, args)
  } as typeof JSON.parse
  try {
    return { value: fn(), parses }
  } finally {
    JSON.parse = parse
  }
}
/** What the stored slide holds that was a map: whole figures and budget tables. */
const mapsStored = (html: string): number => findChartFigures(html).length + (html.match(/data-prism-rows-hidden=/g) || []).length
const save = (slides: string[], stats = newCapStats()) => ({ out: (sanitizeHtmlDeck({ title: 't', slides }, stats) as { slides: string[] }).slides, stats })

test('A1 QA r2 probe: 100 whole-Brazil maps on one slide (a 15 MB body) are handled in one pass, not one pass per replaced map', () => {
  const body = slide(fig(BRASIL).repeat(100))
  assert.ok(Buffer.byteLength(JSON.stringify({ title: 'p', slides: [body] })) < 46 * 1024 * 1024)
  const { value, parses } = countParses(() => save([body]))
  const stored = mapsStored(value.out[0]!)
  assert.ok(parses <= 100 * 10, `QA's bound: ${parses} JSON parses for 100 figures`)
  assert.ok(parses <= 2 * stored + 2, `${parses} parses for ${stored} stored maps (one parse before the sanitizer, one after, plus the cut one)`)
  const whole = findChartFigures(value.out[0]!).length // the survivors the post-sanitizer pass validates again
  assert.ok(value.stats.validations <= stored + 1 + whole, `${value.stats.validations} validations for ${stored} stored maps (+ the one the cut met, + ${whole} survivors validated again)`)
  assert.ok(value.stats.parses <= stored + 1 + whole, 'each figure is parsed once per pass')
})

test('A2 the 300-map body (45 MB, inside studioMedia) costs the same as the 100-map one: nothing after the cut is parsed', () => {
  const small = countParses(() => save([slide(fig(BRASIL).repeat(100))]))
  const big = slide(fig(BRASIL).repeat(300))
  assert.ok(Buffer.byteLength(JSON.stringify({ title: 'p', slides: [big] })) < 46 * 1024 * 1024)
  const large = countParses(() => save([big]))
  assert.equal(large.parses, small.parses, 'same parses however many maps follow the cut')
  assert.equal(large.value.stats.validations, small.value.stats.validations)
  assert.equal(large.value.out[0], small.value.out[0], 'the same stored slide')
})

test('A3 each slide scans for figures at most twice (before the sanitizer, after it)', () => {
  const { stats } = save([slide(fig(SP)), slide(fig(SP) + fig(SP)), '<section>plain</section>', slide(fig(BRASIL).repeat(20))])
  assert.ok(stats.figureScans <= 2 * 4, `${stats.figureScans} scans for 4 slides`)
})

test('A4 findChartFigures is linear: 20,000 unclosed figure tags do not rescan the rest each time, and a valid figure is still found', () => {
  const unclosed = '<figure data-prism-chart>'.repeat(20_000)
  const valid = `<figure data-prism-chart='{"v":2}'></figure>`
  for (const html of [unclosed + valid, valid + unclosed, unclosed + valid + unclosed]) {
    const stats = newCapStats()
    const figs = findChartFigures(html, stats)
    assert.equal(figs.length, 1)
    assert.equal(figs[0]!.spec, '{"v":2}')
    const tokens = (html.match(/<\/?figure/g) || []).length
    assert.ok(stats.tokenVisits <= 2 * tokens, `${stats.tokenVisits} visits for ${tokens} tags`)
  }
})

test('A5 a deck of 40 slides x 8 whole-Brazil maps: the deck budget holds, later maps are tables with the hidden-row stamp, validations stay bounded', () => {
  const slides = Array.from({ length: 40 }, () => slide(fig(BRASIL).repeat(8)))
  const { out, stats } = save(slides)
  let room = MAX_MAP_EXTRA_DECK_CHARS
  let extra = 0
  for (const s of slides) {
    const r = capDeckSlide(s, BASE, room)
    room -= r.extra
    extra += r.extra
  }
  assert.ok(extra <= MAX_MAP_EXTRA_DECK_CHARS, `extra ${extra}`)
  const whole = out.reduce((n, s) => n + findChartFigures(s).length, 0)
  const tables = out.reduce((n, s) => n + (s.match(/data-prism-rows-hidden="5510"/g) || []).length, 0)
  assert.ok(whole >= 8 && whole <= 10, `${whole} whole maps in the deck`)
  assert.ok(tables > 0)
  assert.ok(stats.validations <= 320 + whole, `${stats.validations} validations (<= 320 + ${whole} survivors)`)
  for (const s of out) assert.ok(!/data-prism-chart='[^']*$/.test(s))
})

test('A6 the AI-edit working copy takes the same one pass', () => {
  const stats = newCapStats()
  const { value, parses } = countParses(() => clientWorkingSlides([slide(fig(BRASIL).repeat(100))], stats) as string[])
  const stored = mapsStored(value[0]!)
  assert.ok(parses <= 2 * stored + 2, `${parses} parses for ${stored} stored maps`)
  assert.ok(stats.validations <= stored + 1, `${stats.validations} validations for ${stored} stored maps (one pass: no second validation)`)
})

test('first come, first served: the earlier map keeps its detail, the later one that does not fit is the table (not the largest first)', () => {
  const whole = capDeckSlide(slide(fig(BRASIL)), BASE, 10_000_000)
  const room = whole.extra + 1000 // the room for the whole-Brazil figure and not for another map of any size
  const { html, extra } = capDeckSlide(slide(fig(BRASIL) + fig(SP)), BASE, room)
  const figs = findChartFigures(html)
  assert.equal(figs.length, 1)
  assert.equal((JSON.parse(figs[0]!.spec as string).data.geo as unknown[]).length, 5570, 'the first map is whole')
  assert.match(html, /<table data-prism-chart-table [^>]*data-prism-rows-hidden="585"/, 'the second (645 rows, 60 shown) is its table with 585 hidden')
  assert.equal(extra, whole.extra)
})

test('an over-budget map is a table from the spec already validated: the cap does not parse it a second time', () => {
  const { parses } = countParses(() => capDeckSlide(slide(fig(BRASIL) + fig(SP)), BASE, 1))
  assert.ok(parses <= 2 + 4, `${parses} parses for 2 maps`) // one per figure, plus what the validator itself reads
})

test('saving twice gives the same slides, and the same room used', () => {
  const body = slide(fig(BRASIL).repeat(14) + '<p>' + 'x'.repeat(90_000) + '</p>')
  const once = capDeckSlide(body, BASE, MAX_MAP_EXTRA_DECK_CHARS)
  const stored = (sanitizeHtmlDeck({ title: 't', slides: [body] }) as { slides: string[] }).slides[0]!
  const again = capDeckSlide(stored, BASE, MAX_MAP_EXTRA_DECK_CHARS)
  assert.equal(again.extra, once.extra)
  assert.equal((sanitizeHtmlDeck({ title: 't', slides: [stored] }) as { slides: string[] }).slides[0], stored)
})

test('a slide with no chart figure is only cut at the base, and costs no scan', () => {
  const stats = newCapStats()
  const r = capDeckSlide('<section>' + 'x'.repeat(90_000) + '</section>', BASE, MAX_MAP_EXTRA_DECK_CHARS, stats)
  assert.equal(r.html.length, BASE)
  assert.equal(r.extra, 0)
  assert.equal(stats.figureScans, 0)
})

test('canonicalizeDeckCharts is still the idempotent canonical form for one slide', () => {
  const once = canonicalizeDeckCharts(slide(fig(SP)))
  assert.equal(canonicalizeDeckCharts(once), once)
})
