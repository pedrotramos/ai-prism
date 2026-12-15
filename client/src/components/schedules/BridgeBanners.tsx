import { useT } from '../../lib/i18n.tsx'
import { useAssistantName } from '../../lib/branding.tsx'
import { BROKEN_COPY } from '../../lib/scheduleBridge.ts'
import type { ActivationUi } from '../../lib/scheduleBridge.ts'

const WARN = 'rounded-control border border-[color-mix(in_srgb,var(--warning)_50%,transparent)] bg-[var(--warning-soft)] px-3 py-2 text-label'

// The broken and degraded notices of the activation state (design-schedules-jobs.md 7.1 D60), shared by the Settings row (T4) and "Meus agendamentos" (T5).
export default function BridgeBanners({ ui, onActivate }: { ui: ActivationUi | null; onActivate: () => void }) {
  const t = useT()
  const app = useAssistantName()
  const broken = ui?.kind === 'broken' ? BROKEN_COPY[ui.code] ?? 'reactivate' : null
  const degraded = (ui?.kind === 'active' || ui?.kind === 'not_activated' || ui?.kind === 'broken') && ui.degraded
  return (
    <>
      {broken && (
        <div role="alert" className={`mt-2 flex flex-wrap items-center justify-between gap-2 ${WARN}`}>
          <span>{broken === 'contact_admin' ? t('schedules.broken.contactAdmin') : t('schedules.broken.reactivate')}</span>
          {broken === 'reactivate' && (
            <button type="button" onClick={onActivate} className="min-h-10 max-md:min-h-11 px-3 rounded-control bg-action text-on-action text-label font-semibold hover:opacity-90">
              {t('schedules.activate.cta')}
            </button>
          )}
        </div>
      )}
      {degraded && (
        <div role="status" className={`mt-2 ${WARN}`}>
          <div className="font-semibold">{t('schedules.degraded.title')}</div>
          <div>{t('schedules.degraded.body', { app })}</div>
        </div>
      )}
    </>
  )
}
