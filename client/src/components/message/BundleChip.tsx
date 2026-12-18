import { useEffect, useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import type { TFn } from '../../lib/tFn.ts'
import type { AttachmentItem } from './logic.ts'
import SkippedList from './SkippedList.tsx'

// A ZIP or folder on a sent message: its name with how many files were read and how many were not. With skipped files the chip
// is a button that opens the list with each reason (images are "not read" inside an archive, secrets are never read, refusals
// have their own copy). Esc and a click outside close it; focus stays on the chip. The button is named by its visible text
// (WCAG 2.5.3: name contains label); the longer "show what was not read" is its tooltip.

export default function BundleChip({ item }: { item: AttachmentItem }) {
  const t: TFn = useT()
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const rootRef = useRef<HTMLSpanElement>(null)
  const b = item.bundle!
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [open])

  const Glyph = b.kind === 'folder' ? Icon.Folder : Icon.File
  const body = (
    <>
      <Glyph size={12} className="shrink-0" aria-hidden="true" />
      <span className="truncate max-w-48" dir="auto">
        {item.name}
      </span>
      <span className="shrink-0" data-testid="bundle-read">
        · {t('attach.bundle.read', { n: b.read })}
      </span>
      {b.skipped > 0 && (
        <span className="shrink-0" data-testid="bundle-skipped">
          · {t('attach.bundle.skipped', { n: b.skipped })}
        </span>
      )}
    </>
  )
  const cls = 'inline-flex items-center gap-1 text-caption bg-surface-3 text-muted rounded-badge px-2 py-1 max-w-full'
  if (b.skipped === 0) {
    return (
      <span className={cls} aria-label={t('attach.bundle.label', { name: item.name, read: b.read, skipped: 0 })} data-testid="bundle-chip">
        {body}
      </span>
    )
  }
  return (
    <span ref={rootRef} className="relative inline-flex max-w-full" data-testid="bundle-chip">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && open) {
            e.stopPropagation()
            setOpen(false)
          }
        }}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={t('attach.bundle.details', { name: item.name })}
        className={`${cls} hover:text-fg hover:bg-surface-2 transition-colors duration-fast`}
      >
        {body}
      </button>
      {open && (
        <div
          id={panelId}
          role="region"
          aria-label={t('attach.bundle.title', { name: item.name, n: b.skipped })}
          className="absolute right-0 top-full mt-1 w-80 max-w-[85vw] rounded-card border border-border bg-raised shadow-overlay p-2 z-dropdown text-left"
        >
          <p className="mb-1 text-caption font-semibold text-fg">{t('attach.bundle.title', { name: item.name, n: b.skipped })}</p>
          <SkippedList items={b.skippedList} total={b.skipped} />
        </div>
      )}
    </span>
  )
}
