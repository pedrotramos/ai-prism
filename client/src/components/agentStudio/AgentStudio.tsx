import './locale.ts'
import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from 'react'
import type { MutableRefObject } from 'react'
import * as Icon from '../Icons.tsx'
import { useI18n } from '../../lib/i18n.tsx'
import { dangerBtn, ghostBtn, inputCls, primaryBtn } from '../projects/ui.tsx'
import Canvas from './Canvas.tsx'
import Inspector from './Inspector.tsx'
import Palette from './Palette.tsx'
import RunPanel from './RunPanel.tsx'
import Versions from './Versions.tsx'
import ShareDialog from './ShareDialog.tsx'
import { useStudioTour } from './StudioTour.tsx'
import { useModalDialog } from '../../lib/useModalDialog.ts'
import { StudioApiError, studioApi } from './studioApi.ts'
import type { AgentDetail, VersionRow } from './studioApi.ts'
import { addNode, classifyApiError, connect, errorsByNode, initialRun, layoutMissing, reapplyWithConflicts, reduceRun, removeNode, sameGraph } from './studioLogic.ts'
import type { Graph, GraphError, NodeCatalog } from './studioLogic.ts'

// The Agent Studio page (#/agents/studio/:id): palette | canvas | inspector, run and versions. The server owns every rule (POST /validate, the CAS on
// save and publish); this file keeps the draft, shows what the server said ON the node it is about, and recovers from a 409 by reloading the other
// person's draft and putting this editor's own changes back on top ("reload and reapply").

type Tab = 'inspector' | 'run' | 'versions'
type Load = { status: 'loading' } | { status: 'ready' } | { status: 'gone' } | { status: 'disabled' } | { status: 'error' }
type Save = { status: 'idle' } | { status: 'saving' } | { status: 'saved'; version: number } | { status: 'conflict' } | { status: 'invalid' } | { status: 'error' }

interface Props {
  id: string
  onBack: () => void
  onOpenMenu: () => void
  /** called when the owner opens the sharing dialog (the dialog itself belongs to the Studio: only an owner may share) */
  onShare?: (id: string) => void
  /** The Shell's registry of "the screen that holds unsaved work" (useSessions viewLeaveRef): every way out of the Studio asks through it. */
  leaveRef?: MutableRefObject<ViewLeaveHandle | null>
}
export interface ViewLeaveHandle {
  dirty: () => boolean
  /** resolves true when the person chose to discard the unsaved changes */
  confirm: () => Promise<boolean>
}

/** "Leave without saving?": the Studio's own prompt (focus moves in, Tab wraps, Esc keeps editing). */
function LeaveDialog({ onAnswer }: { onAnswer: (discard: boolean) => void }) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useModalDialog(ref, { onClose: () => onAnswer(false), initialFocus: (el) => el.querySelector<HTMLElement>('[data-leave-keep]') })
  return (
    <div className="fixed inset-0 z-modal grid place-items-center bg-scrim p-4">
      <div ref={ref} role="alertdialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-sm rounded-card border border-[var(--border)] bg-raised p-5 shadow-modal space-y-3" data-leave-dialog>
        <h2 id={titleId} className="text-body font-semibold text-[var(--text)]">
          {t('agentStudio.leave.title')}
        </h2>
        <p className="text-label text-[var(--muted)]">{t('agentStudio.leave.body')}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={ghostBtn} onClick={() => onAnswer(true)} data-leave-discard>
            {t('agentStudio.leave.discard')}
          </button>
          <button type="button" className={primaryBtn} onClick={() => onAnswer(false)} data-leave-keep>
            {t('agentStudio.leave.keep')}
          </button>
        </div>
      </div>
    </div>
  )
}

const VALIDATE_DELAY_MS = 350

export default function AgentStudio({ id, onBack, onOpenMenu, onShare, leaveRef }: Props) {
  const { t, locale } = useI18n()
  const uid = useId()
  const [load, setLoad] = useState<Load>({ status: 'loading' })
  const [catalog, setCatalog] = useState<NodeCatalog | null>(null)
  const [detail, setDetail] = useState<AgentDetail | null>(null)
  const [graph, setGraph] = useState<Graph>({ nodes: [], edges: [] })
  const [base, setBase] = useState<Graph>({ nodes: [], edges: [] })
  const [revision, setRevision] = useState(1) // the metadata revision (PATCH)
  const [latestVersion, setLatestVersion] = useState(0) // the newest saved version: the base of the next save
  const [kept, setKept] = useState<string[]>([]) // fields both sides changed in the last reapply: mine was kept
  const [shareOpen, setShareOpen] = useState(false)
  const [leave, setLeave] = useState<{ resolve: (discard: boolean) => void } | null>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [saved, setSaved] = useState({ name: '', description: '' })
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>('inspector')
  const [focusToken, setFocusToken] = useState(0)
  const [errors, setErrors] = useState<GraphError[]>([])
  const [validating, setValidating] = useState(false)
  const [save, setSave] = useState<Save>({ status: 'idle' })
  const [notice, setNotice] = useState('')
  const [versions, setVersions] = useState<VersionRow[]>([])
  const [versionsLoading, setVersionsLoading] = useState(false)
  const [published, setPublished] = useState<number | null>(null)
  const [pickedVersion, setPickedVersion] = useState<number | null>(null)
  const [publishing, setPublishing] = useState(false)
  const [run, dispatch] = useReducer(reduceRun, undefined, initialRun)
  const [runInput, setRunInput] = useState('')
  const [runProblem, setRunProblem] = useState<string | null>(null)
  const [runBusy, setRunBusy] = useState(false)
  const abort = useRef<AbortController | null>(null)
  const alive = useRef(true)
  const runIdRef = useRef<number | null>(null)
  runIdRef.current = run.runId
  const approvalRef = useRef(run.approval)
  approvalRef.current = run.approval

  const dirty = load.status === 'ready' && (!sameGraph(graph, base) || name.trim() !== saved.name || description !== saved.description)
  // a draft that was never saved as a version (an agent created with a graph, or copied) has nothing to run or publish yet
  const needsFirstSave = load.status === 'ready' && latestVersion === 0 && graph.nodes.length > 0
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty

  // ---- loading -------------------------------------------------------------------------------------------------------------------------
  const apply = useCallback((d: AgentDetail) => {
    const laid = layoutMissing(d.draftGraph ?? { nodes: [], edges: [] })
    setDetail(d)
    setGraph(laid)
    setBase(laid)
    setRevision(d.revision)
    setLatestVersion(d.latestVersion ?? 0)
    setName(d.agent.name)
    setDescription(d.agent.description ?? '')
    setSaved({ name: d.agent.name, description: d.agent.description ?? '' })
    setPublished(d.publishedVersion ?? null)
  }, [])

  const loadVersions = useCallback(async () => {
    setVersionsLoading(true)
    try {
      const r = await studioApi.versions(id)
      if (!alive.current) return
      setVersions(r.versions)
      if (r.publishedVersion !== undefined) setPublished(r.publishedVersion)
    } catch {
      /* the list stays as it was; publishing again refreshes it */
    } finally {
      if (alive.current) setVersionsLoading(false)
    }
  }, [id])

  useEffect(() => {
    alive.current = true
    const ac = new AbortController()
    setLoad({ status: 'loading' })
    Promise.all([studioApi.catalog(ac.signal), studioApi.get(id, ac.signal)])
      .then(([c, d]) => {
        if (ac.signal.aborted) return
        setCatalog(c)
        apply(d)
        setLoad({ status: 'ready' })
        void loadVersions()
      })
      .catch((e) => {
        if (ac.signal.aborted) return
        const p = classifyApiError(e)
        setLoad({ status: p.kind === 'gone' ? 'gone' : p.kind === 'disabled' ? 'disabled' : 'error' })
      })
    return () => {
      alive.current = false
      ac.abort()
      abort.current?.abort() // leaving the page stops a run in flight (the server stops spending when the stream closes)
    }
  }, [id, apply, loadVersions])

  // an unsaved draft is not thrown away by closing the tab without a question
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current) e.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])

  // ---- validation, live ----------------------------------------------------------------------------------------------------------------
  const seq = useRef(0)
  useEffect(() => {
    if (load.status !== 'ready') return
    if (graph.nodes.length === 0 && graph.edges.length === 0) {
      setErrors([])
      return
    }
    const mine = ++seq.current
    setValidating(true)
    const ac = new AbortController()
    const timer = setTimeout(() => {
      studioApi
        .validate(graph, ac.signal)
        .then((r) => {
          if (mine === seq.current) setErrors(r.errors)
        })
        .catch(() => {
          /* a failed check keeps the last answer; saving asks the server again */
        })
        .finally(() => {
          if (mine === seq.current) setValidating(false)
        })
    }, VALIDATE_DELAY_MS)
    return () => {
      clearTimeout(timer)
      ac.abort()
    }
  }, [graph, load.status])

  const msg = useCallback(
    (code: string) => {
      const k = `agentStudio.err.${code}`
      const v = t(k)
      return v === k ? t('agentStudio.err.generic', { code }) : v
    },
    [t]
  )
  const { byNode, general } = useMemo(() => errorsByNode(errors), [errors])
  const nodeErrors = useMemo(() => new Map([...byNode].map(([n, codes]) => [n, codes.map(msg)])), [byNode, msg])
  const problemCount = errors.length
  const stepsMap = useMemo(() => new Map(run.status === 'idle' ? [] : run.steps.map((s) => [s.nodeId, s])), [run.status, run.steps])

  // ---- editing -------------------------------------------------------------------------------------------------------------------------
  const say = (m: string) => setNotice(m)
  const addAt = (type: string, at?: { x: number; y: number }) => {
    if (!catalog) return
    const r = addNode(graph, type, catalog, at)
    if (!r) return say(t('agentStudio.notice.cannotAdd'))
    setGraph(r.graph)
    setSelectedId(r.id)
    setTab('inspector')
    setFocusToken((n) => n + 1)
    say(t('agentStudio.notice.added', { name: t(`agentStudio.node.${type}`), id: r.id }))
  }
  const selected = graph.nodes.find((n) => n.id === selectedId) ?? null
  const updateConfig = (config: Record<string, unknown>) => selected && setGraph((g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === selected.id ? { ...n, config } : n)) }))
  const removeSelected = () => {
    if (!selected) return
    setGraph((g) => removeNode(g, selected.id))
    say(t('agentStudio.notice.removed', { id: selected.id }))
    setSelectedId(null)
  }
  const connectNodes = (source: string, target: string, handle: string | null) => {
    if (!catalog) return
    const next = connect(graph, { source, target, sourceHandle: handle }, catalog)
    if (!next) return say(t('agentStudio.notice.cannotConnect'))
    setGraph(next)
    say(t('agentStudio.notice.connected', { from: source, to: target }))
  }

  // ---- save, publish, conflict ---------------------------------------------------------------------------------------------------------
  const problemFrom = (e: unknown): 'conflict' | 'invalid' | 'error' => {
    const p = classifyApiError(e)
    if (p.kind === 'conflict') {
      setSave({ status: 'conflict' })
      return 'conflict'
    }
    if (p.kind === 'invalid') {
      setErrors(p.errors)
      setSave({ status: 'invalid' })
      return 'invalid'
    }
    setSave({ status: 'error' })
    return 'error'
  }

  /** Saves the name and description (PATCH on the revision) and the graph as the NEXT version (PUT on the latest version held); resolves with the version the draft is at, or null when it did not go through (the state says why). */
  const saveDraft = useCallback(async (): Promise<number | null> => {
    setSave({ status: 'saving' })
    let rev = revision
    let ver = latestVersion
    try {
      if (name.trim() !== saved.name || description !== saved.description) {
        if (!name.trim()) {
          setSave({ status: 'error' })
          return null
        }
        const r = await studioApi.patch(id, { name: name.trim(), description, revision: rev })
        rev = r.revision
        setRevision(rev)
        setSaved({ name: r.name, description: r.description })
        setName(r.name)
      }
      if (!sameGraph(graph, base) || (ver === 0 && graph.nodes.length > 0)) {
        const r = await studioApi.saveGraph(id, graph, ver)
        ver = r.version
        setLatestVersion(ver)
        setBase(graph)
        void loadVersions()
      }
      setSave({ status: 'saved', version: ver })
      say(t('agentStudio.notice.saved', { n: ver }))
      return ver
    } catch (e) {
      if (!alive.current) return null
      problemFrom(e)
      return null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, revision, latestVersion, name, description, saved, graph, base, t, loadVersions])

  const reload = async (keepMine: boolean) => {
    try {
      const d = await studioApi.get(id)
      const theirs = layoutMissing(d.draftGraph ?? { nodes: [], edges: [] })
      const m = keepMine ? reapplyWithConflicts(base, graph, theirs) : { graph: theirs, conflicts: [] }
      const nameBothChanged = keepMine && name !== saved.name && d.agent.name !== saved.name && name !== d.agent.name
      const descBothChanged = keepMine && description !== saved.description && (d.agent.description ?? '') !== saved.description && description !== (d.agent.description ?? '')
      setDetail(d)
      setBase(theirs)
      setGraph(m.graph)
      setRevision(d.revision)
      setLatestVersion(d.latestVersion ?? 0)
      setPublished(d.publishedVersion ?? null)
      setSaved({ name: d.agent.name, description: d.agent.description ?? '' })
      setName(keepMine && name !== saved.name ? name : d.agent.name)
      setDescription(keepMine && description !== saved.description ? description : (d.agent.description ?? ''))
      setKept([...m.conflicts.map((c) => (c.field === '*' ? c.nodeId : `${c.nodeId}.${c.field}`)), ...(nameBothChanged ? [t('agentStudio.name.label')] : []), ...(descBothChanged ? [t('agentStudio.settings.description')] : [])])
      setSave({ status: 'idle' })
      if (selectedId && !m.graph.nodes.some((n) => n.id === selectedId)) setSelectedId(null)
      say(t(keepMine ? 'agentStudio.notice.reapplied' : 'agentStudio.notice.reloaded'))
      void loadVersions()
    } catch {
      setSave({ status: 'error' })
    }
  }

  /** Pins a saved version as the published one: `v` when given, else the latest (saved first when the canvas has changes). It never makes a version by itself. */
  const publish = async (v?: number) => {
    if (!catalog) return
    setPublishing(true)
    try {
      let target: number | null = v ?? null
      if (target === null) {
        target = dirty || needsFirstSave ? await saveDraft() : latestVersion
        if (!target) return
      }
      const out = await studioApi.publish(id, target)
      setPublished(out.publishedVersion)
      say(t('agentStudio.notice.published', { n: out.publishedVersion }))
      await loadVersions()
    } catch (e) {
      if (alive.current) problemFrom(e)
    } finally {
      if (alive.current) setPublishing(false)
    }
  }

  const loadVersion = async (v: number) => {
    try {
      const r = await studioApi.version(id, v)
      setGraph(layoutMissing(r.graph))
      setSelectedId(null)
      setTab('inspector')
      say(t('agentStudio.notice.loadedVersion', { n: v }))
    } catch {
      say(t('agentStudio.notice.loadFailed'))
    }
  }

  // ---- run -----------------------------------------------------------------------------------------------------------------------------
  // a run executes a SAVED version: the one picked in Versions, else the latest saved. The owner and the editor may run any version, published or not.
  const runVersion = pickedVersion ?? (latestVersion > 0 ? latestVersion : null)
  const saveFirst = pickedVersion === null && (dirty || needsFirstSave)
  const startRun = async () => {
    if ((!runVersion && !saveFirst) || !runInput.trim()) return
    setRunProblem(null)
    setRunBusy(true)
    setTab('run')
    let version = runVersion
    if (saveFirst) {
      // unsaved edits are never run silently as an older version: they are saved first, as the next version
      version = await saveDraft()
      if (!version) return void setRunBusy(false)
    }
    const ac = new AbortController()
    abort.current = ac
    dispatch({ type: 'run.start', runId: null })
    let ended = false
    try {
      await studioApi.run(
        id,
        { input: runInput, version: version!, lang: locale },
        (e) => {
          if (e.type === 'run.end') {
            ended = true
            setRunBusy(false) // the run is over when the server says so, not when the connection closes
          }
          dispatch(e)
        },
        ac.signal
      )
      if (!ended && alive.current) dispatch({ type: 'run.end', status: 'failed', output: '', costUsd: null, errorCode: 'connection', message: t('agentStudio.run.cut') })
    } catch (e) {
      if (!alive.current || ac.signal.aborted) return
      if (e instanceof StudioApiError) {
        dispatch({ type: 'reset' })
        const p = classifyApiError(e)
        setRunProblem(p.kind === 'busy' ? t('agentStudio.run.busy') : p.kind === 'not_published' ? t('agentStudio.run.noVersion') : p.kind === 'invalid' ? t('agentStudio.run.invalid') : t('agentStudio.run.failedGeneric'))
      } else dispatch({ type: 'run.end', status: 'failed', output: '', costUsd: null, errorCode: 'connection', message: t('agentStudio.run.cut') })
    } finally {
      if (alive.current) setRunBusy(false)
      if (abort.current === ac) abort.current = null
    }
  }
  const cancelRun = () => {
    if (runIdRef.current) void studioApi.cancel(runIdRef.current).catch(() => abort.current?.abort())
    else abort.current?.abort()
  }
  const decide = async (d: 'approve' | 'reject') => {
    const ap = approvalRef.current
    if (!runIdRef.current || !ap) return
    try {
      await studioApi.approve(runIdRef.current, d, ap.stepId)
    } catch (e) {
      if (!(e instanceof StudioApiError && e.status === 409)) setRunProblem(t('agentStudio.run.failedGeneric')) // 409 = the run already moved on
    }
    dispatch({ type: 'approval.sent' })
  }

  // ---- the tour and the tabs -----------------------------------------------------------------------------------------------------------
  const tour = useStudioTour(load.status === 'ready')
  const tabs: Tab[] = ['inspector', 'run', 'versions']
  const onTabKey = (e: React.KeyboardEvent, cur: Tab) => {
    const i = tabs.indexOf(cur)
    const to = e.key === 'ArrowRight' ? tabs[(i + 1) % 3] : e.key === 'ArrowLeft' ? tabs[(i + 2) % 3] : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[2] : null
    if (!to) return
    e.preventDefault()
    setTab(to)
    document.getElementById(`${uid}-tab-${to}`)?.focus()
  }
  // every way out (this button, the sidebar, Back) asks through the Shell's registry; the prompt below is the Studio's own
  const goBack = onBack
  const confirmLeave = useCallback(() => new Promise<boolean>((resolve) => setLeave({ resolve })), [])
  const answerLeave = (discard: boolean) => {
    setLeave((cur) => {
      cur?.resolve(discard)
      return null
    })
  }
  useEffect(() => {
    if (!leaveRef) return
    const handle: ViewLeaveHandle = { dirty: () => dirtyRef.current, confirm: confirmLeave }
    leaveRef.current = handle
    return () => {
      if (leaveRef.current === handle) leaveRef.current = null
    }
  }, [leaveRef, confirmLeave])
  const leaveRefState = useRef(leave)
  leaveRefState.current = leave
  useEffect(() => () => leaveRefState.current?.resolve(false), [])

  const header = (
    <header className="shrink-0 min-h-14 flex flex-wrap items-center gap-2 px-2 md:px-4 py-1.5 border-b border-[var(--border)]">
      <h1 className="sr-only">{t('agentStudio.title')}</h1>
      <button type="button" onClick={onOpenMenu} className="md:hidden grid place-items-center min-w-11 min-h-11 rounded-control text-[var(--muted)] hover:bg-[var(--surface-3)]" aria-label={t('shell.openMenu')} title={t('shell.openMenu')}>
        <Icon.Menu size={20} />
      </button>
      <button type="button" onClick={goBack} className={`${ghostBtn} border-transparent bg-transparent`}>
        <Icon.ChevronLeft size={16} /> {t('agentStudio.back')}
      </button>
      {load.status === 'ready' && (
        <>
          <div className="studio-name flex-1 max-w-md">
            <label htmlFor={`${uid}-name`} className="sr-only">
              {t('agentStudio.name.label')}
            </label>
            <input id={`${uid}-name`} className={`${inputCls} font-semibold`} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} data-agent-name />
          </div>
          <span className="text-label text-[var(--muted)]" data-save-state>
            {save.status === 'saving' ? t('agentStudio.save.saving') : dirty ? t('agentStudio.save.dirty') : save.status === 'saved' ? t('agentStudio.save.saved', { n: save.version }) : t('agentStudio.save.clean')}
            {validating ? ` · ${t('agentStudio.validating')}` : problemCount ? ` · ${t('agentStudio.problems', { n: problemCount })}` : ''}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-2" data-tour="studio-save">
            <button type="button" className={ghostBtn} onClick={tour.start} data-studio-tour>
              <Icon.Info size={16} /> {t('agentStudio.tour.button')}
            </button>
            {detail?.access === 'owner' && (
              <button
                type="button"
                className={ghostBtn}
                onClick={() => {
                  onShare?.(id)
                  setShareOpen(true)
                }}
                data-share-hook
              >
                <Icon.Users size={16} /> {t('agentStudio.share')}
              </button>
            )}
            <button type="button" className={primaryBtn} onClick={() => void saveDraft()} disabled={(!dirty && !needsFirstSave) || save.status === 'saving'} data-save>
              <Icon.Check size={16} /> {t('agentStudio.save.button')}
            </button>
          </div>
        </>
      )}
    </header>
  )

  if (load.status !== 'ready' || !catalog || !detail) {
    return (
      <main aria-label={t('agentStudio.title')} className="flex-1 min-w-0 flex flex-col overflow-y-auto" data-studio-page>
        {header}
        <div className="w-full max-w-xl mx-auto px-4 py-10 text-center space-y-3">
          {load.status === 'loading' && (
            <p role="status" className="text-body text-[var(--muted)]">
              {t('agentStudio.loading')}
            </p>
          )}
          {load.status !== 'loading' && (
            <div role="alert" className="rounded-card border border-[var(--border)] bg-[var(--danger-soft)] px-4 py-6">
              <p className="text-body font-medium text-[var(--text)]">{t(`agentStudio.load.${load.status}`)}</p>
              <p className="mt-1 text-label text-[var(--muted)]">{t(`agentStudio.load.${load.status}Hint`)}</p>
            </div>
          )}
        </div>
      </main>
    )
  }

  const generalMsgs = general.map((e) => msg(e.code))
  return (
    <main aria-label={t('agentStudio.title')} className="flex-1 min-w-0 min-h-0 flex flex-col" data-studio-page>
      {header}
      <p role="status" aria-live="polite" className="sr-only" data-studio-announce>
        {notice}
      </p>
      {kept.length > 0 && (
        <div role="status" className="shrink-0 mx-3 md:mx-4 mt-2 flex flex-wrap items-center gap-2 rounded-control border border-[var(--warning)] bg-[var(--warning-soft)] px-3 py-2 text-label text-[var(--text)]" data-kept>
          <span className="min-w-0 flex-1">{t('agentStudio.conflict.kept', { list: kept.join(', ') })}</span>
          <button type="button" className={ghostBtn} onClick={() => setKept([])}>
            {t('agentStudio.conflict.dismiss')}
          </button>
        </div>
      )}
      {(save.status === 'conflict' || save.status === 'invalid' || save.status === 'error' || generalMsgs.length > 0) && (
        <div className="shrink-0 px-3 md:px-4 py-2 space-y-2 border-b border-[var(--border)]">
          {save.status === 'conflict' && (
            <div role="alert" className="flex flex-wrap items-center gap-2 rounded-control border border-[var(--warning)] bg-[var(--warning-soft)] px-3 py-2 text-label text-[var(--text)]" data-conflict>
              <span className="min-w-0 flex-1">{t('agentStudio.conflict.text')}</span>
              <button type="button" className={primaryBtn} onClick={() => void reload(true)} data-reapply>
                {t('agentStudio.conflict.reapply')}
              </button>
              <button type="button" className={ghostBtn} onClick={() => void reload(false)}>
                {t('agentStudio.conflict.discard')}
              </button>
            </div>
          )}
          {save.status === 'invalid' && (
            <p role="alert" className="rounded-control border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-label text-[var(--danger)]">
              {t('agentStudio.save.invalid')}
            </p>
          )}
          {save.status === 'error' && (
            <p role="alert" className="rounded-control border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-label text-[var(--danger)]">
              {t('agentStudio.save.error')}
            </p>
          )}
          {generalMsgs.length > 0 && (
            <ul className="text-label text-[var(--danger)] list-disc pl-5" aria-label={t('agentStudio.problems.general')} data-general-errors>
              {generalMsgs.map((m, i) => (
                <li key={i}>{m}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="studio-body flex-1 min-h-0 flex flex-col">
        <div className="lg:border-r border-[var(--border)] max-lg:max-h-56 max-lg:border-b min-h-0 overflow-y-auto bg-surface">
          <Palette catalog={catalog} graph={graph} onAdd={(type) => addAt(type)} />
        </div>
        <div className="studio-canvas flex-1 relative">
          {graph.nodes.length === 0 && (
            <p className="absolute inset-x-0 top-4 z-10 mx-auto w-fit max-w-[90%] rounded-control border border-dashed border-[var(--border)] bg-raised px-4 py-2 text-label text-[var(--muted)] pointer-events-none text-center" data-empty-canvas>
              {t('agentStudio.canvas.empty')}
            </p>
          )}
          <Canvas
            graph={graph}
            catalog={catalog}
            selectedId={selectedId}
            nodeErrors={nodeErrors}
            steps={stepsMap}
            onChange={setGraph}
            onSelect={(n) => {
              setSelectedId(n)
              if (n) setTab((cur) => (cur === 'versions' ? 'inspector' : cur === 'run' ? cur : 'inspector'))
            }}
            onAdd={(type, at) => addAt(type, at)}
            onRefuse={() => say(t('agentStudio.notice.cannotConnect'))}
          />
        </div>
        <aside className="studio-aside lg:border-l border-[var(--border)] max-lg:border-t min-h-0 flex flex-col bg-surface" aria-label={t('agentStudio.panel.label')}>
          <div role="tablist" aria-label={t('agentStudio.panel.label')} data-tour="studio-panel" className="shrink-0 flex border-b border-[var(--border)]">
            {tabs.map((k) => (
              <button
                key={k}
                id={`${uid}-tab-${k}`}
                type="button"
                role="tab"
                aria-selected={tab === k}
                aria-controls={`${uid}-panel-${k}`}
                tabIndex={tab === k ? 0 : -1}
                data-tour={k === 'run' ? 'studio-run-tab' : undefined}
                onClick={() => setTab(k)}
                onKeyDown={(e) => onTabKey(e, k)}
                className={`flex-1 min-h-11 px-2 text-label font-semibold border-b-2 ${tab === k ? 'border-[var(--accent)] text-[var(--text)]' : 'border-transparent text-[var(--muted)] hover:text-[var(--text)]'} focus-visible:outline-2 focus-visible:outline-[var(--accent)]`}
              >
                {t(`agentStudio.tab.${k}`)}
              </button>
            ))}
          </div>
          <div id={`${uid}-panel-${tab}`} role="tabpanel" aria-labelledby={`${uid}-tab-${tab}`} className="flex-1 min-h-0 overflow-y-auto">
            {tab === 'inspector' &&
              (selected ? (
                <Inspector node={selected} graph={graph} catalog={catalog} errors={nodeErrors.get(selected.id) ?? []} focusToken={focusToken} onConfig={updateConfig} onGraph={setGraph} onConnect={connectNodes} onRemove={removeSelected} />
              ) : (
                <div className="p-3 space-y-3" data-agent-settings>
                  <h2 className="text-body font-semibold text-[var(--text)]">{t('agentStudio.settings.title')}</h2>
                  <div className="space-y-1">
                    <label htmlFor={`${uid}-desc`} className="block text-label font-semibold text-[var(--text)]">
                      {t('agentStudio.settings.description')}
                    </label>
                    <textarea id={`${uid}-desc`} rows={4} maxLength={500} className={`${inputCls} py-2 resize-y`} value={description} onChange={(e) => setDescription(e.target.value)} />
                    <p className="text-label text-[var(--muted)]">{t('agentStudio.settings.descriptionHint')}</p>
                  </div>
                  <p className="text-label text-[var(--muted)]">{t('agentStudio.settings.pick')}</p>
                  {problemCount > 0 && (
                    <section aria-label={t('agentStudio.problems.title')}>
                      <h3 className="text-label font-semibold text-[var(--text)]">{t('agentStudio.problems.title')}</h3>
                      <ul className="mt-1 space-y-1">
                        {[...byNode].map(([nid, codes]) => (
                          <li key={nid}>
                            <button type="button" className={`${ghostBtn} w-full justify-start text-left`} onClick={() => setSelectedId(nid)} data-problem-node={nid}>
                              <span className="font-semibold">{nid}</span>: {codes.map(msg).join(' · ')}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                  {graph.nodes.length > 0 && (
                    <button
                      type="button"
                      className={dangerBtn}
                      onClick={() => {
                        if (window.confirm(t('agentStudio.settings.clearConfirm'))) setGraph({ nodes: [], edges: [] })
                      }}
                    >
                      {t('agentStudio.settings.clear')}
                    </button>
                  )}
                </div>
              ))}
            {tab === 'run' && (
              <RunPanel
                run={run}
                graph={graph}
                input={runInput}
                onInput={setRunInput}
                version={runVersion}
                picked={pickedVersion !== null}
                saveFirst={saveFirst}
                busy={runBusy}
                problem={runProblem}
                onRun={() => void startRun()}
                onCancel={cancelRun}
                onDecision={(d) => void decide(d)}
                onSelectNode={(n) => {
                  setSelectedId(n)
                  setTab('inspector')
                }}
              />
            )}
            {tab === 'versions' && (
              <Versions
                versions={versions}
                published={published}
                latest={latestVersion}
                runVersion={runVersion}
                loading={versionsLoading}
                canPublish={(graph.nodes.length > 0 || latestVersion > 0) && problemCount === 0 && !validating}
                checking={validating}
                publishing={publishing}
                dirty={dirty}
                onPublish={() => void publish()}
                onPublishVersion={(v) => void publish(v)}
                onLoad={(v) => void loadVersion(v)}
                onPick={(v) => {
                  setPickedVersion(v)
                  setTab('run')
                }}
              />
            )}
          </div>
        </aside>
      </div>
      {tour.overlay}
      {leave && <LeaveDialog onAnswer={answerLeave} />}
      {shareOpen && detail && <ShareDialog agentId={id} agentName={name.trim() || detail.agent.name} initialMembers={detail.members ?? []} publishedVersion={published} onMembersSaved={(members) => setDetail((d) => (d ? { ...d, members } : d))} onClose={() => setShareOpen(false)} />}
    </main>
  )
}
