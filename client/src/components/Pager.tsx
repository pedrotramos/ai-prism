import { useI18n } from '../lib/i18n.tsx'

// One pager for every paginated list (schedule run history, audit log). `page` is 1-based; `pages` is omitted when the total is unknown
// (a keyset-paged list): then "Next" is enabled by `hasNext`. Tokens only; the buttons are the app's secondary button style.
const btn =
  'min-h-9 px-3 text-label rounded-control border border-[var(--border)] bg-[var(--surface-2)] text-[var(--text)] hover:bg-[var(--surface-3)] disabled:opacity-50 disabled:pointer-events-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]'

export default function Pager({ page, pages, hasNext, onPage, busy = false, testId = 'pager' }: { page: number; pages?: number; hasNext?: boolean; onPage: (p: number) => void; busy?: boolean; testId?: string }) {
  const { t } = useI18n()
  const next = pages != null ? page < pages : !!hasNext
  if (page <= 1 && !next) return null
  return (
    <nav aria-label={t('pager.label')} data-testid={testId} className="flex items-center justify-between gap-3 pt-2">
      <button type="button" data-testid={`${testId}-prev`} className={btn} disabled={busy || page <= 1} onClick={() => onPage(page - 1)}>
        {t('pager.prev')}
      </button>
      <span aria-live="polite" data-testid={`${testId}-status`} className="text-label text-[var(--muted)] tabular-nums">
        {pages != null ? t('pager.pageOf', { page, pages }) : t('pager.page', { page })}
      </span>
      <button type="button" data-testid={`${testId}-next`} className={btn} disabled={busy || !next} onClick={() => onPage(page + 1)}>
        {t('pager.next')}
      </button>
    </nav>
  )
}
