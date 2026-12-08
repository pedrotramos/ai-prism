import { useCallback, useEffect, useId, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { shortMessageDate } from '../../lib/date.ts'
import { getJSON, putJSON } from '../../api.ts'
import { ConfirmDialog, ghostBtn } from '../projects/ui.tsx'
import { Switch, SaveStatus } from '../SettingsControls.tsx'
import { shareApi } from './shareApi.ts'
import type { AdminShareRow } from './shareApi.ts'

// Admin > Tools: every active share as METADATA (mode, kind, title, who, dates, people), never the content, with a revoke. The server
// answers only through definer functions that return these columns (aip_admin_list_shares / aip_admin_revoke_share); an admin never
// reads a share's snapshot. Revoking is audited as {by:'admin'}.
export default function SharesAdminCard() {
  const { t, locale } = useI18n()
  const headId = useId()
  const [rows, setRows] = useState<AdminShareRow[] | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [error, setError] = useState(false)
  const [asking, setAsking] = useState<AdminShareRow | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (more: string | null = null) => {
    setError(false)
    try {
      const page = await shareApi.adminList(more)
      setRows((prev) => (more ? [...(prev ?? []), ...page.items] : page.items))
      setCursor(page.nextCursor)
    } catch {
      setError(true)
      setRows((prev) => prev ?? [])
    }
  }, [])
  useEffect(() => {
    void load()
  }, [load])

  const revoke = async () => {
    if (!asking) return
    setBusy(true)
    try {
      await shareApi.adminRevoke(asking.id)
      setRows((prev) => (prev ?? []).filter((r) => r.id !== asking.id))
      setAsking(null)
    } catch {
      setError(true)
      setAsking(null)
    } finally {
      setBusy(false)
    }
  }

  // SH8: the live-sharing switch (app_settings sharing.live). Read and written through the existing admin settings routes; the save is
  // audited by the server ('settings.update'), and turning it off closes every live share at read time in the database.
  const [liveOn, setLiveOn] = useState<boolean | null>(null)
  const [liveSave, setLiveSave] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const liveId = useId()
  useEffect(() => {
    getJSON<{ sharing?: { live?: string } }>('/api/admin/settings').then(
      (s) => setLiveOn(s.sharing?.live === 'on'),
      () => setLiveOn(null)
    )
  }, [])
  const toggleLive = async (next: boolean) => {
    const prev = liveOn
    setLiveOn(next)
    setLiveSave('saving')
    try {
      const saved = await putJSON<{ sharing?: { live?: string } }>('/api/admin/settings', { sharing: { live: next ? 'on' : 'off' } })
      setLiveOn(saved.sharing?.live === 'on')
      setLiveSave('saved')
    } catch {
      setLiveOn(prev)
      setLiveSave('error')
    }
  }

  return (
    <section aria-labelledby={headId} className="space-y-2">
      <h4 id={headId} className="text-body font-semibold flex items-center gap-2">
        <Icon.Users size={14} /> {t('admin.shares.title')}
      </h4>
      {liveOn !== null && (
        <div data-testid="live-sharing-switch" className="flex items-center gap-3 rounded-card border border-[var(--border)] bg-raised px-4 py-3">
          <span className="min-w-0 flex-1">
            <span id={liveId} className="block text-body font-medium">{t('admin.shares.live.name')}</span>
            <span id={`${liveId}-desc`} className="block text-label text-[var(--muted)] mt-0.5">{t('admin.shares.live.desc')}</span>
          </span>
          {liveSave !== 'idle' && liveSave !== 'error' && <SaveStatus state={liveSave} />}
          <Switch checked={liveOn} onChange={(v) => void toggleLive(v)} labelledBy={liveId} describedBy={`${liveId}-desc`} disabled={liveSave === 'saving'} />
        </div>
      )}
      {liveSave === 'error' && <SaveStatus state="error" error={t('admin.shares.live.saveFailed')} />}
      <p className="text-label text-[var(--muted)] max-w-[62ch]">{t('admin.shares.hint')}</p>
      {error && (
        <p role="alert" className="flex items-center gap-2 text-label font-semibold text-[var(--danger)]">
          {t('admin.shares.error')}
          <button type="button" className={ghostBtn} onClick={() => void load()}>
            {t('admin.shares.retry')}
          </button>
        </p>
      )}
      {rows === null ? (
        <p role="status" className="text-label text-[var(--muted)]">{t('common.loading')}</p>
      ) : rows.length === 0 && !error ? (
        <p className="text-label text-[var(--muted)]">{t('admin.shares.empty')}</p>
      ) : (
        <ul className="rounded-card border border-[var(--border)] bg-raised divide-y divide-[var(--border-soft)]">
          {rows.map((r) => (
            <li key={r.id} className="flex items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1">
                <span className="block text-body font-medium break-words">{t(`admin.shares.what.${r.artifactKind ?? 'chat'}`)}</span>
                <span className="block text-label text-[var(--muted)]">
                  {t(`share.mode.${r.mode}`)} · {t(r.expiresAt ? 'admin.shares.meta' : 'admin.shares.metaNever', { by: r.createdBy.split('@')[0], people: t(r.recipientsCount === 1 ? 'share.manage.people.one' : 'share.manage.people.other', { n: r.recipientsCount }), created: shortMessageDate(r.createdAt, locale), when: r.expiresAt ? shortMessageDate(r.expiresAt, locale) : '' })}
                </span>
              </span>
              <button type="button" className={ghostBtn} aria-label={t('admin.shares.revokeAria', { what: t(`admin.shares.what.${r.artifactKind ?? 'chat'}`), by: r.createdBy.split('@')[0] })} onClick={() => setAsking(r)}>
                {t('admin.shares.revoke')}
              </button>
            </li>
          ))}
        </ul>
      )}
      {cursor && (
        <button type="button" className={ghostBtn} onClick={() => void load(cursor)}>
          {t('admin.shares.loadMore')}
        </button>
      )}
      {asking && <ConfirmDialog title={t('admin.shares.confirmTitle')} body={t('admin.shares.confirmBody', { what: t(`admin.shares.what.${asking.artifactKind ?? 'chat'}`), by: asking.createdBy.split('@')[0] })} confirmLabel={t('admin.shares.revoke')} busy={busy} onConfirm={() => void revoke()} onCancel={() => setAsking(null)} />}
    </section>
  )
}
