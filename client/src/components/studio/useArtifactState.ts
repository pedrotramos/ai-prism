// versioning-v4: the studio's view of the artifact's lease and version (design-versioning.md §4.8, the V2 ruling's "studio lock" and "retry and polling").
//
// The lock comes from three places, one reducer (versionsLogic.reduceLock): the turn's artifact_phase / artifact_version events, a 409 busy on a write (noteBusy),
// and /state. While locked through a busy answer or a state read, /state is polled (2 s backing off to 10 s, paused while the tab is hidden); when it reads idle the
// studio unlocks, and either reloads the sealed version ("v5 criada pelo chat") or, if this tab holds edits that never saved, retries the save once so a stale
// base answers with the existing conflict dialog instead of dropping them silently.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { MutableRefObject } from 'react'
import { useI18n } from '../../lib/i18n.tsx'
import { onArtifactPhase, onArtifactVersion, sameId } from '../../lib/artifactEvents.ts'
import type { ArtifactState, VersionedKind } from '../../../../shared/artifactVersions.ts'
import { createVersionsApi } from './versionsApi.ts'
import type { VersionsApi } from './versionsApi.ts'
import { UNLOCKED, afterUnlock, isLocked, pollDelay, reduceLock, shouldPoll } from './versionsLogic.ts'
import { createStateGate } from './stateGate.ts'
import type { LockEvent, LockState } from './versionsLogic.ts'

export interface ArtifactStateOptions {
  kind: VersionedKind
  artifactId: string | number | null | undefined
  open: boolean
  /** the revision the working copy is based on: the store the autosave reads and writes */
  revisionRef: MutableRefObject<number | null>
  /** the head changed on the server (someone else's sealed version): load it */
  reloadHead: () => unknown
  /** this tab holds an edit that failed to save (a busy refusal): after the unlock, send it again */
  hasPendingSave: () => boolean
  retryPendingSave: () => unknown
  /** typed-but-unsaved edits (hand-editing, an AI preview): the unlock never wipes them with a reload; their save meets the conflict dialog if the base moved */
  hasUnsavedEdits: () => boolean
  /** an error the user should see (the shell's error notifier: it maps raw backend text behind Details) */
  toast?: (message: string) => void
  /** good news ("v5 criada pelo chat"): an info toast, not an error one; falls back to `toast` when the shell passes none */
  notify?: (message: string) => void
}

export function useVersionsApi(): VersionsApi {
  const { locale } = useI18n()
  const localeRef = useRef(locale)
  localeRef.current = locale
  return useMemo(() => createVersionsApi({ lang: () => localeRef.current }), [])
}

export function useArtifactState(o: ArtifactStateOptions) {
  const { t } = useI18n()
  const api = useVersionsApi()
  const [lock, dispatch] = useReducer(reduceLock as (s: LockState, e: LockEvent) => LockState, UNLOCKED)
  const [state, setState] = useState<ArtifactState | null>(null)
  const optsRef = useRef(o)
  optsRef.current = o
  const lockRef = useRef(lock)
  lockRef.current = lock
  const idRef = useRef(o.artifactId)
  idRef.current = o.artifactId
  const knownVersion = useRef<number | null>(null)
  // orders every /state read against the events that raced it (stateGate.ts): a stale answer never overwrites newer news or unlocks a newer lock
  const gateRef = useRef(createStateGate())

  /** One /state read, ordered by the gate. null when it failed or was stale; `drivesLock` says whether it may change the lock. */
  const readState = useCallback(async (): Promise<{ state: ArtifactState; drivesLock: boolean } | null> => {
    const { kind, artifactId, open } = optsRef.current
    if (!open || artifactId == null) return null
    const gate = gateRef.current
    const ticket = gate.begin()
    try {
      const s = await api.state(kind, artifactId)
      if (gate !== gateRef.current || !sameId(idRef.current, artifactId)) return null // another artifact took the studio meanwhile
      if (!gate.accept(ticket, s)) return null // an older answer than what is known
      setState(s)
      knownVersion.current = s.versionNo
      return { state: s, drivesLock: gate.drivesLock(ticket) }
    } catch {
      return null
    }
  }, [api])
  const refreshState = useCallback(async (): Promise<ArtifactState | null> => (await readState())?.state ?? null, [readState])

  // a different artifact (or the studio closing) starts clean
  useEffect(() => {
    gateRef.current = createStateGate()
    dispatch({ type: 'phase', phase: 'idle' })
    setState(null)
    knownVersion.current = null
    if (o.open && o.artifactId != null) void refreshState()
  }, [o.open, o.artifactId, o.kind]) // eslint-disable-line react-hooks/exhaustive-deps

  /** The sealed version arrived (the turn's artifact_version, or a poll that read idle). */
  const adoptSealed = useCallback(
    async (s: ArtifactState | null, versionNo?: number) => {
      const op = optsRef.current
      const n = versionNo ?? s?.versionNo
      const moved = s ? s.revision !== op.revisionRef.current : true
      const what = afterUnlock({ pendingSave: op.hasPendingSave(), unsavedEdits: op.hasUnsavedEdits(), moved })
      if (what === 'retry') {
        // this tab holds an edit that never saved: sending it now answers with the existing conflict dialog if the base moved, or saves it if the lease ended without a write
        await op.retryPendingSave()
      } else if (what === 'reload') {
        await op.reloadHead()
      }
      if (what !== 'retry' && what !== 'none' && n != null) (op.notify ?? op.toast)?.(t('versions.createdByChat', { n }))
      await refreshState()
    },
    [refreshState, t],
  )

  // the turn's stream
  useEffect(() => {
    if (!o.open || o.artifactId == null) return undefined
    const offPhase = onArtifactPhase((d) => {
      if (d.artifactKind !== optsRef.current.kind || !sameId(d.artifactId, idRef.current)) return
      gateRef.current.noteEvent() // a read issued before this event can no longer change the lock
      dispatch({ type: 'phase', phase: d.phase })
    })
    const offVersion = onArtifactVersion((d) => {
      if (d.artifactKind !== optsRef.current.kind || !sameId(d.artifactId, idRef.current)) return
      gateRef.current.noteVersion(d.versionNo) // a read issued before this event answers below it and is dropped
      dispatch({ type: 'version', versionNo: d.versionNo }) // the lease ended with the commit: no wait for idle
      void adoptSealed(null, d.versionNo)
    })
    return () => {
      offPhase()
      offVersion()
    }
  }, [o.open, o.artifactId, o.kind, adoptSealed])

  // the /state poll
  const [hidden, setHidden] = useState(typeof document !== 'undefined' && document.visibilityState === 'hidden')
  useEffect(() => {
    const onVis = () => setHidden(document.visibilityState === 'hidden')
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])
  const polling = shouldPoll(lock, hidden)
  useEffect(() => {
    if (!polling || !o.open || o.artifactId == null) return undefined
    let attempt = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let alive = true
    const tick = async () => {
      const r = await readState()
      if (!alive) return
      // a read issued before a newer lock event may refresh the numbers but never unlocks (or relocks) the studio
      if (r?.drivesLock) {
        dispatch({ type: 'state', state: r.state })
        if (r.state.phase === 'idle') {
          void adoptSealed(r.state)
          return
        }
      }
      timer = setTimeout(tick, pollDelay(++attempt))
    }
    timer = setTimeout(tick, pollDelay(attempt))
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [polling, o.open, o.artifactId, readState, adoptSealed])

  /** A write of this studio answered 409 busy: lock, and let the poll take over once the queue's one automatic retry is spent. */
  const noteBusy = useCallback((e: { phase?: string; retryAfterMs?: number }) => {
    gateRef.current.noteEvent()
    dispatch({ type: 'busy', phase: e.phase, retryAfterMs: e.retryAfterMs })
  }, [])

  return { api, lock, locked: isLocked(lock), state, setState, refreshState, noteBusy }
}
