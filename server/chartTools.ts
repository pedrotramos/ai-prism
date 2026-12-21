// `update_chart` (design-charts §R.5, ADR-C12, CH4): the model restyles a chart it already made WITHOUT re-sending the data.
//
//   The input is a JSON Merge Patch (RFC 7396) over the stored spec's `format` (null deletes a key, an array replaces whole) and, optionally, a new `type`.
//   There is no data channel: a `data` key is refused (`unknown_key`) and the data of the result is the stored data, checked by its canonical signature.
//   The result is a NEW chart block with `derivedFrom` (the id it was made from), staged like every tool-made artifact (server/domains/artifacts/artifactPersist.ts), so the
//   three turn routes persist it through the one path they share. The old block stays in history. Nothing here chooses a type or a format: what the model
//   asks for is validated (renderable and safe, as at creation) and applied as written, or refused with the issue codes and, for a type, the types that fit.
//
//   Addressing: `c:<messageId>:<n>` (chat; server/chartIds.ts). The read is scoped by the session access predicate AND by the turn's own chat: another
//   user's message, another session of the same user, a deleted message, a chart that cannot be drawn and a malformed id are the SAME not-found.
//   Deck figures (`d:<deckId>:<slide>:<n>`, CH5): only that figure's `data-prism-chart` attribute is rewritten (applyDeckChartEdit); artifactTools stages the deck
//   as vN+1 through the update_deck machinery (the lease: 409 while the deck is being generated or reviewed). Sheet charts (`s:<spreadsheetId>:<sheet>:<n>`, CH7): the chart's `kind` and `format` are rewritten (applySheetChartEdit) and
//   the workbook is staged as vN+1 through the update_spreadsheet machinery; the data is the table's cells, which the tool never touches.
//
// Pure apart from the read, which is injected (the isolation suite runs the real SQL as the app role).
import { CHART_TYPES, type ChartFormat, type ChartSpec, type ChartType } from '../shared/chartSpec.ts'
import { chartDataSignature, compatibleTypes, validateChartSpec, type ChartIssue } from '../shared/chartSpecValidate.ts'
import { upgradeChartBlock } from '../shared/chartSpecUpgrade.ts'
import { findChartFigures, withChartAttr } from '../shared/deckChartPlaceholders.ts'
import { sheetChartSpec } from './chartOoxml.ts'
import { sessionAccessSql } from './ownerScopedWrites.ts'
import { withTx } from './db/pool.ts'
import type { DbClient, Ident } from './db/pool.ts'

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v)

/** The one refusal for every id that is not an editable chart of this chat (missing, foreign, other chat, deleted, malformed, not drawable). */
export const UPDATE_CHART_NOT_FOUND = 'chart not found'
export const MAX_KNOWN_CHARTS = 8

const CHAT_CHART_ID = /^c:(\d{1,19}):(\d{1,6})$/
const SESSION_ID = /^\d{1,19}$/
// row ids are BIGSERIAL: up to 9223372036854775807 (19 digits), and no further
const BIGINT_MAX = 9223372036854775807n
const inBigint = (digits: string): boolean => BigInt(digits) <= BIGINT_MAX
export const isChatChartId = (v: unknown): v is string => {
  const m = typeof v === 'string' ? CHAT_CHART_ID.exec(v) : null
  return !!m && inBigint(m[1] as string)
}

export interface KnownChart {
  id: string
  title: string
  type: ChartType
}

/** The spec of a stored chart block when it can be drawn and edited: a v2 spec, or a v1 block upgraded; never a stored table fallback. */
function editableSpec(block: unknown): ChartSpec | null {
  if (!isRec(block) || block.type !== 'chart' || block.fatal === true) return null
  const spec = isRec(block.spec) ? (block.spec as unknown as ChartSpec) : upgradeChartBlock(block)
  if (!spec || !isRec(spec) || !(CHART_TYPES as readonly string[]).includes(spec.type) || !isRec(spec.data)) return null
  return spec
}

const DECK_CHART_ID = /^d:(\d{1,19}):(\d{1,6}):(\d{1,3})$/
export const isDeckChartId = (v: unknown): v is string => {
  const m = typeof v === 'string' ? DECK_CHART_ID.exec(v) : null
  return !!m && inBigint(m[1] as string)
}
/** `d:<deckId>:<slide>:<n>` taken apart (slide and n are 0-based; n counts the chart figures of that slide). */
export function parseDeckChartId(id: unknown): { deckId: string; slide: number; n: number } | null {
  const m = isDeckChartId(id) ? DECK_CHART_ID.exec(id) : null
  return m ? { deckId: m[1] as string, slide: Number(m[2]), n: Number(m[3]) } : null
}

/** The stored spec of a deck figure (its attribute text) when it can be edited: a v2 object with a known type and data. */
function figureSpec(text: string | null): ChartSpec | null {
  if (!text) return null
  try {
    const spec = JSON.parse(text)
    return isRec(spec) && (CHART_TYPES as readonly string[]).includes(spec.type as string) && isRec(spec.data) && !('ref' in spec.data) ? (spec as unknown as ChartSpec) : null
  } catch {
    return null
  }
}

const SHEET_CHART_ID = /^s:(\d{1,19}):(\d{1,3}):(\d{1,3})$/
export const isSheetChartId = (v: unknown): v is string => {
  const m = typeof v === 'string' ? SHEET_CHART_ID.exec(v) : null
  return !!m && inBigint(m[1] as string)
}
/** `s:<spreadsheetId>:<sheet>:<n>` taken apart (sheet and n are 0-based; n counts the charts of that sheet). */
export function parseSheetChartId(id: unknown): { spreadsheetId: string; sheet: number; n: number } | null {
  const m = isSheetChartId(id) ? SHEET_CHART_ID.exec(id) : null
  return m ? { spreadsheetId: m[1] as string, sheet: Number(m[2]), n: Number(m[3]) } : null
}

/**
 * The spec of a sheet chart, over the cells of the table it is bound to: the type is the chart's `kind`, the format the chart's `format`. The data is read from
 * the table, so it is the workbook's own: it has no copy in the chart and no channel in the tool. Null when the binding does not fit its table.
 */
function sheetChartOf(sheet: Rec, chart: unknown): ChartSpec | null {
  if (!isRec(chart) || !Array.isArray(sheet.blocks) || typeof chart.tableBlock !== 'number') return null
  const table = sheet.blocks[chart.tableBlock]
  if (!isRec(table) || table.kind !== 'table') return null
  if (typeof chart.kind !== 'string' || !(CHART_TYPES as readonly string[]).includes(chart.kind)) return null
  return sheetChartSpec(table as { columns?: Array<{ header?: unknown }>; rows?: unknown[] }, chart as Parameters<typeof sheetChartSpec>[1])
}

/**
 * The charts of the history the tool can edit, newest first, at most 8: a hint for the tool description only (update_chart re-reads the row through the
 * owner-scoped read). A block with no `chartId` (not yet persisted) is not addressable and is left out.
 */
export function knownCharts(history: Array<{ blocks?: unknown }> = []): KnownChart[] {
  const out: KnownChart[] = []
  const seen = new Set<string>()
  const decks = new Set<string>() // a deck is listed once, from its newest block
  const sheets = new Set<string>() // so is a workbook
  const titleOf = (spec: ChartSpec): string => {
    const title = isRec(spec.format) && typeof spec.format.title === 'string' ? spec.format.title : ''
    return title.replace(/\s+/g, ' ').trim().slice(0, 80)
  }
  for (let i = (history || []).length - 1; i >= 0 && out.length < MAX_KNOWN_CHARTS; i--) {
    const blocks = history[i]?.blocks
    if (!Array.isArray(blocks)) continue
    for (let j = blocks.length - 1; j >= 0 && out.length < MAX_KNOWN_CHARTS; j--) {
      const b = blocks[j]
      if (isRec(b) && b.type === 'deck-html' && b.deckId != null && Array.isArray(b.slides)) {
        const deckId = String(b.deckId)
        if (!/^\d{1,19}$/.test(deckId) || !inBigint(deckId) || decks.has(deckId)) continue
        decks.add(deckId)
        for (const [si, slide] of b.slides.entries()) {
          const html = typeof slide === 'string' ? slide : isRec(slide) && typeof slide.html === 'string' ? slide.html : ''
          for (const [n, f] of findChartFigures(html).entries()) {
            if (out.length >= MAX_KNOWN_CHARTS) break
            const spec = figureSpec(f.spec)
            if (spec) out.push({ id: `d:${deckId}:${si}:${n}`, title: titleOf(spec), type: spec.type })
          }
        }
        continue
      }
      if (isRec(b) && b.type === 'spreadsheet' && b.spreadsheetId != null && Array.isArray(b.sheets)) {
        const sid = String(b.spreadsheetId)
        if (!/^\d{1,19}$/.test(sid) || !inBigint(sid) || sheets.has(sid)) continue
        sheets.add(sid)
        for (const [si, sheet] of b.sheets.entries()) {
          for (const [n, ch] of (isRec(sheet) && Array.isArray(sheet.charts) ? sheet.charts : []).entries()) {
            if (out.length >= MAX_KNOWN_CHARTS) break
            const spec = sheetChartOf(sheet as Rec, ch)
            if (spec) out.push({ id: `s:${sid}:${si}:${n}`, title: titleOf(spec) || (isRec(ch) && typeof ch.title === 'string' ? ch.title.replace(/\s+/g, ' ').trim().slice(0, 80) : ''), type: spec.type })
          }
        }
        continue
      }
      const id = isRec(b) ? b.chartId : undefined
      if (!isChatChartId(id) || seen.has(id)) continue
      const spec = editableSpec(b)
      if (!spec) continue
      seen.add(id)
      out.push({ id, title: titleOf(spec), type: spec.type })
    }
  }
  return out
}

// ---------------------------------------------------------------- the read

/**
 * The stored spec of chart `chartId` when it belongs to chat `sessionId` and the caller may read that chat, on an open transaction of the caller. Null for
 * everything else, without telling the cases apart. Never writes.
 */
export async function readChatChartTx(c: DbClient, email: Ident, sessionId: unknown, chartId: unknown): Promise<ChartSpec | null> {
  const m = isChatChartId(chartId) ? CHAT_CHART_ID.exec(chartId) : null
  const sid = typeof sessionId === 'string' || typeof sessionId === 'number' ? String(sessionId) : ''
  if (!email || !m || !SESSION_ID.test(sid) || !inBigint(sid)) return null
  const r = await c.query(
    `SELECT m.blocks FROM chat_messages m
     JOIN chat_sessions s ON s.id = m.session_id AND ${sessionAccessSql('s', '$3')}
     WHERE m.id = $1 AND m.session_id = $2`,
    [m[1], sid, email]
  )
  const blocks = r.rows[0]?.blocks
  if (!Array.isArray(blocks)) return null
  return editableSpec(blocks.find((b: unknown) => isRec(b) && b.type === 'chart' && b.chartId === chartId))
}

export function readChatChart(email: Ident, token: Ident, sessionId: unknown, chartId: unknown): Promise<ChartSpec | null> {
  return withTx(email, token, (c) => readChatChartTx(c, email, sessionId, chartId))
}

// ---------------------------------------------------------------- the patch

export type ChartEdit = { ok: true; spec: ChartSpec; issues: ChartIssue[] } | { ok: false; issues: ChartIssue[]; compatible_types?: ChartType[] }

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])
const SAFE_NAME = /^[A-Za-z_]{1,24}$/

/**
 * RFC 7396. A forbidden key is not applied; its path is pushed to `bad`. With `keepNulls` a null-valued key stays as a key with an undefined value: that is the
 * PROBE the validator reads for key names only (a deletion must not hide a key it would refuse: `data: null` is still a `data` key).
 */
function mergePatch(target: unknown, patch: unknown, path: string, bad: string[], keepNulls = false): unknown {
  if (!isRec(patch)) return patch
  const out: Rec = isRec(target) ? { ...target } : {}
  for (const k of Object.keys(patch)) {
    if (FORBIDDEN.has(k)) {
      bad.push(path)
      continue
    }
    const v = patch[k]
    if (v === null) {
      if (keepNulls) {
        out[k] = undefined
        bad.push(`${path}.${k}`) // the probe's `bad` is the paths of the kept nulls
      } else delete out[k]
    } else out[k] = mergePatch(out[k], v, `${path}.${k}`, bad, keepNulls)
  }
  return out
}

const refuse = (issues: ChartIssue[], extra: { compatible_types?: ChartType[] } = {}): ChartEdit => ({ ok: false, issues, ...extra })

/**
 * `stored` with the edit applied, or the refusal. `edit` is what the model sent minus `chart_id`: `type?`, `format?` (a merge patch). Anything else, `data`
 * above all, is `unknown_key`. An issue carries a code and a structural path, never a label or a value.
 */
export function applyChartEdit(stored: ChartSpec, edit: Rec): ChartEdit {
  try {
    const extra = Object.keys(edit).filter((k) => k !== 'type' && k !== 'format' && k !== 'chart_id')
    if (extra.length) return refuse(extra.map((k) => ({ code: 'unknown_key', path: SAFE_NAME.test(k) ? k : 'args' })))
    const hasType = edit.type !== undefined
    const hasFormat = edit.format !== undefined
    if (!hasType && !hasFormat) return refuse([{ code: 'shape_mismatch', path: 'format' }])
    if (hasFormat && !isRec(edit.format)) return refuse([{ code: 'shape_mismatch', path: 'format' }])
    let format: unknown = stored.format
    if (hasFormat) {
      const bad: string[] = []
      format = mergePatch(stored.format ?? {}, edit.format, 'format', bad)
      if (bad.length) return refuse(bad.map(() => ({ code: 'unknown_key', path: 'format' })))
      // the keys of the patch are judged BEFORE its deletions apply: the same merge with the nulls kept as keys, read for unknown_key only
      // (an undefined VALUE on a real key is reported at that key's own path, which is ignored: a key NAME the validator refuses is reported at its parent)
      const nulled: string[] = []
      const probe = mergePatch(stored.format ?? {}, edit.format, 'format', nulled, true)
      const keys = validateChartSpec({ v: 2, type: stored.type, data: stored.data, format: probe }, { locale: 'pt' }).issues.filter((i) => i.code === 'unknown_key' && !nulled.includes(i.path))
      if (keys.length) return refuse(keys)
    }
    const type = hasType ? edit.type : stored.type
    const v = validateChartSpec({ v: 2, type, data: stored.data, ...(isRec(format) && Object.keys(format).length ? { format } : {}) }, { locale: 'pt' })
    const typeFits = !hasType || (typeof type === 'string' && (CHART_TYPES as readonly string[]).includes(type))
    const unknownKey = v.issues.some((i) => i.code === 'unknown_key')
    if (v.fatal || !v.spec || unknownKey) {
      const misfit = hasType && typeFits && (v.fatal || v.issues.some((i) => i.code === 'shape_mismatch'))
      return refuse(v.issues, misfit ? { compatible_types: compatibleTypes(stored.data) } : {})
    }
    // the data is the stored data: the same canonical signature, whatever the type (a type is not part of the data)
    if (chartDataSignature({ ...v.spec, type: stored.type }) !== chartDataSignature(stored)) return refuse([{ code: 'shape_mismatch', path: 'data' }])
    return { ok: true, spec: v.spec, issues: v.issues }
  } catch {
    return refuse([{ code: 'shape_mismatch', path: '' }])
  }
}

export type DeckChartEdit = { ok: true; slides: string[]; spec: ChartSpec; issues: ChartIssue[] } | { ok: false; notFound?: true; issues: ChartIssue[]; compatible_types?: ChartType[] }

/**
 * `slides` with the figure `id` names restyled: only that figure's attribute is rewritten, nothing else in the deck changes (no slide is re-materialized).
 * The edit is judged exactly like a chat chart's (applyChartEdit). A slide or figure that is not there, or whose attribute is not an editable spec, is
 * `notFound` (the caller gives the one not-found).
 */
export function applyDeckChartEdit(slides: string[], id: string, edit: Rec): DeckChartEdit {
  const at = parseDeckChartId(id)
  const html = at ? slides[at.slide] : undefined
  if (!at || typeof html !== 'string') return { ok: false, notFound: true, issues: [] }
  const f = findChartFigures(html)[at.n]
  const stored = f ? figureSpec(f.spec) : null
  if (!f || !stored) return { ok: false, notFound: true, issues: [] }
  const r = applyChartEdit(stored, edit)
  if (!r.ok) return r
  const edited = html.slice(0, f.start) + withChartAttr(html.slice(f.start, f.openEnd), r.spec) + html.slice(f.openEnd)
  return { ok: true, slides: slides.map((s, i) => (i === at.slide ? edited : s)), spec: r.spec, issues: r.issues }
}

export type SheetChartEdit = { ok: true; sheets: Rec[]; spec: ChartSpec; issues: ChartIssue[] } | { ok: false; notFound?: true; issues: ChartIssue[]; compatible_types?: ChartType[] }

/**
 * `sheets` with the chart `id` names restyled: that chart's `kind` and `format` change and nothing else in the workbook does (the table, the other charts and the
 * other sheets are the same objects). The edit is judged exactly like a chat chart's (applyChartEdit) over the table's own data, so a data key is `unknown_key`
 * and a type that does not fit is refused with the types that do. A sheet or chart that is not there is `notFound` (the caller gives the one not-found).
 */
export function applySheetChartEdit(sheets: unknown[], id: string, edit: Rec): SheetChartEdit {
  const at = parseSheetChartId(id)
  const sheet = at ? sheets[at.sheet] : undefined
  const chart = isRec(sheet) && Array.isArray(sheet.charts) && at ? sheet.charts[at.n] : undefined
  const stored = isRec(sheet) ? sheetChartOf(sheet, chart) : null
  if (!at || !isRec(sheet) || !isRec(chart) || !stored) return { ok: false, notFound: true, issues: [] }
  // the stored format may carry the chart's own title as the fallback title (not a format key): the edit starts from the format the model set
  const r = applyChartEdit(stored, edit)
  if (!r.ok) return r
  const { format: _old, ...rest } = chart
  const next: Rec = { ...rest, kind: r.spec.type }
  if (r.spec.format && Object.keys(r.spec.format).length) next.format = r.spec.format
  const edited = { ...sheet, charts: (sheet.charts as unknown[]).map((c, i) => (i === at.n ? next : c)) }
  return { ok: true, sheets: sheets.map((s, i) => (i === at.sheet ? edited : s)) as Rec[], spec: r.spec, issues: r.issues }
}

// ---------------------------------------------------------------- the tool

export class ChartNotFound extends Error {
  declare status: number
  constructor() {
    super(UPDATE_CHART_NOT_FOUND)
    this.status = 404
  }
}

export interface UpdateChartCtx {
  email?: string
  token: Ident
  sessionId?: unknown
  readChart: (email: string, token: Ident, sessionId: unknown, chartId: string) => Promise<ChartSpec | null>
}

/** The block this call stages, and the text the model reads. A refusal throws (the turn loop records it as a tool error the model can read). */
export async function updateChart(args: Rec, ctx: UpdateChartCtx): Promise<{ block: Rec; summary: string }> {
  const id = args.chart_id
  if (!isChatChartId(id) || !ctx.email || ctx.sessionId == null) throw new ChartNotFound()
  const stored = await ctx.readChart(ctx.email, ctx.token, ctx.sessionId, id)
  if (!stored) throw new ChartNotFound()
  const { chart_id: _id, ...edit } = args
  const r = applyChartEdit(stored, edit)
  if (!r.ok) throw new Error(JSON.stringify({ ok: false, issues: r.issues, ...(r.compatible_types ? { compatible_types: r.compatible_types } : {}) }))
  return {
    block: { type: 'chart', v: 2, spec: r.spec, derivedFrom: id },
    summary: JSON.stringify({ ok: true, chart_id: id, ...(r.issues.length ? { issues: r.issues } : {}) }),
  }
}

export type { ChartFormat }
