// Brand logos of a design system: the admin MARKS any of the uploaded assets as a logo, each with a variant.
// The importer's guess (logoDataUrl / logoLightDataUrl) is only the initial suggestion and the fallback for a
// template nobody curated. Pure, shared by the server (prompt, persistence) and the client (resolver, settings).
import { luminance } from './deckTheme.ts'

/** color = full-colour lockup, light = white/light lockup (for dark slides), dark = black/dark lockup (for light slides). */
export const LOGO_VARIANTS = ['color', 'light', 'dark'] as const
export type LogoVariant = (typeof LOGO_VARIANTS)[number]

export const MAX_LOGO_MARKS = 12
export const MAX_LOGO_LABEL = 60

export interface LogoMark {
  /** Stable id the slide HTML can reference: `logo:<assetId>` (or legacy `logo` / `logo-light`). */
  id: string
  assetId?: string
  variant: LogoVariant
  label: string
  dataUrl: string
}

export interface LogoMarkInput {
  assetId: string
  variant: LogoVariant
  label: string
}

interface LogoSource {
  logoMarks?: LogoMark[] | null
  logoDataUrl?: string | null
  logoLightDataUrl?: string | null
}

/**
 * The logos in force for a template. `logoMarks` (even an empty list) is the admin's decision; only when it was
 * never set (null/undefined) do the importer's guessed fields stand in, so old templates keep rendering.
 */
export function effectiveLogoMarks(t: LogoSource | null | undefined): LogoMark[] {
  if (!t) return []
  if (Array.isArray(t.logoMarks)) return t.logoMarks
  const light = t.logoDataUrl || ''
  const color = t.logoLightDataUrl || ''
  const out: LogoMark[] = []
  if (light && color && light === color) return [{ id: 'logo', variant: 'color', label: '', dataUrl: light }]
  if (light) out.push({ id: 'logo', variant: 'light', label: '', dataUrl: light })
  if (color) out.push({ id: 'logo-light', variant: 'color', label: '', dataUrl: color })
  return out
}

/** Which variant to try first on a dark / light slide; the rest follow as a fallback (a logo beats no logo). */
const ORDER_ON_DARK: LogoVariant[] = ['light', 'color', 'dark']
const ORDER_ON_LIGHT: LogoVariant[] = ['color', 'dark', 'light']

/** The mark that contrasts with the slide background. Unknown background behaves as dark (the legacy default). */
export function pickLogoMark(marks: LogoMark[] | null | undefined, bgHex?: string | null): LogoMark | null {
  if (!marks?.length) return null
  const bgIsDark = bgHex ? luminance(bgHex.startsWith('#') ? bgHex : `#${bgHex}`) < 0.55 : true
  for (const v of bgIsDark ? ORDER_ON_DARK : ORDER_ON_LIGHT) {
    const hit = marks.find((m) => m.variant === v)
    if (hit) return hit
  }
  return marks[0] ?? null
}

/** Keeps the legacy columns consistent with the marks so every old reader (inspector, theme, export) still works. */
export function legacyLogosFromMarks(marks: LogoMark[] | null | undefined): { logoDataUrl: string; logoLightDataUrl: string } {
  const by = (v: LogoVariant) => marks?.find((m) => m.variant === v)?.dataUrl || ''
  const light = by('light') || by('color') || by('dark')
  const color = by('color') || by('dark') || by('light')
  return { logoDataUrl: light, logoLightDataUrl: color }
}

/** Validates client input; null when anything is off. One entry per asset (the last variant wins). */
export function sanitizeLogoMarkInput(raw: unknown): LogoMarkInput[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_LOGO_MARKS) return null
  const byAsset = new Map<string, LogoMarkInput>()
  for (const r of raw as Array<Record<string, unknown> | null>) {
    const assetId = typeof r?.assetId === 'string' ? r.assetId.trim() : typeof r?.assetId === 'number' ? String(r.assetId) : ''
    const variant = r?.variant as LogoVariant
    const label = r?.label == null ? '' : typeof r.label === 'string' ? r.label.replace(/[\r\n\t]+/g, ' ').trim() : null
    if (!assetId || assetId.length > 200 || !LOGO_VARIANTS.includes(variant) || label === null || label.length > MAX_LOGO_LABEL) return null
    byAsset.delete(assetId)
    byAsset.set(assetId, { assetId, variant, label })
  }
  return [...byAsset.values()]
}
