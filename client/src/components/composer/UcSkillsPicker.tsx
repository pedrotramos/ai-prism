import { useEffect, useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import UcSkillModeSelect from '../UcSkillModeSelect.tsx'
import { usePopoverFit } from '../usePopoverFit.ts'
import { useT } from '../../lib/i18n.tsx'
import type { TFn } from '../../lib/tFn.ts'
import type { UcMode, UcSkillEntry } from '../../lib/ucSkills.ts'

// The composer's per-chat override of the released Unity Catalog skills (SK2). It lists only the skills the signed-in user can read;
// each has a select: "my default (…)" clears the override, or automatic / manual / off for this chat only. Popover: Escape and an
// outside click close it and focus returns to the trigger, like the style picker.
interface Props {
  skills: UcSkillEntry[]
  /** `null` clears the chat's override of that skill */
  onChange: (id: number, mode: UcMode | null) => Promise<boolean>
  onOpenSettings?: () => void
  onFailed?: () => void
  disabled?: boolean
}

export default function UcSkillsPicker({ skills, onChange, onOpenSettings, onFailed, disabled }: Props) {
  const t: TFn = useT()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const side = usePopoverFit(open, 'up', triggerRef, panelRef)
  const panelId = useId()
  const readable = skills.filter((s) => s.access === 'ok')

  const close = (refocus = true) => {
    setOpen(false)
    if (refocus) triggerRef.current?.focus()
  }
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && close(false)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close()
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    requestAnimationFrame(() => panelRef.current?.querySelector<HTMLElement>('select')?.focus())
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  if (!readable.length) return null
  const active = readable.filter((s) => s.effective === 'auto').length
  return (
    <div className="relative shrink-0" ref={ref} data-uc-picker>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => (open ? close() : setOpen(true))}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={t('ucskills.picker.trigger')}
        title={t('ucskills.picker.trigger')}
        className="flex items-center gap-1.5 min-h-9 min-w-9 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11 justify-center rounded-control hover:bg-sunk px-2 py-1 text-label font-medium text-fg transition duration-fast disabled:text-disabled-text"
      >
        <Icon.SkillGlyph size={15} className="shrink-0 text-muted" />
        <span className="hidden [@container(min-width:600px)]:inline">{active ? `${active}/${readable.length}` : readable.length}</span>
      </button>
      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label={t('ucskills.picker.heading')}
          className={`fixed left-2 right-2 bottom-28 ${side === 'up' ? 'md:bottom-full md:mb-2' : 'md:bottom-auto md:top-full md:mt-2'} md:absolute md:left-auto md:right-0 md:w-96 z-dropdown max-h-[min(70vh,32rem)] overflow-y-auto rounded-card border border-border bg-raised shadow-overlay p-1.5 animate-fade-in`}
        >
          <div className="px-3 pt-1.5 text-caption font-semibold text-muted">{t('ucskills.picker.heading')}</div>
          <div className="px-3 pb-1 text-caption text-faint">{t('ucskills.picker.hint')}</div>
          <ul>
            {readable.map((s) => (
              <li key={s.id} className="px-3 py-2 flex items-center gap-2" data-uc-picker-item={s.id}>
                <span className="min-w-0 flex-1">
                  <span className="block text-body font-medium text-fg truncate">{s.title}</span>
                  {s.description && <span className="block text-label text-muted truncate">{s.description}</span>}
                </span>
                <UcSkillModeSelect
                  skill={s}
                  inherit
                  value={s.sessionMode ?? 'inherit'}
                  onChange={async (m) => {
                    if (!(await onChange(s.id, m === 'inherit' ? null : m))) onFailed?.()
                  }}
                />
              </li>
            ))}
          </ul>
          {onOpenSettings && (
            <button
              type="button"
              onClick={() => {
                close(false)
                onOpenSettings()
              }}
              className="mt-1 w-full text-left rounded-control border-t border-border px-3 py-2.5 flex items-center gap-2 text-body font-medium text-fg hover:bg-sunk transition duration-fast"
            >
              <Icon.Pencil size={15} className="text-muted" />
              {t('ucskills.picker.settings')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
