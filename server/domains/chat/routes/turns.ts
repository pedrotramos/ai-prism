// The routes of a detached turn (v2-scope runner-t2, design-runner.md §4.2): find the active run of a chat, re-attach to its event stream, stop it.
//   GET  /api/sessions/:id/turn      200 {runId, status, lastSeq, route, startedAt} for the chat's running run, or one that ended in the last 60 s
//                                    other than succeeded (the client says "interrupted"); 204 otherwise; 404 for a chat the caller cannot use
//   GET  /api/turns/:runId/events    SSE: replay of `seq > N` (Last-Event-ID header or ?after=N, default 0 = everything), then live, then
//                                    {type:'run_end', status} and the response closes; 404 for a run that is not the caller's or was swept
//   POST /api/turns/:runId/background  204 the user left the chat of this run (it keeps running); 404 for a run that is not the caller's
//   GET  /api/turns/unread           200 { unread: [{sessionId, status: 'succeeded'|'failed'}], running: [sessionId] }: ids and a status, never content
//   POST /api/sessions/:id/turn/opened 204 the chat was opened: its unread mark clears (own runs only; another user's call changes nothing)
//   POST /api/turns/:runId/cancel    202 {state:'cancelling'|'not_running'} (a stop keeps the partial answer), 404 for a run that is not the caller's
// Owner-scoped like everything else: row-level security plus `owner_email` in every statement (server/db/turnRuns.ts); another user's run is a 404.
import type { Express } from 'express'

import { authed } from '../../../routes/authed.ts'
import { auth } from '../../../middleware/auth.ts'
import { ensureReady } from '../../../middleware/ensureReady.ts'
import { getSession } from '../../../db/sessions.ts'
import { activeTurnForSession, markBackgrounded, markOpened, recoverExpired, turnRunMeta, unreadTurns } from '../../../db/turnRuns.ts'
import { openSse, sendRetry, sendWithId, startPing } from '../../../sse.ts'
import { turnRunner } from '../turnRunner.ts'
import { logger } from '../../../log.ts'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** how long after it ended an unsuccessful run is still reported (so the client can say "interrupted") */
export const RECENT_ENDED_MS = 60_000

/** Last-Event-ID wins over ?after= (a browser sets it on its own reconnects); anything that is not a non-negative integer is 0. */
export function cursorOf(header: unknown, query: unknown): number {
  const raw = header !== undefined && header !== '' ? header : query
  const n = Number(Array.isArray(raw) ? raw[0] : raw)
  return Number.isInteger(n) && n > 0 ? n : 0
}

export default function registerTurnRoutes(app: Express) {
  app.get('/api/sessions/:id/turn', auth, async (req, res) => {
    try {
      const { email, token } = authed(req)
      await ensureReady(authed(req))
      const sessionId = String(req.params.id)
      if (!(await getSession(email, token, sessionId))) return res.status(404).json({ error: 'sessão não encontrada' })
      await recoverExpired(email, token, { sessionId }) // a crashed run is `interrupted` the moment anybody asks
      const active = await activeTurnForSession(email, token, sessionId, { recentEndedMs: RECENT_ENDED_MS })
      if (!active) return res.status(204).end()
      const meta = await turnRunMeta(email, token, active.runId)
      return res.json({ runId: active.runId, status: active.status, lastSeq: active.lastSeq, route: meta?.route ?? null, startedAt: meta?.startedAt ?? null })
    } catch (e) {
      logger.warn('turn probe failed', { err: e })
      res.status(500).json({ error: 'turn_probe_failed' })
    }
  })

  app.get('/api/turns/:runId/events', auth, async (req, res) => {
    let detach: (() => void) | null = null
    let stopPing: (() => void) | null = null
    let opened = false
    try {
      const { email, token } = authed(req)
      const runId = String(req.params.runId)
      if (!UUID_RE.test(runId)) return res.status(404).json({ error: 'run_not_found' })
      await ensureReady(authed(req))
      const after = cursorOf(req.headers['last-event-id'], req.query.after)
      const open = () => {
        if (opened) return
        opened = true
        openSse(res)
        sendRetry(res)
        stopPing = startPing(res)
      }
      const sub = {
        send(e: { seq: number; event: unknown }) {
          open()
          sendWithId(res, e.seq, e.event)
        },
        replayEnd() {
          open()
          if (!res.writableEnded) res.write(`data: ${JSON.stringify({ type: 'replay_end' })}\n\n`)
        },
        end(status: string) {
          open()
          if (!res.writableEnded) res.write(`data: ${JSON.stringify({ type: 'run_end', status })}\n\n`)
          stopPing?.()
          res.end()
        },
      }
      res.on('close', () => {
        detach?.()
        stopPing?.()
      })
      const attached = await turnRunner.attach(email, token, runId, after, sub)
      if (attached === 'not_found') return res.status(404).json({ error: 'run_not_found' }) // nothing was sent: still a plain 404
      detach = attached
      open() // a quiet run: the headers go out now, the client waits on the stream
      if (res.destroyed) detach()
    } catch (e) {
      logger.warn('turn attach failed', { err: e })
      if (!opened) res.status(500).json({ error: 'turn_attach_failed' })
      else res.end()
    }
  })

  app.post('/api/turns/:runId/background', auth, async (req, res) => {
    try {
      const { email, token } = authed(req)
      const runId = String(req.params.runId)
      if (!UUID_RE.test(runId)) return res.status(404).json({ error: 'run_not_found' })
      await ensureReady(authed(req))
      if (!(await markBackgrounded(email, token, runId))) return res.status(404).json({ error: 'run_not_found' })
      return res.status(204).end()
    } catch (e) {
      logger.warn('turn background failed', { err: e })
      res.status(500).json({ error: 'turn_background_failed' })
    }
  })

  app.get('/api/turns/unread', auth, async (req, res) => {
    try {
      const { email, token } = authed(req)
      await ensureReady(authed(req))
      res.setHeader('Cache-Control', 'private, no-store')
      res.json(await unreadTurns(email, token))
    } catch (e) {
      logger.warn('turn unread failed', { err: e })
      res.status(500).json({ error: 'turn_unread_failed' })
    }
  })

  app.post('/api/sessions/:id/turn/opened', auth, async (req, res) => {
    try {
      const { email, token } = authed(req)
      const sessionId = String(req.params.id)
      if (!/^[0-9]{1,18}$/.test(sessionId)) return res.status(404).json({ error: 'not_found' })
      await ensureReady(authed(req))
      await markOpened(email, token, sessionId)
      return res.status(204).end()
    } catch (e) {
      logger.warn('turn opened failed', { err: e })
      res.status(500).json({ error: 'turn_opened_failed' })
    }
  })

  app.post('/api/turns/:runId/cancel', auth, async (req, res) => {
    try {
      const { email, token } = authed(req)
      const runId = String(req.params.runId)
      if (!UUID_RE.test(runId)) return res.status(404).json({ error: 'run_not_found' })
      await ensureReady(authed(req))
      const state = await turnRunner.cancel(email, token, runId)
      if (state === 'not_found') return res.status(404).json({ error: 'run_not_found' })
      return res.status(202).json({ state })
    } catch (e) {
      logger.warn('turn cancel failed', { err: e })
      res.status(500).json({ error: 'turn_cancel_failed' })
    }
  })
}
