import { liveSessionIdsSql, ownSessionSql, sessionAccessSql, sessionPostSql, sessionSettingsSql } from '../ownerScopedWrites.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { recordEphemeralStarted } from './ephemeral.ts'
import type { Id, Row } from './_internal.ts'

// projectId: a new chat inside that project (W2-3). Row-level security refuses
// it unless the caller is a member (aipj_project_gate); the turn route checks first.
// ephemeral (W3-6): a temporary chat, fixed at creation (never in a project);
// its start is counted in the same transaction (server/db/ephemeral.js).
export async function createSession(
  userEmail: Ident,
  userToken: Ident,
  title: string,
  model: string,
  systemPrompt?: string | null,
  enabledTools: unknown[] = [],
  projectId: Id | null = null,
  ephemeral = false
) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `INSERT INTO chat_sessions (user_email, title, model, system_prompt, enabled_tools, project_id, ephemeral)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [userEmail, title, model, systemPrompt || null, JSON.stringify(enabledTools || []), projectId, ephemeral === true]
    )
    if (ephemeral === true) await recordEphemeralStarted(c)
    return r.rows[0].id
  })
}

const MAX_ATTACHMENT_NAMES_PER_SESSION = 6

export async function listSessions(userEmail: Ident, userToken: Ident, limit = 100) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT s.id, s.title, s.model, s.system_prompt, s.enabled_tools, s.created_at, s.updated_at, s.project_id, s.ephemeral,
              COALESCE(att.names, ARRAY[]::text[]) AS attachment_names
       FROM chat_sessions s
       LEFT JOIN LATERAL (
         SELECT array_agg(DISTINCT n.name) AS names
         FROM chat_messages m
         CROSS JOIN LATERAL jsonb_array_elements(m.attachments::jsonb) AS elem
         CROSS JOIN LATERAL (SELECT CASE jsonb_typeof(elem) WHEN 'string' THEN elem #>> '{}' WHEN 'object' THEN elem ->> 'name' END AS name) n
         WHERE m.session_id = s.id AND m.attachments IS NOT NULL AND n.name IS NOT NULL
       ) att ON true
       WHERE ${ownSessionSql('s', '$1')}
       ORDER BY s.updated_at DESC LIMIT $2`,
      [userEmail, limit]
    )
    return r.rows.map((x: Row) => ({
      id: String(x.id),
      title: x.title,
      model: x.model,
      system_prompt: x.system_prompt,
      enabled_tools: x.enabled_tools || [],
      created_at: x.created_at,
      updated_at: x.updated_at,
      project_id: x.project_id != null ? String(x.project_id) : null,
      ephemeral: x.ephemeral === true,
      attachment_names: (x.attachment_names || []).slice(0, MAX_ATTACHMENT_NAMES_PER_SESSION),
    }))
  })
}

// One chat the caller can use: her own personal chat, or a project chat of a
// project she is a member of (W2-3). `project_id` / `owner_email` (the creator)
// / `role` (the caller's project role) are null for a personal chat.
// SH7: a chat shared LIVE with her is usable too. `share` is null for a chat nobody shares; for a live
// recipient { mode: 'live', myRole: 'view'|'edit'|'manage', owner }; for the creator { mode: 'live',
// myRole: 'owner', recipients: N } while a valid live share of the chat has people on it. `rank` is
// what the turn routes admit by: 1 view, 2 edit, 3 manage (live recipient), 4 the creator of a
// personal chat; null in a project chat (membership decides there).
const LIVE_ROLES = ['view', 'edit', 'manage'] as const
export async function getSession(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT s.id, s.title, s.model, s.system_prompt, s.enabled_tools, s.skill_modes, s.project_id, s.user_email, s.ephemeral,
              CASE WHEN s.project_id IS NOT NULL THEN ai_prism.aip_project_rank(s.project_id) END AS rank,
              CASE WHEN s.project_id IS NULL AND lower(s.user_email) <> lower($2::text) THEN
                CASE WHEN s.id = ANY (${liveSessionIdsSql(3)}) THEN 3 WHEN s.id = ANY (${liveSessionIdsSql(2)}) THEN 2 WHEN s.id = ANY (${liveSessionIdsSql(1)}) THEN 1 END
              END AS live_rank,
              CASE WHEN s.project_id IS NULL AND lower(s.user_email) = lower($2::text) AND ai_prism.aip_sharing_on('live', 'chat') THEN
                (SELECT count(DISTINCT r.kind || ':' || r.principal)::int FROM shares sh JOIN share_recipients r ON r.share_id = sh.id
                  WHERE sh.session_id = s.id AND sh.kind = 'chat' AND sh.mode = 'live' AND sh.revoked_at IS NULL AND (sh.expires_at IS NULL OR sh.expires_at > now())
                    AND sh.created_by = lower($2::text))
              END AS live_people
         FROM chat_sessions s
        WHERE s.id = $1 AND ${sessionAccessSql('s', '$2')}`,
      [sessionId, userEmail]
    )
    if (!r.rows.length) return null
    const x = r.rows[0]
    const inProject = x.project_id != null
    const liveRank = x.live_rank != null ? Number(x.live_rank) : null
    const people = x.live_people != null ? Number(x.live_people) : 0
    const share = liveRank
      ? { mode: 'live' as const, myRole: LIVE_ROLES[liveRank - 1] as (typeof LIVE_ROLES)[number], owner: x.user_email as string }
      : people > 0
        ? { mode: 'live' as const, myRole: 'owner' as const, recipients: people }
        : null
    return {
      share,
      rank: inProject ? null : (liveRank ?? 4),
      id: String(x.id),
      title: x.title,
      model: x.model,
      system_prompt: x.system_prompt,
      enabled_tools: x.enabled_tools || [],
      skill_modes: x.skill_modes || {},
      project_id: inProject ? String(x.project_id) : null,
      ephemeral: x.ephemeral === true,
      owner_email: inProject ? x.user_email : null,
      role: inProject ? ['view', 'manage', 'owner'][Number(x.rank) - 1] || null : null,
    }
  })
}

export async function updateSession(userEmail: Ident, userToken: Ident, sessionId: Id, fields: Record<string, unknown>) {
  const sets: string[] = []
  const vals: unknown[] = []
  let i = 1
  for (const [k, v] of Object.entries(fields)) {
    sets.push(`${k} = $${i++}`)
    vals.push(k === 'enabled_tools' ? JSON.stringify(v || []) : k === 'skill_modes' ? JSON.stringify(v || {}) : v)
  }
  if (!sets.length) return 0
  sets.push(`updated_at = NOW()`)
  vals.push(sessionId, userEmail)
  // the creator, or (SH7) a live recipient with manage: the settings are rank 3. Returns the rows changed (0 when the caller may not)
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `UPDATE chat_sessions SET ${sets.join(', ')} WHERE id = $${i++} AND ${sessionSettingsSql('chat_sessions', `$${i}`)}`,
      vals
    )
    return r.rowCount || 0
  })
}

export async function touchSession(userEmail: Ident, userToken: Ident, sessionId: Id) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(`UPDATE chat_sessions SET updated_at = NOW() WHERE id = $1 AND ${sessionPostSql('chat_sessions', '$2')}`, [
      sessionId,
      userEmail,
    ])
  })
}

/** Deletes the chat when the caller is its creator (D83: only the owner deletes). Returns the rows deleted: 0 for anybody else, a live manager included. */
export async function deleteSession(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`DELETE FROM chat_sessions WHERE id = $1 AND ${ownSessionSql('chat_sessions', '$2')}`, [
      sessionId,
      userEmail,
    ])
    return r.rowCount || 0
  })
}
