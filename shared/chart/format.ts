// Text and number helpers for the chart compilers. Every string the model authored goes through `plain` before it is drawn, and through
// `escapeHtml` before it is put in a tooltip. No model string ever reaches an ECharts formatter *template* (design-charts.md §R.5, Security): the
// formatters are functions, so a `{a}` or `<img>` in a label is only ever text.
import type { NumberFormat } from '../chartSpec.ts'
import { parseColor } from '../chartValue.ts'

// control characters and the bidi overrides that reorder text; tab and newline become a space
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g

/** Model text made safe to draw: controls out, whitespace collapsed, length capped (with an ellipsis). */
export function plain(s: unknown, max = 120): string {
  const t = String(s ?? '').replace(CONTROLS, '').replace(/[\t\n\r]+/g, ' ').replace(/ {2,}/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

const HTML_ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const escapeHtml = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => HTML_ESC[c] as string)

/** A colour only when it is a plain hex or rgb() value: never a var(), a url() or a script. */
export function safeColor(c: unknown): string | null {
  return typeof c === 'string' && /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%/]+\))$/i.test(c.trim()) && parseColor(c) ? c.trim() : null
}

const cache = new Map<string, Intl.NumberFormat>()
function intl(locale: string, opts: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = `${locale}|${JSON.stringify(opts)}`
  let f = cache.get(key)
  if (!f) {
    try {
      f = new Intl.NumberFormat(locale || 'en', opts)
    } catch {
      f = new Intl.NumberFormat('en', opts.style === 'currency' ? { ...opts, style: 'decimal', currency: undefined } : opts)
    }
    if (cache.size > 200) cache.clear()
    cache.set(key, f)
  }
  return f
}

/** A number formatter for a NumberFormat (Intl, in the chart's locale). A unit is appended as text; braces are dropped from it. */
export function numberFormatter(nf: NumberFormat | undefined, locale: string): (n: number) => string {
  const style = nf?.style ?? 'number'
  const d = nf?.decimals
  const opts: Intl.NumberFormatOptions = {}
  if (style === 'percent') opts.style = 'percent'
  else if (style === 'currency' && nf?.currency) {
    opts.style = 'currency'
    opts.currency = nf.currency
  } else if (style === 'compact') opts.notation = 'compact'
  if (d !== undefined) {
    opts.minimumFractionDigits = d
    opts.maximumFractionDigits = d
  } else if (style === 'number' || style === 'percent' || (style === 'currency' && !nf?.currency)) opts.maximumFractionDigits = style === 'percent' ? 1 : 2
  const f = intl(locale, opts)
  const unit = nf?.unit ? plain(nf.unit, 8).replace(/[{}]/g, '') : ''
  const sep = unit && !/^[%°]/.test(unit) ? ' ' : ''
  return (n: number) => (Number.isFinite(n) ? f.format(n) + (unit ? sep + unit : '') : '—')
}

export const finiteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** The last finite number in an ECharts datum value (a number, or an array such as [x, y]). */
export function lastNum(v: unknown): number | null {
  if (finiteNum(v)) return v
  if (Array.isArray(v)) for (let i = v.length - 1; i >= 0; i--) if (finiteNum(v[i])) return v[i] as number
  return null
}
