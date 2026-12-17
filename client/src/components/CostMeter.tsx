import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { chatDecimals } from '../../../shared/costRecon.ts'
import { getJSON } from '../api.ts'

// Fired by surfaces that spend outside a chat turn (studio AI edits) so the
// spend figure refreshes without polling. See notifyUsageChanged().
export const USAGE_EVENT = 'prism-usage-changed'
export function notifyUsageChanged() {
  window.dispatchEvent(new Event(USAGE_EVENT))
}

export interface MonthSpend {
  amountUsd: number
  /** the month's lines, as the dialog shows them: the sidebar's figure is derived from the dialog's displayed total, so it needs them */
  buckets?: UsageMonthBucket[]
  estimated: boolean
  loading: boolean
  /** the last load failed; `amountUsd` is then the last known figure (stale) or 0 when there never was one */
  error: boolean
  /** a figure was loaded before the failure, so `amountUsd` is real but possibly out of date */
  stale: boolean
  retry: () => void
}

/**
 * This month's spend for the sidebar card (Q6-A: everyone sees their own).
 * Same source as the cost pill (GET /api/usage/summary, month only). It
 * refreshes when a turn ends, when a studio edit lands and when the window
 * regains focus. Only the latest request applies (a sequence counter), so a slow
 * older response never overwrites a newer total. A failed load is reported
 * (`error`), keeping the last known figure marked stale, with `retry`.
 */
export function useMonthSpend(streaming?: boolean, sessionId?: string | null): MonthSpend {
  const [state, setState] = useState<{ amountUsd: number; estimated: boolean; buckets?: UsageMonthBucket[] } | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const seq = useRef(0)
  const load = useCallback(async () => {
    const mine = ++seq.current
    try {
      // with the open chat, so the buckets are the ones the dialog will show (its precision depends on them)
      const d = await getJSON<UsageSummary>(sessionId ? `/api/usage/summary?sessionId=${encodeURIComponent(sessionId)}` : '/api/usage/summary')
      if (mine !== seq.current) return
      setState({ amountUsd: d.month?.usd ?? 0, estimated: !!d.month?.estimated, buckets: d.month?.buckets })
      setError(false)
    } catch {
      if (mine !== seq.current) return
      setError(true)
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [sessionId])
  useEffect(() => {
    load()
    window.addEventListener(USAGE_EVENT, load)
    window.addEventListener('focus', load)
    return () => {
      window.removeEventListener(USAGE_EVENT, load)
      window.removeEventListener('focus', load)
    }
  }, [load])
  const was = useRef(streaming)
  useEffect(() => {
    if (was.current && !streaming) load()
    was.current = streaming
  }, [streaming, load])
  return { amountUsd: state?.amountUsd ?? 0, buckets: state?.buckets, estimated: state?.estimated ?? false, loading, error, stale: error && !!state, retry: load }
}

// What the ledger reports (GET /api/usage/summary; server/usage.js). The month feeds the sidebar's spend
// card; the open chat's own figure is read on demand by the /cost command.
export interface KindUsage {
  calls: number
  usd: number
  /** calls of this kind that had no price (their cost is unknown, not $0) */
  unpricedCalls?: number
}

export interface UsageMonthBucket {
  key: 'thisChat' | 'otherChats' | 'deleted' | 'scheduled' | 'deploy' | 'other'
  usd: number
  calls: number
  /** distinct chats behind the line (otherChats, deleted) */
  chats?: number
}

/** A ledger item with calls that have no price (never "$0.00": it is unknown). `model` is the provider for a tool kind. */
export interface UnpricedItem {
  kind: string
  model: string | null
  calls: number
}

interface UsageBucket {
  usd: number
  /** the part of `usd` that wrote the chats' answers (what the answer footers add up to) */
  answersUsd?: number
  /** everything else the ledger holds: intent routing, titles, embeddings, media, images, studio edits, web search */
  overheadUsd?: number
  estimated?: boolean
  unpriced?: boolean
}

export interface UsageSummary {
  month?: Partial<UsageBucket> & { resetsAt?: string; timezone?: string; unattributedUsd?: number; buckets?: UsageMonthBucket[]; unpricedItems?: UnpricedItem[] }
  /** `usd` is the chat's whole life; `monthUsd` the part of it inside the same month window as `month`;
   *  `outsideTurnsUsd` the part no message footer carries (studio edits, failed or removed messages) */
  session?: (UsageBucket & { monthUsd?: number; outsideTurnsUsd?: number; minFooterUsd?: number | null; unpricedItems?: UnpricedItem[]; byKind: Record<string, KindUsage> }) | null
}


// The open chat's figures the message footers are reconciled against (the header chip loads them; the footers are a table at the
// chat's precision, with what no footer carries as a hidden line, so footers + that = the chip). One entry: the chat on screen.
export interface ChatCost {
  sid: string
  decimals: 2 | 3 | 4
  outsideUsd: number
}
let chatCost: ChatCost | null = null
const chatCostListeners = new Set<() => void>()
export function publishChatCost(sid: string, session: NonNullable<UsageSummary['session']> | null | undefined): void {
  const next = session ? { sid, decimals: chatDecimals(session.byKind, session.minFooterUsd), outsideUsd: session.outsideTurnsUsd ?? 0 } : null
  if (next?.sid === chatCost?.sid && next?.decimals === chatCost?.decimals && next?.outsideUsd === chatCost?.outsideUsd) return
  chatCost = next
  chatCostListeners.forEach((l) => l())
}
export function useChatCost(sid: string | null): ChatCost | null {
  const cur = useSyncExternalStore(
    (l) => (chatCostListeners.add(l), () => void chatCostListeners.delete(l)),
    () => chatCost,
    () => null
  )
  return cur && sid && cur.sid === sid ? cur : null
}
