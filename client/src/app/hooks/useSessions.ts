import { stampNow } from '../../lib/date.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { getJSON, patchJSON, del } from '../../api.ts'
import { pushHash } from '../../lib/hashRouter.ts'
import { classifyError } from '../../lib/errors.ts'
import { parseRoute, routeHash } from '../routes.ts'
import type { Route } from '../routes.ts'

// The conversation list, the open conversation and the per-chat settings that
// travel with it (system prompt, tools, composer draft), plus navigation
// between chat, history and the admin Costs page. `navKey` increases on every explicit change of
// conversation so other parts of the shell (studios, popovers, the mobile
// drawer) can close what belongs to the previous one.

// a conversation id: strings from the URL hash, numbers from some API payloads
type Id = string | number

import type { ToolApproval } from '../../lib/toolApproval.ts'

interface ToolCall {
  id: string
  name?: string
  label?: string
  args?: unknown
  status?: string
  elapsedMs?: number
  startedAt?: number
  result?: unknown
  durationMs?: number
  /** C-06: a write MCP call waiting for the user's answer (cleared by its result) */
  approval?: ToolApproval | null
}

/** Why a turn failed and what Retry should do about it (see retryPlan in useTurnStream). */
/** Whether applying `route` leaves the chat on screen (and so closes its studios): a new chat, or another conversation. */
export function routeLeavesChat(route: Route, currentId: Id | null): boolean {
  if (route.view !== 'chat') return false
  return route.sessionId == null || String(route.sessionId) !== String(currentId)
}

export type RetryRoute =
  | { route: 'regenerate'; messageId: Id }
  | { route: 'continue' }
  | { route: 'send'; prompt: string; files: File[] }

/** A row of the open thread: the server's message plus the local-only flags a streaming turn adds. */
export interface ChatMessage {
  id?: Id | null
  role: string
  content: string
  model?: string
  streaming?: boolean
  /** the user pressed Stop on this live turn: its last tool-steps card reads stopped at once, before the stored thread comes back */
  stopRequested?: boolean
  local?: boolean
  attachments?: string | null
  blocks?: unknown[] | null
  toolCalls?: ToolCall[]
  activeSkills?: unknown[]
  reasoning?: string
  variants?: ChatMessage[]
  prompt_tokens?: number
  completion_tokens?: number
  cost_usd?: number | null
  turn_cost_usd?: number | null
  turn_overhead_usd?: number | null
  turn_unpriced_calls?: number | null
  error?: { message: string; retry?: RetryRoute }
  compaction?: { auto?: boolean } | null
  tool_calls?: unknown
  created_at?: string | null
  sent_by?: string | null
  // smart routing: the router's record for this answer (the owner only; null for everyone else), see lib/modelRouting.ts
  model_route?: unknown
  // versioning-v4: chat edits the server refused this turn (artifact_edit_refused), shown live until the stored answer replaces them
  refusals?: import('../../components/studio/versionsLogic.ts').EditRefusal[]
}

/** A tool toggled on for a chat, e.g. `{ kind: 'genie-one' }`. */
interface EnabledTool {
  kind: string
}

/** A row of GET /api/sessions (only the fields the shell reads). */
export interface Session {
  id: Id
  title?: string
  model?: string
  system_prompt?: string | null
  enabled_tools?: EnabledTool[] | null
  ephemeral?: boolean
  project_id?: string | number | null
  // a row made on the client (the provisional entry of a new chat) carries its date: without one the sidebar files it under "Mais antigos"
  created_at?: string
  updated_at?: string
}

const DEFAULT_TOOLS = (): EnabledTool[] => [{ kind: 'genie-one' }, { kind: 'image-gen' }]

/**
 * A deep link points at nothing: the id is not one of the user's conversations
 * and loading it returned no messages (the server scopes every read by owner,
 * so a foreign id looks exactly like a deleted one), or the server rejected the
 * id itself. Any other load failure is an error, not "not found".
 */
export function isMissingConversation({ id, sessions = [], messages = [], error = null }: {
  id: Id
  sessions?: { id: Id }[]
  messages?: unknown[]
  error?: unknown
}): boolean {
  // only a 404 or an id the database cannot parse; a 5xx whose text happens to
  // say "not found" is a load error (retryable)
  if (error) {
    const { status, detail } = classifyError(error)
    return status === 404 || /invalid input syntax for type (bigint|integer|uuid)/i.test(detail)
  }
  if (sessions.some((x) => String(x.id) === String(id))) return false
  return messages.length === 0
}

/**
 * The list with a just-created chat in front (item 25: the entry shows up before the first token, under its
 * provisional title). A chat already listed is left untouched, so a repeat never duplicates or reorders.
 */
export function withNewSession<T extends { id: Id; created_at?: string; updated_at?: string }>(list: T[], row: T, now: Date = new Date()): T[] {
  if (list.some((x) => String(x.id) === String(row.id))) return list
  // a client-made row has no dates; without them the sidebar files it under "Mais antigos" until the next reload. It is new: stamp it now (feedback 4)
  const at = stampNow(now)
  return [{ ...row, created_at: row.created_at || at, updated_at: row.updated_at || row.created_at || at }, ...list]
}

/**
 * The sessions snapshot with a confirmed response style written into the row of that chat. loadSession() reads
 * the prompt from this snapshot, so without it, leaving a chat and opening it again shows what the list held at
 * boot (Default) instead of the style the server accepted. Rows keep their identity; an unknown id changes nothing.
 */
export function withSessionPrompt<T extends { id: Id; system_prompt?: string | null }>(list: T[], id: Id | null | undefined, prompt: string): T[] {
  if (id == null || !list.some((x) => String(x.id) === String(id))) return list
  return list.map((x) => (String(x.id) === String(id) ? { ...x, system_prompt: prompt } : x))
}

/** Saves of one chat can land out of order: only a request newer than the last one recorded may write the snapshot. */
export function shouldRecordConfirmedStyle(lastRecordedSeq: number, seq: number): boolean {
  return seq > lastRecordedSeq
}

interface UseSessionsArgs {
  notifyError: (err: unknown) => void
  onSessionModel?: (model: string | undefined) => void
}

export function useSessions({ notifyError, onSessionModel }: UseSessionsArgs) {
  const [sessions, setSessions] = useState<Session[]>([])
  const [sessionsLoading, setSessionsLoading] = useState(true)
  const [currentId, setCurrentId] = useState<Id | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [loadingSession, setLoadingSession] = useState(false)
  // the id from the URL that turned out not to exist (NotFound screen)
  const [missingId, setMissingId] = useState<Id | null>(null)
  // a load that failed for another reason (ChatView shows it with Retry)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [deletingId, setDeletingId] = useState<Id | null>(null)
  const [view, setView] = useState<Route['view']>('chat')
  const [agentStudioId, setAgentStudioId] = useState<string | null>(null) // the agent of #/agents/studio/:id
  // the token of the received share on screen (view 'share')
  const [shareToken, setShareToken] = useState<string | null>(null)
  // the tab of #/observability[/:tab], as typed (the page decides what it means)
  const [obsTab, setObsTab] = useState<string | null>(null)
  // Projects (W3-2): the project open on #/projects/:id, and the project the next new chat is created in
  const [projectId, setProjectId] = useState<string | null>(null)
  const [pendingProjectId, setPendingProjectId] = useState<string | null>(null)
  const [navKey, setNavKey] = useState(0)
  const [streaming, setStreaming] = useState(false)
  const streamingRef = useRef(streaming)
  streamingRef.current = streaming
  // set by useTurnStream: lets go of the turn on screen (it goes on in the background on the server) when the user leaves its chat
  const leavingTurnRef = useRef<(() => void) | null>(null)
  const [systemPrompt, setSystemPrompt] = useState('')
  const [enabledTools, setEnabledTools] = useState<EnabledTool[]>(DEFAULT_TOOLS)
  const [input, setInput] = useState('')
  const [files, setFiles] = useState<File[]>([])
  // GET /api/search results; the shape belongs to HistoryPage, which reads them
  const [searchResults, setSearchResults] = useState<unknown[] | null>(null)
  const [searching, setSearching] = useState(false)
  // Temporary chats (W3-6). `pendingEphemeral`: the next first message starts a
  // temporary chat (chosen in the composer's + menu). `tempIds`: ids this tab
  // created as temporary, known before the list reload brings `ephemeral` back.
  const [pendingEphemeral, setPendingEphemeral] = useState(false)
  const [tempIds, setTempIds] = useState<Set<string>>(() => new Set())

  // Mirror of `messages` for handlers that only need to READ the current list
  // (regenerate/edit): reading through the ref keeps those useCallbacks from
  // depending on `messages`, so their identity stays stable while a turn
  // streams — which is what lets memo(Message) skip re-rendering finished
  // bubbles on every token.
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  // whether new streaming output should keep the view pinned to the bottom —
  // owned by the user's scroll position, not by the arrival of tokens
  const stickToBottomRef = useRef(true)

  const loadSessions = useCallback(async () => {
    try {
      const r = await getJSON<{ sessions: Session[] }>('/api/sessions')
      setSessions(r.sessions)
      return r.sessions
    } catch (e) {
      notifyError(e)
      return [] as Session[]
    }
  }, [notifyError])

  const isTemporary = (id: Id | null | undefined) =>
    id != null && (tempIds.has(String(id)) || sessions.some((x) => String(x.id) === String(id) && x.ephemeral === true))
  const currentEphemeral = currentId ? isTemporary(currentId) : pendingEphemeral

  // Leaving a temporary chat deletes it. Fire and forget: the retention sweep
  // (server/retention.js, idle > 24 h) is the safety net for a delete that never
  // arrives. `nextId` is where we go; staying on the same chat (a retry) keeps it.
  const discardTemporary = (nextId?: Id | null) => {
    if (!currentId || String(nextId ?? '') === String(currentId) || !isTemporary(currentId)) return
    const id = String(currentId)
    setSessions((prev) => prev.filter((x) => String(x.id) !== id))
    setTempIds((prev) => {
      const next = new Set(prev)
      next.delete(id)
      return next
    })
    del(`/api/sessions/${id}`).catch(() => {})
  }

  // closing the tab or navigating away from the app: the page is going away, so
  // the request must outlive it (keepalive); a lost one is the sweep's job
  const liveTemporaryRef = useRef<string | null>(null)
  liveTemporaryRef.current = currentId && isTemporary(currentId) ? String(currentId) : null
  useEffect(() => {
    const onHide = () => {
      const id = liveTemporaryRef.current
      if (id) fetch(`/api/sessions/${id}`, { method: 'DELETE', keepalive: true }).catch(() => {})
    }
    window.addEventListener('pagehide', onHide)
    return () => window.removeEventListener('pagehide', onHide)
  }, [])

  // Leaving the chat closes every open studio (useStudios, on navKey). The Shell registers the guard that first runs the
  // studios' own Save / Discard / Cancel prompts; it answers true only when nothing unsaved is left. Until it registers
  // (boot) there is nothing to guard. One ask at a time: a second navigation while a prompt is up is ignored, and any
  // answer other than `true` (false, a throw, a missing guard result) counts as Cancel.
  const leaveGuardRef = useRef<(() => Promise<boolean>) | null>(null)
  const leavingRef = useRef(false)
  const passesLeaveGuard = async (): Promise<boolean> => {
    const guard = leaveGuardRef.current
    if (!guard) return true
    if (leavingRef.current) return false
    leavingRef.current = true
    try {
      return (await guard()) === true
    } catch {
      return false
    } finally {
      leavingRef.current = false
    }
  }
  // A screen that holds unsaved work of its own (the Agent Studio) registers itself here while it is open. Every way out of it goes through
  // passesViewGuard: the sidebar, the openers below, the chat entry points and the browser's Back/forward (hash change). The screen owns the prompt;
  // `confirm` resolves true only when the person chose to discard. One ask at a time: a second navigation meanwhile is refused.
  const viewLeaveRef = useRef<{ dirty: () => boolean; confirm: () => Promise<boolean> } | null>(null)
  const viewAskingRef = useRef(false)
  const passesViewGuard = async (): Promise<boolean> => {
    const h = viewLeaveRef.current
    if (!h || !h.dirty()) return true
    if (viewAskingRef.current) return false
    viewAskingRef.current = true
    try {
      return (await h.confirm()) === true
    } catch {
      return false
    } finally {
      viewAskingRef.current = false
    }
  }
  /** An opener that first asks the screen being left (a no-op wrapper while nothing is registered or dirty). */
  const viewGuarded =
    <A extends unknown[]>(go: (...a: A) => void) =>
    (...a: A): void => {
      const h = viewLeaveRef.current
      if (!h || !h.dirty()) return go(...a)
      void passesViewGuard().then((ok) => ok && go(...a))
    }
  // the hash of what is on screen now (what the URL must say once a Back/forward was refused)
  const hashOfScreen = () => {
    if (view === 'projects') return routeHash({ view: 'projects', projectId })
    if (view === 'chat') return routeHash({ view: 'chat', sessionId: currentId })
    if (view === 'share' && shareToken) return routeHash({ view: 'share', token: shareToken })
    if (view === 'observability') return routeHash({ view: 'observability', tab: obsTab })
    if (view === 'agentStudio' && agentStudioId) return routeHash({ view: 'agentStudio', id: agentStudioId })
    return routeHash({ view } as Route)
  }
  // a navigation that closes studios, behind the guard. `go` runs from the latest render's closures (the state may have
  // moved while a prompt was up), so it is read from a ref rather than captured.
  const goRef = useRef({ openSession: (_id: Id) => Promise.resolve(), newChat: () => {}, startTemporaryChat: () => {}, newChatInProject: (_id: Id) => {} })
  const guardedLeave = async (go: () => void | Promise<void>, ask = true): Promise<boolean> => {
    if (!(await passesViewGuard())) return false
    if (ask && !(await passesLeaveGuard())) return false
    await go()
    return true
  }

  const leaveConversation = (nextId: Id | null = null) => {
    // a turn still streaming in the chat being left keeps running on the server: this tab stops watching it (bg-turns), before the thread is replaced
    if (streamingRef.current) leavingTurnRef.current?.()
    discardTemporary(nextId)
    setMissingId(null)
    setLoadError(null)
    setNavKey((k) => k + 1)
  }

  // pure state transitions — no URL side effects, safe to call from the
  // popstate handler (which must never push a *new* history entry back)
  // `keepDraft` is for the boot: the composer is on screen while the first loads are in flight, and what was typed meanwhile is not
  // from a chat being left, so it is not cleared (an event passed by a click handler has no such flag, so it still clears).
  const resetToNewChat = (opts?: { keepDraft?: boolean }) => {
    leaveConversation(null)
    setPendingEphemeral(false)
    setPendingProjectId(null)
    setCurrentId(null)
    setMessages([])
    setSystemPrompt('')
    setEnabledTools(DEFAULT_TOOLS())
    if (opts?.keepDraft !== true) {
      setInput('')
      setFiles([])
    }
    setView('chat')
  }

  // SH8: another participant's turn in a live chat finished: read the thread again, in place (no skeleton, no scroll jump). It never
  // runs over my own streaming turn, and an answer for a chat I have left is dropped.
  const openIdRef = useRef(currentId)
  openIdRef.current = currentId
  const refreshMessages = async () => {
    const id = currentId
    if (id == null || streaming || loadingSession) return
    try {
      const r = await getJSON<{ messages: ChatMessage[] }>(`/api/sessions/${id}/messages`)
      if (String(openIdRef.current) !== String(id) || r.messages.length === 0) return
      setMessages(r.messages)
    } catch {
      // the next poll or turn reads it again
    }
  }

  const loadSession = async (id: Id, sessionsOverride?: Session[] | null, force: boolean = false) => {
    if (loadingSession) return
    setView('chat')
    if (id === currentId && !force) return
    leaveConversation(id)
    setCurrentId(id)
    setMessages([])
    setLoadingSession(true)
    const list = sessionsOverride || sessions
    try {
      const r = await getJSON<{ messages: ChatMessage[] }>(`/api/sessions/${id}/messages`)
      if (isMissingConversation({ id, sessions: list, messages: r.messages })) {
        setMissingId(id)
        setCurrentId(null)
        return
      }
      stickToBottomRef.current = true // a freshly opened session starts at its tail
      setMessages(r.messages)
      const s = list.find((x) => String(x.id) === String(id))
      if (s) {
        onSessionModel?.(s.model)
        setSystemPrompt(s.system_prompt || '')
        setEnabledTools(s.enabled_tools || [])
      }
    } catch (e) {
      if (isMissingConversation({ id, sessions: list, error: e })) {
        setMissingId(id)
        setCurrentId(null)
      } else setLoadError(e)
    } finally {
      setLoadingSession(false)
    }
  }

  // applies a route parsed from the URL (boot and browser back/forward);
  // #/projects[/:id] is the Projects screen. #/costs is
  // the admin Costs page; for a non-admin the page itself says "admins only"
  // (the server answers 403), so a shared link never lands on a blank screen.
  const applyRoute = (route: Route, list?: Session[], opts?: { keepDraft?: boolean }) => {
    if (route.view === 'projects') {
      setMissingId(null)
      setProjectId(route.projectId)
      setView('projects')
    } else if (route.view === 'history') setView('history')
    else if (route.view === 'costs') setView('costs')
    else if (route.view === 'observability') {
      setObsTab(route.tab)
      setView('observability')
    }
    // #/agents (the Agents tab) and #/agents/new (the Studio entry) are always there; #/schedules is "Meus agendamentos"; #/agents/schedules is the W4-4 panel,
    // which the Shell shows only while the server says scheduled agents are on (otherwise it stays on the chat)
    else if (route.view === 'agents' || route.view === 'agentNew' || route.view === 'schedules' || route.view === 'agentSchedules') setView(route.view)
    else if (route.view === 'agentStudio') {
      setAgentStudioId(route.id)
      setView('agentStudio')
    }
    else if (route.view === 'artifacts') setView('artifacts')
    else if (route.view === 'share') {
      setMissingId(null)
      setShareToken(route.token)
      setView('share')
    }
    else if (route.view === 'chat' && route.sessionId) return loadSession(route.sessionId, list)
    else resetToNewChat(opts)
  }

  // first load: `before` fetches the catalog (useSettingsState), then the list,
  // then the deep link. `list` is passed explicitly: `sessions` state is not
  // updated yet inside this closure.
  //
  // The boot runs from the mount effect, so its closure is the first render's: `streaming` in it is always false. The composer is
  // usable before the loads settle, so a turn can already be streaming when the route is applied; then the URL is the user's now
  // (replaceHash on the meta event) and applying the first one would reset the chat under the stream. `streamingRef` is the live value.
  const boot = async (before?: () => Promise<void> | void) => {
    try {
      await before?.()
      const list = await loadSessions()
      if (streamingRef.current) return
      await applyRoute(parseRoute(location.hash), list, { keepDraft: true })
    } catch (e) {
      notifyError(e)
    } finally {
      setSessionsLoading(false)
    }
  }

  // handles browser back/forward — always re-registered with fresh closures
  // via a ref so it never acts on stale `sessions`/`currentId`/`streaming`
  const popHandlerRef = useRef<() => unknown>(() => {})
  // A second Back/forward while a prompt is already up: the first one's answer decides where we end up, so this one only
  // puts the URL of the chat on screen back (the prompt stays) and flags that the URL must be re-aligned afterwards.
  const popConflictRef = useRef(false)
  popHandlerRef.current = async () => {
    if (leavingRef.current) {
      popConflictRef.current = true
      pushHash(hashOfScreen())
      return
    }
    const route = parseRoute(location.hash)
    // Back/forward cannot be cancelled either: a screen with unsaved work asks first, and a "keep editing" puts its own URL back
    if (viewLeaveRef.current?.dirty() && (route.view !== 'agentStudio' || route.id !== agentStudioId)) {
      if (!(await passesViewGuard())) return void pushHash(hashOfScreen())
    }
    if (!routeLeavesChat(route, currentId)) return applyRoute(route)
    // Back/forward cannot be cancelled: the browser has already moved the URL. So the prompt comes first and, when the
    // user keeps the work (Cancel, a failed Save, anything unknown), the URL of what is still on screen is put back.
    const ok = await passesLeaveGuard()
    const conflicted = popConflictRef.current
    popConflictRef.current = false
    if (ok) {
      const done = applyRoute(route)
      if (conflicted) pushHash(routeHash(route)) // the URL was parked on the old chat meanwhile: it follows the screen
      return done
    }
    pushHash(hashOfScreen())
  }
  useEffect(() => {
    const handler = () => popHandlerRef.current()
    window.addEventListener('popstate', handler)
    return () => window.removeEventListener('popstate', handler)
  }, [])

  // navigating wrappers — used by explicit user actions (sidebar, history
  // page); these push a URL so the browser's back/forward buttons work
  const newChatNow = () => {
    resetToNewChat()
    pushHash('#/chat')
  }

  // "Temporary chat" in the + menu: a fresh chat whose first message creates a
  // temporary one (nothing exists on the server until then)
  const startTemporaryChatNow = () => {
    resetToNewChat()
    setPendingEphemeral(true)
    pushHash('#/chat')
  }
  const markTemporary = (id: Id) => {
    setPendingEphemeral(false)
    setTempIds((prev) => new Set(prev).add(String(id)))
  }

  const openSessionNow = async (id: Id) => {
    if (loadingSession) return
    await loadSession(id)
    pushHash(routeHash({ view: 'chat', sessionId: id }))
  }

  const openHistory = () => {
    // leaving a link that pointed at nothing: coming back is a new chat
    setMissingId(null)
    setView('history')
    pushHash('#/history')
  }

  const closeHistory = () => {
    setView('chat')
    pushHash(routeHash({ view: 'chat', sessionId: currentId }))
  }

  const openProjects = (id: string | null = null) => {
    setMissingId(null)
    setProjectId(id)
    setView('projects')
    pushHash(routeHash({ view: 'projects', projectId: id }))
  }

  // a fresh chat whose first message creates the chat INSIDE the project
  const newChatInProjectNow = (id: Id) => {
    resetToNewChat()
    setPendingProjectId(String(id))
    pushHash('#/chat')
  }

  // The entry points a user reaches (sidebar, Home, projects, agents, NotFound): each asks the studios first. They resolve
  // to whether the navigation happened, so a caller that does more afterwards ("Try in chat") only does it when it did.
  goRef.current = { openSession: openSessionNow, newChat: newChatNow, startTemporaryChat: startTemporaryChatNow, newChatInProject: newChatInProjectNow }
  const openSession = async (id: Id) => {
    if (loadingSession) return false
    // the chat already on screen: nothing is left, so nothing is asked (loadSession only brings the chat view back)
    if (String(id) === String(currentId)) return guardedLeave(() => goRef.current.openSession(id), false)
    return guardedLeave(() => goRef.current.openSession(id))
  }
  const newChat = async () => {
    return guardedLeave(() => goRef.current.newChat())
  }
  const startTemporaryChat = async () => {
    return guardedLeave(() => goRef.current.startTemporaryChat())
  }
  const newChatInProject = async (id: Id) => {
    return guardedLeave(() => goRef.current.newChatInProject(id))
  }

  const openCosts = () => {
    setMissingId(null)
    setView('costs')
    pushHash('#/costs')
  }

  const openObservability = (tab: string | null = null) => {
    setMissingId(null)
    setObsTab(tab)
    setView('observability')
    pushHash(routeHash({ view: 'observability', tab }))
  }

  const openAgents = () => {
    setMissingId(null)
    setView('agents')
    pushHash(routeHash({ view: 'agents' }))
  }

  const openAgentNew = () => {
    setMissingId(null)
    setView('agentNew')
    pushHash(routeHash({ view: 'agentNew' }))
  }

  const openAgentStudio = (id: string | number) => {
    setMissingId(null)
    setAgentStudioId(String(id))
    setView('agentStudio')
    pushHash(routeHash({ view: 'agentStudio', id: String(id) }))
  }

  const openSchedules = () => {
    setMissingId(null)
    setView('schedules')
    pushHash(routeHash({ view: 'schedules' }))
  }

  const openAgentSchedules = () => {
    setMissingId(null)
    setView('agentSchedules')
    pushHash(routeHash({ view: 'agentSchedules' }))
  }

  const openArtifacts = () => {
    setMissingId(null)
    setView('artifacts')
    pushHash(routeHash({ view: 'artifacts' }))
  }

  const openShare = (token: string) => {
    setMissingId(null)
    setShareToken(token)
    setView('share')
    pushHash(routeHash({ view: 'share', token }))
  }

  const retryLoad = () => currentId && loadSession(currentId, null, true)

  const removeSession = async (id: Id) => {
    // Deleting the chat on screen's slot ends in a new chat (a view change), so a screen with unsaved work of its own (the Agent Studio) is asked BEFORE
    // anything is deleted: "Keep editing" leaves the chat and the Studio exactly as they were. Deleting some other chat moves nothing, so asks nothing.
    if (id === currentId && !(await passesViewGuard())) return
    setDeletingId(id)
    try {
      await del(`/api/sessions/${id}`)
      if (id === currentId) newChatNow() // the chat is being deleted: its studios have nothing left to save into
      setSessions((prev) => prev.filter((s) => s.id !== id))
    } catch (e) {
      notifyError(e)
    } finally {
      setDeletingId(null)
    }
  }

  const renameSession = async (id: Id, title: string) => {
    setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, title } : s)))
    try {
      await patchJSON(`/api/sessions/${id}`, { title })
    } catch (e) {
      notifyError(e)
    }
  }

  const doSearch = useCallback(
    async (q: string) => {
      if (!q) {
        setSearchResults(null)
        setSearching(false)
        return
      }
      setSearching(true)
      try {
        const r = await getJSON<{ results: unknown[] }>(`/api/search?q=${encodeURIComponent(q)}`)
        setSearchResults(r.results)
      } catch (e) {
        notifyError(e)
        setSearchResults([])
      } finally {
        setSearching(false)
      }
    },
    [notifyError]
  )

  // per-chat settings changed in the header: saved on the session when it exists
  const patchCurrent = async (body: unknown) => {
    if (!currentId) return
    try {
      await patchJSON(`/api/sessions/${currentId}`, body)
    } catch {}
  }
  // the chat's response style: unlike patchCurrent, a failure reaches the caller (it reverts and tells the user)
  // Once the server accepted it, the snapshot row follows (item 8: reopening the chat must show it). Requests of one
  // chat are numbered as they are issued; a late older success never overwrites a newer accepted one.
  const styleIssued = useRef(new Map<string, number>())
  const styleRecorded = useRef(new Map<string, number>())
  const saveSystemPrompt = async (prompt: string) => {
    if (!currentId) return
    const chat = String(currentId)
    const seq = (styleIssued.current.get(chat) ?? 0) + 1
    styleIssued.current.set(chat, seq)
    await patchJSON(`/api/sessions/${chat}`, { system_prompt: prompt })
    if (!shouldRecordConfirmedStyle(styleRecorded.current.get(chat) ?? 0, seq)) return
    styleRecorded.current.set(chat, seq)
    setSessions((prev) => withSessionPrompt(prev, chat, prompt))
  }
  const changeTools = (tools: EnabledTool[]) => {
    setEnabledTools(tools)
    patchCurrent({ enabled_tools: tools })
  }

  return {
    sessions, setSessions, sessionsLoading, currentId, setCurrentId, messages, setMessages, messagesRef, stickToBottomRef,
    loadingSession, missingId, projectId, pendingProjectId, clearPendingProject: () => setPendingProjectId(null), openProjects: viewGuarded(openProjects), newChatInProject, loadError, deletingId, view, navKey, streaming, setStreaming, leavingTurnRef,
    systemPrompt, setSystemPrompt, enabledTools, changeTools, input, setInput, files, setFiles,
    pendingEphemeral, currentEphemeral, isTemporary, startTemporaryChat, markTemporary,
    searchResults, searching, doSearch, loadSessions, boot, newChat, resetToNewChat, openSession, openHistory: viewGuarded(openHistory), closeHistory: viewGuarded(closeHistory), openCosts: viewGuarded(openCosts), openObservability: viewGuarded(openObservability), obsTab, openAgents: viewGuarded(openAgents), openAgentNew: viewGuarded(openAgentNew), openAgentStudio: viewGuarded(openAgentStudio), agentStudioId, openSchedules: viewGuarded(openSchedules), openAgentSchedules: viewGuarded(openAgentSchedules), openArtifacts: viewGuarded(openArtifacts), openShare: viewGuarded(openShare), shareToken, viewLeaveRef,
    retryLoad, refreshMessages, removeSession, leaveGuardRef, guardedLeave, renameSession, patchCurrent, saveSystemPrompt,
    currentTitle: sessions.find((x) => String(x.id) === String(currentId))?.title,
  }
}

export type SessionsState = ReturnType<typeof useSessions>
