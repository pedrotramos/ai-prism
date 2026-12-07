// The chart colours as RESOLVED values (never var()): an SVG drawn to a canvas or placed in a .pptx has no CSS custom properties. The app theme is
// read from tokens.css (--chart-1..5, --chart-neg, text, surface); a design system's own palette is `chartThemeFromTemplate` (CH5). Nothing here is
// tuned to a particular design system: a missing or unresolvable token falls back to the app's own light values.
import { contrastRatio, heatColor, parseColor, readableOn } from '../chartValue.ts'
import { chartColorsOf } from '../dsChartColors.ts'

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

/** The slice of a design-system template the chart theme reads (the same fields the deck frame builds its token CSS from). */
export interface ChartTemplate {
  palette?: Array<{ varName?: string; name?: string; value?: unknown }> | null
  primaryColor?: string | null
  secondaryColor?: string | null
  accentColor?: string | null
  backgroundColor?: string | null
  headingFont?: string | null
  bodyFont?: string | null
  fontAssets?: Array<{ family?: string }> | null
}

const TEXT_TOKEN = /^--(?:text|foreground|ink|fg|body|on-?(?:bg|background|surface))(?:$|-)/i
const NEG_TOKEN = /neg|danger|error|destructive|loss|decrease/i
const POS_TOKEN = /pos|success|gain|increase/i

// a state colour (up / down) is read against the template's own surface: when it is too faint there (a dark green on a navy slide), it is pulled toward the ink
// until it reads, so the same defaults work on a light and on a dark design system
const legible = (color: string, surface: string, ink: string): string => {
  for (let t = 0; t <= 0.8; t += 0.1) {
    const c = t === 0 ? color : heatColor(color, ink, t)
    if (contrastRatio(c, surface) >= 3) return c
  }
  return color
}

/**
 * The theme of a design-system template: its chart colours (`chartColorsOf`: tokens named chart/series, then the brand colours), its background as the
 * surface, an ink that contrasts with it, and its body font. Everything is found by the ROLE a token plays (its name or its contrast), never by a
 * value or a name of one particular design system; what a template does not give is derived from what it does, or comes from the app's defaults.
 */
export function chartThemeFromTemplate(template: ChartTemplate | null | undefined): ChartTheme {
  if (!template) return DEFAULT_CHART_THEME
  const surface = hex(template.backgroundColor, LIGHT.surface)
  const tokenOf = (re: RegExp, byName = false): string | null => {
    for (const p of template.palette || []) {
      const key = byName ? `${p?.varName || ''} ${p?.name || ''}` : String(p?.varName || '')
      if (typeof p?.value === 'string' && re.test(key) && parseColor(p.value) && !/var\(|url\(/i.test(p.value)) return hex(p.value, '')
    }
    return null
  }
  const text = tokenOf(TEXT_TOKEN) || readableOn(surface, [LIGHT.text, '#ffffff'])
  // a series colour must stand apart from the surface it is drawn on
  const own = chartColorsOf(template as Parameters<typeof chartColorsOf>[0]).filter((c) => contrastRatio(c, surface) >= 1.5)
  const defaults = [LIGHT.s1, LIGHT.s2, LIGHT.s3, LIGHT.s4, LIGHT.s5]
  const five = [...own, ...defaults.filter((d) => !own.includes(d))].slice(0, 5)
  const family = (template.bodyFont || template.headingFont || template.fontAssets?.find((f) => f?.family)?.family || '').replace(/['"\\;{}<>]/g, '').trim()
  const theme = build({
    s1: five[0] as string, s2: five[1] as string, s3: five[2] as string, s4: five[3] as string, s5: five[4] as string,
    negative: legible(tokenOf(NEG_TOKEN, true) || LIGHT.negative, surface, text),
    positive: legible(tokenOf(POS_TOKEN, true) || LIGHT.positive, surface, text),
    text,
    textMuted: heatColor(text, surface, 0.25),
    faint: heatColor(text, surface, 0.4),
    grid: heatColor(surface, text, 0.12),
    axis: heatColor(surface, text, 0.3),
    surface,
    seqLow: heatColor(surface, five[0] as string, 0.1),
    fontFamily: family ? `'${family}', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif` : LIGHT.fontFamily,
  })
  // a template with more than five chart colours gives them all
  return own.length > 5 ? { ...theme, series: own.slice(0, 8) } : theme
}
