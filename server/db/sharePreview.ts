// The data sources of a chat, read for the disclosure before it is exposed to other people (ui-polish-r3, D84).
// Used by GET /api/shares/preview and by the "move into a project" acknowledgment (server/db/projects.ts).
//
// Reads the answers' `sources` (migration 0018) and, for an answer without them, the NAMES of its tool calls. It never selects a
// payload (arguments, result), a message body or a row of data: server/dataSources.ts keeps kinds, labels and counts.
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { summarizeDataSources } from '../dataSources.ts'
import type { DataSource } from '../dataSources.ts'
import { ownSessionSql } from '../ownerScopedWrites.ts'
import { readSharingPolicy } from '../domains/artifacts/sharingPolicy.ts'
import type { SharingPolicy } from '../domains/artifacts/sharingPolicy.ts'

type Id = unknown

/**
 * The data sources of a chat the caller CREATED (and, if it is in a project, is still a member of), or null when it is not his:
 * a missing chat, another user's chat and a chat of a project he left look the same. `c` is an open transaction as the caller.
 */
export async function sessionDataSources(c: DbClient, userEmail: Ident, sessionId: Id): Promise<DataSource[] | null> {
  const own = await c.query(`SELECT 1 FROM chat_sessions s WHERE s.id = $1 AND ${ownSessionSql('s', '$2')}`, [sessionId, userEmail])
  if (!own.rows.length) return null
  return dataSourcesOfSession(c, sessionId)
}

/**
 * The data sources of a chat the caller has ALREADY been authorized to share (the share routes check the owner, or a project manager
 * of a project chat, before calling this). Same reading as sessionDataSources, without its creator-only check.
 */
export async function dataSourcesOfSession(c: DbClient, sessionId: Id): Promise<DataSource[]> {
  // EVERY variant, not only the active one: the version carousel sends each sibling (with its tool calls) to whoever reads the
  // chat, so data fetched in a regenerated-away variant is exposed too and must be disclosed (C5). A slot (variant_group) is ONE
  // answer: its variants are merged before counting, so a source counts once per slot, not once per row.
  const r = await c.query(
    `SELECT coalesce(m.variant_group, m.id) AS slot, m.sources,
            CASE WHEN m.sources IS NULL THEN
              (SELECT jsonb_agg(jsonb_build_object('name', tc.tool_name, 'label', tc.tool_label) ORDER BY tc.seq)
                 FROM chat_tool_calls tc WHERE tc.message_id = m.id)
            END AS tools
       FROM chat_messages m
      WHERE m.session_id = $1
      ORDER BY m.id`,
    [sessionId]
  )
  const slots = new Map<string, { sources: unknown[]; tool_calls: unknown[] }>()
  for (const x of r.rows as { slot: unknown; sources: unknown; tools: unknown }[]) {
    const key = String(x.slot)
    const slot = slots.get(key) || { sources: [], tool_calls: [] }
    if (Array.isArray(x.sources)) slot.sources.push(...x.sources)
    if (Array.isArray(x.tools)) slot.tool_calls.push(...x.tools)
    slots.set(key, slot)
  }
  // a variant with sources reads from them, one without from the names of its tool calls (the two never double-count a variant)
  return summarizeDataSources([...slots.values()].flatMap((x) => [x.sources.length ? { sources: x.sources } : null, x.tool_calls.length ? { tool_calls: x.tool_calls } : null].filter(Boolean)) as never)
}

export interface SharePreview {
  dataSources: DataSource[]
  requiresAcknowledgment: boolean
  /** The admin policy the dialog's wording depends on: who will see the raw tool payloads of a shared chat. */
  sharedToolPayloads: SharingPolicy['sharedToolPayloads']
}

/** The preview of the caller's own chat, or null (404 for the route). */
export async function previewSession(userEmail: Ident, userToken: Ident, sessionId: Id): Promise<SharePreview | null> {
  return withTx(userEmail, userToken, async (c) => {
    const dataSources = await sessionDataSources(c, userEmail, sessionId)
    if (!dataSources) return null
    return { dataSources, requiresAcknowledgment: dataSources.some((d) => d.obo), sharedToolPayloads: (await readSharingPolicy(c)).sharedToolPayloads }
  })
}
