// F5 (design-2-1 §4.5): the tab's side of GET /api/events. ONE EventSource per tab, owned by the Shell, opened only while the tab is visible AND the user
// was there within KEEPALIVE_IDLE_MS (the keepAlive rules: a forgotten tab must not keep the database awake, D52). Hidden or idle closes it; visible or
// input reopens it with `?after=<lastSeq>` (a new EventSource cannot set Last-Event-ID) and runs ONE catch-up of the lists. The focus reloads of the
// hooks stay as the safety net. Three errors within 60 s back off to 60 s. `bye superseded` (a 5th tab took the slot) closes and stays closed until the
// next visibility change, so two tabs never fight over the slot. rotate / shutdown are left to the browser's own reconnect, which sends Last-Event-ID.
import { userEventSchema } from '../../../shared/contracts/userEvents.ts'
import type { UserEvent } from '../../../shared/contracts/userEvents.ts'
import { KEEPALIVE_IDLE_MS, KEEPALIVE_INPUT_EVENTS } from './keepAlive.ts'

export type { UserEvent }
/** `replay`: the frame came from the server's replay of history (before `ready` on this connection), not from something that just happened. */
export interface EventMeta {
  replay: boolean
}
type Handler = (e: never, meta: EventMeta) => void
const handlers = new Map<string, Set<Handler>>()
const catchUps = new Set<() => void>()

/** Subscribes to one frame type; returns the unsubscribe. A handler that throws never breaks the others. */
export function onUserEvent<K extends UserEvent['type']>(type: K, fn: (e: Extract<UserEvent, { type: K }>, meta: EventMeta) => void): () => void {
  const set = handlers.get(type) ?? new Set<Handler>()
  set.add(fn as Handler)
  handlers.set(type, set)
  return () => void set.delete(fn as Handler)
}
/** Subscribes to the catch-up: the stream was closed for a while (hidden or idle) and is back, so the lists may have moved. */
export function onCatchUp(fn: () => void): () => void {
  catchUps.add(fn)
  return () => void catchUps.delete(fn)
}

const call = (fn: (...a: never[]) => void, ...a: unknown[]) => {
  try {
    ;(fn as (...x: unknown[]) => void)(...a)
  } catch {
    // one subscriber's failure is its own
  }
}

interface EsLike {
  onmessage: ((e: { data: string }) => void) | null
  onerror: (() => void) | null
  readyState?: number
  close(): void
}
interface Options {
  EventSourceCtor?: new (url: string) => EsLike
  doc?: {
    visibilityState: string
    addEventListener: (t: string, fn: () => void, o?: boolean | { passive?: boolean; capture?: boolean }) => unknown
    removeEventListener: (t: string, fn: () => void, o?: boolean | { passive?: boolean; capture?: boolean }) => unknown
  } | null
  win?: { setTimeout: (fn: () => void, ms: number) => number; clearTimeout: (h: number) => void } | null
  now?: () => number
  idleMs?: number
}

const ERROR_WINDOW_MS = 60_000
const BACKOFF_MS = 60_000
const CLOSED = 2

export function startUserEvents({
  EventSourceCtor = typeof EventSource !== 'undefined' ? (EventSource as unknown as new (url: string) => EsLike) : undefined,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  now = () => Date.now(),
  idleMs = KEEPALIVE_IDLE_MS,
}: Options = {}): () => void {
  if (!EventSourceCtor || !doc || !win) return () => {}
  const Ctor = EventSourceCtor
  let es: EsLike | null = null
  // frames of a connection are history until its `ready` (the server replays first, then says ready, then goes live)
  let replaying = true
  let lastSeq = 0
  let lastInput = now()
  let everOpened = false
  let superseded = false
  let backoff = false
  let stopped = false
  let errors: number[] = []
  let idleTimer: number | null = null
  let backoffTimer: number | null = null

  const shouldRun = () => !stopped && !superseded && !backoff && doc.visibilityState === 'visible' && now() - lastInput < idleMs
  const close = () => {
    const cur = es
    es = null
    if (!cur) return
    cur.onmessage = null
    cur.onerror = null
    cur.close()
  }
  const armIdle = () => {
    if (idleTimer !== null) win.clearTimeout(idleTimer)
    idleTimer = win.setTimeout(() => {
      idleTimer = null
      if (now() - lastInput >= idleMs) close()
      else armIdle()
    }, Math.max(1, idleMs - (now() - lastInput)))
  }
  const open = () => {
    if (es || !shouldRun()) return
    const reopening = everOpened
    everOpened = true
    const cur = new Ctor(lastSeq > 0 ? `/api/events?after=${lastSeq}` : '/api/events')
    es = cur
    replaying = true
    cur.onmessage = (m) => onMessage(m.data)
    cur.onerror = () => onError(cur)
    armIdle()
    if (reopening) for (const fn of [...catchUps]) call(fn)
  }
  const onMessage = (data: string) => {
    let raw: unknown
    try {
      raw = JSON.parse(data)
    } catch {
      return
    }
    const parsed = userEventSchema.safeParse(raw)
    if (!parsed.success) return
    const ev = parsed.data as UserEvent
    if (ev.type === 'ready') lastSeq = ev.head
    else if ('seq' in ev && typeof ev.seq === 'number' && ev.seq > lastSeq) lastSeq = ev.seq
    if (ev.type === 'bye' && ev.reason === 'superseded') {
      close()
      superseded = true
    }
    const meta: EventMeta = { replay: replaying && ev.type !== 'ready' && ev.type !== 'resync' && ev.type !== 'bye' }
    if (ev.type === 'ready') replaying = false
    for (const fn of [...(handlers.get(ev.type) ?? [])]) call(fn, ev, meta)
  }
  const onError = (cur: EsLike) => {
    // the browser reconnects a dropped EventSource by itself (Last-Event-ID) and the server replays history before `ready` again: until that
    // `ready`, frames on this connection are history, exactly as on a fresh open()
    replaying = true
    const t = now()
    errors = errors.filter((x) => t - x < ERROR_WINDOW_MS)
    errors.push(t)
    const dead = cur.readyState === CLOSED // a non-200 answer (503, 429, 404): the browser does not retry those itself
    if (errors.length >= 3 || dead) {
      close()
      backoff = true
      errors = []
      if (backoffTimer !== null) win.clearTimeout(backoffTimer)
      backoffTimer = win.setTimeout(() => {
        backoffTimer = null
        backoff = false
        open()
      }, BACKOFF_MS)
    }
  }
  const onVisibility = () => {
    if (doc.visibilityState === 'visible') {
      superseded = false
      open()
    } else close()
  }
  const onInput = () => {
    lastInput = now()
    open()
  }

  doc.addEventListener('visibilitychange', onVisibility)
  for (const type of KEEPALIVE_INPUT_EVENTS) doc.addEventListener(type, onInput, { passive: true, capture: true })
  open()
  return () => {
    stopped = true
    close()
    if (idleTimer !== null) win.clearTimeout(idleTimer)
    if (backoffTimer !== null) win.clearTimeout(backoffTimer)
    doc.removeEventListener('visibilitychange', onVisibility)
    for (const type of KEEPALIVE_INPUT_EVENTS) doc.removeEventListener(type, onInput, { capture: true })
  }
}
