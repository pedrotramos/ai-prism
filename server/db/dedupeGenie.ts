// The owner command behind the refusal of the 0020 rollback (ui-polish-r3, SH1 C7): `node scripts/migrate.mjs dedupe-genie-conversations`.
//
// 0020 keys a Genie conversation by (session, space, USER); the rollback restores the old key (session, space), which cannot hold
// the rows of several users for one space, so the `down` refuses while any exist (a migration is DDL only: it never deletes rows).
// This command resolves them, in the owner-command pattern of backfill-usage: as the owner, inside ONE transaction, it switches
// FORCE ROW LEVEL SECURITY off on the two tables it touches (it reads every user's rows, which the policies deny even to the
// owner), keeps ONE row per (session, space) and switches FORCE back on. The kept row is the chat creator's (user_email NULL, or
// equal to the session's user_email), else the most recently updated. The deleted conversations are only Genie's own thread ids:
// the next turn of that user simply starts a new Genie conversation. It prints counts only, never ids or e-mails.
//
// ACCESS EXCLUSIVE on chat_genie_conversations and chat_sessions until COMMIT: run it off-hours, right before the rollback.
// No owner rights → it refuses, changing nothing. Idempotent: a second run finds nothing.
import { consoleLogger } from '../log.ts'
import type { DbClient } from './pool.ts'
import { ownerRoleName } from './grants.ts'

export const DEDUPE_GENIE_TABLES = Object.freeze(['chat_genie_conversations', 'chat_sessions'])
const LOCK_TIMEOUT = '10s'

type Row = Record<string, any> // any: a row of an ad-hoc query; the callers read named columns
const one = async (c: DbClient, sql: string, params?: unknown[]): Promise<Row> => (await c.query(sql, params)).rows[0] as Row

/** Returns { groups, removed }: chats-and-spaces that held several rows, and the rows removed. */
export async function dedupeGenieConversations(
  c: DbClient,
  { owner = ownerRoleName(), log = consoleLogger }: { owner?: string; log?: { log: (...a: unknown[]) => void } } = {}
): Promise<{ groups: number; removed: number }> {
  await c.query('SET search_path TO ai_prism, public')
  await c.query('BEGIN')
  try {
    await c.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`)
    const canSet = await one(
      c,
      `SELECT EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                       WHERE g.rolname = $1 AND m.member = (SELECT oid FROM pg_roles WHERE rolname = current_user)
                         AND m.set_option) AS ok`,
      [owner]
    )
    if (canSet.ok) await c.query(`SET LOCAL ROLE "${owner.replace(/"/g, '""')}"`)
    const rights = await one(
      c,
      `SELECT bool_and(pg_has_role(current_user, c.relowner, 'USAGE')) AS ok
         FROM pg_class c WHERE c.relnamespace = to_regnamespace('ai_prism') AND c.relname = ANY ($1)`,
      [DEDUPE_GENIE_TABLES]
    )
    if (!rights?.ok) {
      throw new Error(
        `dedupe-genie-conversations: ${(await one(c, 'SELECT current_user AS me')).me} does not own ${DEDUPE_GENIE_TABLES.join(', ')} ` +
          '(run it as the deploying identity, a member of the owner role)'
      )
    }
    for (const t of DEDUPE_GENIE_TABLES) await c.query(`ALTER TABLE ai_prism.${t} NO FORCE ROW LEVEL SECURITY`)
    const groups = Number(
      (await one(c, `SELECT count(*)::int AS n FROM (SELECT 1 FROM chat_genie_conversations GROUP BY session_id, space_id HAVING count(*) > 1) x`)).n
    )
    let removed = 0
    if (groups) {
      const r = await c.query(
        `WITH ranked AS (
           SELECT g.ctid AS ct,
                  row_number() OVER (
                    PARTITION BY g.session_id, g.space_id
                    ORDER BY (g.user_email IS NULL OR g.user_email = lower(s.user_email)) DESC, g.updated_at DESC NULLS LAST
                  ) AS rn
             FROM chat_genie_conversations g JOIN chat_sessions s ON s.id = g.session_id
         )
         DELETE FROM chat_genie_conversations g USING ranked r WHERE g.ctid = r.ct AND r.rn > 1`
      )
      removed = r.rowCount ?? 0
    }
    for (const t of DEDUPE_GENIE_TABLES) await c.query(`ALTER TABLE ai_prism.${t} FORCE ROW LEVEL SECURITY`)
    await c.query('COMMIT')
    log.log(`dedupe-genie-conversations: ${removed} rows removed from ${groups} chat/space pairs`)
    return { groups, removed }
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    throw e
  }
}
