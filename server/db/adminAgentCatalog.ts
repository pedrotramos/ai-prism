// The admin's side of the agent catalog (design-agents §6.3, T10): each method is ONE transaction that runs as the admin (withTx with the admin flag, so the
// policies of 0045 let her write) and writes its admin_audit row (agent_catalog.*) in that same transaction, so a change never commits without its row.
// The reads and writes of the catalog itself are the functions of agentCatalog.ts, proven on a real Postgres in agentCatalog.rls.test.ts.
import { realTx } from './studioAgentsApi.ts'
import type { Tx, Who } from './studioAgentsApi.ts'
import { deleteCatalogEntry, listCatalog, setCatalogEnabled, upsertCatalogEntry } from './agentCatalog.ts'
import type { CatalogEntry, CatalogInput } from './agentCatalog.ts'
import { recordAdminAction } from '../audit.ts'

export interface AdminCatalogStore {
  list(who: Who): Promise<CatalogEntry[]>
  get(who: Who, id: number): Promise<CatalogEntry | null>
  register(who: Who, input: CatalogInput, status: { status: string; errorCode: string | null }): Promise<CatalogEntry>
  setConfig(who: Who, id: number, status: { status: string; errorCode: string | null }, cardPublic?: Record<string, unknown>): Promise<CatalogEntry | null>
  setEnabled(who: Who, id: number, enabled: boolean): Promise<CatalogEntry | null>
  remove(who: Who, id: number): Promise<boolean>
}

export function createAdminCatalogStore(tx: Tx = realTx): AdminCatalogStore {
  const find = async (c: Parameters<Parameters<Tx>[1]>[0], id: number) => (await listCatalog(c)).find((e) => e.id === id) ?? null
  return {
    list: (who) => tx(who, (c) => listCatalog(c), { admin: true }),
    get: (who, id) => tx(who, (c) => find(c, id), { admin: true }),
    async register(who, input, status) {
      return tx(who, async (c) => {
        const e = await upsertCatalogEntry(c, input)
        await c.query(`UPDATE agent_catalog SET config_status = $2, config_error_code = $3 WHERE id = $1`, [e.id, status.status, status.errorCode])
        await recordAdminAction(c, who.email, { action: 'agent_catalog.register', target: e.slug, details: { authStrategy: e.authStrategy, status: status.status } })
        return (await find(c, e.id)) ?? e
      }, { admin: true })
    },
    async setConfig(who, id, status, cardPublic) {
      return tx(who, async (c) => {
        const r = await c.query(
          `UPDATE agent_catalog SET config_status = $2, config_error_code = $3, card_public = coalesce($4::jsonb, card_public) WHERE id = $1 RETURNING slug`,
          [id, status.status, status.errorCode, cardPublic ? JSON.stringify(cardPublic) : null]
        )
        if (!r.rows[0]) return null
        await recordAdminAction(c, who.email, { action: 'agent_catalog.verify', target: r.rows[0].slug, details: { status: status.status, code: status.errorCode } })
        return find(c, id)
      }, { admin: true })
    },
    async setEnabled(who, id, enabled) {
      return tx(who, async (c) => {
        const e = await find(c, id)
        if (!e || !(await setCatalogEnabled(c, e.slug, enabled))) return null
        await recordAdminAction(c, who.email, { action: enabled ? 'agent_catalog.enable' : 'agent_catalog.disable', target: e.slug, details: { authStrategy: e.authStrategy } })
        return find(c, id)
      }, { admin: true })
    },
    async remove(who, id) {
      return tx(who, async (c) => {
        const e = await find(c, id)
        if (!e || !(await deleteCatalogEntry(c, e.slug))) return false
        await recordAdminAction(c, who.email, { action: 'agent_catalog.delete', target: e.slug, details: { authStrategy: e.authStrategy } })
        return true
      }, { admin: true })
    },
  }
}
