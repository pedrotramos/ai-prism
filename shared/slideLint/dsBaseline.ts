// The design system's own baseline for the slide checker (design-deck-generation §14.2 D-T1).
// A DS may declare text smaller than the engine's 13 px floor and colour pairs under WCAG AA; the checker
// must not treat what the brand itself does as a defect the engine has to fix. Pure and DOM-free, generic:
// it reads only the template's tokens and its derived stylesheet, never a brand name.

export interface DsBaseline {
  /** min(13, the smallest px `font-size` the DS stylesheet declares at or above 9). A smaller text is the model's, not the DS's. */
  floorPx: number
  /** The palette and brand tokens as lowercase `#rrggbb`, plus pure white and black: the ink and paper every brand sets its own colours on without declaring them. */
  colors: string[]
}

/** The slice of a DS template the baseline reads. */
export interface DsBaselineTemplate {
  dsCss?: string | null
  palette?: Array<{ varName?: string; value?: unknown }> | null
  primaryColor?: string | null
  secondaryColor?: string | null
  accentColor?: string | null
  backgroundColor?: string | null
}

const ENGINE_FLOOR_PX = 13
/** Sizes under this are icons, hairlines or decoration, not text the DS means to be read. */
const MIN_DECLARED_PX = 9

/** `#rgb`, `#rrggbb` (alpha dropped only when opaque) or `rgb()/rgba()` with full opacity → `#rrggbb`; anything else → null. */
export function normalizeColor(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim().toLowerCase()
  let m = /^#([0-9a-f]{3})$/.exec(s)
  if (m) return `#${m[1]!.split('').map((c) => c + c).join('')}`
  m = /^#([0-9a-f]{6})(ff)?$/.exec(s)
  if (m) return `#${m[1]}`
  m = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*(?:[,/]\s*([\d.]+%?)\s*)?\)$/.exec(s)
  if (m) {
    const a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4])
    if (a !== 1) return null
    const ch = [m[1], m[2], m[3]].map(Number)
    if (ch.some((n) => n > 255)) return null
    return `#${ch.map((n) => n.toString(16).padStart(2, '0')).join('')}`
  }
  return null
}

/** Every px size the stylesheet declares through `font-size` or the `font` shorthand, comments stripped. */
function declaredPx(css: string): number[] {
  const out: number[] = []
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const m of clean.matchAll(/(?:^|[;{\s])font-size\s*:\s*([\d.]+)px\b/gi)) out.push(parseFloat(m[1]!))
  // `font: [style] [weight] 12px/1.4 family`: the size is the first length before the family
  for (const m of clean.matchAll(/(?:^|[;{\s])font\s*:\s*(?:[a-z0-9-]+\s+){0,3}([\d.]+)px\b/gi)) out.push(parseFloat(m[1]!))
  return out.filter((n) => Number.isFinite(n))
}

export function dsBaselineOf(template?: DsBaselineTemplate | null): DsBaseline {
  const sizes = declaredPx(typeof template?.dsCss === 'string' ? template.dsCss : '').filter((n) => n >= MIN_DECLARED_PX)
  const floorPx = sizes.length ? Math.min(ENGINE_FLOOR_PX, ...sizes) : ENGINE_FLOOR_PX
  const raw: unknown[] = [
    ...(template?.palette || []).map((p) => p?.value),
    template?.primaryColor, template?.secondaryColor, template?.accentColor, template?.backgroundColor,
  ]
  const colors = [...new Set([...raw.map(normalizeColor).filter((c): c is string => !!c), '#ffffff', '#000000'])]
  return { floorPx, colors }
}
