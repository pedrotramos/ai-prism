// chartThemeFromApp: resolved colours from the app's tokens; never a var() reference.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chartThemeFromApp, DEFAULT_CHART_THEME } from './theme.ts'

const TOKENS: Record<string, string> = {
  '--chart-1': ' #3d4fd6 ', '--chart-2': '#b8650f', '--chart-3': '#1a7f6d', '--chart-4': '#a82f85', '--chart-5': '#5a6270', '--chart-neg': '#c8524b',
  '--text': '#101010', '--muted': '#555555', '--border': '#dddddd', '--surface': '#ffffff', '--success': '#117733',
}

test('the theme reads the chart tokens and trims them', () => {
  const t = chartThemeFromApp((n) => TOKENS[n] ?? null)
  assert.deepEqual(t.series.slice(0, 5), ['#3d4fd6', '#b8650f', '#1a7f6d', '#a82f85', '#5a6270'])
  assert.equal(t.negative, '#c8524b')
  assert.equal(t.text, '#101010')
  assert.equal(t.surface, '#ffffff')
  assert.equal(t.accent, '#3d4fd6')
})

test('six series stay distinguishable: the palette extends past the five tokens without repeating', () => {
  const t = chartThemeFromApp((n) => TOKENS[n] ?? null)
  assert.ok(t.series.length >= 8)
  assert.equal(new Set(t.series.map((c) => c.toLowerCase())).size, t.series.length)
})

test('missing tokens fall back to resolved colours, and a var() value is never accepted', () => {
  for (const read of [() => null, () => 'var(--x)', () => '']) {
    const t = chartThemeFromApp(read)
    assert.deepEqual(t, DEFAULT_CHART_THEME)
    assert.ok(!JSON.stringify(t).includes('var('))
  }
})

test('the default theme is fully resolved', () => {
  for (const [k, v] of Object.entries(DEFAULT_CHART_THEME)) {
    if (k === 'series') for (const c of v as string[]) assert.match(c, /^#[0-9a-f]{6}$/i)
    else if (k !== 'fontFamily') assert.match(String(v), /^#[0-9a-f]{6}$/i, k)
  }
})
