// What of an agent call's meta is stored with the tool call (chat_tool_calls.agent_meta, migration 0050) so the "Autorizar" card of an A2A agent that needs the
// user's own sign-in is still there after the thread reloads from the server (the turn ends by reloading it, which replaces what the live stream carried).
// Only an A2A call that ended auth_required for a well-formed provider is kept, and only the five fields the card reads: never a task id, a cost or text.
const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const KEY_RE = /^a2a:[1-9][0-9]{0,14}$/
const REASONS: ReadonlySet<string> = new Set(['oauth_not_connected', 'oauth_expired', 'oauth_rejected', 'oauth_provider_missing'])

export interface PersistedAgentMeta {
  source: 'a2a'
  key: string
  state: 'auth_required'
  provider: string
  reason: string
}

/** The storable part of an agent call's meta, or null (nothing to keep). Used at write time and again at read time, so a hand-edited row is never trusted either. */
export function persistableAgentMeta(meta: unknown): PersistedAgentMeta | null {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return null
  const m = meta as Record<string, unknown>
  if (m.source !== 'a2a' || m.state !== 'auth_required') return null
  if (typeof m.provider !== 'string' || !PROVIDER_RE.test(m.provider)) return null
  if (typeof m.key !== 'string' || !KEY_RE.test(m.key)) return null
  return { source: 'a2a', key: m.key, state: 'auth_required', provider: m.provider, reason: typeof m.reason === 'string' && REASONS.has(m.reason) ? m.reason : 'oauth_not_connected' }
}
