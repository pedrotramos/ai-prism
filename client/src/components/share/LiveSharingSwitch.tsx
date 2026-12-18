import { useEffect, useId, useState } from 'react'
import { useI18n } from '../../lib/i18n.tsx'
import { getJSON, putJSON } from '../../api.ts'
import { Switch, SaveStatus } from '../SettingsControls.tsx'

// Admin > Tools: the live-sharing switch (SH8, app_settings `sharing.live`). Read and written through the existing admin settings routes;
// the save is audited by the server ('settings.update'), and turning it off closes every live share at read time in the database.
// (The list of shares and the revoke live in Observability > Shares since O4.)
export default function LiveSharingSwitch() {
  const { t } = useI18n()
  const liveId = useId()
  const [liveOn, setLiveOn] = useState<boolean | null>(null)
  const [liveSave, setLiveSave] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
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
  if (liveOn === null) return null
  return (
    <section className="space-y-2">
      <div data-testid="live-sharing-switch" className="flex items-center gap-3 rounded-card border border-[var(--border)] bg-raised px-4 py-3">
        <span className="min-w-0 flex-1">
          <span id={liveId} className="block text-body font-medium">{t('admin.shares.live.name')}</span>
          <span id={`${liveId}-desc`} className="block text-label text-[var(--muted)] mt-0.5">{t('admin.shares.live.desc')}</span>
        </span>
        {liveSave !== 'idle' && liveSave !== 'error' && <SaveStatus state={liveSave} />}
        <Switch checked={liveOn} onChange={(v) => void toggleLive(v)} labelledBy={liveId} describedBy={`${liveId}-desc`} disabled={liveSave === 'saving'} />
      </div>
      {liveSave === 'error' && <SaveStatus state="error" error={t('admin.shares.live.saveFailed')} />}
    </section>
  )
}
