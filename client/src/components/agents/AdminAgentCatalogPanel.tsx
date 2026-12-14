import { useCallback, useEffect, useId, useState } from 'react'
import type { FormEvent } from 'react'
import * as Icon from '../Icons.tsx'
import Skeleton from '../Skeleton.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { Field, Switch } from '../SettingsControls.tsx'
import { dangerBtn, ghostBtn, inputCls, primaryBtn, selectCls } from '../projects/ui.tsx'
import { AgentsApiError } from './agentsApi.ts'
import { catalogApi } from './adminCatalogApi.ts'
import { STRATEGIES, canEnable, catalogErrorKey, catalogStatusKey, formProblem, secretIssueKey, strategyKey } from './adminCatalogLogic.ts'
import type { CatalogEntry, CatalogForm } from './adminCatalogLogic.ts'
import A2aOauthProvidersCard from './A2aOauthProvidersCard.tsx'
import { useSettingsUnsaved } from '../../lib/settingsUnsaved.tsx'

// Settings → Agents → A2A agents (admins): register external agents that speak A2A, check their card, turn them on for the chat.
// The card is read without any credential on the server; nothing typed here is a secret (an app-credential agent only NAMES a Unity Catalog secret,
// catalog.schema.secret, that the app's service principal reads when it needs it). An agent that runs as the app carries the "Runs as the app" chip, because the remote side then loses per-user authorization.

const EMPTY: CatalogForm = { cardUrl: '', authStrategy: 'databricks-obo', providerId: '', secretRef: '', displayName: '' }
const codeOf = (e: unknown) => (e instanceof AgentsApiError ? e.code : 'internal_error')

export default function AdminAgentCatalogPanel({ open = true }: { open?: boolean }) {
  const { t } = useI18n()
  const titleId = useId()
  const [entries, setEntries] = useState<CatalogEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [form, setForm] = useState<CatalogForm>(EMPTY)
  const [formError, setFormError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setEntries((await catalogApi.list()).entries)
      setError(null)
    } catch (e) {
      setError(codeOf(e))
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => {
    if (open) void load()
  }, [open, load])

  const replace = (e: CatalogEntry) => setEntries((prev) => prev.map((x) => (x.id === e.id ? e : x)))

  const register = async (): Promise<boolean> => {
    const problem = formProblem(form)
    setDone(false)
    if (problem) {
      setFormError(problem)
      return false
    }
    setBusy(true)
    setFormError(null)
    try {
      const { entry } = await catalogApi.register(form)
      setEntries((prev) => [entry, ...prev.filter((x) => x.id !== entry.id)])
      setForm(EMPTY)
      setDone(true)
      return true
    } catch (e) {
      setFormError(codeOf(e))
      return false
    } finally {
      setBusy(false)
    }
  }
  const submit = (ev: FormEvent) => {
    ev.preventDefault()
    void register()
  }
  // the modal footer shows Save / Discard while the registration form is filled in, and guards closing
  useSettingsUnsaved({
    dirty: JSON.stringify(form) !== JSON.stringify(EMPTY),
    save: register,
    discard: () => {
      setForm(EMPTY)
      setFormError(null)
    },
  })
  const needsProvider = form.authStrategy === 'oauth2-user'
  const needsSecret = form.authStrategy === 'app-credential'

  return (
    <section aria-labelledby={titleId} className="space-y-3">
      <div>
        <h3 id={titleId} className="text-title font-semibold text-[var(--text)]">
          {t('agents.catalog.title')}
        </h3>
        <p className="text-label text-[var(--muted)] mt-0.5">{t('agents.catalog.intro')}</p>
      </div>

      <form onSubmit={submit} className="rounded-card border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3" aria-label={t('agents.catalog.add')} noValidate>
        <Field label={t('agents.catalog.field.cardUrl')} hint={t('agents.catalog.field.cardUrl.hint')} error={formError && ['invalid_card_url', 'blocked_url'].includes(formError) ? t(catalogErrorKey(formError)) : undefined}>
          {(p) => <input {...p} type="url" inputMode="url" autoComplete="off" className={inputCls} value={form.cardUrl} onChange={(e) => setForm({ ...form, cardUrl: e.target.value })} placeholder="https://" />}
        </Field>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label={t('agents.catalog.field.name')}>
            {(p) => <input {...p} type="text" maxLength={120} autoComplete="off" className={inputCls} value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />}
          </Field>
          <Field label={t('agents.catalog.field.strategy')} hint={form.authStrategy === 'databricks-obo' ? t('agents.catalog.field.strategy.hint') : undefined} error={formError === 'invalid_strategy' ? t(catalogErrorKey(formError)) : undefined}>
            {(p) => (
              <select {...p} className={`${selectCls} w-full`} value={form.authStrategy} onChange={(e) => setForm({ ...form, authStrategy: e.target.value as CatalogForm['authStrategy'] })}>
                {STRATEGIES.map((s) => (
                  <option key={s} value={s}>
                    {t(strategyKey(s))}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
        {needsProvider && (
          <Field label={t('agents.catalog.field.provider')} error={formError && ['provider_required', 'invalid_provider'].includes(formError) ? t(catalogErrorKey(formError)) : undefined}>
            {(p) => <input {...p} type="text" maxLength={64} autoComplete="off" spellCheck={false} className={inputCls} value={form.providerId} onChange={(e) => setForm({ ...form, providerId: e.target.value })} />}
          </Field>
        )}
        {needsSecret && (
          <Field label={t('agents.catalog.field.secretRef')} hint={t('agents.catalog.field.secretRef.hint')} error={formError && ['secret_ref_required', 'invalid_secret_ref'].includes(formError) ? t(catalogErrorKey(formError)) : undefined}>
            {(p) => <input {...p} type="text" maxLength={768} autoComplete="off" spellCheck={false} placeholder="catalog.schema.secret" className={inputCls} value={form.secretRef} onChange={(e) => setForm({ ...form, secretRef: e.target.value })} />}
          </Field>
        )}
        {form.authStrategy === 'app-credential' && (
          <p className="flex items-start gap-2 rounded-control bg-[var(--warning-soft)] px-3 py-2 text-label text-[var(--text)]">
            <Icon.AlertTriangle size={14} className="mt-0.5 shrink-0 text-[var(--warning)]" aria-hidden />
            {t('agents.catalog.runsAsApp.hint')}
          </p>
        )}
        {formError && !['invalid_card_url', 'invalid_strategy', 'provider_required', 'invalid_provider', 'secret_ref_required', 'invalid_secret_ref', 'blocked_url'].includes(formError) && (
          <p role="alert" className="flex items-start gap-1 text-caption text-[var(--danger)]">
            <Icon.AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden /> {t(catalogErrorKey(formError))}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" className={primaryBtn} disabled={busy}>
            <Icon.Plus size={14} aria-hidden /> {busy ? t('agents.catalog.registering') : t('agents.catalog.register')}
          </button>
          {done && (
            <p role="status" className="text-caption text-[var(--muted)]">
              {t('agents.catalog.registered')}
            </p>
          )}
        </div>
      </form>

      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-control border border-[var(--border)] bg-[var(--danger-soft)] px-3 py-2.5">
          <Icon.AlertTriangle size={16} className="shrink-0 mt-0.5 text-[var(--danger)]" aria-hidden />
          <p className="min-w-0 flex-1 text-body text-[var(--text)]">{t(catalogErrorKey(error))}</p>
          <button type="button" className={ghostBtn} onClick={() => void load()}>
            {t('agents.retry')}
          </button>
        </div>
      )}
      {loading && entries.length === 0 ? (
        <div role="status" aria-label={t('agents.catalog.loading')} aria-busy="true">
          <Skeleton className="h-20 w-full" rounded="rounded-card" />
        </div>
      ) : entries.length === 0 && !error ? (
        <p className="text-body text-[var(--muted)]">{t('agents.catalog.empty')}</p>
      ) : (
        <ul aria-label={t('agents.catalog.list.label')} className="space-y-2">
          {entries.map((e) => (
            <li key={e.id}>
              <EntryCard entry={e} onChanged={replace} onRemoved={(id) => setEntries((prev) => prev.filter((x) => x.id !== id))} />
            </li>
          ))}
        </ul>
      )}
      <div className="pt-4">
        <A2aOauthProvidersCard open={open} />
      </div>
    </section>
  )
}

function EntryCard({ entry, onChanged, onRemoved }: { entry: CatalogEntry; onChanged: (e: CatalogEntry) => void; onRemoved: (id: number) => void }) {
  const { t } = useI18n()
  const titleId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState(false)
  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(codeOf(e))
    } finally {
      setBusy(false)
    }
  }
  const ready = canEnable(entry)
  const issue = secretIssueKey(entry)
  const [copied, setCopied] = useState(false)
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      /* the statement stays selectable on screen */
    }
  }
  const app = entry.runsAs === 'app'
  return (
    <article aria-labelledby={titleId} className="rounded-card border border-[var(--border)] bg-[var(--surface)] p-4 space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <h4 id={titleId} className="min-w-0 flex-1 text-body font-semibold text-[var(--text)] truncate">
          {entry.displayName}
        </h4>
        {app ? (
          <span className="inline-flex items-center gap-1 rounded-badge bg-[var(--warning-soft)] px-2 py-0.5 text-caption font-semibold text-[var(--text)]">
            <Icon.Bot size={12} aria-hidden /> {t('agents.catalog.runsAsApp')}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">
            <Icon.User size={12} aria-hidden /> {t('agents.catalog.runsAsUser')}
          </span>
        )}
        <span className="inline-flex items-center rounded-badge bg-[var(--surface-3)] px-2 py-0.5 text-caption font-semibold text-[var(--muted)]">{t(catalogStatusKey(entry.configStatus))}</span>
      </div>
      {entry.description && <p className="text-label text-[var(--muted)]">{entry.description}</p>}
      <p className="text-caption text-[var(--faint)] break-all">{entry.cardUrl}</p>
      <p className="text-caption text-[var(--muted)]">
        {t(strategyKey(entry.authStrategy))}
        {entry.streaming ? ` · ${t('agents.catalog.streaming')}` : ''}
        {entry.skills.length ? ` · ${t('agents.catalog.skills', { n: entry.skills.length })}` : ''}
      </p>
      {entry.secretRef && <p className="text-caption text-[var(--muted)] break-all">{t('agents.catalog.secretRef', { ref: entry.secretRef })}</p>}
      {issue && (
        <div className="space-y-1.5 rounded-control border border-[var(--border)] bg-[var(--surface-2)] p-3">
          <p className="flex items-start gap-1 text-caption text-[var(--danger)]">
            <Icon.AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden /> {t(issue)}
          </p>
          {entry.grant && entry.configStatus !== 'needs_secret' && (
            <>
              <pre aria-label={t('agents.catalog.grant.label')} className="overflow-x-auto whitespace-pre-wrap break-all rounded-control bg-[var(--surface-3)] p-2 text-caption text-[var(--text)] select-all">{entry.grant}</pre>
              <button type="button" className={ghostBtn} onClick={() => void copy(entry.grant!)}>
                {copied ? <Icon.Check size={14} aria-hidden /> : <Icon.Copy size={14} aria-hidden />} {copied ? t('agents.catalog.grant.copied') : t('agents.catalog.grant.copy')}
              </button>
            </>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="flex items-start gap-1 text-caption text-[var(--danger)]">
          <Icon.AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden /> {t(catalogErrorKey(error))}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <span className="inline-flex items-center gap-2 text-label text-[var(--text)] mr-auto">
          <Switch checked={entry.enabled} label={t('agents.catalog.enabledFor', { name: entry.displayName })} disabled={busy || (!entry.enabled && !ready)} onChange={(on) => run(async () => onChanged((await catalogApi.setEnabled(entry.id, on)).entry))} />
          {t('agents.catalog.enabled')}
        </span>
        <button type="button" className={ghostBtn} disabled={busy} onClick={() => void run(async () => onChanged((await catalogApi.verify(entry.id)).entry))}>
          {t('agents.catalog.action.verify')}
        </button>
        {confirm ? (
          <>
            <span className="text-caption text-[var(--muted)]">{t('agents.catalog.action.removeConfirm')}</span>
            <button type="button" className={dangerBtn} disabled={busy} onClick={() => void run(async () => (await catalogApi.remove(entry.id), onRemoved(entry.id)))}>
              {t('agents.catalog.action.remove')}
            </button>
            <button type="button" className={ghostBtn} onClick={() => setConfirm(false)}>
              {t('common.cancel')}
            </button>
          </>
        ) : (
          <button type="button" className={ghostBtn} disabled={busy} onClick={() => setConfirm(true)}>
            <Icon.Trash size={14} aria-hidden /> {t('agents.catalog.action.remove')}
          </button>
        )}
      </div>
    </article>
  )
}
