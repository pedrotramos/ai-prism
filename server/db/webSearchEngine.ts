// The app-wide default web search engine (P6): app_settings.web_search_engine, a jsonb string. Absent = 'native'. Everyone may read it
// (the turn needs it); a write needs the admin flag and records its admin_audit row in the same transaction.
import { withTx } from './pool.ts'
import type { DbClient } from './pool.ts'
import { actorHash, recordAdminAction } from '../audit.ts'

export const WEB_SEARCH_ENGINE_KEY = 'web_search_engine'

export async function readWebSearchEngine(email: string, token: string | null): Promise<string> {
  return withTx(email, token, async (c: DbClient) => {
    const r = await c.query(`SELECT value FROM app_settings WHERE key = $1`, [WEB_SEARCH_ENGINE_KEY])
    const v = r.rows[0]?.value
    return typeof v === 'string' && v ? v : 'native'
  })
}

export async function writeWebSearchEngine(adminEmail: string, token: string | null, engine: string): Promise<void> {
  await withTx(
    adminEmail,
    token,
    async (c: DbClient) => {
      await c.query(
        `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_hash = EXCLUDED.updated_by_hash, updated_at = NOW()`,
        [WEB_SEARCH_ENGINE_KEY, JSON.stringify(engine), actorHash(adminEmail)]
      )
      await recordAdminAction(c, adminEmail, { action: 'web_search.engine', target: 'app_settings', details: { engine } })
    },
    { admin: true }
  )
}
