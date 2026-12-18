import { useCallback, useEffect, useId, useState } from 'react'
import type { FormEvent } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { Field } from '../SettingsControls.tsx'
import { dangerBtn, ghostBtn, inputCls, primaryBtn, selectCls } from '../projects/ui.tsx'
import { AgentsApiError } from './agentsApi.ts'
import { providersApi } from './adminCatalogApi.ts'
import type { OauthProviderConfig } from './adminCatalogApi.ts'
import { useSettingsUnsaved } from '../../lib/settingsUnsaved.tsx'
import { providerErrorKey, splitList } from './adminCatalogLogic.ts'

// Settings → Agents → OAuth providers (admins), agents-t11: the sign-in providers an `oauth2-user` agent can name. Each one holds the authorization and token
// addresses, the client id, the scopes and the hosts that may receive the user's token. A client secret is never typed here: if the provider needs one, the
// field names a Unity Catalog secret (catalog.schema.secret) the app's service principal reads. The page shows the return address to register at the provider.

interface Form {
  id: string
  displayName: string
  authorizeUrl: string
  tokenUrl: string
  clientId: string
  scopes: string
  hostPatterns: string
  clientSecretRef: string
  clientAuth: 'post' | 'basic'
}
const EMPTY: Form = { id: '', displayName: '', authorizeUrl: '', tokenUrl: '', clientId: '', scopes: '', hostPatterns: '', clientSecretRef: '', clientAuth: 'post' }
const codeOf = (e: unknown) => (e instanceof AgentsApiError ? e.code : 'internal_error')
const toForm = (p: OauthProviderConfig): Form => ({ id: p.id, displayName: p.displayName, authorizeUrl: p.authorizeUrl, tokenUrl: p.tokenUrl, clientId: p.clientId, scopes: p.scopes.join(' '), hostPatterns: p.hostPatterns.join('\n'), clientSecretRef: p.clientSecretRef ?? '', clientAuth: p.clientAuth })

export default function A2aOauthProvidersCard({ open = true }: { open?: boolean }) {
  const { t } = useI18n()
  const titleId = useId()
  const [providers, setProviders] = useState<OauthProviderConfig[]>([])
  const [redirectConfigured, setRedirectConfigured] = useState(true)
  const [form, setForm] = useState<Form>(EMPTY)
  const [editing, setEditing] = useState(false)
  const [baseline, setBaseline] = useState<Form>(EMPTY) // what the form held when it opened: EMPTY for a new provider, the saved one for an edit
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const r = await providersApi.list()
      setProviders(r.providers)
      setRedirectConfigured(r.redirectConfigured)
    } catch (e) {
      setError(codeOf(e))
    }
  }, [])
  useEffect(() => {
    if (open) void load()
  }, [open, load])

  const saveProvider = async (): Promise<boolean> => {
    setBusy(true)
    setError(null)
    try {
      await providersApi.save({
        id: form.id.trim(), displayName: form.displayName.trim(), authorizeUrl: form.authorizeUrl.trim(), tokenUrl: form.tokenUrl.trim(), clientId: form.clientId.trim(),
        scopes: splitList(form.scopes), hostPatterns: splitList(form.hostPatterns), clientSecretRef: form.clientSecretRef.trim() || null, clientAuth: form.clientAuth,
      })
      setForm(EMPTY)
      setBaseline(EMPTY)
      setEditing(false)
      await load()
      return true
    } catch (e) {
      setError(codeOf(e))
      return false
    } finally {
      setBusy(false)
    }
  }
  const submit = (ev: FormEvent) => {
    ev.preventDefault()
    void saveProvider()
  }
  const discardForm = () => {
    setForm(EMPTY)
    setBaseline(EMPTY)
    setEditing(false)
    setError(null)
  }
  // the modal footer shows Save / Discard while a provider is being added or edited, and guards closing
  useSettingsUnsaved({ dirty: JSON.stringify(form) !== JSON.stringify(baseline), save: saveProvider, discard: discardForm })
  const remove = async (id: string) => {
    setBusy(true)
    try {
      await providersApi.remove(id)
      await load()
    } catch (e) {
      setError(codeOf(e))
    } finally {
      setBusy(false)
    }
  }
  const set = (k: keyof Form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })

  return (
    <section aria-labelledby={titleId} className="space-y-3" data-a2a-providers>
      <div>
        <h3 id={titleId} className="text-title font-semibold text-[var(--text)]">
          {t('agents.a2aOauth.admin.title')}
        </h3>
        <p className="text-label text-[var(--muted)] mt-0.5">{t('agents.a2aOauth.admin.intro')}</p>
      </div>
      {!redirectConfigured && (
        <p className="flex items-start gap-2 rounded-control bg-[var(--warning-soft)] px-3 py-2 text-label text-[var(--text)]" role="status">
          <Icon.AlertTriangle size={14} className="mt-0.5 shrink-0 text-[var(--warning)]" aria-hidden />
          {t('agents.a2aOauth.admin.noRedirect')}
        </p>
      )}
      <ul className="space-y-2">
        {providers.map((p) => (
          <li key={p.id} className="rounded-card border border-[var(--border)] bg-[var(--surface)] p-3" data-a2a-provider={p.id}>
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-0 flex-1">
                <p className="text-body font-medium truncate">{p.displayName}</p>
                <p className="text-caption text-[var(--faint)] font-mono truncate">{p.id}</p>
              </div>
              <button type="button" className={ghostBtn} onClick={() => { setForm(toForm(p)); setBaseline(toForm(p)); setEditing(true); setError(null) }}>
                {t('agents.a2aOauth.admin.edit')}
              </button>
              <button type="button" className={dangerBtn} disabled={busy} onClick={() => void remove(p.id)}>
                {t('agents.a2aOauth.admin.delete')}
              </button>
            </div>
            {p.redirectUri && (
              <p className="mt-1.5 text-caption text-[var(--muted)]">
                {t('agents.a2aOauth.admin.redirectUri')}: <code className="font-mono break-all text-[var(--text)]">{p.redirectUri}</code>
              </p>
            )}
          </li>
        ))}
      </ul>

      <form onSubmit={submit} className="rounded-card border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3" aria-label={t('agents.a2aOauth.admin.form')} noValidate>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label={t('agents.a2aOauth.admin.field.id')} hint={t('agents.a2aOauth.admin.field.id.hint')}>
            {(p) => <input {...p} type="text" maxLength={64} autoComplete="off" spellCheck={false} readOnly={editing} className={inputCls} value={form.id} onChange={set('id')} />}
          </Field>
          <Field label={t('agents.a2aOauth.admin.field.name')}>
            {(p) => <input {...p} type="text" maxLength={80} autoComplete="off" className={inputCls} value={form.displayName} onChange={set('displayName')} />}
          </Field>
        </div>
        <Field label={t('agents.a2aOauth.admin.field.authorizeUrl')}>
          {(p) => <input {...p} type="url" inputMode="url" autoComplete="off" placeholder="https://" className={inputCls} value={form.authorizeUrl} onChange={set('authorizeUrl')} />}
        </Field>
        <Field label={t('agents.a2aOauth.admin.field.tokenUrl')}>
          {(p) => <input {...p} type="url" inputMode="url" autoComplete="off" placeholder="https://" className={inputCls} value={form.tokenUrl} onChange={set('tokenUrl')} />}
        </Field>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label={t('agents.a2aOauth.admin.field.clientId')}>
            {(p) => <input {...p} type="text" maxLength={256} autoComplete="off" spellCheck={false} className={inputCls} value={form.clientId} onChange={set('clientId')} />}
          </Field>
          <Field label={t('agents.a2aOauth.admin.field.scopes')} hint={t('agents.a2aOauth.admin.field.scopes.hint')}>
            {(p) => <input {...p} type="text" autoComplete="off" spellCheck={false} className={inputCls} value={form.scopes} onChange={set('scopes')} />}
          </Field>
        </div>
        <Field label={t('agents.a2aOauth.admin.field.hosts')} hint={t('agents.a2aOauth.admin.field.hosts.hint')}>
          {(p) => <textarea {...p} rows={2} autoComplete="off" spellCheck={false} className={inputCls} value={form.hostPatterns} onChange={set('hostPatterns')} />}
        </Field>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label={t('agents.a2aOauth.admin.field.secretRef')} hint={t('agents.a2aOauth.admin.field.secretRef.hint')}>
            {(p) => <input {...p} type="text" maxLength={768} autoComplete="off" spellCheck={false} placeholder="catalog.schema.secret" className={inputCls} value={form.clientSecretRef} onChange={set('clientSecretRef')} />}
          </Field>
          <Field label={t('agents.a2aOauth.admin.field.clientAuth')}>
            {(p) => (
              <select {...p} className={`${selectCls} w-full`} value={form.clientAuth} onChange={(e) => setForm({ ...form, clientAuth: e.target.value as Form['clientAuth'] })}>
                <option value="post">{t('agents.a2aOauth.admin.clientAuth.post')}</option>
                <option value="basic">{t('agents.a2aOauth.admin.clientAuth.basic')}</option>
              </select>
            )}
          </Field>
        </div>
        {error && (
          <p role="alert" className="flex items-start gap-1 text-caption text-[var(--danger)]">
            <Icon.AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden /> {t(providerErrorKey(error))}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" className={primaryBtn} disabled={busy}>
            <Icon.Plus size={14} aria-hidden /> {editing ? t('agents.a2aOauth.admin.save') : t('agents.a2aOauth.admin.add')}
          </button>
          {editing && (
            <button type="button" className={ghostBtn} onClick={discardForm}>
              {t('agents.a2aOauth.admin.cancel')}
            </button>
          )}
        </div>
      </form>
    </section>
  )
}
