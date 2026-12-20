// F5 (design-2-1 §4.3/§4.4, Option B): the per-instance hub behind GET /api/events.
//
// Producers write user_events inside their own transaction (server/db/userEvents.ts) and poke THIS process right after the commit (notifyLocal, < 1 s).
// Every instance with subscribers runs ONE heads query every `pollMs` for the e-mails it serves and reads the new rows only of the users whose head moved:
// that is how an event produced on instance 2 reaches a tab on instance 1. With no subscriber nothing is armed and the database is never touched (D52).
// Replay by cursor comes from the table, so a reconnect, a deploy or a change of instance loses nothing (a swept cursor gets `resync gap`).
import { logger } from '../../log.ts'
import { readUserEvents, eventHeads, onUserEventCommitted, DEFAULT_REPLAY_LIMIT } from '../../db/userEvents.ts'
import type { ControlEvent, StoredUserEvent } from '../../../shared/contracts/userEvents.ts'

export type { ControlEvent }
export type UserEvent = StoredUserEvent

/** One stored row as the store hands it over (the kind is checked by the zod contract at the edges, not here). */
export interface StoredRow {
  seq: number
  kind: string
  payload: Record<string, unknown>
  at: string
}

export interface EventStore {
  read(email: string, token: string | null | undefined, afterSeq: number, limit: number): Promise<{ events: StoredRow[]; head: number; oldest: number | null }>
  heads(emails: string[]): Promise<Map<string, number>>
}
export interface EventSink {
  send(seq: number, ev: UserEvent): void
  control(ev: ControlEvent): void
  end(): void
}
export interface EventHubOptions {
  /** EVENTS_POLL_MS: the heads query period while someone is connected (0 = single-instance mode: no poller, local pokes only) */
  pollMs: number
  /** a stream is rotated (bye rotate) after this long, with ±20% jitter */
  maxLifeMs: number
  maxPerUser: number
  maxTotal: number
  store?: EventStore
  now?: () => number
  setTimer?: typeof setTimeout
  clearTimer?: typeof clearTimeout
  random?: () => number
}

/** More subscribers than `maxTotal`: the route answers 503 events_busy. */
export class HubFullError extends Error {
  constructor() {
    super('event hub is full')
    this.name = 'HubFullError'
  }
}

const POKE_COALESCE_MS = 100
const STATS_LOG_MS = 5 * 60_000

interface Sub {
  email: string
  token: string
  sink: EventSink
  cursor: number
  life: ReturnType<typeof setTimeout> | null
  closed: boolean
}

const defaultStore: EventStore = {
  read: (email, token, after, limit) => readUserEvents(email, token, after, limit),
  heads: (emails) => eventHeads(emails),
}

export class EventHub {
  private readonly o: Required<Omit<EventHubOptions, 'store'>> & { store: EventStore }
  private readonly subs = new Map<string, Set<Sub>>()
  private total = 0
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private statsTimer: ReturnType<typeof setTimeout> | null = null
  private readonly pokes = new Map<string, ReturnType<typeof setTimeout>>()
  private closed = false
  private counters = { polls: 0, delivered: 0, resyncs: 0 }

  constructor(o: EventHubOptions) {
    this.o = {
      now: Date.now,
      setTimer: setTimeout,
      clearTimer: clearTimeout,
      random: Math.random,
      store: defaultStore,
      ...o,
    }
  }

  /** Arms the poller when someone is already connected; with nobody it arms nothing. Idempotent. */
  start(): void {
    this.closed = false
    this.arm()
  }

  stats() {
    return { subscribers: this.total, users: this.subs.size, ...this.counters }
  }

  /** Replays after `afterSeq` (or says resync), sends `ready`, then goes live. Rejects when the replay cannot be read (nothing is registered) or the hub is full. */
  async subscribe(email: string, token: string, afterSeq: number, sink: EventSink): Promise<() => void> {
    if (this.total >= this.o.maxTotal) throw new HubFullError()
    const page = await this.o.store.read(email, token, afterSeq, DEFAULT_REPLAY_LIMIT)
    if (this.total >= this.o.maxTotal) throw new HubFullError()
    let cursor: number
    const capped = page.events.length >= DEFAULT_REPLAY_LIMIT && (page.events[page.events.length - 1]?.seq ?? 0) < page.head
    if (afterSeq > page.head) {
      this.counters.resyncs++
      sink.control({ type: 'resync', reason: 'reset' })
      cursor = page.head
    } else if ((afterSeq > 0 && ((page.oldest !== null && page.oldest > afterSeq + 1) || (page.oldest === null && page.head > afterSeq))) || capped) {
      this.counters.resyncs++
      sink.control({ type: 'resync', reason: 'gap' })
      cursor = page.head
    } else {
      for (const r of page.events) sink.send(r.seq, toEvent(r))
      cursor = page.events[page.events.length - 1]?.seq ?? Math.min(afterSeq, page.head)
      this.counters.delivered += page.events.length
    }
    sink.control({ type: 'ready', v: 1, head: page.head })

    const set = this.subs.get(email) ?? new Set<Sub>()
    this.subs.set(email, set)
    while (set.size >= this.o.maxPerUser) {
      const oldest = set.values().next().value as Sub // size >= maxPerUser >= 1
      this.drop(oldest)
      this.tell(oldest, { type: 'bye', reason: 'superseded' })
      oldest.sink.end()
    }
    const sub: Sub = { email, token, sink, cursor, life: null, closed: false }
    // drop() deletes the user's set when it empties: re-read it so the new subscriber is never put into a detached set
    const live = this.subs.get(email) ?? set
    live.add(sub)
    this.subs.set(email, live)
    this.total++
    const jitter = 0.8 + 0.4 * this.o.random()
    sub.life = this.o.setTimer(() => {
      if (sub.closed) return
      this.drop(sub)
      this.tell(sub, { type: 'bye', reason: 'rotate' })
      sub.sink.end()
    }, this.o.maxLifeMs * jitter)
    this.arm()
    return () => this.drop(sub)
  }

  /** A producer of THIS process committed an event for `email`: deliver within the coalescing window instead of waiting for the poll. No-op without a local subscriber. */
  notifyLocal(email: string): void {
    if (this.closed || !this.subs.get(email)?.size || this.pokes.has(email)) return
    this.pokes.set(
      email,
      this.o.setTimer(() => {
        this.pokes.delete(email)
        void this.refresh(email)
      }, POKE_COALESCE_MS)
    )
  }

  async close(reason: 'shutdown'): Promise<void> {
    this.closed = true
    for (const t of [this.pollTimer, this.statsTimer, ...this.pokes.values()]) if (t) this.o.clearTimer(t)
    this.pollTimer = this.statsTimer = null
    this.pokes.clear()
    for (const set of [...this.subs.values()]) {
      for (const sub of [...set]) {
        this.drop(sub)
        this.tell(sub, { type: 'bye', reason })
        sub.sink.end()
      }
    }
  }

  // ---- internals ----

  private tell(sub: Sub, ev: ControlEvent) {
    try {
      sub.sink.control(ev)
    } catch {
      // a dead socket: the response's own close handler unsubscribes
    }
  }

  private drop(sub: Sub) {
    if (sub.closed) return
    sub.closed = true
    if (sub.life) this.o.clearTimer(sub.life)
    const set = this.subs.get(sub.email)
    if (set?.delete(sub)) this.total--
    if (set && !set.size) {
      this.subs.delete(sub.email)
      const p = this.pokes.get(sub.email)
      if (p) this.o.clearTimer(p)
      this.pokes.delete(sub.email)
    }
    if (!this.total) {
      if (this.pollTimer) this.o.clearTimer(this.pollTimer)
      if (this.statsTimer) this.o.clearTimer(this.statsTimer)
      this.pollTimer = this.statsTimer = null
    }
  }

  private arm() {
    if (this.closed || !this.total) return
    if (this.o.pollMs > 0 && !this.pollTimer) {
      this.pollTimer = this.o.setTimer(() => void this.tick(), this.o.pollMs)
      ;(this.pollTimer as { unref?: () => void }).unref?.()
    }
    if (!this.statsTimer) {
      this.statsTimer = this.o.setTimer(() => {
        this.statsTimer = null
        logger.info('events hub stats', this.stats())
        this.arm()
      }, STATS_LOG_MS)
      ;(this.statsTimer as { unref?: () => void }).unref?.()
    }
  }

  private async tick() {
    this.pollTimer = null
    if (!this.total) return
    try {
      this.counters.polls++
      const heads = await this.o.store.heads([...this.subs.keys()])
      for (const [email, set] of [...this.subs]) {
        const head = heads.get(email) ?? 0
        if ([...set].some((s) => head > s.cursor)) await this.refresh(email)
      }
    } catch (e) {
      logger.warn('events hub: poll failed', { code: (e as { code?: string }).code ?? 'poll_failed' })
    }
    this.arm()
  }

  /** Reads what the user's subscribers have not seen (from the smallest cursor) and delivers it; a swept cursor gets resync gap. */
  private async refresh(email: string) {
    const set = this.subs.get(email)
    if (!set?.size) return
    const subs = [...set]
    const min = Math.min(...subs.map((s) => s.cursor))
    let page
    try {
      page = await this.o.store.read(email, subs[0]?.token, min, DEFAULT_REPLAY_LIMIT)
    } catch (e) {
      logger.warn('events hub: read failed', { code: (e as { code?: string }).code ?? 'read_failed' })
      return
    }
    const capped = page.events.length >= DEFAULT_REPLAY_LIMIT && (page.events[page.events.length - 1]?.seq ?? 0) < page.head
    for (const sub of subs) {
      if (sub.closed) continue
      try {
        if ((sub.cursor > 0 && page.oldest !== null && page.oldest > sub.cursor + 1) || capped) {
          this.counters.resyncs++
          sub.sink.control({ type: 'resync', reason: 'gap' })
          sub.cursor = page.head
          continue
        }
        for (const r of page.events) {
          if (r.seq <= sub.cursor) continue
          sub.sink.send(r.seq, toEvent(r))
          sub.cursor = r.seq
          this.counters.delivered++
        }
      } catch {
        this.drop(sub)
      }
    }
  }
}

function toEvent(r: StoredRow): UserEvent {
  return { ...(r.payload as object), type: r.kind, seq: r.seq, at: r.at } as UserEvent
}

function intEnv(name: string, dflt: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return dflt
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : dflt
}

/** The process-wide hub. EVENTS_POLL_MS (3000; 0 = single instance), EVENTS_MAX_CONN (2000). */
export const eventHub = new EventHub({ pollMs: intEnv('EVENTS_POLL_MS', 3000), maxLifeMs: 10 * 60_000, maxPerUser: 4, maxTotal: intEnv('EVENTS_MAX_CONN', 2000) || 2000 })

/** Producers call this after their transaction resolved (commit): the fast path to a tab on this very instance. */
export function afterCommitPublish(email: string): void {
  eventHub.notifyLocal(email)
}

onUserEventCommitted(afterCommitPublish)
