// Citation marks in the chat (design-citations §4 Q1, Q3, Q4). Pure rules plus a remark plugin; the React
// pieces live in SourcePopover.tsx and SourceStrip.tsx.
//
// The text the reader sees carries two families of markers, both read by shared/citations.scanMarks:
//   live (streaming)        [[S1]] [[S1,S3]] [[?u1|0,2 p.p.]]    ids of this turn's source registry
//   persisted (canonical)   {{cite:1,3}} {{unc:u1|0,2 p.p.}}     display numbers, written by the server only
// A chip renders only for a source the message really has (the registry arrives over SSE, the persisted
// `sources` after a reload): an unknown id renders nothing, so the model's text can never invent a source.
// While a turn streams, an unclosed tail such as `[[S1` is held back, so raw marker syntax never flashes.
import { createContext } from 'react'
import { UNC_VALUE_MAX, codeRanges, scanMarks } from '../../../../shared/citations.ts'

export type SourceKind =
  | 'uc-table'
  | 'uc-view'
  | 'uc-metric-view'
  | 'genie'
  | 'genie-agent'
  | 'genie-thread'
  | 'knowledge'
  | 'document'
  | 'index'
  | 'web'
  | 'file'
  | 'uc-function'
  | 'mcp'

/** One entry of the turn's source registry as the client reads it (server MessageSource). */
export interface ClientSource {
  id: string
  n: number | null
  kind: SourceKind
  title: string
  via?: string
  fullName?: string
  page?: string
  url?: string
  host?: string
  publishedAt?: string
  rows?: number
  /** knowledge only: how many Genie knowledge snippets the answer used (integer 1..99) */
  count?: number
  explorerUrl?: string
  toolCallId?: string | null
}

export type UncConfidence = 'low' | 'medium'

/** One item of an `uncertainty` block, validated by the server and re-checked here. */
export interface UncItem {
  id: string
  label: string
  reason: string
  confidence: UncConfidence
  reviewBy?: string
  sources?: Array<number | string>
}

export interface CitationCtx {
  sources: ClientSource[]
  /** live display numbers (source id → n) by first citation, for sources the server has not numbered yet */
  numbers: Map<string, number>
  unc: Map<string, UncItem>
}

/** null outside a chat message: marks then render as the text the model wrote. */
export const CitationsContext = createContext<CitationCtx | null>(null)

export type MarkPart = string | { kind: 'cite'; ids: string[]; raw: string } | { kind: 'unc'; id: string; value: string; raw: string }

/** Text split into prose and well-formed marks (outside code), in order. */
export function splitMarks(text: string): MarkPart[] {
  const marks = scanMarks(text)
  if (!marks.length) return text ? [text] : []
  const out: MarkPart[] = []
  let at = 0
  for (const m of marks) {
    if (m.start < at) continue
    if (m.start > at) out.push(text.slice(at, m.start))
    const raw = text.slice(m.start, m.end)
    out.push(m.kind === 'cite' ? { kind: 'cite', ids: m.ids, raw } : { kind: 'unc', id: m.id, value: m.value, raw })
    at = m.end
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}

// The hold-back follows the grammar of shared/citations (no fixed length): a tail is held while it is still a
// prefix of a marker the parser would accept, however long (any number of ids, a value up to UNC_VALUE_MAX).
// Anything that cannot become a marker (prose after `[[`) is shown at once.
// ids are joined by commas, as in CITE_RE: `[[S1S1` can never become a mark, so it is shown, not held
const LIVE_CITE_TAIL = /^\[\[[ \t]*(?:(?:[Ss]\d+[ \t]*,[ \t]*)*(?:[Ss]\d*|[Ss]\d+[ \t]*\]?)?)$/
const LIVE_UNC_TAIL = new RegExp(`^\\[\\[\\?(?:u\\d{0,2}(?:\\|[^\\]|\\n\`*_~<>\\\\]{0,${UNC_VALUE_MAX}}\\]?)?)?$`)
const CANON_CITE_TAIL = /^\{\{(?:c(?:i(?:t(?:e(?::[\d,]*)?)?)?)?)?\}?$/
const CANON_UNC_TAIL = new RegExp(`^\\{\\{(?:u(?:n(?:c(?::(?:u\\d{0,2}(?:\\|[^}|\\n]{0,${UNC_VALUE_MAX}}\\}?)?)?)?)?)?)?\\}?$`)

const isMarkerPrefix = (tail: string): boolean =>
  tail.startsWith('[') ? LIVE_CITE_TAIL.test(tail) || LIVE_UNC_TAIL.test(tail) : CANON_CITE_TAIL.test(tail) || CANON_UNC_TAIL.test(tail)

/**
 * While streaming: drops an unclosed marker at the end of the text (`[`, `[[S1`, `[[?u1|0,2`, `{{cite:1,`),
 * so the reader never sees raw syntax. A tail inside open code is code and stays.
 */
export function holdBackPartialMark(text: string): string {
  if (!text || (!text.endsWith('[') && !text.endsWith('{') && !text.includes('[[') && !text.includes('{{'))) return text
  let start = -1
  const live = text.lastIndexOf('[[')
  if (live !== -1 && isMarkerPrefix(text.slice(live))) start = live
  else if ((text.endsWith('[') && !text.endsWith('[[')) || (text.endsWith('{') && !text.endsWith('{{'))) start = text.length - 1
  if (start < 0) {
    const canon = text.lastIndexOf('{{')
    if (canon !== -1 && isMarkerPrefix(text.slice(canon))) start = canon
  }
  if (start < 0) return text
  if (codeRanges(text).some(([a, b]) => start >= a && start < b)) return text
  return text.slice(0, start)
}

const SOURCE_ID = /^S\d{1,3}$/
const NUMBER = /^\d{1,3}$/

/** Display numbers for the sources the text cites, in order of first citation (live: the server has not numbered yet). */
export function liveNumbers(text: string, sources: ClientSource[]): Map<string, number> {
  const out = new Map<string, number>()
  if (!text.includes('[[')) return out
  const known = new Set(sources.map((s) => s.id))
  for (const m of scanMarks(text)) {
    if (m.kind !== 'cite') continue
    for (const id of m.ids) if (SOURCE_ID.test(id) && known.has(id) && !out.has(id)) out.set(id, out.size + 1)
  }
  return out
}

/** The registry sources a marker's ids stand for: live ids by id, canonical numbers by n; unknown ids are dropped. */
export function resolveCite(ids: string[], ctx: CitationCtx): ClientSource[] {
  const out: ClientSource[] = []
  for (const raw of ids) {
    const id = raw.trim().toUpperCase()
    const s = SOURCE_ID.test(id) ? ctx.sources.find((x) => x.id === id) : NUMBER.test(id) ? ctx.sources.find((x) => x.n === Number(id)) : undefined
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/** The number a chip shows: the server's, else the live first-citation order. */
export const sourceNumber = (s: ClientSource, ctx: CitationCtx): number | null => s.n ?? ctx.numbers.get(s.id) ?? null

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/

/** Valid items of every `uncertainty` block, by id. An item with no label or reason, or a `high` confidence, is not shown. */
export function uncItemsFromBlocks(blocks: unknown): Map<string, UncItem> {
  const out = new Map<string, UncItem>()
  if (!Array.isArray(blocks)) return out
  for (const b of blocks) {
    const items = (b as { type?: string; items?: unknown })?.type === 'uncertainty' ? (b as { items?: unknown }).items : null
    if (!Array.isArray(items)) continue
    for (const raw of items) {
      const it = raw as Partial<UncItem> | null
      if (!it || typeof it.id !== 'string' || !/^u\d{1,2}$/.test(it.id) || out.has(it.id)) continue
      if (typeof it.label !== 'string' || !it.label.trim() || typeof it.reason !== 'string' || !it.reason.trim()) continue
      if (it.confidence !== 'low' && it.confidence !== 'medium') continue
      out.set(it.id, {
        id: it.id,
        label: it.label,
        reason: it.reason,
        confidence: it.confidence,
        reviewBy: typeof it.reviewBy === 'string' && ISO_DAY.test(it.reviewBy) ? it.reviewBy : undefined,
        sources: Array.isArray(it.sources) ? it.sources.filter((s) => typeof s === 'number' || typeof s === 'string') : undefined,
      })
    }
  }
  return out
}

export type KindIcon = 'database' | 'view' | 'metric' | 'genie' | 'agent' | 'thread' | 'knowledge' | 'document' | 'web' | 'function' | 'mcp' | 'unknown'

// label keys and icon family per kind. Rows older than the kind list (and kinds a newer server may add) fall to
// the neutral entry: never the "external tool" label, which would state something false.
const KIND_META: Record<string, { key: string; icon: KindIcon }> = {
  'uc-table': { key: 'sourceKind.%', icon: 'database' },
  genie: { key: 'sourceKind.%', icon: 'database' },
  document: { key: 'sourceKind.%', icon: 'document' },
  index: { key: 'sourceKind.%', icon: 'database' },
  web: { key: 'sourceKind.%', icon: 'web' },
  file: { key: 'sourceKind.%', icon: 'document' },
  'uc-function': { key: 'sourceKind.%', icon: 'function' },
  mcp: { key: 'sourceKind.%', icon: 'mcp' },
  'uc-view': { key: 'source.kind.%', icon: 'view' },
  'uc-metric-view': { key: 'source.kind.%', icon: 'metric' },
  'genie-agent': { key: 'source.kind.%', icon: 'agent' },
  'genie-thread': { key: 'source.kind.%', icon: 'thread' },
  knowledge: { key: 'source.kind.%', icon: 'knowledge' },
}
const KIND_SUFFIX: Record<string, string> = {
  'uc-table': 'ucTable',
  'uc-view': 'ucView',
  'uc-metric-view': 'ucMetricView',
  'genie-agent': 'genieAgent',
  'genie-thread': 'genieThread',
  'uc-function': 'ucFunction',
}

/** Locale keys (full and short) and icon family of a kind; an unknown kind gets the neutral entry. */
export function kindMeta(kind: string): { full: string; short: string; icon: KindIcon } {
  const m = typeof kind === 'string' && Object.hasOwn(KIND_META, kind) ? KIND_META[kind] : null
  if (!m) return { full: 'message.source.kind.unknown', short: 'message.source.kind.unknownShort', icon: 'unknown' }
  const suffix = KIND_SUFFIX[kind] ?? kind
  if (m.key.startsWith('sourceKind.')) return { full: `message.sourceKind.${suffix}`, short: `message.sourceKindShort.${suffix}`, icon: m.icon }
  return { full: `message.source.kind.${suffix}`, short: `message.source.kind.${suffix}Short`, icon: m.icon }
}

/** The knowledge count the card shows: an integer 1..99, knowledge only; anything else is not shown. */
export function sourceCount(s: ClientSource): number | null {
  const c = s.count
  return s.kind === 'knowledge' && typeof c === 'number' && Number.isInteger(c) && c >= 1 && c <= 99 ? c : null
}

const WORKSPACE_KINDS = new Set<string>(['uc-view', 'uc-metric-view', 'genie-agent', 'genie-thread'])

/** The outbound links of a source, with their label key. The new Databricks kinds say "Open in Databricks", and only with a safe link. */
export function sourceLinks(s: ClientSource): Array<{ href: string; labelKey: string }> {
  const out: Array<{ href: string; labelKey: string }> = []
  const explorer = safeHttpUrl(s.explorerUrl)
  const page = safeHttpUrl(s.url)
  if (WORKSPACE_KINDS.has(s.kind)) {
    // the contract of these kinds is https only (the server already filters; the UI does not trust it)
    const href = [page, explorer].find((u) => u?.startsWith('https:')) ?? null
    if (href) out.push({ href, labelKey: 'message.source.openDatabricks' })
    return out
  }
  if (explorer) out.push({ href: explorer, labelKey: 'message.source.openExplorer' })
  if (page) out.push({ href: page, labelKey: 'message.source.openPage' })
  return out
}

/** http(s) URLs only: a source link is never javascript:, data: or a relative path. */
export function safeHttpUrl(u: unknown): string | null {
  if (typeof u !== 'string' || !u) return null
  try {
    const p = new URL(u)
    return p.protocol === 'https:' || p.protocol === 'http:' ? p.href : null
  } catch {
    return null
  }
}

/** What the reader sees as text, with each chip as ⟨n⟩. The same walk the renderer does; used by the tests. */
export function visibleText(text: string, ctx: CitationCtx, streaming: boolean): string {
  let out = ''
  for (const p of splitMarks(streaming ? holdBackPartialMark(text) : text)) {
    if (typeof p === 'string') out += p
    else if (p.kind === 'unc') out += p.value
    else
      for (const s of resolveCite(p.ids, ctx)) {
        const n = sourceNumber(s, ctx)
        if (n != null) out += `⟨${n}⟩`
      }
  }
  return out
}

// ---- remark plugin ----
// Replaces marks inside mdast `text` nodes with a node react-markdown turns into <cite-mark> / <unc-mark>.
// Code and inline code are other node types, so they are never touched. The plugin has no state: the
// element reads the message's sources from CitationsContext, so the plugin list stays a module constant.
interface MdNode {
  type: string
  value?: string
  children?: MdNode[]
  data?: { hName: string; hProperties: Record<string, string> }
}

function transform(node: MdNode): void {
  const kids = node.children
  if (!kids) return
  const next: MdNode[] = []
  let changed = false
  for (const child of kids) {
    if (child.type === 'text' && typeof child.value === 'string' && (child.value.includes('[[') || child.value.includes('{{'))) {
      const parts = splitMarks(child.value)
      if (parts.some((p) => typeof p !== 'string')) {
        changed = true
        for (const p of parts) {
          if (typeof p === 'string') next.push({ type: 'text', value: p })
          else if (p.kind === 'cite') next.push({ type: 'citeMark', children: [], data: { hName: 'cite-mark', hProperties: { dataIds: p.ids.join(','), dataRaw: p.raw } } })
          else next.push({ type: 'uncMark', children: [], data: { hName: 'unc-mark', hProperties: { dataId: p.id, dataValue: p.value, dataRaw: p.raw } } })
        }
        continue
      }
    }
    transform(child)
    next.push(child)
  }
  if (changed) node.children = next
}

export function remarkCitationMarks() {
  return (tree: MdNode) => transform(tree)
}
