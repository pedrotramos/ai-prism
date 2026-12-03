import { useEffect, useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { iconBtn } from '../projects/ui.tsx'

// The ⓘ next to the mode selector (design section 2): what a snapshot is, what live will be, and what holds either way. An inline
// disclosure (never a floating layer, so it cannot be clipped on a phone). Escape closes it first and does not close the dialog.
export default function ShareInfoPopover() {
  const t = useT()
  const [open, setOpen] = useState(false)
  const id = useId()
  const ref = useRef<HTMLDivElement>(null)
  // a NATIVE listener: the dialog's own Escape handler (useModalDialog) is native too and sits above this node, so React's delegated
  // onKeyDown would run after it and close the dialog as well
  useEffect(() => {
    const el = ref.current
    if (!el || !open) return undefined
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      el.querySelector('button')?.focus()
    }
    el.addEventListener('keydown', onKey)
    return () => el.removeEventListener('keydown', onKey)
  }, [open])
  return (
    <div ref={ref} className="contents">
      <button type="button" className={iconBtn} aria-expanded={open} aria-controls={id} aria-label={t('share.info.aria')} title={t('share.info.aria')} onClick={() => setOpen((v) => !v)}>
        <Icon.Info size={16} />
      </button>
      {open && (
        <div id={id} role="region" aria-label={t('share.info.aria')} className="basis-full w-full space-y-2 rounded-control border border-[var(--border)] bg-[var(--surface-2)] p-3 text-label text-[var(--muted)]">
          <p>{t('share.info.snapshot')}</p>
          <p>{t('share.info.live')}</p>
          <p>{t('share.info.roles')}</p>
          <p>{t('share.info.both')}</p>
        </div>
      )}
    </div>
  )
}
