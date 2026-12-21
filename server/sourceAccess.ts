// sourceRank: the caller's rank on a chat or an artifact that is (or may be) shared LIVE (ui-polish-r3 SH7, the SH5 architect review:
// "Do not reuse shareRank for source routes").
//
//   shareRank(email, token, { token })      the rank on a SHARE: its owner is the share's creator (server/domains/artifacts/shareAccess.ts)
//   sourceRank(email, token, target)        the rank on the SOURCE the share points at:
//        0 none, 1 view, 2 edit, 3 manage (the highest valid live rank over the source, capped by sharing.maxRole), 4 the chat's creator
//
// The two owners coincide for live shares only because aips_insert forces `created_by` to be the chat's creator (D88); a route about a chat
// or an artifact asks THIS, a route about a share asks shareRank. The rank of a project member is not here: a live share never reaches a project chat.
//   target { sessionId }                   a chat: the live chat shares that cover it (the creator is 4)
//   target { artifact: { kind, id } }      an artifact: the live artifact shares that name it, and the live chat shares that cover its chat
//                                          (the creator of the artifact's chat is 4)
// A target that is not well formed ranks 0 without a query. Read through withTx, so row-level security applies.
import { withTx } from './db/pool.ts'
import type { DbClient, Ident } from './db/pool.ts'
import { ARTIFACT_TABLE } from './domains/artifacts/artifactAccess.ts'
import type { ArtifactKind } from './domains/artifacts/artifactAccess.ts'

export type SourceTarget = { sessionId: string } | { artifact: { kind: ArtifactKind; id: string } }
const ID_RE = /^[0-9]{1,18}$/

const live = (n: 1 | 2 | 3) => `(SELECT ai_prism.aip_my_live_session_ids(${n}))::bigint[]`
const rankOf = (idExpr: string, sets: (n: 1 | 2 | 3) => string): string =>
  `CASE WHEN ${idExpr} = ANY (${sets(3)}) THEN 3 WHEN ${idExpr} = ANY (${sets(2)}) THEN 2 WHEN ${idExpr} = ANY (${sets(1)}) THEN 1 ELSE 0 END`

export async function sourceRank(userEmail: Ident, userToken: Ident, target: SourceTarget | null | undefined, c?: DbClient): Promise<number> {
  const t = target as { sessionId?: unknown; artifact?: { kind?: unknown; id?: unknown } } | null | undefined
  let run: ((client: DbClient) => Promise<number>) | null = null
  if (t && typeof t.sessionId === 'string' && ID_RE.test(t.sessionId)) {
    const sid = t.sessionId
    run = async (client) => {
      const r = await client.query(
        `SELECT GREATEST(${rankOf('$1::bigint', live)}, CASE WHEN EXISTS (SELECT 1 FROM chat_sessions s WHERE s.id = $1 AND s.project_id IS NULL AND lower(s.user_email) = lower($2::text)) THEN 4 ELSE 0 END) AS rank`,
        [sid, userEmail]
      )
      return Number(r.rows[0]?.rank || 0)
    }
  } else if (t?.artifact && typeof t.artifact.kind === 'string' && Object.hasOwn(ARTIFACT_TABLE, t.artifact.kind) && typeof t.artifact.id === 'string' && ID_RE.test(t.artifact.id)) {
    const table = ARTIFACT_TABLE[t.artifact.kind as ArtifactKind]
    const kind = t.artifact.kind
    const id = t.artifact.id
    run = async (client) => {
      const r = await client.query(
        `SELECT GREATEST(
                  ${rankOf('a.id', (n) => `(SELECT ai_prism.aip_my_live_artifact_ids('${kind}', ${n}))::bigint[]`)},
                  ${rankOf('a.session_id', live)},
                  CASE WHEN EXISTS (SELECT 1 FROM chat_sessions s WHERE s.id = a.session_id AND s.project_id IS NULL AND lower(s.user_email) = lower($2::text)) THEN 4 ELSE 0 END) AS rank
           FROM ${table} a WHERE a.id = $1`,
        [id, userEmail]
      )
      return Number(r.rows[0]?.rank || 0)
    }
  }
  if (!run) return 0
  return c ? run(c) : withTx(userEmail, userToken, run)
}
