import type { Loose } from './types.ts'

// Cancellation of one turn. A client that goes away mid-turn (`close` on the
// RESPONSE, not the request: in current Node the request's `close` fires as soon
// as its body has been read, i.e. on every POST):
//   - aborts the turn's own AbortController, whose signal reaches the in-flight
//     gateway request (llm.js), the pending tool call (tools.js), the deck slide
//     queue (deckHtmlGenerate.js) and the post-answer tail, so all of them stop
//     within a second;
//   - ends the response, so no further event is written;
//   - frees the session lock at once, exactly once (`getRelease()` is the
//     route's release, or null before it holds one), so Stop-then-send on the
//     same session is never refused with 409 while abandoned work unwinds.
// Writes go through commit(fn): after a cancel commit() refuses to start, so a
// cancelled turn persists nothing. commit() itself never cuts fn short; the
// answer's fn (commitTurnAnswer, server/db/turnCommit.js) is one transaction
// that checks `signal` last before COMMIT, so a cancel while it writes rolls it
// back, and only a cancel after COMMIT leaves the turn saved (`saved` on
// chat.turn). The lock is already free by then, so to keep the session's write
// order the pending commit is recorded as the session's drain
// (`getSession()`): the next turn awaits it (awaitSessionDrain) right after
// taking the lock, before it writes or reads the history.
// guard(fn) is the same rule for a single write that may come late (a
// compaction save after its summary call): it runs fn only while the turn is
// live, else rejects with the AbortError.
// One controller per turn: a cancel never reaches the next turn on the session.
const sessionDrains = new Map()

 // session id -> Promise of a cancelled turn's pending commit

/** Resolves once no cancelled turn of `sessionId` is still writing (at once in the common case). */
export function awaitSessionDrain(sessionId: Loose) {
  return sessionDrains.get(String(sessionId)) ?? Promise.resolve()
}

export function createTurnCancel(res: Loose, getRelease: () => Loose = () => null, getSession: () => Loose = () => null) {
  const ac = new AbortController()
  let pending: Loose = null // the commit() in progress, if any
  let released = false
  const releaseLock = () => {
    if (released) return
    const release = getRelease()
    if (!release) return // not holding the lock yet: the route's finally frees it
    released = true
    release()
  }
  const state: Loose = {
    gone: false,
    stopped: null as Loose,
    keepOnAbort: false,
    signal: ac.signal,
    async commit(fn: Loose) {
      if (state.gone) return { committed: false }
      const run: Loose = (async () => ({ committed: true, value: await fn() }))()
      pending = run
      try {
        return await run
      } finally {
        if (pending === run) pending = null
      }
    },
    async guard(fn: Loose) {
      const out = await state.commit(fn)
      if (!out.committed) throw ac.signal.reason
      return out.value
    },
  }
  res.on('close', () => {
    if (res.detached) {
      // A DETACHED turn (server/domains/chat/turnRunner.ts): a client leaving never reaches here. This is a STOP (the user, the TURN_MAX_MS ceiling, a shutdown):
      // abort the model and the tools, but KEEP the partial answer (finishTurn commits through the abort and appends the notice); the response
      // stays writable so the rest of the stream (the notice, `done`) is delivered. Only a lost lease (the run is no longer ours) persists nothing.
      state.stopped = res.stopped
      if (res.stopped?.keep) state.keepOnAbort = true
      else {
        state.gone = true
        releaseLock()
      }
      ac.abort()
      return
    }
    // the route already ended the response (writableEnded, 'finish' still to
    // come): the turn completed, a late close is not a cancel
    if (res.writableFinished || res.writableEnded) return
    state.gone = true
    ac.abort()
    const key = getSession()
    if (pending && key != null) {
      const k = String(key)
      const drain = pending.then(
        () => {},
        () => {}
      )
      sessionDrains.set(k, drain)
      drain.then(() => {
        if (sessionDrains.get(k) === drain) sessionDrains.delete(k)
      })
    }
    releaseLock()
    res.end()
  })
  return state
}

// No-op cancellation for callers without a response to watch.
export const NEVER_CANCELLED: Loose = {
  gone: false,
  signal: undefined,
  commit: async (fn: Loose) => ({ committed: true, value: await fn() }),
  guard: (fn: Loose) => fn(),
}
