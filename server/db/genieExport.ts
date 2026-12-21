// The stored side of the full Genie result export (item 34, migration 0035): the refs of a tool call, read for an export.
//
// Access (D23/D24): the chat's creator for a personal chat, and any CURRENT member of the project for a project chat, each with HER OWN
// identity (the route then runs the statement with the caller's token, never the creator's). A recipient of a live share of a personal
// chat is NOT admitted: this is sessionAccessSql without its live branch, on purpose. A stranger, a missing call and a call with no
// refs all answer the same null, so nothing tells them apart. One withTx transaction as the caller: RLS binds it too.
import { withTx } from './pool.ts'
import type { Ident } from './pool.ts'
import { memberOfProjectSql } from '../ownerScopedWrites.ts'
import type { ToolResultRefs } from '../domains/genie/genieExport.ts'

/** The chat is the caller's own personal chat, or a project chat of a project she belongs to (no live-share branch). */
export function exportSessionSql(alias: string, emailParam: string): string {
  return `((${alias}.project_id IS NULL AND ${alias}.user_email = ${emailParam}) OR ` +
    `(${alias}.project_id IS NOT NULL AND ${memberOfProjectSql(`${alias}.project_id`)}))`
}

export interface ExportableToolCall {
  refs: ToolResultRefs
  /** the chat title, for the file name */
  title: string | null
}

export async function getExportableToolCall(userEmail: Ident, userToken: Ident, sessionId: unknown, messageId: unknown, callId: unknown): Promise<ExportableToolCall | null> {
  if (sessionId == null || messageId == null || callId == null) return null
  return withTx(userEmail, userToken, async (c) => {
    const r = await c.query(
      `SELECT t.result_refs, s.title
         FROM chat_tool_calls t
         JOIN chat_messages m ON m.id = t.message_id AND m.session_id = $1
         JOIN chat_sessions s ON s.id = m.session_id AND ${exportSessionSql('s', '$4')}
        WHERE t.message_id = $2 AND t.call_id = $3 AND t.result_refs IS NOT NULL
        LIMIT 1`,
      [sessionId, messageId, callId, userEmail]
    )
    const row = r.rows[0]
    if (!row) return null
    return { refs: row.result_refs as ToolResultRefs, title: typeof row.title === 'string' ? row.title : null }
  })
}
