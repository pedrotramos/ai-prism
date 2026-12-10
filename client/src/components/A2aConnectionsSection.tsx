import { useCallback, useEffect, useState } from 'react'
import * as Icon from './Icons.tsx'
import { useT } from '../lib/i18n.tsx'
import { disconnectOauth, listOauthProviders, openAuthorize, watchReturn } from '../lib/a2aOauthApi.ts'
import type { OauthProviderRow } from '../lib/a2aOauthApi.ts'

// "Minhas conexões" (agents-t11): one row per provider the user's A2A agents sign in to, with whether she is connected, Connect (opens the provider in its own
// window) and Disconnect (deletes her stored tokens). Hidden when no agent needs a sign-in. Nothing here ever holds a token.
export default function A2aConnectionsSection({ open }: { open: boolean }) {
  const t = useT()
  const [rows, setRows] = useState<OauthProviderRow[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    try {
      setRows(await listOauthProviders())
      setError('')
    } catch {
      setRows([])
    }
  }, [])
  useEffect(() => {
    if (open) void load()
  }, [open, load])
  useEffect(() => watchReturn(() => void load()), [load])

  const disconnect = async (p: OauthProviderRow) => {
    setBusy(p.id)
    try {
      await disconnectOauth(p.id)
      await load()
    } catch {
      setError(t('agents.a2aOauth.connections.disconnectFailed'))
    } finally {
      setBusy(null)
    }
  }

  if (!rows || rows.length === 0) return null
  return (
    <section aria-labelledby="a2a-connections-title" data-a2a-connections>
      <h3 id="a2a-connections-title" className="text-title font-semibold flex items-center gap-2">
        <Icon.Link size={16} /> {t('agents.a2aOauth.connections.title')}
      </h3>
      <p className="text-label text-[var(--muted)] mt-0.5">{t('agents.a2aOauth.connections.subtitle')}</p>
      {error && (
        <p role="alert" className="text-label text-[var(--danger)] mt-1">
          {error}
        </p>
      )}
      <ul className="mt-2 space-y-2">
        {rows.map((p) => (
          <li key={p.id} data-a2a-connection={p.id} className="rounded-xl border border-[var(--border)] p-3">
            <div className="flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <div className="font-medium text-body truncate">{p.displayName}</div>
                {p.agents.length > 0 && <div className="text-label text-[var(--muted)] truncate">{t('agents.a2aOauth.connections.usedBy', { agents: p.agents.map((a) => a.name).join(', ') })}</div>}
              </div>
              <span
                className={`text-caption border rounded px-1.5 py-0.5 shrink-0 ${p.connected ? 'text-[var(--success)] border-[color-mix(in_srgb,var(--success)_50%,transparent)]' : 'text-[var(--warning)] border-[color-mix(in_srgb,var(--warning)_50%,transparent)]'}`}
              >
                {p.connected ? t('agents.a2aOauth.connections.connected') : t('agents.a2aOauth.connections.notConnected')}
              </span>
            </div>
            <div className="mt-2.5 flex items-center gap-2 justify-end">
              {!p.removed && (
                <button
                  type="button"
                  onClick={() => openAuthorize(p.id, p.agents[0]?.key)}
                  className={`rounded-lg text-label font-semibold px-3 min-h-8 ${p.connected ? 'border border-[var(--border)] hover:bg-[var(--surface-2)]' : 'bg-action text-on-action hover:opacity-90'}`}
                >
                  {p.connected ? t('agents.a2aOauth.connections.reconnect') : t('agents.a2aOauth.connections.connect')}
                </button>
              )}
              {p.connected && (
                <button
                  type="button"
                  onClick={() => disconnect(p)}
                  disabled={busy === p.id}
                  className="rounded-lg border border-[var(--border)] hover:bg-[var(--surface-2)] text-[var(--muted)] text-label px-3 min-h-8 disabled:opacity-50"
                >
                  {t('agents.a2aOauth.connections.disconnect')}
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
