import { useEffect } from 'react'
import { parseOauthReturn, OAUTH_RETURN_PARAMS } from '../../lib/a2aOauth.ts'
import { announceReturn } from '../../lib/a2aOauthApi.ts'

// The provider sends the user back to `/?a2a_oauth=ok|error&provider=<id>[&code=<code>]` (the server's callback). The app tells the window that started the
// flow (so its card or row updates), removes the parameters from the address, and, when this is the authorization's own window, closes it. In a window
// that was not opened for this (the same tab) the toast says how it went. Nothing but a provider id and a fixed code is ever read from the address.
export function useOauthReturn(pushToast: (m: string | { message: string; tone?: 'info' | 'error' }) => void, t: (key: string, vars?: Record<string, unknown>) => string) {
  useEffect(() => {
    const r = parseOauthReturn(window.location.search)
    if (!r) return
    const q = new URLSearchParams(window.location.search)
    for (const k of OAUTH_RETURN_PARAMS) q.delete(k)
    const rest = q.toString()
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`)
    announceReturn(r)
    pushToast({ message: r.status === 'ok' ? t('agents.a2aOauth.return.ok') : t('agents.a2aOauth.return.error', { reason: t(`agents.a2aOauth.error.${r.code ?? 'unknown'}`) }), tone: r.status === 'ok' ? 'info' : 'error' })
    if (window.name === 'aip_a2a_oauth') window.setTimeout(() => window.close(), 1500) // the authorization's own window: its job is done
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}
