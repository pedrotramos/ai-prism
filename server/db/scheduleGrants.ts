// The offline grant's table (sched-g-t1, design-schedules-jobs.md §15.4, §15.6; migration 0055_schedule_grants): one row per user with a stored OAuth refresh
// token, sealed with AES-256-GCM through the multi-key ring (server/tokenKeys.ts).
//
// Every function takes the caller's transaction client (the identity is already set: the owner, or the scheduler acting for the claimed owner) and filters by
// owner_email as well as by RLS. The module never logs and no error carries a token, a key or an envelope: a failed decrypt is one generic message.
// What this file does NOT do (later tasks): talk to the token endpoint, check the identity, decide who may mint (server/domains/schedules/offlineGrant.ts).
import { createHash } from 'node:crypto'

import { decryptToken, encryptToken } from './agentCatalog.ts'
import type { DbClient } from './pool.ts'
import { TokenKeysError } from '../tokenKeys.ts'
import type { TokenKeyRing } from '../tokenKeys.ts'

/** The smallest possible envelope (format byte + 12-byte nonce + 1 byte + 16-byte tag) and the CHECK's ceiling; the column's CHECK uses the same two numbers. */
export const GRANT_ENVELOPE_MIN_BYTES = 30
export const GRANT_ENVELOPE_MAX_BYTES = 16384

const HASH_RE = /^[0-9a-f]{64}$/
const CODE_RE = /^[a-z_]{1,48}$/
const MAX_SCOPES = 32

export type GrantState = 'active' | 'invalid'

/** Everything about a grant except the envelope. */
export interface GrantMeta {
  ownerEmail: string
  clientIdHash: string
  keyId: string
  scopes: string[]
  subjectHash: string
  state: GrantState
  code: string | null
  version: number
  grantedAt: string
  refreshedAt: string | null
  /** the absolute end of the session: always known (the platform requires it, D-6') */
  sessionExpiresAt: string
  /** the in-flight marker: a mint is presenting (or presented) the refresh token and has not persisted the rotated one yet */
  refreshStartedAt: string | null
}

const normOwner = (owner: string): string => {
  const o = String(owner ?? '').trim().toLowerCase()
  if (!o) throw new Error('a grant needs an owner')
  return o
}
const checkHash = (h: string): string => {
  if (!HASH_RE.test(String(h ?? ''))) throw new Error('the client id hash must be 64 lowercase hex characters')
  return h
}

/** The additional authenticated data of a grant's envelope: the row owner and the integration it was issued by. */
export function grantAad(owner: string, clientIdHash: string): string {
  return `schedule_grant:v1:${normOwner(owner)}:${clientIdHash}`
}

/** sha256 hex of a lowercased value (the subject and the client id are stored only as hashes). */
export function hashOf(value: string): string {
  return createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex')
}

/** Seals a refresh token under the ring's PRIMARY key. Returns the id of that key and the envelope. */
export function sealRefreshToken(ring: TokenKeyRing, owner: string, clientIdHash: string, refreshToken: string): { keyId: string; envelope: Buffer } {
  if (typeof refreshToken !== 'string' || refreshToken.length === 0) throw new Error('a grant needs a refresh token')
  const aad = grantAad(owner, checkHash(clientIdHash))
  const key = ring.primary // throws key_unavailable on a decrypt-only ring (a stale key cache)
  return { keyId: ring.primaryId, envelope: encryptToken(refreshToken, key, aad) }
}

/**
 * The database fence of a seal (migration 0056, r4): true when the key's row in schedule_token_keys exists and is not retired. aip_token_key_fence takes
 * FOR SHARE on that row, so the answer holds until the CALLER'S TRANSACTION ends: the leader cannot close the fence (retired_at) while this seal is
 * in flight, and once it has closed it no later seal passes. Call it in the transaction that writes the grant, before the write.
 */
export async function fenceKey(c: DbClient, keyId: string): Promise<boolean> {
  const r = await c.query(`SELECT aip_token_key_fence($1) AS ok`, [keyId])
  return r.rows[0]?.ok === true
}

/**
 * Seals a refresh token under the ring's primary key and has the fence confirm the key is live, in the writer's transaction. A fenced key (the ring was read
 * before the leader retired it) reloads the ring ONCE and seals again with the key that is live now; if that does not help, or no reload is given, it is
 * key_unavailable (transient) and nothing is returned to write. A decrypt-only ring reloads first. An unfenced ring (the env ring) never asks the fence. An
 * error from the fence propagates: it is never read as "fenced", and never as "live".
 */
export async function sealUnderFence(
  ring: TokenKeyRing,
  owner: string,
  clientIdHash: string,
  refreshToken: string,
  o: { fence: (keyId: string) => Promise<boolean>; reload?: () => Promise<TokenKeyRing> }
): Promise<{ keyId: string; envelope: Buffer }> {
  let r = ring
  if (!r.canEncrypt && o.reload) r = await o.reload()
  for (let attempt = 0; attempt < 2; attempt++) {
    const sealed = sealRefreshToken(r, owner, clientIdHash, refreshToken) // key_unavailable on a decrypt-only ring
    if (!r.fenced || (await o.fence(sealed.keyId))) return sealed
    if (attempt === 1 || !o.reload) break
    r = await o.reload()
  }
  throw new TokenKeysError('key_unavailable', 'the token key in use was retired; try again')
}

/** Opens an envelope with the key the row names. A wrong owner, hash, key id, key or tampering all fail the same generic way. */
export function openRefreshToken(ring: TokenKeyRing, keyId: string, owner: string, clientIdHash: string, envelope: Buffer): string {
  const key = ring.get(keyId)
  // a key the ring could not READ right now (its store failed) is not "the wrong key": it is the transient key_unavailable, and the grant is untouched
  if (!key && ring.unreadable.has(keyId)) throw new TokenKeysError('key_unavailable', 'the key that sealed this grant cannot be read right now')
  if (!key) throw new Error('token decrypt failed')
  return decryptToken(envelope, key, grantAad(owner, clientIdHash))
}

type Row = {
  owner_email: string
  client_id_hash: string
  key_id: string
  enc_refresh: Buffer
  scopes: string[]
  subject_hash: string
  state: GrantState
  code: string | null
  version: number
  granted_at: Date
  refreshed_at: Date | null
  session_expires_at: Date
  refresh_started_at: Date | null
}
/** every version comes from this sequence (migration 0055): a number is used once, so a compare-and-set can never be fooled by a row that was deleted and re-created (ABA) */
const NEXT_VERSION = `nextval('ai_prism.schedule_grant_version')`
const iso = (d: Date | string | null): string | null => (d == null ? null : new Date(d).toISOString())
const metaOf = (r: Row): GrantMeta => ({
  ownerEmail: r.owner_email,
  clientIdHash: r.client_id_hash,
  keyId: r.key_id,
  scopes: r.scopes,
  subjectHash: r.subject_hash,
  state: r.state,
  code: r.code,
  version: Number(r.version),
  grantedAt: iso(r.granted_at)!,
  refreshedAt: iso(r.refreshed_at),
  sessionExpiresAt: iso(r.session_expires_at)!,
  refreshStartedAt: iso(r.refresh_started_at)
})
const COLS = `owner_email, client_id_hash, key_id, enc_refresh, scopes, subject_hash, state, code, version, granted_at, refreshed_at, session_expires_at, refresh_started_at`

/**
 * Stores (or replaces) the owner's grant after the callback: encrypted under the primary key, state active, the code cleared, a NEW version from the sequence (also on a
 * replacement: a re-authorization never repeats a version), the in-flight marker cleared. `sessionExpiresAt` is REQUIRED: the platform requires an absolute session
 * lifetime (D-6'); the callback computes it as the sealed state's issue time + the lifetime, and a renew writes the new end. `subject` is what the identity check bound
 * (the SCIM userName): only its hash is kept.
 */
export async function saveGrant(
  c: DbClient,
  owner: string,
  g: { refreshToken: string; clientIdHash: string; scopes: string[]; subject: string; sessionExpiresAt: string | Date },
  ring: TokenKeyRing,
  opts: { reload?: () => Promise<TokenKeyRing> } = {}
): Promise<{ version: number }> {
  const o = normOwner(owner)
  const sessionEnd = g.sessionExpiresAt == null ? NaN : new Date(g.sessionExpiresAt).getTime()
  if (!Number.isFinite(sessionEnd)) throw new Error('a grant needs the end of its session')
  const sealed = await sealUnderFence(ring, o, g.clientIdHash, g.refreshToken, { fence: (id) => fenceKey(c, id), reload: opts.reload })
  const scopes = [...new Set((g.scopes ?? []).map(String))]
  if (scopes.length > MAX_SCOPES) throw new Error('too many scopes')
  const r = await c.query(
    `INSERT INTO schedule_grants (owner_email, client_id_hash, key_id, enc_refresh, scopes, subject_hash, state, code, version, granted_at, refreshed_at, session_expires_at, refresh_started_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'active', NULL, ${NEXT_VERSION}, now(), NULL, $7::timestamptz, NULL)
     ON CONFLICT (owner_email) DO UPDATE SET client_id_hash = EXCLUDED.client_id_hash, key_id = EXCLUDED.key_id, enc_refresh = EXCLUDED.enc_refresh,
       scopes = EXCLUDED.scopes, subject_hash = EXCLUDED.subject_hash, state = 'active', code = NULL, version = ${NEXT_VERSION},
       granted_at = now(), refreshed_at = NULL, session_expires_at = EXCLUDED.session_expires_at, refresh_started_at = NULL
     RETURNING version`,
    [o, g.clientIdHash, sealed.keyId, sealed.envelope, scopes, hashOf(g.subject), new Date(sessionEnd).toISOString()]
  )
  return { version: Number(r.rows[0].version) }
}

/** The owner's grant without its envelope (for the state endpoint and the dispatch's cheap check), or null. */
export async function getGrantMeta(c: DbClient, owner: string): Promise<GrantMeta | null> {
  const r = await c.query(`SELECT ${COLS} FROM schedule_grants WHERE owner_email = $1`, [normOwner(owner)])
  return r.rows[0] ? metaOf(r.rows[0] as Row) : null
}

/**
 * The owner's grant with the refresh token opened. `forUpdate` takes the row lock mint holds across the token call. An invalid grant is not decrypted
 * (refreshToken null). `needsReencrypt`: the row was sealed by a key that is no longer the primary; the next write (rotateRefreshToken) fixes that.
 * A row that does not open throws the generic 'token decrypt failed'.
 */
export async function readGrantSecret(
  c: DbClient,
  owner: string,
  ring: TokenKeyRing,
  opts: { forUpdate?: boolean } = {}
): Promise<{ meta: GrantMeta; refreshToken: string | null; needsReencrypt: boolean } | null> {
  const o = normOwner(owner)
  const r = await c.query(`SELECT ${COLS} FROM schedule_grants WHERE owner_email = $1${opts.forUpdate ? ' FOR UPDATE' : ''}`, [o])
  const row = r.rows[0] as Row | undefined
  if (!row) return null
  const meta = metaOf(row)
  if (row.state !== 'active') return { meta, refreshToken: null, needsReencrypt: false }
  const refreshToken = openRefreshToken(ring, row.key_id, o, row.client_id_hash, row.enc_refresh)
  return { meta, refreshToken, needsReencrypt: row.key_id !== ring.primaryId }
}

/**
 * Saves a rotated refresh token (the platform returned a new one) under the PRIMARY key, compare-and-set on `version` (the new version comes from the sequence; the in-flight marker is cleared): returns the new version, or null when
 * the row changed meanwhile, is not active or belongs to another integration. `sessionExpiresAt` replaces the cap only when given.
 */
export async function rotateRefreshToken(
  c: DbClient,
  owner: string,
  clientIdHash: string,
  expectedVersion: number,
  newRefreshToken: string,
  ring: TokenKeyRing,
  opts: { sessionExpiresAt?: string | Date | null; reload?: () => Promise<TokenKeyRing> } = {}
): Promise<number | null> {
  const o = normOwner(owner)
  const sealed = await sealUnderFence(ring, o, clientIdHash, newRefreshToken, { fence: (id) => fenceKey(c, id), reload: opts.reload })
  const r = await c.query(
    `UPDATE schedule_grants SET key_id = $4, enc_refresh = $5, version = ${NEXT_VERSION}, refresh_started_at = NULL, refreshed_at = now(), session_expires_at = COALESCE($6::timestamptz, session_expires_at)
      WHERE owner_email = $1 AND version = $2 AND client_id_hash = $3 AND state = 'active' RETURNING version`,
    [o, expectedVersion, clientIdHash, sealed.keyId, sealed.envelope, opts.sessionExpiresAt ?? null]
  )
  return r.rows[0] ? Number(r.rows[0].version) : null
}

/** Marks an active grant invalid with a GrantCode, compare-and-set on `version` (the winner of a race records it once). True when this call did. */
export async function invalidateGrant(c: DbClient, owner: string, expectedVersion: number, code: string): Promise<boolean> {
  if (!CODE_RE.test(String(code))) throw new Error('the grant code must be a lowercase slug')
  const r = await c.query(`UPDATE schedule_grants SET state = 'invalid', code = $3, version = ${NEXT_VERSION}, refresh_started_at = NULL WHERE owner_email = $1 AND version = $2 AND state = 'active'`, [normOwner(owner), expectedVersion, code])
  return (r.rowCount ?? 0) > 0
}

/** Deletes the owner's grant ("Desativar"). True when a row was removed. */
export async function deleteGrant(c: DbClient, owner: string): Promise<boolean> {
  const r = await c.query(`DELETE FROM schedule_grants WHERE owner_email = $1`, [normOwner(owner)])
  return (r.rowCount ?? 0) > 0
}

/**
 * The key is being retired and this owner's active grant still carries it: its refresh TTL has passed (the rotation retires a key 97 days after its successor,
 * and every mint rewrites the row), so the grant is invalid(grant_expired) and the user renews with one click. Compare-and-set is the state itself.
 */
export async function expireGrantOfKey(c: DbClient, owner: string, keyId: string): Promise<boolean> {
  const r = await c.query(`UPDATE schedule_grants SET state = 'invalid', code = 'grant_expired', version = ${NEXT_VERSION}, refresh_started_at = NULL WHERE owner_email = $1 AND key_id = $2 AND state = 'active'`, [normOwner(owner), keyId])
  return (r.rowCount ?? 0) > 0
}
