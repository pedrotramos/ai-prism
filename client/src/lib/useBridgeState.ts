// The user's scheduled-tasks activation state (GET /api/schedules/bridge). One read when the row mounts; while `watchKey` is a number
// (the activation dialog is open and the user went to the activation page) it polls every 5 s for at most 5 min, and it stops on
// close (watchKey back to null), on active, on feature off, and at the timeout. A new watchKey restarts the watch (Try again).
import { useCallback, useEffect, useRef, useState } from 'react'
import { classifyBridge, createBridgePoller } from './scheduleBridge.ts'
import type { ActivationUi, BridgeView, FetchFailure } from './scheduleBridge.ts'

export async function fetchBridge(signal?: AbortSignal): Promise<BridgeView> {
  const r = await fetch('/api/schedules/bridge', { headers: { Accept: 'application/json' }, signal })
  if (!r.ok) {
    const body = (await r.json().catch(() => ({}))) as { code?: string }
    throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status, code: body.code } satisfies FetchFailure)
  }
  return (await r.json()) as BridgeView
}

export async function forgetBridge(): Promise<void> {
  const r = await fetch('/api/schedules/bridge', { method: 'DELETE' })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
}

export interface BridgeState {
  view: BridgeView | null
  /** null while the first read is in flight */
  ui: ActivationUi | null
  timedOut: boolean
  reload: () => Promise<void>
}

export function useBridgeState(watchKey: number | null): BridgeState {
  const [view, setView] = useState<BridgeView | null>(null)
  const [failure, setFailure] = useState<FetchFailure | null>(null)
  const [timedOut, setTimedOut] = useState(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const apply = useCallback((v: BridgeView) => {
    if (!alive.current) return
    setView(v)
    setFailure(null)
  }, [])

  const reload = useCallback(async () => {
    try {
      apply(await fetchBridge())
    } catch (e) {
      if (alive.current) setFailure({ status: (e as FetchFailure).status, code: (e as FetchFailure).code })
    }
  }, [apply])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    if (watchKey === null) return undefined
    setTimedOut(false)
    const poller = createBridgePoller({ fetchState: fetchBridge, onState: apply, onTimeout: () => alive.current && setTimedOut(true) })
    poller.start()
    return () => poller.stop()
  }, [watchKey, apply])

  return { view, ui: view || failure ? classifyBridge(view, failure ?? undefined) : null, timedOut, reload }
}
