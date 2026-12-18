import { useId, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import type { TFn } from '../../lib/tFn.ts'
import { formatBytes } from '../../lib/folderBundle.ts'
import type { PrefilterResult } from '../../lib/folderBundle.ts'
import SkippedList from '../message/SkippedList.tsx'

// The one confirm line before a folder is packed and attached (B31-4): how many files will be read, how many are skipped
// (with the list a click away) and the total size. Attach packs it; Cancel drops it. Esc cancels. Nothing is read
// from the disk until Attach: the counts come from names and sizes alone.

export interface PendingFolder {
  name: string
  result: PrefilterResult
}

interface BundleConfirmProps {
  pending: PendingFolder
  busy: boolean
  onConfirm: () => void
  onCancel: () => void
  className?: string
}

const BTN = 'tap-target inline-flex items-center justify-center rounded-control px-3 text-label font-semibold transition duration-fast'

export default function BundleConfirm({ pending, busy, onConfirm, onCancel, className = 'mx-3 mt-3' }: BundleConfirmProps) {
  const { t, locale } = useI18n() as { t: TFn; locale: string }
  const [open, setOpen] = useState(false)
  const listId = useId()
  const { keep, skipped, keepBytes } = pending.result
  const size = formatBytes(keepBytes, locale)
  const key = skipped.length ? (keep.length === 1 ? 'attach.confirm.one' : 'attach.confirm') : keep.length === 1 ? 'attach.confirm.cleanOne' : 'attach.confirm.clean'
  return (
    <div
      role="group"
      aria-label={t('attach.confirm.label', { name: pending.name })}
      data-testid="bundle-confirm"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy) {
          e.stopPropagation()
          onCancel()
        }
      }}
      className={`${className} rounded-control border border-border bg-sunk px-3 py-2 text-label text-fg`}
    >
      <p role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Icon.Folder size={14} className="shrink-0 text-muted" aria-hidden="true" />
        <span className="font-semibold truncate max-w-56" dir="auto" title={pending.name}>
          {pending.name}
        </span>
        <span data-testid="bundle-confirm-line">{t(key, { n: keep.length, skipped: skipped.length, size })}</span>
        {skipped.length > 0 && (
          <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-controls={listId} className="underline text-accent-text hover:brightness-110">
            {open ? t('attach.confirm.hideList') : t('attach.confirm.seeList')}
          </button>
        )}
      </p>
      {open && skipped.length > 0 && (
        <div id={listId} className="mt-1.5">
          <p className="text-caption text-muted">{t('attach.confirm.skippedList', { name: pending.name })}</p>
          <SkippedList items={skipped.slice(0, 50)} total={skipped.length} />
        </div>
      )}
      <div className="mt-2 flex items-center gap-2">
        <button type="button" onClick={onConfirm} disabled={busy} autoFocus className={`${BTN} bg-action text-on-action hover:brightness-110 disabled:bg-disabled disabled:text-disabled-text disabled:cursor-not-allowed`}>
          {busy ? t('attach.packing') : t('attach.confirm.add')}
        </button>
        <button type="button" onClick={onCancel} disabled={busy} className={`${BTN} bg-surface-3 text-fg hover:bg-border disabled:opacity-60`}>
          {t('attach.confirm.cancel')}
        </button>
      </div>
    </div>
  )
}
