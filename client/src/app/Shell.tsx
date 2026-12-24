import { Component, Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ComponentProps, Dispatch, ReactNode, SetStateAction } from 'react'
import Sidebar from '../components/Sidebar.tsx'
import HistoryPage from '../components/HistoryPage.tsx'
import CostsPage from '../components/costs/CostsPage.tsx'
import ObservabilityPage from '../components/observability/ObservabilityPage.tsx'
import VoiceOverlay from '../components/VoiceOverlay.tsx'
import type { CatalogAgent } from '../lib/agentCatalog.ts'
import AgentsTab from '../components/agentsHub/AgentsTab.tsx'
import AgentsPanel from '../components/agents/AgentsPanel.tsx'
import SchedulesPage from '../components/schedules/SchedulesPage.tsx'
import { useScheduleUnread } from '../lib/useScheduleUnread.ts'
import { useUserEvents } from '../lib/useUserEvents.ts'
import type { UserEvent } from '../lib/userEvents.ts'
import { onCatchUp, onUserEvent } from '../lib/userEvents.ts'
import { activityNotifications, claimToastAtomic, eventNotice } from '../lib/eventNotifications.ts'
import { useAgentsStatus } from '../components/agents/useAgentsStatus.ts'
import ProjectsPage from '../components/projects/ProjectsPage.tsx'
import ProjectDetail from '../components/projects/ProjectDetail.tsx'
import ArtifactsPage from '../components/artifacts/ArtifactsPage.tsx'
import type { ArtifactsPageProps } from '../components/artifacts/ArtifactsPage.tsx'
import MoveToProjectDialog from '../components/projects/MoveToProjectDialog.tsx'
import ShareDialog from '../components/share/ShareDialog.tsx'
import SharedView from '../components/share/SharedView.tsx'
import type { Source as ShareSource } from '../components/share/shareLogic.ts'
import usePendingAgentRequests from '../components/observability/usePendingAgentRequests.ts'
import { useReceivedShares } from '../components/share/useReceivedShares.ts'
import { useIsOverlay } from '../components/studio/StudioChrome.tsx'
import { useProjectsList } from '../components/projects/useProjectsList.ts'
import { mergeProjectChats, useProjectChats } from '../components/projects/useProjectChats.ts'
import { useMonthSpend, type UsageSummary } from '../components/CostMeter.tsx'
import CostDialog from '../components/CostDialog.tsx'
import { getJSON } from '../api.ts'
import { onPinFailure, refreshPins } from '../hooks/usePins.ts'
import { applySidebarScope } from '../lib/sidebarSync.ts'
import { firstNameFromEmail } from '../components/welcome/suggestions.ts'
import ChatView from './ChatView.tsx'
import { useT } from '../lib/i18n.tsx'
import { isChunkLoadError, markStaleChunk } from '../lib/staleChunk.ts'
import { planShare } from './shareChat.ts'
import { closeUnsavedStudios } from './studioClose.ts'
import { createStudioFocusMap } from './studioFocus.ts'
import type { StudioCloseHandle } from './studioClose.ts'
import type { ShareSession } from './shareChat.ts'
import Toasts from './Toasts.tsx'
import type { ToastsState } from './Toasts.tsx'
import type { SessionsState } from './hooks/useSessions.ts'
import type { SettingsState } from './hooks/useSettingsState.ts'
import type { StudiosState } from './hooks/useStudios.ts'
import type { DeckFocusState } from './hooks/useDeckFocus.ts'
import type { TurnActions } from './hooks/useTurnStream.ts'

// The Agent Studio (canvas library included) and its "Create agent" form are their own chunks: nothing of them loads until the route opens.
const AgentStudio = lazy(() => import('../components/agentStudio/AgentStudio.tsx'))
const AgentStudioEntry = lazy(() => import('../components/agentsHub/AgentStudioEntry.tsx'))
// Settings and the three artifact Studios (with the admin tabs, the pptx/xlsx/docx tooling they pull in) are not needed for first paint: each is its own chunk,
// fetched the first time it opens and then kept mounted (they render nothing while closed, so behavior is unchanged). A chunk that no longer exists after a
// deploy raises the app-wide stale-chunk notice (lib/staleChunk.ts, installed in main.tsx).
const SettingsModal = lazy(() => import('../components/SettingsModal.tsx'))
const DeckStudio = lazy(() => import('../components/DeckStudio.tsx'))
const SpreadsheetStudio = lazy(() => import('../components/SpreadsheetStudio.tsx'))
const DocumentStudio = lazy(() => import('../components/DocumentStudio.tsx'))
/** Contains a lazy chunk that failed to load (a tab left open across a deploy): raises the one stale-chunk notice and renders nothing, so the rest of the app
 *  (and any unsaved work in it) stays mounted. Any other error is rethrown to the app-level ErrorBoundary exactly as before. A failed React.lazy stays failed,
 *  so a later reopen renders nothing again instead of crashing; the notice's Reload is the way out. */
class ChunkFailureBoundary extends Component<{ children: ReactNode; onFail?: () => void }, { error: unknown }> {
  state = { error: null as unknown }
  static getDerivedStateFromError(error: unknown) {
    return { error }
  }
  componentDidCatch(error: unknown) {
    if (!isChunkLoadError(error)) return
    markStaleChunk()
    this.props.onFail?.()
  }
  render() {
    const { error } = this.state
    if (error == null) return this.props.children
    if (!isChunkLoadError(error)) throw error
    return null
  }
}
/** Mounts its lazy child from the first time `open` is true (never before, so the chunk is not fetched), and keeps it mounted afterwards.
 *  `onFail` closes the modal/studio when its chunk cannot load, so no hidden open state is left behind. */
function AfterFirstOpen({ open, onFail, children }: { open: boolean; onFail?: () => void; children: ReactNode }) {
  const [seen, setSeen] = useState(open)
  if (open && !seen) setSeen(true)
  return seen ? (
    <ChunkFailureBoundary onFail={onFail}>
      <Suspense fallback={null}>{children}</Suspense>
    </ChunkFailureBoundary>
  ) : null
}
function StudioLoading() {
  const t = useT()
  return (
    <main className="flex-1 min-w-0 grid place-items-center">
      <p role="status" className="text-body text-[var(--muted)]">
        {t('agentsHub.studio.loading')}
      </p>
    </main>
  )
}

// Layout of the app: sidebar, the main view (chat, history or the admin Costs page), the Settings
// dialog, voice mode, the three artifact Studios and the toast stack. State
// comes from the hooks App.tsx wires together; this file only places things.
/** The personal preferences the Settings dialog edits: App builds it from the settings state plus the UI language. */
export type ShellPersonal = Pick<
  SettingsState,
  'theme' | 'setTheme' | 'responseLang' | 'setResponseLang' | 'notify' | 'setNotify' | 'imageModel' | 'setImageModel' | 'imageModels' | 'imageModelDefaultId'
> & { uiLang: string; setUiLang: Dispatch<SetStateAction<string>> }

/**
 * After "Share" the Projects screen opens on the project: once its members form is on screen, scroll to it and
 * put the cursor on its first control (the same target as the page's own "Share project" button). The page loads
 * its data first, so this waits for the form for a few seconds and then gives up quietly.
 */
function useFocusMembers(projectId: string | null, done: () => void) {
  const doneRef = useRef(done)
  doneRef.current = done
  useEffect(() => {
    if (!projectId) return undefined
    let raf = 0
    const until = Date.now() + 5000
    const tick = () => {
      const first = document.querySelector<HTMLElement>('[data-share-first]')
      if (first) {
        const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        first.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' })
        first.focus({ preventScroll: true })
        doneRef.current()
        return
      }
      if (Date.now() > until) return doneRef.current()
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [projectId])
}

interface ShellProps {
  s: SessionsState
  cfg: SettingsState
  turn: TurnActions
  /** chats whose turn ended unseen after the user left them (id → how it ended): a dot on their row */
  turnUnread: ReadonlyMap<string, 'succeeded' | 'failed'>
  studios: StudiosState
  layout: DeckFocusState
  toasts: ToastsState
  voice: { open: boolean; setOpen: Dispatch<SetStateAction<boolean>> }
  personal: ShellPersonal
  onCreateSkill: () => void
  speakText: (text: string, id?: string) => void
}

type StudioFocusMap = ReturnType<typeof createStudioFocusMap<HTMLElement>>

/** Focus hand-off for one studio kind: on open capture the opener and focus the panel; on close restore (see studioFocus.ts). */
function useStudioFocus(kind: 'deck' | 'sheet' | 'doc', open: boolean, focus: StudioFocusMap) {
  // the opener is read in the layout phase: the studio's own passive effects (which may move focus inside the panel) run after it
  const opener = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!open) return
    const active = document.activeElement
    opener.current = active instanceof HTMLElement && active !== document.body ? active : null
  }, [open])
  useEffect(() => {
    if (!open) return
    const panel = () => document.querySelector<HTMLElement>(`[data-studio="${kind}"]`)
    let raf = 0
    let frames = 0
    const take = () => {
      const el = panel()
      if (!el && frames++ < 20) {
        raf = requestAnimationFrame(take) // the panel mounts a frame after the id is set
        return
      }
      if (el && !el.contains(document.activeElement)) el.focus()
    }
    focus.opened(kind, opener.current, () => null)
    take()
    return () => {
      cancelAnimationFrame(raf)
      // the opener is gone: the remaining studio's panel, then the composer, but only when focus was lost (a studio's own
      // overlay restore, or the user's click elsewhere, wins)
      focus.closed(kind, () =>
        document.activeElement && document.activeElement !== document.body
          ? null
          : (document.querySelector<HTMLElement>('[data-studio]') ?? document.querySelector<HTMLElement>('[data-composer] textarea')),
      )
    }
  }, [open, kind, focus])
}

export default function Shell({ s, cfg, turn, turnUnread, studios, layout, toasts, voice, personal, onCreateSkill, speakText }: ShellProps) {
  const closeDrawer = () => layout.setSidebarOpen(false)
  // the caller's projects: the sidebar groups chats by them, the Projects screen manages them
  const projects = useProjectsList()
  // chats other members made in the caller's projects (GET /api/sessions has only the caller's own)
  const projectChats = useProjectChats(projects.projects, s.sessions, !projects.loading && !s.sessionsLoading)
  const sidebarSessions = mergeProjectChats(s.sessions, projectChats)
  // useProjectsList() is still JS: its list is inferred as never[], so the row shape is stated here
  const projectNames = new Map((projects.projects as { id: string | number; name: string }[]).map((p) => [String(p.id), p.name]))
  // a chat moved into a project, or a project created/renamed/deleted: both lists change
  const refreshProjects = () => Promise.all([projects.reload(), s.loadSessions()])
  // scheduled agents (W4-4e): everything below is hidden unless the server says the feature is on (fails closed)
  const agents = useAgentsStatus()
  // the chats of scheduled runs the user has not opened (the dot on their row); opening one clears it
  const scheduleUnread = useScheduleUnread(s.view === 'chat' ? s.currentId : null, s.view)
  const monthSpend = useMonthSpend(s.streaming, s.view === 'chat' && s.currentId ? String(s.currentId) : null)
  // the sidebar's month line opens the cost dialog (the breakdown lives there, with the open chat's when there is one)
  const [spendSummary, setSpendSummary] = useState<UsageSummary | null>(null)
  const openSpend = () => {
    const q = s.view === 'chat' && s.currentId ? `?sessionId=${encodeURIComponent(String(s.currentId))}` : ''
    getJSON<UsageSummary>(`/api/usage/summary${q}`).then(setSpendSummary, () => {})
  }
  const overlay = useIsOverlay() // ≤ 1100 px: the deck panel floats over the chat and gets a scrim

  // Share (Q4-B): put the open chat in a project, then open that project's members
  const [moving, setMoving] = useState<ShareSession | null>(null)
  // the sharing dialog (SH6): a personal chat, or one artifact of a studio
  const [shareTarget, setShareTarget] = useState<ShareSource | null>(null)
  // SH8: bumped when the sharing dialog changed something: the open chat reads its live-share state again, the sidebar its received list
  const [shareVersion, setShareVersion] = useState(0)
  const received = useReceivedShares(shareVersion)
  // admins only: the pending agent requests, for the Observability entry's badge (refreshed on every route change)
  const pendingAgentRequests = usePendingAgentRequests(Boolean(cfg.isAdmin), `${s.view}:${s.navKey}`)
  const [membersFor, setMembersFor] = useState<string | null>(null)
  useFocusMembers(s.view === 'projects' && s.projectId != null && String(s.projectId) === membersFor ? membersFor : null, () => setMembersFor(null))
  const currentRow = sidebarSessions.find((x) => String(x.id) === String(s.currentId)) as (ShareSession & { title?: string | null }) | undefined
  const sharePlan = planShare({ session: currentRow ?? null, projects: projects.projects as unknown[], email: cfg.email })
  // each studio's guarded close (design-guarded-close.md): Share asks the studios that hold unsaved work, by kind, through
  // their own prompts. closeStudios() below never clears a studio that still holds unsaved work behind its back.
  const docClose = useRef<StudioCloseHandle>(null)
  const deckClose = useRef<StudioCloseHandle>(null)
  const sheetClose = useRef<StudioCloseHandle>(null)
  // WCAG 2.4.3: a studio takes keyboard focus when it opens (its panel root is focusable) and gives it back to the control that
  // opened THAT studio when it closes. One effect per studio kind, so a second studio opening or closing while another is
  // open hands focus off too. A guarded close that was cancelled keeps the studio open, so nothing moves.
  const studioFocus = useRef(createStudioFocusMap<HTMLElement>())
  useStudioFocus('deck', !!studios.deckStudioId, studioFocus.current)
  useStudioFocus('sheet', !!studios.spreadsheetStudioId, studioFocus.current)
  useStudioFocus('doc', !!studios.documentStudioId, studioFocus.current)
  const currentIdRef = useRef(s.currentId)
  currentIdRef.current = s.currentId
  const closeStudios = () => {
    if (!deckClose.current?.hasUnsavedWork()) studios.closeDeck()
    if (!sheetClose.current?.hasUnsavedWork()) studios.setSpreadsheetStudioId(null)
    if (!docClose.current?.hasUnsavedWork()) studios.setDocumentStudioId(null)
  }
  const openMembers = (projectId: string) => {
    closeStudios()
    setMembersFor(projectId)
    s.openProjects(projectId)
  }
  const t = useT()
  // a pin the server refused was already put back: say why (the cap, or any other failure)
  const pushPinToast = toasts.pushToast
  useEffect(() => {
    onPinFailure((f) => pushPinToast({ message: t(f === 'limit' ? 'pins.errorLimit' : 'pins.errorGeneric'), tone: 'error' }))
    return () => onPinFailure(null)
  }, [pushPinToast, t])
  // F5: one EventSource per tab (/api/events). A finished run puts its chat on the list and says so; the dots reload in their own hooks
  useUserEvents()
  const sidebarRef = useRef({ reloadProjects: projects.reload, loadSessions: s.loadSessions })
  sidebarRef.current = { reloadProjects: projects.reload, loadSessions: s.loadSessions }
  const eventsRef = useRef({ loadSessions: s.loadSessions, notify: toasts.pushToast, t, openId: s.view === 'chat' && s.currentId != null ? String(s.currentId) : null })
  eventsRef.current = { loadSessions: s.loadSessions, notify: toasts.pushToast, t, openId: s.view === 'chat' && s.currentId != null ? String(s.currentId) : null }
  useEffect(() => {
    const reloadList = () => void eventsRef.current.loadSessions()
    // history never toasts (a reload or a return after hours replays the retained events): those live in the bell, built from the unread lists.
    // A live event for a chat that is not open reloads the lists (the bell row) and says so once, briefly: one toast per browser (claimToast)
    const said = (e: UserEvent, meta: { replay: boolean }) => {
      reloadList()
      const { notify, t: tt, openId } = eventsRef.current
      const n = eventNotice(e, { replay: meta.replay, openId })
      const seq = 'seq' in e ? Number(e.seq) : NaN
      if (!n || !Number.isFinite(seq)) return
      void claimToastAtomic(seq).then((won) => won && notify({ message: tt(n.titleKey), tone: n.status === 'failed' ? 'error' : 'info' }))
    }
    const offs = [
      onUserEvent('schedule_run_finished', said),
      onUserEvent('agent_run_finished', said),
      onUserEvent('turn_finished', said),
      // fb-sidebar: a pin, chat or project changed in another tab or device: read that list again, silently (never a toast). A replayed frame is
      // history: the catch-up below reads the lists once, so it does nothing here
      onUserEvent('sidebar_changed', (e, meta) => {
        if (meta.replay) return
        applySidebarScope(e.scope, { sessions: () => sidebarRef.current.loadSessions(), projects: () => sidebarRef.current.reloadProjects(), pins: refreshPins })
      }),
      onUserEvent('resync', reloadList),
      onCatchUp(reloadList),
      onUserEvent('resync', () => void Promise.allSettled([refreshPins(), sidebarRef.current.reloadProjects()])),
      onCatchUp(() => void Promise.allSettled([refreshPins(), sidebarRef.current.reloadProjects()])),
    ]
    return () => offs.forEach((off) => off())
  }, [])
  const openChatId = s.view === 'chat' && s.currentId != null ? String(s.currentId) : null
  const titleById = new Map(s.sessions.map((x) => [String(x.id), x.title ?? null] as const))
  const activity = activityNotifications({ turnUnread, scheduleIds: scheduleUnread.ids, openId: openChatId, titleOf: (id) => titleById.get(id) ?? null })
  const act = (plan: ReturnType<typeof planShare>) => {
    // a chat already in a project goes to that project's members
    if (plan.kind === 'open-members') return openMembers(plan.projectId)
    // a personal chat is shared as a snapshot (the dialog); "add to a project instead" is the previous flow
    if ((plan.kind === 'choose-project' || plan.kind === 'no-projects') && s.currentId != null) return setShareTarget({ kind: 'chat', sessionId: String(s.currentId) })
  }
  // a studio names its artifact: a chat in a project still goes to its members, a personal chat's artifact opens the sharing dialog
  const share = (target?: ShareSource) => (target && sharePlan.kind !== 'open-members' ? setShareTarget(target) : act(sharePlan))
  const sharePending = false
  // Every studio that holds unsaved edits is closed through its own prompt BEFORE anything moves: Cancel anywhere leaves the
  // chat, the studios and their drafts exactly as they were (nothing is attached, no members screen opens). Clean studios
  // are not touched and stay open under the Move dialog, as before.
  const shareRef = useRef(share)
  shareRef.current = share
  const sharing = useRef(false)
  const startShare = async (target?: ShareSource) => {
    if (sharing.current) return // set before the first await: a second click while a prompt is up does nothing
    sharing.current = true
    const chat = String(s.currentId)
    try {
      if (!(await closeUnsavedStudios({ doc: docClose, deck: deckClose, sheet: sheetClose }))) return
      if (String(currentIdRef.current) !== chat) return // the user went to another chat while the prompt was up: drop the Share
      shareRef.current(target) // the latest render's handler: the state may have moved while the prompt was up
    } finally {
      sharing.current = false
    }
  }
  const onShare = sharePlan.kind === 'unavailable' ? undefined : () => void startShare()
  const shareStudio = (kind: 'deck' | 'spreadsheet' | 'document', id: string | number | null) => (sharePlan.kind === 'unavailable' || !id ? undefined : () => void startShare({ kind: 'artifact', artifact: { kind, id: String(id) } }))
  // Leaving the chat (sidebar, New chat, Home, projects, agents, browser Back) closes its studios. useSessions asks this
  // guard first: every studio holding unsaved work goes through ITS OWN Save / Discard / Cancel prompt, and the navigation
  // happens only on `true`. It shares the `sharing` flag with Share, so the two never put two prompts up at once.
  s.leaveGuardRef.current = async () => {
    if (sharing.current) return false
    sharing.current = true
    const chat = String(currentIdRef.current)
    try {
      if (!(await closeUnsavedStudios({ doc: docClose, deck: deckClose, sheet: sheetClose }))) return false
      return String(currentIdRef.current) === chat // moved elsewhere under the prompt: this navigation is stale
    } finally {
      sharing.current = false
    }
  }
  // The Artifacts tab (SH3): "Open" goes to the artifact's chat, then its studio. Studios close when the chat changes
  // (useStudios, on navKey), so the studio is requested here and opened once the chat is on screen, one tick after that
  // commit (a child's effect runs before App's, which is where the studios are closed).
  // "Use in chat" (Agents tab): the agent whose `@` chip the next chat screen opens with; the composer takes it once and clears it
  const [seedAgent, setSeedAgent] = useState<CatalogAgent | null>(null)
  const [pendingStudio, setPendingStudio] = useState<{ sessionId: string | null; studio: { kind: 'deck' | 'sheet' | 'doc'; id: string }; at: number } | null>(null)
  const openArtifact: ArtifactsPageProps['onOpen'] = async (plan) => {
    closeDrawer()
    // an artifact shared with me opens as the received share
    if ('shareToken' in plan) return s.openShare(plan.shareToken)
    const went = await s.openSession(plan.sessionId)
    if (went && plan.studio) setPendingStudio({ sessionId: plan.sessionId, studio: plan.studio, at: Date.now() })
  }
  useEffect(() => {
    if (!pendingStudio) return
    if (Date.now() - pendingStudio.at > 15000) return setPendingStudio(null) // the chat never came up: drop the request
    if (s.view !== 'chat' || s.loadingSession || String(s.currentId ?? '') !== (pendingStudio.sessionId ?? '')) return
    const { studio } = pendingStudio
    setPendingStudio(null)
    setTimeout(() => {
      if (studio.kind === 'deck') studios.openDeck(studio.id)
      else if (studio.kind === 'sheet') studios.openSpreadsheet(studio.id)
      else studios.openDocument(studio.id)
    }, 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingStudio, s.view, s.loadingSession, s.currentId])
  const routeKey = `${s.view}:${s.currentId ?? ''}:${s.navKey}`
  // the sharing dialog belongs to the screen it was opened on: another chat, tab or share link closes it
  useEffect(() => setShareTarget(null), [routeKey])
  return (
    <div className="flex h-full overflow-hidden [&>main]:bg-[var(--surface)]">
      <Sidebar
        open={layout.sidebarOpen}
        email={cfg.email}
        sessions={sidebarSessions as unknown as ComponentProps<typeof Sidebar>['sessions']} // type-only: the merged rows keep the shape each list gave
        sessionsLoading={s.sessionsLoading}
        currentId={s.currentId as number | null} // type-only cast: Sidebar types ids as numbers, the hook as string | number
        onNew={() => (closeDrawer(), s.newChat())}
        onSelect={(id: string | number) => (closeDrawer(), s.openSession(id))}
        onDelete={s.removeSession}
        deletingId={s.deletingId as number | null}
        onRename={s.renameSession}
        onClose={closeDrawer}
        onOpenHistory={s.openHistory}
        // admins only: the page itself still says "admins only" to anyone else
        onOpenCosts={cfg.isAdmin ? () => (closeDrawer(), s.openCosts()) : undefined}
        costsActive={s.view === 'costs'}
        onOpenObservability={cfg.isAdmin ? () => (closeDrawer(), s.openObservability()) : undefined}
        observabilityActive={s.view === 'observability'}
        observabilityPending={pendingAgentRequests}
        // the Agents tab is always there (the catalog says by itself when the admin turned agents off); the scheduled-agents page only while its feature is on
        onOpenAgents={() => (closeDrawer(), s.openAgents())}
        agentsActive={s.view === 'agents' || s.view === 'agentNew' || s.view === 'agentStudio'}
        onOpenSchedules={() => (closeDrawer(), s.openSchedules())}
        schedulesActive={s.view === 'schedules'}
        onOpenAgentSchedules={agents.enabled ? () => (closeDrawer(), s.openAgentSchedules()) : undefined}
        agentSchedulesActive={s.view === 'agentSchedules' && agents.enabled}
        unreadSessionIds={scheduleUnread.ids}
        turnUnread={turnUnread}
        activity={activity}
        projects={projects.projects as unknown as ComponentProps<typeof Sidebar>['projects']} // type-only: Sidebar types project ids as numbers
        onOpenProjects={() => (closeDrawer(), s.openProjects())}
        projectsActive={s.view === 'projects'}
        onOpenArtifacts={() => (closeDrawer(), s.openArtifacts())}
        artifactsActive={s.view === 'artifacts'}
        onOpenProject={(id: number) => (closeDrawer(), s.openProjects(id as unknown as string))} // type-only: project ids reach the hook as given, never converted
        onNewChatInProject={(id: string | number) => (closeDrawer(), s.newChatInProject(id))}
        onProjectsChanged={refreshProjects as unknown as () => Promise<void>} // type-only: the caller only awaits it
        onOpenSettings={() => (closeDrawer(), cfg.openSettings())}
        onOpenOauthAdmin={cfg.isAdmin ? () => (closeDrawer(), cfg.openSettings('admins')) : undefined}
        theme={String(personal.theme)}
        onSetTheme={(v) => personal.setTheme(v as typeof personal.theme)}
        uiLang={personal.uiLang}
        onSetUiLang={personal.setUiLang}
        collapsed={layout.sidebarCollapsed}
        onToggleCollapse={layout.toggleSidebarCollapse}
        // expanded studio leaves only a narrow chat column — expanding the
        // sidebar there overlays the chat instead of squeezing it further
        overlay={layout.focused}
        monthSpend={monthSpend}
        onOpenSpend={openSpend}
        displayName={firstNameFromEmail(cfg.email)}
        received={received.items.map((r) => ({ token: r.token, mode: r.mode, title: r.title, owner: r.owner, sessionId: r.sessionId }))}
        // a live chat opens as the chat itself; a snapshot as the frozen copy (the share link)
        onOpenReceived={(r) => (closeDrawer(), r.mode === 'live' && r.sessionId ? void s.openSession(r.sessionId) : s.openShare(r.token))}
        activeShareToken={s.view === 'share' ? s.shareToken : null}
      />

      {s.view === 'projects' && s.projectId ? (
        <ProjectDetail
          key={s.projectId}
          projectId={s.projectId}
          email={cfg.email}
          limits={projects.limits}
          archive={cfg.archive}
          onBack={() => s.openProjects()}
          onChanged={refreshProjects}
          onOpenChat={s.openSession}
          onOpenArtifact={openArtifact}
          onNewChat={s.newChatInProject}
          onOpenMenu={() => layout.setSidebarOpen(true)}
        />
      ) : s.view === 'projects' ? (
        <ProjectsPage list={projects} onOpen={s.openProjects} onNewChat={s.newChatInProject} onBack={s.closeHistory} onOpenMenu={() => layout.setSidebarOpen(true)} />
      ) : s.view === 'artifacts' ? (
        <ArtifactsPage
          email={cfg.email}
          projectNames={projectNames}
          onOpen={openArtifact}
          onNewChat={() => void s.newChat()}
          onBack={s.closeHistory}
          onOpenMenu={() => layout.setSidebarOpen(true)}
          notify={toasts.pushToast}
        />
      ) : s.view === 'share' && s.shareToken ? (
        <SharedView
          key={s.shareToken}
          token={s.shareToken}
          onBack={s.closeHistory}
          onOpenChat={(id) => void s.loadSessions().then(() => s.openSession(id))}
          onOpenArtifacts={s.openArtifacts}
          // a live artifact: a fresh chat screen, then its studio (the recipient reads and edits it through the database policies)
          onOpenArtifact={(a) => {
            void s.newChat().then((went) => {
              if (went) setPendingStudio({ sessionId: null, studio: { kind: a.kind === 'spreadsheet' ? 'sheet' : a.kind === 'document' ? 'doc' : 'deck', id: a.id }, at: Date.now() })
            })
          }}
          onMenu={() => layout.setSidebarOpen(true)}
        />
      ) : s.view === 'agents' ? (
        <AgentsTab
          onBack={s.closeHistory}
          onOpenMenu={() => layout.setSidebarOpen(true)}
          onCreate={s.openAgentNew}
          onEdit={(agent) => {
            const id = /^studio:(\d+)$/.exec(agent.key)?.[1]
            if (id) s.openAgentStudio(id)
          }}
          onOpenStudio={(id) => s.openAgentStudio(String(id))}
          onUseInChat={(agent) =>
            void s.newChat().then((went) => {
              if (went) setSeedAgent(agent) // the studios kept their work otherwise: nothing is seeded
            })}
        />
      ) : s.view === 'agentNew' ? (
        <Suspense fallback={<StudioLoading />}>
          <AgentStudioEntry onBack={s.openAgents} onOpenMenu={() => layout.setSidebarOpen(true)} onCreated={s.openAgentStudio} />
        </Suspense>
      ) : s.view === 'agentStudio' && s.agentStudioId ? (
        // its own chunk (the canvas library is large): the chat and the other tabs never load it
        <Suspense fallback={<StudioLoading />}>
          <AgentStudio key={s.agentStudioId} id={s.agentStudioId} onBack={s.openAgents} onOpenMenu={() => layout.setSidebarOpen(true)} leaveRef={s.viewLeaveRef} />
        </Suspense>
      ) : s.view === 'schedules' ? (
        <SchedulesPage onOpenChat={(id) => void s.openSession(id)} onBack={s.closeHistory} onOpenMenu={() => layout.setSidebarOpen(true)} isAdmin={Boolean(cfg.isAdmin)} />
      ) : s.view === 'agentSchedules' && agents.enabled ? (
        <AgentsPanel
          models={cfg.models}
          defaultModel={cfg.model || ''}
          uiLang={personal.uiLang}
          isAdmin={cfg.isAdmin}
          onOpenChat={s.openSession}
          onTryInChat={(draft) =>
            void s.newChat().then((went) => {
              if (!went) return // the studios kept their work: the draft stays where it was
              s.setSystemPrompt(draft.instructions)
              s.setInput(draft.prompt)
            })}
          onBack={s.closeHistory}
          onOpenMenu={() => layout.setSidebarOpen(true)}
        />
      ) : s.view === 'costs' ? (
        <CostsPage onBack={s.closeHistory} />
      ) : s.view === 'observability' ? (
        <ObservabilityPage tab={s.obsTab} onTab={s.openObservability} onBack={s.closeHistory} />
      ) : s.view === 'history' ? (
        <HistoryPage
          // temporary chats are not part of the history (W3-6)
          sessions={s.sessions.filter((x) => !x.ephemeral) as unknown as ComponentProps<typeof HistoryPage>['sessions']}
          sessionsLoading={s.sessionsLoading}
          currentId={s.currentId as number | null}
          onSelect={s.openSession}
          onNew={s.newChat}
          onDelete={s.removeSession}
          deletingId={s.deletingId as number | null}
          onRename={s.renameSession}
          onBack={s.closeHistory}
          onSearch={s.doSearch}
          searchResults={s.searchResults as ComponentProps<typeof HistoryPage>['searchResults']}
          searching={s.searching}
          projectNames={projectNames}
        />
      ) : (
        <ChatView
          s={s}
          cfg={cfg}
          turn={turn}
          studios={studios}
          layout={layout}
          routeKey={routeKey}
          projects={projects.projects}
          sharedSessions={sidebarSessions}
          onShare={onShare}
          shareVersion={shareVersion}
          sharePending={sharePending}
          speakText={speakText}
          onOpenMenu={() => layout.setSidebarOpen(true)}
          onOpenVoice={() => voice.setOpen(true)}
          notify={toasts.pushToast}
          seedAgent={seedAgent}
          onSeedAgentTaken={() => setSeedAgent(null)}
        />
      )}

      <AfterFirstOpen open={cfg.settingsOpen} onFail={cfg.closeSettings}>
      <SettingsModal
        open={cfg.settingsOpen}
        onClose={cfg.closeSettings}
        initialTab={cfg.settingsTab}
        systemPrompt={s.systemPrompt}
        setSystemPrompt={s.setSystemPrompt}
        isAdmin={cfg.isAdmin}
        agentsEnabled={agents.enabled}
        onAgentsChanged={agents.refresh}
        onModelsChanged={cfg.refreshModels}
        onCreateWithClaude={onCreateSkill}
        personal={personal as unknown as ComponentProps<typeof SettingsModal>['personal']}
        defaults={{ models: cfg.models, model: cfg.newChatModel, onModelChange: cfg.choosePreferredModel, routingAvailable: cfg.routing.available, toolPolicy: cfg.toolPolicy }}
      />
      </AfterFirstOpen>

      <VoiceOverlay
        open={voice.open}
        onClose={() => voice.setOpen(false)}
        onSend={(text: string) => turn.sendMessage(text, [])}
        // the active chat's model: its mark and name show in the overlay's hint line (undefined until the catalog loads)
        model={cfg.models.find((m) => m.id === cfg.model)}
      />

      {/* ≤ 1100 px the deck is a modal layer over the chat: this wrapper is its scrim. It sits ON the path to the
          studio, never beside it (the studio makes its siblings inert), and docked it takes no part in the layout. */}
      <div
        data-studio-scrim={overlay && !!studios.deckStudioId ? '' : undefined}
        className={overlay && studios.deckStudioId ? 'fixed inset-0 z-studio bg-scrim' : 'contents'}
        // a click, not a mousedown: the browser moves focus to <body> AFTER mousedown, which would undo the focus return
        onClick={(e) => {
          if (e.target !== e.currentTarget) return
          // the studio's own close path: it asks before dropping unsaved work
          e.currentTarget.querySelector<HTMLElement>('[data-studio-close]')?.click()
        }}
      >
      <AfterFirstOpen open={!!studios.deckStudioId} onFail={studios.closeDeck}>
      <DeckStudio
        open={!!studios.deckStudioId}
        deckId={studios.deckStudioId === 'streaming' ? null : studios.deckStudioId}
        streamingDeck={studios.deckStudioId === 'streaming' ? (studios.streamingDeck as unknown as ComponentProps<typeof DeckStudio>['streamingDeck']) : null}
        onClose={studios.closeDeck}
        pushToast={toasts.notifyError}
        notify={toasts.pushToast}
        focus={layout.deckFocus}
        onToggleFocus={layout.toggleDeckFocus}
        onEditModeChange={layout.setDeckEditFullscreen}
        onDeckSession={studios.setDeckSessionId as (sessionId: unknown) => void}
        onShare={shareStudio('deck', studios.deckStudioId === 'streaming' ? null : studios.deckStudioId)}
        sharePending={sharePending}
        closeHandleRef={deckClose}
        models={cfg.models}
        model={cfg.model}
      />
      </AfterFirstOpen>
      </div>
      <AfterFirstOpen open={!!studios.spreadsheetStudioId} onFail={() => studios.setSpreadsheetStudioId(null)}>
      <SpreadsheetStudio
        open={!!studios.spreadsheetStudioId}
        spreadsheetId={studios.spreadsheetStudioId}
        onClose={() => studios.setSpreadsheetStudioId(null)}
        pushToast={toasts.notifyError}
        notify={toasts.pushToast}
        onShare={shareStudio('spreadsheet', studios.spreadsheetStudioId)}
        sharePending={sharePending}
        closeHandleRef={sheetClose}
        models={cfg.models}
        model={cfg.model}
      />
      </AfterFirstOpen>
      <AfterFirstOpen open={!!studios.documentStudioId} onFail={() => studios.setDocumentStudioId(null)}>
      <DocumentStudio
        open={!!studios.documentStudioId}
        documentId={studios.documentStudioId}
        onClose={() => studios.setDocumentStudioId(null)}
        pushToast={toasts.notifyError}
        notify={toasts.pushToast}
        onShare={shareStudio('document', studios.documentStudioId)}
        sharePending={sharePending}
        closeHandleRef={docClose}
        models={cfg.models}
        model={cfg.model}
      />
      </AfterFirstOpen>

      {shareTarget && (
        <div className="relative z-dialog">
          <ShareDialog
            source={shareTarget}
            inProject={shareTarget.kind === 'chat' ? currentRow?.project_id != null : false}
            onClose={() => setShareTarget(null)}
            onChanged={() => setShareVersion((v) => v + 1)}
            movePending={projects.loading}
            onMoveToProject={
              currentRow
                ? () => {
                    setShareTarget(null)
                    if (projects.error && (projects.projects as unknown[]).length === 0) {
                      toasts.pushToast({ message: t('shell.shareProjectsFailed'), tone: 'error' })
                      void projects.reload()
                    } else if ((projects.projects as unknown[]).length > 0) setMoving(currentRow)
                    else (closeStudios(), s.openProjects())
                  }
                : undefined
            }
          />
        </div>
      )}

      {moving && (
        // above the studios (z-studio): the dialog opens from the deck panel's Share too
        <div className="relative z-dialog">
          <MoveToProjectDialog
            session={moving as ComponentProps<typeof MoveToProjectDialog>['session']}
            projects={projects.projects as unknown as ComponentProps<typeof MoveToProjectDialog>['projects']}
            onClose={() => setMoving(null)}
            onMoved={async (p) => {
              await refreshProjects()
              openMembers(String(p.id))
            }}
          />
        </div>
      )}

      {spendSummary && <CostDialog summary={spendSummary} onClose={() => setSpendSummary(null)} />}
      <Toasts toasts={toasts.toasts} onDismiss={toasts.dismissToast} />
    </div>
  )
}
