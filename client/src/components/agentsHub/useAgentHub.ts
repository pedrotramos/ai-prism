import { useCallback, useEffect, useState } from 'react'
import { getJSON } from '../../api.ts'
import { isCatalogDisabled } from './agentsHubLogic.ts'
import type { HubAgent, SourceStatus } from './agentsHubLogic.ts'

export type HubState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'disabled' }
  | { status: 'ready'; agents: HubAgent[]; sources: SourceStatus[] }

/** Reads GET /api/agent-catalog when the tab opens (and on retry). The server already scopes the list to the caller: nothing is filtered here. */
export function useAgentHub(): { state: HubState; reload: () => void } {
  const [state, setState] = useState<HubState>({ status: 'loading' })
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    setState({ status: 'loading' })
    getJSON<{ agents?: HubAgent[]; sources?: SourceStatus[] }>('/api/agent-catalog')
      .then((r) => live && setState({ status: 'ready', agents: Array.isArray(r.agents) ? r.agents : [], sources: Array.isArray(r.sources) ? r.sources : [] }))
      .catch((e: unknown) => live && setState({ status: isCatalogDisabled(e) ? 'disabled' : 'error' }))
    return () => {
      live = false
    }
  }, [tick])
  return { state, reload: useCallback(() => setTick((n) => n + 1), []) }
}
