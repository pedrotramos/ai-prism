// The chart colours as RESOLVED values (never var()): an SVG drawn to a canvas or placed in a .pptx has no CSS custom properties. The app theme is
// read from tokens.css (--chart-1..5, --chart-neg, text, surface); a design system's own palette is `chartThemeFromTemplate` (CH5). Nothing here is
// tuned to a particular design system: a missing or unresolvable token falls back to the app's own light values.
import { heatColor, parseColor } from '../chartValue.ts'

export interface ChartTheme {
  series: string[]
  muted: string
  accent: string
  positive: string
  negative: string
  text: string
  textMuted: string
  grid: string
  axis: string
  surface: string
  fontFamily: string
  seqLow: string
  seqHigh: string
}

interface Base {
  s1: string; s2: string; s3: string; s4: string; s5: string
  negative: string; positive: string; text: string; textMuted: string; faint: string; grid: string; axis: string; surface: string
  seqLow: string; fontFamily: string
}
const LIGHT: Base = {
  s1: '#3d4fd6', s2: '#b8650f', s3: '#1a7f6d', s4: '#a82f85', s5: '#5a6270', negative: '#c8524b', positive: '#197650',
  text: '#1d2229', textMuted: '#4b5360', faint: '#616975', grid: '#e8ebef', axis: '#c5cbd3', surface: '#fafafb', seqLow: '#e8ebef',
  fontFamily: "'IBM Plex Sans', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
}

const hex = (c: string | null | undefined, fallback: string): string => {
  const v = (c ?? '').trim()
  const rgb = parseColor(v)
  if (!rgb || /var\(|url\(/i.test(v)) return fallback
  return heatColor(v, v, 0) // normalised to #rrggbb
}

function build(b: Base): ChartTheme {
  const base = [b.s1, b.s2, b.s3, b.s4, b.s5]
  // three more, derived by darkening the first three: six series must stay apart
  const extra = [b.s1, b.s2, b.s3].map((c) => heatColor(c, b.text, 0.45))
  return {
    series: [...base, ...extra],
    muted: heatColor(b.surface, b.faint, 0.4),
    accent: b.s1,
    positive: b.positive,
    negative: b.negative,
    text: b.text,
    textMuted: b.textMuted,
    grid: b.grid,
    axis: b.axis,
    surface: b.surface,
    fontFamily: b.fontFamily,
    seqLow: b.seqLow,
    seqHigh: b.s1,
  }
}

export const DEFAULT_CHART_THEME: ChartTheme = build(LIGHT)

/** The theme from the app's tokens. `read` is `getComputedStyle(el).getPropertyValue`; a token it cannot give is replaced by the app default. */
export function chartThemeFromApp(read: (token: string) => string | null): ChartTheme {
  const first = (...names: string[]): string | null => {
    for (const n of names) {
      const v = (read(n) ?? '').trim()
      if (v) return v
    }
    return null
  }
  const c = (fallback: string, ...names: string[]) => hex(first(...names), fallback)
  const font = first('--font-sans')
  return build({
    s1: c(LIGHT.s1, '--chart-1', '--info'),
    s2: c(LIGHT.s2, '--chart-2', '--success'),
    s3: c(LIGHT.s3, '--chart-3', '--warning'),
    s4: c(LIGHT.s4, '--chart-4', '--accent'),
    s5: c(LIGHT.s5, '--chart-5', '--muted'),
    negative: c(LIGHT.negative, '--chart-neg'),
    positive: c(LIGHT.positive, '--success'),
    text: c(LIGHT.text, '--text'),
    textMuted: c(LIGHT.textMuted, '--muted'),
    faint: c(LIGHT.faint, '--faint'),
    grid: c(LIGHT.grid, '--border-soft'),
    axis: c(LIGHT.axis, '--border'),
    surface: c(LIGHT.surface, '--surface'),
    seqLow: c(LIGHT.seqLow, '--chart-heat-low', '--surface-3'),
    fontFamily: font && !/var\(|url\(/i.test(font) ? font : LIGHT.fontFamily,
  })
}
