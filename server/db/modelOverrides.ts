import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { recordAdminAction } from '../audit.ts'
import { MODEL_CATALOG_REMOVE_LOCK_NAME } from '../lockKeys.ts'

// ---- admin-curated model catalog overrides ------------------------------
export async function listModelOverrides(userEmail: Ident, userToken: Ident) {
  return withTx(userEmail, userToken, (c: DbClient) => readModelOverrides(c))
}

async function readModelOverrides(c: DbClient) {
  {
    const r = await c.query(
      `SELECT endpoint_id, enabled, display_name, blurb, sort_order, price_in, price_out, removed, updated_by, updated_at
         FROM model_catalog_overrides`
    )
    const map: Record<string, any> = {}
    for (const x of r.rows) {
      map[x.endpoint_id] = {
        endpointId: x.endpoint_id,
        enabled: !!x.enabled,
        displayName: x.display_name || '',
        blurb: x.blurb || '',
        sortOrder: x.sort_order,
        priceIn: x.price_in,
        priceOut: x.price_out,
        removed: !!x.removed,
        updatedBy: x.updated_by || '',
        updatedAt: x.updated_at,
      }
    }
    return map
  }
}

// The "the org keeps a chat model" guard shared by EVERY catalog mutation that can reduce the offered chat models (remove, hide, and
// a PUT that switches a model off). It takes a transaction-scoped advisory lock that serializes those mutations, re-reads the
// catalog under the lock (so it sees whatever a concurrent one just committed), applies the proposed change and refuses with code
// 'last_model' when that would take the offered chat models from some to none. A catalog that already offers none is not made
// worse, so it is not blocked (an admin can still tidy it).
async function guardLastModel(
  c: DbClient,
  endpointId: string,
  change: (after: Record<string, any>) => void,
  remainsOffered: (catalog: Record<string, any>) => boolean
) {
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [MODEL_CATALOG_REMOVE_LOCK_NAME])
  const before = await readModelOverrides(c)
  const after = { ...before }
  change(after)
  if (remainsOffered(before) && !remainsOffered(after)) throw Object.assign(new Error('last_model'), { code: 'last_model' })
}

// `remainsOffered` (optional) is the guard above; the route passes it only for a PUT with enabled:false on a chat model.
export async function upsertModelOverride(
  userEmail: Ident,
  userToken: Ident,
  endpointId: string,
  {
    enabled,
    displayName,
    blurb,
    sortOrder,
    priceIn,
    priceOut,
    remainsOffered,
  }: { enabled?: unknown; displayName?: string | null; blurb?: string | null; sortOrder?: number | null; priceIn?: number | null; priceOut?: number | null; remainsOffered?: (catalog: Record<string, any>) => boolean },
  { admin = false }: { admin?: boolean } = {}
) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    if (remainsOffered) {
      await guardLastModel(c, endpointId, (after) => { after[endpointId] = { ...after[endpointId], endpointId, enabled: !!enabled, removed: false } }, remainsOffered)
    }
    await c.query(
      `INSERT INTO model_catalog_overrides (endpoint_id, enabled, display_name, blurb, sort_order, price_in, price_out, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
       ON CONFLICT (endpoint_id) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         display_name = EXCLUDED.display_name,
         blurb = EXCLUDED.blurb,
         sort_order = EXCLUDED.sort_order,
         price_in = EXCLUDED.price_in,
         price_out = EXCLUDED.price_out,
         removed = false,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()`,
      [endpointId, !!enabled, displayName || null, blurb || null, sortOrder ?? null, priceIn ?? null, priceOut ?? null, userEmail]
    )
    await recordAdminAction(c, userEmail, {
      action: 'model_endpoints.upsert',
      target: endpointId,
      details: { enabled: !!enabled, sortOrder: sortOrder ?? null, priceIn: priceIn ?? null, priceOut: priceOut ?? null },
    })
  }, { admin })
}

// Removes a model from the catalog (admin only). A custom model (`hide: false`) loses its override row; a curated one
// (`hide: true`) cannot be deleted, so it is kept as a hidden row (removed = true, enabled = false) that the catalog skips until
// restoreModelOverride. Hiding is an upsert, so the table's admin-only policy refuses a non-admin with 42501 either way.
//
// `remainsOffered` is the "the org keeps a chat model" guard. It runs INSIDE the transaction, after a transaction-scoped advisory
// lock (shared with a PUT that disables a model, see guardLastModel) that serializes them, on the catalog as it is under that lock (with this removal applied): two admins removing the
// last two models at once cannot both pass it, the second one sees the first one's commit and is refused with code 'last_model'.
export async function removeModelOverride(
  userEmail: Ident,
  userToken: Ident,
  endpointId: string,
  { hide, remainsOffered }: { hide: boolean; remainsOffered?: (after: Record<string, any>) => boolean },
  { admin = false }: { admin?: boolean } = {}
) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    if (remainsOffered) {
      await guardLastModel(c, endpointId, (after) => {
        if (hide) after[endpointId] = { ...after[endpointId], endpointId, enabled: false, removed: true }
        else delete after[endpointId]
      }, remainsOffered)
    }
    if (hide) {
      await c.query(
        `INSERT INTO model_catalog_overrides (endpoint_id, enabled, removed, updated_by, updated_at)
           VALUES ($1, FALSE, TRUE, $2, NOW())
         ON CONFLICT (endpoint_id) DO UPDATE SET enabled = FALSE, removed = TRUE, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [endpointId, userEmail]
      )
    } else {
      await c.query(`DELETE FROM model_catalog_overrides WHERE endpoint_id = $1`, [endpointId])
    }
    await recordAdminAction(c, userEmail, { action: 'model_endpoints.remove', target: endpointId, details: { hide } })
  }, { admin })
}

// Brings a hidden curated model back to the catalog (not enabled: adding it again is the admin's call).
export async function restoreModelOverride(userEmail: Ident, userToken: Ident, endpointId: string, { admin = false }: { admin?: boolean } = {}) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `INSERT INTO model_catalog_overrides (endpoint_id, enabled, removed, updated_by, updated_at)
         VALUES ($1, FALSE, FALSE, $2, NOW())
       ON CONFLICT (endpoint_id) DO UPDATE SET removed = FALSE, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [endpointId, userEmail]
    )
    await recordAdminAction(c, userEmail, { action: 'model_endpoints.restore', target: endpointId, details: {} })
  }, { admin })
}

// Reorders enabled models: assigns sequential sort_order from the given ordered
// list of endpoint ids (index 0 → lowest sort_order → first in the picker → the
// default model for new chats). Only touches sort_order — enabled/prices/names
// are untouched. Rows are UPSERTed so an id without a prior override still gets
// ordered. Runs in a single transaction (withTx) so the ordering is atomic.
export async function reorderModelOverrides(userEmail: Ident, userToken: Ident, orderedIds: string[], { admin = false }: { admin?: boolean } = {}) {
  await withTx(
    userEmail,
    userToken,
    async (c: DbClient) => {
      for (let i = 0; i < orderedIds.length; i++) {
        await c.query(
          `INSERT INTO model_catalog_overrides (endpoint_id, enabled, sort_order, updated_by, updated_at)
             VALUES ($1, TRUE, $2, $3, NOW())
           ON CONFLICT (endpoint_id) DO UPDATE SET
             sort_order = EXCLUDED.sort_order,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()`,
          [orderedIds[i], i, userEmail]
        )
      }
      await recordAdminAction(c, userEmail, { action: 'model_endpoints.reorder', target: null, details: { order: orderedIds.slice(0, 50) } })
    },
    { admin }
  )
}

// Seed the catalog from the static MODELS list the FIRST time an admin opens
// the models tab and no overrides exist yet — so switching /api/models to
// "enabled only" never leaves the org with zero models. Idempotent: only
// inserts rows that don't exist.
export async function seedModelOverridesIfEmpty(userEmail: Ident, userToken: Ident, seedRows: { id: string; label?: string | null; blurb?: string | null; defaultOn?: boolean }[], { admin = false }: { admin?: boolean } = {}) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const existing = await c.query(`SELECT COUNT(*)::int AS n FROM model_catalog_overrides`)
    if (existing.rows[0].n > 0) return false
    for (let i = 0; i < seedRows.length; i++) {
      const s = seedRows[i] as (typeof seedRows)[number]
      // the default catalog enables the curated current generation; a curated
      // model flagged defaultOn:false (the previous generation) is NOT enabled
      // here but stays one click away in "Add model" (prices already known → no
      // cost prompt). Prices are NOT copied into the override: NULL means
      // "follow the curated price", so a later fix to MODELS reaches this org.
      const enabled = s.defaultOn !== false
      await c.query(
        `INSERT INTO model_catalog_overrides (endpoint_id, enabled, display_name, blurb, sort_order, price_in, price_out, updated_by)
           VALUES ($1, $2, $3, $4, $5, NULL, NULL, $6)
         ON CONFLICT (endpoint_id) DO NOTHING`,
        [s.id, enabled, s.label || null, s.blurb || null, i, userEmail]
      )
    }
    await recordAdminAction(c, userEmail, { action: 'model_endpoints.seed', target: null, details: { count: seedRows.length } })
    return true
  }, { admin })
}

// Clears the override price of the given endpoints (→ follow the curated
// price). Used once per process to undo prices the pre-1.4 seed froze into the
// catalog (see staleSeededPriceIds in serving.js). Idempotent.
export async function clearModelOverridePrices(userEmail: Ident, userToken: Ident, endpointIds: string[] | null | undefined, { admin = false }: { admin?: boolean } = {}) {
  if (!endpointIds?.length) return 0
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `UPDATE model_catalog_overrides SET price_in = NULL, price_out = NULL
        WHERE endpoint_id = ANY($1::text[]) AND (price_in IS NOT NULL OR price_out IS NOT NULL)`,
      [endpointIds]
    )
    if ((r.rowCount as number) > 0) {
      await recordAdminAction(c, userEmail, { action: 'model_endpoints.clear_prices', target: null, details: { endpoints: endpointIds.slice(0, 50), rows: r.rowCount } })
    }
    return r.rowCount
  }, { admin })
}
