// The admin's releases of Unity Catalog skills (SK1, migration 0025) and the source list they come from.
//
// uc_skill_releases: every user may read it (RLS aip_read), a write needs the admin flag. Each mutation writes its admin_audit
// row in the SAME transaction (recordAdminAction), so a release can never exist without its trail, nor the reverse. The audit
// `details` carry the source, the skill, the sha256 and the etag, never the skill's text. The sources are a jsonb array in
// app_settings (key uc_skill_sources), the shape of external_asset_origins.
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { auditHash, KEYED_HASH_PREFIX, recordAdminAction } from '../audit.ts'
import type { ReleaseCandidate } from '../domains/skills/ucSkills/releases.ts'
import { effectiveMode, isSkillMode } from '../domains/skills/ucSkills/modes.ts'
import type { SkillMode } from '../domains/skills/ucSkills/modes.ts'
import { sessionAccessSql } from '../ownerScopedWrites.ts'

export const UC_SKILL_SOURCES_KEY = 'uc_skill_sources'
export const UC_SKILL_SOURCES_MAX = 20

export type ReleaseStatus = 'released' | 'changed' | 'unreleased'

export interface ReleaseRow {
  id: number
  source: string
  skillName: string
  name: string
  title: string
  description: string
  body: string
  sha256: string
  latestSha256: string | null
  etag: string | null
  status: ReleaseStatus
  sizeChars: number
  disableModelInvocation: boolean
  ignoredFiles: unknown[]
  releasedAt: string
  updatedAt: string
}

/**
 * The admin recorded on a release row. Every user may READ uc_skill_releases, so only the KEYED hash ('h2:' + HMAC under
 * APP_AUDIT_HASH_KEY) may be stored there: without the key auditHash falls back to an unsalted sha256 of the e-mail, which a
 * dictionary of likely admin addresses reverses. Without the key the column stays NULL (the release still works and its
 * admin_audit row, which only admins read, names the actor). Refusing the release instead would break every deployment and
 * local run that has not wired the secret yet, for a column that is informational.
 */
export function releasedByHash(email: string, opts?: { key?: string }): string | null {
  const h = auditHash(email, opts)
  return h && h.startsWith(KEYED_HASH_PREFIX) ? h : null
}

const COLS = `id, source_uri, skill_name, name, title, description, body, sha256, latest_sha256, source_etag, status, size_chars,
  disable_model_invocation, ignored_files, released_at, updated_at`

// pg rows are untyped
function shape(r: any): ReleaseRow {
  return {
    id: Number(r.id),
    source: r.source_uri,
    skillName: r.skill_name,
    name: r.name,
    title: r.title,
    description: r.description,
    body: r.body,
    sha256: r.sha256,
    latestSha256: r.latest_sha256,
    etag: r.source_etag,
    status: r.status,
    sizeChars: r.size_chars,
    disableModelInvocation: r.disable_model_invocation,
    ignoredFiles: r.ignored_files || [],
    releasedAt: new Date(r.released_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  }
}

export async function listReleasesTx(c: DbClient): Promise<ReleaseRow[]> {
  const r = await c.query(`SELECT ${COLS} FROM uc_skill_releases ORDER BY name`)
  return r.rows.map(shape)
}

export async function getReleaseTx(c: DbClient, id: number): Promise<(ReleaseRow & { skillMd: string }) | null> {
  const r = await c.query(`SELECT ${COLS}, skill_md FROM uc_skill_releases WHERE id = $1`, [id])
  return r.rows[0] ? { ...shape(r.rows[0]), skillMd: r.rows[0].skill_md } : null
}

export async function readSourcesTx(c: DbClient): Promise<string[]> {
  const r = await c.query(`SELECT value FROM app_settings WHERE key = $1`, [UC_SKILL_SOURCES_KEY])
  const v = r.rows[0]?.value
  return Array.isArray(v) ? v.filter((x: unknown): x is string => typeof x === 'string') : []
}

/**
 * Stores the source list. Removing a source never touches its releases: an active pin keeps steering the model until the admin
 * withdraws it, and the admin card lists such pins under "source removed from the configuration" with the withdraw action
 * (withdrawing never needs the source).
 */
export async function writeSourcesTx(c: DbClient, adminEmail: string, sources: readonly string[]): Promise<void> {
  await c.query(
    `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_hash = EXCLUDED.updated_by_hash, updated_at = NOW()`,
    [UC_SKILL_SOURCES_KEY, JSON.stringify(sources), auditHash(adminEmail)]
  )
  await recordAdminAction(c, adminEmail, { action: 'uc_skills.sources', target: 'app_settings', details: { sources: [...sources] } })
}

/** Pins a candidate: a first release, a re-release (replaces the pin, same id) or a release after an un-release. */
export async function releaseSkillTx(c: DbClient, adminEmail: string, source: string, cand: ReleaseCandidate): Promise<ReleaseRow> {
  const prior = await c.query(`SELECT status, sha256 FROM uc_skill_releases WHERE source_uri = $1 AND skill_name = $2 FOR UPDATE`, [source, cand.skillName])
  const wasLive = prior.rows[0] && prior.rows[0].status !== 'unreleased'
  const r = await c.query(
    `INSERT INTO uc_skill_releases (source_uri, skill_name, name, title, description, skill_md, body, sha256, source_etag, latest_sha256,
        disable_model_invocation, ignored_files, size_chars, status, released_by_hash, released_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $8, $10, $11::jsonb, $12, 'released', $13, NOW(), NOW())
     ON CONFLICT (source_uri, skill_name) DO UPDATE SET
       name = EXCLUDED.name, title = EXCLUDED.title, description = EXCLUDED.description, skill_md = EXCLUDED.skill_md,
       body = EXCLUDED.body, sha256 = EXCLUDED.sha256, source_etag = EXCLUDED.source_etag, latest_sha256 = EXCLUDED.sha256,
       disable_model_invocation = EXCLUDED.disable_model_invocation, ignored_files = EXCLUDED.ignored_files,
       size_chars = EXCLUDED.size_chars, status = 'released', released_by_hash = EXCLUDED.released_by_hash,
       released_at = NOW(), updated_at = NOW()
     RETURNING ${COLS}`,
    [source, cand.skillName, cand.name, cand.title, cand.description, cand.skillMd, cand.body, cand.sha256, cand.etag, cand.disableModelInvocation,
      JSON.stringify(cand.ignoredFiles), cand.sizeChars, releasedByHash(adminEmail)]
  )
  await recordAdminAction(c, adminEmail, {
    action: wasLive ? 'uc_skill.rerelease' : 'uc_skill.release',
    target: cand.name,
    details: { source, skill: cand.skillName, sha256: cand.sha256, previousSha256: prior.rows[0]?.sha256 ?? null, etag: cand.etag },
  })
  return shape(r.rows[0])
}

/** Un-release: the row stays (audit trail, re-release keeps the id) but is no longer served. A repeat writes nothing. */
export async function unreleaseTx(c: DbClient, adminEmail: string, id: number): Promise<boolean> {
  const r = await c.query(
    `UPDATE uc_skill_releases SET status = 'unreleased', updated_at = NOW() WHERE id = $1 AND status <> 'unreleased'
     RETURNING name, source_uri, skill_name, sha256, source_etag`,
    [id]
  )
  const row = r.rows[0]
  if (!row) return false
  await recordAdminAction(c, adminEmail, {
    action: 'uc_skill.unrelease',
    target: row.name,
    details: { source: row.source_uri, skill: row.skill_name, sha256: row.sha256, etag: row.source_etag },
  })
  return true
}

/**
 * Records what a re-sync saw at the source, and audits EVERY detected change of the source text (not only a status flip):
 *   released -> changed          audited, the pin stays (returns true: the one case the re-sync counts)
 *   changed  -> changed (newer)  latest_sha256 moves and a new row is audited (the admin reviews what the source is NOW)
 *   changed  -> released         the source went back to the pin: audited with reverted = true
 *   same text as already known   nothing is written
 */
export async function recordSyncTx(c: DbClient, adminEmail: string, id: number, seen: { sha256: string; etag: string | null }): Promise<boolean> {
  const r = await c.query(`SELECT status, sha256, latest_sha256, name, source_uri, skill_name FROM uc_skill_releases WHERE id = $1 FOR UPDATE`, [id])
  const row = r.rows[0]
  if (!row || row.status === 'unreleased') return false
  const differs = seen.sha256 !== row.sha256
  const next: ReleaseStatus = differs ? 'changed' : 'released'
  const known = seen.sha256 === (row.latest_sha256 ?? row.sha256)
  if (next === row.status && known) return false
  await c.query(`UPDATE uc_skill_releases SET status = $2, latest_sha256 = $3, updated_at = NOW() WHERE id = $1`, [id, next, seen.sha256])
  await recordAdminAction(c, adminEmail, {
    action: 'uc_skill.changed',
    target: row.name,
    details: {
      source: row.source_uri,
      skill: row.skill_name,
      pinnedSha256: row.sha256,
      sourceSha256: seen.sha256,
      previousSourceSha256: row.latest_sha256 ?? null,
      etag: seen.etag,
      reverted: !differs,
    },
  })
  return differs && row.status === 'released'
}

// ---- wrappers: one transaction bound to the admin identity -------------------------------------------------------------

type Id = { email: string; token: string }
const admin = { admin: true }

export const listReleases = (who: Ident, token: Ident) => withTx(who, token, (c: DbClient) => listReleasesTx(c), {}) as Promise<ReleaseRow[]>
export const readSources = (who: Ident, token: Ident) => withTx(who, token, (c: DbClient) => readSourcesTx(c), {}) as Promise<string[]>
export const getRelease = (who: Ident, token: Ident, id: number) => withTx(who, token, (c: DbClient) => getReleaseTx(c, id), {}) as ReturnType<typeof getReleaseTx>
export const writeSources = ({ email, token }: Id, sources: readonly string[]) => withTx(email, token, (c: DbClient) => writeSourcesTx(c, email, sources), admin)
export const releaseSkill = ({ email, token }: Id, source: string, cand: ReleaseCandidate) => withTx(email, token, (c: DbClient) => releaseSkillTx(c, email, source, cand), admin) as Promise<ReleaseRow>
export const unreleaseSkill = ({ email, token }: Id, id: number) => withTx(email, token, (c: DbClient) => unreleaseTx(c, email, id), admin) as Promise<boolean>
export const recordSync = ({ email, token }: Id, id: number, seen: { sha256: string; etag: string | null }) => withTx(email, token, (c: DbClient) => recordSyncTx(c, email, id, seen), admin) as Promise<boolean>

// ---- the user side (SK2, migration 0028) ----------------------------------------------------------------------------------

/** Counts the transactions this module opens for a turn or a list, so a test can assert operation counts instead of time. */
export const ucSkillsDbStats = { transactions: 0 }

/** A live (released or changed) release as the signed-in user sees it, with the modes that apply to them. No text. */
export interface UserRelease {
  id: number
  source: string
  skillName: string
  name: string
  title: string
  description: string
  sha256: string
  status: 'released' | 'changed'
  disableModelInvocation: boolean
  /** the user's default (null: never configured, reads as manual) */
  storedMode: SkillMode | null
  /** this chat's override (null: none) */
  sessionMode: SkillMode | null
  /** what applies now: the chat, then the user, then manual, capped at manual for a skill that disables model invocation */
  effective: SkillMode
}

/**
 * Every live release with the caller's own default (user_skill_prefs, owner-only RLS) and, when `sessionId` is given, the chat's
 * override (read only if the caller may access that chat). One transaction. Un-released skills are not returned: they are never
 * served, and the admin's withdrawal takes effect on the next call.
 */
export async function loadUcSkillContext(email: string, token: string, sessionId: string | number | null): Promise<UserRelease[]> {
  ucSkillsDbStats.transactions++
  return withTx(email, token, async (c: DbClient) => {
    const r = await c.query(
      `SELECT r.id, r.source_uri, r.skill_name, r.name, r.title, r.description, r.sha256, r.status, r.disable_model_invocation, p.mode AS pref
         FROM uc_skill_releases r
         LEFT JOIN user_skill_prefs p ON p.release_id = r.id AND p.user_email = $1
        WHERE r.status IN ('released', 'changed') ORDER BY r.name`,
      [email]
    )
    if (!r.rows.length) return []
    let session: Record<string, unknown> = {}
    if (sessionId != null) {
      const s = await c.query(`SELECT skill_modes FROM chat_sessions s WHERE s.id = $1 AND ${sessionAccessSql('s', '$2')}`, [sessionId, email])
      if (s.rows[0]?.skill_modes && typeof s.rows[0].skill_modes === 'object') session = s.rows[0].skill_modes
    }
    return r.rows.map((x: any): UserRelease => {
      const storedMode = isSkillMode(x.pref) ? x.pref : null
      const so = session[String(x.id)]
      const sessionMode = isSkillMode(so) ? so : null
      return {
        id: Number(x.id),
        source: x.source_uri,
        skillName: x.skill_name,
        name: x.name,
        title: x.title,
        description: x.description,
        sha256: x.sha256,
        status: x.status,
        disableModelInvocation: x.disable_model_invocation === true,
        storedMode,
        sessionMode,
        effective: effectiveMode({ disableModelInvocation: x.disable_model_invocation === true }, storedMode, sessionMode),
      }
    })
  }) as Promise<UserRelease[]>
}

/** The pinned text of the given live releases (one transaction). A release withdrawn meanwhile is simply absent. */
export async function getLiveReleaseBodies(email: string, token: string, ids: number[]): Promise<Map<number, { body: string; name: string; title: string; sha256: string }>> {
  ucSkillsDbStats.transactions++
  const out = new Map<number, { body: string; name: string; title: string; sha256: string }>()
  if (!ids.length) return out
  const r = (await withTx(email, token, (c: DbClient) => c.query(`SELECT id, name, title, body, sha256 FROM uc_skill_releases WHERE id = ANY($1::bigint[]) AND status IN ('released', 'changed')`, [ids]), {})) as any
  for (const x of r.rows) out.set(Number(x.id), { body: x.body, name: x.name, title: x.title, sha256: x.sha256 })
  return out
}

/** Sets the caller's default mode for a live release. False when the release is not live (nothing is written). */
export async function setUserSkillMode(email: string, token: string, releaseId: number, mode: SkillMode): Promise<boolean> {
  return withTx(email, token, async (c: DbClient) => {
    const live = await c.query(`SELECT 1 FROM uc_skill_releases WHERE id = $1 AND status IN ('released', 'changed')`, [releaseId])
    if (!live.rows.length) return false
    await c.query(
      `INSERT INTO user_skill_prefs (user_email, release_id, mode, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (user_email, release_id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = NOW()`,
      [email, releaseId, mode]
    )
    return true
  }, {}) as Promise<boolean>
}
