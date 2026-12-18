import { useEffect, useState } from 'react'
import type { ObservabilityMeta } from '../../../../shared/observability.ts'

// The pending agent-request count for the sidebar's Observability entry (item 28, O5). Admins only (`enabled`); it reads the same
// /meta the page reads, so the number cannot disagree with the tab. It refreshes when the route changes (`refreshKey`) and when the queue
// page reports a new count through `publishPendingCount`. A failed read is "no badge", never an error.
const EVENT = 'ai-prism:obs-pending'

export function publishPendingCount(n: number | null): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent<number | null>(EVENT, { detail: n }))
}

export default function usePendingAgentRequests(enabled: boolean, refreshKey: string): number | null {
  const [n, setN] = useState<number | null>(null)
  useEffect(() => {
    if (!enabled) {
      setN(null)
      return
    }
    const ctrl = new AbortController()
    fetch('/api/admin/observability/meta', { signal: ctrl.signal, headers: { accept: 'application/json' } })
      .then((r) => (r.ok ? (r.json() as Promise<ObservabilityMeta>) : null))
      .then((m) => {
        if (!ctrl.signal.aborted) setN(m && m.tabs?.agentApprovals && typeof m.pendingAgentRequests === 'number' ? m.pendingAgentRequests : null)
      })
      .catch(() => {})
    return () => ctrl.abort()
  }, [enabled, refreshKey])
  useEffect(() => {
    const on = (e: Event) => setN((e as CustomEvent<number | null>).detail)
    window.addEventListener(EVENT, on)
    return () => window.removeEventListener(EVENT, on)
  }, [])
  return n
}
