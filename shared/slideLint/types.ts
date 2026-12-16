// Types of the slide checker (design-slides §4.3). Pure types: safe to import anywhere.
export type LintRule = 'text_overflow' | 'out_of_bounds' | 'text_overlap' | 'misalignment' | 'spacing'
  | 'contrast' | 'font_fallback' | 'broken_asset' | 'unknown_token' | 'empty_slide' | 'text_too_small'

export interface Rect { x: number; y: number; w: number; h: number }

export interface LintFinding {
  rule: LintRule
  severity: 'error' | 'warn'
  /** nth-child path from the <section>, e.g. `section>div:nth-child(2)>p` */
  path: string
  /** At most 80 chars of the element's text. */
  text?: string
  box: Rect
  detail: Record<string, number | string>
}

export interface LintMetrics {
  textElements: number
  colorDecls: number
  tokenColorDecls: number
  rawColorDecls: number
  foreignFonts: number
  /** tokenColorDecls / colorDecls; 1 when there are no color declarations. */
  adherence: number
}

export interface LintReport {
  v: 1
  stage: { w: 1280; h: 720 }
  findings: LintFinding[]
  metrics: LintMetrics
  /** axe `incomplete` color-contrast nodes: undecidable by code, they go to vision. */
  contrastIncomplete: number
  /** Wall time inside the page. Tests assert `work`, not this. */
  ms: number
  /** Elements visited plus pairs compared: a deterministic cost measure. */
  work: number
  /** Text lines whose ink could not be measured and kept the conservative content-area geometry, by cause. */
  inkFallback: { budget: number; unavailable: number; mismatch: number }
}

export interface LintOptions {
  /** Font families the design system declares. Empty: the font rule is off. */
  dsFontFamilies: string[]
  /** Slack for the geometry rules, default 2 px. */
  tolerancePx?: number
  /** Run only these rules (and skip axe unless 'contrast' is listed). Absent: every rule. */
  only?: LintRule[]
  /** Floor for `text_too_small`, in stage px, for any text. Default 13 (about 10 pt). */
  minTextPx?: number
  /**
   * The design system's own baseline (`dsBaselineOf`, design-deck-generation §14.2 D-T1). With it, a `contrast` finding whose two colours are
   * both in `colors` at a ratio of 3 or more, and a `text_too_small` finding at 10 px or above whose size is one the DS declares (`sizes`, ±0.5 px), carry `detail.advisory: 'ds_native'`:
   * they are still reported (counted, never hidden) but are the brand's own. Absent: every finding is blocking, as before.
   */
  dsBaseline?: { floorPx: number; colors: string[]; sizes: number[] }
}

/** Σ error×10 + warn×1: lower is better (the review loop's acceptance rule). */
export function score(r: { findings: Array<{ severity: 'error' | 'warn' }> }): number {
  let s = 0
  for (const f of r.findings) s += f.severity === 'error' ? 10 : 1
  return s
}
