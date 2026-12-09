import { useEffect, useState } from 'react'
import { getJSON } from '../api.ts'

// An agent of GET /api/agent-catalog as the composer and the tools picker read it: only what they show.
export interface CatalogAgent {
  key: string
  name: string
  description: string
  source: 'studio' | 'a2a' | 'unity'
  access: 'owner' | 'editor' | 'user'
  ownerLabel?: string
  icon?: string
  state: string
}

/**
 * The agents the caller can run, for the `@` list and the picker. Read once when the chat opens (and when the org policy turns agents back on);
 * a failure is an empty list, never an error in the composer. The server scopes it to the caller: nothing is filtered here.
 */
export function useAgentCatalog(enabled: boolean): CatalogAgent[] {
  const [agents, setAgents] = useState<CatalogAgent[]>([])
  useEffect(() => {
    if (!enabled) {
      setAgents([])
      return
    }
    let live = true
    getJSON<{ agents?: CatalogAgent[] }>('/api/agent-catalog')
      .then((r) => live && setAgents(Array.isArray(r.agents) ? r.agents : []))
      .catch(() => live && setAgents([]))
    return () => {
      live = false
    }
  }, [enabled])
  return agents
}
