import { DOCS_LINKS } from '../lib/docsLinks.ts'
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
// the ring rotates every 90 days (server/domains/schedules/keyRotation.ts ROTATE_AFTER_MS): shown as the next rotation after a manual one
const ROTATE_EVERY_MS = 90 * 24 * 3600 * 1000
const SCHEDULES_AUDIT_URL = DOCS_LINKS.schedulesAudit.url

interface AdminView extends CapabilityView {
  config: { clientId: boolean; clientSecret?: boolean; tokenKeys?: boolean }
  /** zero-ops (design 15.15): what the deploy and the app manage on their own. Absent until the server reports it. */
  schedules?: {
    clientId?: string
    /** false: no UC secrets for the app, so schedules are disabled (D-7) */
    ucSecrets?: boolean
    keyRing?: { primary: string; createdAt: number; nextRotationAt: number; lastResult: string }
    /** the ring's state and where the keys live (schedulesAdminView): names and counts only, never a key */
    keyRingState?: KeyRingState
    keyStore?: KeyStoreView | null
  }
  settings: OauthSettings
  supported: FeatureFlags
  redirectUrl: string
  requestedScopes: string[]
  health: { lastOkAt: number | null; lastErrorAt: number | null; lastErrorCode: string | null }
  counts: { consented: number; refused: number }
}

type Verify = { state: 'idle' } | { state: 'running' } | { state: 'ok' } | { state: 'failed'; code: string } | { state: 'limited' }

import { keyStoreCard } from '../lib/keyStoreCard.ts'
import type { KeyRingState, KeyStoreView } from '../lib/keyStoreCard.ts'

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
  // "Rotacionar chave agora" (incidents only, design 15.19.5): a click opens a confirm step; only the confirm posts, once
  const [rotate, setRotate] = useState<{ step: 'idle' | 'confirm' | 'running'; result?: { ok: boolean; code?: string } }>({ step: 'idle' })
  const [ringNow, setRingNow] = useState<{ primary: string; createdAt: number } | null>(null)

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

  const runRotate = async () => {
    setRotate({ step: 'running' })
    try {
      const r = await fetch('/api/admin/schedules/rotate-key', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      const v = (await r.json().catch(() => ({}))) as { primary?: string; createdAt?: number; code?: string }
      if (!r.ok || !v.primary) return setRotate({ step: 'idle', result: { ok: false, code: String(v.code || 'rotation_failed').slice(0, 40) } })
      setRingNow({ primary: v.primary, createdAt: Number(v.createdAt) || Date.now() })
      setRotate({ step: 'idle', result: { ok: true } })
    } catch {
      setRotate({ step: 'idle', result: { ok: false, code: 'rotation_failed' } })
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
                  ? t('admin.oauthConnection.keyRing', {
                      primary: ringNow?.primary ?? data.schedules.keyRing.primary,
                      created: time(ringNow?.createdAt ?? data.schedules.keyRing.createdAt),
                      next: time(ringNow ? ringNow.createdAt + ROTATE_EVERY_MS : data.schedules.keyRing.nextRotationAt),
                      result: ringNow ? 'ok' : data.schedules.keyRing.lastResult,
                    })
                  : t('admin.oauthConnection.keyRing.pending')}
              </p>
              {(() => {
                const ks = keyStoreCard({ keyRingState: data.schedules.keyRingState ?? 'ok', keyStore: data.schedules.keyStore })
                if (!ks) return null
                const bad = ks.state !== 'ok' && ks.state !== 'draining'
                return (
                  <div data-testid="oauth-key-store" data-state={ks.state} className="rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 space-y-1">
                    <p className="font-semibold text-[var(--text)]">{t('admin.oauthConnection.keyStore.title')}</p>
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                      <dt>{t('admin.oauthConnection.keyStore.backend')}</dt>
                      <dd data-testid="oauth-key-store-backend">{t(`admin.oauthConnection.keyStore.backend.${ks.backend}`)}</dd>
                      <dt>{t('admin.oauthConnection.keyStore.location')}</dt>
                      <dd data-testid="oauth-key-store-location" className="break-all">{ks.location}</dd>
                      {ks.reason && (
                        <>
                          <dt>{t('admin.oauthConnection.keyStore.reason')}</dt>
                          <dd data-testid="oauth-key-store-reason">
                            <code>{ks.reason}</code>: {ks.reasonKey ? t(ks.reasonKey) : null}
                          </dd>
                        </>
                      )}
                    </dl>
                    <p role={bad ? 'alert' : 'status'} className={bad ? 'text-[var(--danger)]' : undefined}>
                      {t(`admin.oauthConnection.keyStore.state.${ks.state}`, { n: ks.draining })}
                    </p>
                    {ks.exposedPrincipals.length > 0 && (
                      <div data-testid="oauth-key-store-exposed">
                        <p>{t('admin.oauthConnection.keyStore.exposedPrincipals')}</p>
                        <ul data-testid="oauth-key-store-principals" className="list-disc pl-5 break-all text-[var(--text)]">
                          {ks.exposedPrincipals.map((p, i) => (
                            <li key={`${i}-${p}`}>{p}</li>
                          ))}
                        </ul>
                        {ks.exposedMore > 0 && <p>{t('admin.oauthConnection.keyStore.exposedMore', { n: ks.exposedMore })}</p>}
                      </div>
                    )}
                    {ks.unreadable > 0 && <p>{t('admin.oauthConnection.keyStore.unreadable', { n: ks.unreadable })}</p>}
                    {ks.actionKey && (
                      <p data-testid="oauth-key-store-action" className="text-[var(--text)]">
                        {t(ks.actionKey)}
                      </p>
                    )}
                    {ks.scopeAuditNote && (
                      <p data-testid="oauth-key-store-audit" className="text-caption">
                        {t('admin.oauthConnection.keyStore.scopeAudit')}{' '}
                        <a href={SCHEDULES_AUDIT_URL} target="_blank" rel="noreferrer noopener" className="text-[var(--accent)] underline underline-offset-2">
                          {t('admin.oauthConnection.keyStore.scopeAuditLink')}
                        </a>
                      </p>
                    )}
                  </div>
                )
              })()}
              {data.schedules.ucSecrets !== false && data.schedules.keyRing && (
                <div className="space-y-1.5">
                  {rotate.step === 'idle' ? (
                    <button type="button" data-testid="oauth-rotate-key" onClick={() => setRotate({ step: 'confirm' })} className="rounded-control border border-[var(--border)] bg-raised hover:bg-[var(--surface-3)] text-label font-semibold px-3 min-h-11 transition duration-fast">
                      {t('admin.oauthConnection.rotate')}
                    </button>
                  ) : (
                    <div role="group" aria-label={t('admin.oauthConnection.rotate')} className="flex flex-wrap items-center gap-2">
                      <span>{t('admin.oauthConnection.rotateConfirmText')}</span>
                      <button type="button" data-testid="oauth-rotate-confirm" disabled={rotate.step === 'running'} onClick={runRotate} className="rounded-control border border-[var(--border)] bg-raised hover:bg-[var(--surface-3)] disabled:opacity-40 text-label font-semibold px-3 min-h-11 transition duration-fast">
                        {t('admin.oauthConnection.rotateConfirm')}
                      </button>
                      <button type="button" data-testid="oauth-rotate-cancel" disabled={rotate.step === 'running'} onClick={() => setRotate({ step: 'idle' })} className="rounded-control border border-[var(--border)] bg-raised hover:bg-[var(--surface-3)] disabled:opacity-40 text-label px-3 min-h-11 transition duration-fast">
                        {t('admin.oauthConnection.rotateCancel')}
                      </button>
                    </div>
                  )}
                  <p role="status" data-testid="oauth-rotate-result">
                    {rotate.result?.ok === true && t('admin.oauthConnection.rotateOk')}
                    {rotate.result?.ok === false && t('admin.oauthConnection.rotateFailed', { code: rotate.result.code ?? 'rotation_failed' })}
                  </p>
                </div>
              )}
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
