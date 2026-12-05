import { useCallback, useEffect, useRef, useState } from 'react'
import * as Icon from './Icons.tsx'
import { useT } from '../lib/i18n.tsx'
import { getJSON } from '../api.ts'
import { fmtCost } from './CostBadge.tsx'
import { USAGE_EVENT, type UsageSummary } from './CostMeter.tsx'

// $0 reads better as "$0.00" than "<$0.01"
const money = (v?: number) => (v !== undefined && v > 0 ? fmtCost(v) : '$0.00')

/**
 * The chat header's cost chip: what the open conversation has cost so far, from the same ledger (GET
 * /api/usage/summary?sessionId=) as the sidebar and the /cost dialog, so it reads the dialog's "Chat total" to the
 * cent. A click hands the summary to `onOpen` (the cost dialog). Nothing renders before a chat exists. It refreshes
 * when a turn ends, when a studio edit lands and when the window regains focus; only the latest request applies and a
 * figure belongs to the chat it was loaded for, so a late answer never shows on another chat. The month is not here
 * (the sidebar keeps it).
 */
export default function SessionCostChip({ sessionId, streaming, onOpen }: { sessionId?: number | string | null; streaming?: boolean; onOpen: (summary: UsageSummary) => void }) {
  const t = useT()
  const [data, setData] = useState<{ sid: string; summary: UsageSummary } | null>(null)
  const seq = useRef(0)
  const sid = sessionId ? String(sessionId) : null
  const load = useCallback(async () => {
    const mine = ++seq.current
    if (!sid) return
    try {
      const summary = await getJSON<UsageSummary>(`/api/usage/summary?sessionId=${encodeURIComponent(sid)}`)
      if (mine === seq.current) setData({ sid, summary })
    } catch {
      // informational: a failed load keeps the last figure for this chat, or nothing
    }
  }, [sid])
  useEffect(() => {
    load()
    return () => {
      seq.current += 1 // a chat change voids the request in flight
    }
  }, [load])
  const was = useRef(streaming)
  useEffect(() => {
    if (was.current && !streaming) load()
    was.current = streaming
  }, [streaming, load])
  useEffect(() => {
    window.addEventListener(USAGE_EVENT, load)
    window.addEventListener('focus', load)
    return () => {
      window.removeEventListener(USAGE_EVENT, load)
      window.removeEventListener('focus', load)
    }
  }, [load])

  const session = data && data.sid === sid ? data.summary.session : null
  if (!data || !session) return null
  const amount = `${session.estimated ? '≈' : ''}${money(session.usd)}`
  return (
    <button
      type="button"
      data-testid="session-cost-chip"
      onClick={() => onOpen(data.summary)}
      title={t('meter.title')}
      aria-haspopup="dialog"
      className="flex items-center justify-center shrink-0 whitespace-nowrap gap-1.5 min-h-9 min-w-9 [@media(pointer:coarse)]:min-w-11 [@media(pointer:coarse)]:min-h-11 rounded-control border border-[var(--border)] bg-[var(--raised)] hover:bg-[var(--surface-2)] px-2 sm:px-2.5 py-1 text-label text-[var(--muted)] tabular-nums transition duration-fast"
    >
      <Icon.Gauge size={15} className={streaming ? 'text-[var(--accent)] animate-pulse' : 'sm:hidden'} />
      {/* the name is the content (WCAG 2.5.3): phones show only the icon, its name is the same text */}
      <span className="sr-only sm:hidden">
        {amount} {t('meter.thisChat')}
      </span>
      <span className="hidden sm:inline">
        <span className="font-medium text-[var(--text)]">{amount}</span> <span className="text-[var(--faint)]">{t('meter.thisChat')}</span>
      </span>
    </button>
  )
}
