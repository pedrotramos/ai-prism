// Who may read and who may edit an artifact (a deck, a spreadsheet, a document or an image), now that a live share can reach one
// (ui-polish-r3 SH7; the SH5 architect review #1). Two branches, in the SAME shape as the 0027 policies, so the SQL of the app and the
// policies of the database say one thing:
//
//   the session branch   the artifact's chat is one the caller may use: her own, a project chat she belongs to, or a chat that is
//                        shared with her LIVE (the artifact's session id is in aip_my_live_session_ids(rank))
//   the artifact branch  the artifact itself is shared with her LIVE (its id is in aip_my_live_artifact_ids(kind, rank))
//
// Neither live branch joins chat_sessions: a recipient of an artifact-only share cannot read the chat row (title, design system), and
// the studio routes must not need it. The first branch (the chat the caller created or belongs to) still reads it, as the owner can.
//
//   read   (rank 1)  the chat's owner, whoever created the artifact; the artifact's creator in her own personal chat; a member of the
//                    project chat; a live recipient of the chat or of the artifact
//   write  (rank 2)  the chat's owner of a PERSONAL chat, whoever created the artifact (the aips_session_owner_update policy of 0027);
//                    the creator of an artifact in a PROJECT chat she still belongs to (unchanged: another member reads only);
//                    a live recipient with edit or manage
//
// `alias` is the table's alias (or its name inside an UPDATE); `emailParam` the placeholder of the caller's e-mail; `kind` the artifact kind.
// The sets are InitPlans, computed once per statement (ADR 0016).
import { memberOfProjectSql } from '../../ownerScopedWrites.ts'

export type ArtifactKind = 'deck' | 'spreadsheet' | 'document' | 'image'
export const ARTIFACT_TABLE: Readonly<Record<ArtifactKind, string>> = Object.freeze({ deck: 'chat_decks', spreadsheet: 'chat_spreadsheets', document: 'chat_documents', image: 'chat_images' })

const liveChats = (rank: 1 | 2): string => `(SELECT ai_prism.aip_my_live_session_ids(${rank}))::bigint[]`
const liveArtifacts = (kind: ArtifactKind, rank: 1 | 2): string => `(SELECT ai_prism.aip_my_live_artifact_ids('${kind}', ${rank}))::bigint[]`

/** The caller may READ the artifact `alias` (rank 1). */
export function artifactReadSql(alias: string, emailParam: string, kind: ArtifactKind): string {
  return (
    `(EXISTS (SELECT 1 FROM chat_sessions rs WHERE rs.id = ${alias}.session_id AND ` +
    `((rs.project_id IS NULL AND (${alias}.user_email = ${emailParam} OR rs.user_email = ${emailParam})) OR ` +
    `(rs.project_id IS NOT NULL AND ${memberOfProjectSql('rs.project_id')}))) ` +
    `OR ${alias}.session_id = ANY (${liveChats(1)}) OR ${alias}.id = ANY (${liveArtifacts(kind, 1)}))`
  )
}

/** The caller may WRITE the artifact `alias` (rank 2): save it, edit it with the model, hold its AI-edit lease. */
export function artifactWriteSql(alias: string, emailParam: string, kind: ArtifactKind): string {
  return (
    `(EXISTS (SELECT 1 FROM chat_sessions rs WHERE rs.id = ${alias}.session_id AND ` +
    `((rs.project_id IS NULL AND rs.user_email = ${emailParam}) OR ` +
    `(rs.project_id IS NOT NULL AND ${alias}.user_email = ${emailParam} AND ${memberOfProjectSql('rs.project_id')}))) ` +
    `OR ${alias}.session_id = ANY (${liveChats(2)}) OR ${alias}.id = ANY (${liveArtifacts(kind, 2)}))`
  )
}

/** The artifact is shared LIVE with somebody (a valid live share of its chat or of itself): a save then names its base revision (SH4). */
export function liveSharedArtifactSql(alias: string, kind: ArtifactKind): string {
  return (
    `EXISTS (SELECT 1 FROM shares ls WHERE ls.mode = 'live' AND ls.revoked_at IS NULL AND (ls.expires_at IS NULL OR ls.expires_at > now()) AND ` +
    `((ls.kind = 'chat' AND ls.session_id = ${alias}.session_id) OR (ls.kind = 'artifact' AND ls.artifact_kind = '${kind}' AND ls.artifact_id = ${alias}.id)))`
  )
}
