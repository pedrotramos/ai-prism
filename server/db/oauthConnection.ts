// The optional OAuth connection's storage (D60, runner-t7).
//
//   app_settings['oauth_connection']   the admin's choice { enabled, features }: read by everyone, written with the admin flag (RLS, 0007);
//                                      the write and its admin_audit row ('oauth_connection.update') share one transaction. No DDL.
//   oauth_connection_health            ONE row (0042): last good / failed time of the token endpoint and the fixed code of the failure.
//                                      Moved only through ai_prism.oauth_connection_report(ok, code); the app role only reads it.
//
// Nothing here stores or returns a secret, a client id value or a token: presence is read from the environment elsewhere.
import { withTx } from './pool.ts'
import type { DbClient } from './pool.ts'
import { actorHash, recordAdminAction } from '../audit.ts'
import { DEFAULT_OAUTH_SETTINGS } from '../../shared/oauthConnection.ts'
import type { OauthSettings } from '../../shared/oauthConnection.ts'

export const OAUTH_CONNECTION_KEY = 'oauth_connection'

export interface OauthHealth {
  lastOkAt: number | null
  lastErrorAt: number | null
  lastErrorCode: string | null
}

/** A stored value of any shape → a well-formed setting. Anything else (a wrong type, a missing field) reads as "off". */
export function normalizeOauthSettings(v: unknown): OauthSettings {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return structuredClone(DEFAULT_OAUTH_SETTINGS)
  const o = v as { enabled?: unknown; features?: unknown }
  const f = o.features && typeof o.features === 'object' && !Array.isArray(o.features) ? (o.features as Record<string, unknown>) : {}
  return { enabled: o.enabled === true, features: { offlineSchedules: f.offlineSchedules === true, budgetUsage: f.budgetUsage === true } }
}

export async function readOauthSettings(c: DbClient): Promise<OauthSettings> {
  const r = await c.query(`SELECT value FROM app_settings WHERE key = $1`, [OAUTH_CONNECTION_KEY])
  return normalizeOauthSettings(r.rows[0]?.value)
}

/** The body of the write, on a client already bound to the admin identity. The audit row carries the choice, never an identity. */
export async function writeOauthSettingsTx(c: DbClient, adminEmail: string, settings: OauthSettings): Promise<void> {
  await c.query(
    `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_hash = EXCLUDED.updated_by_hash, updated_at = NOW()`,
    [OAUTH_CONNECTION_KEY, JSON.stringify(settings), actorHash(adminEmail)]
  )
  await recordAdminAction(c, adminEmail, { action: 'oauth_connection.update', target: 'app_settings', details: { enabled: settings.enabled, features: { ...settings.features } } })
}

export async function writeOauthSettings(adminEmail: string, token: string | null, settings: OauthSettings): Promise<void> {
  await withTx(adminEmail, token, (c: DbClient) => writeOauthSettingsTx(c, adminEmail, settings), { admin: true })
}

const ms = (v: unknown): number | null => (v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) || null : null)

export async function readOauthHealth(c: DbClient): Promise<OauthHealth> {
  const r = await c.query(`SELECT last_ok_at, last_error_at, last_error_code FROM oauth_connection_health WHERE id = 1`)
  const row = r.rows[0]
  return { lastOkAt: ms(row?.last_ok_at), lastErrorAt: ms(row?.last_error_at), lastErrorCode: typeof row?.last_error_code === 'string' ? row.last_error_code : null }
}

/** The only writer of health: the SECURITY DEFINER function (a code is required, and fixed, for a failure). */
export async function reportOauthHealth(c: DbClient, ok: boolean, code: string | null): Promise<void> {
  await c.query(`SELECT oauth_connection_report($1::boolean, $2::text)`, [ok, ok ? null : code])
}

// ---- the pooled forms the capability and the routes use ----

export const readSettingsAs = (email: string, token: string | null): Promise<OauthSettings> => withTx(email, token, (c: DbClient) => readOauthSettings(c))
export const readHealthAs = (email: string, token: string | null): Promise<OauthHealth> => withTx(email, token, (c: DbClient) => readOauthHealth(c))
export const reportHealth = (ok: boolean, code: string | null): Promise<void> => withTx('', null, (c: DbClient) => reportOauthHealth(c, ok, code))
