import { setOwnedSkillEmbedding } from '../ownerScopedWrites.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { recordAdminAction } from '../audit.ts'
import type { Id, Row } from './_internal.ts'

// ---- authored skills ----------------------------------------------------
function shapeSkill(x: Row) {
  return {
    id: String(x.id),
    scope: x.scope,
    ownerEmail: x.owner_email || null,
    name: x.name,
    title: x.title,
    description: x.description,
    body: x.body,
    triggers: Array.isArray(x.triggers) ? x.triggers : [],
    embedding: x.embedding || null,
    source: x.source || 'write',
    enabled: !!x.enabled,
    createdBy: x.created_by || '',
    updatedAt: x.updated_at,
  }
}

// Every skill this user can see: all global skills ∪ their own. `includeBody`
// false trims the (large) body/embedding for list views; the router needs
// them, the settings list doesn't.
export async function listSkills(userEmail: Ident, userToken: Ident, { includeBody = true } = {}) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const cols = includeBody
      ? `id, scope, owner_email, name, title, description, body, triggers, embedding, source, enabled, created_by, updated_at`
      : `id, scope, owner_email, name, title, description, '' AS body, triggers, NULL AS embedding, source, enabled, created_by, updated_at`
    const r = await c.query(
      `SELECT ${cols} FROM skills
        WHERE scope = 'global' OR (scope = 'user' AND owner_email = $1)
        ORDER BY scope DESC, updated_at DESC`,
      [userEmail]
    )
    return r.rows.map(shapeSkill)
  })
}

export async function getSkill(userEmail: Ident, userToken: Ident, id: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT id, scope, owner_email, name, title, description, body, triggers, embedding, source, enabled, created_by, updated_at
         FROM skills WHERE id = $1 AND (scope = 'global' OR (scope = 'user' AND owner_email = $2))`,
      [id, userEmail]
    )
    return r.rows.length ? shapeSkill(r.rows[0]) : null
  })
}

// Insert or update a skill. `scope` decides ownership: 'global' rows have a
// NULL owner (the caller must be admin — enforced at the route); 'user' rows
// belong to the caller. Returns the row's id.
export async function upsertSkill(
  userEmail: Ident,
  userToken: Ident,
  {
    id,
    scope,
    name,
    title,
    description,
    body,
    triggers,
    source,
    enabled,
  }: { id?: Id | null; scope?: string; name: string; title: string; description: string; body: string; triggers?: unknown; source?: string; enabled?: boolean },
  { admin = false }: { admin?: boolean } = {}
) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const owner = scope === 'global' ? null : userEmail
    const trig = JSON.stringify(Array.isArray(triggers) ? triggers : [])
    if (id) {
      // update in place, but only a row the caller may touch (own user row, or
      // any global row when this is a global-scoped call from an admin route)
      const r = await c.query(
        `UPDATE skills SET name=$3, title=$4, description=$5, body=$6, triggers=$7::jsonb,
           enabled=$8, embedding=NULL, updated_at=NOW()
         WHERE id=$1 AND (
           (scope='user' AND owner_email=$2) OR (scope='global' AND $9='global')
         )
         RETURNING id`,
        [id, userEmail, name, title, description, body, trig, enabled !== false, scope]
      )
      if (r.rows[0] && scope === 'global') {
        await recordAdminAction(c, userEmail, { action: 'skill.upsert', target: `skill:${r.rows[0].id}`, details: { name, enabled: enabled !== false } })
      }
      return r.rows[0] ? String(r.rows[0].id) : null
    }
    const r = await c.query(
      `INSERT INTO skills (scope, owner_email, name, title, description, body, triggers, source, enabled, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10) RETURNING id`,
      [scope || 'user', owner, name, title, description, body, trig, source || 'write', enabled !== false, userEmail]
    )
    if (scope === 'global') {
      await recordAdminAction(c, userEmail, { action: 'skill.upsert', target: `skill:${r.rows[0].id}`, details: { name, enabled: enabled !== false, created: true } })
    }
    return String(r.rows[0].id)
  }, { admin })
}

export async function setSkillEmbedding(userEmail: Ident, userToken: Ident, id: Id, vec: unknown, { admin = false }: { admin?: boolean } = {}) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await setOwnedSkillEmbedding(c, userEmail, id, vec)
  }, { admin })
}

export async function deleteSkill(userEmail: Ident, userToken: Ident, id: Id, { allowGlobal = false } = {}) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `DELETE FROM skills
         WHERE id = $1 AND ((scope='user' AND owner_email=$2) OR (scope='global' AND $3))
       RETURNING id, scope, name`,
      [id, userEmail, allowGlobal]
    )
    if (r.rows[0]?.scope === 'global') {
      await recordAdminAction(c, userEmail, { action: 'skill.delete', target: `skill:${id}`, details: { name: r.rows[0].name } })
    }
    return r.rows.length > 0
  }, { admin: allowGlobal === true })
}
