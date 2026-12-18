// versioning-v4 (QA round 1, B2 and B3): where the chat cards read an artifact's head from. One entry per artifact, ordered by the state gate:
//  - `load` serves the cache inside the TTL and joins a read in flight (many cards of one artifact make one request);
//  - `refresh` (an artifact_version, one of the studio's own writes) never joins an older read: it starts a new one, and a late answer from before it is dropped;
//  - a failed read keeps what is known; a subscriber is told only of an accepted state, so nothing ever sees the head go backwards.
// `supersededBy` is the legacy-copy marker (design-versioning.md §4.8): the id of the artifact that replaced this old copy. The server does not send it yet; see the PR.
import type { ArtifactState, VersionedKind } from '../../../shared/artifactVersions.ts'
import { createStateGate } from '../components/studio/stateGate.ts'
import type { StateGate } from '../components/studio/stateGate.ts'

export type HeadState = ArtifactState & { supersededBy?: string | number | null }
type Key = `${VersionedKind}:${string}`
interface Entry {
  gate: StateGate
  state: HeadState | null
  at: number
  inflight: Promise<HeadState | null> | null
  listeners: Set<(s: HeadState) => void>
}
interface Options {
  read: (kind: VersionedKind, id: string) => Promise<HeadState>
  now?: () => number
  ttlMs?: number
}

export function createHeadStore({ read, now = () => Date.now(), ttlMs = 30_000 }: Options) {
  const entries = new Map<Key, Entry>()
  const entryOf = (kind: VersionedKind, id: string | number): Entry => {
    const key: Key = `${kind}:${String(id)}`
    let e = entries.get(key)
    if (!e) entries.set(key, (e = { gate: createStateGate(), state: null, at: 0, inflight: null, listeners: new Set() }))
    return e
  }

  /** Starts a new read. Its answer is applied only if the gate accepts it. */
  function start(kind: VersionedKind, id: string | number, e: Entry): Promise<HeadState | null> {
    const ticket = e.gate.begin()
    const p = read(kind, String(id)).then(
      (s) => {
        if (e.gate.accept(ticket, s)) {
          e.state = s
          e.at = now()
          for (const fn of [...e.listeners]) fn(s)
        }
        return e.state
      },
      () => e.state, // a failed read keeps what is known and is not cached as an answer
    )
    const tracked = p.finally(() => {
      if (e.inflight === tracked) e.inflight = null
    })
    e.inflight = tracked
    return tracked
  }

  return {
    peek(kind: VersionedKind, id: string | number): HeadState | null {
      return entries.get(`${kind}:${String(id)}`)?.state ?? null
    },
    load(kind: VersionedKind, id: string | number): Promise<HeadState | null> {
      const e = entryOf(kind, id)
      if (e.state && now() - e.at < ttlMs) return Promise.resolve(e.state)
      return e.inflight ?? start(kind, id, e)
    },
    refresh(kind: VersionedKind, id: string | number): Promise<HeadState | null> {
      return start(kind, id, entryOf(kind, id))
    },
    /** An artifact_version event: the version is at least `versionNo`, and a read issued before this moment can no longer say otherwise. */
    noteVersion(kind: VersionedKind, id: string | number, versionNo: number): Promise<HeadState | null> {
      const e = entryOf(kind, id)
      e.gate.noteVersion(versionNo)
      return start(kind, id, e)
    },
    /** Does the store hold this artifact (a card asked for it)? */
    known(kind: VersionedKind, id: string | number): boolean {
      return entries.has(`${kind}:${String(id)}`)
    },
    subscribe(kind: VersionedKind, id: string | number, fn: (s: HeadState) => void): () => void {
      const e = entryOf(kind, id)
      e.listeners.add(fn)
      return () => e.listeners.delete(fn)
    },
  }
}
export type HeadStore = ReturnType<typeof createHeadStore>
