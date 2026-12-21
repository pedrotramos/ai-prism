// The TurnRunner (v2-scope runner-t2, design-runner.md §4.1/§4.2): a turn runs DETACHED from the HTTP request that started it.
//
// Before, a chat/continue/regenerate turn lived and died with its response: closing or reloading the tab aborted the model call and threw the
// partial answer away. Now an in-process TurnRun owns the turn and the response is only a subscriber:
//   - every event the turn writes gets a monotonic `seq` (1-based) that is the SSE `id:`; the first frame is {type:'run', runId, seq:1};
//   - live fan-out happens BEFORE persistence (+0 ms of token latency); the events are persisted in batches (every 250 ms, at 64 KB, at once for
//     any event that is not a token) with a lease renewal in the same transaction, so a re-attach after a reload replays `seq > N` from the
//     database, or from memory when this process still holds the run;
//   - a disconnect only detaches the subscriber. A STOP (POST /api/turns/:id/cancel), the TURN_MAX_MS ceiling and a SIGTERM drain abort the turn
//     but keep the partial answer (the turn's `cancel` handler gets `stopped = { reason, keep: true }`); losing the lease (another process
//     recovered the run) aborts without committing (`keep: false`);
//   - one running run per chat is enforced by the database (turn_runs_one_active), across processes; TURN_MAX_ACTIVE_PER_USER bounds a user.
//
// The turn engine (server/domains/chat/turn.ts) is untouched: it still writes `data: <json>\n\n` frames to a `res` and listens to `res.on('close')`. This
// module hands it a RunnerResponse, a superset of the Express response it already understands: `write` numbers and fans out, `on('close')` fires
// only on a stop, and anything before the run starts (a 400, a 409) goes straight to the real response.
//
// A turn that cannot persist (token expired, database down) keeps streaming live; the unflushed batch is retried, and the failure is logged with a
// CODE (token_expired, flush_failed), never a message (design Q4).
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'

import * as dbRuns from '../../db/turnRuns.ts'
import type { SeqEvent, TurnEvent, TurnRoute, TurnFinalStatus, TurnRunStatus, TurnBatch } from '../../db/turnRuns.ts'
import { sendRetry, sendWithId, startPing, SSE_PING_MS } from '../../sse.ts'
import { logger } from '../../log.ts'

export const TURN_FLUSH_MS = 250
export const TURN_FLUSH_MAX_BYTES = 64 * 1024
/** A run's lease: renewed by every flush and heartbeat; a run that stops renewing becomes `interrupted` (lazily, never re-run). */
export const TURN_LEASE_MS = 60_000
/** With nothing to flush the run still touches its row this often: renews the lease and sees a stop asked on another process. */
export const TURN_HEARTBEAT_MS = 1000
export const TURN_MAX_MS_DEFAULT = 600_000
export const TURN_MAX_ACTIVE_PER_USER_DEFAULT = 3
export const TURN_POLL_MS = 500
const POLL_PAGE = 500
const RECOVER_EVERY_POLLS = 10

/** Off only with TURN_RUNNER=0 (the soft rollback: today's attached behaviour, no schema change). */
export function runnerEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return String(env.TURN_RUNNER ?? '').trim() !== '0'
}
function positiveInt(v: unknown, fallback: number): number {
  const n = Number(String(v ?? '').trim())
  return Number.isInteger(n) && n > 0 ? n : fallback
}

type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any -- the Express response and the engine's events are untyped

/** The storage the runner needs (server/db/turnRuns.ts); a test passes an in-memory one. */
export interface RunStore {
  createTurnRun(owner: string, token: string, i: { sessionId: string | number; route: TurnRoute; runAs: 'user' | 'app_sp'; instanceId: string; leaseMs: number; maxActive?: number }): Promise<{ runId: string } | 'busy' | 'limit'>
  appendTurnEvents(owner: string, token: string, runId: string, instanceId: string, batch: TurnBatch, leaseMs: number): Promise<{ cancelRequested: boolean; leaseHeld: boolean }>
  touchTurnRun(owner: string, token: string, runId: string, instanceId: string, leaseMs: number): Promise<{ cancelRequested: boolean; leaseHeld: boolean }>
  finishTurnRun(owner: string, token: string, runId: string, instanceId: string, f: { status: TurnFinalStatus; errorCode: string | null; messageId: string | number | null }): Promise<boolean>
  requestCancel(owner: string, token: string, runId: string): Promise<'cancelling' | 'not_running' | 'not_found'>
  readTurnEvents(owner: string, token: string, runId: string, afterSeq: number, limit?: number): Promise<{ events: SeqEvent[]; status: TurnRunStatus; lastSeq: number } | null>
  recoverExpired(owner: string, token: string, scope: { sessionId?: string | number; runId?: string }): Promise<number>
  /** the owner's live runs in every process (turn_limit); optional: without it only this process's runs count */
  countActiveTurnRuns?(owner: string, token: string): Promise<number>
}
const dbStore: RunStore = dbRuns as unknown as RunStore

type Logger = { info(msg: string, f?: Record<string, unknown>): unknown; warn(msg: string, f?: Record<string, unknown>): unknown; error?(msg: string, f?: Record<string, unknown>): unknown }

export class TurnRunError extends Error {
  readonly code: 'turn_busy' | 'turn_limit'
  constructor(code: 'turn_busy' | 'turn_limit') {
    super(code)
    this.name = 'TurnRunError'
    this.code = code
  }
}

/** Why a turn was told to stop: `keep` = commit the partial answer (a stop, the ceiling, a shutdown); false = the run is no longer ours (nothing is committed). */
export interface StopInfo {
  reason: 'stop' | 'timeout' | 'shutdown' | 'lease_lost'
  keep: boolean
}

export interface Subscriber {
  send(e: SeqEvent): void
  end(status: TurnRunStatus): void
  /** a re-attach: everything the run already had was sent (the next events are live); the events route turns it into a `replay_end` frame */
  replayEnd?(): void
}

export interface BeginInput {
  ownerEmail: string
  /** the user's token for a `user` run: memory only, never persisted or logged */
  token: string
  sessionId: string | number
  route: TurnRoute
  runAs?: 'user' | 'app_sp'
  /** the turn's language: the notice of a salvaged partial answer is written in it */
  lang?: string
}
export interface BeginOptions {
  /** the route opens the SSE stream itself right after begin (openSse): announce the run then, not now */
  onOpen?: boolean
  /** admit() already refused early (a new chat checks before its stream opens, begins after its session exists): skip the in-process pre-check; the database cap still applies */
  skipLimit?: boolean
}

// token-like events are batched in the window; everything else (a tool call, blocks, usage, done…) flushes at once
const BATCHABLE = new Set(['token', 'reasoning', 'tool_progress'])

/** A code for a failed flush: the user's token ran out (Q4) or anything else; never the message (it can carry SQL or text). */
function flushFailureCode(e: Loose): 'token_expired' | 'flush_failed' {
  const text = `${String(e?.code ?? '')} ${String(e?.message ?? '')}`
  return /expired|invalid.*token|unauthor|authentication failed|28P01|\b401\b/i.test(text) ? 'token_expired' : 'flush_failed'
}

/** A live run in this process. Created by RunnerResponse.begin. */
export class TurnRun {
  readonly runId: string
  readonly ownerEmail: string
  readonly sessionId: string
  readonly route: TurnRoute
  readonly startedAt = Date.now()
  /** the owner's token, for the shutdown salvage only (memory; never persisted or logged) */
  get userToken(): string {
    return this.input.token
  }
  /** the turn's language (BeginInput.lang), for the notice of a salvaged partial answer */
  lang = 'pt'
  /** every event of the run, in order: seq = index + 1 (kept until the run finishes; a re-attach in this process is served from here) */
  readonly events: TurnEvent[] = []
  readonly subscribers = new Set<Subscriber>()
  status: TurnRunStatus = 'running'
  private pending: SeqEvent[] = []
  private pendingBytes = 0
  private persisted = 0
  private flushing: Promise<void> | null = null
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private beat: ReturnType<typeof setInterval> | null = null
  private ceiling: ReturnType<typeof setTimeout> | null = null
  private lastAppendAt = Date.now()
  private broken = false
  private finishing: Promise<void> | null = null

  private readonly runner: TurnRunner
  private readonly res: RunnerResponse
  private readonly input: { runId: string; ownerEmail: string; token: string; sessionId: string; route: TurnRoute }

  constructor(runner: TurnRunner, res: RunnerResponse, input: { runId: string; ownerEmail: string; token: string; sessionId: string; route: TurnRoute }) {
    this.runner = runner
    this.res = res
    this.input = input
    this.runId = input.runId
    this.ownerEmail = input.ownerEmail
    this.sessionId = input.sessionId
    this.route = input.route
    this.ceiling = setTimeout(() => this.res.stop({ reason: 'timeout', keep: true }), runner.maxMs)
    this.ceiling.unref?.()
    this.beat = setInterval(() => void this.heartbeat(), TURN_HEARTBEAT_MS)
    this.beat.unref?.()
  }

  /** Numbers an event, fans it out NOW, queues it for the database. */
  emit(event: TurnEvent): void {
    this.events.push(event)
    const seq = this.events.length
    const rec: SeqEvent = { seq, event }
    for (const s of [...this.subscribers]) {
      try {
        s.send(rec)
      } catch {
        this.subscribers.delete(s) // a subscriber that throws costs only itself
      }
    }
    this.pending.push(rec)
    this.pendingBytes += 64 + JSON.stringify(event).length
    if (!BATCHABLE.has(String(event.type)) || this.pendingBytes >= TURN_FLUSH_MAX_BYTES) this.kick()
    else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null
        this.kick()
      }, this.runner.flushMs)
      this.flushTimer.unref?.()
    }
  }

  private kick(force = false): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (!this.flushing) {
      this.flushing = this.flushLoop(force).finally(() => {
        this.flushing = null
        // tokens that arrived while the batch was in flight wait for the next window, they do not chain appends
        if (this.pending.length && !this.broken && !this.flushTimer) {
          this.flushTimer = setTimeout(() => {
            this.flushTimer = null
            this.kick()
          }, this.runner.flushMs)
          this.flushTimer.unref?.()
        }
      })
    }
  }

  private needsNow(): boolean {
    return this.pendingBytes >= TURN_FLUSH_MAX_BYTES || this.pending.some((p) => !BATCHABLE.has(String(p.event.type)))
  }

  private async flushLoop(force: boolean): Promise<void> {
    for (let first = true; this.pending.length && !this.broken && (first || force || this.needsNow()); first = false) {
      const batch = this.pending.slice()
      const payload: TurnBatch = { seqFrom: batch[0]!.seq, seqTo: batch[batch.length - 1]!.seq, events: batch.map((b) => b.event) }
      try {
        const r = await this.runner.store.appendTurnEvents(this.ownerEmail, this.input.token, this.runId, this.runner.instanceId, payload, TURN_LEASE_MS)
        this.pending.splice(0, batch.length)
        this.pendingBytes = this.pending.reduce((n, p) => n + 64 + JSON.stringify(p.event).length, 0)
        this.persisted = payload.seqTo
        this.lastAppendAt = Date.now()
        this.observe(r)
      } catch (e: Loose) {
        const code = e?.name === 'TurnSeqError' ? 'seq_error' : flushFailureCode(e)
        this.runner.log.warn('turn: flush failed', { code, run_id: this.runId })
        if (code === 'seq_error') this.broken = true // the stream cannot be stored consistently: stay live-only, never write a hole
        else if (!this.flushTimer) {
          this.flushTimer = setTimeout(() => {
            this.flushTimer = null
            this.kick()
          }, this.runner.flushMs) // the same batch again: the append is idempotent
          this.flushTimer.unref?.()
        }
        return
      }
    }
  }

  private observe(r: { cancelRequested: boolean; leaseHeld: boolean }): void {
    if (!r.leaseHeld) this.res.stop({ reason: 'lease_lost', keep: false })
    else if (r.cancelRequested) this.res.stop({ reason: 'stop', keep: true })
  }

  private async heartbeat(): Promise<void> {
    if (this.finishing || this.flushing || this.broken || Date.now() - this.lastAppendAt < TURN_HEARTBEAT_MS) return
    try {
      this.lastAppendAt = Date.now()
      this.observe(await this.runner.store.touchTurnRun(this.ownerEmail, this.input.token, this.runId, this.runner.instanceId, TURN_LEASE_MS))
    } catch (e: Loose) {
      this.runner.log.warn('turn: heartbeat failed', { code: flushFailureCode(e), run_id: this.runId })
    }
  }

  /**
   * The shutdown drain's give-up: the final commit did not return inside its cap (the store is unresponsive), so the run leaves the registry and
   * its subscribers are released; its database row is left to the lease sweep (it is marked `interrupted` by the next recovery). Idempotent.
   */
  abandon(): void {
    if (this.ceiling) clearTimeout(this.ceiling)
    if (this.beat) clearInterval(this.beat)
    this.status = 'interrupted'
    this.runner.forget(this)
    for (const s of [...this.subscribers]) {
      try {
        s.end('interrupted')
      } catch {
        // a subscriber that throws costs only itself
      }
    }
    this.subscribers.clear()
  }

  /** Flushes what is left, ends the run in the database, tells every subscriber, and leaves the registry. Idempotent. */
  finish(f: { status: TurnFinalStatus; errorCode: string | null; messageId: string | number | null }): Promise<void> {
    this.finishing ??= (async () => {
      if (this.ceiling) clearTimeout(this.ceiling)
      if (this.beat) clearInterval(this.beat)
      try {
        // what is left goes out before the run ends (a few tries: a failing database must not hold the turn's end)
        for (let n = 0; n < 3 && (this.pending.length || this.flushing) && !this.broken; n++) {
          this.kick(true)
          await this.flushing
        }
        const ok = await this.runner.store.finishTurnRun(this.ownerEmail, this.input.token, this.runId, this.runner.instanceId, f)
        if (!ok) this.runner.log.warn('turn: run was no longer ours at the end', { run_id: this.runId })
      } catch (e: Loose) {
        this.runner.log.warn('turn: finish failed', { code: flushFailureCode(e), run_id: this.runId })
      }
      this.status = f.status
      this.runner.forget(this)
      for (const s of [...this.subscribers]) {
        try {
          s.end(f.status)
        } catch {
          // a subscriber that throws costs only itself
        }
      }
      this.subscribers.clear()
      this.res.runEnded()
    })()
    return this.finishing
  }
}

/** The `res` the turn engine writes to. A superset of the Express response; see the module header. */
export class RunnerResponse {
  readonly detached = true as const
  run: TurnRun | null = null
  stopped: StopInfo | null = null
  writableEnded = false
  writableFinished = false
  private closeHandlers: Array<() => void> = []
  private clientGone = false
  private stopPing: (() => void) | null = null
  private announceOnOpen = false
  private announced = false
  private opened = false
  private realSub: Subscriber | null = null

  private readonly real: Loose
  private readonly runner: TurnRunner

  constructor(real: Loose, runner: TurnRunner) {
    this.real = real
    this.runner = runner
    real.on?.('close', () => {
      // the browser went away: detach only. The turn goes on, and its answer is saved.
      this.clientGone = true
      this.stopPing?.()
      this.stopPing = null
      if (this.run && this.realSub) this.run.subscribers.delete(this.realSub)
    })
  }

  /** the browser already left (the run goes on without a subscriber) */
  get gone(): boolean {
    return this.clientGone
  }

  // ---- the Express surface the engine and the routes use ----
  get headersSent(): boolean {
    return !!this.real.headersSent
  }
  get statusCode(): number {
    return this.real.statusCode
  }
  set statusCode(v: number) {
    this.real.statusCode = v
  }
  setHeader(k: string, v: string): unknown {
    return this.real.setHeader?.(k, v)
  }
  flushHeaders(): void {
    this.real.flushHeaders?.()
    this.opened = true
    if (this.announceOnOpen && this.run) this.announce()
  }
  status(c: number): this {
    this.real.status(c)
    return this
  }
  json(b: unknown): this {
    this.real.json(b)
    return this
  }
  on(event: string, cb: () => void): this {
    if (event === 'close') this.closeHandlers.push(cb)
    else this.real.on?.(event, cb)
    return this
  }
  write(chunk: string): boolean {
    if (this.writableEnded) return true
    if (!this.run) return this.real.write(chunk) // before the run: not numbered (nothing streams yet)
    for (const frame of String(chunk).split('\n\n')) {
      const line = frame.trim()
      if (!line.startsWith('data:')) continue
      try {
        this.run.emit(JSON.parse(line.slice(5).trim()))
      } catch {
        // a frame that is not JSON costs only itself
      }
    }
    return true
  }
  end(): this {
    if (this.writableEnded) return this
    this.writableEnded = true
    this.writableFinished = true
    if (!this.run && !this.real.writableEnded) this.real.end?.() // no run: nothing else will end the real response
    return this
  }

  // ---- the runner surface ----

  /** A fast refusal of the owner's live-run limit BEFORE a stream opens (a new chat has no session yet, so it cannot begin). Not the guard: begin() is atomic. Throws turn_limit. */
  async admit(ownerEmail: string, token: string): Promise<void> {
    await this.runner.checkLimit(ownerEmail, token)
  }

  /** Creates the run (one per chat, across processes) and starts numbering. Throws TurnRunError turn_busy / turn_limit. */
  async begin(input: BeginInput, o: BeginOptions = {}): Promise<TurnRun> {
    if (this.run) return this.run
    // check + create + register are ONE step per owner in this process (a mutex), and the database repeats the cap under a per-owner advisory
    // lock inside the insert's transaction (createTurnRun maxActive), so concurrent starts cannot exceed the cap on one replica or across several
    const release = await this.runner.lockOwner(input.ownerEmail)
    try {
      if (!o.skipLimit) this.runner.checkLocalLimit(input.ownerEmail)
      const created = await this.runner.store.createTurnRun(input.ownerEmail, input.token, {
        sessionId: input.sessionId,
        route: input.route,
        runAs: input.runAs ?? 'user',
        instanceId: this.runner.instanceId,
        leaseMs: TURN_LEASE_MS,
        maxActive: this.runner.maxActivePerUser, // the database counts every process, under the per-owner lock
      })
      if (created === 'busy') throw new TurnRunError('turn_busy')
      if (created === 'limit') throw new TurnRunError('turn_limit')
      const run = new TurnRun(this.runner, this, { runId: created.runId, ownerEmail: input.ownerEmail, token: input.token, sessionId: String(input.sessionId), route: input.route })
      run.lang = input.lang ?? 'pt'
      this.run = run
      this.runner.register(run, this)
    } finally {
      release()
    }
    const run = this.run as TurnRun
    if (o.onOpen && !this.opened && !this.real.headersSent) this.announceOnOpen = true
    else this.announce()
    return run
  }

  /** `retry:`, then the first frame {type:'run', runId, seq:1}; the response becomes the run's first subscriber. */
  private announce(): void {
    const run = this.run
    if (!run || this.announced) return
    this.announced = true
    this.announceOnOpen = false
    if (!this.clientGone) {
      sendRetry(this.real)
      this.realSub = {
        send: (e) => {
          if (!this.clientGone) sendWithId(this.real, e.seq, e.event)
        },
        end: () => {
          this.stopPing?.()
          this.stopPing = null
          if (!this.real.writableEnded) this.real.end?.()
        },
      }
      run.subscribers.add(this.realSub)
      this.stopPing = startPing(this.real, SSE_PING_MS)
    }
    run.emit({ type: 'run', runId: run.runId, seq: 1 })
  }

  /** Tells the turn to stop (its `on('close')` handlers fire, once). The first reason wins. */
  stop(info: StopInfo): void {
    if (this.stopped) return
    this.stopped = info
    for (const cb of this.closeHandlers.splice(0)) {
      try {
        cb()
      } catch {
        // a handler that throws costs only itself
      }
    }
  }

  /** Called by the run when it has finished: the response is over whatever the route did. */
  runEnded(): void {
    this.writableEnded = true
    this.writableFinished = true
    this.stopPing?.()
    this.stopPing = null
    if (!this.real.writableEnded) this.real.end?.()
  }
}

/** A response with no socket behind it: a turn that nobody watches live (a scheduled run). It reports itself closed at once, so no stream or ping is ever opened. */
function unwatchedResponse(): Loose {
  const res: Loose = {
    headersSent: true,
    statusCode: 200,
    writableEnded: false,
    setHeader: () => res,
    flushHeaders: () => {},
    status: () => res,
    json: () => res,
    write: () => true,
    end: () => res,
    on: (event: string, cb: () => void) => {
      if (event === 'close') cb()
      return res
    },
  }
  return res
}

export interface StartInput {
  ownerEmail: string
  /** the user's token (memory only) */
  token: string
  sessionId: string | number
  route: TurnRoute
  runAs: 'user' | 'app_sp'
  /** the caller already checked the owner's cap (checkLimit) before it created the chat; the database still enforces it */
  skipLimit?: boolean
}

export class TurnRunner {
  readonly store: RunStore
  readonly instanceId: string
  readonly log: Logger
  readonly flushMs: number
  readonly maxMs: number
  readonly maxActivePerUser: number
  readonly pollMs: number
  private readonly runs = new Map<string, { run: TurnRun; res: RunnerResponse }>()

  /** Last-resort save of a run's partial answer when the drain deadline passed and its engine never finished it; returns the saved message id. */
  private salvage: ((run: TurnRun) => Promise<string | number | null>) | null
  private readonly finalCommitMs: number

  constructor(o: { store?: RunStore; instanceId?: string; log?: Logger; flushMs?: number; maxMs?: number; maxActivePerUser?: number; pollMs?: number; salvage?: (run: TurnRun) => Promise<string | number | null>; finalCommitMs?: number } = {}) {
    this.salvage = o.salvage ?? null
    this.finalCommitMs = o.finalCommitMs ?? 1500
    this.store = o.store ?? dbStore
    this.instanceId = o.instanceId ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`
    this.log = o.log ?? logger
    this.flushMs = o.flushMs ?? TURN_FLUSH_MS
    this.maxMs = o.maxMs ?? positiveInt(process.env.TURN_MAX_MS, TURN_MAX_MS_DEFAULT)
    this.maxActivePerUser = o.maxActivePerUser ?? positiveInt(process.env.TURN_MAX_ACTIVE_PER_USER, TURN_MAX_ACTIVE_PER_USER_DEFAULT)
    this.pollMs = o.pollMs ?? TURN_POLL_MS
  }

  /** The response a turn route hands to the engine in place of the Express one. */
  response(real: Loose): RunnerResponse {
    return new RunnerResponse(real, this)
  }

  /**
   * Starts a turn that no browser watches (a scheduled run, route 'schedule'): the run is created (one per chat, under the owner's cap, in every process), then
   * `body` runs DETACHED with the RunnerResponse the turn engine writes to. Resolves once the run exists; `done` settles when `body` has ended (never rejects).
   * The caller ends the run (`res.run.finish`) from `body`, as a route does in settleRun. A schedule turn runs only AS THE USER: its token is the caller's own
   * and the app service principal is refused here (design-schedules-jobs.md 5.4, 5.6).
   * Throws TurnRunError turn_busy / turn_limit before anything runs.
   */
  async start<T>(i: StartInput, body: (res: RunnerResponse, run: TurnRun) => Promise<T>): Promise<{ run: TurnRun; res: RunnerResponse; done: Promise<{ value?: T; error?: unknown }> }> {
    if (i.route === 'schedule' && i.runAs !== 'user') throw new Error('a scheduled turn runs only as the user, never as app_sp')
    const res = new RunnerResponse(unwatchedResponse(), this)
    const run = await res.begin({ ownerEmail: i.ownerEmail, token: i.token, sessionId: i.sessionId, route: i.route, runAs: i.runAs }, { skipLimit: i.skipLimit })
    const done = (async (): Promise<{ value?: T; error?: unknown }> => {
      try {
        return { value: await body(res, run) }
      } catch (error) {
        return { error }
      }
    })()
    return { run, res, done }
  }

  register(run: TurnRun, res: RunnerResponse): void {
    this.runs.set(run.runId, { run, res })
  }
  forget(run: TurnRun): void {
    this.runs.delete(run.runId)
  }
  activeCount(ownerEmail: string): number {
    let n = 0
    for (const { run } of this.runs.values()) if (run.ownerEmail === ownerEmail) n++
    return n
  }

  private readonly ownerLocks = new Map<string, Promise<void>>()

  /** A per-owner mutex (this process): resolves with the release function once every earlier holder released. */
  async lockOwner(ownerEmail: string): Promise<() => void> {
    const prev = this.ownerLocks.get(ownerEmail) ?? Promise.resolve()
    let release!: () => void
    const mine = new Promise<void>((r) => (release = r))
    const chain = prev.then(() => mine)
    this.ownerLocks.set(ownerEmail, chain)
    await prev
    return () => {
      release()
      if (this.ownerLocks.get(ownerEmail) === chain) this.ownerLocks.delete(ownerEmail)
    }
  }

  /** Throws turn_limit when this process already holds the owner's cap (no I/O). */
  checkLocalLimit(ownerEmail: string): void {
    if (this.activeCount(ownerEmail) >= this.maxActivePerUser) throw new TurnRunError('turn_limit')
  }

  /** Throws turn_limit when the owner already has TURN_MAX_ACTIVE_PER_USER live runs (this process first, then every process via the database). */
  async checkLimit(ownerEmail: string, token: string): Promise<void> {
    const local = this.activeCount(ownerEmail)
    if (local >= this.maxActivePerUser) throw new TurnRunError('turn_limit')
    if (this.store.countActiveTurnRuns) {
      const all = await this.store.countActiveTurnRuns(ownerEmail, token)
      if (Math.max(local, all) >= this.maxActivePerUser) throw new TurnRunError('turn_limit')
    }
  }

  /**
   * A stop. This process holds the run: the turn is told at once (≤ 0.3 s) and the request is also stored, for the record and for a replica that
   * races it. Otherwise only the stored request reaches the holder, on its next flush or heartbeat (≤ ~1.5 s).
   */
  async cancel(ownerEmail: string, token: string, runId: string): Promise<'cancelling' | 'not_running' | 'not_found'> {
    const held = this.runs.get(runId)
    if (held && held.run.ownerEmail === ownerEmail) {
      held.res.stop({ reason: 'stop', keep: true })
      await this.store.requestCancel(ownerEmail, token, runId).catch(() => 'cancelling' as const)
      return 'cancelling'
    }
    return this.store.requestCancel(ownerEmail, token, runId)
  }

  /**
   * Re-attach: replays `seq > afterSeq`, then follows the run until it ends. A run this process holds is served from memory (no gap between the
   * replay and the live events: both happen in one synchronous step); any other (another replica's, or a finished one) is read from the database
   * and followed by polling. Resolves 'not_found' for a missing run, another owner's run, and events that were already swept.
   */
  async attach(ownerEmail: string, token: string, runId: string, afterSeq: number, sub: Subscriber): Promise<(() => void) | 'not_found'> {
    const after = Number.isFinite(afterSeq) && afterSeq > 0 ? Math.floor(afterSeq) : 0
    const held = this.runs.get(runId)
    if (held) {
      if (held.run.ownerEmail !== ownerEmail) return 'not_found'
      const run = held.run
      for (let i = after; i < run.events.length; i++) sub.send({ seq: i + 1, event: run.events[i] as TurnEvent })
      sub.replayEnd?.()
      run.subscribers.add(sub)
      return () => void run.subscribers.delete(sub)
    }
    let cursor = after
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let polls = 0
    let replayed = false
    const step = async (first: boolean): Promise<'not_found' | 'ok'> => {
      for (;;) {
        const r = await this.store.readTurnEvents(ownerEmail, token, runId, cursor, POLL_PAGE)
        if (!r) return 'not_found'
        if (first && r.status !== 'running' && r.lastSeq > cursor && r.events.length === 0) return 'not_found' // swept: nothing left to replay
        first = false
        if (stopped) return 'ok'
        for (const e of r.events) {
          sub.send(e)
          cursor = e.seq
        }
        if (r.events.length >= POLL_PAGE) continue // more to read right now
        if (!replayed) {
          replayed = true
          sub.replayEnd?.() // what the run had when this connection opened has been sent: the rest is live
        }
        if (r.status !== 'running') {
          stopped = true
          sub.end(r.status)
          return 'ok'
        }
        if (++polls % RECOVER_EVERY_POLLS === 0) await this.store.recoverExpired(ownerEmail, token, { runId }).catch(() => 0)
        return 'ok'
      }
    }
    const first = await step(true)
    if (first === 'not_found') return 'not_found'
    const schedule = () => {
      if (stopped) return
      timer = setTimeout(async () => {
        try {
          await step(false)
        } catch (e: Loose) {
          this.log.warn('turn: attach poll failed', { code: flushFailureCode(e), run_id: runId })
        }
        schedule()
      }, this.pollMs)
      timer.unref?.()
    }
    schedule()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }

  /** Registers the partial-answer saver the drain falls back on (server/domains/chat/turn.ts owns the message format). */
  setSalvage(fn: (run: TurnRun) => Promise<string | number | null>): void {
    this.salvage = fn
  }

  private draining: Promise<void> | null = null

  /**
   * SIGTERM: every run this process holds is stopped with keep-the-partial and given `deadlineMs` to finish. A run whose engine did not finish
   * by then is not abandoned: the client gets its `done` at once, then the run is ended `cancelled` (`shutdown_deadline`) with whatever partial
   * answer its events hold, inside `finalCommitMs`, so the total stays within the AppKit plugin budget (10 s) when the deadline is 8 s.
   * One drain at a time: a second call (another SIGTERM path) gets the first call's promise, so a run is salvaged and finished once.
   */
  drain(deadlineMs: number): Promise<void> {
    if (this.draining) return this.draining
    const p = this.runDrain(deadlineMs).finally(() => {
      this.draining = null
    })
    this.draining = p
    return p
  }

  private async runDrain(deadlineMs: number): Promise<void> {
    for (const { res } of [...this.runs.values()]) res.stop({ reason: 'shutdown', keep: true })
    const end = Date.now() + Math.max(0, deadlineMs)
    while (this.runs.size && Date.now() < end) await new Promise((r) => setTimeout(r, 25))
    const left = [...this.runs.values()]
    if (!left.length) return
    this.log.warn('turn: drain deadline reached', { remaining: left.length, deadline_ms: deadlineMs })
    // 1. the stream's end first: the client must not wait for the database to learn the turn is over
    for (const { run, res } of left) {
      this.log.info('turn: ended at the shutdown deadline', { run_id: run.runId, client_gone: res.gone })
      if (!run.events.some((e) => e?.type === 'done')) run.emit({ type: 'done' })
    }
    // 2. then the durable end: the partial answer saved once, the run `cancelled`
    const settle = Promise.all(
      left.map(async ({ run }) => {
        let messageId: string | number | null = null
        try {
          messageId = (await this.salvage?.(run)) ?? null
        } catch (e: Loose) {
          this.log.warn('turn: partial answer could not be saved at shutdown', { run_id: run.runId, code: flushFailureCode(e) })
        }
        await run.finish({ status: 'cancelled', errorCode: 'shutdown_deadline', messageId })
      }),
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = await Promise.race([settle.then(() => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(true), this.finalCommitMs)))])
    clearTimeout(timer)
    if (!timedOut) return
    const abandoned = [...this.runs.values()].map((x) => x.run)
    this.log.warn('turn: final commit did not finish in time', { remaining: abandoned.length })
    for (const run of abandoned) {
      this.log.warn('turn: run abandoned at shutdown', { run_id: run.runId })
      run.abandon()
    }
  }
}

export function createTurnRunner(o?: ConstructorParameters<typeof TurnRunner>[0]): TurnRunner {
  return new TurnRunner(o)
}

/** The process-wide runner the routes use. */
export const turnRunner = createTurnRunner()
export function drainTurns(deadlineMs: number): Promise<void> {
  return turnRunner.drain(deadlineMs)
}
