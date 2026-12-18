// Following a turn that runs on the server (v2-scope runner-t3, design-runner.md §4.2).
//
// A turn is detached from the request that started it: its frames carry an `id:` (the run's `seq`), and `GET /api/turns/:id/events?after=N` replays
// `seq > N` and then goes live, ending with {type:'run_end', status}. So a dropped connection, a reload and a tab coming back to the foreground are
// all the same move: attach again from the last seq seen. Nothing is delivered twice because a frame at or below `lastSeq` is dropped here, whatever
// the server sends.
//
// The pieces are plain functions over injected `attach`/`sleep`, so the tests count calls and delays instead of waiting for them.

/** The frames of a run as the handler sees them; `id` is the SSE `id:` (null for frames that carry none, like run_end). */
export type RunFrame = { type?: string; [key: string]: unknown }
export type OnFrame = (event: RunFrame, id: number | null) => void

/** Waits between failed attaches (ms): the attempts are 1 + this many, then the run counts as unreachable. */
export const FOLLOW_BACKOFF_MS: readonly number[] = Object.freeze([500, 1000, 2000, 4000, 8000])

/** What a stream of a run has shown so far: its id, the last seq, and whether the turn's own `done` frame went by. */
export interface RunTracker {
  runId: string | null
  lastSeq: number
  done: boolean
  /** Records a frame; false when its seq was already seen (a replay), so the caller must not apply it again. */
  onFrame(event: RunFrame, id: number | null): boolean
}

export function createRunTracker(): RunTracker {
  const t: RunTracker = {
    runId: null,
    lastSeq: 0,
    done: false,
    onFrame(event, id) {
      if (id !== null) {
        if (id <= t.lastSeq) return false
        t.lastSeq = id
      }
      if (event.type === 'run' && typeof event.runId === 'string') t.runId = event.runId
      if (event.type === 'done') t.done = true
      return true
    },
  }
  return t
}

export interface FollowDeps {
  /** Opens `GET /api/turns/:id/events?after=N` and feeds each frame to `onFrame`; resolves when the connection closes, throws on a failure (`status` set for an HTTP one). */
  attach(runId: string, after: number, onFrame: OnFrame, signal: AbortSignal): Promise<void>
  sleep(ms: number, signal: AbortSignal): Promise<void>
}

export interface FollowArgs {
  runId: string
  /** the last seq already applied; 0 replays the whole run */
  after: number
  onFrame: OnFrame
  signal: AbortSignal
  /** armed while a connection is open: calling it drops that connection and attaches again at once (the tab became visible) */
  kick?: { current: (() => void) | null }
  backoffMs?: readonly number[]
}

/** A run's own end status (succeeded, failed, cancelled, interrupted), or why following stopped: gone (404), unreachable (out of attempts), aborted. */
export interface FollowResult {
  status: string
  lastSeq: number
}

export async function followRun(deps: FollowDeps, { runId, after, onFrame, signal, kick, backoffMs = FOLLOW_BACKOFF_MS }: FollowArgs): Promise<FollowResult> {
  let lastSeq = after
  let failures = 0
  while (!signal.aborted) {
    const conn = new AbortController()
    const onAbort = () => conn.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    let kicked = false
    if (kick) {
      kick.current = () => {
        kicked = true
        conn.abort()
      }
    }
    let ended: string | null = null
    let progressed = false
    let failure: { status?: number } | null = null
    try {
      await deps.attach(
        runId,
        lastSeq,
        (event, id) => {
          if (event.type === 'run_end') {
            ended = String(event.status ?? 'unknown')
            return
          }
          if (id !== null) {
            if (id <= lastSeq) return // a replayed frame: already applied
            lastSeq = id
            progressed = true
          }
          onFrame(event, id)
        },
        conn.signal
      )
    } catch (e) {
      failure = { status: (e as { status?: number }).status }
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (kick) kick.current = null
      conn.abort()
    }
    if (ended !== null) return { status: ended, lastSeq }
    if (signal.aborted) break
    if (failure?.status === 404) return { status: 'gone', lastSeq }
    if (kicked) {
      failures = 0
      continue
    }
    if (progressed) failures = 0
    if (failures >= backoffMs.length) return { status: 'unreachable', lastSeq }
    await deps.sleep(backoffMs[failures]!, signal)
    failures++
  }
  return { status: 'aborted', lastSeq }
}
