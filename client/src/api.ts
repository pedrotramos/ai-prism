import { sseData, sseId } from '../../shared/sse.ts'
import type { TurnEvent } from '../../shared/contracts/turnEvents.ts'
import { checkTurnEvent } from './lib/turnEventParse.ts'
import type { OnFrame } from './lib/turnFollow.ts'

/** One `data: {...}` frame of a turn stream: the contract's own type (shared/contracts/turnEvents.ts). */
type SseEvent = TurnEvent

// Response bodies are parsed JSON whose shape the caller owns: `T` defaults to
// unknown so a typed caller must say what it expects (r.json() itself is `any`).
export async function getJSON<T = unknown>(url: string): Promise<T> {
  const r = await fetch(url)
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`)
  return r.json()
}

export async function patchJSON<T = unknown>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

export async function putJSON<T = unknown>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`)
  return r.json()
}

export async function del<T = unknown>(url: string): Promise<T> {
  const r = await fetch(url, { method: 'DELETE' })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

export async function postJSON<T = unknown>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) {
    const payload = await r.json().catch(() => ({}))
    // `code` (+ `limit`) lets a caller show its own localized copy; `error` stays the fallback
    throw Object.assign(new Error(payload.error || `HTTP ${r.status}`), { status: r.status, code: payload.code, limit: payload.limit })
  }
  return r.json()
}

// multipart POST (file uploads) — the browser sets the boundary header itself,
// so we don't set Content-Type
export async function postForm<T = unknown>(url: string, formData: FormData): Promise<T> {
  const r = await fetch(url, { method: 'POST', body: formData })
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`)
  return r.json()
}

// Shared by every SSE-streaming endpoint: reads the response body, splits it
// into `data: {...}\n\n` frames, and calls onEvent(obj) for each one.
// `onEvent(event, id)`: `id` is the block's `id:` (the run's seq), null when the block has none.
async function consumeSSE(res: Response, onEvent: (event: SseEvent, id: number | null) => void): Promise<void> {
  if (!res.ok || !res.body) {
    let msg = `HTTP ${res.status}`
    let code: unknown
    try {
      const payload = await res.json()
      msg = payload.error || msg
      code = payload.code
    } catch {}
    // `status`/`code` let the caller tell a busy chat (409 turn_busy) or a gone run (404) from a plain failure
    throw Object.assign(new Error(msg), { status: res.status, code })
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let idx: number
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const raw = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      const data = sseData(raw)
      if (data === null) continue
      const id = sseId(raw)
      let event: SseEvent
      try {
        event = checkTurnEvent(JSON.parse(data))
      } catch (e) {
        if (e instanceof SyntaxError) continue // a block that is not JSON costs only itself
        throw e // strict mode (tests): a frame off the contract
      }
      try {
        onEvent(event, id !== null && /^\d+$/.test(id) ? Number(id) : null)
      } catch {}
    }
  }
}

/**
 * POST a chat turn as multipart and consume the SSE stream.
 * Calls onEvent(obj) for each {type,...} event. Returns when the stream ends.
 */
export async function streamChat(formData: FormData, onEvent: (event: SseEvent, id: number | null) => void, signal?: AbortSignal): Promise<void> {
  const res = await fetch('/api/chat', { method: 'POST', body: formData, signal })
  await consumeSSE(res, onEvent)
}

/**
 * Generates the missing assistant reply for a session that ends on an
 * unanswered user message (server crashed / token expired mid-turn). Same SSE
 * event shape as streamChat.
 */
export async function streamContinue(sessionId: string | number, body: unknown, onEvent: (event: SseEvent, id: number | null) => void, signal?: AbortSignal): Promise<void> {
  const res = await fetch(`/api/sessions/${sessionId}/continue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  await consumeSSE(res, onEvent)
}

/**
 * Regenerates one assistant message in place — same SSE event shape as
 * streamChat, plus a final `variant` event with the newly created message id.
 */
export async function streamRegenerate(
  sessionId: string | number,
  messageId: string | number,
  body: unknown,
  onEvent: (event: SseEvent, id: number | null) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(`/api/sessions/${sessionId}/messages/${messageId}/regenerate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  await consumeSSE(res, onEvent)
}

/** The run a chat has (GET /api/sessions/:id/turn): running, or one that ended in the last minute other than succeeded. null = nothing to attach to. */
export interface ActiveTurn {
  runId: string
  status: string
  lastSeq: number
  route: string | null
  startedAt: string | null
}
export async function getActiveTurn(sessionId: string | number, signal?: AbortSignal): Promise<ActiveTurn | null> {
  const r = await fetch(`/api/sessions/${sessionId}/turn`, { signal })
  if (r.status === 204 || r.status === 404) return null
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

/** Like getActiveTurn, but keeps 404 (chat missing or not accessible to the caller) apart from 204 (accessible chat, no run): only 204 proves there is no run. */
export async function lookupActiveTurn(sessionId: string | number, signal?: AbortSignal): Promise<ActiveTurn | 'none' | 'no_access'> {
  const r = await fetch(`/api/sessions/${sessionId}/turn`, { signal })
  if (r.status === 204) return 'none'
  if (r.status === 404) return 'no_access'
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

/**
 * Re-attaches to a run's event stream: replays `seq > after`, then goes live, ending with run_end (the follower sees it). Resolves when the
 * connection closes; throws (with `status`) when it cannot open.
 */
export async function streamTurnEvents(runId: string, after: number, onFrame: OnFrame, signal?: AbortSignal): Promise<void> {
  const res = await fetch(`/api/turns/${encodeURIComponent(runId)}/events?after=${after}`, { signal, headers: { Accept: 'text/event-stream' } })
  await consumeSSE(res, onFrame)
}

/** The user left the chat of this run: it keeps running on the server and, when it ends unseen, the chat shows an unread dot. */
export async function backgroundTurn(runId: string): Promise<void> {
  const r = await fetch(`/api/turns/${encodeURIComponent(runId)}/background`, { method: 'POST', keepalive: true })
  if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status })
}

/** The turns the user left: chats whose turn ended unseen (`failed` when it did not finish) and chats whose turn is still going. Ids and a status only. */
export interface UnreadTurns {
  unread: { sessionId: string; status: 'succeeded' | 'failed' }[]
  running: string[]
}
export async function getUnreadTurns(signal?: AbortSignal): Promise<UnreadTurns> {
  const r = await fetch('/api/turns/unread', { signal })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

/** The chat was opened: its unread mark (and a running run's future one) clears. */
export async function markTurnOpened(sessionId: string | number): Promise<void> {
  const r = await fetch(`/api/sessions/${encodeURIComponent(String(sessionId))}/turn/opened`, { method: 'POST' })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
}

/** Stop: the run ends with the partial answer kept (202); a run that already ended answers not_running. */
export async function cancelTurn(runId: string): Promise<void> {
  const r = await fetch(`/api/turns/${encodeURIComponent(runId)}/cancel`, { method: 'POST' })
  if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status })
}
