// The per-user event stream (design-2-1 §4.5, v1): GET /api/events. Stored events carry an SSE `id:` equal to `seq`; control frames carry none.
import { z } from 'zod'

/** The kinds of the stored (SSE `id:`) events: the `kind` column of user_events and the `type` of the frame. */
export const USER_EVENT_KINDS = ['schedule_run_finished', 'agent_run_finished', 'turn_finished', 'sidebar_changed'] as const
export type UserEventKind = (typeof USER_EVENT_KINDS)[number]

const runStatus = z.enum(['succeeded', 'failed', 'cancelled'])
const stored = { seq: z.number().int().nonnegative(), at: z.string() }

const SIDEBAR_SCOPES = ['sessions', 'pins', 'projects'] as const
export type SidebarScope = (typeof SIDEBAR_SCOPES)[number]

export const userEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('schedule_run_finished'), ...stored, scheduleId: z.union([z.string(), z.number()]), runId: z.union([z.string(), z.number()]), sessionId: z.union([z.string(), z.number()]).nullable(), status: runStatus }).passthrough(),
  z.object({ type: z.literal('agent_run_finished'), ...stored, agentId: z.union([z.string(), z.number()]), runId: z.union([z.string(), z.number()]), sessionId: z.union([z.string(), z.number()]).nullable(), status: runStatus }).passthrough(),
  z.object({ type: z.literal('turn_finished'), ...stored, runId: z.string(), sessionId: z.union([z.string(), z.number()]), status: runStatus }).passthrough(),
  // a pin / chat / project changed (here or on another device): the sidebar reloads that list. Never a toast, never content.
  z.object({ type: z.literal('sidebar_changed'), ...stored, scope: z.enum(SIDEBAR_SCOPES) }).passthrough(),
  z.object({ type: z.literal('ready'), v: z.literal(1), head: z.number().int().nonnegative() }).passthrough(),
  z.object({ type: z.literal('resync'), reason: z.enum(['gap', 'reset']) }).passthrough(),
  z.object({ type: z.literal('bye'), reason: z.enum(['rotate', 'shutdown', 'superseded']) }).passthrough(),
])

export type UserEvent = z.infer<typeof userEventSchema>

export type StoredUserEvent = Extract<UserEvent, { type: UserEventKind }>
export type ControlEvent = Exclude<UserEvent, StoredUserEvent>
