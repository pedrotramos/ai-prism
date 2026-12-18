import { useId, useRef } from 'react'
import { useT } from '../lib/i18n.tsx'
import { useModalDialog } from '../lib/useModalDialog.ts'

// "You have unsaved changes": save, discard or keep editing. Escape = keep editing.
export default function UnsavedPrompt({
  busy,
  failed,
  onSave,
  onDiscard,
  onKeep,
}: {
  busy: boolean
  failed: boolean
  onSave: () => void
  onDiscard: () => void
  onKeep: () => void
}) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useModalDialog(ref, { onClose: onKeep })
  const btn = 'rounded-control min-h-10 max-md:min-h-11 px-4 text-body font-semibold'
  return (
    <div className="absolute inset-0 z-10 grid place-items-center p-4 bg-scrim">
      <div
        ref={ref}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="w-full max-w-md rounded-panel border border-[var(--border)] bg-raised shadow-modal p-5 space-y-3"
      >
        <h3 id={titleId} className="text-title font-semibold">
          {t('settings.unsaved.promptTitle')}
        </h3>
        <p className="text-body text-[var(--muted)]">{t('settings.unsaved.promptBody')}</p>
        {failed && (
          <p role="alert" className="text-label text-[var(--danger)]">
            {t('settings.unsaved.saveFailed')}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <button type="button" onClick={onKeep} className={`${btn} border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)] text-[var(--text)]`}>
            {t('settings.unsaved.keepEditing')}
          </button>
          <button type="button" onClick={onDiscard} disabled={busy} className={`${btn} border border-[var(--border)] text-[var(--danger)] hover:bg-[var(--surface-3)] disabled:opacity-50`}>
            {t('settings.unsaved.discard')}
          </button>
          <button type="button" onClick={onSave} disabled={busy} className={`${btn} bg-[var(--accent-strong)] text-[var(--on-accent)] hover:brightness-110 disabled:opacity-50`}>
            {busy ? t('common.saving') : t('settings.unsaved.save')}
          </button>
        </div>
      </div>
    </div>
  )
}
