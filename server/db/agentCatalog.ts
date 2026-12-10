// The agent catalog and the per-user state of calling external agents (design-agents §6.3 and §6.6, migration 0045_agent_catalog).
//   agent_catalog      A2A hosts and Unity Gateway agent services: every user reads, an admin writes, a new entry is off until enabled.
//   user_agent_state   the last access check of THIS user for an agent (codes only).
//   agent_contexts     the A2A contextId / taskId of one chat session and agent (owned through the session).
//   user_oauth_tokens  the user's OAuth tokens for an oauth2-user agent, ONLY as AES-256-GCM ciphertext.
// Every statement here names its owner (WHERE user_email / the session's user_email) and RLS enforces the same, so a forgotten argument is not a leak.
// The token key is A2A_TOKEN_ENC_KEY (an app secret resource, never app.yaml plaintext): a missing or malformed key refuses to store or read a token,
// and no error message here carries a token, a key or a ciphertext.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { DbClient } from './pool.ts'

export type CatalogSource = 'a2a' | 'unity_service'
export type AuthStrategy = 'databricks-obo' | 'oauth2-user' | 'app-credential'

export interface CatalogEntry {
  id: number
  source: CatalogSource
  slug: string
  cardUrl: string | null
  displayName: string
  description: string
  authStrategy: AuthStrategy
  providerId: string | null
  configStatus: string
  configErrorCode: string | null
  cardPublic: Record<string, unknown>
  enabled: boolean
  createdAt: number
  updatedAt: number
}
export interface CatalogInput {
  source: CatalogSource
  slug: string
  cardUrl?: string | null
  displayName: string
  description?: string
  authStrategy: AuthStrategy
  providerId?: string | null
  cardPublic?: Record<string, unknown>
}
export interface AgentState {
  agentKey: string
  status: string
  reasonCode: string | null
  checkedAt: number
}
export interface OAuthConnection {
  providerId: string
  expiresAt: number | null
  scopes: string[]
  hasRefresh: boolean
  updatedAt: number
}
export interface OAuthTokens {
  /** what this read saw: the sha256 of the stored access ciphertext, new on every save (a fresh nonce), for compare-and-delete */
  version: string
  accessToken: string
  refreshToken: string | null
  expiresAt: number | null
  scopes: string[]
}

const ms = (v: unknown): number => (v ? new Date(v as string).getTime() : 0)

function shapeEntry(r: any): CatalogEntry {
  return {
    id: Number(r.id),
    source: r.source,
    slug: r.slug,
    cardUrl: r.card_url ?? null,
    displayName: r.display_name,
    description: r.description,
    authStrategy: r.auth_strategy,
    providerId: r.provider_id ?? null,
    configStatus: r.config_status,
    configErrorCode: r.config_error_code ?? null,
    cardPublic: r.card_public ?? {},
    enabled: r.enabled === true,
    createdAt: ms(r.created_at),
    updatedAt: ms(r.updated_at),
  }
}

// ---- the catalog ----------------------------------------------------------------------------------------------------------------------

/** Every user reads the catalog; `enabledOnly` is what the Agents tab and the chat offer. */
export async function listCatalog(c: DbClient, opts: { enabledOnly?: boolean } = {}): Promise<CatalogEntry[]> {
  const r = await c.query(`SELECT * FROM agent_catalog ${opts.enabledOnly ? 'WHERE enabled' : ''} ORDER BY display_name, id`)
  return r.rows.map(shapeEntry)
}

export async function getCatalogEntry(c: DbClient, slug: string): Promise<CatalogEntry | null> {
  const r = await c.query(`SELECT * FROM agent_catalog WHERE slug = $1`, [slug])
  return r.rows[0] ? shapeEntry(r.rows[0]) : null
}

/** Admin only (policy): add an entry (off) or update its definition by slug; enabled and the config status are not touched by an update. */
export async function upsertCatalogEntry(c: DbClient, e: CatalogInput): Promise<CatalogEntry> {
  const r = await c.query(
    `INSERT INTO agent_catalog (source, slug, card_url, display_name, description, auth_strategy, provider_id, card_public)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     ON CONFLICT (slug) DO UPDATE SET card_url = EXCLUDED.card_url, display_name = EXCLUDED.display_name, description = EXCLUDED.description,
       auth_strategy = EXCLUDED.auth_strategy, provider_id = EXCLUDED.provider_id, card_public = EXCLUDED.card_public, source = EXCLUDED.source
     RETURNING *`,
    [e.source, e.slug, e.cardUrl ?? null, e.displayName, e.description ?? '', e.authStrategy, e.providerId ?? null, JSON.stringify(e.cardPublic ?? {})]
  )
  return shapeEntry(r.rows[0])
}

export async function setCatalogEnabled(c: DbClient, slug: string, enabled: boolean): Promise<boolean> {
  const r = await c.query(`UPDATE agent_catalog SET enabled = $2 WHERE slug = $1`, [slug, enabled])
  return (r.rowCount ?? 0) > 0
}

/** The outcome of the last configuration check: a fixed-shape status and error code, never a message. */
export async function setCatalogConfig(c: DbClient, slug: string, s: { status: string; errorCode: string | null }): Promise<boolean> {
  const r = await c.query(`UPDATE agent_catalog SET config_status = $2, config_error_code = $3 WHERE slug = $1`, [slug, s.status, s.errorCode])
  return (r.rowCount ?? 0) > 0
}

export async function deleteCatalogEntry(c: DbClient, slug: string): Promise<boolean> {
  const r = await c.query(`DELETE FROM agent_catalog WHERE slug = $1`, [slug])
  return (r.rowCount ?? 0) > 0
}

// ---- per-user state -------------------------------------------------------------------------------------------------------------------

export async function setAgentState(c: DbClient, userEmail: string, agentKey: string, s: { status: string; reasonCode?: string | null }): Promise<void> {
  await c.query(
    `INSERT INTO user_agent_state (user_email, agent_key, status, reason_code) VALUES (lower($1), $2, $3, $4)
     ON CONFLICT (user_email, agent_key) DO UPDATE SET status = EXCLUDED.status, reason_code = EXCLUDED.reason_code, checked_at = now()`,
    [userEmail, agentKey, s.status, s.reasonCode ?? null]
  )
}

export async function listAgentStates(c: DbClient, userEmail: string): Promise<AgentState[]> {
  const r = await c.query(`SELECT agent_key, status, reason_code, checked_at FROM user_agent_state WHERE user_email = lower($1) ORDER BY agent_key`, [userEmail])
  return r.rows.map((x: any) => ({ agentKey: x.agent_key, status: x.status, reasonCode: x.reason_code ?? null, checkedAt: ms(x.checked_at) }))
}

export async function clearAgentState(c: DbClient, userEmail: string, agentKey: string): Promise<boolean> {
  const r = await c.query(`DELETE FROM user_agent_state WHERE user_email = lower($1) AND agent_key = $2`, [userEmail, agentKey])
  return (r.rowCount ?? 0) > 0
}

// ---- A2A context ids of a chat session --------------------------------------------------------------------------------------------------

export async function getAgentContext(c: DbClient, userEmail: string, sessionId: string | number, agentKey: string): Promise<{ contextId: string; taskId: string | null } | null> {
  const r = await c.query(
    `SELECT ac.context_id, ac.task_id FROM agent_contexts ac JOIN chat_sessions s ON s.id = ac.session_id
      WHERE s.id = $2::bigint AND s.user_email = lower($1) AND ac.agent_key = $3`,
    [userEmail, sessionId, agentKey]
  )
  return r.rows[0] ? { contextId: r.rows[0].context_id, taskId: r.rows[0].task_id ?? null } : null
}

/** Stores the ids for a session the caller owns; throws when the session is not the caller's (a 404 in the routes). */
export async function saveAgentContext(c: DbClient, userEmail: string, sessionId: string | number, agentKey: string, ctx: { contextId: string; taskId?: string | null }): Promise<void> {
  const r = await c.query(
    `INSERT INTO agent_contexts (session_id, agent_key, context_id, task_id)
     SELECT s.id, $3, $4, $5 FROM chat_sessions s WHERE s.id = $2::bigint AND s.user_email = lower($1)
     ON CONFLICT (session_id, agent_key) DO UPDATE SET context_id = EXCLUDED.context_id, task_id = EXCLUDED.task_id, updated_at = now()`,
    [userEmail, sessionId, agentKey, ctx.contextId, ctx.taskId ?? null]
  )
  if (!r.rowCount) throw new Error('permission denied or session not found')
}

/** Forgets ONE agent's conversation in one of the caller's sessions (its ids were unsafe, so the next message starts fresh); false when there was none. */
export async function deleteAgentContext(c: DbClient, userEmail: string, sessionId: string | number, agentKey: string): Promise<boolean> {
  const r = await c.query(
    `DELETE FROM agent_contexts ac USING chat_sessions s WHERE ac.session_id = s.id AND s.id = $2::bigint AND s.user_email = lower($1) AND ac.agent_key = $3`,
    [userEmail, sessionId, agentKey]
  )
  return (r.rowCount ?? 0) > 0
}

/** Forgets every agent conversation of one of the caller's sessions (a "new conversation"); returns how many were removed. */
export async function deleteAgentContexts(c: DbClient, userEmail: string, sessionId: string | number): Promise<number> {
  const r = await c.query(
    `DELETE FROM agent_contexts ac USING chat_sessions s WHERE ac.session_id = s.id AND s.id = $2::bigint AND s.user_email = lower($1)`,
    [userEmail, sessionId]
  )
  return r.rowCount ?? 0
}

// ---- token envelope -------------------------------------------------------------------------------------------------------------------
// byte 0 = format version (1), bytes 1..12 = a fresh random nonce, then the AES-256-GCM ciphertext, then the 16-byte tag. The additional
// authenticated data is the row's key (`email|provider`): a ciphertext copied to another row fails to decrypt.
const FORMAT = 1
const NONCE = 12
const TAG = 16

/** The AES-256 key from A2A_TOKEN_ENC_KEY (base64, exactly 32 bytes). The message never carries the value. */
export function tokenKeyFromEnv(env: Record<string, string | undefined> = process.env): Buffer {
  const v = String(env.A2A_TOKEN_ENC_KEY ?? '').trim()
  const key = /^[A-Za-z0-9+/]+={0,2}$/.test(v) ? Buffer.from(v, 'base64') : Buffer.alloc(0)
  if (key.length !== 32) throw new Error('A2A_TOKEN_ENC_KEY must be set to a base64 string of exactly 32 bytes')
  return key
}

function checkKey(key: Buffer | undefined): Buffer {
  const k = key ?? tokenKeyFromEnv()
  if (!Buffer.isBuffer(k) || k.length !== 32) throw new Error('token key must be exactly 32 bytes (A2A_TOKEN_ENC_KEY)')
  return k
}

export function encryptToken(plain: string, key: Buffer, aad: string): Buffer {
  const iv = randomBytes(NONCE)
  const cipher = createCipheriv('aes-256-gcm', checkKey(key), iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([Buffer.from([FORMAT]), iv, body, cipher.getAuthTag()])
}

export function decryptToken(blob: Buffer, key: Buffer, aad: string): string {
  try {
    if (!Buffer.isBuffer(blob) || blob.length < 1 + NONCE + 1 + TAG || blob[0] !== FORMAT) throw new Error('format')
    const d = createDecipheriv('aes-256-gcm', checkKey(key), blob.subarray(1, 1 + NONCE))
    d.setAAD(Buffer.from(aad, 'utf8'))
    d.setAuthTag(blob.subarray(blob.length - TAG))
    return Buffer.concat([d.update(blob.subarray(1 + NONCE, blob.length - TAG)), d.final()]).toString('utf8')
  } catch {
    // the cause (wrong key, tampering, another row, an unknown version) is not told apart, and nothing of the input is echoed
    throw new Error('token decrypt failed')
  }
}

const aadOf = (email: string, provider: string) => `${email.toLowerCase()}|${provider}`

// ---- the user's OAuth tokens ----------------------------------------------------------------------------------------------------------

/** Encrypts and stores (or replaces) the caller's tokens for a provider. A missing or malformed key throws before anything is written. */
export async function saveOAuthToken(
  c: DbClient,
  userEmail: string,
  providerId: string,
  t: { accessToken: string; refreshToken?: string | null; expiresAt?: number | null; scopes?: string[]; subject?: string },
  key?: Buffer
): Promise<void> {
  const k = checkKey(key)
  const aad = aadOf(userEmail, providerId)
  const access = encryptToken(t.accessToken, k, aad)
  const refresh = t.refreshToken ? encryptToken(t.refreshToken, k, aad) : null
  await c.query(
    `INSERT INTO user_oauth_tokens (user_email, provider_id, enc_access, enc_refresh, expires_at, scopes, subject_hash)
     VALUES (lower($1), $2, $3, $4, $5, $6::text[], $7)
     ON CONFLICT (user_email, provider_id) DO UPDATE SET enc_access = EXCLUDED.enc_access,
       enc_refresh = coalesce(EXCLUDED.enc_refresh, user_oauth_tokens.enc_refresh), expires_at = EXCLUDED.expires_at,
       scopes = EXCLUDED.scopes, subject_hash = CASE WHEN $8::boolean THEN EXCLUDED.subject_hash ELSE user_oauth_tokens.subject_hash END, updated_at = now()`,
    // a refresh reply names no subject: it keeps the hash the authorization stored instead of replacing it with the hash of nothing
    [userEmail, providerId, access, refresh, t.expiresAt ? new Date(t.expiresAt) : null, t.scopes ?? [], createHash('sha256').update(t.subject ?? '').digest('hex'), t.subject !== undefined]
  )
}

/** The caller's decrypted tokens for a provider, or null. For the server's own outbound call only: never returned to a client. */
export async function getOAuthToken(c: DbClient, userEmail: string, providerId: string, key?: Buffer): Promise<OAuthTokens | null> {
  const r = await c.query(
    `SELECT enc_access, enc_refresh, expires_at, scopes, encode(sha256(enc_access), 'hex') AS version FROM user_oauth_tokens WHERE user_email = lower($1) AND provider_id = $2`,
    [userEmail, providerId]
  )
  const row = r.rows[0]
  if (!row) return null
  const k = checkKey(key)
  const aad = aadOf(userEmail, providerId)
  return {
    version: row.version,
    accessToken: decryptToken(row.enc_access, k, aad),
    refreshToken: row.enc_refresh ? decryptToken(row.enc_refresh, k, aad) : null,
    expiresAt: row.expires_at ? ms(row.expires_at) : null,
    scopes: row.scopes ?? [],
  }
}

/** What the Agents tab may show: which providers are connected and until when. Never a token or a ciphertext. */
export async function listOAuthConnections(c: DbClient, userEmail: string): Promise<OAuthConnection[]> {
  const r = await c.query(
    `SELECT provider_id, expires_at, scopes, enc_refresh IS NOT NULL AS has_refresh, updated_at FROM user_oauth_tokens WHERE user_email = lower($1) ORDER BY provider_id`,
    [userEmail]
  )
  return r.rows.map((x: any) => ({ providerId: x.provider_id, expiresAt: x.expires_at ? ms(x.expires_at) : null, scopes: x.scopes ?? [], hasRefresh: x.has_refresh === true, updatedAt: ms(x.updated_at) }))
}

/**
 * Deletes the ciphertext. Disconnect passes no version and removes whatever is there. A refresh the provider REFUSED passes the version it refreshed
 * (`OAuthTokens.version`): the row goes only if it still is that one, in the same statement, so a credential another replica saved meanwhile is never
 * deleted by the one that lost the race. False when there was nothing (or nothing of that version) to delete.
 */
export async function deleteOAuthToken(c: DbClient, userEmail: string, providerId: string, opts: { ifVersion?: string } = {}): Promise<boolean> {
  const r = await c.query(
    `DELETE FROM user_oauth_tokens WHERE user_email = lower($1) AND provider_id = $2 AND ($3::text IS NULL OR encode(sha256(enc_access), 'hex') = $3)`,
    [userEmail, providerId, opts.ifVersion ?? null]
  )
  return (r.rowCount ?? 0) > 0
}

/**
 * The shared, single-use ledger of OAuth `state` (migration 0052): true for the ONE caller that records it, false for every later one, on any replica.
 * `stateId` is a sha256 hex digest (never the nonce); the expiry is the state's own. Expired rows are removed in the same statement, which is the cleanup.
 */
export async function consumeOAuthState(c: DbClient, stateId: string, expiresAt: number): Promise<boolean> {
  const r = await c.query(
    `WITH gc AS (DELETE FROM a2a_oauth_states WHERE expires_at < now())
     INSERT INTO a2a_oauth_states (state_id, expires_at) VALUES ($1, $2) ON CONFLICT (state_id) DO NOTHING`,
    [stateId, new Date(expiresAt)]
  )
  return (r.rowCount ?? 0) === 1
}
