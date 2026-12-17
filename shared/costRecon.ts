// cost-reconcile: ONE rounding rule for every cost figure in the UI, so what is displayed adds up.
//
//   The rule (the same in the sidebar, the dialog, the header chip and the footers):
//   1. A table of figures (a month's buckets, a chat's answers and overhead) is shown at ONE precision: 2 decimals,
//      raised to 3 or 4 only when a nonzero line would otherwise read as $0.00. A column of "<$0.01" never appears.
//   2. The total is the true total (summed exactly in micro-dollars) rounded once.
//   3. The lines are apportioned to that total by LARGEST REMAINDER: floor every line at the precision, then give the
//      leftover units to the lines with the biggest remainders. Adding the displayed lines gives the displayed total,
//      and no line is off by more than one unit. Children (the parts of "Overhead") are apportioned to their parent's
//      displayed amount the same way.
//   4. The exact amount (micro-dollar precision) is kept for the tooltip.
//
// Money here is NUMERIC(14,6) in the ledger: everything is converted to integer micro-dollars first, so no float noise.

export interface ReconPart {
  key: string
  usd: number
  /** the item has calls with no price: its amount is not "free", it is unknown (the UI says so instead of showing $0.00) */
  unpriced?: boolean
  children?: ReconPart[]
}

export interface ReconRow {
  key: string
  usd: number
  /** the displayed amount in units of 10^-decimals dollars */
  units: number
  text: string
  /** micro-dollar precision, for the tooltip */
  exact: string
  unpriced: boolean
  children: ReconRow[]
}

export interface Recon {
  decimals: 2 | 3 | 4
  /** one displayed unit, in micro-dollars */
  unitMicros: number
  totalUnits: number
  total: { usd: number; text: string; exact: string }
  rows: ReconRow[]
}

const micros = (usd: number) => (Number.isFinite(usd) && usd > 0 ? Math.round(usd * 1e6) : 0)

/** '$0.0551' (at least 4 decimals, at most 6, trailing zeros trimmed down to 4); '$0.00' for zero. For tooltips. */
export function fmtExactUsd(usd: number): string {
  if (!(usd > 0)) return '$0.00'
  const s = (micros(usd) / 1e6).toFixed(6)
  return '$' + s.replace(/0{1,2}$/, '')
}

const unitsText = (units: number, decimals: number) => '$' + (units / 10 ** decimals).toFixed(decimals)

function leaves(parts: ReconPart[]): ReconPart[] {
  return parts.flatMap((p) => (p.children?.length ? leaves(p.children) : [p]))
}

export function pickDecimals(parts: ReconPart[]): 2 | 3 | 4 {
  const nz = leaves(parts)
    .map((p) => micros(p.usd))
    .filter((m) => m > 0)
  for (const d of [2, 3] as const) if (nz.every((m) => m >= 10 ** (6 - d))) return d
  return nz.length ? 4 : 2
}

/** Largest-remainder split of `target` units over the given micro-dollar amounts (floor, then the leftovers by remainder). */
function apportion(ms: number[], unitMicros: number, target: number): number[] {
  const out = ms.map((m) => Math.floor(m / unitMicros))
  const rem = ms.map((m, i) => ({ i, r: m % unitMicros }))
  let left = target - out.reduce((a, b) => a + b, 0)
  // largest remainder first; ties go to the earlier line so the result is stable
  rem.sort((a, b) => b.r - a.r || a.i - b.i)
  for (let k = 0; left > 0 && rem.length; k++, left--) out[rem[k % rem.length]!.i]!++
  // children that sum to more than their parent's displayed amount (they should not): take the units back, smallest remainder first
  for (let guard = out.reduce((x, y) => x + y, 0); left < 0 && guard > 0; guard--) {
    for (let k = rem.length - 1; k >= 0 && left < 0; k--) {
      const i = rem[k]!.i
      if (out[i]! > 0) (out[i]!--, left++)
    }
  }
  return out
}

function rowsOf(parts: ReconPart[], units: number[], decimals: number, unitMicros: number): ReconRow[] {
  return parts.map((p, i) => {
    const u = units[i]!
    const nonzero = micros(p.usd) > 0
    const kids = p.children?.length ? p.children : []
    const kidUnits = kids.length ? apportion(kids.map((c) => micros(c.usd)), unitMicros, u) : []
    return {
      key: p.key,
      usd: p.usd,
      units: u,
      // a nonzero amount below the table's finest unit (under $0.0001) is said so, never shown as zero
      text: u === 0 && nonzero ? '<' + unitsText(1, decimals) : unitsText(u, decimals),
      exact: fmtExactUsd(p.usd),
      unpriced: !!p.unpriced,
      children: rowsOf(kids, kidUnits, decimals, unitMicros),
    }
  })
}

/**
 * `opts.decimals` pins the precision: the sidebar's total and the dialog's must read the same, and the dialog may
 * hold a line (this chat) finer than the chat-independent set the server picked the precision from. A pinned table
 * shows a nonzero line under one unit as "<$0.001", never as zero; the lines still add up.
 */
export function reconcileCosts(parts: ReconPart[], opts: { decimals?: 2 | 3 | 4 } = {}): Recon {
  const decimals = opts.decimals ?? pickDecimals(parts)
  const unitMicros = 10 ** (6 - decimals)
  const ms = parts.map((p) => micros(p.usd))
  const totalMicros = ms.reduce((a, b) => a + b, 0)
  const totalUnits = Math.round(totalMicros / unitMicros)
  const units = apportion(ms, unitMicros, totalUnits)
  const usd = totalMicros / 1e6
  return {
    decimals,
    unitMicros,
    totalUnits,
    total: { usd, text: unitsText(totalUnits, decimals), exact: fmtExactUsd(usd) },
    rows: rowsOf(parts, units, decimals, unitMicros),
  }
}

/** @deprecated the app no longer formats footers one by one (see reconcileFooters); kept only for QA's r1 test file. One standalone amount: 2 decimals from $0.10, 3 from $0.001, 4 below; zero reads $0.00. */
export function fmtUsdSolo(usd: number): string {
  const m = micros(usd)
  if (m === 0) return '$0.00'
  if (m >= 100_000) return unitsText(Math.round(m / 10_000), 2)
  if (m >= 1_000) return unitsText(Math.round(m / 1_000), 3)
  const u = Math.round(m / 100)
  return u === 0 ? '<$0.0001' : unitsText(u, 4)
}

// ---- the two tables of the cost dialog, as parts --------------------------------------------------------------------

export interface BucketLike {
  key: string
  usd: number
  calls?: number
  chats?: number
}

/**
 * The precision of the month dialog's table: from EVERY displayed bucket (this chat and the other chats are separate lines), so no
 * nonzero line reads as zero and the displayed lines add up to the displayed total. Only the dialog uses it: the sidebar is always
 * 2 decimals (fmtMonthTotal) and is the same value at its precision.
 */
export function monthDecimals(buckets: readonly BucketLike[] | null | undefined): 2 | 3 | 4 | undefined {
  if (!buckets?.length) return undefined
  return pickDecimals(buckets.map((b) => ({ key: b.key, usd: b.usd || 0 })))
}

/** What a chat's table is made of: Answers, then ONE Overhead line whose children are the other kinds (unknown ones as 'other'). */
export function sessionParts(
  byKind: Record<string, { usd: number; calls?: number; unpricedCalls?: number }> | null | undefined,
  knownKinds: readonly string[]
): ReconPart[] {
  const kinds = Object.entries(byKind || {})
  const answers = byKind?.chat
  const kids = new Map<string, { usd: number; unpriced: boolean }>()
  for (const [k, v] of kinds) {
    if (k === 'chat') continue
    const key = knownKinds.includes(k) ? k : 'other'
    const cur = kids.get(key) ?? { usd: 0, unpriced: false }
    cur.usd += v.usd || 0
    cur.unpriced ||= (v.unpricedCalls ?? 0) > 0
    kids.set(key, cur)
  }
  const order = [...knownKinds, 'other']
  const children = [...kids.entries()]
    .sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
    .map(([key, v]) => ({ key, usd: v.usd, unpriced: v.unpriced }))
  return [
    { key: 'answers', usd: answers?.usd || 0, unpriced: (answers?.unpricedCalls ?? 0) > 0 },
    { key: 'overhead', usd: children.reduce((a, c) => a + c.usd, 0), children },
  ]
}

/** The ledger kinds the dialog gives a label of its own, in the order the overhead lists them (anything else is "other"). */
export const COST_KINDS: readonly string[] = ['tweak', 'artifact', 'image', 'media', 'intent', 'title', 'embedding', 'asset_label', 'web_search', 'deck_review', 'scheduled']

/** The month figure as the sidebar prints it: always 2 decimals (the dialog's total is the same value at its own, possibly finer, precision). */
export function fmtMonthTotal(usd: number): string {
  const r = reconcileCosts([{ key: 'month', usd }], { decimals: 2 })
  return r.totalUnits === 0 && usd > 0 ? '<$0.01' : r.total.text // a nonzero month never reads as $0.00
}

/** The precision of a chat's table (Answers + Overhead and its parts): the footers of the chat use the same unit. */
export function chatDecimals(byKind: Record<string, { usd: number; unpricedCalls?: number }> | null | undefined): 2 | 3 | 4 {
  return reconcileCosts(sessionParts(byKind, COST_KINDS)).decimals
}

/** A chat's figure as the header chip prints it: the same string as the dialog's "Chat total". */
export function fmtSessionTotal(session: { usd: number; byKind?: Record<string, { usd: number; unpricedCalls?: number }> | null }): string {
  if (!session.byKind) return reconcileCosts([{ key: 'chat', usd: session.usd }]).total.text
  return reconcileCosts(sessionParts(session.byKind, COST_KINDS)).total.text
}

/**
 * The footers of ONE chat as one table: the visible footers are apportioned by largest remainder to the chat's precision (`decimals`:
 * the dialog's chat table, so footers and chip are the same unit), with what no footer carries (`outsideUsd`: studio edits, removed
 * answers) as a hidden line. Footers + that line = the chat total, so the displayed footers never add up to more than the chip and
 * each is within one unit of its exact amount. Without `decimals` the precision is the one the footers themselves need.
 */
export function reconcileFooters<Id extends string | number>(
  items: readonly { id: Id; usd: number }[],
  opts: { decimals?: 2 | 3 | 4; outsideUsd?: number } = {}
): Map<Id, string> {
  const outside = opts.outsideUsd && opts.outsideUsd > 0 ? [{ key: '\u0000outside', usd: opts.outsideUsd }] : []
  const parts = [...items.map((i) => ({ key: String(i.id), usd: i.usd })), ...outside]
  const recon = reconcileCosts(parts, { decimals: opts.decimals ?? pickDecimals(parts) })
  return new Map(items.map((i, k) => [i.id, recon.rows[k]!.text]))
}
