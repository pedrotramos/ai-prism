import { useT } from '../../lib/i18n.tsx'
import { useAssistantName } from '../../lib/branding.tsx'
import type { GrantUi } from '../../lib/scheduleGrant.ts'
import type { AuthorizeState } from '../../lib/useScheduleGrant.ts'

const WARN = 'rounded-control border border-[color-mix(in_srgb,var(--warning)_50%,transparent)] bg-[var(--warning-soft)] px-3 py-2 text-label'
const NOTE = 'rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-label text-[var(--muted)]'
const btn = 'min-h-10 max-md:min-h-11 px-3 rounded-control bg-action text-on-action text-label font-semibold hover:opacity-90 disabled:opacity-50'

/** The copy of an authorization window that did not finish (shared by the card and the banners). `null` while it is still going or untouched. */
export function authorizeMessageKey(s: AuthorizeState): string | null {
  switch (s.kind) {
    case 'blocked':
      return 'schedules.grant.blocked'
    case 'closed':
      return 'schedules.grant.closed'
    case 'failed':
      return s.code === 'grant_identity_mismatch' ? 'schedules.grant.mismatch' : 'schedules.grant.failed'
    default:
      return null
  }
}

// The banners of the offline grant (sched-g-t5, design-schedules-jobs.md §15.5, §15.8, §15.15): only when needed.
//   expiring  only for a KNOWN absolute cap (there is none by default), 14 days ahead
//   renew     the authorization is over (expired, revoked, the integration changed): schedules are paused, one click renews
//   off       she turned it off ("Desativar"): her tasks wait for a new authorization
// owner_inactive / app_access_revoked have no banner (nobody to click it); "not configured" is the page's disabled state, never a banner, and never blames her.
// The administrator's note is its own element so it can never be mistaken for something she must do.
export default function GrantBanner({
  ui,
  hasPaused,
  isAdmin,
  auth,
  onAuthorize,
}: {
  ui: GrantUi | null
  /** at least one of her schedules is paused by the system (what makes "off" worth a banner) */
  hasPaused: boolean
  isAdmin: boolean
  auth: AuthorizeState
  onAuthorize: () => void
}) {
  const t = useT()
  const app = useAssistantName()
  const waiting = auth.kind === 'waiting'
  const problem = authorizeMessageKey(auth)
  const kind = ui?.kind === 'expiring' ? 'expiring' : ui?.kind === 'invalid' ? 'renew' : ui?.kind === 'none' && hasPaused ? 'off' : null
  return (
    <>
      {ui?.kind === 'not_configured' && isAdmin && (
        <p data-testid="grant-admin-note" role="note" className={NOTE}>
          {t('schedules.grant.adminNote')}
        </p>
      )}
      {kind && (
        <div data-testid="grant-banner" data-kind={kind} role={kind === 'renew' ? 'alert' : 'status'} className={`mt-2 flex flex-wrap items-center justify-between gap-2 ${WARN}`}>
          <span>
            {kind === 'expiring' && ui?.kind === 'expiring' && t('schedules.grant.expiring', { days: ui.days })}
            {kind === 'renew' && t('schedules.grant.expired')}
            {kind === 'off' && t('schedules.grant.off')}
            {waiting && <span className="block text-[var(--muted)]">{auth.slow ? t('schedules.grant.confirmWindow') : t('schedules.grant.authorizing')}</span>}
            {problem && <span className="block text-[var(--muted)]">{t(problem, { app })}</span>}
          </span>
          <button type="button" onClick={onAuthorize} disabled={waiting} className={btn}>
            {kind === 'expiring' ? t('schedules.grant.renewNow') : kind === 'renew' ? t('schedules.grant.renew') : t('schedules.grant.authorize')}
          </button>
        </div>
      )}
    </>
  )
}
