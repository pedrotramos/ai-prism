// Types of the deterministic slide fit (design-deck-generation §5.2). Pure types: safe to import anywhere.
export interface FitOptions {
  /** scale lattice, descending, first must be 1; default [1, .94, .88, .82, .76, .70, .64] */
  scales?: number[]
  /** absolute floors in stage px: text never goes below min(own size, floor) */
  minBodyPx?: number // default 18 (≈14pt on a 13.33in slide; Anthropic pptx skill body floor)
  minTextPx?: number // default 13 (≈10pt caption floor)
  /** the DS's smallest text (`dsBaselineOf(template).floorPx`, already capped at 13): flow text the model wrote below min(minTextPx, dsFloorPx) is raised to it before the shrink search (D-T2); default: no DS floor, so minTextPx */
  dsFloorPx?: number
  /** extra slack on the stage box when the DS ships no font files, px per side; default 0, 24 when fontAssets is empty */
  slackPx?: number
  /** which findings the fit tries to clear */
  targets?: Array<'text_overflow' | 'out_of_bounds' | 'text_overlap'> // default all three
}

/** The only CSS properties the fit ever writes (px values the engine computed). */
export type FitStyleProp = 'font-size' | 'line-height' | 'row-gap' | 'column-gap' | 'padding-top' | 'padding-bottom' | 'margin-top' | 'margin-bottom'
/** The only attributes the fit ever writes: the chart box (F13's `sizeOf` reads them; the figure is redrawn at that size, never scaled). */
export type FitAttr = 'data-h' | 'data-w'

export interface FitPatchEntry {
  pf: string
  style: Partial<Record<FitStyleProp, string>>
  /** chart figures only: the box the resolver draws the chart in */
  attrs?: Partial<Record<FitAttr, string>>
}

export interface FitResult {
  /** chosen lattice value (1 = no text scaling) */
  scale: number
  outcome: 'clean' | 'fitted' | 'over_capacity'
  /** measurements taken (≤ scales.length) */
  steps: number
  /** geometric score at scale 1, untouched (Σ error×10 + warn) */
  before: number
  /** geometric score at the chosen scale */
  after: number
  /** empty when nothing was changed */
  patch: FitPatchEntry[]
}

/** What the in-page `fitSlide` returns for one call. */
export interface FitProbe {
  entries: FitPatchEntry[]
  /** flow text past the slack box (only counted when slackPx > 0) */
  slackHits: number
  /** chart figures found in the flow (capture) / figures the apply resized (apply) */
  charts: number
}
