import { useCallback, useEffect, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { reasonKey } from '../../lib/a2aOauth.ts'
import type { AuthCard } from '../../lib/a2aOauth.ts'
import { listOauthProviders, openAuthorize, watchReturn } from '../../lib/a2aOauthApi.ts'

// The "Autorizar" card of an A2A agent that needs the user's own sign-in (agents-t11, design-agents §6.2): the call ended auth_required for a provider, so the
// message says which agent, why, and offers the way forward: Authorize (opens the provider in its own window), then "Tentar novamente", which re-runs the
// turn through the same route a Retry uses. The card never holds a token: the server keeps them; the window only reports a provider id and a fixed code.
type Phase = 'idle' | 'waiting' | 'connected' | 'error'

interface Props {
  card: AuthCard
  agentName?: string
  /** re-run the turn (the message's own Retry); absent while the turn is streaming */
  onRetry?: (() => void) | null
}

export default function AgentAuthCard({ card, agentName, onRetry }: Props) {
  const t = useT()
  const [phase, setPhase] = useState<Phase>('idle')
  const [name, setName] = useState(card.provider)
  const [code, setCode] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const row = (await listOauthProviders()).find((p) => p.id === card.provider)
      if (row) {
        setName(row.displayName)
        if (row.connected) setPhase('connected')
      }
    } catch {
      /* the card still works: Authorize does not depend on this */
    }
  }, [card.provider])

  useEffect(() => {
    void refresh()
  }, [refresh])
  // the authorization's own window reports back; coming back to this tab is the fallback where the browser did not deliver it
  useEffect(() => {
    const off = watchReturn((r) => {
      if (r.provider !== card.provider && r.provider !== 'unknown') return
      if (r.status === 'ok') setPhase('connected')
      else {
        setCode(r.code)
        setPhase('error')
      }
    })
    const onFocus = () => {
      if (phase === 'waiting') void refresh()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      off()
      window.removeEventListener('focus', onFocus)
    }
  }, [card.provider, phase, refresh])

  const authorize = () => {
    setCode(null)
    setPhase(openAuthorize(card.provider, card.key) ? 'waiting' : 'error')
  }
  const btn = 'tap-target inline-flex items-center gap-1.5 rounded-control px-3 text-label font-semibold transition duration-fast'
  const primary = `${btn} bg-accent-strong text-on-accent hover:brightness-110`
  const secondary = `${btn} bg-surface border border-border text-fg hover:bg-surface-3`

  return (
    <div data-a2a-auth={card.provider} data-phase={phase} className="mt-3 flex flex-wrap items-start gap-x-3 gap-y-2 rounded-control border border-border bg-info-soft px-3 py-2.5">
      <span className={`mt-0.5 shrink-0 ${phase === 'connected' ? 'text-success' : phase === 'error' ? 'text-danger' : 'text-info'}`} aria-hidden>
        {phase === 'connected' ? <Icon.Check size={16} /> : phase === 'error' ? <Icon.AlertTriangle size={16} /> : <Icon.Lock size={16} />}
      </span>
      <div className="flex-1 min-w-48">
        <p className="text-body font-semibold text-fg">
          {phase === 'connected' ? t('agents.a2aOauth.card.connected', { provider: name }) : t('agents.a2aOauth.card.title', { agent: agentName || t('agents.a2aOauth.card.thisAgent'), provider: name })}
        </p>
        <p role={phase === 'error' ? 'alert' : 'status'} className="text-label text-muted mt-0.5">
          {phase === 'connected'
            ? t('agents.a2aOauth.card.connectedHint')
            : phase === 'waiting'
              ? t('agents.a2aOauth.card.waiting')
              : phase === 'error'
                ? t(`agents.a2aOauth.error.${code ?? 'unknown'}`)
                : t(reasonKey(card.reason), { provider: name })}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
        {phase === 'connected' ? (
          onRetry && (
            <button type="button" onClick={onRetry} className={primary}>
              <Icon.Regenerate size={14} /> {t('agents.a2aOauth.card.retry')}
            </button>
          )
        ) : (
          <button type="button" onClick={authorize} className={phase === 'waiting' ? secondary : primary}>
            <Icon.Link size={14} /> {phase === 'waiting' ? t('agents.a2aOauth.card.authorizeAgain') : t('agents.a2aOauth.card.authorize')}
          </button>
        )}
      </div>
    </div>
  )
}
