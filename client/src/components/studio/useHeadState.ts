// versioning-v4 (QA round 1): the chat cards' view of an artifact's head: the one ordered store (lib/artifactHeadStore.ts), fed by the turn's artifact_version and by the
// studio's own writes. A card never keeps a private copy of the head.
import { useEffect, useState } from 'react'
import { createHeadStore } from '../../lib/artifactHeadStore.ts'
import type { HeadState } from '../../lib/artifactHeadStore.ts'
import { onArtifactVersion, onVersionsChanged } from '../../lib/artifactEvents.ts'
import type { VersionedKind } from '../../../../shared/artifactVersions.ts'
import { useVersionsApi } from './useArtifactState.ts'
import type { VersionsApi } from './versionsApi.ts'

let currentApi: VersionsApi | null = null
const store = createHeadStore({
  read: (kind, id) => {
    if (!currentApi) return Promise.reject(new Error('no api'))
    return currentApi.state(kind, id)
  },
})
let wired = false
function wire() {
  if (wired || typeof window === 'undefined') return
  wired = true
  // one subscription for every card: each event is ONE ordered read, however many cards show the artifact
  onArtifactVersion((d) => void store.noteVersion(d.artifactKind, d.artifactId, d.versionNo))
  onVersionsChanged((d) => store.known(d.kind, d.id) && void store.refresh(d.kind, d.id))
}

/** The artifact's head as the server last said it (null while unknown, or when the caller cannot read it). */
export function useHeadState(kind: VersionedKind, id: string | number | null | undefined): HeadState | null {
  const api = useVersionsApi()
  currentApi = api
  const [state, setState] = useState<HeadState | null>(id != null ? store.peek(kind, id) : null)
  useEffect(() => {
    if (id == null) {
      setState(null)
      return undefined
    }
    wire()
    setState(store.peek(kind, id))
    const off = store.subscribe(kind, id, setState)
    void store.load(kind, id)
    return off
  }, [kind, id])
  return state
}
