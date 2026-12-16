import { useEffect, useRef, useState } from 'react'
import * as Icon from './Icons.tsx'
import { useT } from '../lib/i18n.tsx'
import { getJSON, putJSON } from '../api.ts'
import { Switch, SaveStatus } from './SettingsControls.tsx'
import { adminStatus } from '../lib/useOauthConnection.ts'
import type { CapabilityView, FeatureFlags, OauthSettings } from '../../../shared/oauthConnection.ts'
import { adminCardFeatures } from '../lib/oauthConnectionUi.ts'

type Translate = (key: string, vars?: Record<string, unknown>) => string
type SaveState = 'idle' | 'saving' | 'saved' | 'error'

// Where an account admin creates the custom OAuth app integration. A plain documentation link: the client does not know the workspace host.
const OAUTH_DOCS_URL = 'https://docs.databricks.com/aws/en/integrations/enable-disable-oauth'
// The audit query for key and token use (docs/schedules.md, section "Audit").
const SCHEDULES_AUDIT_URL = 'https://github.com/pedrotramos/ai-prism/blob/main/docs/schedules.md#audit'

interface AdminView extends CapabilityView {
  config: { clientId: boolean; clientSecret?: boolean; tokenKeys?: boolean }
  /** zero-ops (design 15.15): what the deploy and the app manage on their own. Absent until the server reports it. */
  schedules?: {
    clientId?: string
    /** false: no UC secrets for the app, so schedules are disabled (D-7) */
    ucSecrets?: boolean
    keyRing?: { primary: string; createdAt: number; nextRotationAt: number; lastResult: string }
  }
  settings: OauthSettings
  supported: FeatureFlags
  redirectUrl: string
  requestedScopes: string[]
  health: { lastOkAt: number | null; lastErrorAt: number | null; lastErrorCode: string | null }
  counts: { consented: number; refused: number }
}

type Verify = { state: 'idle' } | { state: 'running' } | { state: 'ok' } | { state: 'failed'; code: string } | { state: 'limited' }

const time = (ms: number | null): string => (ms ? new Date(ms).toLocaleString() : '')

// Admin card (Administrators tab): whether the optional OAuth app connection exists for this deployment, which features use it, and
// whether it works. The header is always visible and says the feature needs an integration an account admin creates; without it the app
// runs in the no-connection mode. Presence-only: no id, secret or key value is ever shown. No timer: the status changes on a real token
// call or on Verify (D52).
export default function OauthConnectionAdminCard() {
  const t = useT() as Translate
  const [data, setData] = useState<AdminView | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [save, setSave] = useState<SaveState>('idle')
  const [verify, setVerify] = useState<Verify>({ state: 'idle' })
  const inFlight = useRef(false)

  const load = () =>
    getJSON<AdminView>('/api/admin/oauth-connection').then(
      (v) => (setData(v), setLoadFailed(false)),
      () => setLoadFailed(true)
    )
  useEffect(() => {
    let live = true
    getJSON<AdminView>('/api/admin/oauth-connection').then(
      (v) => live && (setData(v), setLoadFailed(false)),
      () => live && setLoadFailed(true)
    )
    return () => {
      live = false
    }
  }, [])

  const persist = async (next: OauthSettings) => {
    if (inFlight.current) return
    inFlight.current = true
    setSave('saving')
    try {
      await putJSON('/api/admin/oauth-connection', next)
      setSave('saved')
      await load()
    } catch {
      setSave('error')
    } finally {
      inFlight.current = false
    }
  }

  const runVerify = async () => {
    setVerify({ state: 'running' })
    try {
      const r = await fetch('/api/admin/oauth-connection/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      if (r.status === 429) return setVerify({ state: 'limited' })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const v = (await r.json()) as { ok?: boolean; code?: string }
      setVerify(v.ok ? { state: 'ok' } : { state: 'failed', code: String(v.code || 'internal') })
      await load()
    } catch {
      setVerify({ state: 'failed', code: 'internal' })
    }
  }

  const cardFeatures = adminCardFeatures()
  const headerId = 'oauth-connection-title'
  const settings = data?.settings
  const status = data ? adminStatus(data) : null
  const missing = data
    ? [!data.config.clientId && t('admin.oauthConnection.missing.clientId')].filter(Boolean).join(', ')
    : ''
  const statusText = (): string => {
    if (!data || !status) return ''
    switch (status) {
      case 'disabled':
      case 'unverified':
        return t(`admin.oauthConnection.status.${status}`)
      case 'not_configured':
        return t('admin.oauthConnection.status.not_configured', { missing })
      case 'unreachable':
        return t('admin.oauthConnection.status.unreachable', { code: data.orgCode || 'internal', time: time(data.health.lastErrorAt) })
      case 'ready':
        return t('admin.oauthConnection.status.ready', { consented: data.counts.consented, refused: data.counts.refused, time: time(data.health.lastOkAt) || t('admin.oauthConnection.status.neverOk') })
    }
  }
  const tone = status === 'ready' ? 'text-[var(--success)]' : status === 'unreachable' || status === 'not_configured' ? 'text-[var(--danger)]' : 'text-[var(--muted)]'

  const feature = (key: keyof FeatureFlags, label: string, hintId: string) => {
    const supported = data?.supported[key] === true
    return (
      <label className={`flex items-start gap-2 text-label ${supported ? '' : 'opacity-70'}`}>
        <input
          type="checkbox"
          data-testid={`oauth-feature-${key}`}
          checked={!!settings?.features[key] && supported}
          disabled={!supported || save === 'saving'}
          aria-describedby={supported ? undefined : hintId}
          onChange={(e) => settings && persist({ ...settings, features: { ...settings.features, [key]: e.target.checked } })}
          className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
        />
        <span className="min-w-0">
          <span className="block">{label}</span>
          {!supported && (
            <span id={hintId} className="block text-caption text-[var(--muted)]">
              {t('admin.oauthConnection.feature.unsupported')}
            </span>
          )}
        </span>
      </label>
    )
  }

  return (
    <section aria-labelledby={headerId} data-testid="oauth-connection-card" className="mt-8 pt-6 border-t border-[var(--border-soft)]">
      <h4 id={headerId} className="text-body font-semibold">
        {t('admin.oauthConnection.title')}
      </h4>
      <p data-testid="oauth-connection-header" className="text-label text-[var(--muted)] mt-1 max-w-xl flex items-start gap-1.5">
        <Icon.AlertTriangle size={13} className="shrink-0 mt-0.5 text-[var(--warning)]" aria-hidden />
        <span>
          {t('admin.oauthConnection.header', { redirectUrl: data?.redirectUrl ?? `${typeof location === 'undefined' ? '' : location.origin}/api/oauth-connection/callback`, scopes: (data?.requestedScopes ?? []).join(' ') })}{' '}
          <a href={OAUTH_DOCS_URL} target="_blank" rel="noreferrer noopener" className="text-[var(--accent)] underline underline-offset-2">
            {t('admin.oauthConnection.howTo')}
          </a>
        </span>
      </p>

      {loadFailed && !data && (
        <p role="alert" className="text-label text-[var(--danger)] mt-2">
          {t('admin.oauthConnection.loadFailed')}
        </p>
      )}

      {data && settings && (
        <div className="mt-3 space-y-3 max-w-xl">
          <div className="flex items-center gap-3">
            <span id="oauth-enable-label" className="flex-1 min-w-0 text-label font-medium">
              {t('admin.oauthConnection.enable')}
            </span>
            <SaveStatus state={save} error={t('admin.oauthConnection.saveFailed')} />
            <Switch checked={settings.enabled} labelledBy="oauth-enable-label" disabled={save === 'saving'} onChange={(on) => persist({ ...settings, enabled: on })} />
          </div>
          <div className="space-y-2 pl-1">
            {cardFeatures.includes('offlineSchedules') && feature('offlineSchedules', t('admin.oauthConnection.feature.offline'), 'oauth-feature-offline-hint')}
            {cardFeatures.includes('budgetUsage') && feature('budgetUsage', t('admin.oauthConnection.feature.budget'), 'oauth-feature-budget-hint')}
          </div>
          {data.schedules && (
            <div className="space-y-1.5 text-label text-[var(--muted)]">
              <p data-testid="oauth-integration">{t('admin.oauthConnection.integration', { clientId: data.schedules.clientId || '—' })}</p>
              <p data-testid="oauth-key-ring">
                {data.schedules.keyRing
                  ? t('admin.oauthConnection.keyRing', { primary: data.schedules.keyRing.primary, created: time(data.schedules.keyRing.createdAt), next: time(data.schedules.keyRing.nextRotationAt), result: data.schedules.keyRing.lastResult })
                  : t('admin.oauthConnection.keyRing.pending')}
              </p>
              {data.schedules.ucSecrets === false && (
                <p role="alert" data-testid="oauth-uc-secrets-unavailable" className="text-[var(--danger)]">
                  {t('admin.oauthConnection.ucUnavailable')}
                </p>
              )}
              <a data-testid="oauth-audit-link" href={SCHEDULES_AUDIT_URL} target="_blank" rel="noreferrer noopener" className="text-[var(--accent)] underline underline-offset-2">
                {t('admin.oauthConnection.auditLink')}
              </a>
            </div>
          )}
          <p data-testid="oauth-connection-status" data-status={status} className={`text-label ${tone}`}>
            {statusText()}
          </p>
          <div className="flex items-center gap-3">
            <button
              type="button"
              data-testid="oauth-verify"
              onClick={runVerify}
              disabled={verify.state === 'running'}
              className="shrink-0 rounded-control border border-[var(--border)] bg-raised hover:bg-[var(--surface-3)] disabled:opacity-40 text-label font-semibold px-3 min-h-11 transition duration-fast"
            >
              {verify.state === 'running' ? t('admin.oauthConnection.verifying') : t('admin.oauthConnection.verify')}
            </button>
            <p role="status" className="text-caption text-[var(--muted)]">
              {verify.state === 'ok' && t('admin.oauthConnection.verifyOk')}
              {verify.state === 'failed' && t('admin.oauthConnection.verifyFailed', { code: verify.code })}
              {verify.state === 'limited' && t('admin.oauthConnection.verifyLimited')}
            </p>
          </div>
        </div>
      )}
    </section>
  )
}
