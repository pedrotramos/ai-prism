import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import * as Icon from './Icons.tsx'
import { useI18n } from '../lib/i18n.tsx'
import { del } from '../api.ts'
import { adminLine, budgetNotice, connectionRow, useOauthConnection } from '../lib/useOauthConnection.ts'
import { useCssVars } from '../lib/cssVars.ts'
import { pendingBadge } from '../lib/observabilityUi.ts'
import type { CapabilityView } from '../../../shared/oauthConnection.ts'

// The account menu: a popover that opens ABOVE the name/e-mail row at the bottom of
// the sidebar (the avatar button on the collapsed rail opens the same menu). It
// gathers the basics: the full name and e-mail, Settings, and two rows that open
// a submenu (Appearance, Interface language), each showing its current value. There is no Sign out (a
// Databricks App has no sign-out path of its own) and no Help link (the app has
// no docs URL of its own), so neither is rendered.

/** One budget as the menu will show it (the data source is another task's). */
export interface UserMenuBudget {
  id: string
  name: string
  period: 'daily' | 'monthly'
  usedPct: number
}

const NOTICE_ACTION = 'inline-flex min-h-8 items-center rounded-control px-2 text-caption font-medium text-[var(--accent)] hover:bg-[var(--surface-3)] focus-visible:bg-[var(--surface-3)] transition-colors duration-fast'

/**
 * The budget slot. It always renders something once the connection's status is known: the rows of the budgets already used (another
 * task's data source) or a one-line muted notice that says why the budget is not shown, with its action. It never shows an estimate. No
 * banner and no dot for a permanent state (unsupported, disabled); the dot is the account row's, for a refused authorization only.
 */
export function UserMenuBudgetSlot({ view }: { budgets: UserMenuBudget[]; view?: CapabilityView | null }): ReactNode {
  const { t } = useI18n() as { t: Translate }
  if (!view) return null
  const n = budgetNotice(view.features.budget_usage.reason)
  if (!n) return null
  return (
    <div data-testid="oauth-budget-notice" data-reason={view.features.budget_usage.reason} className="px-3 py-2 border-t border-[var(--border-soft)] mt-1.5">
      <p className="text-caption text-[var(--muted)] leading-snug">{t(n.key)}</p>
      {n.action && (
        <a role="menuitem" tabIndex={-1} href="/api/oauth-connection/authorize" className={`${NOTICE_ACTION} mt-1 -ml-2`}>
          {t(`oauthConnection.action.${n.action}`)}
        </a>
      )}
    </div>
  )
}

/** The account row of the connection (ready org, a feature on) and, for an admin, the line that says the connection is not working. */
function OauthConnectionRows({ view, isAdmin, onOpenAdmin, reload }: { view: CapabilityView; isAdmin: boolean; onOpenAdmin?: () => void; reload: () => void }): ReactNode {
  const { t } = useI18n() as { t: Translate }
  const row = connectionRow(view)
  const showAdmin = adminLine(view, isAdmin)
  if (!row && !showAdmin) return null
  return (
    <>
      {row && (
        <div data-testid="oauth-connection-row" className="px-3 py-2 border-t border-[var(--border-soft)] mt-1.5 flex items-center gap-2">
          <p className="flex-1 min-w-0 text-caption text-[var(--muted)] leading-snug">{t(row.key, row.days != null ? { days: row.days } : undefined)}</p>
          {row.action === 'revoke' ? (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className={NOTICE_ACTION}
              onClick={() => {
                del('/api/oauth-connection/grant').then(reload, reload)
              }}
            >
              {t('oauthConnection.action.revoke')}
            </button>
          ) : (
            <a role="menuitem" tabIndex={-1} href="/api/oauth-connection/authorize" className={NOTICE_ACTION}>
              {t(`oauthConnection.action.${row.action}`)}
            </a>
          )}
        </div>
      )}
      {showAdmin && (
        <div data-testid="oauth-admin-line" className="px-3 py-2 border-t border-[var(--border-soft)] mt-1.5">
          <p className="text-caption text-[var(--warning)] leading-snug">{t('oauthConnection.menu.adminLine')}</p>
          {onOpenAdmin && (
            <button type="button" role="menuitem" tabIndex={-1} onClick={onOpenAdmin} className={`${NOTICE_ACTION} mt-1 -ml-2`}>
              {t('oauthConnection.menu.adminLink')}
            </button>
          )}
        </div>
      )}
    </>
  )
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
  /** admins only: opens the admin panel (the OAuth connection card); the admin line of the menu shows only when this is given */
  onOpenOauthAdmin?: () => void
  /** admins only (the caller passes them just for admins): the admin pages, which live in this menu and not in the sidebar nav */
  onOpenCosts?: () => void
  costsActive?: boolean
  onOpenObservability?: () => void
  observabilityActive?: boolean
  /** agent requests waiting for approval (null: none or unknown) */
  observabilityPending?: number | null
  open: boolean
  onOpenChange: (open: boolean) => void
  /** budgets already used; empty (the default) leaves the slot empty */
  budgets?: UserMenuBudget[]
  /** the trigger: the whole name/e-mail row (expanded) */
  children: ReactNode
  menuId: string
}

const ITEM = 'w-full min-h-11 flex items-center gap-2.5 px-3 rounded-control text-label text-left text-[var(--text)] hover:bg-[var(--surface-3)] focus-visible:bg-[var(--surface-3)] transition-colors duration-fast'

type SubKey = 'appearance' | 'language'
interface Option {
  id: string
  label: string
}

/** Whether the OS prefers dark, live: the 'System' row names what it resolves to, from state and not from the DOM. */
function useOsDark(): boolean {
  const query = '(prefers-color-scheme: dark)'
  const [dark, setDark] = useState(() => !!window.matchMedia?.(query).matches)
  useEffect(() => {
    const mq = window.matchMedia?.(query)
    if (!mq) return undefined
    const on = () => setDark(mq.matches)
    on()
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return dark
}

export default function UserMenu({
  email,
  displayName,
  theme,
  onSetTheme,
  uiLang,
  onSetUiLang,
  onOpenSettings,
  onOpenOauthAdmin,
  onOpenCosts,
  costsActive = false,
  onOpenObservability,
  observabilityActive = false,
  observabilityPending = null,
  open,
  onOpenChange,
  budgets = [],
  children,
  menuId,
}: UserMenuProps) {
  const { t } = useI18n() as { t: Translate }
  const wrapRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const subRef = useRef<HTMLDivElement | null>(null)
  const rowRefs = useRef<Record<SubKey, HTMLButtonElement | null>>({ appearance: null, language: null })
  const wasOpen = useRef(false)
  const [sub, setSub] = useState<SubKey | null>(null)
  const osDark = useOsDark()
  // read when the menu opens, never at boot and never on a timer
  const oauth = useOauthConnection(open)
  // distance from the wrapper's bottom edge, so the submenu's bottom lines up with its parent row
  const [subBottom, setSubBottom] = useState(0)
  const subVars = useCssVars({ '--sub-bottom': `${subBottom}px` })

  const itemsOf = (root: HTMLElement | null) => Array.from(root?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])

  const openSub = (key: SubKey, focus: boolean) => {
    const wrap = wrapRef.current?.getBoundingClientRect()
    const row = rowRefs.current[key]?.getBoundingClientRect()
    if (wrap && row) setSubBottom(Math.max(0, wrap.bottom - row.bottom))
    setSub(key)
    if (focus) {
      requestAnimationFrame(() => {
        const list = itemsOf(subRef.current)
        ;(list.find((el) => el.getAttribute('aria-checked') === 'true') ?? list[0])?.focus()
      })
    }
  }
  const closeSub = (focusRow: boolean) => {
    const key = sub
    setSub(null)
    if (focusRow && key) rowRefs.current[key]?.focus()
  }

  // focus goes into the menu when it opens and back to the trigger when it closes
  useEffect(() => {
    if (open) {
      let id = 0
      let frames = 0
      const focusFirst = () => {
        itemsOf(menuRef.current)[0]?.focus()
        // opened from the collapsed rail, the menu sits in the parked peek drawer, which is visibility:hidden for the
        // first frame of its slide-in, and focus() on a hidden element does nothing: try again for a few frames
        if (!menuRef.current?.contains(document.activeElement) && frames++ < 30) id = requestAnimationFrame(focusFirst)
      }
      id = requestAnimationFrame(focusFirst)
      wasOpen.current = true
      return () => cancelAnimationFrame(id)
    }
    setSub(null)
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

  const moveFocus = (e: ReactKeyboardEvent, root: HTMLElement | null) => {
    const list = itemsOf(root)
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

  const onMenuKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation() // the sidebar's own Esc (peek, drawer) must not also fire
      onOpenChange(false)
    } else if (e.key === 'Tab') onOpenChange(false)
    else moveFocus(e, menuRef.current)
  }
  const onSubKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape' || e.key === 'ArrowLeft') {
      e.stopPropagation() // one level only: the parent menu stays open
      e.preventDefault()
      closeSub(true)
    } else if (e.key === 'Tab') onOpenChange(false)
    else moveFocus(e, subRef.current)
  }

  const themes: Option[] = [
    { id: 'system', label: t('personal.theme.system') },
    { id: 'light', label: t('personal.theme.light') },
    { id: 'dark', label: t('personal.theme.dark') },
  ]
  const langs: Option[] = [
    { id: 'auto', label: t('personal.uiLang.auto') },
    { id: 'pt-BR', label: 'Português' },
    { id: 'en', label: 'English' },
    { id: 'es', label: 'Español' },
  ]
  const labelOf = (list: Option[], id: string) => list.find((x) => x.id === id)?.label ?? id
  // 'system' shows what it resolves to right now: "System (Dark)"
  const themeValue = theme === 'system' ? `${labelOf(themes, 'system')} (${labelOf(themes, osDark ? 'dark' : 'light')})` : labelOf(themes, theme)

  const subRow = (key: SubKey, title: string, value: string) => (
    <button
      ref={(el) => {
        rowRefs.current[key] = el
      }}
      type="button"
      role="menuitem"
      tabIndex={-1}
      aria-haspopup="menu"
      aria-expanded={sub === key}
      aria-controls={sub === key ? `${menuId}-sub` : undefined}
      data-user-menu-sub={key}
      onClick={() => openSub(key, true)}
      onMouseEnter={() => openSub(key, false)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') {
          e.preventDefault()
          openSub(key, true)
        }
      }}
      className={`${ITEM} ${sub === key ? 'bg-[var(--surface-3)]' : ''}`}
    >
      <span className="flex-1 min-w-0 leading-tight">
        <span className="block">{title}</span>
        <span className="block text-caption text-[var(--muted)] truncate">{value}</span>
      </span>
      <Icon.ChevronRight size={14} className="shrink-0 text-[var(--faint)]" />
    </button>
  )

  const obsBadge = pendingBadge(observabilityPending)
  const adminItem = (onClick: () => void, active: boolean, children: ReactNode, extra: Record<string, unknown> = {}) => (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      aria-current={active ? 'page' : undefined}
      onMouseEnter={() => setSub(null)}
      onClick={() => {
        onOpenChange(false)
        onClick()
      }}
      className={`${ITEM} ${active ? 'bg-[var(--accent-soft)] !text-[var(--accent-text)]' : ''}`}
      {...extra}
    >
      {children}
    </button>
  )

  const subOptions: Option[] = sub === 'appearance' ? themes : langs
  const subCurrent = sub === 'appearance' ? theme : uiLang
  const subPick = (id: string) => {
    if (sub === 'appearance') onSetTheme(id)
    else onSetUiLang(id)
    closeSub(true)
  }

  return (
    <div ref={wrapRef} className="relative">
      {children}
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={t('sidebar.accountMenu')}
          onKeyDown={onMenuKeyDown}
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
              onMouseEnter={() => setSub(null)}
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
          {subRow('appearance', t('personal.appearance'), themeValue)}
          {subRow('language', t('personal.uiLangRow.title'), labelOf(langs, uiLang))}
          {(onOpenCosts || onOpenObservability) && <div role="separator" className="my-1.5 border-t border-[var(--border-soft)]" />}
          {onOpenCosts &&
            adminItem(
              onOpenCosts,
              costsActive,
              <>
                <Icon.Coins size={16} className="shrink-0 text-[var(--muted)]" />
                <span className="flex-1 min-w-0 truncate">{t('sidebar.costs')}</span>
              </>,
            )}
          {onOpenObservability &&
            adminItem(
              onOpenObservability,
              observabilityActive,
              <>
                <Icon.Activity size={16} className="shrink-0 text-[var(--muted)]" />
                <span className="flex-1 min-w-0 truncate">{t('sidebar.observability')}</span>
                {obsBadge && (
                  <>
                    <span className="min-w-5 h-5 px-1.5 grid place-items-center rounded-full bg-[var(--danger)] text-[var(--on-accent)] text-caption font-semibold leading-none" data-obs-pending-badge>
                      {obsBadge}
                    </span>
                    <span className="sr-only">{t('obs.pending.suffix')}</span>
                  </>
                )}
              </>,
              { 'data-obs-entry': true },
            )}
          <UserMenuBudgetSlot budgets={budgets} view={oauth.view} />
          {oauth.view && (
            <OauthConnectionRows
              view={oauth.view}
              isAdmin={!!onOpenOauthAdmin}
              reload={oauth.reload}
              onOpenAdmin={
                onOpenOauthAdmin
                  ? () => {
                      onOpenChange(false)
                      onOpenOauthAdmin()
                    }
                  : undefined
              }
            />
          )}
        </div>
      )}
      {open && sub && (
        <div
          ref={(el) => {
            subRef.current = el
            subVars(el)
          }}
          id={`${menuId}-sub`}
          role="menu"
          aria-label={sub === 'appearance' ? t('personal.appearance') : t('personal.uiLangRow.title')}
          onKeyDown={onSubKeyDown}
          // beside the parent on a desktop, over it on a phone (the drawer leaves no room at its side)
          className="absolute z-popover bottom-[var(--sub-bottom)] left-full ml-2 w-56 max-[760px]:left-0 max-[760px]:right-0 max-[760px]:ml-0 max-[760px]:w-auto rounded-card border border-[var(--border)] bg-[var(--raised)] shadow-modal p-1.5 animate-fade-in"
        >
          {subOptions.map((o) => (
            <button
              key={o.id}
              type="button"
              role="menuitemradio"
              aria-checked={subCurrent === o.id}
              tabIndex={-1}
              onClick={() => subPick(o.id)}
              className={ITEM}
            >
              <span className="flex-1 min-w-0 truncate">{o.label}</span>
              {subCurrent === o.id && <Icon.Check size={14} className="text-[var(--accent)] shrink-0" />}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
