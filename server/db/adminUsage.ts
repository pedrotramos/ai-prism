// Admin read of the usage ledger (N2, migration 0010) and the fixed-cost tool
// price book of the admin screen.
//
// toolUsageAggregate is the ONLY module that reads usage_ledger across users. Since 0046 (ADR-obs-2) it does so through the
// SECURITY DEFINER function aip_admin_ledger_rollup, never through a raw SELECT: the admin flag alone reads no foreign row
// (the old aipa_admin_read policy is gone). It returns AGGREGATES: counts and money per day, provider and user. Its one per-user
// result (topUsers) carries the e-mail as the grouping key for the route to hash; the route never returns it
// (server/domains/costs/routes/adminUsage.ts). Every other ledger query of the app keeps its own WHERE user_email.
//
// Days are UTC dates of created_at; `from` and `to` are inclusive ISO days.
import { withTx } from './pool.ts'
import type { Ident } from './pool.ts'
import { recordAdminAction } from '../audit.ts'

export const TOOL_USAGE_KINDS = Object.freeze(['web_search'])
export const TOP_USERS = 10

const DAY_MS = 86_400_000
const num = (v: unknown): number => (v == null ? 0 : Number(v))
// cost_usd is NUMERIC(14,6): six decimals are exact, so round the float sum back to them
const usd = (v: unknown): number => Math.round(num(v) * 1e6) / 1e6

/** [from 00:00:00Z, the day after `to` 00:00:00Z) as ISO instants. */
function bounds(from: string, to: string): [string, string] {
  const start = new Date(`${from}T00:00:00Z`)
  const end = new Date(new Date(`${to}T00:00:00Z`).getTime() + DAY_MS)
  return [start.toISOString(), end.toISOString()]
}

type RollupRow = { day: Date | string; user_email: string; model: string | null; calls: number; unpriced: number; cost_usd: unknown }
type Bucket = { calls: number; unpriced: number; cost: number }
const bucket = (): Bucket => ({ calls: 0, unpriced: 0, cost: 0 })
function add(b: Bucket, r: RollupRow): void {
  b.calls += num(r.calls)
  b.unpriced += num(r.unpriced)
  b.cost += num(r.cost_usd)
}
const dayKey = (d: Date | string): string => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10))

/**
 * One kind (an allowlisted string) over a period → { totals, byDay, byProvider, topUsers }.
 * Zeros and empty lists on an empty ledger. Reads through aip_admin_ledger_rollup (0046), the only admin read of
 * the ledger: it needs the admin flag and an identity, else it returns no rows.
 */
export async function toolUsageAggregate(adminEmail: Ident, adminToken: Ident, { kind, from, to }: { kind: string; from: string; to: string }) {
  if (!TOOL_USAGE_KINDS.includes(kind)) throw new Error('unsupported kind')
  const [start, end] = bounds(from, to)
  const rows = (await withTx(
    adminEmail,
    adminToken,
    async (c) => (await c.query(`SELECT day, user_email, model, calls, unpriced, cost_usd FROM aip_admin_ledger_rollup($1::timestamptz, $2::timestamptz, $3, NULL)`, [start, end, kind])).rows,
    { admin: true }
  )) as RollupRow[]
  const total = bucket()
  const days = new Map<string, Bucket>()
  const providers = new Map<string, Bucket>()
  const users = new Map<string, Bucket>()
  const into = (m: Map<string, Bucket>, k: string, r: RollupRow) => add(m.get(k) ?? m.set(k, bucket()).get(k)!, r)
  for (const r of rows) {
    add(total, r)
    into(days, dayKey(r.day), r)
    into(providers, r.model ?? '', r)
    into(users, r.user_email, r)
  }
  const byCallsThenCost = (a: [string, Bucket], b: [string, Bucket]) => b[1].calls - a[1].calls || b[1].cost - a[1].cost || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
  return {
    totals: { calls: total.calls, pricedCalls: total.calls - total.unpriced, unpricedCalls: total.unpriced, costUsd: usd(total.cost) },
    byDay: [...days].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([day, b]) => ({ day, calls: b.calls, unpricedCalls: b.unpriced, costUsd: usd(b.cost) })),
    byProvider: [...providers].sort(byCallsThenCost).map(([provider, b]) => ({ provider, calls: b.calls, unpricedCalls: b.unpriced, costUsd: usd(b.cost) })),
    topUsers: [...users].sort(byCallsThenCost).slice(0, TOP_USERS).map(([userEmail, b]) => ({ userEmail, calls: b.calls, costUsd: usd(b.cost) })),
  }
}

// ---- the fixed-cost tool price book ('tool:<kind>[:<provider>]' rows of model_catalog_overrides) ----

/** { 'tool:web_search': { priceIn }, … }: only the tool price rows that carry a price. */
export async function listToolPrices(userEmail: Ident, userToken: Ident): Promise<Record<string, { priceIn: number }>> {
  return withTx(userEmail, userToken, async (c) => {
    const r = await c.query(`SELECT endpoint_id, price_in FROM model_catalog_overrides WHERE endpoint_id LIKE 'tool:%' AND price_in IS NOT NULL`)
    return Object.fromEntries(r.rows.map((x) => [x.endpoint_id, { priceIn: Number(x.price_in) }]))
  })
}

/**
 * Sets (a number of USD per 1,000 calls) or clears (null) the price of `key`
 * ('web_search' or 'web_search:<provider>', already validated) and writes its
 * audit row in the same transaction. Only this row's price: a tool price row is
 * never a model, so nothing else on it exists to overwrite. A price change
 * affects future ledger rows only: cost_usd is fixed when a row is written.
 */
export async function setToolPrice(userEmail: Ident, userToken: Ident, key: string, per1kUsd: number | null | undefined, { admin = false }: { admin?: boolean } = {}): Promise<void> {
  const id = `tool:${key}`
  await withTx(
    userEmail,
    userToken,
    async (c) => {
      if (per1kUsd == null) {
        await c.query(`DELETE FROM model_catalog_overrides WHERE endpoint_id = $1`, [id])
      } else {
        await c.query(
          `INSERT INTO model_catalog_overrides (endpoint_id, enabled, price_in, updated_by, updated_at)
             VALUES ($1, FALSE, $2, $3, NOW())
           ON CONFLICT (endpoint_id) DO UPDATE SET price_in = EXCLUDED.price_in, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
          [id, per1kUsd, userEmail]
        )
      }
      await recordAdminAction(c, userEmail, { action: 'tool_price.set', target: key, details: { per1kUsd: per1kUsd ?? null } })
    },
    { admin }
  )
}
