import { useEffect, useRef, useState } from 'react'
import { projectsApi } from '../projects/projectsApi.ts'
import { busyNotice, nextBusy } from '../projects/projectsLogic.ts'
import type { SessionShare } from './shareLogic.ts'

interface Args {
  sessionId: string | number | null | undefined
  /** my own turn is streaming: the poll waits (my turn is its own state) */
  streaming: boolean
  email?: string | null
  /** bump to read the payload again now (the sharing dialog changed something) */
  version?: number
  /** another participant's turn finished: read the thread again */
  onTurnFinished?: () => void
}

const POLL_MS = 3000

/**
 * The live-share state of the open chat (ui-polish-r3 SH8, design section 2 "Live chat, step by step"). The session payload carries
 * `share` ({ mode: 'live', myRole, owner | recipients }) and `busy` ({ by }). It is read once when the chat opens; while the chat is
 * shared live it is read again every 3 s for as long as the tab is visible (the useSessionBusy pattern), which gives "<name> is
 * answering…" and, when that person's answer lands, a call to `onTurnFinished` so the new turns show.
 *
 * A chat nobody shares is read once and never polled. A failed read keeps what was known about the share (the access rules are the
 * server's: a stale role only changes what the UI offers, never what is allowed) and clears the "answering" indicator.
 */
export function useLiveChat({ sessionId, streaming, email, version = 0, onTurnFinished }: Args) {
  const [share, setShare] = useState<SessionShare | null>(null)
  const [owner, setOwner] = useState<string | null>(null)
  const [busy, setBusy] = useState<{ by?: string | null } | null>(null)
  const alive = useRef(0)
  const finished = useRef(onTurnFinished)
  finished.current = onTurnFinished
  const prevAnswering = useRef<string | null>(null)

  // another chat opened, or my own turn started: nothing known about "answering" survives
  useEffect(() => {
    setBusy((b) => nextBusy(b, { type: streaming ? 'streaming-started' : 'session-changed' }))
  }, [sessionId, streaming])
  useEffect(() => {
    setShare(null)
    setOwner(null)
  }, [sessionId])

  useEffect(() => {
    if (sessionId == null || sessionId === '') return undefined
    const run = ++alive.current
    let timer: ReturnType<typeof setTimeout> | null = null
    let polling = false
    const tick = async () => {
      if (run !== alive.current) return
      if (!streaming && document.visibilityState !== 'hidden') {
        try {
          const r = await projectsApi.session(sessionId)
          if (run !== alive.current) return
          setShare(r.share ?? null)
          setOwner(r.share?.owner ?? r.session?.owner_email ?? null)
          setBusy((b) => nextBusy(b, { type: 'poll', busy: r.busy }))
          polling = Boolean(r.share) // a project chat is polled by useSessionBusy (D88: a chat is never both)
        } catch {
          if (run !== alive.current) return
          setBusy((b) => nextBusy(b, { type: 'poll-failed' }))
        }
      }
      // a chat nobody shares needs no poll: it is read again when my own turn ends or the sharing dialog changes something
      if (run === alive.current && polling) timer = setTimeout(tick, POLL_MS)
    }
    void tick()
    return () => {
      alive.current++
      if (timer) clearTimeout(timer)
    }
  }, [sessionId, streaming, version])

  const answeringBy = busyNotice(busy, email)
  useEffect(() => {
    if (prevAnswering.current && !answeringBy) finished.current?.()
    prevAnswering.current = answeringBy
  }, [answeringBy])

  return { share, owner, answeringBy }
}
