// Calls to /api/admin/agent-catalog (T10). A failure keeps ONE stable code, never the server's text (the AgentsApiError rule).
import { AgentsApiError } from './agentsApi.ts'
import type { CatalogEntry, CatalogForm } from './adminCatalogLogic.ts'

const CODE = /^[a-z][a-z0-9_]{0,63}$/

async function call<T>(method: string, url: string, json?: unknown): Promise<T> {
  let r: Response
  try {
    r = await fetch(url, { method, headers: json !== undefined ? { 'Content-Type': 'application/json' } : undefined, body: json !== undefined ? JSON.stringify(json) : undefined })
  } catch {
    throw new AgentsApiError(0, 'network')
  }
  if (r.status === 204) return undefined as T
  const body = await r.json().catch(() => ({}))
  if (!r.ok) {
    const raw = typeof body?.code === 'string' ? body.code : typeof body?.error === 'string' ? body.error : ''
    throw new AgentsApiError(r.status, CODE.test(raw) ? raw : 'internal_error')
  }
  return body as T
}

const base = '/api/admin/agent-catalog'
export const catalogApi = {
  list: () => call<{ entries: CatalogEntry[] }>('GET', base),
  register: (f: CatalogForm) =>
    call<{ entry: CatalogEntry }>('POST', base, {
      cardUrl: f.cardUrl.trim(),
      authStrategy: f.authStrategy,
      ...(f.authStrategy === 'oauth2-user' && f.providerId.trim() ? { providerId: f.providerId.trim() } : {}),
      ...(f.authStrategy === 'app-credential' ? { secretRef: f.secretRef.trim() } : {}),
      ...(f.displayName.trim() ? { displayName: f.displayName.trim() } : {}),
    }),
  verify: (id: number) => call<{ entry: CatalogEntry }>('POST', `${base}/${id}/verify`, {}),
  setEnabled: (id: number, enabled: boolean) => call<{ entry: CatalogEntry }>('PUT', `${base}/${id}/enabled`, { enabled }),
  remove: (id: number) => call<void>('DELETE', `${base}/${id}`),
}

export interface OauthProviderConfig {
  id: string
  displayName: string
  authorizeUrl: string
  tokenUrl: string
  clientId: string
  scopes: string[]
  hostPatterns: string[]
  clientSecretRef: string | null
  clientAuth: 'post' | 'basic'
  redirectUri?: string | null
}
const pbase = '/api/admin/a2a-oauth-providers'
/** The admin's OAuth providers for oauth2-user agents (agents-t11). A client secret is only ever a Unity Catalog reference. */
export const providersApi = {
  list: () => call<{ providers: OauthProviderConfig[]; redirectConfigured: boolean }>('GET', pbase),
  save: (p: OauthProviderConfig) =>
    call<{ provider: OauthProviderConfig }>('PUT', `${pbase}/${encodeURIComponent(p.id)}`, {
      displayName: p.displayName, authorizeUrl: p.authorizeUrl, tokenUrl: p.tokenUrl, clientId: p.clientId, scopes: p.scopes, hostPatterns: p.hostPatterns,
      ...(p.clientSecretRef ? { clientSecretRef: p.clientSecretRef } : {}), clientAuth: p.clientAuth,
    }),
  remove: (id: string) => call<void>('DELETE', `${pbase}/${encodeURIComponent(id)}`),
}
