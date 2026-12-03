import { useEffect, useRef } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import * as Icon from './Icons.tsx'
import { useI18n } from '../lib/i18n.tsx'

// The account menu: a popover that opens ABOVE the name/e-mail row at the bottom of
// the sidebar (the avatar button on the collapsed rail opens the same menu). It
// gathers the basics: the full name and e-mail, Settings, Appearance and the
// interface language, each showing its current value. There is no Sign out (a
// Databricks App has no sign-out path of its own) and no Help link (the app has
// no docs URL of its own), so neither is rendered.

/** One budget as the menu will show it (the data source is another task's). */
export interface UserMenuBudget {
  id: string
  name: string
  period: 'daily' | 'monthly'
  usedPct: number
}

/**
 * Reserved slot for the share of the Unity Gateway budgets already used. Renders
 * nothing for now and calls no API: a later task fills it once the data source is designed.
 */
export function UserMenuBudgetSlot(_props: { budgets: UserMenuBudget[] }): ReactNode {
  return null
}

type Translate = (key: string, vars?: Record<string, string | number>) => string

export interface UserMenuProps {
  email?: string
  /** first name derived from the e-mail; null shows the e-mail alone */
  displayName?: string | null
  theme: string
  onSetTheme: (theme: string) => void
  uiLang: string
  onSetUiLang: (lang: string) => void
  onOpenSettings?: () => void
  open: boolean
  onOpenChange: (open: boolean) => void
  /** budgets already used; empty (the default) leaves the slot empty */
  budgets?: UserMenuBudget[]
  /** the trigger: the whole name/e-mail row (expanded) */
  children: ReactNode
  menuId: string
}

const ITEM = 'w-full min-h-11 flex items-center gap-2.5 px-3 rounded-control text-label text-left text-[var(--text)] hover:bg-[var(--surface-3)] focus-visible:bg-[var(--surface-3)] transition-colors duration-fast'

export default function UserMenu({
  email,
  displayName,
  theme,
  onSetTheme,
  uiLang,
  onSetUiLang,
  onOpenSettings,
  open,
  onOpenChange,
  budgets = [],
  children,
  menuId,
}: UserMenuProps) {
  const { t } = useI18n() as { t: Translate }
  const wrapRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const wasOpen = useRef(false)

  const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])

  // focus goes into the menu when it opens and back to the trigger when it closes
  useEffect(() => {
    if (open) {
      const id = requestAnimationFrame(() => {
        items()[0]?.focus()
      })
      wasOpen.current = true
      return () => cancelAnimationFrame(id)
    }
    if (wasOpen.current) {
      wasOpen.current = false
      wrapRef.current?.querySelector<HTMLElement>('[data-user-menu-trigger]')?.focus()
    }
    return undefined
  }, [open])

  // a press outside closes it
  useEffect(() => {
    if (!open) return undefined
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) onOpenChange(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open, onOpenChange])

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation() // the sidebar's own Esc (peek, drawer) must not also fire
      onOpenChange(false)
      return
    }
    if (e.key === 'Tab') {
      onOpenChange(false)
      return
    }
    const list = items()
    const at = list.indexOf(document.activeElement as HTMLElement)
    let next = -1
    if (e.key === 'ArrowDown') next = (at + 1) % list.length
    else if (e.key === 'ArrowUp') next = (at - 1 + list.length) % list.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = list.length - 1
    if (next >= 0) {
      e.preventDefault()
      list[next]?.focus()
    }
  }

  const themes = [
    { id: 'system', label: t('personal.theme.system') },
    { id: 'light', label: t('personal.theme.light') },
    { id: 'dark', label: t('personal.theme.dark') },
  ]
  const langs = [
    { id: 'auto', label: t('personal.uiLang.auto') },
    { id: 'pt-BR', label: 'Português' },
    { id: 'en', label: 'English' },
    { id: 'es', label: 'Español' },
  ]
  const valueOf = (list: { id: string; label: string }[], id: string) => list.find((x) => x.id === id)?.label ?? id

  const radioGroup = (labelId: string, list: { id: string; label: string }[], current: string, pick: (id: string) => void) => (
    <div role="group" aria-labelledby={labelId}>
      {list.map((o) => (
        <button
          key={o.id}
          type="button"
          role="menuitemradio"
          aria-checked={current === o.id}
          tabIndex={-1}
          onClick={() => pick(o.id)}
          className={`${ITEM} pl-9`}
        >
          <span className="flex-1 min-w-0 truncate">{o.label}</span>
          {current === o.id && <Icon.Check size={14} className="text-[var(--accent)] shrink-0" />}
        </button>
      ))}
    </div>
  )

  return (
    <div ref={wrapRef} className="relative">
      {children}
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={t('sidebar.accountMenu')}
          onKeyDown={onKeyDown}
          className="absolute z-popover bottom-full left-0 right-0 mb-2 rounded-card border border-[var(--border)] bg-[var(--raised)] shadow-modal p-1.5 max-h-[70vh] overflow-y-auto animate-fade-in"
        >
          <div className="px-3 py-2 border-b border-[var(--border-soft)] mb-1.5">
            {displayName && <div className="text-label font-medium break-words">{displayName}</div>}
            <div data-testid="user-menu-email" className="text-caption text-[var(--muted)] break-all">
              {email}
            </div>
          </div>
          {onOpenSettings && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                onOpenChange(false)
                onOpenSettings()
              }}
              className={ITEM}
            >
              <Icon.Settings size={16} className="text-[var(--muted)] shrink-0" />
              {t('settings.title')}
            </button>
          )}
          <div className="mt-1 border-t border-[var(--border-soft)] pt-1">
            <div id={`${menuId}-appearance`} className="px-3 pt-1.5 pb-1 flex items-center gap-2 text-caption text-[var(--muted)]">
              <span className="flex-1">{t('personal.appearance')}</span>
              <span className="text-[var(--faint)]">{valueOf(themes, theme)}</span>
            </div>
            {radioGroup(`${menuId}-appearance`, themes, theme, onSetTheme)}
          </div>
          <div className="mt-1 border-t border-[var(--border-soft)] pt-1">
            <div id={`${menuId}-lang`} className="px-3 pt-1.5 pb-1 flex items-center gap-2 text-caption text-[var(--muted)]">
              <span className="flex-1">{t('personal.uiLangRow.title')}</span>
              <span className="text-[var(--faint)]">{valueOf(langs, uiLang)}</span>
            </div>
            {radioGroup(`${menuId}-lang`, langs, uiLang, onSetUiLang)}
          </div>
          <UserMenuBudgetSlot budgets={budgets} />
        </div>
      )}
    </div>
  )
}
