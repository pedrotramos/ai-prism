import { activateOwnedVariantGroup, insertOwnedMessage, insertOwnedToolCalls, setOwnedMessageModelRoute, historyWriteSql, sessionAccessSql, sessionPostSql } from '../ownerScopedWrites.ts'
import { persistableAgentMeta } from '../domains/agents/agents/agentMeta.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { authorOfMessage, payloadHiddenFor } from '../domains/chat/toolPayloads.ts'
import { summarizeRefs, genieFullExportEnabled } from '../domains/genie/genieExport.ts'
import type { Id, Row } from './_internal.ts'

/**
 * Inserts a message. Pass `variantGroup` (the original message's id) to add a
 * regenerated variant to an existing slot — the new row becomes the active
 * one and every sibling in that group is deactivated. Omit it for a normal
 * new message, which becomes its own single-variant group.
 */
export async function addMessage(userEmail: Ident, userToken: Ident, msg: Parameters<typeof insertOwnedMessage>[2]) {
  // ownership is inherited from the session: see insertOwnedMessage
  return withTx(userEmail, userToken, (c: DbClient) => insertOwnedMessage(c, userEmail, msg))
}

/** The routing record of a message the caller owns, written after its commit (a shadow router that answered late). */
export async function setMessageModelRoute(userEmail: Ident, userToken: Ident, messageId: Id, route: unknown): Promise<number> {
  return withTx(userEmail, userToken, (c: DbClient) => setOwnedMessageModelRoute(c, userEmail, messageId, route))
}

// Raw row lookup for a single message — used by the edit endpoint to verify
// role/ownership and to carry over the variant_group + attachment tail.
export async function getMessageRaw(userEmail: Ident, userToken: Ident, messageId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT m.session_id, m.role, m.content, m.attachments, m.variant_group FROM chat_messages m
       JOIN chat_sessions s ON s.id = m.session_id AND ${sessionAccessSql('s', '$2')}
       WHERE m.id = $1`,
      [messageId, userEmail]
    )
    if (!r.rows.length) return null
    const x = r.rows[0]
    return {
      sessionId: String(x.session_id),
      role: x.role,
      content: x.content,
      attachments: x.attachments,
      variantGroup: String(x.variant_group),
    }
  })
}

// Returns the parsed blocks array stored on a message (or null).
export async function getMessageBlocks(userEmail: Ident, userToken: Ident, messageId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT m.blocks FROM chat_messages m
       JOIN chat_sessions s ON s.id = m.session_id AND ${sessionAccessSql('s', '$2')}
       WHERE m.id = $1`,
      [messageId, userEmail]
    )
    return r.rows.length ? r.rows[0].blocks || null : null
  })
}

// Persists answers into a `deck-questions` block stored on a message's blocks
// JSONB. Answers are stamped onto the first deck-questions block found (there's
// only ever one per message). Returns the updated blocks array, or null if the
// message has no such block. `answersMap` is already sanitized by the caller.
export async function setDeckQuestionsAnswers(userEmail: Ident, userToken: Ident, messageId: Id, answersMap: unknown, answeredAt: unknown) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    // only read/write a message whose session belongs to the caller
    const r = await c.query(
      `SELECT m.blocks FROM chat_messages m
       JOIN chat_sessions s ON s.id = m.session_id AND ${historyWriteSql('s', '$2')}
       WHERE m.id = $1`,
      [messageId, userEmail]
    )
    if (!r.rows.length || !r.rows[0].blocks) return null
    const blocks = r.rows[0].blocks
    let touched = false
    for (const b of blocks) {
      if (b && b.type === 'deck-questions') {
        b.answers = answersMap
        b.answeredAt = answeredAt
        touched = true
        break
      }
    }
    if (!touched) return null
    // the WHERE still re-checks ownership so a concurrent session move can't slip
    // the write onto another user's row between the SELECT and the UPDATE
    await c.query(
      `UPDATE chat_messages m SET blocks = $2
       FROM chat_sessions s
       WHERE m.id = $1 AND s.id = m.session_id AND ${historyWriteSql('s', '$3')}`,
      [messageId, JSON.stringify(blocks), userEmail]
    )
    return blocks
  })
}

// Marks one specific variant as the active one for its slot — used when the
// user navigates the version carousel to a message other than the latest.
export async function activateVariant(userEmail: Ident, userToken: Ident, messageId: Id) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    // resolve the variant group only for a message in the caller's own session,
    // so the subsequent UPDATE can't flip the active variant in someone else's
    // thread by targeting a guessed message id
    const r = await c.query(
      `SELECT m.variant_group FROM chat_messages m
       JOIN chat_sessions s ON s.id = m.session_id AND ${historyWriteSql('s', '$2')}
       WHERE m.id = $1`,
      [messageId, userEmail]
    )
    if (!r.rows.length) return
    await activateOwnedVariantGroup(c, userEmail, messageId, r.rows[0].variant_group)
  })
}

// Shared by listMessages (full thread) and listMessagesBeforeMessage (history
// for a regeneration): fetches every row, attaches tool-call traces, then
// keeps only the active variant per slot — optionally cut off before a given
// slot — ordered by slot position rather than row id (see note below).
export async function fetchActiveMessages(c: DbClient, sessionId: Id, userEmail: Ident, { beforeVariantGroup }: { beforeVariantGroup?: unknown } = {}) {
  // ownership is enforced by joining chat_messages back to its parent session:
  // rows surface only when the session belongs to userEmail. Without this an
  // authenticated user could read another user's thread (messages + tool
  // traces) by passing a guessed session id — chat_messages carries no
  // user_email column of its own, and every user shares one PG identity.
  const r = await c.query(
    `SELECT m.id, m.role, m.content, m.attachments, m.model, m.prompt_tokens, m.completion_tokens, m.blocks, m.variant_group, m.active, m.created_at, m.media_processing, m.intent_classify, m.reasoning, m.sources, m.uc_skills, m.sent_by, m.cost_usd, m.model_route,
            s.user_email AS session_owner, s.project_id AS session_project,
            t.turn_usd, t.overhead_usd, t.unpriced_calls
     FROM chat_messages m
     JOIN chat_sessions s ON s.id = m.session_id AND ${sessionAccessSql('s', '$2')}
     -- the whole turn of an answer (0058): its model calls plus that turn's overhead, from the CALLER's own ledger rows
     -- (a live-share viewer or a project member has none of the owner's: the footer then falls back to cost_usd)
     LEFT JOIN (
       SELECT turn_id, SUM(cost_usd)::float8 AS turn_usd,
              COALESCE(SUM(cost_usd) FILTER (WHERE kind NOT IN ('chat', 'scheduled')), 0)::float8 AS overhead_usd,
              COUNT(*) FILTER (WHERE cost_usd IS NULL)::int AS unpriced_calls
         FROM usage_ledger WHERE session_id = $1 AND user_email = $2 AND turn_id IS NOT NULL GROUP BY turn_id
     ) t ON t.turn_id = m.turn_id AND m.role = 'assistant'
     WHERE m.session_id = $1 ORDER BY m.id ASC`,
    [sessionId, userEmail]
  )
  const ids = r.rows.map((x: Row) => x.id)
  const toolsByMessage = new Map<unknown, unknown[]>()
  // D84 (author-only, server/domains/chat/toolPayloads.ts): the raw payload (arguments and result) of a tool call is returned only for the
  // turns the CALLER sent; the call itself (name, label, status) is still listed.
  const authorOf = new Map<unknown, string>(r.rows.map((x: Row) => [x.id, authorOfMessage(x)]))
  if (ids.length) {
    const tr = await c.query(
      // MCP Apps: the HTML is never selected here, only whether there is an App, its service and the domains it declared
      `SELECT id, message_id, call_id, tool_name, tool_label, arguments, result, status, duration_ms, result_refs, agent_meta,
              (ui_resource IS NOT NULL) AS has_ui, ui_resource->>'serviceName' AS ui_service, ui_resource->'csp' AS ui_csp
       FROM chat_tool_calls WHERE message_id = ANY($1) ORDER BY message_id, seq ASC`,
      [ids]
    )
    const hiddenFor = await payloadHiddenFor(c, userEmail, new Set(tr.rows.map((t: Row) => t.message_id)), authorOf)
    // item 34: who may export a result (server/db/genieExport.ts): the creator of a personal chat, any member of a project chat. A live-share
    // recipient is shown no button. Only a summary goes out (columns, rows, deep link), NEVER the stored SQL.
    // With the feature off (D31) no tool call carries exportRefs, so the client has nothing to show: the route answers 404 anyway.
    const exportable = new Set(genieFullExportEnabled() ? r.rows.filter((x: Row) => x.session_project != null || x.session_owner === userEmail).map((x: Row) => x.id) : [])
    for (const t of tr.rows) {
      const list = toolsByMessage.get(t.message_id) || []
      const hidden = hiddenFor(t.message_id)
      const exportRefs = exportable.has(t.message_id) ? summarizeRefs(t.result_refs) : null
      list.push({
        id: t.call_id,
        name: t.tool_name,
        label: t.tool_label,
        args: hidden ? null : t.arguments,
        result: hidden ? null : t.result,
        ...(hidden ? { payloadHidden: true } : {}),
        ...(exportRefs ? { exportRefs } : {}),
        // agents-t11 (0050): the "Autorizar" card of an A2A agent that needs the user's sign-in; re-validated on read, a hand-edited row is never trusted
        ...(persistableAgentMeta(t.agent_meta) ? { meta: persistableAgentMeta(t.agent_meta) } : {}),
        status: t.status,
        durationMs: t.duration_ms,
        hasUi: t.has_ui === true,
        ...(t.has_ui === true ? { uiServiceName: t.ui_service, uiToolCallId: String(t.id), uiCsp: t.ui_csp } : {}),
      })
      toolsByMessage.set(t.message_id, list)
    }
  }

  // a chat other people read: in a project, or with more than one author. A summary of it is replayed to everyone, so compaction
  // never carries a payload (server/domains/chat/compaction.ts); `shared` tells it so
  const sharedChat = r.rows.some((x: Row) => x.session_project != null) || new Set(authorOf.values()).size > 1
  const toShape = (x: Row) => ({
    ...(sharedChat ? { shared: true } : {}),
    id: String(x.id),
    role: x.role,
    content: x.content,
    attachments: x.attachments,
    model: x.model,
    prompt_tokens: x.prompt_tokens,
    completion_tokens: x.completion_tokens,
    blocks: x.blocks || null,
    tool_calls: toolsByMessage.get(x.id) || null,
    created_at: x.created_at,
    media_processing: x.media_processing || null,
    intent_classify: x.intent_classify || null,
    reasoning: x.reasoning || null,
    sources: x.sources || null,
    uc_skills: x.uc_skills || null,
    // the smart-routing record of the answer (0037); null for a message without one
    // owner-only: the routing record is the owner's disclosure; a live-share viewer or a project member reads the answer, not how it was routed
    model_route: x.session_owner === userEmail ? x.model_route || null : null,
    sent_by: x.sent_by ?? null,
    // what the ledger priced this answer at (NUMERIC arrives as a string); null = no stored figure (older message, unpriced model)
    cost_usd: x.cost_usd != null ? Number(x.cost_usd) : null,
    // the answer's whole turn (0058): answer + that turn's overhead, the overhead alone and how many calls had no price; null = no ledger rows
    // of the caller's for this turn (older message, another user's chat)
    turn_cost_usd: x.turn_usd != null ? Number(x.turn_usd) : null,
    turn_overhead_usd: x.turn_usd != null ? Number(x.overhead_usd) : null,
    turn_unpriced_calls: x.turn_usd != null ? Number(x.unpriced_calls) : null,
  })

  // group every row (active or not) by slot, so each active row can carry
  // its sibling variants for the frontend's version carousel
  const groups = new Map<unknown, Row[]>()
  for (const x of r.rows) {
    const g = x.variant_group ?? x.id
    if (!groups.has(g)) groups.set(g, [])
    ;(groups.get(g) as Row[]).push(x)
  }

  // active rows are ordered by their *slot* (variant_group), not by their own
  // id — a regenerated row's id is always the newest in the table, but it
  // must still render at the original position in the conversation
  let activeRows: Row[] = r.rows.filter((x: Row) => x.active)
  if (beforeVariantGroup != null) {
    activeRows = activeRows.filter((x: Row) => Number(x.variant_group ?? x.id) < Number(beforeVariantGroup))
  }
  activeRows.sort((a: Row, b: Row) => Number(a.variant_group ?? a.id) - Number(b.variant_group ?? b.id))

  return activeRows.map((x: Row) => {
    const shaped: ReturnType<typeof toShape> & { variants?: unknown[] } = toShape(x)
    const siblings = groups.get(x.variant_group ?? x.id)
    if (siblings && siblings.length > 1) shaped.variants = siblings.map(toShape)
    return shaped
  })
}

export async function listMessages(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, (c: DbClient) => fetchActiveMessages(c, sessionId, userEmail))
}

// Compactions of one session, oldest first (see chat_compactions in runSchemaDdl).
// Ownership: joined to chat_sessions on user_email, like every other read.
export async function listCompactions(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT k.id, k.upto_message_id, k.content, k.model, k.auto, k.messages, k.tokens_before,
              k.tokens_after, k.instructions, k.prompt_tokens, k.completion_tokens, k.created_at, k.payload_free
       FROM chat_compactions k
       JOIN chat_sessions s ON s.id = k.session_id AND ${sessionAccessSql('s', '$2')}
       WHERE k.session_id = $1
         -- D84: a summary made while the chat was personal carries its owner's raw tool results (payload_free = false, and every
         -- row from before 0020). Once the chat is in a project it is read by nobody: not as a divider (the messages API), not in a
         -- replay, and not folded into the next summary. It stays stored; the next compaction is payload-free.
         AND (k.payload_free OR s.project_id IS NULL)
       ORDER BY k.id ASC`,
      [sessionId, userEmail]
    )
    return r.rows.map((x: Row) => ({
      id: String(x.id),
      uptoMessageId: String(x.upto_message_id),
      content: x.content,
      model: x.model,
      auto: !!x.auto,
      messages: x.messages,
      tokensBefore: x.tokens_before,
      tokensAfter: x.tokens_after,
      instructions: x.instructions || '',
      promptTokens: x.prompt_tokens,
      completionTokens: x.completion_tokens,
      created_at: x.created_at,
      payloadFree: x.payload_free === true,
    }))
  })
}

// Saves a compaction anchored at `uptoMessageId`. The INSERT ... SELECT only
// materializes when the session belongs to the caller AND the anchor message is
// in that session, so a guessed id can't attach a summary to someone else's thread.
export async function insertCompaction(
  userEmail: Ident,
  userToken: Ident,
  sessionId: Id,
  row: Record<string, unknown> // the caller (compaction.ts) hands over its whole row; only the compaction fields are stored
) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `INSERT INTO chat_compactions
         (session_id, upto_message_id, content, model, auto, messages, tokens_before, tokens_after, instructions, prompt_tokens, completion_tokens, payload_free)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
              -- built from a shared thread (compaction.ts sets it), or the chat is in a project now: either way no payload went in
              ($13::boolean OR EXISTS (SELECT 1 FROM chat_sessions ps WHERE ps.id = $1 AND ps.project_id IS NOT NULL))
       WHERE EXISTS (SELECT 1 FROM chat_sessions s WHERE s.id = $1 AND ${sessionPostSql('s', '$12')})
         AND EXISTS (SELECT 1 FROM chat_messages WHERE id = $2 AND session_id = $1)
       RETURNING id, created_at`,
      [
        sessionId,
        row.uptoMessageId,
        row.content,
        row.model ?? null,
        !!row.auto,
        row.messages ?? 0,
        row.tokensBefore ?? null,
        row.tokensAfter ?? null,
        row.instructions || null,
        row.promptTokens ?? null,
        row.completionTokens ?? null,
        userEmail,
        row.payloadFree === true,
      ]
    )
    if (!r.rows[0]) throw new Error('compaction: sessão ou mensagem não encontrada')
    return { ...row, id: String(r.rows[0].id), created_at: r.rows[0].created_at }
  })
}

// Conversation history strictly before the slot `messageId` belongs to — what
// the model should see when regenerating that slot. Returns the resolved
// `variantGroup` too, since addMessage needs it to file the new variant into
// the same slot.
export async function listMessagesBeforeMessage(userEmail: Ident, userToken: Ident, sessionId: Id, messageId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    // scope the slot lookup to a session the caller owns (join to chat_sessions)
    // so a regenerate can't be aimed at someone else's message id
    const g = await c.query(
      `SELECT m.variant_group FROM chat_messages m
       JOIN chat_sessions s ON s.id = m.session_id AND ${sessionAccessSql('s', '$3')}
       WHERE m.id = $1 AND m.session_id = $2`,
      [messageId, sessionId, userEmail]
    )
    if (!g.rows.length) return { variantGroup: null, messages: [] }
    const variantGroup = g.rows[0].variant_group
    const messages = await fetchActiveMessages(c, sessionId, userEmail, { beforeVariantGroup: variantGroup })
    return { variantGroup: String(variantGroup), messages }
  })
}

// Persists the ordered trace of tool calls made while producing one assistant
// message — purely for display/audit on reload; the model itself never
// replays this (its own past tool mechanics are irrelevant context, same
// rationale as stripping {{block:N}} placeholders from history).
export async function addToolCalls(userEmail: Ident, userToken: Ident, messageId: Id, trace?: Parameters<typeof insertOwnedToolCalls>[3]) {
  if (!trace?.length) return
  // rows land only under a message of the caller's own session (see ownerScopedWrites.js)
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await insertOwnedToolCalls(c, userEmail, messageId, trace)
  })
}
