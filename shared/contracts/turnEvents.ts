// The turn event stream (RS-2): every `data: {json}` frame that /api/chat, /api/sessions/:id/continue, /regenerate and GET /api/turns/:id/events write.
// Inventory verified against the server emitters (server/domains/chat/turn.ts, modelToolLoop.ts, artifactTools.ts, turnLeases.ts, artifactRefusal.ts, turnRunner.ts,
// routes/turns.ts, routes/studioAgents.ts, deckReview.ts) and the client's own handler (useTurnStream.ts): the 25 types of the architecture note plus
// `deck_slide_review` (deckReview.ts), `replay_end` (routes/turns.ts) and `artifact_edit_refused` (artifactRefusal.ts), which the note missed. Each schema names the fields every emitter sets and is `.passthrough()`, so a field added later never breaks a parser.
import { z } from 'zod'

const id = z.union([z.string(), z.number()])
const obj = z.object

export const turnEventSchema = z.discriminatedUnion('type', [
  // `value` is a streamed delta, `text` the studio-agent run's one-shot output: one of the two is always there
  obj({ type: z.literal('token'), value: z.string().optional(), text: z.string().optional() })
    .passthrough()
    .refine((t) => typeof t.value === 'string' || typeof t.text === 'string', { message: 'token needs value or text', path: ['value'] }),
  obj({ type: z.literal('done') }).passthrough(),
  obj({ type: z.literal('error'), error: z.string(), code: z.string().optional() }).passthrough(),
  obj({ type: z.literal('variant'), messageId: id, variantGroup: id.optional() }).passthrough(),
  obj({ type: z.literal('notice'), code: z.string(), message: z.string().optional() }).passthrough(),
  obj({ type: z.literal('meta'), sessionId: id, isNew: z.boolean().optional(), title: z.string().optional(), request_id: z.string().optional() }).passthrough(),
  obj({ type: z.literal('deck_stream_start'), title: z.string().optional(), total: z.number().optional() }).passthrough(),
  obj({ type: z.literal('deck_slide'), html: z.string(), index: z.number() }).passthrough(),
  obj({ type: z.literal('deck_slide_delta'), index: z.number(), attempt: z.number().optional(), chunk: z.string(), reset: z.boolean().optional() }).passthrough(),
  obj({ type: z.literal('deck_slide_review'), index: z.number(), state: z.string(), attempt: z.number().optional() }).passthrough(),
  obj({ type: z.literal('deck_review_summary'), summary: z.unknown() }).passthrough(),
  obj({ type: z.literal('usage'), usage: z.record(z.string(), z.unknown()) }).passthrough(),
  obj({ type: z.literal('tool_call'), id: z.string(), name: z.string().optional(), label: z.unknown().optional(), args: z.unknown().optional() }).passthrough(),
  obj({ type: z.literal('tool_progress'), id: z.string(), elapsedMs: z.number().optional(), steps: z.array(z.unknown()).optional() }).passthrough(),
  obj({ type: z.literal('tool_result'), id: z.string(), status: z.string().optional(), result: z.unknown().optional(), durationMs: z.number().optional() }).passthrough(),
  obj({ type: z.literal('title'), title: z.string(), sessionId: id.optional() }).passthrough(),
  obj({ type: z.literal('source'), toolCallId: z.string().optional(), sources: z.array(z.unknown()) }).passthrough(),
  obj({ type: z.literal('skill_active'), skills: z.array(z.unknown()) }).passthrough(),
  obj({ type: z.literal('reasoning'), value: z.string() }).passthrough(),
  obj({ type: z.literal('model_route'), model: z.string(), tier: z.string().optional(), reasoning: z.unknown().optional() }).passthrough(),
  obj({ type: z.literal('blocks'), blocks: z.array(z.unknown()), sources: z.array(z.unknown()).optional(), content: z.string().optional() }).passthrough(),
  obj({ type: z.literal('awaiting_approval'), stepId: z.string(), sends: z.array(z.unknown()), waitLeftMs: z.number().optional() }).passthrough(),
  // C-06: a write MCP call waits for the owner. `nonce` is the one-time proof the decision request must carry; `args` is the arguments as pretty,
  // truncated TEXT (never HTML); the answer is POST /api/tool-approvals/:approvalId/decision (shared/contracts/toolApprovals.ts).
  obj({ type: z.literal('tool_approval'), approvalId: z.string(), nonce: z.string(), toolCallId: z.string(), server: z.string(), tool: z.string(), args: z.string().optional(), argsTruncated: z.boolean().optional(), expiresAt: z.string().optional() }).passthrough(),
  obj({ type: z.literal('artifact_version'), artifactKind: z.string(), artifactId: id, versionNo: z.number(), source: z.string().optional() }).passthrough(),
  obj({ type: z.literal('artifact_phase'), artifactKind: z.string().optional(), artifactId: id.nullable().optional(), phase: z.string().optional() }).passthrough(),
  obj({ type: z.literal('run'), runId: z.string(), seq: z.number() }).passthrough(),
  obj({ type: z.literal('run_end'), status: z.string() }).passthrough(),
  obj({ type: z.literal('replay_end') }).passthrough(), // GET /api/turns/:id/events: the stored frames are replayed, the live ones follow (routes/turns.ts)
  obj({ type: z.literal('artifact_edit_refused'), artifactKind: z.string(), artifactId: id, reason: z.string(), phase: z.string().optional(), retryAfterMs: z.number().optional() }).passthrough(), // artifactRefusal.ts refusalEvent
])

/** The client's event type: always `z.infer` of the schema, never hand-written. */
export type TurnEvent = z.infer<typeof turnEventSchema>
export type TurnEventType = TurnEvent['type']

export const TURN_EVENT_TYPES = turnEventSchema.options.map((o) => o.shape.type.value) as TurnEventType[]
