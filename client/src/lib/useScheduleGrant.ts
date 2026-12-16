// The user's offline grant (sched-g-t5): GET /api/schedules/grant, "Desativar" (DELETE), and the one-click authorization. One read when a component mounts; no polling (the
// window's own answer tells us when it is done). Every component that offers "Authorize" or "Renew" goes through useGrantAuthorize, so the window is opened the same way
// everywhere: synchronously inside the click (a popup opened after an await is blocked), and the same tab is used (redirect mode) when the window was blocked.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { GrantView } from '../../../shared/schedulesOauth.ts'
import { awaitGrantResult, browserWaitDeps, classifyGrant, grantStartUrl, newTabId, returnHash } from './scheduleGrant.ts'
import type { FetchFailure, GrantUi } from './scheduleGrant.ts'

export async function fetchGrant(signal?: AbortSignal): Promise<GrantView> {
  const r = await fetch('/api/schedules/grant', { headers: { Accept: 'application/json' }, signal })
  if (!r.ok) {
    const body = (await r.json().catch(() => ({}))) as { code?: string }
    throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status, code: body.code } satisfies FetchFailure)
  }
  return (await r.json()) as GrantView
}

/** "Desativar": deletes the grant; her active schedules pause on the server. Resolves with the new view. */
export async function revokeGrant(): Promise<GrantView> {
  const r = await fetch('/api/schedules/grant', { method: 'DELETE', headers: { Accept: 'application/json' } })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return (await r.json()) as GrantView
}

export interface GrantState {
  view: GrantView | null
  /** null while the first read is in flight */
  ui: GrantUi | null
  reload: () => Promise<void>
  /** the view after a "Desativar" or a finished authorization, with no second request */
  setView: (v: GrantView) => void
}

/** `enabled=false` makes no request at all (a card that is only being read, a shared copy). */
export function useScheduleGrant(enabled = true): GrantState {
  const [view, setView] = useState<GrantView | null>(null)
  const [failure, setFailure] = useState<FetchFailure | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const reload = useCallback(async () => {
    try {
      const v = await fetchGrant()
      if (!alive.current) return
      setView(v)
      setFailure(null)
    } catch (e) {
      if (alive.current) setFailure({ status: (e as FetchFailure).status, code: (e as FetchFailure).code })
    }
  }, [])
  useEffect(() => {
    if (enabled) void reload()
  }, [enabled, reload])
  const apply = useCallback((v: GrantView) => {
    setView(v)
    setFailure(null)
  }, [])
  return { view, ui: view || failure ? classifyGrant(view, failure ?? undefined) : null, reload, setView: apply }
}

/** The hash route the window and the redirect come back to: the page the user is on. */
export const currentReturn = (): string => returnHash(typeof location === 'undefined' ? '' : location.hash)

/** Opens the authorization window. MUST be called synchronously in a click handler. `win` is null when the browser blocked it. */
export function openGrantWindow(returnTo: string = currentReturn()): { win: Window | null; tabId: string } {
  const tabId = newTabId()
  let win: Window | null = null
  try {
    win = window.open(grantStartUrl({ mode: 'popup', returnTo, tabId }), 'aiprism-grant', 'popup=yes,width=520,height=680')
  } catch {
    win = null
  }
  return { win, tabId }
}

/** The same tab goes to the platform and comes back to `returnTo` (the window was blocked). */
export function redirectToGrant(returnTo: string = currentReturn()): void {
  window.location.assign(grantStartUrl({ mode: 'redirect', returnTo }))
}

export const waitForGrant = (tabId: string, win: Window | null, onSlow?: () => void) => awaitGrantResult(tabId, win, browserWaitDeps(), { onSlow })

export type AuthorizeState = { kind: 'idle' } | { kind: 'waiting'; slow: boolean } | { kind: 'blocked' } | { kind: 'closed' } | { kind: 'failed'; code: string } | { kind: 'done' }

/** "Authorize" / "Renew" outside the card: one click opens the window; a blocked window turns the next click into the same-tab redirect. */
export function useGrantAuthorize(onDone: () => void) {
  const [state, setState] = useState<AuthorizeState>({ kind: 'idle' })
  const cancel = useRef<(() => void) | null>(null)
  useEffect(() => () => cancel.current?.(), [])
  const stateRef = useRef(state)
  stateRef.current = state
  const authorize = useCallback(() => {
    if (stateRef.current.kind === 'blocked') return redirectToGrant()
    const { win, tabId } = openGrantWindow()
    if (!win) return setState({ kind: 'blocked' })
    setState({ kind: 'waiting', slow: false })
    const w = waitForGrant(tabId, win, () => setState((s) => (s.kind === 'waiting' ? { kind: 'waiting', slow: true } : s)))
    cancel.current = w.cancel
    void w.promise.then((o) => {
      if (o.kind === 'ok') {
        setState({ kind: 'done' })
        onDone()
      } else setState(o.kind === 'failed' ? { kind: 'failed', code: o.code } : { kind: 'closed' })
    })
  }, [onDone])
  return { state, authorize }
}
