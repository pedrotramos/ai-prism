import { useEffect, useRef, useState } from 'react'
import Logo from './Logo.tsx'
import NotificationBell from './notifications/NotificationBell.tsx'
import type { ActivityItem } from '../lib/eventNotifications.ts'
import * as Icon from './Icons.tsx'
import Skeleton from './Skeleton.tsx'
import { msUntilMidnight, timeGroupKey } from '../lib/date.ts'
import { loadCollapsed, saveCollapsed, toggleCollapsed } from '../lib/projectCollapse.ts'
import { useI18n } from '../lib/i18n.tsx'
import { pendingBadge } from '../lib/observabilityUi.ts'
import { fmtMonthTotal } from '../../../shared/costRecon.ts'
import type { MonthSpend } from './CostMeter.tsx'
import { projectDotClass } from '../lib/projectColor.ts'
import { useBranding } from '../lib/branding.tsx'
import { brandSidebarLabel, pickBrandLogo } from '../../../shared/branding.ts'
import TemporaryBadge from './TemporaryBadge.tsx'
import { useThemeTransition } from './welcome/themeTransition.ts'
import { groupSessionsByProject } from './projects/projectsLogic.ts'
import PinButton from './PinButton.tsx'
import { groupChatsForSidebar, hasSidebarPins } from '../lib/pins.ts'
import { usePins } from '../hooks/usePins.ts'
import MoveToProjectDialog from './projects/MoveToProjectDialog.tsx'
import UserMenu from './UserMenu.tsx'
import DatabricksMark, { POWERED_BY_URL } from './DatabricksMark.tsx'

// Left navigation, in the order people expect from other chat assistants
// (Jakob's law) and with the two most-used ends of the list where attention is
// highest (serial position): New chat first, then search; the conversation list
// in the middle; the account and Settings last, bottom-left.
//
// Three presentations of the same content:
// - desktop expanded: an in-flow column (or, beside an expanded studio, a
//   floating panel over a scrim);
// - desktop collapsed (or at <=1100 px): a 64 px rail of 44 px icon buttons with
//   tooltips. Hovering or focusing the rail "peeks": the full sidebar floats over
//   the content until the pointer and focus leave it (Esc closes it);
// - mobile (<=760 px): an off-canvas drawer that behaves as a modal dialog while open
//   (focus moves in and is trapped, Esc and the scrim close it, focus returns to
//   the button that opened it) and is inert while closed, so Tab never lands on
//   invisible controls.

const MOBILE_QUERY = '(max-width: 760px)'
const NARROW_QUERY = '(max-width: 1100px)'
const PEEK_CLOSE_MS = 160
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function useMediaQuery(query: string) {
  const get = () => typeof window !== 'undefined' && !!window.matchMedia?.(query).matches
  const [matches, setMatches] = useState(get)
  useEffect(() => {
    const mq = window.matchMedia?.(query)
    if (!mq) return undefined
    const on = () => setMatches(mq.matches)
    on()
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [query])
  return matches
}

// Same rows the list renders (group label + 36 px title rows), so the list
// does not jump when the sessions arrive.
function SidebarSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} aria-busy="true" className="px-1 pt-1 space-y-3 animate-fade-in">
      {[[70, 55, 80], [60, 85, 50, 65]].map((rows, g) => (
        <div key={g}>
          <div className="px-3 pt-1 pb-2">
            <Skeleton className="h-2.5 w-16" rounded="rounded-full" />
          </div>
          {rows.map((w, i) => (
            <div key={i} className="h-9 flex items-center px-3">
              <Skeleton className="h-3" rounded="rounded-full" /* data */ style={{ width: `${w}%` }} />
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

function Avatar({ email, name, className = '' }: { email?: string; name?: string | null; className?: string }) {
  return (
    <div
      aria-hidden
      className={`shrink-0 w-8 h-8 rounded-full bg-[var(--accent-soft)] text-[var(--accent-text)] grid place-items-center text-label font-semibold ${className}`}
    >
      {(name || email || '?')[0]!.toUpperCase()}
    </div>
  )
}

function PendingDot() {
  return <span aria-hidden data-testid="user-menu-pending-dot" className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-[var(--danger)] ring-2 ring-[var(--surface)]" />
}

const railBtn =
  'w-11 h-11 grid place-items-center rounded-control text-[var(--muted)] hover:bg-[var(--surface-2)] hover:text-[var(--text)] transition-colors duration-fast'
const iconBtn =
  'shrink-0 grid place-items-center w-8 h-8 rounded-control text-[var(--muted)] hover:bg-[var(--surface-3)] hover:text-[var(--text)] transition-colors duration-fast'
// the "New chat" button: a raised card in the mockup, not the primary action of the screen
const newChatBtn =
  'border border-[var(--border)] bg-[var(--raised)] text-[var(--text)] hover:border-[var(--muted)] shadow-raised transition duration-fast'
const navItem = (active: boolean) =>
  `w-full min-h-10 flex items-center gap-2.5 rounded-control px-3 text-label font-medium transition-colors duration-fast ${
    active ? 'bg-[var(--raised)] text-[var(--text)] shadow-[inset_0_0_0_1px_var(--border)]' : 'text-[var(--muted)] hover:bg-[var(--surface-3)] hover:text-[var(--text)]'
  }`

// A chat row as the sidebar reads it.
interface SidebarSession {
  id: number
  title: string
  created_at: string
  updated_at?: string
  owner_email?: string
  ephemeral?: boolean
  project_id?: number | null
}

interface SidebarProject {
  id: number
  name?: string | null
  role?: string | null
}

type Translate = (key: string, vars?: Record<string, unknown>) => string

interface SidebarProps {
  open: boolean
  email?: string
  sessions: SidebarSession[]
  sessionsLoading: boolean
  currentId: number | null
  onNew: () => void
  onSelect: (id: number) => void
  onDelete: (id: number) => void
  deletingId: number | null
  onRename: (id: number, title: string) => void
  onClose?: () => void
  onOpenHistory: () => void
  onOpenProject?: (id: number) => void
  onOpenCosts?: () => void
  costsActive: boolean
  onOpenObservability?: () => void
  observabilityActive?: boolean
  /** pending agent-approval requests (admins; null = no badge) */
  observabilityPending?: number | null
  /** the Agents tab: always there */
  onOpenAgents?: () => void
  agentsActive?: boolean
  /** "Meus agendamentos" (#/schedules): always there; the page says by itself when the feature is off (D63) */
  onOpenSchedules?: () => void
  schedulesActive?: boolean
  /** scheduled agents (W4-4, #/agents/schedules): Shell passes the opener only while the server says the feature is on */
  onOpenAgentSchedules?: () => void
  agentSchedulesActive?: boolean
  /** chats of scheduled runs the user has not opened: they carry a dot */
  unreadSessionIds?: ReadonlySet<string>
  /** chats whose turn ended while the user was elsewhere (bg-turns): the same dot, red when the turn did not finish */
  turnUnread?: ReadonlyMap<string, 'succeeded' | 'failed'>
  /** the bell's completion rows (finished turns and scheduled runs not opened yet), each linking to its chat */
  activity?: ActivityItem[]
  projects?: SidebarProject[]
  onOpenProjects?: () => void
  projectsActive: boolean
  /** the Artifacts tab (SH3): every deck, spreadsheet, document and image of the caller */
  onOpenArtifacts?: () => void
  artifactsActive?: boolean
  onNewChatInProject?: (id: number) => void
  onProjectsChanged?: () => void | Promise<void>
  onOpenSettings?: () => void
  /** admins only (Shell passes it just for them): opens the admin tab, where the OAuth connection card lives */
  onOpenOauthAdmin?: () => void
  /** the account menu: the chosen theme ('system' | 'light' | 'dark') and the interface language, with their setters */
  theme?: string
  onSetTheme?: (theme: string) => void
  uiLang?: string
  onSetUiLang?: (lang: string) => void
  collapsed: boolean
  onToggleCollapse: () => void
  overlay: boolean
  /** this month's spend at list price (GET /api/usage/summary); null hides the card */
  monthSpend?: MonthSpend | null
  /** the month line opens the cost dialog (the whole breakdown lives there; the sidebar keeps its one line) */
  onOpenSpend?: () => void
  /** first name derived from the e-mail (same rule as Welcome); null shows the e-mail */
  displayName?: string | null
  /** SH8: the chats other people shared with the caller, live and snapshot (GET /api/shares?direction=in), apart from her own chats */
  received?: ReceivedChat[]
  /** a received chat: a live one opens as a chat, a snapshot as the frozen copy */
  onOpenReceived?: (r: ReceivedChat) => void
  /** the share the open screen shows, to mark its row */
  activeShareToken?: string | null
}

export interface ReceivedChat {
  token: string
  mode: 'snapshot' | 'live'
  title: string
  owner: string
  sessionId?: string | null
}

export default function Sidebar({
  open,
  email,
  sessions,
  sessionsLoading,
  currentId,
  onNew,
  onSelect,
  onDelete,
  deletingId,
  onRename,
  onClose,
  onOpenHistory,
  onOpenProject,
  onOpenCosts,
  costsActive,
  onOpenObservability,
  observabilityActive = false,
  observabilityPending = null,
  onOpenAgents,
  agentsActive = false,
  onOpenSchedules,
  schedulesActive = false,
  onOpenAgentSchedules,
  agentSchedulesActive = false,
  unreadSessionIds,
  turnUnread,
  activity,
  projects = [],
  onOpenProjects,
  projectsActive,
  onOpenArtifacts,
  artifactsActive = false,
  onNewChatInProject,
  onProjectsChanged,
  onOpenSettings,
  onOpenOauthAdmin,
  theme = 'system',
  onSetTheme,
  uiLang = 'auto',
  onSetUiLang,
  collapsed,
  onToggleCollapse,
  overlay,
  monthSpend = null,
  onOpenSpend,
  displayName = null,
  received = [],
  onOpenReceived,
  activeShareToken = null,
}: SidebarProps) {
  // useI18n() comes from i18n.jsx (untyped JS), which infers a one-argument `t`
  const { t, locale } = useI18n() as { t: Translate; locale: string }
  const obsBadge = pendingBadge(observabilityPending)
  // admins only (onOpenObservability is theirs): a dot on the account button while approvals wait, so the menu closed still says so
  const showPendingDot = Boolean(onOpenObservability && obsBadge)
  const pendingLabel = showPendingDot ? t('obs.pending.aria', { n: observabilityPending ?? 0 }) : ''
  const { branding, resolvedTheme } = useBranding()
  const hasSidebarLogo = Boolean(pickBrandLogo(branding, 'sidebar', resolvedTheme))
  // empty label (the default): the localized AI word next to a brand logo, else the app name
  const brandLabel = brandSidebarLabel(branding, hasSidebarLogo, t('branding.aiWord'))
  const showCustomBrandText = branding.enabled && (!branding.hideSidebarTitle || !hasSidebarLogo) && Boolean(brandLabel)
  const creditText = branding.enabled && branding.poweredByText ? branding.poweredByText : t('sidebar.poweredBy')
  const showDefaultPrismText = !branding.enabled || (!brandLabel && !hasSidebarLogo)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  const [moving, setMoving] = useState<SidebarSession | null>(null)
  // feedback 13: project groups folded to their title (per browser); feedback 4: regroup by day when midnight passes
  const [foldedProjects, setFoldedProjects] = useState(() => loadCollapsed(typeof localStorage === 'undefined' ? null : localStorage))
  const [, setDayTick] = useState(0)
  useEffect(() => {
    const h = setTimeout(() => setDayTick((n) => n + 1), msUntilMidnight())
    return () => clearTimeout(h)
  })
  // a chat that gets opened (a click, a link, the bell) inside a folded project unfolds that project, once per opened chat: folding it again afterwards sticks
  const unfoldedFor = useRef<string | null>(null)
  useEffect(() => {
    if (currentId == null) {
      unfoldedFor.current = null
      return
    }
    const open = sessions.find((x) => String(x.id) === String(currentId))
    if (!open || unfoldedFor.current === String(currentId)) return
    unfoldedFor.current = String(currentId)
    const pid = open.project_id
    if (pid == null || !foldedProjects.has(String(pid))) return
    setFoldedProjects((prev) => {
      const next = toggleCollapsed(prev, pid)
      saveCollapsed(typeof localStorage === 'undefined' ? null : localStorage, next)
      return next
    })
  }, [currentId, sessions, foldedProjects])
  const toggleProject = (id: string | number) =>
    setFoldedProjects((prev) => {
      const next = toggleCollapsed(prev, id)
      saveCollapsed(typeof localStorage === 'undefined' ? null : localStorage, next)
      return next
    })
  const [peek, setPeek] = useState(false)
  const isMobile = useMediaQuery(MOBILE_QUERY)
  const isNarrow = useMediaQuery(NARROW_QUERY)
  // desktop rail: the saved preference, or a window too narrow to dock 256 px
  const railMode = !isMobile && (collapsed || isNarrow)
  const drawerRef = useRef<HTMLDivElement>(null)
  const railRef = useRef<HTMLElement>(null)
  const expandRef = useRef<HTMLButtonElement>(null)
  const newChatRef = useRef<HTMLButtonElement>(null)
  const peekTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Esc hands focus to the rail's button; that focus must not reopen the peek it just closed
  const skipFocusPeek = useRef(false)
  // App passes inline arrows; keep the latest without re-running the effects
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useThemeTransition()
  const [userMenuOpen, setUserMenuOpen] = useState(false)

  const drawerModal = isMobile && open
  const peeking = railMode && peek

  // peek: open on pointer or focus over the rail or the floating panel, close a
  // moment after both lose it (the delay bridges the gap between them)
  const keepPeek = () => {
    if (peekTimer.current) clearTimeout(peekTimer.current)
    peekTimer.current = null
    if (railMode) setPeek(true)
  }
  const focusPeek = () => {
    if (skipFocusPeek.current) {
      skipFocusPeek.current = false
      return
    }
    keepPeek()
  }
  const leavePeek = () => {
    if (peekTimer.current) clearTimeout(peekTimer.current)
    peekTimer.current = setTimeout(() => setPeek(false), PEEK_CLOSE_MS)
  }
  const leaveOnBlur = (e: React.FocusEvent) => {
    const next = e.relatedTarget as Node | null
    if (next && (drawerRef.current?.contains(next) || railRef.current?.contains(next))) return
    leavePeek()
  }
  useEffect(() => () => void (peekTimer.current && clearTimeout(peekTimer.current)), [])
  useEffect(() => {
    if (!railMode) setPeek(false)
  }, [railMode])
  // Esc closes the peek and hands focus back to the rail
  useEffect(() => {
    if (!peeking) return undefined
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setPeek(false)
      if (drawerRef.current?.contains(document.activeElement)) {
        skipFocusPeek.current = true
        expandRef.current?.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [peeking])
  // a navigation made from the floating panel puts it away
  const go =
    <A extends unknown[]>(fn?: (...a: A) => void) =>
    (...a: A) => {
      setPeek(false)
      fn?.(...a)
    }
  // a rail made by the window width (not the saved preference) cannot be docked: its expand button peeks instead
  const expand = () => (collapsed && !isNarrow ? onToggleCollapse() : setPeek(true))

  // closed mobile drawer: off-screen, so take it out of the tab order and the
  // accessibility tree. (The desktop panel parked behind the rail does the same
  // with `invisible`, not `inert`: a page-wide [inert] is the signal of a modal.)
  useEffect(() => {
    const el = drawerRef.current
    if (el) el.inert = isMobile && !open
  }, [isMobile, open])

  // open mobile drawer: move focus in, trap Tab, close on Escape, give focus
  // back to whatever opened it (the header's menu button)
  useEffect(() => {
    if (!drawerModal) return undefined
    const el = drawerRef.current
    if (!el) return undefined
    const opener = document.activeElement
    const focusables = () => [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((n) => n.getClientRects().length > 0)
    ;(newChatRef.current || focusables()[0] || el).focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        closeRef.current?.()
        return
      }
      if (e.key !== 'Tab') return
      const list = focusables()
      if (!list.length) return
      const first = list[0]!
      const last = list[list.length - 1]!
      if (!el.contains(document.activeElement)) {
        e.preventDefault()
        first.focus()
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [drawerModal])

  // project chats sit under their project (Common Region); the rest keep the time groups
  // F1: pinned chats and projects lead the list in their own group and leave their date / project group (never shown twice)
  const { pins } = usePins()
  const pinGroup = groupChatsForSidebar(sessions, projects, pins)
  const { groups: projectGroups, personal } = groupSessionsByProject(pinGroup.rest, projects)
  const groups: { key: string; items: SidebarSession[] }[] = []
  let lastGroup = null
  for (const sNode of personal) {
    const g = timeGroupKey(sNode.updated_at || sNode.created_at)
    if (g !== lastGroup) {
      groups.push({ key: g, items: [] })
      lastGroup = g
    }
    groups[groups.length - 1]!.items.push(sNode)
  }

  const startEdit = (sNode: SidebarSession) => {
    setEditingId(sNode.id)
    setDraft(sNode.title)
  }
  const commitEdit = () => {
    if (editingId && draft.trim()) onRename(editingId, draft.trim())
    setEditingId(null)
  }

  const monthName = new Intl.DateTimeFormat(locale, { month: 'long' }).format(new Date())

  const renderRow = (sNode: SidebarSession) => {
    // a temporary chat can never join a project: no project actions on it (server: 400 ephemeral_in_project)
    // a teammate's chat in a shared project: readable here, but only its author renames or deletes it
    const foreign = !!sNode.owner_email && String(sNode.owner_email).toLowerCase() !== String(email || '').toLowerCase()
    const movable = !foreign && !sNode.ephemeral && sNode.project_id == null && projects.length > 0
    const active = sNode.id === currentId
    const isDeleting = sNode.id === deletingId
    return (
      <li
        key={sNode.id}
        className={`group relative flex items-center rounded-control transition-colors duration-fast ${
          active ? 'bg-[var(--raised)] shadow-[inset_0_0_0_1px_var(--border)]' : 'hover:bg-[var(--surface-3)]'
        } ${isDeleting ? 'opacity-50 pointer-events-none' : ''}`}
      >
        {editingId === sNode.id ? (
          <input
            autoFocus
            aria-label={t('sidebar.rename')}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitEdit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitEdit()
              if (e.key === 'Escape') {
                // cancel the edit, not the drawer
                e.stopPropagation()
                setEditingId(null)
              }
            }}
            className="flex-1 min-w-0 bg-transparent text-label px-3 py-2 border-b border-[var(--accent)]"
          />
        ) : (
          // full width for the title; it gives up room on the
          // right only while the row actions are visible
          // (hover, keyboard focus inside the row, touch screens); touch
          // actions are 44px wide, so focus there reserves 4 x 44 / 3 x 44
          <button
            type="button"
            onClick={() => go(onSelect)(sNode.id)}
            aria-current={active ? 'page' : undefined}
            className={`flex-1 min-w-0 min-h-9 text-left text-label py-2 pl-3 truncate rounded-control ${
              active ? 'text-[var(--text)]' : 'text-[var(--muted)] group-hover:text-[var(--text)]'
            } ${
              isDeleting ? 'pr-9' : `pr-3 ${foreign ? '' : movable ? 'group-hover:pr-32 group-focus-within:pr-32' : 'group-hover:pr-24 group-focus-within:pr-24'} ${foreign ? '' : movable ? `${active ? '[@media(hover:none)]:pr-48 ' : ''}[@media(hover:none)]:group-focus-within:pr-48` : `${active ? '[@media(hover:none)]:pr-36 ' : ''}[@media(hover:none)]:group-focus-within:pr-36`}`
            }`}
            title={sNode.title}
          >
            {sNode.ephemeral ? (
              <span className="flex items-center gap-2 min-w-0">
                <span className="truncate">{sNode.title}</span>
                <TemporaryBadge />
              </span>
            ) : foreign ? (
              <span className="block min-w-0">
                <span className="block truncate">{sNode.title}</span>
                <span data-chat-author className="block truncate text-caption text-[var(--muted)]">
                  {t('projects.chats.by', { name: sNode.owner_email })}
                </span>
              </span>
            ) : unreadSessionIds?.has(String(sNode.id)) || turnUnread?.has(String(sNode.id)) ? (
              <span className="flex items-center gap-2 min-w-0">
                <span className="truncate">{sNode.title}</span>
                {turnUnread?.get(String(sNode.id)) === 'failed' ? (
                  // a failed turn is told even when a scheduled run marks the same chat: the failure is what the user has to act on
                  <span data-testid="chat-unread-dot" data-failed="" role="img" aria-label={t('turn.bgFailed')} className="w-2 h-2 shrink-0 rounded-full bg-[var(--danger)]" />
                ) : (
                  <span data-testid="chat-unread-dot" role="img" aria-label={turnUnread?.has(String(sNode.id)) && !unreadSessionIds?.has(String(sNode.id)) ? t('turn.bgReady') : t('schedules.unread')} className="w-2 h-2 shrink-0 rounded-full bg-[var(--accent)]" />
                )}
              </span>
            ) : (
              sNode.title
            )}
          </button>
        )}
        {editingId !== sNode.id && !foreign && (
          <div
            className={`absolute right-1 top-1/2 -translate-y-1/2 items-center ${
              // touch screens have no hover: the open chat's row
              // keeps its actions visible (History shows them on
              // every row), the others stay clean
              isDeleting ? 'flex' : `hidden group-hover:flex group-focus-within:flex ${active ? '[@media(hover:none)]:flex' : ''}`
            }`}
          >
            {isDeleting ? (
              <span className="p-1.5" role="status" aria-label={t('sidebar.deleting')} title={t('sidebar.deleting')}>
                <span className="block w-3.5 h-3.5 rounded-full border-2 border-[var(--accent)] border-t-transparent animate-spin" />
              </span>
            ) : (
              <>
                <PinButton kind="chat" id={sNode.id} title={sNode.title} className="[@media(hover:hover)]:w-7 [@media(hover:hover)]:h-7 [@media(hover:none)]:w-11 [@media(hover:none)]:h-11" />
                {movable && (
                  <button
                    type="button"
                    onClick={() => setMoving(sNode)}
                    className={`${iconBtn} [@media(hover:hover)]:w-7 [@media(hover:hover)]:h-7 [@media(hover:none)]:w-11 [@media(hover:none)]:h-11`}
                    aria-label={t('projects.move.chat', { title: sNode.title })}
                    title={t('projects.move.short')}
                  >
                    <Icon.Folder size={14} />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => startEdit(sNode)}
                  className={`${iconBtn} [@media(hover:hover)]:w-7 [@media(hover:hover)]:h-7 [@media(hover:none)]:w-11 [@media(hover:none)]:h-11`}
                  aria-label={t('sidebar.renameChat', { title: sNode.title })}
                  title={t('sidebar.rename')}
                >
                  <Icon.Pencil size={14} />
                </button>
                <button
                  type="button"
                  onClick={() => onDelete(sNode.id)}
                  className={`${iconBtn} hover:text-[var(--danger)] [@media(hover:hover)]:w-7 [@media(hover:hover)]:h-7 [@media(hover:none)]:w-11 [@media(hover:none)]:h-11`}
                  aria-label={t('sidebar.deleteChat', { title: sNode.title })}
                  title={t('common.delete')}
                >
                  <Icon.Trash size={14} />
                </button>
              </>
            )}
          </div>
        )}
      </li>
    )
  }

  const spendFigure = monthSpend && (
    <strong className={`text-label font-semibold tabular-nums ${monthSpend.stale ? 'text-[var(--muted)]' : 'text-[var(--text)]'}`}>
      {monthSpend.estimated ? '≈' : ''}
      {fmtMonthTotal(monthSpend.amountUsd, monthSpend.buckets)}
    </strong>
  )
  const spendCard = monthSpend && (
    <div data-testid="sidebar-spend" className="relative rounded-card px-3 py-2" title={t('sidebar.spendNote')}>
      <div className="flex items-baseline justify-between gap-2 text-caption text-[var(--muted)]">
        <span className="truncate">{t('sidebar.spendMonth', { month: monthName })}</span>
        {monthSpend.loading ? <Skeleton className="h-3 w-12" rounded="rounded-full" /> : monthSpend.error && !monthSpend.stale ? null : spendFigure}
      </div>
      {monthSpend.error && !monthSpend.loading ? (
        // a failed load keeps the card: the last figure (muted, stale) and a way to try again
        <div role="status" className="mt-0.5 flex items-center justify-between gap-2 text-caption text-[var(--muted)]">
          <span>{t(monthSpend.stale ? 'sidebar.spendStale' : 'sidebar.spendError')}</span>
          <button
            type="button"
            onClick={monthSpend.retry}
            className="shrink-0 min-h-6 rounded-badge font-medium text-[var(--accent-text)] underline underline-offset-2 hover:opacity-80 [@media(pointer:coarse)]:min-h-11"
          >
            {t('sidebar.spendRetry')}
          </button>
        </div>
      ) : (
        <div className="mt-0.5 text-caption text-[var(--faint)]">{t('sidebar.spendNote')}</div>
      )}
      {onOpenSpend && !monthSpend.loading && !monthSpend.error && (
        // the whole card is the target; it adds nothing to the layout. The breakdown lives in the dialog it opens
        <button
          type="button"
          onClick={onOpenSpend}
          aria-haspopup="dialog"
          aria-label={`${t('sidebar.spendMonth', { month: monthName })} ${monthSpend.estimated ? '≈' : ''}${fmtMonthTotal(monthSpend.amountUsd, monthSpend.buckets)}`}
          className="absolute inset-0 rounded-card"
        />
      )}
    </div>
  )

  return (
    <>
      {/* collapsed desktop rail — mobile always shows the full drawer below,
          regardless of this preference, so it's gated with plain conditional
          rendering (not a responsive class). Pointer or focus on it peeks the
          full sidebar over the content. */}
      {railMode && (
        <aside
          ref={railRef}
          aria-label={t('sidebar.drawerLabel')}
          onMouseEnter={keepPeek}
          onMouseLeave={leavePeek}
          onFocus={focusPeek}
          onBlur={leaveOnBlur}
          className="flex z-drawer h-full w-16 shrink-0 flex-col items-center bg-[var(--bg)] border-r border-[var(--border-soft)] py-3 gap-1"
        >
          <button
            ref={expandRef}
            type="button"
            onClick={expand}
            className={railBtn}
            aria-label={t('sidebar.expand')}
            title={t('sidebar.expand')}
            aria-expanded={peeking}
            aria-controls="app-sidebar"
          >
            <Logo size={22} variant="mark" />
          </button>
          <button
            type="button"
            onClick={onNew}
            data-tour="new-chat"
            className={`mt-2 w-11 h-11 grid place-items-center rounded-cta ${newChatBtn}`}
            aria-label={t('sidebar.newChat')}
            title={t('sidebar.newChat')}
          >
            <Icon.Plus size={18} />
          </button>
          <button type="button" onClick={onOpenHistory} className={railBtn} aria-label={t('sidebar.search')} title={t('sidebar.search')}>
            <Icon.Search size={18} />
          </button>
          {onOpenProjects && (
            <button
              type="button"
              onClick={onOpenProjects}
              data-tour="projects"
              className={railBtn}
              aria-label={t('projects.nav')}
              title={t('projects.nav')}
              aria-current={projectsActive ? 'page' : undefined}
            >
              <Icon.Folder size={18} />
            </button>
          )}
          {onOpenArtifacts && (
            <button
              type="button"
              onClick={onOpenArtifacts}
              data-tour="artifacts"
              className={railBtn}
              aria-label={t('artifacts.nav')}
              title={t('artifacts.nav')}
              aria-current={artifactsActive ? 'page' : undefined}
            >
              <Icon.Layers size={18} />
            </button>
          )}
          {onOpenAgents && (
            <button
              type="button"
              onClick={onOpenAgents}
              className={railBtn}
              aria-label={t('agentsHub.nav')}
              title={t('agentsHub.nav')}
              aria-current={agentsActive ? 'page' : undefined}
            >
              <Icon.Bot size={18} />
            </button>
          )}
          {onOpenSchedules && (
            <button
              type="button"
              onClick={onOpenSchedules}
              className={railBtn}
              aria-label={t('schedules.nav')}
              title={t('schedules.nav')}
              aria-current={schedulesActive ? 'page' : undefined}
            >
              <Icon.Clock size={18} />
            </button>
          )}
          {onOpenAgentSchedules && (
            <button
              type="button"
              onClick={onOpenAgentSchedules}
              className={railBtn}
              aria-label={t('agentsHub.schedulesNav')}
              title={t('agentsHub.schedulesNav')}
              aria-current={agentSchedulesActive ? 'page' : undefined}
            >
              <Icon.Bot size={18} />
            </button>
          )}
          <div className="flex-1" />
          <button
            type="button"
            data-user-menu-rail
            onClick={() => {
              // the menu lives in the full sidebar: open the peek panel and the menu in it
              keepPeek()
              setUserMenuOpen(true)
            }}
            data-tour="account"
            className={railBtn}
            aria-haspopup="menu"
            aria-expanded={userMenuOpen}
            aria-label={`${t('sidebar.account', { email: email || '' })}${pendingLabel ? `. ${pendingLabel}` : ''}`}
            title={email}
          >
            <span className="relative inline-grid">
              <Avatar email={email} name={displayName} />
              {showPendingDot && <PendingDot />}
            </span>
          </button>
          {/* the credit as the Databricks symbol: same link, words and visibility as the expanded credit */}
          {!(branding.enabled && branding.hidePoweredBy) && (
            <a
              href={POWERED_BY_URL}
              target="_blank"
              rel="noreferrer"
              data-testid="sidebar-powered-by"
              aria-label={creditText}
              title={creditText}
              className="w-11 h-11 grid place-items-center rounded-md text-[var(--faint)] hover:opacity-80 transition-opacity duration-fast"
            >
              <DatabricksMark theme={resolvedTheme} />
            </a>
          )}
        </aside>
      )}

      {open && (
        // above the app header (z-dropdown): before, the header painted over the
        // drawer and hid its brand row and close button on phones
        <div aria-hidden className="fixed inset-0 z-modal bg-scrim min-[761px]:hidden animate-fade-in" onClick={onClose} />
      )}
      {/* overlay mode (expanded Studio on desktop): the drawer floats OVER the
          narrow chat column instead of squeezing it; clicking the scrim tucks
          it back into the rail */}
      {overlay && !railMode && (
        <div aria-hidden className="hidden min-[761px]:block fixed inset-0 z-dropdown bg-black/30" onClick={onToggleCollapse} />
      )}
      {/* a div with an explicit role: it is a landmark (complementary) in the
          layout and a modal dialog while the mobile drawer is open, and
          <aside> does not allow the dialog role. On desktop with a rail it is
          the peek panel: parked off-screen (and inert) until the rail is
          hovered or focused. Parked also means pointer-transparent: `invisible` only
          lands when its transition ends, and until then the panel sliding out would
          still own the pointer (hover stuck on it, no pointer-enter for the rail
          under it), so a pointer arriving just after an unpin never opened the peek
          or lost it. */}
      <div
        ref={drawerRef}
        id="app-sidebar"
        aria-label={t('sidebar.drawerLabel')}
        role={drawerModal ? 'dialog' : 'complementary'}
        aria-modal={drawerModal ? 'true' : undefined}
        onMouseEnter={railMode ? keepPeek : undefined}
        onMouseLeave={railMode ? leavePeek : undefined}
        onFocus={railMode ? focusPeek : undefined}
        onBlur={railMode ? leaveOnBlur : undefined}
        className={`fixed z-modal h-full w-64 shrink-0 flex flex-col bg-[var(--bg)] border-r border-[var(--border-soft)] transition-[transform,visibility] duration-base ease-standard motion-reduce:transition-none ${
          overlay || railMode ? 'min-[761px]:shadow-modal' : 'min-[761px]:z-drawer min-[761px]:static'
        } ${drawerModal ? 'shadow-modal' : ''} ${open ? 'translate-x-0' : '-translate-x-full'} ${
          !railMode ? 'min-[761px]:translate-x-0' : peek ? 'min-[761px]:translate-x-0' : 'min-[761px]:-translate-x-full min-[761px]:shadow-none min-[761px]:invisible min-[761px]:pointer-events-none'
        }`}
      >
        {/* brand — clicking the logo/name goes home (starts a new chat) */}
        <div className="flex items-center gap-2 pl-3 pr-2 pt-3 pb-2">
          <button
            type="button"
            onClick={go(onNew)}
            className="flex items-center gap-2.5 p-1 rounded-control hover:bg-[var(--surface-3)] transition-colors duration-fast min-w-0"
            title={t('sidebar.home')}
          >
            {hasSidebarLogo ? (
              <Logo size={26} variant="sidebar" />
            ) : (
              <span className="grid place-items-center w-8 h-8 shrink-0 rounded-control border border-[var(--border)] bg-[var(--raised)] text-[var(--text)]">
                <Logo size={22} variant="mark" />
              </span>
            )}
            {showCustomBrandText && (
              <span className="font-brand-heading font-semibold tracking-tight text-body truncate">{brandLabel}</span>
            )}
            {showDefaultPrismText && <span className="font-semibold tracking-tight text-body leading-none">AI Prism</span>}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="ml-auto min-[761px]:hidden w-11 h-11 grid place-items-center rounded-control text-[var(--muted)] hover:bg-[var(--surface-3)] hover:text-[var(--text)]"
            aria-label={t('sidebar.close')}
            title={t('sidebar.close')}
          >
            <Icon.Close size={18} />
          </button>
          {/* the one pin toggle, in the docked sidebar and in the auto-hide peek alike: pressed = docked.
              Not offered when the window width forces the rail (nothing to dock). */}
          {!isNarrow && (
            <button
              type="button"
              onClick={onToggleCollapse}
              aria-pressed={!collapsed}
              className={`ml-auto hidden min-[761px]:grid ${iconBtn} ${collapsed ? '' : 'bg-[var(--accent-soft)] !text-[var(--accent-text)]'}`}
              aria-label={t('sidebar.pin')}
              title={t('sidebar.pin')}
            >
              <Icon.PanelLeft size={16} />
            </button>
          )}
        </div>

        {/* first: new chat, then search */}
        <div className="px-3 pb-1 space-y-1">
          <button
            ref={newChatRef}
            type="button"
            onClick={go(onNew)}
            data-tour="new-chat"
            className={`w-full min-h-11 flex items-center gap-2 rounded-cta px-3 font-medium text-label ${newChatBtn}`}
          >
            <Icon.Plus size={18} /> {t('sidebar.newChat')}
          </button>
          <button
            type="button"
            onClick={go(onOpenHistory)}
            className="w-full min-h-10 flex items-center gap-2.5 rounded-control px-3 text-label text-[var(--faint)] hover:bg-[var(--surface-3)] hover:text-[var(--text)] transition-colors duration-fast"
          >
            <Icon.Search size={17} /> {t('sidebar.search')}
          </button>
          <div className="pt-1 space-y-px">
            {onOpenProjects && (
              <button type="button" onClick={go(onOpenProjects)} data-tour="projects" aria-current={projectsActive ? 'page' : undefined} className={navItem(projectsActive)}>
                <Icon.Folder size={17} /> {t('projects.nav')}
              </button>
            )}
            {onOpenArtifacts && (
              <button type="button" onClick={go(onOpenArtifacts)} data-tour="artifacts" aria-current={artifactsActive ? 'page' : undefined} className={navItem(artifactsActive)}>
                <Icon.Layers size={17} /> {t('artifacts.nav')}
              </button>
            )}
            {onOpenAgents && (
              <button type="button" onClick={go(onOpenAgents)} aria-current={agentsActive ? 'page' : undefined} className={navItem(agentsActive)}>
                <Icon.Bot size={17} /> {t('agentsHub.nav')}
              </button>
            )}
            {onOpenSchedules && (
              <button type="button" onClick={go(onOpenSchedules)} aria-current={schedulesActive ? 'page' : undefined} className={navItem(schedulesActive)}>
                <Icon.Clock size={17} /> {t('schedules.nav')}
                {unreadSessionIds && unreadSessionIds.size > 0 && <span data-testid="nav-unread-dot" role="img" aria-label={t('schedules.unread')} className="ml-auto w-2 h-2 rounded-full bg-[var(--accent)]" />}
              </button>
            )}
            {onOpenAgentSchedules && (
              <button type="button" onClick={go(onOpenAgentSchedules)} aria-current={agentSchedulesActive ? 'page' : undefined} className={navItem(agentSchedulesActive)}>
                <Icon.Bot size={17} /> {t('agentsHub.schedulesNav')}
              </button>
            )}
          </div>
        </div>

        {/* middle: the conversations */}
        <nav aria-label={t('sidebar.navLabel')} className="flex-1 overflow-y-auto px-2 pb-2 space-y-3">
          {sessionsLoading ? (
            <SidebarSkeleton label={t('sidebar.loading')} />
          ) : sessions.length === 0 ? (
            <div className="mx-1 mt-2 rounded-card border border-dashed border-[var(--border)] px-4 py-5 text-center">
              <p className="text-body font-medium text-[var(--text)]">{t('sidebar.empty')}</p>
              <p className="mt-1 text-label text-[var(--muted)]">{t('sidebar.emptyHint')}</p>
              <button
                type="button"
                onClick={go(onNew)}
                className="mt-3 inline-flex min-h-9 items-center gap-1.5 rounded-control px-3 text-label font-semibold text-[var(--accent-text)] hover:bg-[var(--accent-soft)] transition-colors duration-fast"
              >
                <Icon.Plus size={14} /> {t('sidebar.startFirst')}
              </button>
            </div>
          ) : null}
          {!sessionsLoading && hasSidebarPins(pinGroup) && (
            <section aria-labelledby="sg-pinned" data-testid="sidebar-pinned">
              <h2 id="sg-pinned" className="px-3 pt-1 pb-1 text-caption font-medium text-[var(--faint)]">
                {t('pins.group')}
              </h2>
              <ul>
                {pinGroup.pinnedProjects.map((p) => {
                  const pname = p.name || t('projects.unnamed')
                  return (
                    <li key={`p${p.id}`} data-testid="sidebar-pinned-project" className="group relative flex items-center rounded-control hover:bg-[var(--surface-3)] transition-colors duration-fast">
                      <button type="button" onClick={go(() => onOpenProject?.(p.id))} title={pname} className="flex-1 min-w-0 min-h-9 flex items-center gap-2 text-left text-label py-2 pl-3 pr-12 text-[var(--muted)] group-hover:text-[var(--text)]">
                        <span aria-hidden className={`shrink-0 w-2 h-2 rounded-sm ${projectDotClass(p.id)}`} />
                        <span className="truncate">{pname}</span>
                      </button>
                      <div className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center">
                        <PinButton kind="project" id={p.id} title={pname} />
                      </div>
                    </li>
                  )
                })}
                {pinGroup.pinnedChats.map(renderRow)}
              </ul>
            </section>
          )}
          {!sessionsLoading &&
            projectGroups.map((pg) => {
              const hid = `pg-${pg.project.id}`
              const pname = pg.project.name || t('projects.unnamed')
              const isCollapsed = foldedProjects.has(String(pg.project.id))
              const listId = `pgl-${pg.project.id}`
              return (
                <div key={hid} role="group" aria-labelledby={hid} data-testid="sidebar-project-group">
                  <div className="flex items-center gap-1 pr-1">
                    <button
                      type="button"
                      onClick={() => toggleProject(pg.project.id)}
                      aria-expanded={!isCollapsed}
                      aria-controls={listId}
                      aria-label={t(isCollapsed ? 'sidebar.projectExpand' : 'sidebar.projectCollapse', { name: pname })}
                      data-testid="sidebar-project-toggle"
                      className={`${iconBtn} shrink-0 [@media(hover:none)]:w-11 [@media(hover:none)]:h-11`}
                    >
                      <span aria-hidden className={`inline-flex transition-transform duration-fast ${isCollapsed ? '' : 'rotate-90'}`}>
                        <Icon.ChevronRight size={14} />
                      </span>
                    </button>
                    <h2 id={hid} className="flex-1 min-w-0 pr-3 pt-1 pb-1 text-caption font-medium text-[var(--muted)] flex items-center gap-2">
                      <span aria-hidden data-sidebar-project-dot className={`shrink-0 w-2 h-2 rounded-sm ${projectDotClass(pg.project.id)}`} />
                      <button type="button" onClick={go(() => onOpenProject?.(pg.project.id))} className="truncate text-left hover:text-[var(--text)] min-h-6 max-md:min-h-11 [@media(pointer:coarse)]:min-h-11" title={pname}>
                        {pname}
                      </button>
                    </h2>
                    {pg.project.role && (
                      <button
                        type="button"
                        onClick={go(() => onNewChatInProject?.(pg.project.id))}
                        className={`${iconBtn} [@media(hover:none)]:w-11 [@media(hover:none)]:h-11`}
                        aria-label={t('projects.newChatIn', { name: pname })}
                        title={t('projects.newChat')}
                      >
                        <Icon.Plus size={14} />
                      </button>
                    )}
                  </div>
                  {/* always mounted: aria-controls needs its target while folded; folded it is hidden and holds no rows */}
                  <ul id={listId} hidden={isCollapsed}>
                    {!isCollapsed && pg.items.map(renderRow)}
                  </ul>
                </div>
              )
            })}
          {/* SH8: what other people shared with me, live and snapshot, never mixed with my own chats; above the dated list so it is found without scrolling */}
          {!sessionsLoading && received.length > 0 && (
            <section aria-labelledby="sg-shared" data-testid="sidebar-shared-with-me">
              <h2 id="sg-shared" className="px-3 pt-1 pb-1 text-caption font-medium text-[var(--faint)]">
                {t('sidebar.sharedWithMe')}
              </h2>
              <ul>
                {received.map((r) => {
                  const active = activeShareToken === r.token || (r.mode === 'live' && r.sessionId != null && String(r.sessionId) === String(currentId))
                  return (
                    <li key={r.token}>
                      <button
                        type="button"
                        onClick={go(() => onOpenReceived?.(r))}
                        aria-current={active ? 'page' : undefined}
                        title={r.title}
                        className={`w-full min-h-9 flex items-center gap-2 rounded-control px-3 py-2 text-left text-label transition-colors duration-fast ${active ? 'bg-[var(--raised)] text-[var(--text)] shadow-[inset_0_0_0_1px_var(--border)]' : 'text-[var(--muted)] hover:bg-[var(--surface-3)] hover:text-[var(--text)]'}`}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{r.title}</span>
                          <span className="block truncate text-caption text-[var(--muted)]">{t('sidebar.sharedFrom', { name: r.owner })}</span>
                        </span>
                        <span className="shrink-0 rounded-badge bg-[var(--surface-3)] px-1.5 py-0.5 text-caption font-semibold text-[var(--muted)]">
                          {t(r.mode === 'live' ? 'share.live.chipOpen' : 'share.mode.snapshotShort')}
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
          )}
          {!sessionsLoading &&
            groups.map((grp) => (
              <div key={grp.key} role="group" aria-labelledby={`sg-${grp.key}`}>
                <h2 id={`sg-${grp.key}`} className="px-3 pt-1 pb-1 text-caption font-medium text-[var(--faint)]">
                  {t(grp.key)}
                </h2>
                <ul>
                  {grp.items.map(renderRow)}
                </ul>
              </div>
            ))}
        </nav>

        {/* last: this month's spend, then Settings, the account and the gateway credit */}
        <div className="border-t border-[var(--border-soft)] px-3 pt-2 pb-3 space-y-1">
          {spendCard}
          <div className="relative flex items-center justify-between px-1">
            <span className="text-caption text-[var(--muted)]">{t('notifications.title')}</span>
            <NotificationBell activity={activity} onOpenChat={(id) => go(onSelect)(id as unknown as number)} />
          </div>
          <UserMenu
            menuId="user-menu"
            email={email}
            displayName={displayName}
            theme={theme}
            onSetTheme={(v) => onSetTheme?.(v)}
            uiLang={uiLang}
            onSetUiLang={(v) => onSetUiLang?.(v)}
            onOpenSettings={onOpenSettings}
            onOpenOauthAdmin={onOpenOauthAdmin}
            onOpenCosts={onOpenCosts && go(onOpenCosts)}
            costsActive={costsActive}
            onOpenObservability={onOpenObservability && go(onOpenObservability)}
            observabilityActive={observabilityActive}
            observabilityPending={observabilityPending}
            open={userMenuOpen}
            onOpenChange={setUserMenuOpen}
          >
            {/* the whole row is the trigger: name and e-mail get the full width, never an ellipsis */}
            <button
              type="button"
              data-user-menu-trigger
              data-testid="sidebar-account"
              data-tour="account"
              onClick={() => setUserMenuOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={userMenuOpen}
              aria-controls={userMenuOpen ? 'user-menu' : undefined}
              className="w-full min-h-11 flex items-center gap-2 pl-2 pr-1 py-1 rounded-control text-left hover:bg-[var(--surface-3)] transition-colors duration-fast"
            >
              <span className="relative inline-grid shrink-0">
                <Avatar email={email} name={displayName} />
                {showPendingDot && <PendingDot />}
              </span>
              <div className="min-w-0 flex-1 leading-tight">
                <div data-testid="sidebar-account-name" title={displayName || email} className="text-label font-medium truncate">
                  {displayName || email}
                </div>
                {displayName && (
                  <div data-testid="sidebar-account-email" title={email} className="text-caption text-[var(--muted)] truncate">
                    {email}
                  </div>
                )}
              </div>
              {pendingLabel && <span className="sr-only">{pendingLabel}</span>}
              <span
                aria-hidden
                data-testid="user-menu-chevron"
                data-open={userMenuOpen ? 'true' : 'false'}
                className={`shrink-0 inline-grid -ml-1.5 text-[var(--muted)] transition-transform duration-fast motion-reduce:transition-none ${userMenuOpen ? 'rotate-180' : ''}`}
              >
                <Icon.ChevronDown size={14} />
              </span>
            </button>
          </UserMenu>
          {!(branding.enabled && branding.hidePoweredBy) && (
            <a
              href={POWERED_BY_URL}
              target="_blank"
              rel="noreferrer"
              title={creditText}
              className="flex min-w-0 items-center gap-1 px-2 py-1 text-caption text-[var(--faint)] hover:text-[var(--muted)] transition-colors duration-fast"
            >
              <span aria-hidden className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] shrink-0" />
              <span data-testid="sidebar-powered-by-text" className="min-w-0 truncate">
                {creditText}
              </span>
            </a>
          )}
        </div>
      </div>
      {moving && (
        <MoveToProjectDialog
          session={moving}
          projects={projects}
          onClose={() => setMoving(null)}
          onMoved={async () => {
            await onProjectsChanged?.()
          }}
        />
      )}
    </>
  )
}
