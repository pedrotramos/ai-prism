// The browser's side of the per-user OAuth of an A2A agent (agents-t11): the list of connections, Disconnect, opening the authorization in its own window and
// hearing back from it. No token ever reaches the browser: the server keeps them, and the window only carries a provider id and a fixed code back.
import { getJSON } from '../api.ts'
import { OAUTH_CHANNEL, startPath } from './a2aOauth.ts'
import type { OauthReturn } from './a2aOauth.ts'

export interface OauthProviderRow {
  id: string
  displayName: string
  connected: boolean
  expiresAt: number | null
  hasRefresh: boolean
  scopes: string[]
  removed?: boolean
  agents: { key: string; name: string }[]
}

export const listOauthProviders = async (): Promise<OauthProviderRow[]> => (await getJSON<{ providers?: OauthProviderRow[] }>('/api/a2a/oauth')).providers ?? []
/** Disconnect: the server answers 204 with no body, so this is not the JSON `del` helper. */
export async function disconnectOauth(provider: string): Promise<void> {
  const r = await fetch(`/api/a2a/oauth/${encodeURIComponent(provider)}`, { method: 'DELETE' })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
}

/**
 * Opens the authorization (the server redirects to the provider) in its own window; false when there is nothing valid to open or the browser BLOCKED it.
 * Not `noopener`: that makes window.open return null even when the window opened, so a null could not tell blocked from opened. The window is opened
 * normally and its `opener` is cut at once, before the provider's page can load (the navigation is asynchronous), so it never reaches back into the app.
 */
export function openAuthorize(provider: string, agentKey?: string | null): boolean {
  const path = startPath(provider, agentKey)
  if (!path || typeof window === 'undefined') return false
  const w = window.open(path, 'aip_a2a_oauth')
  if (!w) return false
  try {
    w.opener = null
  } catch {
    /* it opened; an opener that cannot be written is not a blocked popup */
  }
  return true
}

/** The window the provider returned to tells the app that opened it how it went (same origin, nothing but the provider id and a code). */
export function announceReturn(r: OauthReturn): void {
  if (typeof BroadcastChannel === 'undefined') return
  const ch = new BroadcastChannel(OAUTH_CHANNEL)
  ch.postMessage(r)
  ch.close()
}
export function watchReturn(cb: (r: OauthReturn) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {}
  const ch = new BroadcastChannel(OAUTH_CHANNEL)
  ch.onmessage = (e) => {
    const d = e.data as Partial<OauthReturn> | null
    if (d && (d.status === 'ok' || d.status === 'error') && typeof d.provider === 'string') cb({ status: d.status, provider: d.provider, code: typeof d.code === 'string' ? d.code : null })
  }
  return () => ch.close()
}
