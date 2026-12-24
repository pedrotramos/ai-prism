import { useEffect, useMemo, useRef, useState } from 'react'
import type { ComponentProps } from 'react'
import type { ChatMessage, SessionsState } from './hooks/useSessions.ts'
import type { SettingsState } from './hooks/useSettingsState.ts'
import type { StudiosState } from './hooks/useStudios.ts'
import type { DeckFocusState } from './hooks/useDeckFocus.ts'
import type { TurnActions } from './hooks/useTurnStream.ts'
import type { ToastsState } from './Toasts.tsx'
import Composer from '../components/Composer.tsx'
import ModelPicker from '../components/ModelPicker.tsx'
import ToolsPicker from '../components/ToolsPicker.tsx'
import StylePicker from '../components/StylePicker.tsx'
import SourceChips from '../components/composer/SourceChips.tsx'
import UcSkillsPicker from '../components/composer/UcSkillsPicker.tsx'
import { useUcSkills } from './hooks/useUcSkills.ts'
import { slashSkillsFrom } from '../lib/ucSkills.ts'
import { useAgentCatalog } from '../lib/agentCatalog.ts'
import type { CatalogAgent } from '../lib/agentCatalog.ts'
import Message from '../components/Message.tsx'
import Welcome from '../components/Welcome.tsx'
import SessionSkeleton from '../components/SessionSkeleton.tsx'
import TurnRail from '../components/turnRail/TurnRail.tsx'
import CompactionDivider from '../components/CompactionDivider.tsx'
import * as Icon from '../components/Icons.tsx'
import { COMPACTION_ROLE } from '../lib/compaction.ts'
import { friendlyError } from '../lib/errors.ts'
import { isRefusalCode, refusalText } from '../lib/folderBundle.ts'
import { getJSON } from '../api.ts'
import CostDialog from '../components/CostDialog.tsx'
import { useChatCost, type UsageSummary } from '../components/CostMeter.tsx'
import { reconcileFooters } from '../../../shared/costRecon.ts'
import { useI18n, useT } from '../lib/i18n.tsx'
import { normalizeSlash } from '../lib/slashCommands.ts'
import { latestArtifact } from './artifacts.ts'
import ErrorBoundary, { ErrorDetails } from './ErrorBoundary.tsx'
import Header from './Header.tsx'
import ProjectChatBar from '../components/projects/ProjectChatBar.tsx'
import { useSessionBusy } from '../components/projects/useSessionBusy.ts'
import { can } from '../components/projects/projectsLogic.ts'
import { LiveChatBar, LiveComposerHint, LiveReadOnlyNotice } from '../components/share/LiveChatBar.tsx'
import ShareDialog from '../components/share/ShareDialog.tsx'
import { chatAccess } from '../components/share/shareLogic.ts'
import { useLiveChat } from '../components/share/useLiveChat.ts'
import NotFound from './NotFound.tsx'
import { TableExportTitleContext } from '../components/blocks/TableExport.tsx'

// "Stick to bottom" driven by user intent, not by content: a scroll listener
// releases the auto-follow the moment the user moves away from the bottom and
// re-engages it when they come back. The jump itself is instant (never
// smooth) — a smooth animation still in flight drags the view down WHILE the
// user is wheeling up, re-sticking them against their will.
const STICK_TO_BOTTOM_THRESHOLD = 120

// Inline error for a failed turn (send, continue or regenerate): what went
// wrong in plain words, the raw text behind Details, Retry, and a way to keep
// the prompt (copy) when the user would rather rephrase.
function TurnError({ error, prompt, onRetry, disabled }: { error: { message: string }; prompt: string | undefined; onRetry: () => void; disabled: boolean }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  // an archive refusal (SSE error code, or the 429/503 code before the stream) has its own copy; anything else is classified
  const e = isRefusalCode(error.message) ? { message: refusalText(t, error.message), detail: '' } : friendlyError(t, error.message)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prompt!) // Copy only renders when there is a prompt
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {}
  }
  return (
    <div role="alert" className="rounded-card border border-[var(--border)] bg-[var(--danger-soft)] px-4 py-3 space-y-2 animate-fade-in">
      <div className="flex items-start gap-2">
        <Icon.AlertTriangle size={16} className="shrink-0 mt-0.5 text-[var(--danger)]" />
        <div className="min-w-0 flex-1 text-body">
          <p className="font-semibold text-[var(--text)]">{t('chat.turnFailed')}</p>
          <p className="text-[var(--muted)]">{e.message}</p>
          <ErrorDetails detail={e.detail} className="mt-1" />
        </div>
      </div>
      <div className="flex flex-wrap gap-in-group pl-6">
        <button
          type="button"
          onClick={onRetry}
          disabled={disabled}
          className="inline-flex items-center gap-1.5 min-h-9 px-3 rounded-control bg-action text-on-action text-label font-semibold hover:brightness-110 transition duration-fast disabled:bg-disabled disabled:text-disabled-text"
        >
          <Icon.Regenerate size={14} /> {t('chat.retry')}
        </button>
        {prompt && (
          <button
            type="button"
            onClick={copy}
            className="inline-flex items-center gap-1.5 min-h-9 px-3 rounded-control border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-2)] text-label font-semibold text-[var(--text)] transition duration-fast"
          >
            {copied ? <Icon.Check size={14} /> : <Icon.Copy size={14} />} {copied ? t('chat.promptCopied') : t('chat.copyPrompt')}
          </button>
        )}
      </div>
    </div>
  )
}

interface ChatViewProps {
  s: SessionsState
  cfg: SettingsState
  turn: TurnActions
  studios: StudiosState
  layout: DeckFocusState
  onOpenMenu: () => void
  onOpenVoice: () => void
  speakText: (text: string, id?: string) => void
  routeKey: string
  notify: ToastsState['pushToast']
  projects?: { id: string | number; name: string }[]
  sharedSessions?: SessionsState['sessions'] | null
  /** the chat's Share (Q4-B), from the Shell; absent hides the topbar button */
  onShare?: () => void
  /** Share was clicked and waits for the projects list */
  sharePending?: boolean
  /** bumped when the sharing dialog changed something: the chat reads its live-share state again */
  shareVersion?: number
  /** an agent to open the composer with as an `@` chip ("Use in chat" of the Agents tab); the composer takes it once */
  seedAgent?: CatalogAgent | null
  onSeedAgentTaken?: () => void
}

export default function ChatView({ s, cfg, turn, studios, layout, onOpenMenu, onOpenVoice, speakText, routeKey, notify, projects = [], sharedSessions = null, onShare, sharePending = false, shareVersion = 0, seedAgent = null, onSeedAgentTaken }: ChatViewProps) {
  const { t, locale } = useI18n()
  const scrollRef = useRef<HTMLDivElement>(null)
  // true while a turn-rail jump animates: the scroll events of its first frames are still near the tail and must not re-arm following it
  const railJumpRef = useRef(false)
  const { messages, streaming, stickToBottomRef } = s
  // the released Unity Catalog skills of this chat (SK2): the "/" menu, the per-chat picker and what travels with a send
  const uc = useUcSkills(s.currentId)
  const slashSkills = useMemo(() => slashSkillsFrom(uc.list), [uc.list])
  // the footers of this chat are ONE table at the chat's precision (largest remainder; what no footer carries is a hidden line), so
  // they add up to the header chip. Only answers the ledger priced take part; a local or older answer keeps its own estimate.
  const chatCost = useChatCost(s.currentId != null ? String(s.currentId) : null)
  const footers = useMemo(() => {
    const items = messages.flatMap((m) => {
      const mm = m as { id?: string | number | null; role?: string; streaming?: boolean; turn_cost_usd?: number | null; cost_usd?: number | null }
      const usd = typeof mm.turn_cost_usd === 'number' ? mm.turn_cost_usd : mm.cost_usd
      return mm.role === 'assistant' && !mm.streaming && mm.id != null && typeof usd === 'number' ? [{ id: mm.id, usd }] : []
    })
    return reconcileFooters(items, { decimals: chatCost?.decimals, outsideUsd: chatCost?.outsideUsd })
  }, [messages, chatCost])
  // the agents this user can run: the `@` list and the picker section (none when the org policy turns the group off)
  const catalogAgents = useAgentCatalog(cfg.toolPolicy?.agents !== false)

  // MCP Apps (W4-5): a View's `ui/message` lands in the composer; the user reads it and presses Send (never auto-sent)
  useEffect(() => {
    const onPrefill = (e: Event) => {
      const text = (e as CustomEvent<{ text?: unknown }>).detail?.text
      if (typeof text !== 'string' || !text) return
      s.setInput(s.input ? `${s.input}\n${text}` : text)
      requestAnimationFrame(() => scrollRef.current?.parentElement?.querySelector('textarea')?.focus())
    }
    window.addEventListener('prism:composer-prefill', onPrefill)
    return () => window.removeEventListener('prism:composer-prefill', onPrefill)
  }, [s])
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onScroll = () => {
      const near = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_TO_BOTTOM_THRESHOLD
      stickToBottomRef.current = railJumpRef.current ? false : near
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [stickToBottomRef])

  const last = messages[messages.length - 1]

  // A chat that lives in a project is shared (W3-2): its author shows on each user
  // message, "<name> is answering…" shows while another member's turn runs, and
  // rewriting history needs manage or owner (the server refuses it otherwise).
  const currentSession = (sharedSessions || s.sessions).find((x) => String(x.id) === String(s.currentId))
  const projectId = currentSession?.project_id ?? null
  const projectName = projectId != null ? projects.find((p) => String(p.id) === String(projectId))?.name : null
  const shared = s.currentId != null && projectId != null
  const live = useSessionBusy({ sessionId: s.currentId, enabled: shared, streaming, email: cfg.email })
  // SH8: a chat shared LIVE (never a project chat, D88): the caller's role decides what she may do (design section 2)
  const liveChat = useLiveChat({ sessionId: s.currentId, streaming, email: cfg.email, version: shareVersion, onTurnFinished: s.refreshMessages })
  const access = chatAccess(liveChat.share)
  const [manageOpen, setManageOpen] = useState(false)
  useEffect(() => setManageOpen(false), [s.currentId])
  const canRewrite = (!shared || (live.role != null && can(live.role, 'edit'))) && access.rewrite
  // the settings controls (style, tools, model) are manage and up in a live chat
  const settingsLocked = streaming || !access.settings
  // the per-chat skill modes are the creator's alone on the server (a live manager gets 403 not_owner): in a live chat only the owner changes them
  const skillsLocked = access.live && access.role !== 'owner'
  // a message sent from the not-found screen starts a new chat: show it
  const missing = (s.missingId != null || !!s.loadError) && messages.length === 0
  const goHistory = () => s.openHistory()

  // The composer's "/" commands (components/Composer.jsx): /compactar and
  // /ajuda run inside the composer; everything else lands here.
  const setChatModel = (id: string) => {
    cfg.setModel(id)
    s.patchCurrent({ model: id })
  }
  // the style picker: the persona text is the chat's system prompt, saved on the open chat
  // A failed save puts the last CONFIRMED style back and says so, but only for the latest request of
  // the chat the user is still in: an older request that fails late must not undo a newer choice.
  const currentIdRef = useRef(s.currentId)
  currentIdRef.current = s.currentId
  const styleSeq = useRef(new Map<string, number>()) // chat id -> latest request number
  const styleConfirmed = useRef(new Map<string, { prompt: string; seq: number }>()) // chat id -> last style the server accepted
  const stylePending = useRef(new Map<string, Set<number>>()) // chat id -> request numbers still in flight
  const setChatStyle = async (prompt: string) => {
    const chat = String(s.currentId)
    const pending = stylePending.current.get(chat) ?? new Set<number>()
    stylePending.current.set(chat, pending)
    // with nothing in flight, what is shown is what the server has (Settings may have changed it since)
    if (pending.size === 0) styleConfirmed.current.set(chat, { prompt: s.systemPrompt, seq: 0 })
    const mine = (styleSeq.current.get(chat) ?? 0) + 1
    styleSeq.current.set(chat, mine)
    pending.add(mine)
    s.setSystemPrompt(prompt)
    const inChat = () => String(currentIdRef.current) === chat // after a chat switch nothing changes in the new chat
    try {
      await s.saveSystemPrompt(prompt)
      // the server accepted it, whichever request it is: it becomes the fallback (unless a newer accepted one already is)
      if (mine > (styleConfirmed.current.get(chat)?.seq ?? 0)) styleConfirmed.current.set(chat, { prompt, seq: mine })
      // nothing newer in flight: the picker shows what the server holds (this also undoes an earlier rollback, silently)
      if (inChat() && ![...pending].some((n) => n > mine)) s.setSystemPrompt(styleConfirmed.current.get(chat)!.prompt)
    } catch {
      // only the latest request reports and rolls back, right away: it never waits for another request
      if (styleSeq.current.get(chat) !== mine || !inChat()) return
      s.setSystemPrompt(styleConfirmed.current.get(chat)?.prompt ?? '')
      notify({ message: t('composer.style.saveFailed'), tone: 'error' })
    } finally {
      pending.delete(mine)
    }
  }
  // /cost: the details of this chat's and the month's spend; it never outlives the conversation it describes
  const [costSummary, setCostSummary] = useState<UsageSummary | null>(null)
  // each /cost request takes a ticket; changing chat (or asking again) voids the pending ones, so a late response
  // for the previous conversation is dropped instead of opening its dialog over this one
  const costTicket = useRef(0)
  useEffect(() => {
    costTicket.current += 1
    setCostSummary(null)
  }, [routeKey, s.currentId])
  const runCommand = (id: string, arg: string = '') => {
    if (id === 'new') return s.newChat()
    if (id === 'history') return s.openHistory()
    if (id === 'settings') return cfg.openSettings()
    if (id === 'skills') return cfg.openSettings('skills')
    if (id === 'model') {
      // a picked option passes the id; a typed "/model <text>" passes a query
      const q = normalizeSlash(arg.trim())
      const exact = cfg.models.find((m) => m.id === arg)
      const hits = exact ? [exact] : cfg.models.filter((m) => normalizeSlash(`${m.label || ''} ${m.id}`).includes(q))
      if (q && hits.length === 1) return setChatModel(hits[0]!.id) // hits.length === 1
      return notify(t(q ? 'composer.slash.model.noMatch' : 'composer.slash.model.pick', { q: arg.trim() }))
    }
    if (id === 'cost') {
      // the header no longer carries a cost chip (the sidebar shows the month): the details open in a dialog
      const q = s.currentId ? `?sessionId=${encodeURIComponent(s.currentId)}` : ''
      const ticket = ++costTicket.current
      return getJSON<UsageSummary>(`/api/usage/summary${q}`).then(
        (d) => {
          if (ticket === costTicket.current) setCostSummary(d)
        },
        () => {
          if (ticket === costTicket.current) notify({ message: t('sidebar.spendError'), tone: 'error' })
        }
      )
    }
    if (id === 'context') {
      const last = [...messages].reverse().find((m) => m.role === 'assistant' && (m.prompt_tokens ?? 0) > 0)
      return notify(
        last
          ? t('composer.slash.context.tokens', { n: Number(last.prompt_tokens).toLocaleString(locale) })
          : t('composer.slash.context.none')
      )
    }
  }

  // the topbar (W1-1): the project as a crumb, the artifact panel toggle and Share
  const anyStudioOpen = !!(studios.deckStudioId || studios.spreadsheetStudioId || studios.documentStudioId)
  const artifact = latestArtifact(messages)
  const closeStudios = () => {
    studios.closeDeck()
    studios.setSpreadsheetStudioId(null)
    studios.setDocumentStudioId(null)
  }
  const togglePanel = () => {
    if (anyStudioOpen || !artifact) return closeStudios()
    if (artifact.kind === 'deck') studios.openDeck(artifact.id)
    else if (artifact.kind === 'spreadsheet') studios.openSpreadsheet(artifact.id)
    else studios.openDocument(artifact.id)
  }
  const crumbs = shared && projectName ? [{ label: projectName, onClick: () => s.openProjects(String(projectId)) }] : undefined
  // a studio beside the chat leaves a narrow column: the thread reserves a left gutter for the turn rail (it would sit on the messages)
  const studioBeside = anyStudioOpen || layout.focused
  const panelToggle = anyStudioOpen || artifact ? { open: anyStudioOpen, onToggle: togglePanel } : null
  // a live manager is not the owner: Share opens the people of the live shares she manages (never above her rank); edit and view have none
  const managerShare = access.live && access.role === 'manage'
  const shareAction =
    (managerShare || (onShare && (!access.live || access.role === 'owner'))) && s.currentId != null && messages.length > 0 ? (
      <button
        type="button"
        onClick={managerShare ? () => setManageOpen(true) : onShare}
        data-topbar-share
        data-tour="share"
        aria-busy={sharePending}
        title={t('shell.shareTitle')}
        className="shrink-0 inline-flex items-center justify-center gap-1.5 min-h-9 [@media(pointer:coarse)]:min-h-11 min-w-9 [@media(pointer:coarse)]:min-w-11 px-2 rounded-control text-label font-semibold text-[var(--muted)] aria-busy:cursor-progress aria-busy:opacity-60 hover:bg-[var(--surface-3)] hover:text-[var(--text)] transition duration-fast"
      >
        <Icon.Users size={16} aria-hidden /> <span className="max-sm:sr-only">{t('shell.share')}</span>
      </button>
    ) : undefined

  // Home (an empty chat) centres the composer inside the welcome screen; a thread keeps it at the bottom
  const home = !s.loadingSession && !missing && messages.length === 0
  // a viewer of a live chat has nothing to type into (the server also answers 403 share_read_only); an editor sees her role and who sees what she asks
  const readOnlyLive = access.live && !access.post
  const composerNode = readOnlyLive ? (
    <LiveReadOnlyNotice owner={liveChat.owner} />
  ) : (
    <>
    {access.live && <LiveComposerHint access={access} />}
    <Composer
      value={s.input}
      onChange={s.setInput}
      onSend={(text: string, f: File[], o?: { skills?: (string | number)[]; agents?: string[] }) => turn.sendMessage(text, f, { skills: o?.skills, skillModes: uc.modes, agents: o?.agents })}
      agents={catalogAgents}
      chatKey={s.navKey}
      seedAgent={seedAgent}
      onSeedAgentTaken={onSeedAgentTaken}
      skills={slashSkills}
      onStop={turn.stop}
      streaming={streaming}
      files={s.files}
      setFiles={s.setFiles}
      supportedExt={cfg.supportedExt}
      mediaExt={cfg.mediaExt}
      archive={cfg.archive}
      onOpenVoice={onOpenVoice}
      onCommand={runCommand}
      models={cfg.models}
      onStartTemporary={s.currentEphemeral || streaming ? undefined : s.startTemporaryChat}
      sourceChips={<SourceChips tools={s.enabledTools} onChange={s.changeTools} disabled={settingsLocked} />}
      toolsButton={
        <ToolsPicker
          modelSupportsTools={cfg.models.find((m) => m.id === cfg.model)?.tools !== false}
          enabledTools={s.enabledTools}
          onChange={s.changeTools}
          disabled={settingsLocked}
          toolPolicy={cfg.toolPolicy}
          webSearchAvailable={cfg.webSearchAvailable}
          agents={catalogAgents}
          onOpenMcpSettings={() => cfg.openSettings('mcp')}
          placement="up"
        />
      }
      skillsButton={<UcSkillsPicker skills={uc.list} onChange={uc.setMode} onOpenSettings={() => cfg.openSettings('skills')} onFailed={() => notify({ message: t('ucskills.picker.saveFailed'), tone: 'error' })} disabled={streaming || skillsLocked} />}
      styleButton={<StylePicker value={s.systemPrompt} onChange={setChatStyle} onOpenSettings={() => cfg.openSettings()} disabled={settingsLocked} />}
      modelButton={<ModelPicker models={cfg.models} routing={cfg.routing} value={cfg.model as string} onChange={setChatModel} disabled={settingsLocked} placement="up" />}
    />
    </>
  )
  // the composer moves from the welcome screen to the bottom on the first message: keep the caret in it
  const wasHome = useRef(home)
  useEffect(() => {
    if (wasHome.current && !home && document.activeElement === document.body) requestAnimationFrame(() => scrollRef.current?.parentElement?.querySelector('textarea')?.focus())
    wasHome.current = home
  }, [home])
  // follow the tail of a thread; Home (empty chat) starts at its top: on a phone it is taller than the screen and
  // would otherwise scroll its greeting out of view
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (home) el.scrollTop = 0
    else if (stickToBottomRef.current) el.scrollTop = el.scrollHeight
  }, [messages, home, stickToBottomRef])
  // Home: "start in a project" keeps what was typed (starting in a project resets the draft otherwise)
  const startInProject = (id: number | null) => {
    if (id == null) return s.clearPendingProject()
    const { input, files } = s
    // the navigation asks the studios first: the draft is carried over only when the new chat really opened
    void s.newChatInProject(id).then((went) => {
      if (!went) return
      s.setInput(input)
      s.setFiles(files)
    })
  }
  const recents = s.sessions.filter((x) => !x.ephemeral).map((x) => ({ id: x.id, title: x.title ?? '', updatedAt: (x as { updated_at?: string }).updated_at ?? '' }))

  return (
    <main
      className={`flex-1 flex flex-col min-w-0 ${
        // manual HTML Edit mode hides the chat entirely so the slide gets the full row
        layout.deckEditFullscreen ? 'hidden' : ''
      } ${
        // focus mode: the chat column scales with the window (32%) instead of
        // a fixed 380px, so the composer isn't cramped on big screens
        layout.focused ? 'md:flex-none md:w-[clamp(400px,32%,560px)] md:border-r md:border-[var(--border)]' : ''
      }`}
    >
      {/* the page's heading while a thread is open: Home and the not-found screen carry their own; the topbar title is not a heading */}
      {!home && !missing && <h1 className="sr-only">{s.currentTitle || t('shell.chatHeading')}</h1>}
      <Header cfg={cfg} s={s} layout={layout} onOpenMenu={onOpenMenu} routeKey={routeKey} crumbs={crumbs} panelToggle={panelToggle} onOpenCost={setCostSummary} actions={shareAction} />
      {shared && <ProjectChatBar projectName={projectName} answeringBy={live.answeringBy} />}
      {access.live && <LiveChatBar access={access} answeringBy={liveChat.answeringBy} />}
      {manageOpen && (
        <div className="relative z-dialog">
          <ShareDialog source={{ kind: 'chat', sessionId: String(s.currentId) }} manageOnly onClose={() => setManageOpen(false)} />
        </div>
      )}
      {costSummary && <CostDialog summary={costSummary} onClose={() => setCostSummary(null)} />}

      <TableExportTitleContext.Provider value={currentSession?.title || ''}>
      <div className="relative flex-1 min-h-0 flex flex-col">
      <div ref={scrollRef} className="flex-1 overflow-y-auto">
        {s.loadingSession ? (
          <SessionSkeleton />
        ) : missing ? (
          <NotFound error={s.loadError} onRetry={s.retryLoad} onHistory={goHistory} onNewChat={s.newChat} />
        ) : messages.length === 0 ? (
          <Welcome
            email={cfg.email}
            projects={projects.map((p) => ({ id: Number(p.id), name: p.name }))}
            onStartInProject={startInProject}
            selectedProjectId={s.pendingProjectId != null ? Number(s.pendingProjectId) : null}
            composer={composerNode}
            recents={recents}
            onOpenRecent={s.openSession}
            // a starter fills the composer and puts the caret there to finish the sentence
            onPick={(text: string) => (s.setInput(text), requestAnimationFrame(() => scrollRef.current?.parentElement?.querySelector('textarea')?.focus()))}
          />
        ) : (
          <ErrorBoundary variant="message" resetKey={s.currentId}>
            <div className={`max-w-3xl mx-auto px-4 py-6 space-y-6 ${studioBeside ? 'md:pl-9' : ''}`}>
              {/* h1 (above) → h2 → the h3 of blocks inside answers: no skipped level */}
              <h2 className="sr-only">{t('shell.chatMessages')}</h2>
              {messages.map((m: ChatMessage, i: number) => {
                // stable id keys keep React from re-mounting bubbles as the list
                // grows; index only for local rows without a server id yet
                const key = m.id ?? `local-${i}`
                if (m.role === COMPACTION_ROLE) return <CompactionDivider key={key} compaction={m.compaction} />
                const failed = m.role === 'assistant' && m.error && !m.streaming
                const bare = failed && !(m.content || '').trim() && !m.blocks?.length
                const prompt = failed ? [...messages.slice(0, i)].reverse().find((x) => x.role === 'user')?.content : ''
                return (
                  <div key={key} data-turn={m.role === 'user' ? key : undefined} className="space-y-3">
                    {!bare && (
                      <ErrorBoundary variant="message" resetKey={`${m.id}:${m.content?.length || 0}`}>
                        <Message
                          msg={m as unknown as ComponentProps<typeof Message>['msg']} // type-only: a local row may lack the numeric id; callers guard it
                          models={cfg.models}
                          costText={m.id != null ? footers.get(m.id as string | number) : undefined}
                          streaming={m.streaming}
                          onSpeak={speakText}
                          // a local row (failed before the server stored it) has no id to regenerate
                          canRegenerate={canRewrite && !streaming && m.role === 'assistant' && m.id != null}
                          onRegenerate={turn.regenerateMessage}
                          onSwitchVariant={turn.switchVariant}
                          onEditUser={canRewrite ? turn.editUserMessage : undefined}
                          author={shared && m.role === 'user' ? m.sent_by : null}
                          onOpenDeck={studios.openDeck as (id: unknown) => void}
                          onOpenSpreadsheet={studios.openSpreadsheet as (id: unknown) => void}
                          onOpenDocument={studios.openDocument as (id: unknown) => void}
                          // a questions block answers by rewriting history (manage and up in a live chat): below it, it reads as answered text
                          isLatest={i === messages.length - 1 && !streaming && access.rewrite}
                          onSubmitAnswers={access.rewrite ? turn.submitQuestionAnswers : undefined}
                        />
                      </ErrorBoundary>
                    )}
                    {failed && <TurnError error={m.error!} prompt={prompt} disabled={streaming} onRetry={() => turn.retryTurn(i)} />}
                  </div>
                )
              })}
              {/* Recovery: the thread ends on a user message with no assistant
                  reply (server crashed / token expired mid-generation). There's
                  no assistant bubble to regenerate, so offer to produce the
                  missing answer instead of leaving the user stuck. */}
              {/* the run was cut off by the server (restart, crash): what was written is kept, and Continue picks the turn up from there */}
              {!streaming && turn.interrupted && (
                <div data-turn-interrupted className="flex flex-col items-center gap-2 py-2 text-center animate-fade-in">
                  <p className="text-body text-[var(--muted)]">{t('turn.interrupted')}</p>
                  {last?.role === 'user' && (
                    <button
                      type="button"
                      onClick={turn.continueMessage}
                      className="inline-flex items-center gap-2 min-h-11 px-4 rounded-control bg-action text-on-action text-body font-semibold hover:brightness-110 transition duration-fast"
                    >
                      <Icon.Play size={15} /> {t('message.continue')}
                    </button>
                  )}
                </div>
              )}
              {/* a Stop that never got an answer from the server: the run may still finish there, and the thread shows it when the chat is opened again */}
              {!streaming && turn.stopUnconfirmed && (
                <div data-turn-unconfirmed role="alert" className="flex flex-col items-center gap-2 py-2 text-center animate-fade-in">
                  <p className="text-body text-[var(--muted)]">{t('turn.stopUnconfirmed')}</p>
                </div>
              )}
              {!streaming && !turn.interrupted && !turn.stopUnconfirmed && last?.role === 'user' && (
                <div className="flex flex-col items-center gap-2 py-2 text-center animate-fade-in">
                  <p className="text-body text-[var(--muted)]">{t('chat.unanswered')}</p>
                  <button
                    type="button"
                    onClick={turn.continueMessage}
                    className="inline-flex items-center gap-2 min-h-11 px-4 rounded-control bg-action text-on-action text-body font-semibold hover:brightness-110 transition duration-fast"
                  >
                    <Icon.Regenerate size={15} /> {t('chat.generateAnswer')}
                  </button>
                </div>
              )}
            </div>
          </ErrorBoundary>
        )}
      </div>
      {!home && !missing && !s.loadingSession && <TurnRail scrollRef={scrollRef} messages={messages} stickToBottomRef={stickToBottomRef} jumpingRef={railJumpRef} />}
      </div>
      </TableExportTitleContext.Provider>

      {/* the composer area is its own stacking context above the scrolling chat (sticky table headers sit at z-raised), so its focus ring and menus are never painted over */}
      {!home && (
        <div className="shrink-0 pb-2 relative z-sticky">
          <div className={`max-w-3xl mx-auto ${studioBeside ? "px-4" : ""}`}>{composerNode}</div>
        </div>
      )}
    </main>
  )
}
